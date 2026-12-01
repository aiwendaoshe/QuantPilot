/**
 * 时点存活池（v0.9.39，对应静态审计维度 1「幸存者偏差」）
 *
 * 问题：原实现只把「current 快照里 status=1 的标的」写进 stocks 表，
 * 于是库内天然没有已退市标的的历史 —— 任何历史胜率都只在「活到今天的样本」上统计。
 *
 * 本模块只做**判定**，不碰 IO：
 *   - 有 ipo_date / out_date 时，按时点判定「该日是否在上市状态」；
 *   - 字段缺失（老库 / 数据源不提供）时**一律放行**并标记 pointInTime=false，
 *     宁可保守地退回旧行为，也不凭猜测删样本（删错了等于制造另一种偏差）。
 *
 * ⚠️ 修完这一层，只代表「池子里可能包含退市股」，不代表历史胜率立刻可信：
 *    退市前的连续跌停、流动性枯竭仍需要成交建模才能反映，这部分本版本未做。
 */

export interface ListingFacts {
  code: string;
  /** 上市日（YYYY-MM-DD，空串 = 未知） */
  ipoDate: string;
  /** 退市日（YYYY-MM-DD，空串 = 未退市或未知） */
  outDate: string;
  /** 1 = 在市，0 = 已退市；未知按 1 处理 */
  listStatus: number;
}

/**
 * 该标的在 asOf 当日是否「处于上市状态」。
 * asOf 为空 = 不看时点（当前在市即可），此时仅用 list_status 判定。
 */
export function isAliveAt(f: ListingFacts, asOf?: string): boolean {
  const ipo = (f.ipoDate ?? '').trim();
  const out = (f.outDate ?? '').trim();
  if (!asOf) return f.listStatus !== 0;
  if (ipo && asOf < ipo) return false; // 尚未上市
  if (out && asOf >= out) return false; // 已退市
  // 无退市日但状态为 0：说明已退市、日期未知 → 一律排除（否则会拿「未来才知道的退市」当在市）
  if (!out && f.listStatus === 0) return false;
  return true;
}

/** 池子是否具备时点判定能力（全库任一标的带 ipo/out 即认为部分可用） */
export function hasPointInTimeFacts(facts: ListingFacts[]): boolean {
  return facts.some((f) => (f.ipoDate ?? '') !== '' || (f.outDate ?? '') !== '');
}

/**
 * 确定性洗牌（Fisher-Yates + mulberry32）。
 *
 * 为什么不用 ORDER BY code LIMIT：静态审计实测，那条 SQL 取到的是「沪市主板代码段前 N 只」，
 * 深市/创业板/科创板一只都没有 —— 样本代表性比抽样误差严重得多。
 * 用固定种子洗牌，既能覆盖全市场，又保证「同种子同样本」（可复现），比 RANDOM() 更适合回测。
 */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = items.slice();
  let state = (seed >>> 0) || 1;
  const next = (): number => {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

/** 默认抽样种子：写死而非取当前时间，保证「同配置重跑 = 同样本」 */
export const DEFAULT_POOL_SEED = 20261201;

/** 抽样后的人数上限兜底（防止 0 传成「无限」时把全库塞进内存） */
export function clampSeed(seed: number | undefined): number {
  const n = Number(seed);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POOL_SEED;
  return Math.floor(n) >>> 0;
}
