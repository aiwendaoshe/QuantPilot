import type { StockMeta } from './stock';

/** 信号大类（用于 Dashboard 标签配色） */
export type SignalType = 'trend' | 'reversal' | 'breakout' | 'limitdown';

/**
 * 策略家族（v0.9.59）：榜单分族展示的最小单位。
 *
 * ★ 为什么必须分族：7 因子综合分是为「趋势/突破」设计的（趋势 0.25 + 强度 0.15 + 量能 0.15），
 *   拿它给「超跌企稳」的反转票打分，等于用短跑成绩评价举重选手 —— 处于多头趋势的高位股
 *   天然在 trend/strength 轴上拿高分，反转票被系统性压低。分族后各族只在本族内比较，
 *   跨族不再有「谁的分高谁上」的伪竞争。
 *
 * 归属由 SignalType 单向映射（trend/breakout → trend；reversal/limitdown → reversal），
 * 映射真源在 strategy/familyScore.ts 的 familyOfType()，前端只读信号上带的 family 字段。
 */
export type StrategyFamily = 'trend' | 'reversal';

/** 家族分因子明细（前端展示「这个分是怎么来的」，不用黑箱） */
export interface FamilyFactor {
  key: string;
  label: string;
  /** 人类可读的原始值（如「-18.4%」「0.62 倍」） */
  value: string;
  /** 该因子归一后的 0~100 分 */
  score: number;
  /** 权重（0~1，权重之和 = 1） */
  weight: number;
}

/** 策略唯一标识（与 constants/strategies.ts 保持一致） */
export type StrategyId =
  | 'maBullish'
  | 'trendFollower'
  | 'limitUpReversal'
  | 'nShapeReversal'
  | 'turtleBreakout'
  | 'maVolume'
  | 'uptrendLimitDown'
  | 'shortTermReversal'
  | 'sectorRotation'
  | 'qualityGrowth'
  | 'firstBoardPullback';

/** 选股信号 */
export interface Signal {
  code: string;
  name: string;
  date: string; // 触发日期
  strategyId: StrategyId;
  type: SignalType;
  score: number; // 0-100 综合评分
  price: number; // 触发价
  reason: string; // 触发理由（人类可读）
  extra: Record<string, number | string>;
  breakdown?: ScoreBreakdown; // 7 因子雷达评分（供前端雷达图）
  /**
   * v0.9.59 家族归属 + 家族分。
   * `score` 保留 7 因子总分（历史口径，雷达图/日志/回测沿用），
   * **家族榜单的排序键是 familyScore**（族内可比、跨族不可比）。
   */
  family?: StrategyFamily;
  familyScore?: number;
  familyFactors?: FamilyFactor[];
  /**
   * v0.9.61 策略专属分。
   * 每个策略有自己的维度与权重（见 strategy/strategyScore.ts 的 STRATEGY_PROFILES），
   * **只在同一策略的 Tab 内可比**；跨策略比大小没有意义（两把尺子量两件事）。
   * `score`（7 因子总分）继续保留给雷达/日志/回测，不再作为榜单排序键。
   */
  strategyScore?: number;
  strategyFactors?: FamilyFactor[];
  /** 分数标签（如「多头动量分」「断板反包分」），UI 直接展示 */
  strategyScoreLabel?: string;
  /** 该策略的评分口径一句话（UI 原样展示） */
  strategyScoreMethod?: string;
  /**
   * 「板块」评分轴是否用了真实板块数据（M2）。
   * true = 该股所属板块有当日涨幅真值（M2 板块已刷新）；false/undefined = 回退价格派生代理值
   * （板块未刷新 / 该股无板块 / 回测场景）。UI 据此如实标注，不让用户误以为板块轴总是真的。
   */
  sectorReal?: boolean;
}

/** 选股结果附带评分雷达维度（供前端雷达图） */
export interface ScoreBreakdown {
  trend: number; // 趋势强度
  volume: number; // 量能配合
  fund: number; // 资金流向
  sector: number; // 板块热度
  pattern: number; // 技术形态
  volatility: number; // 波动率
  strength: number; // 相对强度
}

/** 个股 K 线图上叠加的信号标记点 */
export interface SignalMark {
  date: string; // 信号触发日
  strategyId: StrategyId;
  type: SignalType;
  score: number; // 0-100
}

export type { StockMeta };
