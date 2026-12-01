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
import type { Stratum } from '../src/shared/types/audit';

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

/* ===================== 分层抽样（v0.9.40） ===================== */

/**
 * 板块归属：把代码前缀映射成「样本层」。
 *
 * 为什么必须分层：纯随机抽样在 500 只规模下，科创板（约 580 只 / 全市场 5566 ≈ 10%）
 * 期望只进 50 只，且方差大；一旦某层样本过薄，回测结论就可能只是「这层没抽到」。
 * 分层抽样保证每层按真实比例进入，让「样本代表全市场」这件事**可被检查**而不是被宣称。
 */
export function marketBucketOf(code: string): string {
  const c = (code ?? '').trim();
  if (c.startsWith('sh.688')) return 'sh-star'; // 科创板
  if (c.startsWith('sh.6')) return 'sh-main'; // 沪市主板
  if (c.startsWith('sz.300') || c.startsWith('sz.301')) return 'sz-gem'; // 创业板
  if (c.startsWith('sz.0')) return 'sz-main'; // 深市主板（含原中小板）
  if (c.startsWith('bj.')) return 'bj'; // 北交所
  return 'other';
}

export interface StratumInfo extends Stratum {}

/** 字符串 → 稳定的 32 位种子扰动（让不同层用不同洗牌序列，但整体仍可复现） */
function mixSeed(seed: number, key: string): number {
  let h = 0x811c9dc5 ^ (seed >>> 0);
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * 按层比例抽样：层内配额用「最大余数法」分配，层内用确定性洗牌取前 N 个。
 *
 * 三条保证：
 *  ① 同种子 + 同输入 → 完全同样的样本（可复现，且与输入顺序无关）；
 *  ② 层内不会因为代码排序而只取到某一代码段（洗牌后再取）；
 *  ③ 某层标的不足配额时，把余量让给还有余量的层（不会凭空造样本，也不会白扔配额）。
 */
export function stratifiedSample<T>(
  items: readonly T[],
  cap: number,
  keyOf: (t: T) => string,
  seed: number,
): { picked: T[]; strata: Stratum[] } {
  const limit = Math.max(0, Math.floor(cap));
  if (limit === 0 || items.length === 0) return { picked: [], strata: [] };
  if (items.length <= limit) {
    return {
      picked: items.slice(),
      strata: buildStrata(items, items, keyOf),
    };
  }

  // 1) 分组（按层名排序，保证分配过程本身确定）
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = keyOf(it);
    const arr = groups.get(k);
    if (arr) arr.push(it);
    else groups.set(k, [it]);
  }
  const keys = [...groups.keys()].sort();

  // 2) 最大余数法分配配额
  const quota = new Map<string, number>();
  let assigned = 0;
  const fracs: { k: string; frac: number }[] = [];
  for (const k of keys) {
    const n = groups.get(k)!.length;
    const exact = (limit * n) / items.length;
    const base = Math.min(n, Math.floor(exact));
    quota.set(k, base);
    assigned += base;
    if (base < n) fracs.push({ k, frac: exact - Math.floor(exact) });
  }
  fracs.sort((a, b) => b.frac - a.frac || a.k.localeCompare(b.k));
  let surplus = limit - assigned;

  // 3) 余量按小数部分降序补，补满为止（层内不足则跳过，继续给下一层）
  for (const f of fracs) {
    if (surplus <= 0) break;
    const cur = quota.get(f.k) ?? 0;
    if (cur < groups.get(f.k)!.length) {
      quota.set(f.k, cur + 1);
      surplus -= 1;
    }
  }
  // 4) 仍有余量（某些层被夹到上限）→ 再扫一轮，直到补不进去
  while (surplus > 0) {
    let progressed = false;
    for (const k of keys) {
      if (surplus <= 0) break;
      const cur = quota.get(k) ?? 0;
      if (cur < groups.get(k)!.length) {
        quota.set(k, cur + 1);
        surplus -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  // 5) 层内确定性洗牌后取配额
  const picked: T[] = [];
  for (const k of keys) {
    const arr = groups.get(k)!;
    const q = quota.get(k) ?? 0;
    if (q <= 0) continue;
    picked.push(...seededShuffle(arr, mixSeed(seed, k)).slice(0, q));
  }
  return { picked, strata: buildStrata(items, picked, keyOf) };
}

function buildStrata<T>(universe: readonly T[], picked: readonly T[], keyOf: (t: T) => string): Stratum[] {
  const u = new Map<string, number>();
  for (const it of universe) {
    const k = keyOf(it);
    u.set(k, (u.get(k) ?? 0) + 1);
  }
  const p = new Map<string, number>();
  for (const it of picked) {
    const k = keyOf(it);
    p.set(k, (p.get(k) ?? 0) + 1);
  }
  return [...u.keys()]
    .sort()
    .map((k) => ({ key: k, universe: u.get(k) ?? 0, picked: p.get(k) ?? 0 }));
}
