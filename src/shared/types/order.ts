/**
 * 订单与状态机契约（v0.9.39，对应静态审计维度 4 的整改）
 *
 * ★ 诚实边界（务必与代码保持一致，不得在 UI 上美化）：
 *   本软件**不连券商、不报单**。这里所有订单都是 `paper`（模拟台账）：
 *   由用户手动录入/推进状态，用于把「信号 → 意图 → 成交 → 盈亏」这条链留痕，
 *   为将来接模拟盘预留唯一入口。任何字段都不得暗示「已真实成交」。
 */
import type { RiskLimits } from '../riskGate';

export type OrderSide = 'buy' | 'sell';

/** 订单状态机（Submitted → Accepted → PartiallyFilled → Filled / Cancelled / Rejected） */
export type OrderStatus =
  | 'submitted'
  | 'accepted'
  | 'partiallyFilled'
  | 'filled'
  | 'cancelled'
  | 'rejected';

/** 状态机合法迁移表（唯一真源，纯函数与 UI 按钮都读它） */
export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  submitted: '已提交',
  accepted: '已受理',
  partiallyFilled: '部分成交',
  filled: '全部成交',
  cancelled: '已撤单',
  rejected: '已拒绝',
};

/** 触发来源：手动 / 候选清单 / 信号日志 */
export type OrderSource = 'manual' | 'candidate' | 'signal';

/** 下单意图：过风控闸门之前的形态，不含状态 */
export interface OrderIntent {
  code: string;
  name: string;
  side: OrderSide;
  qty: number;
  /** 限价（可选）；为空表示「按用户记录的实际成交价」 */
  limitPrice: number | null;
  source: OrderSource;
  note: string;
}

/** 订单当前态（库中 orders 表一行的投影） */
export interface OrderRecord {
  id: number;
  code: string;
  name: string;
  side: OrderSide;
  status: OrderStatus;
  orderQty: number;
  filledQty: number;
  /** 成交均价（未成交为 null，绝不填 0 假装知道） */
  avgFillPrice: number | null;
  limitPrice: number | null;
  source: OrderSource;
  note: string;
  /** 恒为 paper：库里不存在实盘订单，字段本身即声明 */
  mode: 'paper';
  /**
   * v0.9.42 幂等键（可空）。每日流水线用 `paper:{tradeDate}:{code}:{side}`，
   * 保证同一天同一标的同方向只建一张单 —— 重复跑/定时重复触发不会灌水。
   */
  clientId?: string;
  createdAt: string;
  updatedAt: string;
}

/** 订单事件（append-only 审计流水，状态机的唯一真源） */
export type OrderEventType =
  | 'submit'
  | 'accept'
  | 'partialFill'
  | 'fill'
  | 'cancel'
  | 'reject';

export interface OrderEvent {
  id: number;
  orderId: number;
  type: OrderEventType;
  at: string;
  /** 本次事件的成交数量（submit/accept/cancel/reject 为 0） */
  qty: number;
  /** 本次事件的成交价（非成交事件为 null） */
  price: number | null;
  reason: string;
  /**
   * v0.9.42 本笔费用（佣金+过户费+卖出印花税，元）。
   * 只在 paper 日常流水线的成交事件上非 0；回测内部台账不落库故为空。
   * 费用必须进现金，否则纸面收益会系统性虚高 —— 这是「日常化」能否信的第一道坎。
   */
  fee?: number;
  /**
   * v0.9.45 事件来源：`paper`（本机模拟流水）/ `broker`（券商成交流水映射回来）/
   * `manual`（人工推进）。用途是留痕：对账时要能分清「这条是本机判定的成交」
   * 和「这条是券商真实回报」，两者混淆等于自欺。
   */
  source?: 'paper' | 'broker' | 'manual';
}

/** 新建订单入参 */
export interface OrderCreateInput extends OrderIntent {
  /** 可选：直接以「已成交」状态录入（事后补录真实成交） */
  fillNow?: boolean;
  fillPrice?: number | null;
}

/** 状态推进入参 */
export interface OrderAdvanceInput {
  orderId: number;
  type: OrderEventType;
  qty?: number;
  price?: number | null;
  reason?: string;
}

/** 对账问题（本地台账自身一致性 + 与外部快照的差异） */
export interface ReconcileIssue {
  orderId: number | null;
  code: string;
  kind:
    | 'filled-qty-mismatch'
    | 'status-vs-filled'
    | 'missing-events'
    | 'orphan-events'
    | 'remote-only'
    | 'local-only'
    | 'remote-qty-mismatch'
    | 'remote-status-mismatch';
  detail: string;
}

/** 对账报告 */
export interface ReconcileReport {
  checkedAt: string;
  orders: number;
  events: number;
  issues: ReconcileIssue[];
  ok: boolean;
  note: string;
}

