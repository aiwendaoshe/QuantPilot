import type { StrategyId } from './signal';

/**
 * 参数稳健性热力图（v0.9.26）—— 用途是「识别过拟合」，不是「找最优参数」。
 *
 * ⚠️ 口径诚实声明：
 * 在历史样本上网格搜索出的「最优格」几乎必然乐观（数据窥探 / data-snooping bias）。
 * 本模块真正有价值的输出不是「哪格收益最高」，而是：
 *   ① 最优格周围是否连成一片（稳定平台 = 对参数不敏感，较可信）；
 *   ② 还是孤立尖峰（邻域明显更差 = 参数过敏，典型过拟合警讯）；
 *   ③ 正收益格占比（大面积亏损说明不是参数问题，是策略在这段行情失效）。
 * 结论绝不构成投资建议，也不预测未来。
 */

/** 参数来源：回测引擎参数 或 策略自身数值参数 */
export type ParamSource = 'backtest' | 'strategy';

/** 一条参数轴（热力图的一维） */
export interface ParamAxis {
  source: ParamSource;
  /** 参数键：backtest 如 'holdDays'/'stopLossPct'；strategy 为 paramSchema 里的 key */
  key: string;
  /** 显示名 */
  label: string;
  /** 网格取值（升序，长度即该维度格数，前端限制 2~9） */
  values: number[];
}

/** 热力图配置 */
export interface ParamRobustnessConfig {
  strategyId: StrategyId;
  startDate: string;
  endDate: string;
  /** 基础回测参数（网格轴会覆盖其中对应项） */
  options: import('./backtest').BacktestOptions;
  xAxis: ParamAxis;
  yAxis: ParamAxis;
  /** 策略当前保存的数值参数（用于覆盖 strategy 轴之外的其余参数） */
  strategyParams?: Record<string, import('./strategy').ParamValue>;
  /** 取池上限（0 = 回测池硬顶 500） */
  poolLimit?: number;
}

/** 单格绩效 */
export interface RobustnessCell {
  xIndex: number;
  yIndex: number;
  xValue: number;
  yValue: number;
  /** 总收益率 0-1 */
  totalReturn: number;
  sharpe: number;
  maxDrawdown: number; // 0-1
  winRate: number; // 0-1
  totalTrades: number;
  /** 该格是否因故失败（失败格不计入诊断，UI 标灰） */
  failed: boolean;
}

/** 稳健性诊断结论等级 */
export type RobustnessVerdict =
  | 'stable-plateau' // 稳定平台：最优格邻域也好，对参数不敏感
  | 'isolated-peak' // 孤立尖峰：最优格突出但邻域差，过拟合警讯
  | 'mostly-negative' // 大面积亏损：策略在这段行情失效
  | 'mixed' // 混合：无明显结构
  /**
   * v0.9.58：全网格 **0 笔成交**。
   *
   * 必须先于「亏损」类结论判定：0 笔成交的 totalReturn 恒为 0，
   * 若按收益判就会得出「全部 0% → 好格覆盖率 100%」这种自相矛盾的结论，
   * 并把「条件从未触发」误报成「策略在这段行情失效」，引导用户去调参或弃用策略。
   */
  | 'no-signal'
  | 'insufficient'; // 有效格太少

/** 稳健性诊断统计 */
export interface RobustnessStats {
  totalCells: number;
  validCells: number;
  /** 正收益格占比（0-1） */
  positiveRatio: number;
  /** 全网格收益中位数（比均值抗孤立尖峰干扰） */
  medianReturn: number;
  /** 全网格收益最大值 */
  bestReturn: number;
  /** 最优格坐标 */
  bestIndex: { x: number; y: number } | null;
  /**
   * 最优格的 4 邻域（上下左右）平均收益。
   * 若最优格邻域均值远低于其自身 → 孤立尖峰。
   */
  bestNeighborAvg: number | null;
  /** 最优格相对邻域的落差 = bestReturn - bestNeighborAvg（越大越孤立） */
  isolationGap: number | null;
  /**
   * 稳定区占比：以「收益 ≥ 全网格中位数」为好格，
   * 好格中与至少一个好格四邻相连的格数 / 好格总数。
   * 越高说明好参数连成片，越低说明好参数零星散布。
   */
  clusterRatio: number | null;
  /**
   * v0.9.58：成交笔数为 0 的格子数。
   *
   * 这类格子的 totalReturn 恒为 0，**不是「不赚不亏」，是「没发生过交易」**。
   * 界面必须把它与真正的 0% 区分开（显示「未触发」），否则用户看到一片 0.0%
   * 会误判成「所有参数组合都打平」或「策略失效」。
   */
  zeroTradeCells: number;
}

/** 热力图整页结果 */
export interface ParamRobustnessResult {
  strategyId: StrategyId;
  strategyName: string;
  startDate: string;
  endDate: string;
  xAxis: ParamAxis;
  yAxis: ParamAxis;
  cells: RobustnessCell[];
  stats: RobustnessStats;
  verdict: RobustnessVerdict;
  verdictLabel: string;
  /** 结论文案（含成本/过拟合诊断） */
  conclusion: string;
  notes: string[];
  disclaimer: string;
}
