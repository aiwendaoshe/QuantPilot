import log from 'electron-log';
import { getText } from './providers/http';
import { dataService } from './dataService';
import {
  parseUnlockPayload,
  parseIndexKlines,
  parseMarketCapPayload,
  upcomingUnlocks,
} from '../../../strategy/extData';
import type { ExtDataStatus, ExtSyncResult, UnlockRow, IndexBar, MarketCapRow, UnlockHint } from '../../../src/shared/types/decision';

/**
 * 真实扩展数据源服务（v0.9.38，Electron 主进程层）。
 *
 * 三类东财真实数据（2026-12-01 --noproxy '*' 直连实测 HTTP 200）：
 *   ① 解禁日历 datacenter-web RPT_LIFT_STAGE  → unlock_calendar
 *   ② 指数日 K push2his klines               → index_daily
 *   ③ 个股市值 push2 ulist.np               → stock_mktcap
 *
 * ★ 诚实铁律：网络失败 / 空信封 / 接口变更一律 ok=false + error 原样回传，
 *   绝不写占位值、绝不把「没抓到」包装成「没风险」。解析与未来函数审查在 strategy/extData.ts
 *   （纯函数、零 IO、可离线单测），本文件只负责抓取 + 落库 + 状态。
 *
 * ★ 未来函数审查：解禁是事前公开日历，仅作临近风险提示，绝不参与评分/回测/前瞻；
 *   指数序列在消费侧严格 asOf 截断；市值快照只用于当期展示。
 */

const EASTMONEY_DATACENTER = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const PUSH2HIS_KLINE = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
const PUSH2_ULIST = 'https://push2.eastmoney.com/api/qt/ulist.np/get';

/** 三个主流指数：上证综指 / 深证成指 / 创业板指 */
const INDEX_CODES = ['1.000001', '0.399001', '0.399006'] as const;

/** 解禁抓取页数与每页条数（只取临近区间，不拉全量 732 页） */
const UNLOCK_PAGES = 4;
const UNLOCK_PAGE_SIZE = 500;

const META_KEY = {
  unlock: 'ext.sync.unlock',
  unlockErr: 'ext.sync.unlock.err',
  index: 'ext.sync.index',
  indexErr: 'ext.sync.index.err',
  cap: 'ext.sync.cap',
  capErr: 'ext.sync.cap.err',
} as const;

/** 'sh.600519' → '1.600519'；'sz.000001' → '0.000001'；北交所归 0 */
function toSecid(code: string): string {
  const m = code.match(/^(sh|sz|bj)\.(\d{6})$/i);
  if (!m) return '';
  return m[1]!.toLowerCase() === 'sh' ? `1.${m[2]}` : `0.${m[2]}`;
}

function db() {
  // limitUpScanDb 暴露的是同一个 getDb() 的 prepare 句柄，足够读写新表
  return dataService.limitUpScanDb();
}

function setMeta(key: string, value: string): void {
  db().prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key, value);
}

function getMeta(key: string): string | null {
  const row = db().prepare('SELECT value FROM meta WHERE key=?').get(key) as { value?: string } | undefined;
  return row?.value ?? null;
}

