import type { DailyBar } from '../src/shared/types/stock';
import { isLimitDownStrict, limitUpRatio } from './indicators';

/**
 * 恐慌流动性与波动率（v0.9.45）—— 纯函数、零 IO。
 *
 * ★ 这个文件解决两件「一直没建模、但一直在让纸面成绩变好看」的事：
 *
 *   ① **跌停时卖不动**。v0.9.41 起回测对「退市整理期」按一个**静态**折价
 *      （`delistVolumeFactor`，默认 0.2）限制每日可卖量，但那是「整理期内每天都打两折」。
 *      真实世界不是这样：整理期首日（无涨跌幅）成交极活跃，第二天开始连续跌停才真正枯竭，
 *      而且**越跌越枯竭**——第二天能卖掉的可能只有首日的四分之一。静态折价把「第三天已经
 *      根本卖不出去」这种情况平均掉了，方向恰好是「跑得掉」，属于系统性乐观偏差。
 *      这里改成按**连续跌停天数**指数衰减：`可卖量 = 成交量 × 折价 × 衰减^(连续跌停天数)`。
 *
 *   ② **冲击成本不看波动率**。v0.9.44 的冲击模型是 `系数 × √参与率`，把「一只日波动 1%
 *      的大盘股」和「一只日波动 8% 的妖股」当成一样的东西。同样的参与率下，后者真实冲击
 *      要大得多 —— 因为盘口深度按波动率收缩。这里加一个波动率乘数：`σ / σ参考`，夹在
 *      [0.5, 3] 之间。夹边界的理由：日 K 只能给出一个粗估的 σ，不夹的话极端值会把
 *      单笔成本放大到失真，反而变成另一种编数字。
 *
 * ★ 未建模（写在明面上，不假装做了）：
 *   · 跌停封单的大小与排队位置（日 K 看不到封单量）；
 *   · 盘中打开跌停后重新封上（一天里卖得掉多少取决于那几分钟，日 K 无法分辨）；
 *   · 涨跌停对**买入**容量的影响（连续涨停也买不进，但那是「价格不可得」，
 *     已由 paperFill 的一字涨停判定挡住，不属于容量问题）。
 */

/** 连续跌停时每日可卖量的衰减基数（第二天的可卖量 = 首日 × 该值，逐日相乘） */
export const DEFAULT_LIMIT_DOWN_DECAY = 0.5;

/** 冲击成本里的「正常波动率」参考值：日波动 2% 视为乘数 1.0 */
export const DEFAULT_VOL_REF = 0.02;

/** 波动率乘数下界（再低也不会比正常股便宜一半以上） */
export const VOL_MULT_MIN = 0.5;

/** 波动率乘数上界（再高也不按 3 倍以上惩罚，日 K 的 σ 撑不起这个精度） */
export const VOL_MULT_MAX = 3;

/** 估 σ 的默认窗口（交易日） */
export const DEFAULT_VOL_WINDOW = 20;

/** 少于这么多根收益率样本时不给 σ（样本太少的标准差比拍的还不可靠） */
export const MIN_VOL_SAMPLES = 5;

/** 连续跌停最多往回数几天（再长也早就没有成交量了，且防止数据异常把 streak 拉爆） */
const MAX_STREAK_SCAN = 10;

