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
  /**
   * v0.9.46：成交对应的**信号日**（T 日收盘后生成信号，T+1 开盘成交）。
   * 阶段一静态审计点名「Trade 无 signalDate，只能绕订单台账 submit note 反查」的缺口；
   * 现在逐笔直接带上，让「decision_time < trade_time」可被检验，不再依赖 note 文本解析。
   */
  signalDate?: string;
  /**
   * v0.9.63：策略级自定义卖出的明细原因（如 `nextHighNoLimit` / `belowMa5`）。
   * 只有显式注入 exitRule 时才会出现；常规路径恒为 undefined。
   */
  exitDetail?: string;
}

  /**
   * v0.9.63 策略级卖出钩子（默认不注入 = 完全不启用，生产数值逐字不变）。
   *
   * ★ 设计约束（时间口径，回测诚实性）：
   *  - 只允许使用「成交日前一日（T-1）及之前」的 K 线，**当日 bar 不可见**；
   *    语义是「T-1 收盘后做决策、T 日开盘价成交」，这是唯一可实盘复现的口径；
   *  - ★ 严禁把当日 high/close 放进 bars 再按当日 open 成交 —— 那是拿收盘后才知道的
   *    信息去决定开盘时的卖出，属未来函数（v0.9.41 已就同类问题修过一次）；
   *  - 不接真实资金、不产生真实委托，仅供 paper/离线研究与策略专属出场规则验证；
   *  - 返回 null / exit:false 表示继续持有；价格口径默认 open（开盘前可知）。
   */
export interface BacktestExitContext {
  code: string;
  name: string;
  date: string;
  entryDate: string;
  /** 已持有的交易日数（不含买入日） */
  heldDays: number;
  entryPrice: number;
  qty: number;
  /** 严格截断到成交日前一日（T-1）的日 K，当日 bar 不可见 */
  bars: readonly import('./stock').DailyBar[];
}

export interface BacktestExitDecision {
  exit: boolean;
  /** 默认 `open`：以当日开盘价成交（开盘前可判定）；`close` 仅研究、不可实盘复现 */
  priceMode?: 'open' | 'close';
  /** 写进 Trade.exitDetail 的明细原因 */
  detail?: string;
}