function clearErr(key: string): void {
  db().prepare('DELETE FROM meta WHERE key=?').run(key);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** 构造解禁区间 URL（filter 用 URLSearchParams 编码，实测可用） */
function unlockUrl(pageNumber: number): string {
  const q = new URLSearchParams({
    reportName: 'RPT_LIFT_STAGE',
    columns: 'SECURITY_CODE,SECURITY_NAME_ABBR,FREE_DATE,CURRENT_FREE_SHARES,LIFT_MARKET_CAP,FREE_RATIO,FREE_SHARES_TYPE,EUTIME',
    filter: `(FREE_DATE>'${today()}')`,
    pageNumber: String(pageNumber),
    pageSize: String(UNLOCK_PAGE_SIZE),
    sortColumns: 'FREE_DATE',
    sortTypes: '1',
  });
  return `${EASTMONEY_DATACENTER}?${q.toString()}`;
}

async function syncUnlock(): Promise<ExtSyncResult> {
  const at = new Date().toISOString();
  try {
    let fetched = 0;
    let written = 0;
    const rows: UnlockRow[] = [];
    for (let p = 1; p <= UNLOCK_PAGES; p += 1) {
      const raw = await getText(unlockUrl(p), { timeoutMs: 12000 });
      const batch = parseUnlockPayload(raw);
      fetched += batch.length;
      rows.push(...batch);
      if (batch.length < UNLOCK_PAGE_SIZE) break; // 已到最后一页
    }
    if (!rows.length) throw new Error('接口返回 0 条解禁记录（可能是区间内无解禁或接口变更）');
    const stmt = db().prepare(
      'INSERT OR REPLACE INTO unlock_calendar(code,free_date,name,lift_market_cap_wan,free_ratio,free_shares_type,eutime,captured_at) '
      + 'VALUES(@code,@freeDate,@name,@liftMarketCapWan,@freeRatio,@freeSharesType,@eutime,@capturedAt)',
    );
    const capturedAt = at;
    for (const r of rows) {
      stmt.run({
        code: r.code, freeDate: r.freeDate, name: r.name,
        liftMarketCapWan: r.liftMarketCapWan, freeRatio: r.freeRatio,
        freeSharesType: r.freeSharesType, eutime: r.eutime, capturedAt,
      });
      written += 1;
    }
    setMeta(META_KEY.unlock, at);
    clearErr(META_KEY.unlockErr);
    log.info(`[extData] 解禁日历同步：抓取 ${fetched} / 写入 ${written} 条（事前公开日历，仅作风险提示）`);
    return { ok: true, kind: 'unlock', fetched, written, error: null, syncedAt: at };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setMeta(META_KEY.unlockErr, msg);
    log.warn('[extData] 解禁日历同步失败（如实回传，不伪造）:', msg);
    return { ok: false, kind: 'unlock', fetched: 0, written: 0, error: msg, syncedAt: at };
  }
}

async function syncIndex(): Promise<ExtSyncResult> {
  const at = new Date().toISOString();
  try {
    let fetched = 0;
    let written = 0;
    const bars: IndexBar[] = [];
    for (const secid of INDEX_CODES) {
      const q = new URLSearchParams({
        secid,
        fields1: 'f1,f2,f3',
        fields2: 'f51,f52,f53,f54,f55,f56,f57',
        klt: '101',
        fqt: '1',
        beg: '20240101',
        end: '20500101',
        lmt: '1000',
      });
      const raw = await getText(`${PUSH2HIS_KLINE}?${q.toString()}`, { timeoutMs: 12000 });
      const batch = parseIndexKlines(raw, secid);
      fetched += batch.length;
      bars.push(...batch);
    }
    if (!bars.length) throw new Error('三个指数接口均返回 0 根日 K');
    const stmt = db().prepare(
      'INSERT OR REPLACE INTO index_daily(index_code,date,open,high,low,close,volume,amount) '
      + 'VALUES(@indexCode,@date,@open,@high,@low,@close,@volume,@amount)',
    );
    for (const b of bars) {
      stmt.run({
        indexCode: b.indexCode, date: b.date, open: b.open, high: b.high,
        low: b.low, close: b.close, volume: b.volume, amount: b.amount,
      });
      written += 1;
    }
    setMeta(META_KEY.index, at);
    clearErr(META_KEY.indexErr);
    log.info(`[extData] 指数日 K 同步：抓取 ${fetched} / 写入 ${written} 根（消费侧严格 asOf 截断）`);
    return { ok: true, kind: 'index', fetched, written, error: null, syncedAt: at };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setMeta(META_KEY.indexErr, msg);
    log.warn('[extData] 指数同步失败（如实回传，不伪造）:', msg);
    return { ok: false, kind: 'index', fetched: 0, written: 0, error: msg, syncedAt: at };
  }
}

/** 把库内全部股票代码按 60 只一批抓市值（ulist.np 单次 secids 不宜过长） */
async function syncMarketCap(): Promise<ExtSyncResult> {
  const at = new Date().toISOString();
  try {
    const codes = (db().prepare('SELECT code FROM stocks ORDER BY code').all() as { code: string }[])
      .map((r) => r.code)
      .filter((c) => !!toSecid(c));
    if (!codes.length) throw new Error('stocks 表为空，无可抓取的股票代码');
    let fetched = 0;
    let written = 0;
    const rows: MarketCapRow[] = [];
    for (let i = 0; i < codes.length; i += 60) {
      const chunk = codes.slice(i, i + 60);
      const secids = chunk.map(toSecid).join(',');
      const q = new URLSearchParams({
        secids,
        fields: 'f12,f14,f20,f21,f116,f117',
      });
      const raw = await getText(`${PUSH2_ULIST}?${q.toString()}`, { timeoutMs: 12000 });
      const batch = parseMarketCapPayload(raw, at);
      fetched += batch.length;
      rows.push(...batch);
    }
    if (!rows.length) throw new Error('市值接口返回 0 条（可能接口变更）');
    const stmt = db().prepare(
      'INSERT OR REPLACE INTO stock_mktcap(code,name,total_cap,float_cap,snapped_at) '
      + 'VALUES(@code,@name,@totalCap,@floatCap,@snappedAt)',
    );
    for (const r of rows) {
      stmt.run({ code: r.code, name: r.name, totalCap: r.totalCap, floatCap: r.floatCap, snappedAt: r.snappedAt });
      written += 1;
    }
    setMeta(META_KEY.cap, at);
    clearErr(META_KEY.capErr);
    log.info(`[extData] 市值快照同步：抓取 ${fetched} / 写入 ${written} 只（当前快照，存在时点错配）`);
    return { ok: true, kind: 'marketCap', fetched, written, error: null, syncedAt: at };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setMeta(META_KEY.capErr, msg);
    log.warn('[extData] 市值同步失败（如实回传，不伪造）:', msg);
    return { ok: false, kind: 'marketCap', fetched: 0, written: 0, error: msg, syncedAt: at };
  }
}

/** 同步全部三类（顺序执行，单类失败不阻断其余） */
async function syncAll(): Promise<ExtSyncResult[]> {
  return [await syncUnlock(), await syncIndex(), await syncMarketCap()];
}

function countOf(table: string): number {
  try {
    const row = db().prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c?: number } | undefined;
    return row?.c ?? 0;
  } catch {
    return 0;
  }
}

