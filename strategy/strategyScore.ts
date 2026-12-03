import type { DailyBar } from '../src/shared/types/stock';
import type { FamilyFactor, Signal, SignalType, StrategyId } from '../src/shared/types/signal';
import { lastDefined, maSeries } from './indicators';
import { familyOfType } from './familyScore';

/**
 * 策略专属评分（v0.9.61）—— 纯函数，不碰 Electron / 不读库 / 只用**决策日之前的 K 线**。
 *
 * ## 为什么废掉「统一 100 分制」
 * v0.9.59 已把榜单拆成两个家族，但仍然是「族内共用一把尺子」。实际运行里两个趋势策略的
 * 有效因子并不相同：海龟突破的命门是「突破幅度 + 放量」，均线多头看的是「动量 + 长期均线斜率」；
 * 断板反包看「跌得够深 + 缩量 + 贴支撑」，N 字反包还得看「反包力度」。
 * 用同一组权重给它们打分，等于把「谁更符合均线多头」当成「谁更好」。
 *
 * 本模块给出**每个策略自己的维度与权重**，分数只在**本策略的 Tab 内**可比：
 *   · 趋势/突破类：20 日动量、相对量能、MA60 斜率（+ 各自专属：突破幅度 / MA20 斜率 / 收盘位置）
 *   · 反转/反包类：N 日跌幅、BIAS 乖离、缩量程度、支撑位距离（+ 收盘位置）
 *
 * ## 五条诚实边界（UI 必须能查到）
 * ① 分数是**排序工具**，不是收益预测；同一只票在 A 策略 Tab 90 分、在 B 策略 Tab 40 分是正常的；
 * ② 权重是经验值，**没有做参数寻优**（做了就会过拟合到这段历史）；
 * ③ 所有因子只用已发生的收盘/成交量，**不含板块真值、不含未来数据**，因此可复算；
 * ④ 因子归一区间（如「20 日动量 ±20% 打满」）同样是经验值，边界会随市场波动特征漂移；
 * ⑤ 某个策略没启用/没命中时榜单是「0 信号」，**不补票、不凑数**。
 */

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const clamp100 = (x: number): number => Math.max(0, Math.min(100, x));
const round100 = (x: number): number => Math.round(clamp100(x));

/** 因子库的键（全部可由日线复算） */
export type StrategyFactorKey =
  | 'mom20' // 20 日动量
  | 'ma20Slope' // MA20 斜率（近 20 根）
  | 'ma60Slope' // MA60 斜率（近 20 根）
  | 'rvol5' // 相对量能（近 5 日均量 ÷ 前 20 日均量）
  | 'breakout20' // 突破幅度（收盘 ÷ 前 20 日最高收盘 − 1）
  | 'drop20' // N 日跌幅（20 日累计跌幅，正数）
  | 'dd20' // 回撤幅度（距近 20 日最高收盘的回撤，负数）
  | 'bias20' // BIAS 乖离（收盘相对 MA20）
  | 'shrink3' // 缩量程度（近 3 日均量 ÷ 前 20 日均量）
  | 'supportDist' // 距最近有效支撑的距离
  | 'closePos'; // 当日收盘在日内区间的位置

export const FACTOR_LABELS: Record<StrategyFactorKey, string> = {
  mom20: '20日动量',
  ma20Slope: 'MA20斜率',
  ma60Slope: 'MA60斜率',
  rvol5: '相对量能',
  breakout20: '突破幅度',
  drop20: 'N日跌幅',
  dd20: '回撤幅度',
  bias20: 'BIAS乖离',
  shrink3: '缩量程度',
  supportDist: '支撑距离',
  closePos: '收盘位置',
};

export interface StrategyDim {
  key: StrategyFactorKey;
  /** 榜单列名（沿用因子短名，避免两套叫法） */
  label: string;
  weight: number;
}

export interface StrategyScoreProfile {
  /** 分数标签（如「多头动量分」），UI 直接展示，避免所有 Tab 都叫「评分」 */
  label: string;
  /** 口径一句话（UI 原样展示，让用户知道这把尺子量什么） */
  method: string;
  dims: StrategyDim[];
}

const dim = (key: StrategyFactorKey, weight: number): StrategyDim => ({
  key,
  label: FACTOR_LABELS[key],
  weight,
});

/**
 * 8 个内置策略各自的维度与权重。
 * ★ 与 `SignalType` 家族口径一致（趋势/突破 → 动量量能轴；反转/反包 → 超跌缩量轴），
 *   但**同一家族内每个策略的权重与维度并不相同**，这是本版的核心变更。
 */