function finitePositive(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 日收益率的总体标准差（σ）。
 *
 * 用 `close / preClose - 1` 而不是「相邻 close 相除」：`preClose` 是交易所给的昨收，
 * 除权日不会凭空产生一个巨大跳空（用 close 连乘会在每次分红送股时给出假波动）。
 *
 * @param bars  升序 K 线
 * @param endDate 截止日（含）；为空表示用全部
 * @param window 窗口长度（交易日）
 * @returns σ；样本不足返回 `null`（**不返回 0** —— 0 会被当成「没波动」，那是编的）
 */
export function dailyVolOf(
  bars: readonly DailyBar[],
  endDate?: string | null,
  window = DEFAULT_VOL_WINDOW,
): number | null {
  if (!bars.length) return null;
  const n = Math.max(MIN_VOL_SAMPLES, Math.floor(Number(window) || DEFAULT_VOL_WINDOW));
  const rets: number[] = [];
  for (let i = bars.length - 1; i >= 0 && rets.length < n; i -= 1) {
    const b = bars[i]!;
    if (!b.date) continue;
    if (endDate && b.date > endDate) continue;
    const pre = finitePositive(b.preClose);
    const close = finitePositive(b.close);
    if (!pre || !close) continue;
    rets.push(close / pre - 1);
  }
  if (rets.length < MIN_VOL_SAMPLES) return null;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const varSum = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0);
  const sd = Math.sqrt(varSum / rets.length);
  return Number.isFinite(sd) && sd > 0 ? sd : null;
}

/**
 * 波动率乘数（≥ 0）。σ 缺失 → **1.0**（不施加，也不假装低波动）。
 * 夹在 [min, max]：日 K 的 σ 只是粗估，不夹边会把单笔成本放大到失真。
 */
export function volMultiplierOf(
  sigma: number | null | undefined,
  ref = DEFAULT_VOL_REF,
  min = VOL_MULT_MIN,
  max = VOL_MULT_MAX,
): number {
  const s = Number(sigma);
  if (!Number.isFinite(s) || s <= 0) return 1;
  const r = finitePositive(ref) || DEFAULT_VOL_REF;
  const lo = Number.isFinite(min) && min > 0 ? min : VOL_MULT_MIN;
  const hi = Number.isFinite(max) && max >= lo ? max : VOL_MULT_MAX;
  return Math.min(hi, Math.max(lo, s / r));
}

export interface LimitDownStreakInput {
  /** 升序 K 线（该标的） */
  bars: readonly DailyBar[];
  /** 数据库代码（`sh.600519`），用于判涨跌幅档位 */
  code: string;
  /** 名称（判 ST 的 5% 档位） */
  name?: string | null;
  /** 截止交易日（含） */
  upToDate: string;
  /**
   * 某日是否无涨跌幅限制（退市整理期首日）。
   * 该日不存在「跌停」概念，必须把数链断开——否则整理期首日大跌会被当成跌停第一天。
   */
  noLimitOf?: (date: string) => boolean;
  /** 最多往回数几天（默认 10） */
  maxScan?: number;
}

/**
 * 截至某日的**连续跌停天数**（含当日；0 = 当日不是跌停）。
 *
 * 判据用 `isLimitDownStrict`（交易所口径：收盘 ≤ 昨收×(1-ratio)），与涨停池、回测封板判定
 * 同一套函数。当日没有 K 线（停牌）→ 返回 0：谈不上跌停。
 */
export function limitDownStreakOf(input: LimitDownStreakInput): number {
  const bars = input.bars;
  const upTo = String(input.upToDate ?? '');
  if (!bars.length || !upTo) return 0;

  let end = -1;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const d = bars[i]!.date;
    if (!d || d > upTo) continue;
    end = i;
    break;
  }
  if (end < 0) return 0;
  // 当日无 K 线 = 停牌，不是跌停
  if (bars[end]!.date !== upTo) return 0;

  const cap = Math.max(1, Math.floor(Number(input.maxScan ?? MAX_STREAK_SCAN)) || MAX_STREAK_SCAN);
  let streak = 0;
  for (let i = end; i >= 0 && streak < cap; i -= 1) {
    const b = bars[i]!;
    if (input.noLimitOf?.(b.date)) break;
    const ratio = limitUpRatio(input.code, String(input.name ?? ''), b.date);
    if (!isLimitDownStrict(b, ratio)) break;
    streak += 1;
  }
  return streak;
}

/**
 * 一次算出**整条**连续跌停天数序列（与 bars 等长）。
 *
 * 为什么不逐日调 `limitDownStreakOf`：那是「从当日往回数」，全池 5000 只 × 700 根会退化成
 * O(N²)。这里正序一遍 O(N)，回测/回放要把 streak 打到每一天时用它。
 */
