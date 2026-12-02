import type { DailyBar } from '../src/shared/types/stock';
import type {
  FamilyFactor,
  ScoreBreakdown,
  Signal,
  SignalType,
  StrategyFamily,
} from '../src/shared/types/signal';
import { maSeries, lastDefined } from './indicators';

/**
 * 策略家族分（v0.9.59）—— 纯函数，不碰 Electron / 不读库 / 不产生新预测。
 *
 * ## 为什么要分族打分
 * 原 `weightedScore` 的 7 因子里，趋势 0.25 + 相对强度 0.15 + 量能 0.15 = **0.55 的权重
 * 奖励「已经涨上去的股票」**。用同一把尺子给「超跌企稳」的反转票打分，反转票在 trend /
 * strength 两轴上天然低分，于是同一个榜单里趋势票系统性碾压反转票 —— 这不是说趋势票更好，
 * 而是**尺子只量一个方向**。本模块把榜单拆成两个家族，各自用各自的尺子：
 *
 *   · trend（趋势/突破）：沿用动量 + 量能口径，但提高这两项权重（0.75），弱化板块/波动；
 *   · reversal（反转/反包）：**完全剔除 trend / strength 两轴**，改由四个反转专用因子构成
 *     —— 超跌幅度、缩量程度、企稳形态完美度、所处位置。四者全部只用决策日之前已发生的 K 线，
 *     无未来函数；回测链路同样可复算（不含板块真值）。
 *
 * ## 诚实边界（UI 必须原样展示）
 * ① 家族分是**排序工具**，不是收益预测，更不是「分数高就会涨」；
 * ② 反转四因子对「断板反包 / N 字反包」是**近似口径**：这两类本质是强势股回调后的二次启动，
 *    并非深跌反转，它们的「超跌」实际是「距近 60 日高点的回撤」，与短期反转的「20 日累计跌幅」
 *    共用同一个轴但含义略有差异，已在该因子的 value 里如实标出两个原始值；
 * ③ 权重是经验值，不是最优解，也没有做参数寻优（做了就会过拟合到这段历史）。
 */

export const FAMILY_LABELS: Record<StrategyFamily, string> = {
  trend: '趋势 / 突破',
  reversal: '反转 / 反包',
};

/** 家族归属：SignalType 单向映射（唯一真源，前端与后端共用） */
export function familyOfType(t: SignalType): StrategyFamily {
  return t === 'trend' || t === 'breakout' ? 'trend' : 'reversal';
}

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const clamp100 = (x: number): number => Math.max(0, Math.min(100, Math.round(x)));

/** 趋势家族分：动量（趋势排列 + 相对强度）与量能合计 0.75，板块轴刻意不参与 */
export function trendFamilyScore(b: ScoreBreakdown): number {
  const w = {
    trend: 0.3,
    volume: 0.25,
    strength: 0.2,
    fund: 0.1,
    pattern: 0.1,
    volatility: 0.05,
  };
  const s =
    b.trend * w.trend +
    b.volume * w.volume +
    b.strength * w.strength +
    b.fund * w.fund +
    b.pattern * w.pattern +
    b.volatility * w.volatility;
  return clamp100(s);
}

/** 趋势家族分因子明细（与 trendFamilyScore 同一组权重，避免「分数与明细两套口径」） */
export function trendFactors(b: ScoreBreakdown): { factors: FamilyFactor[]; score: number } {
  const rows: Array<[keyof ScoreBreakdown, string, number]> = [
    ['trend', '趋势排列/动量', 0.3],
    ['volume', '量能配合', 0.25],
    ['strength', '相对强度(20日)', 0.2],
    ['fund', '资金流向(代理)', 0.1],
    ['pattern', '形态加成', 0.1],
    ['volatility', '低波动', 0.05],
  ];
  const factors: FamilyFactor[] = rows.map(([k, label, weight]) => ({
    key: k,
    label,
    value: String(Math.round(b[k])),
    score: Math.round(b[k]),
    weight,
  }));
  return { factors, score: trendFamilyScore(b) };
}

