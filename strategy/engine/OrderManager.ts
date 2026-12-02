import { applyEvent, rebuildFromEvents, isTerminal, type OrderCore } from '../orderMachine';
import type { OrderEventType } from '../../src/shared/types/order';
import type {
  OrderDraft, OmsEvent, OmsReconcileReport, OmsReconcileIssue,
  EngineMode, AuditEntry,
} from './types';
import { AuditLog } from './AuditLog';
import type { BrokerPort } from './SimBroker';

/**
 * 订单生命周期管理（OMS 最小闭环）—— 实现 2
 *
 * 状态机：Submitted → Accepted → PartiallyFilled → Filled / Cancelled / Rejected
 *   ★ 迁移规则不在这里重写，直接复用项目已有的 `orderMachine.applyEvent`
 *     （唯一真源；UI 按钮与库层校验也读它），避免「回测一套、OMS 另一套」。
 *
 * 三条硬要求逐一落地：
 *   ① 每次状态变更**事件驱动**记录：emit() 推 on_order / on_trade → 订阅者 + 独立审计日志，
 *      落盘为 JSONL，可按订单 ID 查询（AuditLog.trace）。
 *   ② 重启 / 断连对账：restore() 从审计流水重放本地态；reconcile() 按订单 ID 与
 *      仿真接口 query() 逐笔比对，显式识别「本地已成交、远端未成交」及其反向。
 *      ★ 断连时 OMS 会继续推进本地态但**跳过远端同步**，漂移是真实产生的，不是测试硬编码。
 *   ③ 输出完整轨迹：trace(orderId) 给出一笔订单从提交到终态的 RMS + OMS 全链路。
 *
 * ⚠️ 全程 paper / 仿真：不连券商、不发真实委托、不动真实资金。
 */

interface LocalOrder {
  orderId: string;
  code: string;
  core: OrderCore;
  createdAt: string;
}

const STATUS_TO_EVENT: Record<string, OrderEventType> = {
  submitted: 'submit',
  accepted: 'accept',
  partiallyFilled: 'partialFill',
  filled: 'fill',
  cancelled: 'cancel',
  rejected: 'reject',
};

function isTrade(type: OrderEventType): boolean {
  return type === 'fill' || type === 'partialFill';
}

export class OrderManager {
  private readonly local = new Map<string, LocalOrder>();
  private readonly handlers: Array<(e: OmsEvent) => void> = [];
  private seq = 0;
  private readonly mode: EngineMode;

  constructor(
    private readonly broker: BrokerPort,
    private readonly audit: AuditLog,
    opts: { mode?: EngineMode } = {},
  ) {
    this.mode = opts.mode ?? 'simulation';
  }

  /** on_order / on_trade 订阅（事件驱动：状态变更立即推给所有订阅者） */
  on(handler: (e: OmsEvent) => void): void {
    this.handlers.push(handler);
  }

  private emit(kind: OmsEvent['kind'], from: OmsEvent['from'], to: OmsEvent['to'],
    qty: number, price: number | null, reason: string,
    source: OmsEvent['source'], orderId: string, extra: Record<string, unknown> = {}): void {
    const ev: OmsEvent = { seq: ++this.seq, at: new Date().toISOString(), orderId, kind, from, to, qty, price, reason, source };
    this.audit.append({
      component: 'OMS',
      kind,
      decision: 'INFO',
      reason,
      orderId,
      mode: this.mode,
      summary: { from, to, qty, price, source, seq: ev.seq, ...extra },
    });
    for (const h of this.handlers) h(ev);
  }

  /** 事件集合（本次进程内），供状态日志样例输出 */
  get events(): OmsEvent[] {
    // 从审计日志重建，保证「落盘可查询」与「内存视图」同源
    return this.audit.query({ component: 'OMS', mode: this.mode })
      .filter((e) => e.kind === 'on_order' || e.kind === 'on_trade')
      .map((e) => ({
        seq: Number(e.summary.seq) || 0,
        at: e.at,
        orderId: String(e.orderId ?? ''),
        kind: e.kind as OmsEvent['kind'],
        from: (e.summary.from ?? null) as OmsEvent['from'],
        to: e.summary.to as OmsEvent['to'],
        qty: Number(e.summary.qty) || 0,
        price: e.summary.price === null || e.summary.price === undefined ? null : Number(e.summary.price),
        reason: String(e.reason ?? ''),
        source: (e.summary.source ?? 'paper') as OmsEvent['source'],
      }));
  }

  get localOrders(): number {
    return this.local.size;
  }

