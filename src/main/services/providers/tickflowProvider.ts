/**
 * TickFlow 免费日 K Provider —— 腾讯 qfq 主源故障时的**同口径备用源**（v0.9.72）。
 *
 * 为什么可以进 qfq 库（不是「又一个不复权源」）：
 *  - 免费端点 `/v1/klines?adjust=forward` 明确返回**前复权**日线；
 *  - 2026-12-03 本机实测 30 只 ×20 根 = 591 根对拍生产库（腾讯 qfq）：
 *    收盘 579 根一致（98.0%，唯一偏差集中在 sh.600882 的 14 根，约 1% 复权因子差）；
 *    **最新根 30/30 全一致**。
 *  - 但这不等于「同两个数」：复权实现不同源， historic 行可能漂移。
 *    → 生产链路上只允许**追加库内锚点之后的新根**，且由 pullRunner 的
 *      `checkFallbackOverlap()` 做重叠根对拍；不一致整只跳过、绝不覆盖历史。
 *
 * 端点（免费层，无需注册/key）：
 *  - 单只：https://free-api.tickflow.org/v1/klines?symbol=600000.SH&period=1d&count=5&adjust=forward
 *  - 批量：/v1/klines/batch?symbols=... （免费层可用，但本项目逐只调用即可复用现有并发框架）
 * 响应：{data:{timestamp:[ms],open:[],high:[],low:[],close:[],volume:[],amount:[]}}
 *  - volume 单位=手 → 入口统一 ×100（与 providers/types.ts 的契约一致）
 *  - amount 单位=元，直接落库；timestamp 是 UTC+8 当日零点 → 按 +8h 转 'YYYY-MM-DD'
 *
 * ⚠️ 免费层只给**历史日 K**，盘中不实时更新；只适合收盘后补根，不接快照/名单/分钟。
 * ⚠️ 不构成任何投资建议。
 */
import { getText } from './http';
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

const BASE = 'https://free-api.tickflow.org';
const KLINE_URL = `${BASE}/v1/klines`;
const TIMEOUT_MS = 12_000;
/**
 * 实测：curl 默认 UA 与该免费端点的连接偶发 ECONNRESET/超时；
 * 用 SDK 自身的 UA 连续 4 次调用全部 HTTP 200（374~1084ms），故沿用。
 */
const SDK_UA = 'tickflow-python-sdk/0.1.26';

interface TickFlowResponse {
  data?: {
    timestamp?: unknown[];
    open?: unknown[];
    high?: unknown[];
    low?: unknown[];
    close?: unknown[];
    volume?: unknown[];
    amount?: unknown[];
  };
  error?: string;
  message?: string;
}

/** 'sh.600519' | 'sh600519' → '600519.SH'（TickFlow 代码格式） */
function toTickFlowSymbol(code: string): string {
  const cd = toDbCode(code);
  return `${cd.slice(3)}.${cd.slice(0, 2).toUpperCase()}`;
}

/** UTC+8 的毫秒时间戳 → 'YYYY-MM-DD'（不依赖进程时区） */
function dateOf(ts: number): string {
  return new Date(ts + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export class TickFlowProvider implements MarketDataProvider {
  readonly id: ProviderId = 'tickflow';
  readonly label = 'TickFlow 免费备用';
  readonly dataAdjust = 'qfq' as const;
  readonly supportedAdjust = ['qfq'] as const;
  readonly capabilities = { universe: false, snapshot: false, dailyBars: true, sectors: false };

  async getUniverse(): Promise<ProviderResult<UniverseItem[]>> {
    return fail<UniverseItem[]>(this.id, 0, 'unsupported', '免费层名单未接入，名单统一走新浪');
  }

  async getSnapshot(): Promise<ProviderResult<QuoteItem[]>> {
    return fail<QuoteItem[]>(this.id, 0, 'unsupported', '免费层无实时行情，快照统一走腾讯');
  }

  async getSectors(): Promise<ProviderResult<never[]>> {
    return fail<never[]>(this.id, 0, 'unsupported', '免费层无板块数据');
  }

  async getSectorMembers(): Promise<ProviderResult<UniverseItem[]>> {
    return fail<UniverseItem[]>(this.id, 0, 'unsupported', '免费层无板块成分');
  }

  async getDailyBars(code: string, opts?: Parameters<MarketDataProvider['getDailyBars']>[1]) {
    const t0 = Date.now();
    if ((opts?.adjust ?? 'qfq') !== 'qfq') {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'unsupported', 'TickFlowProvider 只提供前复权');
    }
    const symbol = toTickFlowSymbol(code);
    const count = Math.min(10000, Math.max(1, Math.trunc(opts?.limit ?? 320)));
    const params = new URLSearchParams({
      symbol,
      period: '1d',
      count: String(count),
      adjust: 'forward',
    });
    if (opts?.from) {
      const ms = Date.parse(`${opts.from}T00:00:00+08:00`);
      if (Number.isFinite(ms)) params.set('start_time', String(ms));
    }

    let text: string;
    try {
      text = await getText(`${KLINE_URL}?${params.toString()}`, {
        timeoutMs: opts?.timeoutMs ?? TIMEOUT_MS,
        headers: { 'User-Agent': SDK_UA },
      });
    } catch (e) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'network', `TickFlow 请求失败：${String(e)}`);
    }

    let root: TickFlowResponse;
    try {
      root = JSON.parse(text) as TickFlowResponse;
    } catch (e) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'protocol', `TickFlow 返回非 JSON：${String(e)}`);
    }
    const d = root.data;
    if (!d || !Array.isArray(d.timestamp) || !Array.isArray(d.close)) {
      return fail<ProviderBar[]>(
        this.id,
        Date.now() - t0,
        'no-data',
        `TickFlow 无 ${code} 前复权日 K（${root.error ?? root.message ?? '空响应'}）`,
      );
    }

    const n = (v: unknown): number => num(v as string | number | null | undefined);
    const out: ProviderBar[] = [];
    let prev = 0;
    for (let i = 0; i < d.timestamp.length; i += 1) {
      const ts = Number(d.timestamp[i]);
      const close = n(d.close[i]);
      const open = n(d.open?.[i]);
      const high = n(d.high?.[i]);
      const low = n(d.low?.[i]);
      if (!Number.isFinite(ts) || ts <= 0 || !(close > 0)) continue;
      const bar: ProviderBar = {
        date: dateOf(ts),
        open,
        high,
        low,
        close,
        // 免费端点给「手」，统一 ×100 成「股」
        volume: n(d.volume?.[i]) * 100,
        amount: n(d.amount?.[i]),
        preClose: prev,
      };
      prev = close;
      out.push(bar);
    }
    if (out.length === 0) {
      return fail<ProviderBar[]>(this.id, Date.now() - t0, 'no-data', `TickFlow ${code} 返回 0 根有效 K 线`);
    }
    return ok(this.id, Date.now() - t0, out);
  }

  dispose(): void {
    // 纯 HTTP，无长连接/计时器
  }
}