export const STRATEGY_PROFILES: Record<string, StrategyScoreProfile> = {
  maBullish: {
    label: '多头动量分',
    method: '20日动量 35% + MA60斜率 25% + 相对量能 20% + 收盘位置 20%（均线多头要的是「趋势还在 + 量还在」）',
    dims: [dim('mom20', 0.35), dim('ma60Slope', 0.25), dim('rvol5', 0.2), dim('closePos', 0.2)],
  },
  trendFollower: {
    label: '趋势延续分',
    method: '20日动量 30% + MA60斜率 25% + MA20斜率 20% + 相对量能 15% + 收盘位置 10%（延续看「长短均线同向」）',
    dims: [
      dim('mom20', 0.3),
      dim('ma60Slope', 0.25),
      dim('ma20Slope', 0.2),
      dim('rvol5', 0.15),
      dim('closePos', 0.1),
    ],
  },
  turtleBreakout: {
    label: '突破强度分',
    method: '突破幅度 40% + 相对量能 25% + MA60斜率 20% + 20日动量 15%（海龟的核心是「真的破了 + 放量确认」）',
    dims: [
      dim('breakout20', 0.4),
      dim('rvol5', 0.25),
      dim('ma60Slope', 0.2),
      dim('mom20', 0.15),
    ],
  },
  maVolume: {
    label: '放量突破分',
    method: '相对量能 40% + 突破幅度 30% + 20日动量 20% + MA60斜率 10%（放量在前，突破在后）',
    dims: [
      dim('rvol5', 0.4),
      dim('breakout20', 0.3),
      dim('mom20', 0.2),
      dim('ma60Slope', 0.1),
    ],
  },
  limitUpReversal: {
    label: '断板反包分',
    method: 'N日跌幅 30% + BIAS乖离 25% + 缩量 20% + 支撑距离 15% + 收盘位置 10%（跌透、缩量、贴支撑、收在日内高位）',
    dims: [
      dim('drop20', 0.3),
      dim('bias20', 0.25),
      dim('shrink3', 0.2),
      dim('supportDist', 0.15),
      dim('closePos', 0.1),
    ],
  },
  nShapeReversal: {
    label: 'N字反包分',
    method: 'N日跌幅 30% + BIAS乖离 20% + 缩量 20% + 支撑距离 15% + 收盘位置 15%（反包力度由收盘位置体现）',
    dims: [
      dim('drop20', 0.3),
      dim('bias20', 0.2),
      dim('shrink3', 0.2),
      dim('supportDist', 0.15),
      dim('closePos', 0.15),
    ],
  },
  uptrendLimitDown: {
    label: '跌停反包分',
    method: '回撤幅度 30% + 收盘位置 25% + 支撑距离 25% + 缩量 20%'
      + '（强势股急跌反包：看「从近期高点回调多少 + 反包力度 + 支撑未破」；'
      + '它的 20 日累计收益常为正，用「N日跌幅」量会恒为 0，故改用回撤幅度）',
    dims: [
      dim('dd20', 0.3),
      dim('closePos', 0.25),
      dim('supportDist', 0.25),
      dim('shrink3', 0.2),
    ],
  },
  shortTermReversal: {
    label: '短期反转分',
    method: 'N日跌幅 35% + BIAS乖离 25% + 缩量 25% + 支撑距离 15%（超跌是前提，缩量是筹码，支撑是底线）',
    dims: [
      dim('drop20', 0.35),
      dim('bias20', 0.25),
      dim('shrink3', 0.25),
      dim('supportDist', 0.15),
    ],
  },
  sectorRotation: {
    label: '板块轮动分',
    method: '20日动量 35% + 相对量能 30% + MA20斜率 20% + 收盘位置 15%（轮动看的是资金进场，不是个股形态）',
    dims: [dim('mom20', 0.35), dim('rvol5', 0.3), dim('ma20Slope', 0.2), dim('closePos', 0.15)],
  },
  qualityGrowth: {
    label: '质量成长分',
    method: '20日动量 30% + MA60斜率 30% + MA20斜率 25% + 收盘位置 15%（质量成长不追量能，追趋势的稳定性）',
    dims: [dim('mom20', 0.3), dim('ma60Slope', 0.3), dim('ma20Slope', 0.25), dim('closePos', 0.15)],
  },
  // 首板回调：维度签名刻意与短期反转（跌幅/乖离/缩量/支撑）不同 ——
  // 它量的是「缩量 + 均线仍在上行 + 守住支撑 + 收在日内高位 + 相对量能」，不是超跌反弹。
  firstBoardPullback: {
    label: '首板回调分',
    method: '缩量程度 30% + MA20斜率 25% + 支撑距离 20% + 收盘位置 15% + 相对量能 10%（缩量回踩要的是「量缩、均线未坏、支撑守住」）',
    dims: [
      dim('shrink3', 0.3),
      dim('ma20Slope', 0.25),
      dim('supportDist', 0.2),
      dim('closePos', 0.15),
      dim('rvol5', 0.1),
    ],
  },
};