export type BacktestExitRule = (ctx: BacktestExitContext) => BacktestExitDecision | null;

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
  /**
   * 退市整理期长度（交易日，v0.9.41，默认 15）。
   * 2020 年退市新规后主板/创业板/科创板整理期均为 15 个交易日（原主板 30 个）。
   * 只对「数据末根 ≈ 退市日」的标的生效；数据被截断的股票不会被误判为整理期。
   */
  delistTailDays?: number;
  /**
   * 退市整理期单日可卖出量 = 当日成交量 × 该比例（v0.9.41，默认 0.2）。
   * 整理期流动性枯竭，这个比例越低越保守；0 = 整理期完全卖不掉（最保守，但会让历史收益更难看）。
   */
  delistVolumeFactor?: number;
  /**
   * 被迫清算时的「残值回收率」（v0.9.41，默认 1 = 不折价）。
   *
   * ★ 为什么默认是 1 而不是某个「看起来保守」的数字：
   *   日 K 里根本没有退市后转板/清算的实际回收金额，任何折价系数都是我编的。
   *   所以默认只做**披露**（按最后可得收盘价清算，并如实计入 delistForcedExits），
   *   把「退市股到底还剩几成」这个假设**交给你显式声明**：
   *   `0` = 认为退市后一文不值（最保守）；`0.3` = 认为还能收回三成；`1` = 只做披露不折价。
   *   把它调小，回测收益会相应变差 —— 那才是更接近真实的数字。
   */
  delistRecoveryRate?: number;
  /**
   * 冲击成本系数（v0.9.44，默认 0.10）。
   *
   * 模型：成交价按参与率（本单股数 / 当日成交量）**平方根**劣化 —— 买方更贵、卖方更便宜。
   * 参与率 5% 时约 2.24%，1% 时约 1%，0.1% 时约 0.32%。0 = 关闭冲击建模（对照实验用）。
   *
   * ★ 为什么必须建模：容量上限只是「最多能买多少」，它并没有回答「买这么多要贵多少」。
   *   过去按收盘价/开盘价一分不差地成交，等于假设自己的单子对市场毫无影响 ——
   *   在 5% 参与率上这是明显乐观的。
   */
  impactCoef?: number;
  /**
   * 连续跌停时每日可卖量的**衰减基数**（v0.9.45，默认 0.5）。
   *
   * 模型：`可卖量 = 当日成交量 × 衰减^(上一交易日的连续跌停天数)`。
   * 第 1 天 ×0.5、第 2 天 ×0.25、第 3 天 ×0.125 —— 越跌越卖不动。
   *
   * ★ 为什么不用原来的「整理期统一打两折」：真实退市整理期里首日（无涨跌幅）成交极活跃，
   *   从第二天连续跌停才开始枯竭，而且一天比一天枯。静态折价把「第三天已经卖不掉」
   *   平均成了「每天都能卖掉两成」，方向恰好是「跑得掉」，属于系统性乐观偏差。
   * ★ 取「上一交易日」的跌停数：今天能卖多少，取决于开盘前就已经知道的事。
   *   用当日收盘判「今天是不是跌停」再决定今天卖不卖得掉，是未来函数。
   */
  limitDownDecayPct?: number;
  /**
   * 是否启用连续跌停缩量（v0.9.45，默认 true）。
   * 关掉 = 跌停日照当日成交量全额可卖，属**乐观对照口径**，结果会更好看。
   */
  limitDownLiquidity?: boolean;
  /**
   * 冲击成本的波动率参考值（v0.9.45，默认 0.02 = 日波动 2%）。
   * 乘数 = σ / 参考值，夹在 [0.5, 3]。σ 由近 `impactVolWindow` 日收益率标准差算，
   * 缺失（样本 < 5）按 1.0 不施加。
   */
  impactVolRef?: number;
  /** 估 σ 的窗口（交易日，v0.9.45，默认 20） */
  impactVolWindow?: number;
  /**
   * 买入成交价口径（阶段二·动态作弊检测支撑，默认 `nextOpen`）。
   *  - `nextOpen`：信号**次日开盘价**成交 —— 唯一实盘可复现的口径，缺省即此；
   *  - `signalClose`：信号**当日收盘价**成交 —— 收盘前无法知道收盘价，属乐观对照口径，
   *    仅供「双口径成交价对比」隔离单一变量使用，结果 notes 会显式标注不可实盘复现。
   * ★ 不传此字段时生产行为与 v0.9.45 完全一致。
   */
  fillPriceMode?: 'nextOpen' | 'signalClose';
  /**
   * v0.9.56 排序层（信号链末端，可选）：date -> (code -> LambdaRank 打分)。
   * ★ 缺省不传 = 完全不启用排序层，净值/计数与 v0.9.55 逐字一致；
   *   传入时只重排「已入选」信号的先后，不改变成员集合（只改「先买哪些」）。
   *   打分来自离线训练产物 rank_scores.jsonl，按决策日注入，禁止用未来日期的打分。
   */
  rankScores?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /**
   * v0.9.62 口径对照开关（默认 `legacy` = 7 因子 rankScoreOf，生产行为逐字不变）。
   * - `legacy`：topN 按 7 因子技术分排序（v0.9.48 基线）；
   * - `strategy`：topN 按 v0.9.61 榜单专属分 strategyScoreOf 排序，
   *   候选层命中判定不变（heldCodes 恒定时逐日命中集合相同）；
   *   回测层因持仓/现金状态会随交易集分叉，后续可生成信号的日期可能不同，属预期行为。
   * ★ 仅供口径统一对照研究使用；切换前必须有成本对照证据，不因为分数更好看就默认打开。
   */
  rankScoreMode?: 'legacy' | 'strategy';
  /**
   * v0.9.63 最小持仓周期（交易日，**下限**，与 holdDays 的上限语义不同）。
   * 缺省 0 = 不启用，生产数值逐字不变。
   * ★ 生效期间：只允许止损、数据末根/区间末根强平、退市强平出场；
   *   止盈、持有超时与策略自定义卖出一律被推迟到满足最小周期之后。
   *   目的：抑制「次日即换仓」的高换手，不等于保证收益。
   */
  minHoldDays?: number;
  /**
   * v0.9.63 策略级卖出规则（默认不注入 = 完全不启用）。
   * 用于验证「首板回调」等需要策略专属出场条件的实验策略；
   * ★ 必须遵守 T+1、涨跌停不可卖、最小持仓周期等所有既有撮合约束。
   */
  exitRule?: BacktestExitRule;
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
  /**
   * v0.9.41：被迫按「最后可得收盘价」强制清算的笔数（退市整理期末仍卖不掉）。
   * ⚠️ 这是最乐观假设 —— 真实退市后残值通常远低于该价，所以这几个数字越大，
   *    本次回测的收益越应该往下打折看。
   */
  delistForcedExits?: number;
  /** v0.9.41：被迫清算的股数合计 */
  delistTrappedQty?: number;
  /** v0.9.41：退市整理期内被禁止建仓的信号数（拦下而不是假装成交） */
  delistBuyBlocked?: number;
  /** v0.9.41：本池识别到的已退市标的数（0 = 没检测到，不等于样本无偏差） */
  delistCount?: number;
  /**
   * v0.9.45：非整理期因**连续跌停缩量**而一股都卖不掉、顺延到次日的次数。
   * 这个数字越大，说明「跌停时跑得掉」这个旧假设被修正得越多。
   */
  liquidityBlockedSells?: number;
  /** v0.9.45：非整理期因连续跌停缩量只能部分卖出的次数 */
  liquidityPartialSells?: number;
  /**
   * v0.9.48：收盘后决策的强平（holdTimeout / endOfRange / endOfData）改用 T 日开盘价成交后，
   * 因开盘价缺失/非正而**退化用收盘价结算**的笔数。0 = 本次全部按可实盘复现的开盘价成交；
   * > 0 = 数据异常边界，notes 会如实披露，不静默当正常成交。
   */
  exitOpenFallbacks?: number;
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
