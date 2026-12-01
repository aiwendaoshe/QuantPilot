import type {
  OrderEvent,
  OrderEventType,
  OrderRecord,
  OrderStatus,
  ReconcileIssue,
  OrderBookSummary,
} from '../src/shared/types/order';

/**
 * 订单状态机 + 台账对账（v0.9.39，对应静态审计维度 4「无状态机、无对账」）
 *
 * ★ 定位：paper 台账。软件不连券商、不报单；这里管理的是「用户按信号手工记录/模拟推进」的订单。
 *   状态机做成纯函数，是因为它必须能在不改代码的前提下被复算：
 *   给定 events 流水，重放必然得到同一个订单态 —— 这就是「断线恢复」的最小可信实现。
 *
 * 状态迁移（唯一真源，UI 按钮与库层校验都读它）：
 *   submitted  → accepted | cancelled | rejected
 *   accepted   → partiallyFilled | filled | cancelled | rejected
 *   partiallyFilled → partiallyFilled | filled | cancelled
 *   filled / cancelled / rejected → 终态
 */

/** 合法迁移表 */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderEventType[]> = {
  submitted: ['accept', 'cancel', 'reject'],
  accepted: ['partialFill', 'fill', 'cancel', 'reject'],
  partiallyFilled: ['partialFill', 'fill', 'cancel'],
  filled: [],
  cancelled: [],
  rejected: [],
};

export function isTerminal(status: OrderStatus): boolean {
  return ORDER_TRANSITIONS[status].length === 0;
}

/** 该状态能否接受某事件（UI 据此只渲染合法按钮，库层据此拒绝越权写入） */
export function canAdvance(status: OrderStatus, type: OrderEventType): boolean {
  return ORDER_TRANSITIONS[status].includes(type);
}

/** 状态机核心量（订单态里与状态机相关的部分） */
export interface OrderCore {
  status: OrderStatus;
  orderQty: number;
  filledQty: number;
  avgFillPrice: number | null;
}

export interface ApplyResult {
  ok: boolean;
  core: OrderCore;
  error: string | null;
}

/**
 * 应用一个事件。不做 IO、不改入参；非法迁移返回 ok:false 且原样带回 core（便于 UI 显示「为什么不能点」）。
 */
export function applyEvent(
  core: OrderCore,
  ev: { type: OrderEventType; qty?: number; price?: number | null; at?: string },
): ApplyResult {
  const fail = (error: string): ApplyResult => ({ ok: false, core, error });

  if (!canAdvance(core.status, ev.type)) {
    return fail(`状态 ${core.status} 不接受事件 ${ev.type}（允许：${ORDER_TRANSITIONS[core.status].join('/') || '终态，无'}）`);
  }

  if (ev.type === 'submit') return fail('submit 只用于建单，不能作为状态推进事件');

  // 非成交类事件：直接迁移状态
  if (ev.type === 'accept' || ev.type === 'cancel' || ev.type === 'reject') {
    const status: OrderStatus =
      ev.type === 'accept' ? 'accepted' : ev.type === 'cancel' ? 'cancelled' : 'rejected';
    return { ok: true, core: { ...core, status }, error: null };
  }

  // 成交类事件：数量必须为正、累计不得超过委托量
  const remaining = core.orderQty - core.filledQty;
  const rawQty = ev.type === 'fill' ? (ev.qty === undefined ? remaining : Number(ev.qty)) : Number(ev.qty);
  if (!Number.isFinite(rawQty) || rawQty <= 0) return fail('成交数量必须为正数');
  if (rawQty > remaining + 1e-9) return fail(`成交数量 ${rawQty} 超过剩余委托量 ${remaining}`);

  const price = Number(ev.price);
  if (!Number.isFinite(price) || price <= 0) return fail('成交价必须为正数');

  const filledQty = core.filledQty + rawQty;
  const prevAmount = (core.avgFillPrice ?? 0) * core.filledQty;
  const avgFillPrice = filledQty > 0 ? (prevAmount + price * rawQty) / filledQty : null;

  // 部分成交累计到满量 → 直接进入 filled（不留「部分成交且已满」的非法态）
  const status: OrderStatus =
    filledQty >= core.orderQty - 1e-9 ? 'filled' : 'partiallyFilled';

  return {
    ok: true,
    core: { status, orderQty: core.orderQty, filledQty, avgFillPrice },
    error: null,
  };
}

/**
 * 断线/重启恢复：只用事件流水重建订单态（不依赖 orders 表的当前值）。
 * 与 applyEvent 同一套规则，任何一条事件非法都会如实报错，绝不「跳过继续」。
 */
export function rebuildFromEvents(
  order: { orderQty: number; initialStatus?: OrderStatus },
  events: { type: OrderEventType; qty: number; price: number | null }[],
): ApplyResult {
  let core: OrderCore = {
    status: order.initialStatus ?? 'submitted',
    orderQty: order.orderQty,
    filledQty: 0,
    avgFillPrice: null,
  };
  for (const e of events) {
    if (e.type === 'submit') continue; // 建单事件不参与状态迁移
    const r = applyEvent(core, { type: e.type, qty: e.qty, price: e.price });
    if (!r.ok) return { ok: false, core, error: r.error };
    core = r.core;
  }
  return { ok: true, core, error: null };
}

/**
 * 台账对账：三件事
 *  ① 订单态的 filledQty / status 与事件流水是否自洽（重放比对）；
 *  ② 是否存在没有订单归属的孤儿事件；
 *  ③ 与外部快照（券商导出，若用户粘贴）逐笔比对 —— 没有外部快照时只做 ①②。
 */