/** 家族兜底口径（策略无专属 profile 时用它，绝不退回「7 因子总分」） */
const FAMILY_FALLBACK: Record<'trend' | 'reversal', StrategyScoreProfile> = {
  trend: {
    label: '趋势分',
    method: '20日动量 35% + MA60斜率 25% + 相对量能 25% + 收盘位置 15%（通用趋势口径）',
    dims: [dim('mom20', 0.35), dim('ma60Slope', 0.25), dim('rvol5', 0.25), dim('closePos', 0.15)],
  },
  reversal: {
    label: '反转分',
    method: 'N日跌幅 35% + BIAS乖离 25% + 缩量 25% + 支撑距离 15%（通用反转口径）',
    dims: [dim('drop20', 0.35), dim('bias20', 0.25), dim('shrink3', 0.25), dim('supportDist', 0.15)],
  },
};

export function profileOf(strategyId: StrategyId | string, type?: SignalType): StrategyScoreProfile {
  const hit = STRATEGY_PROFILES[String(strategyId)];
  if (hit) return hit;
  return FAMILY_FALLBACK[type ? familyOfType(type) : 'trend'];
}

/** 单因子：原始值 + 归一后的 0~100 分 */
export interface FactorValue {
  key: StrategyFactorKey;
  score: number;
  value: string;
}

/** 支撑位来源标签（UI 要能说清「距哪个支撑」） */
type SupportBasis = 'MA20' | 'MA60' | '近20日低点' | '无';

function avgVolume(bars: DailyBar[], from: number, to: number): number {
  let sum = 0;
  let cnt = 0;
  for (let i = Math.max(0, from); i < Math.min(bars.length, to); i++) {
    sum += bars[i].volume;
    cnt += 1;
  }
  return cnt > 0 ? sum / cnt : 0;
}

/** 均线斜率：MA(t) ÷ MA(t-20) − 1（不足 20 根则用可用跨度，并在 bars 少时自然退化） */
function maSlope(bars: DailyBar[], period: number, span = 20): number | null {
  const series = maSeries(bars, period);
  const now = lastDefined(series);
  if (now === null) return null;
  const backIdx = series.length - 1 - span;
  const back = backIdx >= 0 ? series[backIdx] : null;
  if (back === null || back === undefined || back <= 0) return null;
  return now / back - 1;
}