  /**
   * 提交一张订单（信号已经过 RiskManager 闸门，这里是「订单发送」动作本身）。
   * 流程：远端 submit → 本地 submitted 事件 → 远端受理 → 本地 accepted 事件。
   */
  submit(intent: OrderDraft): { orderId: string; accepted: boolean; reason: string } {
    const r = this.broker.submit(intent);
    if (!r.accepted) {
      this.audit.append({
        component: 'OMS', kind: 'oms.submit-rejected', decision: 'REJECT',
        reason: r.reason, mode: this.mode,
        summary: { code: intent.code, qty: intent.qty, refPrice: intent.refPrice },
      });
      return { orderId: '', accepted: false, reason: r.reason };
    }
    const orderId = r.orderId;
    this.local.set(orderId, {
      orderId, code: intent.code,
      core: { status: 'submitted', orderQty: intent.qty, filledQty: 0, avgFillPrice: null },
      createdAt: new Date().toISOString(),
    });
    this.emit('on_order', null, 'submitted', 0, null, '订单已提交（paper）', 'paper', orderId,
      { orderQty: intent.qty, code: intent.code, signalDate: intent.signalDate });
    this.transition(orderId, 'accept', 0, null, '仿真接口受理委托', 'broker');
    return { orderId, accepted: true, reason: r.reason };
  }

  /** 状态变更统一入口：复用 applyEvent，非法迁移一律拒绝并留痕 */
  private transition(
    orderId: string, type: OrderEventType, qty: number, price: number | null,
    reason: string, source: OmsEvent['source'],
  ): { ok: boolean; error: string | null } {
    const lo = this.local.get(orderId);
    if (!lo) return { ok: false, error: `订单 ${orderId} 不存在` };
    const r = applyEvent(lo.core, { type, qty, price });
    if (!r.ok) {
      this.audit.append({
        component: 'OMS', kind: 'oms.illegal-transition', decision: 'REJECT',
        reason: r.error ?? '非法迁移', orderId, mode: this.mode,
        summary: { from: lo.core.status, type, qty, price },
      });
      return { ok: false, error: r.error };
    }
    const from = lo.core.status;
    lo.core = r.core;
    this.emit(isTrade(type) ? 'on_trade' : 'on_order', from, r.core.status,
      qty > 0 ? qty : 0, price, reason, source, orderId, { orderQty: lo.core.orderQty, eventType: type });

    // ★ 远端同步：连接中断时本地继续推进、远端没收到 —— 这是真实漂移，reconcile 才能抓到
    if (this.broker.isConnected) {
      this.broker.advance(orderId, r.core.status, qty, price);
    } else {
      this.audit.append({
        component: 'OMS', kind: 'oms.remote-desync', decision: 'WARN',
        reason: '连接中断：本次状态变更未同步到远端，重启/重连后须按订单 ID 对账',
        orderId, mode: this.mode,
        summary: { from, to: r.core.status, qty, price },
      });
    }
    return { ok: true, error: null };
  }

  fill(orderId: string, qty: number, price: number, reason = '全部成交'): { ok: boolean; error: string | null } {
    return this.transition(orderId, 'fill', qty, price, reason, 'broker');
  }

  partialFill(orderId: string, qty: number, price: number, reason = '部分成交'): { ok: boolean; error: string | null } {
    return this.transition(orderId, 'partialFill', qty, price, reason, 'broker');
  }

  cancel(orderId: string, reason: string): { ok: boolean; error: string | null } {
    return this.transition(orderId, 'cancel', 0, null, reason, 'paper');
  }

  reject(orderId: string, reason: string): { ok: boolean; error: string | null } {
    return this.transition(orderId, 'reject', 0, null, reason, 'paper');
  }

  statusOf(orderId: string): string | null {
    return this.local.get(orderId)?.core.status ?? null;
  }

