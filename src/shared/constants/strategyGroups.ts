import type { StrategyId } from '../types/signal';

/**
 * 策略「因子组」聚类（v0.9.66）—— 共振池去同源的关键。
 *
 * ★ 为什么要分组：旧共振池只数「被几个不同策略命中」，但均线多头/趋势/海龟/放量
 *   底层全是多头量价逻辑（同一批价量因子换个阈值），它们同时选中一只票是**必然**的，
 *   不构成独立证据。主子实机截图里前 7 名清一色这四者，就是典型「伪共振」。
 *
 * 三组口径（按主子 2026-12-03 定义）：
 *  - A 右侧量价：均线多头、趋势选股、海龟突破、均线放量突破 —— 同源多头量价
 *  - B 左侧/情绪：断板反包、N字反包、上升跌停反包、短期反转、首板回调 —— 同源超跌/情绪修复
 *  - C 基本面：质量成长、行业轮动 —— 非价量驱动（行业轮动按「资金/基本面维度」归入，与量价正交）
 *
 * ★ 共振新定义：同一票必须被 **≥2 个不同组** 命中才入池；同组内多策略只算 1 个维度，
 *   不提供额外加分。这样 A 组内部 4 个策略全命中 = 1 维，不是 4 维。
 *
 * ★ 未知策略（未来新增、映射表未登记）一律落到 'other' 独立组：
 *   宁可少算共振，也绝不默认塞进 A 组凑数制造伪共振。
 */
export type FactorGroup = 'volumePrice' | 'sentiment' | 'fundamental' | 'other';

export const FACTOR_GROUP_LABELS: Record<FactorGroup, string> = {
  volumePrice: '量价',
  sentiment: '情绪',
  fundamental: '基本面',
  other: '其他',
};

export const FACTOR_GROUP_COLORS: Record<FactorGroup, string> = {
  volumePrice: 'blue',
  sentiment: 'purple',
  fundamental: 'green',
  other: 'gray',
};

/** 策略 → 因子组。显式登记，未在表内的策略由 strategyGroupOf 降级为 'other'。 */
export const STRATEGY_FACTOR_GROUP: Record<StrategyId, FactorGroup> = {
  // 组 A：右侧量价（同源多头 / 突破 / 放量）
  maBullish: 'volumePrice',
  trendFollower: 'volumePrice',
  turtleBreakout: 'volumePrice',
  maVolume: 'volumePrice',
  // 组 B：左侧 / 情绪（同源超跌 / 反包 / 回调）
  limitUpReversal: 'sentiment',
  nShapeReversal: 'sentiment',
  uptrendLimitDown: 'sentiment',
  shortTermReversal: 'sentiment',
  firstBoardPullback: 'sentiment',
  // 组 C：基本面 / 非价量（质量成长、行业轮动）
  qualityGrowth: 'fundamental',
  sectorRotation: 'fundamental',
};

/** 未知策略降级为 'other'：宁可少算，不凑伪共振 */
export function strategyGroupOf(id: StrategyId | string): FactorGroup {
  return STRATEGY_FACTOR_GROUP[id as StrategyId] ?? 'other';
}

/** 共振维度标签：如「量价+情绪」，按固定组序输出，保证稳定可读 */
export function groupLabels(groups: readonly FactorGroup[]): string[] {
  const order: FactorGroup[] = ['volumePrice', 'sentiment', 'fundamental', 'other'];
  return order.filter((g) => groups.includes(g)).map((g) => FACTOR_GROUP_LABELS[g]);
}

/** 共振维度数 = 不同因子组数（不是策略数） */
export function dimensionCount(groups: readonly FactorGroup[]): number {
  return new Set(groups).size;
}