/** 计算 10 个因子的原始值与归一分数（全部只用已发生 K 线） */
export function computeFactorValues(
  bars: DailyBar[],
): Record<StrategyFactorKey, FactorValue> & { supportBasis: SupportBasis; bars: number } {
  const n = bars.length;
  const last = bars[n - 1];
  const empty: Record<StrategyFactorKey, FactorValue> = {
    mom20: { key: 'mom20', score: 50, value: '—' },
    ma20Slope: { key: 'ma20Slope', score: 50, value: '—' },
    ma60Slope: { key: 'ma60Slope', score: 50, value: '—' },
    rvol5: { key: 'rvol5', score: 50, value: '—' },
    breakout20: { key: 'breakout20', score: 50, value: '—' },
    drop20: { key: 'drop20', score: 50, value: '—' },
    dd20: { key: 'dd20', score: 50, value: '—' },
    bias20: { key: 'bias20', score: 50, value: '—' },
    shrink3: { key: 'shrink3', score: 50, value: '—' },
    supportDist: { key: 'supportDist', score: 50, value: '—' },
    closePos: { key: 'closePos', score: 50, value: '—' },
  };
  if (!last) return { ...empty, supportBasis: '无', bars: 0 };

  const close = last.close;

  // ① 20 日动量
  const baseIdx = Math.max(0, n - 1 - 20);
  const base = bars[baseIdx];
  const mom20 = base && base.close > 0 ? close / base.close - 1 : 0;

  // ② 均线斜率
  const s20 = maSlope(bars, 20);
  const s60 = maSlope(bars, 60);

  // ③ 相对量能 / 缩量
  const recentVol = avgVolume(bars, n - 5, n);
  const recentVol3 = avgVolume(bars, n - 3, n);
  const prevVol = avgVolume(bars, n - 25, n - 5);
  const rvol5 = prevVol > 0 ? recentVol / prevVol : 1;
  const shrink3 = prevVol > 0 ? recentVol3 / prevVol : 1;

  // ④ 突破幅度：与**前 20 日**（不含当日）的最高收盘比
  const prior = bars.slice(Math.max(0, n - 1 - 20), Math.max(0, n - 1));
  const priorHigh = prior.length ? prior.reduce((m, b) => Math.max(m, b.close), -Infinity) : close;
  const breakout20 = priorHigh > 0 ? close / priorHigh - 1 : 0;

  // ⑤ 跌幅 / BIAS
  const drop20 = -mom20;
  const ma20 = lastDefined(maSeries(bars, 20));
  const bias20 = ma20 && ma20 > 0 ? (close - ma20) / ma20 : 0;

  // ⑥ 支撑距离：MA20 / MA60 / 近 20 日低点里**低于现价且最近**的那条
  const win20 = bars.slice(Math.max(0, n - 20));
  const low20 = win20.reduce((m, b) => Math.min(m, b.low), close);
  // 回撤幅度：距近 20 日**最高收盘**的回撤。
  // 为什么单列一个因子：上升趋势里的跌停反包属于「强势股急跌后反包」，
  // 它的 20 日累计收益往往还是正的（实测宏达高科 +21.8%），用「N 日跌幅」量会恒为 0 分，
  // 四个维度全 0 → 榜首 0 分，看起来像 bug，其实是尺子量错了对象。回撤幅度才抓得住这次急跌。
  const high20 = win20.reduce((m, b) => Math.max(m, b.close), close);
  const dd20 = high20 > 0 ? close / high20 - 1 : 0;
  const ma60 = lastDefined(maSeries(bars, 60));
  const candidates: Array<{ v: number; label: SupportBasis }> = [];
  if (ma20 && ma20 > 0) candidates.push({ v: ma20, label: 'MA20' });
  if (ma60 && ma60 > 0) candidates.push({ v: ma60, label: 'MA60' });
  if (low20 > 0) candidates.push({ v: low20, label: '近20日低点' });
  let support: { v: number; label: SupportBasis } = { v: 0, label: '无' };
  for (const c of candidates) {
    if (c.v <= close && (support.v === 0 || c.v > support.v)) support = c;
  }
  // 全在现价上方（已跌破所有支撑）→ 取最近的上方那条，距离记为负，由归一函数扣分
  if (support.v === 0 && candidates.length) {
    support = candidates.reduce((a, b) => (a.v === 0 || b.v < a.v ? b : a));
  }
  const supportDist = support.v > 0 ? (close - support.v) / support.v : 0;

  // ⑦ 收盘位置
  const range = last.high - last.low;
  const closePos = range > 0 ? clamp01((close - last.low) / range) : 0.5;

  const pct = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`;

  const values: Record<StrategyFactorKey, FactorValue> = {
    // 动量 ±20% 打满（A 股 20 日 ±20% 已是强趋势/深跌的分界）
    mom20: { key: 'mom20', score: round100(50 + mom20 * 250), value: pct(mom20) },
    // 斜率 ±10% 打满
    ma20Slope: { key: 'ma20Slope', score: round100(50 + (s20 ?? 0) * 500), value: s20 === null ? '—' : pct(s20) },
    ma60Slope: { key: 'ma60Slope', score: round100(50 + (s60 ?? 0) * 500), value: s60 === null ? '—' : pct(s60) },
    // 量能：0.6 倍 → 0 分，1.5 倍 → 100 分
    rvol5: { key: 'rvol5', score: round100(((rvol5 - 0.6) / 0.9) * 100), value: `${rvol5.toFixed(2)} 倍` },
    // 突破：0% = 50 分（刚好到前高），+10% = 100 分
    breakout20: {
      key: 'breakout20',
      score: round100(50 + breakout20 * 500),
      value: prior.length ? pct(breakout20) : '—',
    },
    // 跌幅：跌 30% 打满（深跌区间）
    drop20: { key: 'drop20', score: round100((drop20 / 0.3) * 100), value: pct(-drop20) },
    // 回撤：跌 15% 打满（强势股回调 15% 已是深度）
    dd20: { key: 'dd20', score: round100((-dd20 / 0.15) * 100), value: pct(dd20) },
    // BIAS：-15% 打满（深度负乖离＝超跌）
    bias20: { key: 'bias20', score: round100((-bias20 / 0.15) * 100), value: pct(bias20) },
    // 缩量：0.5 倍打满，1.2 倍及以上记 0（放量下跌是恐慌，不是缩量整理）
    shrink3: { key: 'shrink3', score: round100(((1.2 - shrink3) / 0.7) * 100), value: `${shrink3.toFixed(2)} 倍` },
    // 支撑：贴着支撑（0~10%）得分最高；跌破 3% 记 0，不奖励破位
    supportDist: {
      key: 'supportDist',
      score:
        supportDist >= 0
          ? round100((1 - supportDist / 0.1) * 100)
          : round100((1 + supportDist / 0.03) * 100),
      value: support.label === '无' ? '—' : `距${support.label} ${pct(supportDist)}`,
    },
    closePos: { key: 'closePos', score: round100(closePos * 100), value: `${(closePos * 100).toFixed(0)}%` },
  };

  return { ...values, supportBasis: support.label, bars: n };
}

/** 按 profile 加权（权重和不必等于 1，内部归一，避免手写权重凑不满导致满分不满 100） */
export function scoreFactors(
  vals: Record<StrategyFactorKey, FactorValue>,
  profile: StrategyScoreProfile,
): FamilyFactor[] {
  const sumW = profile.dims.reduce((s, d) => s + d.weight, 0) || 1;
  return profile.dims.map((d) => ({
    key: d.key,
    label: d.label,
    value: vals[d.key]?.value ?? '',
    score: vals[d.key]?.score ?? 50,
    weight: d.weight / sumW,
  }));
}

export interface StrategyScoreResult {
  score: number;
  factors: FamilyFactor[];
  label: string;
  method: string;
}

/** 单一入口：给定 K 线与策略 id，算出该策略自己的 0~100 分与因子明细 */
export function computeStrategyScore(
  bars: DailyBar[],
  strategyId: StrategyId | string,
  type?: SignalType,
  precomputed?: ReturnType<typeof computeFactorValues>,
): StrategyScoreResult {
  const profile = profileOf(strategyId, type);
  // v0.9.69：注解层要同时用 vals 写 extra.bias20（共振池右侧高危标签），
  // 允许复用已算好的 vals，避免对同一只票做两遍因子计算。
  const vals = precomputed ?? computeFactorValues(bars);
  const factors = scoreFactors(vals, profile);
  const score = round100(factors.reduce((s, f) => s + f.score * f.weight, 0));
  return { score, factors, label: profile.label, method: profile.method };
}

/**
 * 给信号补上策略专属分（原地写入并返回）。
 * ★ 必须**在有 bars 的地方**调用（Worker / 主进程兜底 / 回测），渲染层算不了。
 * ★ 与 `annotateFamily` 并存：familyScore 保留（家族榜单/历史兼容），
 *   strategyScore 是 v0.9.61 榜单的排序键与展示键。
 */
export function annotateStrategyScore(sig: Signal, bars: DailyBar[]): Signal {
  const vals = computeFactorValues(bars);
  const res = computeStrategyScore(bars, sig.strategyId, sig.type, vals);
  sig.strategyScore = res.score;
  sig.strategyFactors = res.factors;
  sig.strategyScoreLabel = res.label;
  sig.strategyScoreMethod = res.method;
  // v0.9.69：把 MA20 正乖离以**小数**写进 extra，供共振池判「右侧高危」。
  // 这是已发生 K 线的派生量，不是新信号；读不到时 resonanceRisk 会宁可不打标签。
  const biasText = vals.bias20?.value ?? '';
  const bias = Number.parseFloat(biasText);
  if (/%$/.test(biasText) && Number.isFinite(bias)) {
    sig.extra = { ...sig.extra, bias20: +(bias / 100).toFixed(6) };
  }
  // v0.9.70：把 20 日涨幅（mom20 = 收盘 / 20 日前收盘 - 1）以小数写进 extra，
  // 供共振池判「高位追涨」第二口径（≥35%）。同一 vals，不重复算因子。
  const momText = vals.mom20?.value ?? '';
  const mom = Number.parseFloat(momText);
  if (/%$/.test(momText) && Number.isFinite(mom)) {
    sig.extra = { ...sig.extra, ret20: +(mom / 100).toFixed(6) };
  }
  return sig;
}

/** 排序键兜底：没有专属分时退回家族分，绝不拿 0 分把票排到末尾 */
export function strategyScoreOf(
  sig: Pick<Signal, 'strategyScore' | 'familyScore' | 'score'>,
): number {
  if (typeof sig.strategyScore === 'number' && Number.isFinite(sig.strategyScore)) {
    return sig.strategyScore;
  }
  if (typeof sig.familyScore === 'number' && Number.isFinite(sig.familyScore)) {
    return sig.familyScore;
  }
  return sig.score;
}