function status(): ExtDataStatus {
  const indexCodes = (() => {
    try {
      return (db().prepare('SELECT DISTINCT index_code FROM index_daily ORDER BY index_code').all() as { index_code: string }[])
        .map((r) => r.index_code);
    } catch { return []; }
  })();
  return {
    unlock: { rows: countOf('unlock_calendar'), lastSync: getMeta(META_KEY.unlock), lastError: getMeta(META_KEY.unlockErr) },
    index: { rows: countOf('index_daily'), indexCodes, lastSync: getMeta(META_KEY.index), lastError: getMeta(META_KEY.indexErr) },
    marketCap: { rows: countOf('stock_mktcap'), lastSync: getMeta(META_KEY.cap), lastError: getMeta(META_KEY.capErr) },
    coverageNotes: [
      '已接入：解禁日历（东财 RPT_LIFT_STAGE，事前公开日程，仅作临近风险提示，不参与评分/回测/前瞻）。',
      '已接入：指数日 K（东财 push2his，上证/深成/创业板），消费侧严格 asOf 截断，绝不读未来 bar。',
      '已接入：个股市值快照（东财 push2），是抓取时当前值，存在时点错配，绝不用于历史分组收益。',
      '未接入 / 本地不可核验：分时逐笔、真实资金流、龙虎榜以外的席位、北向持股、历史时点市值、财务基本面。',
      '规模档历史分组用信号发生日 asOf 当日成交额分位作代理（零前视），不是历史市值。',
      '网络失败时同步结果 ok=false 并原样回传错误，绝不写占位值；「没抓到」不等于「没风险」。',
    ],
    disclaimer: '扩展数据仅供本地事后诊断与风险提示，不预测未来走势、不构成投资建议；抓取失败或未覆盖的维度请自行到交易所 / 行情软件核对。',
  };
}

/** 供体检/决策页读临近解禁（不带前缀的 code 与本地 code 需 normalize） */
function unlockHintsFor(codes: string[], asOf: string): UnlockHint[] {
  const plain = new Set(codes.map((c) => c.replace(/^(sh|sz|bj)\./i, '')));
  const rows = db().prepare('SELECT code,free_date,name,lift_market_cap_wan,free_ratio,free_shares_type,eutime,captured_at FROM unlock_calendar').all() as {
    code: string; free_date: string; name: string; lift_market_cap_wan: number | null;
    free_ratio: number | null; free_shares_type: string; eutime: string; captured_at: string;
  }[];
  const mapped: UnlockRow[] = rows
    .filter((r) => plain.has(r.code))
    .map((r) => ({
      code: r.code, name: r.name, freeDate: r.free_date,
      liftMarketCapWan: r.lift_market_cap_wan, freeRatio: r.free_ratio,
      freeSharesType: r.free_shares_type, eutime: r.eutime,
    }));
  return upcomingUnlocks(mapped, asOf, 60);
}

export const extDataService = { syncUnlock, syncIndex, syncMarketCap, syncAll, status, unlockHintsFor };
