import { evaluateFill, limitPriceOf, type FillDecision } from '../paperFill';
import type { DailyBar } from '../../src/shared/types/stock';
import type { OrderStatus } from '../../src/shared/types/order';
import type { OrderDraft, RemoteOrderState } from './types';

/**
 * 仿真 / 纸面经纪接口（实现 2 的「远端真相源」）
 *
 * ★ 定位：项目**尚未接入** AKQuant / 掘金 / QMT 等可实盘执行的底层，
 *   按用户要求「先接入仿真 / 纸面交易模式，不直接对接真实资金」——
 *   这里就是那个仿真接口：不连券商、不报单、不动一分真实资金。
 *   未来接真实柜台时，只需让它实现同一个 BrokerPort 接口，OMS 与一致性层一行不改。
 *
 * ★ 它为什么必须是「第二个真相源」：OMS 本地台账与远端各自维护订单状态，
 *   只有两边可能漂移，「重启 / 断连后按订单 ID 对账」才有意义（否则永远自洽 = 假绿）。
 *
 * ★ 成交判定复用项目已有的纯函数 `paperFill.evaluateFill`
 *   （限价单 / 一字涨停买不进 / 一字跌停卖不掉 / 停牌 / 冲击成本 / 部分成交），
 *   不另写一套撮合，避免「回测一套、仿真另一套」。
 */
export interface BrokerPort {
  readonly isConnected: boolean;
  submit(intent: OrderDraft): { orderId: string; accepted: boolean; reason: string };
  query(orderId: string): RemoteOrderState | null;
  /** 远端状态推进（OMS 事件同步时调用） */
  advance(orderId: string, status: OrderStatus, qty?: number, price?: number | null): RemoteOrderState | null;
  disconnect(): void;
  reconnect(): void;
  snapshot(): RemoteOrderState[];
  restore(rows: RemoteOrderState[]): void;
}

export interface SimBrokerOptions {
  /** 挂单相对基准价的容忍度（买上浮 / 卖下压） */
  bufferPct?: number;
  /** 滑点，传给 evaluateFill */
  slippage?: number;
  /** 是否遵守涨跌停约束 */
  respectLimit?: boolean;
}

export class SimBroker implements BrokerPort {
  private readonly remote = new Map<string, RemoteOrderState>();
  private readonly limitByOrder = new Map<string, number>();
  private readonly nameByOrder = new Map<string, string>();
  private seq = 0;
  private connected = true;
  private readonly opts: Required<SimBrokerOptions>;

  constructor(opts: SimBrokerOptions = {}) {
    this.opts = {
      bufferPct: opts.bufferPct ?? 0.02,
      slippage: opts.slippage ?? 0.0005,
      respectLimit: opts.respectLimit ?? true,
    };
  }

  get isConnected(): boolean {
    return this.connected;
  }

  disconnect(): void {
    this.connected = false;
  }

  reconnect(): void {
    this.connected = true;
  }

  /** 远端建单：先 submitted，受理后 accepted（两次状态变更，供 OMS 逐次同步） */
  submit(intent: OrderDraft): { orderId: string; accepted: boolean; reason: string } {
    if (!this.connected) {
      return { orderId: '', accepted: false, reason: '仿真接口连接中断，无法提交（不假装已报单）' };
    }
    if (!(intent.qty > 0) || !(intent.refPrice > 0)) {
      return { orderId: '', accepted: false, reason: '委托量或参考价无效，仿真接口拒收' };
    }
    const orderId = `SIM-${String(++this.seq).padStart(6, '0')}`;
    const at = new Date().toISOString();
    this.remote.set(orderId, {
      orderId, code: intent.code, side: intent.side, status: 'submitted',
      orderQty: intent.qty, filledQty: 0, avgFillPrice: null, updatedAt: at,
    });
    this.limitByOrder.set(orderId, limitPriceOf(intent.refPrice, intent.side, this.opts.bufferPct));
    this.nameByOrder.set(orderId, intent.name);
    return { orderId, accepted: true, reason: '仿真接口已接收委托（paper，未报真实柜台）' };
  }

  query(orderId: string): RemoteOrderState | null {
    const r = this.remote.get(orderId);
    return r ? { ...r } : null;
  }

  /** 按订单 ID 列出全部远端状态（对账 / 快照用） */
  all(): RemoteOrderState[] {
    return [...this.remote.values()].map((r) => ({ ...r }));
  }

  /** 远端状态推进（由 OMS 在事件同步时调用；断连时由 OMS 跳过 → 自然产生漂移） */
  advance(orderId: string, status: OrderStatus, qty = 0, price: number | null = null): RemoteOrderState | null {
    const r = this.remote.get(orderId);
    if (!r) return null;
    const filledQty = r.filledQty + (qty > 0 ? qty : 0);
    const prevAmount = (r.avgFillPrice ?? 0) * r.filledQty;
    const avgFillPrice = qty > 0 && price !== null && price > 0
      ? (prevAmount + price * qty) / filledQty
      : r.avgFillPrice;
    const next: RemoteOrderState = {
      ...r, status, filledQty, avgFillPrice, updatedAt: new Date().toISOString(),
    };
    this.remote.set(orderId, next);
    return { ...next };
  }

  /**
   * 用 T+1 的真实 K 线判定一张挂单的成交结果（复用 evaluateFill，不改远端状态）。
   * 调用方据 FillDecision 决定发 partialFill / fill / cancel 事件。
   */
  evaluateSettle(orderId: string, bar: DailyBar | null): FillDecision | null {
    const r = this.remote.get(orderId);
    if (!r) return null;
    return evaluateFill({
      side: r.side,
      code: r.code,
      name: this.nameByOrder.get(orderId) ?? r.code,
      limitPrice: this.limitByOrder.get(orderId) ?? 0,
      qty: Math.max(0, r.orderQty - r.filledQty),
      bar,
      respectLimit: this.opts.respectLimit,
      slippage: this.opts.slippage,
      volume: bar?.volume ?? null,
    });
  }

  /** 测试用：强制改写远端状态，模拟「本地认为已成交但远端未成交」或相反 */
  forceRemoteState(orderId: string, patch: Partial<RemoteOrderState>): void {
    const r = this.remote.get(orderId);
    if (!r) return;
    this.remote.set(orderId, { ...r, ...patch, updatedAt: new Date().toISOString() });
  }

  /** 远端快照（进程重启恢复用：真实柜台会持久化委托，这里是文件/内存快照等价物） */
  snapshot(): RemoteOrderState[] {
    return this.all();
  }

  restore(rows: RemoteOrderState[]): void {
    this.remote.clear();
    for (const r of rows) this.remote.set(r.orderId, { ...r });
    const maxSeq = rows.reduce((m, r) => {
      const n = Number(/^SIM-(\d+)$/.exec(r.orderId)?.[1] ?? 0);
      return Math.max(m, n);
    }, 0);
    this.seq = maxSeq;
    this.connected = true;
  }

}
