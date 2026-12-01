import log from 'electron-log';
import { dataService } from './dataService';
import {
  applyEvent,
  reconcileBook,
  summarizeBook,
  canAdvance,
  ORDER_TRANSITIONS,
} from '../../../strategy/orderMachine';
import { LOT_SIZE } from '../../shared/riskGate';
import type {
  OrderRecord,
  OrderEvent,
  OrderCreateInput,
  OrderAdvanceInput,
  ReconcileReport,
  OrderBookSummary,
  OrderEventType,
} from '../../shared/types/order';

/**
 * 模拟台账服务（v0.9.39，对应静态审计维度 4）
 *
 * ★ 它**不是**交易网关：不连券商、不发委托、不假设任何成交。
 *   用户按自己的操作（或模拟）录入订单并推进状态，软件只负责：
 *     ① 用状态机拒绝非法迁移（不能从「已拒绝」再变「全部成交」）；
 *     ② 用事件流水保证任何状态都能被重放复算（断线/重启后以流水为准）；
 *     ③ 做台账自身的对账检查，把「看起来有单、其实流水对不上」的情况揪出来。
 *
 * ★ 为什么必须先有这个层：审计结论里「无订单状态机、无对账」是动态测试的硬阻断项。
 *   即使暂时不接券商，也必须有唯一的下单入口与可复算的流水，否则将来接模拟盘时
 *   仍然会回到「没有状态、只有一张表」的起点。
 */

function nowIso(): string {
  return new Date().toISOString();
}

function listAll(): { orders: OrderRecord[]; events: OrderEvent[] } {
  return { orders: dataService.orders(), events: dataService.orderEvents() };
}

function list(): {
  orders: OrderRecord[];
  events: OrderEvent[];
  summary: OrderBookSummary;
  report: ReconcileReport;
} {
  const { orders, events } = listAll();
  const issues = reconcileBook(orders, events);
  return {
    orders,
    events,
    summary: summarizeBook(orders),
    report: {
      checkedAt: nowIso(),
      orders: orders.length,
      events: events.length,
      issues,
      ok: issues.length === 0,
      note:
        '对账口径：订单当前态 vs 事件流水重放；只校验台账自身一致性，不代表券商侧数据（软件不连券商）。',
    },
  };
}

function create(req: OrderCreateInput | undefined): { ok: boolean; id: number; error: string | null } {
  const code = String(req?.code ?? '').trim();
  if (!code) return { ok: false, id: 0, error: '缺少股票代码' };
  const side = req?.side === 'sell' ? 'sell' : 'buy';
  const qty = Number(req?.qty);
  if (!Number.isFinite(qty) || qty <= 0) return { ok: false, id: 0, error: '数量必须为正数' };
  if (side === 'buy' && qty % LOT_SIZE !== 0) {
    return { ok: false, id: 0, error: `买入数量必须是 ${LOT_SIZE} 股的整数倍（当前 ${qty}）` };
  }
  const limitPrice = Number(req?.limitPrice);
  const fillPrice = Number(req?.fillPrice);
  const fillNow = req?.fillNow === true;
  if (fillNow && (!Number.isFinite(fillPrice) || fillPrice <= 0)) {
    return { ok: false, id: 0, error: '「建单即成交」必须填写正的成交价' };
  }
  const at = nowIso();
  const id = dataService.orderCreate({
    code,
    name: String(req?.name ?? code),
    side,
    status: fillNow ? 'filled' : 'submitted',
    orderQty: qty,
    filledQty: fillNow ? qty : 0,
    avgFillPrice: fillNow ? fillPrice : null,
    limitPrice: Number.isFinite(limitPrice) && limitPrice > 0 ? limitPrice : null,
    source: req?.source === 'candidate' || req?.source === 'signal' ? req.source : 'manual',
    note: String(req?.note ?? ''),
    at,
  });
  log.info(`[order] 建单 #${id} ${code} ${side} ${qty} 股（paper 台账，非实盘成交）`);
  return { ok: id > 0, id, error: id > 0 ? null : '写入失败（数据库被占用？）' };
}

function advance(req: OrderAdvanceInput | undefined): {
  ok: boolean;
  order: OrderRecord | null;
  error: string | null;
} {
  const id = Number(req?.orderId);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, order: null, error: '缺少订单号' };
  const type = String(req?.type ?? '') as OrderEventType;
  if (!(type in { accept: 1, partialFill: 1, fill: 1, cancel: 1, reject: 1 })) {
    return { ok: false, order: null, error: `未知事件类型：${type}` };
  }
  const order = dataService.orderById(id);
  if (!order) return { ok: false, order: null, error: `订单 #${id} 不存在` };

  const r = applyEvent(
    { status: order.status, orderQty: order.orderQty, filledQty: order.filledQty, avgFillPrice: order.avgFillPrice },
    { type, qty: req?.qty, price: req?.price ?? null },
  );
  if (!r.ok) return { ok: false, order, error: r.error };

  const price = Number(req?.price);
  dataService.orderAdvanceTx({
    orderId: id,
    type,
    at: nowIso(),
    qty: type === 'fill' || type === 'partialFill' ? (Number(req?.qty) || order.orderQty - order.filledQty) : 0,
    price: Number.isFinite(price) && price > 0 ? price : null,
    reason: String(req?.reason ?? ''),
    status: r.core.status,
    filledQty: r.core.filledQty,
    avgFillPrice: r.core.avgFillPrice,
  });
  const updated = dataService.orderById(id);
  log.info(`[order] #${id} ${order.status} → ${r.core.status}（${type}）`);
  return { ok: true, order: updated, error: null };
}

function remove(id: number): { ok: boolean; error: string | null } {
  const order = dataService.orderById(Number(id));
  if (!order) return { ok: false, error: `订单 #${id} 不存在` };
  const ok = dataService.orderDelete(Number(id));
  return ok ? { ok: true, error: null } : { ok: false, error: '删除失败' };
}

/**
 * 对账：可传入外部快照（用户自己从券商导出后粘贴的 code/filledQty/status 列表）。
 * 不传则只做台账内部一致性检查 —— 软件没有券商接口，这一点不美化。
 */
function reconcile(remote?: { code: string; filledQty: number; status?: string }[]): ReconcileReport {
  const { orders, events } = listAll();
  const issues = reconcileBook(orders, events, remote);
  return {
    checkedAt: nowIso(),
    orders: orders.length,
    events: events.length,
    issues,
    ok: issues.length === 0,
    note: remote?.length
      ? '已按外部快照逐笔比对（code 配对）：数量/状态不一致、单边缺失都会列出。'
      : '未提供外部快照，仅校验台账自身一致性（订单态 vs 流水重放）。',
  };
}

/** 状态机元信息：UI 据此只渲染合法按钮，避免「点了报错」的体验 */
function transitions(): Record<string, string[]> {
  return ORDER_TRANSITIONS as unknown as Record<string, string[]>;
}

export const orderService = { list, create, advance, remove, reconcile, transitions, canAdvance };