export function streakSeriesOf(
  bars: readonly DailyBar[],
  code: string,
  name?: string | null,
  noLimitOf?: (date: string) => boolean,
): number[] {
  const out: number[] = new Array(bars.length).fill(0);
  let streak = 0;
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i]!;
    if (noLimitOf?.(b.date)) {
      streak = 0;
      out[i] = 0;
      continue;
    }
    const ratio = limitUpRatio(code, String(name ?? ''), b.date);
    if (isLimitDownStrict(b, ratio)) streak = Math.min(MAX_STREAK_SCAN, streak + 1);
    else streak = 0;
    out[i] = streak;
  }
  return out;
}

/**
 * 滚动日波动率序列（与 bars 等长，样本不足处为 `null`）。
 *
 * 用**前缀和 + 环形缓冲**增量维护，O(N)；逐日重算窗口是 O(N×20)，全市场会多花几秒。
 * 口径与 `dailyVolOf` 完全一致（都用 close/preClose - 1 的总体标准差），两处不得分叉。
 */
export function volSeriesOf(bars: readonly DailyBar[], window = DEFAULT_VOL_WINDOW): (number | null)[] {
  const n = Math.max(MIN_VOL_SAMPLES, Math.floor(Number(window) || DEFAULT_VOL_WINDOW));
  const out: (number | null)[] = new Array(bars.length).fill(null);
  const buf: number[] = [];
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i]!;
    const pre = finitePositive(b.preClose);
    const close = finitePositive(b.close);
    if (!pre || !close) continue;
    const r = close / pre - 1;
    buf.push(r);
    sum += r;
    sumSq += r * r;
    if (buf.length > n) {
      const old = buf.shift() as number;
      sum -= old;
      sumSq -= old * old;
    }
    if (buf.length < MIN_VOL_SAMPLES) continue;
    const m = buf.length;
    const mean = sum / m;
    const varr = Math.max(0, sumSq / m - mean * mean);
    const sd = Math.sqrt(varr);
    if (sd > 0 && Number.isFinite(sd)) out[i] = sd;
  }
  return out;
}

/**
 * 恐慌衰减系数：连续跌停第 k 天 = `decay^k`。
 *
 * k=1 → decay（首个跌停日就只剩一半流动性：封单大、接盘少）
 * k=2 → decay²（0.25）
 * k=3 → 0.125 …… 到第 4 天基本等于卖不掉，这正是真实退市整理期的样子。
 *
 * `streak <= 0` 返回 1（没有跌停就不打折）。
 */
export function panicLiquidityFactor(streak: number, decay = DEFAULT_LIMIT_DOWN_DECAY): number {
  const s = Math.floor(Number(streak) || 0);
  if (s <= 0) return 1;
  const d = Number(decay);
  const base = Number.isFinite(d) && d > 0 && d <= 1 ? d : DEFAULT_LIMIT_DOWN_DECAY;
  return Math.pow(base, Math.min(s, MAX_STREAK_SCAN));
}

export interface LiquidityFactorInput {
  /** 连续跌停天数（0/缺省 = 不是跌停日） */
  limitDownStreak?: number;
  /** 当日是否落在退市整理期内（整理期整体折价，不只跌停日） */
  inDelistWindow?: boolean;
  /** 整理期折价系数（默认 1 = 不打折；回测传 delistVolumeFactor） */
  delistVolumeFactor?: number;
  /** 跌停衰减基数（默认 0.5） */
  decay?: number;
  /** 是否启用跌停缩量（默认 true；false 只用于对照实验） */
  limitDownLiquidity?: boolean;
}

export interface LiquidityFactorResult {
  /** 可用比例（1 = 完全不受限，0 = 一股都卖不掉） */
  factor: number;
  /** 折减明细 */
  parts: string[];
}

