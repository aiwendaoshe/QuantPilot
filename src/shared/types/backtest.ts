import type { StrategyId } from './signal';
import type { ConfigSnapshot, PoolInfo } from './audit';
import type { BacktestOrderBook } from './order';
import type { RiskLimits } from '../riskGate';

/** 单笔成交记录 */
export interface Trade {
  code: string;
  /** 股票中文名称（与 code 同行展示，如「sh.600519 贵州茅台」） */
  name: string;
  entryDate: string;
  entryPrice: number;
  /** 成交股数（v0.9.39：审计需要「这笔到底下了多大仓」，此前只有价格与盈亏，复算不出仓位） */
  qty: number;
  exitDate: string;
  exitPrice: number;
  pnlPct: number; // 收益率（含双边佣金/滑点/卖出印花税）
  /** 净盈亏金额（元），审计修复：profitFactor 改用金额而非收益率百分比加总 */
  netPnl: number;
  holdingDays: number;
  reason: string; // 'stopLoss' | 'takeProfit' | 'holdTimeout' | 'endOfData' | 'endOfRange'
  /** v0.9.40：对应的买入订单号（可沿订单→事件流水逐笔回溯这笔成交怎么来的） */
  buyOrderId?: number;
  /** v0.9.40：对应的卖出订单号 */
  sellOrderId?: number;
}

/** 回测参数 */
export interface BacktestOptions {
  initialCapital: number;
  /** 单边佣金率，默认万 2.5（0.00025） */
  commissionRate: number;
  /** 印花税率，**仅卖出收取**，默认千 1（0.001）。审计修复 2026-11-29：原缺失 */
  stampTaxRate?: number;
  /** 最低佣金（元/笔），A 股普遍 5 元。审计修复：原按比例计提在小资金时低估成本 */
  minCommission?: number;
  /** 无风险利率（年化，用于夏普），默认 0.02 */
  riskFreeRate?: number;
  slippage: number; // 滑点（比例，如 0.001）
  stopLossPct: number; // 止损比例（如 0.07）
  takeProfitPct: number; // 止盈比例（0 表示不启用）
  tPlusOne: boolean; // 是否 T+1（A 股默认 true）
  holdDays: number; // 最长持仓天数
  /** 涨跌停不可成交建模，默认 true。审计修复：涨停买不进、跌停卖不出 */
  respectLimitUpDown?: boolean;
  /**
   * 选择模式（v0.9.39，静态审计维度 3 的整改）。缺省 = topN（与实盘一致）。
   *  - topN：当日信号按评分降序，受单票仓位/持仓上限/总仓位/容量约束；
   *  - firstCome：历史口径（按池序先到先买、单票 95% 现金）——结果 notes 会明确标注「不可实盘复现」。
   */
  selectionMode?: 'firstCome' | 'topN';
  /** topN 模式下单票占当前权益比例，默认取 riskLimits.maxSinglePct（0.1） */
  positionPct?: number;
  /** 持仓笔数上限，默认取 riskLimits.maxPositions */
  maxPositions?: number;
  /** 容量约束：单笔不超过当日成交量的该比例（0.05 = 5%；0 = 关闭） */
  maxVolumePct?: number;
  /** 前置风控参数（独立于策略配置，默认 DEFAULT_RISK_LIMITS） */
  riskLimits?: RiskLimits;
  /**
   * 是否生成回测内部订单台账（v0.9.40，默认 true）。
   * 关掉只会让结果不带 orderBook，成交本身不受影响；跑网格时若嫌对象太大可关闭。
   */
  emitOrders?: boolean;
}

/** 回测结果 */
export interface BacktestResult {
  strategyId: StrategyId;
  startDate: string;
  endDate: string;
  initialCapital: number;
  finalCapital: number;
  equityCurve: { date: string; equity: number }[];
  trades: Trade[];
  winRate: number; // 0-1
  profitFactor: number; // 盈亏比
  maxDrawdown: number; // 0-1
  sharpe: number;
  totalTrades: number;
  /** 区间内 generateSignal 实际命中的次数（审计修复：与成交数区分，对比表用它填 signals） */
  signalsGenerated: number;
  /** 因涨停封板未能买入的信号数（审计修复：不再静默丢弃） */
  unfillableBuys: number;
  /** 因跌停封板顺延卖出的次数 */
  blockedSells: number;
  /** v0.9.39：被前置风控（单票/总仓位/持仓数/单日熔断）拦下的买入次数 */
  riskBlockedBuys: number;
  /** v0.9.39：因「不超过当日成交量 X%」被缩量的买入次数 */
  capacityCapped: number;
  /** v0.9.39：实际使用的选择模式（firstCome = 历史口径，不可实盘复现） */
  selectionMode: 'firstCome' | 'topN';
  /** v0.9.39：本次实际生效的风控上限（原样回传，供 UI 显示） */
  riskLimits: RiskLimits;
  /** v0.9.39：配置快照（策略参数 + 数据版本 + 指纹）；缺省表示调用方未提供 */
  configSnapshot?: ConfigSnapshot;
  /** v0.9.39：池子口径（样本从哪来、抽了多少、是否时点过滤） */
  poolInfo?: PoolInfo;
  /**
   * v0.9.40：回测内部的订单台账（每笔成交/拒绝都有订单与 append-only 事件流水，
   * 状态由 orderMachine 推进，收尾用事件重放自校验）。
   * `replayConsistent=false` 表示状态机与记账出现分歧 —— 此时数字不可信，UI 必须显性报警。
   */
  orderBook?: BacktestOrderBook;
  /** 口径提示（T+1/涨跌停建模/qfq 复权披露），UI 原样展示 */
  notes: string[];
}

/** 多策略横向对比一行（M5）：同一区间/参数下各跑一次回测的并列结果 */
export interface StrategyCompareRow {
  strategyId: StrategyId;
  name: string;
  /** 命中信号数（该策略在整个区间触发次数） */
  signals: number;
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  maxDrawdown: number;
  sharpe: number;
  finalCapital: number;
  initialCapital: number;
  /** 总收益率 0-1 */
  totalReturn: number;
}

/** 多策略横向对比整页返回（M5） */
export interface StrategyCompareResult {
  startDate: string;
  endDate: string;
  rows: StrategyCompareRow[];
}

/** 参数敏感度扫描一档（M5）：某个参数取某值时的回测表现 */
export interface SensitivityPoint {
  /** 该档的参数值 */
  value: number;
  totalReturn: number; // 0-1
  winRate: number;
  maxDrawdown: number; // 0-1
  sharpe: number;
  totalTrades: number;
}

/** 参数敏感度扫描结果（M5） */
export interface SensitivityResult {
  strategyId: StrategyId;
  paramKey: string;
  paramLabel: string;
  /** 用户当前该参数的取值（结果里标出来，便于对照基准） */
  currentValue: number | null;
  points: SensitivityPoint[];
}
