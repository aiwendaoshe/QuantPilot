/**
 * 日 K 跨源收盘价校验（数据管道改造 3：容灾与校验）。
 *
 * 口径：同一 code + 交易日，分别向腾讯 / 新浪取**不复权**收盘价，按 |a-b|/a 判定；
 * a = 腾讯 close（主源），b = 新浪 close（对照源）。默认阈值 0.5%。
 *
 * 设计红线：
 *  1. 任一侧网络失败 / 该日无数据 → status='unavailable'，比较器**放行**并标 degraded，
 *     绝不当 mismatch（否则数据源抖动会把库写空）。
 *  2. 只做「读」和「判定」，不写库、不改 registry 的 LOCKED（腾讯仍是唯一可写 qfq 的源）。
 *  3. HTTP 走 providers/http.ts 的 node:http/https 直连，不读 HTTP_PROXY 环境变量，
 *     等价于 curl --noproxy '*'；不引入任何新依赖。
 *
 * ⚠️ 本模块仅用于 paper / 离线研究的数据质量校验，不构成任何投资建议。
 */
import { getText } from './http';
import { num, toProviderCode } from './types';

const TENCENT_KLINE = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
const SINA_KLINE = 'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData';
const TIMEOUT_MS = 8_000;
export const DEFAULT_CLOSE_THRESHOLD = 0.005;

export type CloseFetchStatus = 'ok' | 'unavailable';

export interface DailyCloseFetchResult {
  ok: boolean;
  close?: number;
  status: CloseFetchStatus;
  reason?: string;
}

function unavailable(reason: string): DailyCloseFetchResult {
  // ok=false 只表示「这次没取到」，调用方必须按 status 区分：unavailable ≠ mismatch
  return { ok: false, status: 'unavailable', reason };
}

/**
 * 腾讯不复权（或前复权）收盘价。
 * code 接受库内格式（sh.600519）或源格式（sh600519），内部统一成后者。
 * `from=date` 实测含当日；count=6 兼容连续停牌后的空格。
 */
export async function fetchTencentDailyClose(
  code: string,
  date: string,
  adjust: 'none' | 'qfq' = 'none',
): Promise<DailyCloseFetchResult> {
  const cd = toProviderCode(code);
  const key = adjust === 'qfq' ? 'qfqday' : 'day';
  const url = `${TENCENT_KLINE}?param=${cd},day,${date},,6,${adjust}`;
  let text: string;
  try {
    // 逗号不 encode：实测整串编码腾讯会回 HTTP 501
    text = await getText(url, {
      timeoutMs: TIMEOUT_MS,
      headers: { Referer: 'https://gu.qq.com/' },
    });
  } catch (e) {
    return unavailable(`腾讯 K 线请求失败：${String(e)}`);
  }

  let root: {
    code?: number;
    msg?: string;
    data?: Record<string, Record<string, unknown>>;
  };
  try {
    root = JSON.parse(text) as typeof root;
  } catch (e) {
    return unavailable(`腾讯 K 线返回非 JSON：${String(e)}`);
  }
  // [date, open, close, high, low, volume]
  const rows = root.data?.[cd]?.[key];
  if (!Array.isArray(rows)) {
    return unavailable(`腾讯无 ${code} 的 ${adjust} 日 K（msg=${root.msg ?? '-'}）`);
  }
  const row = rows.find((r) => Array.isArray(r) && String(r[0]) === date);
  if (row === undefined) return unavailable(`腾讯无 ${code} ${date} 日 K`);
  const close = num(String((row as unknown[])[2]));
  if (!(close > 0)) return unavailable(`腾讯 ${code} ${date} close 无效`);
  return { ok: true, status: 'ok', close };
}

/**
 * 新浪不复权收盘价。新浪该端点无复权参数，返回 day/open/high/low/close/volume（无 amount）。
 */
export async function fetchSinaDailyClose(code: string, date: string): Promise<DailyCloseFetchResult> {
  const symbol = toProviderCode(code);
  const url = `${SINA_KLINE}?symbol=${symbol}&scale=240&ma=no&datalen=1023`;
  let text: string;
  try {
    text = await getText(url, {
      timeoutMs: TIMEOUT_MS,
      headers: { Referer: 'https://finance.sina.com.cn/' },
    });
  } catch (e) {
    return unavailable(`新浪 K 线请求失败：${String(e)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (e) {
    return unavailable(`新浪 K 线返回非 JSON：${String(e)}`);
  }
  // datalen=1 时新浪会吐单个对象而不是数组，统一成数组处理
  const rows: unknown[] = Array.isArray(parsed) ? parsed : parsed !== null && typeof parsed === 'object' ? [parsed] : [];
  const row = rows.find((r) => r !== null && typeof r === 'object' && String((r as { day?: unknown }).day) === date);
  if (row === undefined) return unavailable(`新浪无 ${code} ${date} 日 K`);
  const close = num((row as { close?: number | string }).close);
  if (!(close > 0)) return unavailable(`新浪 ${code} ${date} close 无效`);
  return { ok: true, status: 'ok', close };
}

export interface CompareDailyCloseInput {
  code: string;
  date: string;
  tencentClose?: number | null;
  sinaClose?: number | null;
  /** 相对差异阈值，默认 0.005（0.5%）；判定用严格 >，恰好等于阈值放行 */
  threshold?: number;
}

export interface CompareDailyCloseResult {
  /** true = 可以写（一致或 degraded 放行），false = 差异超阈值被阻止 */
  ok: boolean;
  /** 相对差异 |a-b|/a；unavailable 时无比较，记 0 并由 reason 说明 */
  diffPct: number;
  blockWrite: boolean;
  reason: string;
  /** 任一侧 unavailable：放行但如实记账 */
  degraded: boolean;
  threshold: number;
  code: string;
  date: string;
}

/**
 * 纯函数：跨源收盘价比对。
 * 不接网络、不碰 DB，供 pullRunner 写库前与冒烟断言共用。
 */
export function compareDailyClose(input: CompareDailyCloseInput): CompareDailyCloseResult {
  const th = Number.isFinite(input.threshold) ? (input.threshold as number) : DEFAULT_CLOSE_THRESHOLD;
  const base: CompareDailyCloseResult = {
    ok: true,
    diffPct: 0,
    blockWrite: false,
    reason: '',
    degraded: false,
    threshold: th,
    code: input.code,
    date: input.date,
  };

  const a = input.tencentClose;
  const b = input.sinaClose;
  const missing: string[] = [];
  if (a === null || a === undefined || !Number.isFinite(a) || a <= 0) missing.push('腾讯 unavailable');
  if (b === null || b === undefined || !Number.isFinite(b) || b <= 0) missing.push('新浪 unavailable');
  if (missing.length > 0) {
    return { ...base, degraded: true, reason: `unavailable 放行：${missing.join('；')}` };
  }

  const diffPct = Math.abs((a as number) - (b as number)) / (a as number);
  const blockWrite = diffPct > th;
  return {
    ...base,
    diffPct,
    blockWrite,
    ok: !blockWrite,
    reason: blockWrite
      ? `跨源差异 ${(diffPct * 100).toFixed(3)}% > ${(th * 100).toFixed(2)}%，阻止写入`
      : `跨源差异 ${(diffPct * 100).toFixed(3)}% ≤ ${(th * 100).toFixed(2)}%，放行`,
  };
}