/** 反转四因子的中间量（导出便于单测直接断言，不用从文案里抠数字） */
export interface ReversalRaw {
  /** 近 20 日累计跌幅（负数） */
  cumRet20: number;
  /** 距近 60 日最高收盘的回撤（负数） */
  drawdown60: number;
  /** 近 3 日均量 ÷ 前 20 日均量 */
  shrinkRatio: number;
  /** 当日收盘在日内区间的位置（0=最低，1=最高） */
  closePos: number;
  /** 当日是否收阳 */
  isUp: boolean;
  /** 收盘是否站上 MA5 */
  aboveMa5: boolean;
  /** 近 3 日是否不再创新低 */
  noNewLow: boolean;
  /** 近 60 日价格区间分位（0=区间最低，1=区间最高） */
  pricePos60: number;
  /** 样本根数（不足时因子会降级） */
  bars: number;
}

export function reversalRaw(bars: DailyBar[]): ReversalRaw {
  const n = bars.length;
  const last = bars[n - 1];
  const empty: ReversalRaw = {
    cumRet20: 0, drawdown60: 0, shrinkRatio: 1, closePos: 0.5,
    isUp: false, aboveMa5: false, noNewLow: false, pricePos60: 0.5, bars: n,
  };
  if (!last) return empty;

  // ① 超跌：20 日累计 + 距 60 日高点回撤，两个口径各占一半
  const baseIdx = Math.max(0, n - 1 - 20);
  const base = bars[baseIdx];
  const cumRet20 = base && base.close > 0 ? last.close / base.close - 1 : 0;
  const win60 = bars.slice(Math.max(0, n - 60));
  const high60 = win60.reduce((m, b) => Math.max(m, b.close), last.close);
  const low60 = win60.reduce((m, b) => Math.min(m, b.low), last.low);
  const drawdown60 = high60 > 0 ? last.close / high60 - 1 : 0;

  // ② 缩量：回调期（近 3 日）均量 vs 之前 20 日均量
  const avg = (from: number, to: number): number => {
    let sum = 0;
    let cnt = 0;
    for (let i = Math.max(0, from); i < Math.min(n, to); i++) {
      sum += bars[i].volume;
      cnt += 1;
    }
    return cnt > 0 ? sum / cnt : 0;
  };
  const recentVol = avg(n - 3, n);
  const prevVol = avg(n - 23, n - 3);
  const shrinkRatio = prevVol > 0 ? recentVol / prevVol : 1;

  // ③ 企稳形态：收阳 + 收盘位置 + 站上 MA5 + 不创新低
  const range = last.high - last.low;
  const closePos = range > 0 ? clamp01((last.close - last.low) / range) : 0.5;
  const ma5 = lastDefined(maSeries(bars, 5));
  const aboveMa5 = ma5 !== null && last.close > ma5;
  const minLow3 = Math.min(last.low, bars[n - 2]?.low ?? last.low, bars[n - 3]?.low ?? last.low);
  const minLowBefore = Math.min(
    bars[n - 4]?.low ?? last.low,
    bars[n - 5]?.low ?? last.low,
  );
  const noNewLow = n >= 5 ? minLow3 >= minLowBefore : true;

  // ④ 位置：60 日区间分位（越低＝越靠底部，反弹空间越大）
  const pricePos60 = high60 > low60 ? clamp01((last.close - low60) / (high60 - low60)) : 0.5;

  return { cumRet20, drawdown60, shrinkRatio, closePos, isUp: last.close > last.open, aboveMa5, noNewLow, pricePos60, bars: n };
}

/**
 * 反转家族分：**刻意不含 trend / strength**。
 * 权重为经验值：超跌 0.35（前提）> 企稳 0.30（时机）= 缩量 0.25（筹码）> 位置 0.10（空间）。
 */
export function reversalFamilyScore(raw: ReversalRaw): number {
  return reversalFactors(raw).score;
}

