/**
 * 统一工程能力层契约（v0.9.49）
 *
 * 本文件只定义**数据结构**，不含任何行为、不含任何 `mode` 分支。
 * 「模式」这个概念只允许出现在 adapters.ts / UnifiedEngine.ts；
 * generate_signals 与 signals_to_orders 是纯函数，输入相同则输出逐字节相同。
 *
 * ★ 诚实边界：本工程层全程 paper / 仿真，不连券商、不报单、不动真实资金。
 *   SimBroker 是「仿真接口」而非真实经纪商网关；未来接 AKQuant/掘金/QMT 时
 *   只需替换 ExecutionAdapter 实现，其余四层代码不动。
 */
import type { DailyBar, StockMeta } from '../../src/shared/types/stock';
import type { Signal } from '../../src/shared/types/signal';
import type { OrderSide, OrderStatus } from '../../src/shared/types/order';

/** 运行模式：全工程唯一允许表达「模式」的枚举 */
export type EngineMode = 'backtest' | 'simulation';

/** 标准化市场数据：所有 DataFeed 适配器必须把各自数据源归一成这个形状 */
export interface MarketData {
  /** 决策日（T 日，收盘后） */
  date: string;
  /** 标的池（顺序稳定 —— firstCome 口径依赖它，不可随意重排） */
  universe: Array<{ meta: StockMeta; bars: DailyBar[] }>;
  /** 参考价。backtest 传 T+1 开盘价、simulation 传 T 日收盘价，字段名差异在 adapter 消解 */
  priceOf: (code: string) => number;
  /** 当日成交量（股）。backtest 日 K 的 volume 是「手」，由 adapter 统一换算成股 */
  volumeOf: (code: string) => number;
}

/** generate_signals(data) 的入参：纯数据 + 策略函数，无 IO、无时钟、无模式 */
export interface GenerateSignalsInput {
  date: string;
  universe: MarketData['universe'];
  /** 只依赖这一个窄接口，不绑定 StrategyBase 具体类（便于测试桩注入） */
  strategy: {
    generateSignal: (bars: DailyBar[], meta: StockMeta) => Signal | null;
  };
  /** 已持仓代码：不再产生买入信号（与回测 positions.has 同口径） */
  heldCodes: readonly string[];
  selectionMode: 'firstCome' | 'topN';
  maxPositions: number;
  /**
   * 可选评分函数（来自 strategy.yaml 的因子权重）。
   * ★ 缺省 = rankScoreOf（与 v0.9.48 回测完全同口径）；
   *   回测引擎 runBacktest 不传此字段 → 净值/计数一字不变；
   *   统一引擎两模式传同一个函数 → 冒烟测试「输出完全一致」仍成立。
   */
  rankScore?: (sig: Signal) => number;
  /**
   * v0.9.56 排序层末端注入（可选）：当日 code -> LambdaRank 打分。
   * ★ 缺省不传 → generate_signals 输出与 v0.9.48 逐字一致（六项作弊检测基线不变）；
   *   传入时只对最终 signals 做稳定重排，**成员集合不变**（只改「先买哪些」）。
   *   打分表是离线训练产物，由调用方按日期注入，纯函数内零 IO。
   */
  rankScores?: ReadonlyMap<string, number>;
}

/** 信号草稿：不含任何模式信息 */
export interface SignalDraft {
  code: string;
  signalDate: string;
  score: number;
}

export interface GenerateSignalsResult {
  signals: SignalDraft[];
  /** 截断前的命中次数（回测据此累加 signalsGenerated） */
  hits: number;
  /** 口径说明（随结果一起留痕，防止「排序/截断规则」被悄悄改掉） */
  rule: string;
}

/** 组合状态：signals_to_orders 的第二入参，由调用方按各自时钟算出后传入 */
export interface PortfolioState {
  equity: number;
  cash: number;
  positionValue: number;
  positionCount: number;
  /** 当日开盘权益（0 = 不可用，跳过单日熔断判定，如实说明） */
  dayStartEquity: number;
  /** 历史峰值权益（用于最大回撤清仓阈值） */
  peakEquity: number;
  initialCapital: number;
  priceByCode: Record<string, number>;
  volumeByCode: Record<string, number>;
  maxVolumePct: number;
  /** topN 模式下单票占权益比例 */
  positionPct: number;
  selectionMode: 'firstCome' | 'topN';
  lotSize: number;
}