/**
 * v0.9.45 实盘对账：券商成交流水（用户从券商客户端导出后粘贴导入）。
 *
 * ★ 它是**外部快照**，不是本机成交：软件不连券商、不自动同步。
 *   对账 = 这张表与本机 paper 台账逐组比对，差异一条条列出来。
 */
export interface BrokerFillRow {
  id: number;
  tradeDate: string;
  code: string;
  name: string;
  side: OrderSide;
  qty: number;
  price: number;
  fee: number;
  brokerOrderId: string;
  importedAt: string;
}

/** v0.9.45 实盘对账：一组（标的 + 方向）的比对结果 */
export interface BrokerPairRow {
  code: string;
  side: OrderSide;
  localQty: number;
  localAmount: number;
  localAvgPrice: number | null;
  brokerQty: number;
  brokerAmount: number;
  brokerAvgPrice: number | null;
  /** 本机成交笔数 / 券商成交笔数 */
  localCount: number;
  brokerCount: number;
  status: 'match' | 'remote-only' | 'local-only' | 'qty-mismatch';
  note: string;
}

/** v0.9.45 实盘对账报告 */
export interface BrokerReconcileReport {
  checkedAt: string;
  /** 参与比对的券商流水条数 */
  brokerFills: number;
  /** 参与比对的本地订单数 */
  localOrders: number;
  pairs: BrokerPairRow[];
  issues: ReconcileIssue[];
  ok: boolean;
  note: string;
}

/** 台账汇总（按本地成交流水算，不是券商资金流水） */
export interface OrderBookSummary {
  open: number;
  filled: number;
  cancelled: number;
  rejected: number;
  /** 已实现盈亏（按买卖配对，仅 paper 台账口径，不含费用） */
  realizedPnl: number;
  note: string;
}

/** 台账整页数据（一次拉齐，避免前端多次往返） */
export interface OrderBookView {
  orders: OrderRecord[];
  events: OrderEvent[];
  summary: OrderBookSummary;
  report: ReconcileReport;
}

/**
 * paper 账户视图（v0.9.40）：由订单台账流水推导，**没有第二个真相源**。
 * 不单独存「我有多少钱、持了什么仓」，否则台账与账户必然各自漂移。
 */
export interface PaperAccountView {
  initialCapital: number;
  cash: number;
  positions: { code: string; qty: number; avgCost: number }[];
  positionValue: number;
  /** 已提交未成交买单的冻结金额（按限价/成交价估算） */
  pendingBuyValue: number;
  pendingCount: number;
  equity: number;
  /** v0.9.42 累计已扣费用（佣金+过户费+印花税）；回测内部台账没传 feeOf 时恒为 0 */
  totalFee?: number;
  /** v0.9.42 台账自相矛盾项（如卖超持仓）。空数组 = 一致；非空表示账本本身有问题，必须处理 */
  issues?: string[];
  note: string;
}

/** 从选股/候选结果批量建 paper 单的入参（v0.9.40） */
export interface PlaceFromSignalsInput {
  picks: { code: string; name?: string; price?: number; qty?: number }[];
  /** paper 账户初始资金（默认 10 万），只影响风控预算，不影响任何真实资金 */
  initialCapital?: number;
  limits?: Partial<RiskLimits>;
  /** 容量约束：单笔不超过当日成交量的该比例（0.05 = 5%；0/undefined = 不限制） */
  maxVolumePct?: number;
  source?: OrderSource;
  note?: string;
}

/** 单只标的的建单结果（放行或被拦，都要给原因） */
export interface PlacedOrderResult {
  code: string;
  name: string;
  ok: boolean;
  /** 放行时为新订单号；被拦时为 0（拦下的意图也会落一张 rejected 单，便于事后查为什么没买） */
  orderId: number;
  qty: number;
  price: number;
  reason: string;
}

/** 批量建单结果 */
export interface PlaceFromSignalsResult {
  ok: boolean;
  placed: number;
  rejected: number;
  results: PlacedOrderResult[];
  account: PaperAccountView;
  note: string;
}

/**
 * 回测内部的订单台账（v0.9.40）
 *
 * 定位：让回测变成「一次快速重放的模拟台账」。每笔成交都有订单与事件流水，
 * 状态由 orderMachine 推进而不是直接写变量 —— 这样回测与实盘台账共用同一套状态机，
 * 出问题时能用同一套办法复算（这是审计 B3「回测≠实盘」的根治）。
 *
 * ⚠️ 仍然只是 paper：订单不落库、不报单，`mode` 恒为 paper。
 */
export interface BacktestOrderBook {
  orders: OrderRecord[];
  events: OrderEvent[];
  /** 事件重放与订单当前态是否逐笔一致；false = 状态机与记账出现分歧，结果不可信 */
  replayConsistent: boolean;
  /** 重放/对账不一致明细（空数组表示一致） */
  issues: string[];
  /** 买入成交股数合计（应与 trades 中买入腿合计相等） */
  filledQtyTotal: number;
  note: string;
}
