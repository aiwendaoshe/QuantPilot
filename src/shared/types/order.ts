/**
 * 订单与状态机契约（v0.9.39，对应静态审计维度 4 的整改）
 *
 * ★ 诚实边界（务必与代码保持一致，不得在 UI 上美化）：
 *   本软件**不连券商、不报单**。这里所有订单都是 `paper`（模拟台账）：
 *   由用户手动录入/推进状态，用于把「信号 → 意图 → 成交 → 盈亏」这条链留痕，
 *   为将来接模拟盘预留唯一入口。任何字段都不得暗示「已真实成交」。
 */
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