/** 风控判定结果 */
export interface RiskVerdict {
  allowed: boolean;
  /** 放行时的最大可买股数（已是整手）；拒绝时为 0 */
  maxQty: number;
  reason: string;
  /** 触发的规则名（单票 / 总仓位 / 单日熔断 / 最大回撤清仓 / 持仓数 / 容量 / 数据异常） */
  rule: string;
  budget: number;
  /** 触及最大回撤清仓阈值时置 true：调用方须禁止新开仓并清仓 */
  liquidate?: boolean;
}

/** RMS 窄接口：signals_to_orders 只依赖它，不依赖 RiskManager 具体类 */
export interface RiskManagerLike {
  check(input: RiskCheckInput): RiskVerdict;
  /** 单笔止损比例（YAML 配置），随订单意图传给执行适配器 */
  readonly stopLossPct: number;
}

export interface RiskCheckInput {
  code: string;
  side: OrderSide;
  refPrice: number;
  /** 按预算算出的「未过闸门」原始委托量 */
  requestedQty: number;
  state: PortfolioState;
  /** 订单摘要，原样写入审计日志 */
  summary?: Record<string, unknown>;
}

/** 订单意图（signals_to_orders 输出）：纯数据，不含状态、不含模式 */
export interface OrderDraft {
  code: string;
  name: string;
  side: OrderSide;
  /** 风控后最终委托量（整手） */
  qty: number;
  /** 风控前按预算算出的委托量（回测台账用它建单，保持 v0.9.48 口径不变） */
  requestedQty: number;
  refPrice: number;
  signalDate: string;
  score: number;
  verdict: RiskVerdict;
  /** 单笔止损比例（来自 YAML 风控配置） */
  stopLossPct: number;
}

/** 一次订单生成的完整输出：放行 + 被拒都留痕 */
export interface OrdersResult {
  orders: OrderDraft[];
  rejected: Array<{ code: string; requestedQty: number; verdict: RiskVerdict }>;
}

/** OMS 事件流水（on_order / on_trade 等价机制），append-only */
export interface OmsEvent {
  seq: number;
  at: string;
  orderId: string;
  kind: 'on_order' | 'on_trade' | 'on_reconcile' | 'on_restore';
  from: OrderStatus | null;
  to: OrderStatus;
  /** 本次成交数量（非成交事件为 0） */
  qty: number;
  price: number | null;
  reason: string;
  source: 'paper' | 'broker' | 'manual';
}

/** 远端（仿真经纪接口）订单状态 —— 本地 OMS 之外的「第二个真相源」 */
export interface RemoteOrderState {
  orderId: string;
  code: string;
  side: OrderSide;
  status: OrderStatus;
  orderQty: number;
  filledQty: number;
  avgFillPrice: number | null;
  updatedAt: string;
}

/** 按订单 ID 对账的差异类型（前两类正是用户点名的两种不一致） */
export type OmsReconcileKind =
  | 'local-filled-remote-open'
  | 'local-open-remote-filled'
  | 'qty-mismatch'
  | 'status-mismatch'
  | 'local-only'
  | 'remote-only';

export interface OmsReconcileIssue {
  orderId: string;
  kind: OmsReconcileKind;
  detail: string;
}

export interface OmsReconcileReport {
  checkedAt: string;
  localOrders: number;
  remoteOrders: number;
  issues: OmsReconcileIssue[];
  ok: boolean;
  note: string;
}

/** 独立审计日志条目（RMS / OMS / ENGINE / ARCHIVE / EXPERIMENT 共用） */
export interface AuditEntry {
  seq: number;
  at: string;
  component: 'RMS' | 'OMS' | 'ENGINE' | 'ARCHIVE' | 'EXPERIMENT';
  kind: string;
  decision?: 'PASS' | 'REJECT' | 'LIQUIDATE' | 'INFO' | 'WARN';
  reason?: string;
  orderId?: string;
  mode?: EngineMode;
  summary: Record<string, unknown>;
}