/**
 * 只算「可用比例」，不涉及委托量 —— 需要把同一个比例同时用于「可卖多少股」和
 * 「冲击成本的参与率分母」时用它（两处必须同源，否则同一笔交易会出现
 * 「按缩量算价格、按原始量算手续费」这种自相矛盾）。
 */
export function liquidityFactorOf(input: LiquidityFactorInput): LiquidityFactorResult {
  let factor = 1;
  const parts: string[] = [];

  const dvf = Number(input.delistVolumeFactor);
  if (input.inDelistWindow === true && Number.isFinite(dvf) && dvf >= 0 && dvf < 1) {
    factor *= dvf;
    parts.push(`整理期折价 ${(dvf * 100).toFixed(0)}%`);
  }

  const streak = Math.floor(Number(input.limitDownStreak) || 0);
  if (input.limitDownLiquidity !== false && streak > 0) {
    const panic = panicLiquidityFactor(streak, input.decay);
    factor *= panic;
    parts.push(`连续跌停第 ${streak} 天 ×${panic.toFixed(4)}`);
  }

  if (!Number.isFinite(factor) || factor < 0) factor = 0;
  return { factor: Math.min(1, factor), parts };
}

export interface SellableInput extends LiquidityFactorInput {
  /** 想卖的股数 */
  want: number;
  /** 当日成交量（股） */
  volume: number;
  /** 是否允许零股（卖出允许，A 股规则；默认 true） */
  allowOddLot?: boolean;
}

export interface SellableResult {
  /** 当日实际可卖股数（≤ want） */
  qty: number;
  /** 相对原始成交量的可用比例（1 = 完全不受限） */
  factor: number;
  /**
   * **有效成交量**（股）= 成交量 × factor。
   * 冲击成本的参与率应当用它做分母：缩量之后同样是 1000 股，占「真正能成交的量」的比例更高，
   * 用原始成交量做分母会系统性低估冲击。
   */
  effectiveVolume: number;
  /** 折减明细（写进留痕，事后能回答「凭什么只让我卖这么多」） */
  parts: string[];
  note: string;
}

/**
 * 当日可卖股数（市场约束，不是自律约束 —— `maxVolumePct` 那种用户设的仓位纪律不在这里）。
 *
 * 三段折减按乘法叠加，每一段都有自己的现实依据：
 *   · 整理期整体折价（`delistVolumeFactor`）：退市整理期本身就没有正常流动性；
 *   · 连续跌停衰减（`decay^k`）：越跌越卖不动；
 *   · 成交量缺失（≤0）→ 一股都卖不掉，**不猜**。
 */
export function sellableShares(input: SellableInput): SellableResult {
  const want = Math.max(0, Math.floor(Number(input.want) || 0));
  const vol = Number(input.volume);
  const { factor: rawFactor, parts } = liquidityFactorOf(input);

  if (want <= 0) {
    return { qty: 0, factor: rawFactor, effectiveVolume: 0, parts, note: '想卖的股数为 0，无需折减' };
  }
  if (!Number.isFinite(vol) || vol <= 0) {
    return {
      qty: 0,
      factor: 0,
      effectiveVolume: 0,
      parts,
      note: '当日成交量为 0 或缺失（停牌/数据缺），可卖量为 0 —— 没有分母就不编数字',
    };
  }

  const factor = rawFactor;
  const effectiveVolume = Math.max(0, vol * factor);
  const allowOdd = input.allowOddLot !== false;
  let qty = Math.min(want, Math.floor(effectiveVolume));
  if (!allowOdd) qty = Math.floor(qty / 100) * 100;
  if (qty < 0) qty = 0;

  const note = parts.length
    ? `当日成交量 ${Math.round(vol)} 股，${parts.join(' × ')} → 可卖 ${Math.round(effectiveVolume)} 股`
      + (qty < want ? `（委托 ${want} 股，只能成交 ${qty} 股）` : '')
    : `当日成交量 ${Math.round(vol)} 股，无流动性折减`;

  return { qty, factor, effectiveVolume, parts, note };
}