export function reconcileBook(
  orders: Pick<OrderRecord, 'id' | 'code' | 'status' | 'orderQty' | 'filledQty'>[],
  events: Pick<OrderEvent, 'orderId' | 'type' | 'qty' | 'price'>[],
  remote?: { code: string; filledQty: number; status?: string }[],
): ReconcileIssue[] {
  const issues: ReconcileIssue[] = [];
  const byOrder = new Map<number, Pick<OrderEvent, 'orderId' | 'type' | 'qty' | 'price'>[]>();
  for (const e of events) {
    const arr = byOrder.get(e.orderId);
    if (arr) arr.push(e);
    else byOrder.set(e.orderId, [e]);
  }

  for (const o of orders) {
    const evs = byOrder.get(o.id) ?? [];
    if (evs.length === 0) {
      issues.push({ orderId: o.id, code: o.code, kind: 'missing-events', detail: '订单存在但没有任何事件流水（无法复算，疑似直接写库）' });
      continue;
    }
    const filledFromEvents = evs
      .filter((e) => e.type === 'fill' || e.type === 'partialFill')
      .reduce((s, e) => s + (Number(e.qty) || 0), 0);
    if (Math.abs(filledFromEvents - o.filledQty) > 1e-9) {
      issues.push({
        orderId: o.id,
        code: o.code,
        kind: 'filled-qty-mismatch',
        detail: `订单成交 ${o.filledQty} 股 ≠ 流水合计 ${filledFromEvents} 股`,
      });
    }
    const shouldBeFilled = o.filledQty >= o.orderQty - 1e-9;
    if (shouldBeFilled && o.status !== 'filled') {
      issues.push({ orderId: o.id, code: o.code, kind: 'status-vs-filled', detail: `已满量成交但状态仍是 ${o.status}` });
    }
    if (!shouldBeFilled && o.status === 'filled') {
      issues.push({ orderId: o.id, code: o.code, kind: 'status-vs-filled', detail: `状态为全部成交但成交 ${o.filledQty}/${o.orderQty} 股` });
    }
  }

  const known = new Set(orders.map((o) => o.id));
  for (const orderId of byOrder.keys()) {
    if (!known.has(orderId)) {
      issues.push({ orderId, code: '-', kind: 'orphan-events', detail: '事件指向不存在的订单（已删除？）' });
    }
  }

  // 外部快照比对（可选）：只按 code 配对，数量/状态不一致即报
  if (remote && remote.length) {
    for (const r of remote) {
      const mine = orders.filter((o) => o.code === r.code);
      if (mine.length === 0) {
        issues.push({ orderId: null, code: r.code, kind: 'remote-only', detail: '外部快照有、本地台账没有' });
        continue;
      }
      const sum = mine.reduce((s, o) => s + o.filledQty, 0);
      if (Math.abs(sum - r.filledQty) > 1e-9) {
        issues.push({ orderId: mine[0]!.id, code: r.code, kind: 'remote-qty-mismatch', detail: `本地合计成交 ${sum} ≠ 外部 ${r.filledQty}` });
      }
      if (r.status && mine.every((o) => o.status !== r.status)) {
        issues.push({ orderId: mine[0]!.id, code: r.code, kind: 'remote-status-mismatch', detail: `本地状态 ${mine.map((o) => o.status).join('/')} ≠ 外部 ${r.status}` });
      }
    }
    for (const o of orders) {
      if (!remote.some((r) => r.code === o.code)) {
        issues.push({ orderId: o.id, code: o.code, kind: 'local-only', detail: '本地台账有、外部快照没有' });
      }
    }
  }

  return issues;
}

/** 台账汇总：只统计 paper 台账自身的记录，不代表真实资金曲线 */
export function summarizeBook(
  orders: Pick<OrderRecord, 'status' | 'side' | 'filledQty' | 'avgFillPrice'>[],
): OrderBookSummary {
  const filled = orders.filter((o) => o.status === 'filled');
  const sells = filled.filter((o) => o.side === 'sell' && o.avgFillPrice !== null);
  const buys = filled.filter((o) => o.side === 'buy' && o.avgFillPrice !== null);
  // 简化的已实现盈亏：按成交金额差计（不做逐笔配对，避免给出「精确到分」的假象）
  const avgSell = sells.length ? sells.reduce((s, o) => s + (o.avgFillPrice as number) * o.filledQty, 0) / sells.reduce((s, o) => s + o.filledQty, 0) : 0;
  const sellQty = sells.reduce((s, o) => s + o.filledQty, 0);
  const avgBuy = buys.length ? buys.reduce((s, o) => s + (o.avgFillPrice as number) * o.filledQty, 0) / buys.reduce((s, o) => s + o.filledQty, 0) : 0;
  const buyQty = buys.reduce((s, o) => s + o.filledQty, 0);
  const paired = Math.min(sellQty, buyQty);
  return {
    open: orders.filter((o) => o.status === 'submitted' || o.status === 'accepted' || o.status === 'partiallyFilled').length,
    filled: filled.length,
    cancelled: orders.filter((o) => o.status === 'cancelled').length,
    rejected: orders.filter((o) => o.status === 'rejected').length,
    realizedPnl: paired > 0 ? (avgSell - avgBuy) * paired : 0,
    note: '已实现盈亏为「成交均价差 × 配对股数」的粗略口径，不含费用、不做逐笔配对，不是真实资金曲线。',
  };
}