  /**
   * 按订单 ID 与仿真接口对账。
   * ★ 用户点名的两类不一致在这里显式命名：
   *   local-filled-remote-open（本地认为已成交、远端未成交）
   *   local-open-remote-filled（本地未成交、远端已成交）
   */
  reconcile(): OmsReconcileReport {
    const remoteAll = this.broker.snapshot();
    const remoteMap = new Map(remoteAll.map((r) => [r.orderId, r]));
    const issues: OmsReconcileIssue[] = [];
    const push = (orderId: string, kind: OmsReconcileIssue['kind'], detail: string): void => {
      issues.push({ orderId, kind, detail });
      this.audit.append({
        component: 'OMS', kind: 'on_reconcile', decision: 'WARN',
        reason: detail, orderId, mode: this.mode, summary: { reconcileKind: kind },
      });
    };

    for (const [orderId, lo] of this.local) {
      const rr = remoteMap.get(orderId);
      if (!rr) {
        push(orderId, 'local-only', `本地订单 ${orderId} 在远端接口查不到（远端未收到 / 已清理）`);
        continue;
      }
      const localFilled = lo.core.status === 'filled';
      const remoteFilled = rr.status === 'filled';
      if (localFilled && !remoteFilled) {
        push(orderId, 'local-filled-remote-open',
          `本地 ${lo.core.status}（成交 ${lo.core.filledQty} 股）但远端 ${rr.status}（成交 ${rr.filledQty} 股）→ 本地认为已成交、远端未成交`);
      } else if (!localFilled && remoteFilled) {
        push(orderId, 'local-open-remote-filled',
          `本地 ${lo.core.status}（成交 ${lo.core.filledQty} 股）但远端 ${rr.status}（成交 ${rr.filledQty} 股）→ 远端已成交、本地未记账`);
      } else if (Math.abs(lo.core.filledQty - rr.filledQty) > 1e-9) {
        push(orderId, 'qty-mismatch',
          `成交股数不一致：本地 ${lo.core.filledQty} vs 远端 ${rr.filledQty}`);
      } else if (lo.core.status !== rr.status) {
        push(orderId, 'status-mismatch', `状态不一致：本地 ${lo.core.status} vs 远端 ${rr.status}`);
      }
      remoteMap.delete(orderId);
    }
    for (const orderId of remoteMap.keys()) {
      push(orderId, 'remote-only', `远端有订单 ${orderId}，本地台账没有（本地丢单）`);
    }

    const report: OmsReconcileReport = {
      checkedAt: new Date().toISOString(),
      localOrders: this.local.size,
      remoteOrders: remoteAll.length,
      issues,
      ok: issues.length === 0,
      note: '按订单 ID 逐笔比对本地 OMS 台账与仿真接口快照；连接中断 / 进程重启后必须执行。'
        + '★ 全程 paper：远端是 SimBroker 仿真接口，不是券商柜台。',
    };
    this.audit.append({
      component: 'OMS', kind: 'oms.reconcile-summary', decision: issues.length ? 'WARN' : 'INFO',
      reason: `对账完成：本地 ${report.localOrders} 笔 / 远端 ${report.remoteOrders} 笔 / 差异 ${issues.length} 条`,
      mode: this.mode, summary: { issues: issues.length, ok: report.ok },
    });
    return report;
  }

  /**
   * 进程重启恢复：从**审计流水**重建本地态（不依赖内存里的 local Map）。
   * 与 applyEvent 同一套规则（rebuildFromEvents），任何一条非法迁移都如实报错。
   */
  restore(): { orders: number; events: number; errors: string[] } {
    const rows = this.audit.query({ component: 'OMS' })
      .filter((e) => e.kind === 'on_order' || e.kind === 'on_trade');
    const byOrder = new Map<string, AuditEntry[]>();
    for (const e of rows) {
      const id = String(e.orderId ?? '');
      if (!id) continue;
      const arr = byOrder.get(id);
      if (arr) arr.push(e); else byOrder.set(id, [e]);
    }
    const errors: string[] = [];
    this.local.clear();
    for (const [orderId, evs] of byOrder) {
      evs.sort((a, b) => a.seq - b.seq);
      const orderQty = Number(evs[0]?.summary.orderQty) || 0;
      const mapped = evs.map((e) => ({
        type: STATUS_TO_EVENT[String(e.summary.to)] ?? 'submit',
        qty: Number(e.summary.qty) || 0,
        price: e.summary.price === null || e.summary.price === undefined ? null : Number(e.summary.price),
      }));
      const r = rebuildFromEvents({ orderQty, initialStatus: 'submitted' }, mapped);
      if (!r.ok) {
        errors.push(`${orderId}: ${r.error ?? '重放失败'}`);
        continue;
      }
      this.local.set(orderId, {
        orderId,
        code: String(evs[0]?.summary.code ?? ''),
        core: r.core,
        createdAt: evs[0]?.at ?? new Date().toISOString(),
      });
    }
    this.audit.append({
      component: 'OMS', kind: 'on_restore', decision: errors.length ? 'WARN' : 'INFO',
      reason: `从审计流水重放 ${rows.length} 条事件，重建 ${this.local.size} 笔订单，失败 ${errors.length} 笔`,
      mode: this.mode, summary: { events: rows.length, orders: this.local.size, errors },
    });
    return { orders: this.local.size, events: rows.length, errors };
  }

  /** 一笔订单的完整轨迹（RMS 决策 + OMS 状态变更 + 对账结论），供状态日志样例输出 */
  trace(orderId: string): AuditEntry[] {
    return this.audit.trace(orderId);
  }

  /** 终态判定（复用 orderMachine.isTerminal，口径唯一） */
  isTerminal(orderId: string): boolean {
    const lo = this.local.get(orderId);
    return lo ? isTerminal(lo.core.status) : false;
  }
}