export function reversalFactors(raw: ReversalRaw): { factors: FamilyFactor[]; score: number } {
  // 超跌：20 日跌 30% 或 距 60 日高点回撤 40% 各自打满，各占一半
  const cumScore = clamp01(-raw.cumRet20 / 0.3) * 100;
  const ddScore = clamp01(-raw.drawdown60 / 0.4) * 100;
  const oversold = clamp100(0.5 * cumScore + 0.5 * ddScore);

  // 缩量：回调期量能萎缩到 0.5 倍打满；放到 1.2 倍及以上记 0（放量下跌＝恐慌，不是缩量整理）
  const shrink = clamp100(clamp01((1.2 - raw.shrinkRatio) / 0.7) * 100);

  // 企稳形态：收阳 35 + 收盘位置 35 + 站上 MA5 20 + 不创新低 10
  const stabilize = clamp100(
    (raw.isUp ? 35 : 0) + raw.closePos * 35 + (raw.aboveMa5 ? 20 : 0) + (raw.noNewLow ? 10 : 0),
  );

  // 位置：越靠 60 日区间底部得分越高
  const room = clamp100((1 - raw.pricePos60) * 100);

  const factors: FamilyFactor[] = [
    {
      key: 'oversold',
      label: '超跌幅度',
      value: `20日 ${(raw.cumRet20 * 100).toFixed(1)}% / 距高 ${(raw.drawdown60 * 100).toFixed(1)}%`,
      score: oversold,
      weight: 0.35,
    },
    {
      key: 'stabilize',
      label: '企稳形态',
      value: `${raw.isUp ? '收阳' : '收阴'} · 收盘位置 ${(raw.closePos * 100).toFixed(0)}%${raw.aboveMa5 ? ' · 站上MA5' : ''}${raw.noNewLow ? ' · 未创新低' : ''}`,
      score: stabilize,
      weight: 0.3,
    },
    {
      key: 'shrink',
      label: '缩量程度',
      value: `${raw.shrinkRatio.toFixed(2)} 倍`,
      score: shrink,
      weight: 0.25,
    },
    {
      key: 'room',
      label: '所处位置',
      value: `60日区间 ${(raw.pricePos60 * 100).toFixed(0)}% 分位`,
      score: room,
      weight: 0.1,
    },
  ];

  const s =
    oversold * 0.35 + stabilize * 0.3 + shrink * 0.25 + room * 0.1;
  return { factors, score: clamp100(s) };
}

/**
 * 给信号补上家族归属与家族分（原地写入并返回，便于链式使用）。
 *
 * ★ 必须在**有 bars 的地方**调用（Worker / 主进程兜底 / 回测），
 *   因为反转因子要用 K 线；渲染层只消费结果，自己算不了。
 * ★ 增量极小：只对已命中的信号（通常几十条）做一次 O(60) 计算，不影响选股耗时。
 */
export function annotateFamily(sig: Signal, bars: DailyBar[]): Signal {
  const family = familyOfType(sig.type);
  sig.family = family;
  if (family === 'trend') {
    if (sig.breakdown) {
      const { factors, score } = trendFactors(sig.breakdown);
      sig.familyFactors = factors;
      sig.familyScore = score;
    } else {
      sig.familyScore = sig.score;
      sig.familyFactors = [];
    }
    return sig;
  }
  if (bars.length === 0) {
    sig.familyScore = sig.score;
    sig.familyFactors = [];
    return sig;
  }
  const { factors, score } = reversalFactors(reversalRaw(bars));
  sig.familyFactors = factors;
  sig.familyScore = score;
  return sig;
}

/** 家族分兜底：老信号（无 familyScore）退回总分，绝不拿 0 分把票排到末尾 */
export function familyScoreOf(sig: Pick<Signal, 'score' | 'familyScore'>): number {
  return typeof sig.familyScore === 'number' && Number.isFinite(sig.familyScore)
    ? sig.familyScore
    : sig.score;
}
