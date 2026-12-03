/**
 * BaoStock（证券宝）日 K Provider —— v0.9.74 起扶正为**默认主源**。
 *
 * 为什么扶正（2026-12-03 本机实测，留档 docs/BAOSTOCK_PRIMARY_2026-12-03.md）：
 *  - 腾讯 qfq 两 host 持续 HTTP 501（WAF 挑战页），UA/Referer 绕过无效 → 主源长期熔断；
 *  - TickFlow 免费层限流 + 盘中不更新 → 5326 只只补回 60 根（1.1%），兜底名存实亡；
 *  - BaoStock 走 **TCP 10030 私有协议**，不经 HTTP、不受本机出口 IP 封禁：
 *      · 近端 11-26~12-02：200/200 行与库内腾讯 qfq 逐字段一致（100%）
 *      · 远端 2024-06：36/36 行一致（100%）—— 推翻旧文档「换源改写 37.54%」的过期结论
 *      · 全市场股票型 5567 只，库内 5566 只几乎一对一；历史深度 2018 年起
 *      · 自带真实 amount（元）+ turn 换手率，正好补上首板回调 B 阶段的数据缺口
 *
 * 为什么是 Node 原生 net 而不是打包 Python：
 *  - electron-builder.yml 明确不随包分发 Python / baostock（v0.9.5 起）；装 Python 库只在开发机有效，
 *    用户机装了 EXE 就废。TCP 协议本身很简单（`\1` 分隔 + 21 字节头 + CRC32 + 可选 zlib），
 *    Node 原生复刻 = 零 Python 依赖、零额外体积、打包版直接可用。
 *  - 实测 Python 版 1.2s/只（pandas 开销），Node 原生 0.12s/只（快 10 倍）；
 *    4 连接并发再提速，8 连接触发服务端限连 → 连接池固定 4。
 *
 * 协议要点（对照 baostock 0.9.40 源码）：
 *  - 帧 = 头(21B) + body + \1 + crc32(head+body) + '\n'；服务端以 `<![CDATA[]]>\n` 结尾
 *  - 头 = "00.9.40\1<msgType>\1<bodyLen 左补0补足10位>"（共 21 字节）
 *  - 登录 msgType=00，body = "login\1anonymous\1123456\10"
 *  - K线 msgType=95，body = "query_history_k_data_plus\1<user>\1<page>\1<perPage>\1<code>\1<fields>\1<start>\1<end>\1d\1<adjustflag>"
 *    adjustflag: 1=不复权 2=前复权 3=后复权；本项目固定 2（qfq）
 *  - 响应 96 类型 body 是 zlib 压缩的 JSON：{"record":[[...],...],"fields":"date,open,..."}
 *  - volume=股、amount=元，与 ProviderBar 契约天然一致（无需 ×100）
 *
 * ⚠️ 只提供日 K；名单仍走新浪（BaoStock query_stock_basic 无中文名且需单独分页）、快照走腾讯。
 * ⚠️ 不接真实资金、不构成投资建议。
 */
import net from 'node:net';
import zlib from 'node:zlib';
import {
  fail,
  num,
  ok,
  toDbCode,
  type MarketDataProvider,
  type ProviderBar,
  type ProviderId,
  type ProviderResult,
  type QuoteItem,
  type UniverseItem,
} from './types';

const SPLIT = '\x01';
const HOST = 'public-api.baostock.com';
const PORT = 10030;
const CLIENT_VERSION = '00.9.40';
const MSG_LOGIN_REQUEST = '00';
const MSG_KLINE_REQUEST = '95';
/** 96=K线响应、99=全市场日K、9B=ETF、9D=复权因子：body 需 zlib 解压 */
const COMPRESSED_TYPES = new Set(['96', '99', '9B', '9D']);
const FRAME_END = '<![CDATA[]]>\n';
const HEADER_LENGTH = 21;
/**
 * 保守连接池：实测 8 连接触发限连、短时间反复建连+高频请求会触发**黑名单风控（10001011）**。
 * v0.9.74 定 2 连接 + 请求间隔，牺牲峰值速度换长期可用（多源轮主下不必压榨单源）。
 */
const POOL_SIZE = 2;
/** 每请求后的轻微节流，避免瞬时高频触发服务端风控 */
const REQUEST_GAP_MS = 60;
const CONNECT_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** 每只取 320 根，对齐 SCREEN_BARS；BaoStock 每页上限 2000，一次拿全 */
const PER_PAGE = 2000;
const FIELDS = 'date,open,high,low,close,preclose,volume,amount,turn';

/** CRC32（zlib.crc32 的 Node 实现，标准 IEEE 多项式） */
const CRC_TABLE = ((): Int32Array => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

function crc32(input: string): number {
  let c = -1;
  for (let i = 0; i < input.length; i += 1) {
    c = CRC_TABLE[(c ^ input.charCodeAt(i)) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

function messageHeader(msgType: string, bodyLength: number): string {
  return `${CLIENT_VERSION}${SPLIT}${msgType}${SPLIT}${String(bodyLength).padStart(10, '0')}`;
}

interface PendingRequest {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** 单条 TCP 连接：串行请求队列（BaoStock 单 socket 不支持并发） */
class BsConnection {
  private sock: net.Socket | null = null;
  private buf = Buffer.alloc(0);
  private queue: PendingRequest[] = [];
  private ready = false;
  private connecting: Promise<void> | null = null;

  async open(): Promise<void> {
    if (this.ready && this.sock && !this.sock.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async doConnect(): Promise<void> {
    this.close(false);
    const sock = net.createConnection({ host: HOST, port: PORT });
    sock.setNoDelay(true);
    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error): void => {
        sock.destroy();
        reject(e);
      };
      sock.once('connect', () => {
        sock.off('error', onError);
        resolve();
      });
      sock.once('error', onError);
      sock.setTimeout(CONNECT_TIMEOUT_MS, () => {
        sock.destroy();
        reject(new Error('BaoStock 连接超时'));
      });
    });
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.drain();
    });
    sock.on('error', () => this.failAll('BaoStock socket 错误'));
    sock.on('close', () => this.failAll('BaoStock 连接已关闭'));
    sock.setTimeout(0);
    // 登录握手（anonymous/123456，免费层，与 SDK 默认值一致）。
    // ★ 必须检查业务码：服务端风控拉黑时返回 msgType=04、error_code=10001011，
    //   若不检查就当成登录成功，后续 K 线请求全返回 no-data，breaker 不熔断、每只票白试一遍。
    const loginResp = await this.request(MSG_LOGIN_REQUEST, `login${SPLIT}anonymous${SPLIT}123456${SPLIT}0`);
    const loginParts = loginResp.slice(HEADER_LENGTH).split(SPLIT);
    if (loginParts[0] !== '0') {
      throw new Error(`BaoStock 登录失败 [${loginParts[0]}]: ${loginParts[1] ?? '未知错误'}`);
    }
    this.ready = true;
  }

  private decode(packet: Buffer): string {
    let text = packet.toString('utf8');
    const head = text.slice(0, HEADER_LENGTH);
    const parts = head.split(SPLIT);
    if (parts.length >= 3 && COMPRESSED_TYPES.has(parts[1]!)) {
      const innerLength = Number(parts[2]);
      if (Number.isFinite(innerLength) && innerLength > 0 && packet.length >= HEADER_LENGTH + innerLength) {
        text = head + zlib.inflateSync(packet.subarray(HEADER_LENGTH, HEADER_LENGTH + innerLength)).toString('utf8');
      }
    }
    return text;
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const idx = this.buf.indexOf(Buffer.from(FRAME_END, 'utf8'));
      if (idx < 0) break;
      const packet = this.buf.subarray(0, idx);
      this.buf = this.buf.subarray(idx + Buffer.byteLength(FRAME_END, 'utf8'));
      const req = this.queue.shift()!;
      clearTimeout(req.timer);
      try {
        req.resolve(this.decode(packet));
      } catch (e) {
        req.reject(e instanceof Error ? e : new Error(String(e)));
      }
    }
  }

  private failAll(reason: string): void {
    this.ready = false;
    this.sock = null;
    const pending = this.queue.splice(0);
    for (const req of pending) {
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
  }

  request(msgType: string, body: string): Promise<string> {
    const head = messageHeader(msgType, Buffer.byteLength(body, 'utf8'));
    const frame = `${head}${body}${SPLIT}${crc32(head + body)}\n`;
    return new Promise<string>((resolve, reject) => {
      if (!this.sock || this.sock.destroyed) {
        reject(new Error('BaoStock 未连接'));
        return;
      }
      const timer = setTimeout(() => {
        const i = this.queue.findIndex((q) => q.timer === timer);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new Error('BaoStock 请求超时'));
      }, REQUEST_TIMEOUT_MS);
      this.queue.push({ resolve, reject, timer });
      this.sock.write(Buffer.from(frame, 'utf8'));
    });
  }

  close(clearQueue = true): void {
    if (clearQueue) this.failAll('BaoStock 连接已主动关闭');
    this.ready = false;
    this.sock?.destroy();
    this.sock = null;
  }
}

/** 'sh.600519' → 'sh.600519'（BaoStock 要求带点，与 DB code 完全一致） */
function toBsCode(code: string): string {
  return toDbCode(code);
}

export class BaoStockProvider implements MarketDataProvider {
  readonly id: ProviderId = 'baostock';
  readonly label = '证券宝 BaoStock 前复权';
  readonly dataAdjust = 'qfq' as const;
  readonly supportedAdjust = ['qfq'] as const;
  readonly capabilities = { universe: false, snapshot: false, dailyBars: true, sectors: false };

  private pool: BsConnection[] = [];
  private next = 0;
  private started = false;

  private async ensurePool(): Promise<BsConnection[]> {
    if (this.started && this.pool.length === POOL_SIZE) return this.pool;
    this.started = true;
    for (let i = 0; i < POOL_SIZE; i += 1) this.pool.push(new BsConnection());
    // 串行建立连接：BaoStock 服务端对瞬时并发建连有限流（8 连接 ETIMEDOUT），
    // 4 连接同时 login 在反复调用时也会超时。串行 + 失败重试，宁可慢一点也不让主源假死。
    for (const c of this.pool) {
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await c.open();
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          c.close();
          await new Promise((r) => setTimeout(r, 250 * attempt));
        }
      }
      if (lastErr) throw lastErr;
    }
    return this.pool;
  }

  private pick(): BsConnection {
    const c = this.pool[this.next % this.pool.length]!;
    this.next = (this.next + 1) % this.pool.length;
    return c;
  }

  async getUniverse(): Promise<ProviderResult<UniverseItem[]>> {
    return fail<UniverseItem[]>(this.id, 0, 'unsupported', 'BaoStock 名单未接入（无中文名，名单统一走新浪）');
  }

  async getSnapshot(): Promise<ProviderResult<QuoteItem[]>> {
    return fail<QuoteItem[]>(this.id, 0, 'unsupported', 'BaoStock 无实时快照，快照统一走腾讯');
  }

  async getSectors(): Promise<ProviderResult<never[]>> {
    return fail<never[]>(this.id, 0, 'unsupported', 'BaoStock 板块未接入');
  }

  async getSectorMembers(): Promise<ProviderResult<UniverseItem[]>> {
    return fail<UniverseItem[]>(this.id, 0, 'unsupported', 'BaoStock 板块成分未接入');
  }

  async getDailyBars(code: string, opts?: Parameters<MarketDataProvider['getDailyBars']>[1]): Promise<ProviderResult<ProviderBar[]>> {
    const t0 = Date.now();
    if ((opts?.adjust ?? 'qfq') !== 'qfq') {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'unsupported', 'BaoStockProvider 只提供前复权');
    }
    try {
      await this.ensurePool();
    } catch (e) {
      // 连接失败：清空池，下次重新建（断线重连）
      this.pool.forEach((c) => c.close());
      this.pool = [];
      this.started = false;
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'network', `BaoStock 连接失败：${String(e)}`);
    }

    const conn = this.pick();
    const limit = Math.min(2000, Math.max(1, Math.trunc(opts?.limit ?? 320)));
    // 取比 limit 更多的日历跨度以保证根数（日线约 240 根/年，留足余量）
    const from = opts?.from ?? formatDateBefore(Date.now(), Math.ceil(limit / 240 * 365 * 1.5));
    const end = formatDateBefore(Date.now(), 0);
    const user = 'anonymous';
    const body = [
      'query_history_k_data_plus', user, '1', String(PER_PAGE), toBsCode(code),
      FIELDS, from, end, 'd', '2',
    ].join(SPLIT);

    let text: string;
    try {
      text = await conn.request(MSG_KLINE_REQUEST, body);
    } catch (e) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'network', `BaoStock 请求失败：${String(e)}`);
    } finally {
      // 轻微节流：多源轮主不靠压榨单源，避免再次触发黑名单风控
      await new Promise((r) => setTimeout(r, REQUEST_GAP_MS));
    }
    const parts = text.slice(HEADER_LENGTH).split(SPLIT);
    if (parts[0] !== '0') {
      // 10001011 = 黑名单风控 → 归为 network 故障，让 breaker 熔断本源、自动切下一个源。
      // 其余业务错误（无效代码/参数等）归 no-data，不熔断（是确定性结论）。
      const isThrottle = parts[0] === '10001011' || parts[0] === '04';
      return fail<ProviderBar[]>(
        this.id, Date.now() - t0, isThrottle ? 'network' : 'no-data',
        `BaoStock ${code} 返回错误 ${parts[0]}: ${parts[1] ?? ''}`,
      );
    }

    let records: string[][] = [];
    try {
      // body: code,method,user,page,perPage,dataJson,fields,start,end,freq,adjustflag
      const jsonIdx = parts.findIndex((p) => p.startsWith('{"record"'));
      if (jsonIdx < 0) return fail<ProviderBar[]>(this.id, Date.now() - t0, 'no-data', `BaoStock ${code} 无 K 线数据`);
      const parsed = JSON.parse(parts[jsonIdx]) as { record?: string[][] };
      records = Array.isArray(parsed.record) ? parsed.record : [];
    } catch (e) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'protocol', `BaoStock ${code} K 线解析失败：${String(e)}`);
    }
    if (records.length === 0) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'no-data', `BaoStock ${code} 返回 0 根 K 线`);
    }

    const out: ProviderBar[] = [];
    for (const r of records) {
      const date = String(r[0] ?? '').slice(0, 10);
      const close = num(r[4]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(close > 0)) continue;
      out.push({
        date,
        open: num(r[1]),
        high: num(r[2]),
        low: num(r[3]),
        close,
        // BaoStock volume=股、amount=元，与 ProviderBar 契约天然一致
        volume: num(r[6]),
        amount: num(r[7]),
        preClose: num(r[5]),
      });
    }
    if (out.length === 0) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'no-data', `BaoStock ${code} 无有效 K 线`);
    }
    // 客户只要最近 limit 根（BaoStock 一次给足，这里按日期截取，不做任何估算）
    const wanted = Math.min(Math.trunc(opts?.limit ?? 320), out.length);
    return ok(this.id, Date.now() - t0, out.slice(-wanted));
  }

  dispose(): void {
    this.pool.forEach((c) => c.close());
    this.pool = [];
    this.started = false;
  }
}

/** 以 UTC+8 当日为基准，往前推 days 天，返回 'YYYY-MM-DD' */
function formatDateBefore(nowMs: number, days: number): string {
  return new Date(nowMs + 8 * 3600_000 - days * 86400_000).toISOString().slice(0, 10);
}
