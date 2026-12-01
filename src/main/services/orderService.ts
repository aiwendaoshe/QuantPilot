import log from 'electron-log';
import { dataService } from './dataService';
import {
  applyEvent,
  reconcileBook,
  summarizeBook,
  buildPaperAccount,
  canAdvance,
  ORDER_TRANSITIONS,
} from '../../../strategy/orderMachine';
import { gateBuy, sanitizeRiskLimits, LOT_SIZE, DEFAULT_RISK_LIMITS } from '../../shared/riskGate';
import { parseBrokerCsv, reconcileWithBroker, rangeOfFills } from '../../../strategy/brokerReconcile';
import type {
  BrokerFillRow,
  BrokerReconcileReport,
  OrderRecord,
  OrderEvent,
  OrderCreateInput,
  OrderAdvanceInput,
  ReconcileReport,
  OrderBookSummary,
  OrderEventType,
  PaperAccountView,
  PlaceFromSignalsInput,
  PlaceFromSignalsResult,
  PlacedOrderResult,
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

/* ===================== v0.9.40：信号 → 模拟下单 ===================== */

/** paper 账户（由台账推导，UI 可直接展示） */
function account(initialCapital?: number): PaperAccountView {
  const capital = Number(initialCapital) > 0 ? Number(initialCapital) : 100000;
  return buildPaperAccount(dataService.orders(), capital, (code) => latestPriceOf(code));
}

/** 取本地最后一根日 K 的收盘价与成交量（无数据返回 null，绝不编价） */
function latestBarOf(code: string): { price: number; volume: number; date: string } | null {
  try {
    const s = dataService.getSeries(code);
    if (!s || !s.bars.length) return null;
    const b = s.bars[s.bars.length - 1]!;
    if (!(b.close > 0)) return null;
    return { price: b.close, volume: Number(b.volume) || 0, date: b.date };
  } catch {
    return null;
  }
}

function latestPriceOf(code: string): number {
  const b = latestBarOf(code);
  return b ? b.price : 0;
}

/**
 * 从选股/候选清单批量建 **paper** 单（v0.9.40）。
 *
 * ★ 这是「动态测试」的每日动作入口：屏幕上的候选 → 过闸门 → 落成订单 → 人工确认成交 → 台账可对账。
 * ★ 三条硬约束（缺一条就又回到审计前的状态）：
 *   ① 每一笔都必须过 gateBuy（单票/总仓位/持仓数/容量），**没有绕过闸门的建单路径**；
 *   ② 买入必须是 100 股整数倍；被拦下的意图也落一张 rejected 单，事后能查「为什么这只没买」；
 *   ③ 建单只到 submitted，**绝不假装成交**——成交价要用户按真实操作填（或模拟填），
 *      「软件替用户判定成交」是最容易变成自欺的一步。
 */
function placeFromSignals(input: PlaceFromSignalsInput | undefined): PlaceFromSignalsResult {
  const picks = Array.isArray(input?.picks) ? input!.picks : [];
  const capital = Number(input?.initialCapital) > 0 ? Number(input!.initialCapital) : 100000;
  const limits = sanitizeRiskLimits(input?.limits ?? DEFAULT_RISK_LIMITS);
  const maxVolumePct = Number(input?.maxVolumePct);
  const source = input?.source === 'signal' ? 'signal' : 'candidate';
  const baseNote = String(input?.note ?? '来自候选清单');

  const existing = dataService.orders();
  const acc = buildPaperAccount(existing, capital, latestPriceOf);
  const heldCodes = new Set(acc.positions.map((p) => p.code));
  const openBuyCodes = new Set(
    existing
      .filter((o) => o.side === 'buy' && (o.status === 'submitted' || o.status === 'accepted' || o.status === 'partiallyFilled'))
      .map((o) => o.code),
  );
  // 本批次内累积的冻结额度：不累计的话，一次点 20 只每只都以为自己是第一笔，会集体超仓
  let reservedValue = acc.pendingBuyValue;
  let reservedCount = acc.pendingCount;

  const results: PlacedOrderResult[] = [];
  let placed = 0;
  let rejected = 0;

  const reject = (code: string, name: string, price: number, reason: string): void => {
    rejected += 1;
    const c = create({
      code,
      name,
      side: 'buy',
      qty: LOT_SIZE,
      limitPrice: price > 0 ? price : null,
      source,
      note: `${baseNote}｜被闸门拦下：${reason}`,
    });
    if (c.ok) {
      advance({ orderId: c.id, type: 'reject', reason });
    }
    results.push({ code, name, ok: false, orderId: c.ok ? c.id : 0, qty: 0, price, reason });
  };

  for (const p of picks) {
    const code = String(p?.code ?? '').trim();
    if (!code) continue;
    const name = String(p?.name ?? code);
    const bar = latestBarOf(code);
    if (!bar) {
      results.push({ code, name, ok: false, orderId: 0, qty: 0, price: 0, reason: '本地无该股日 K，无法定价（不建单，也不猜价）' });
      rejected += 1;
      continue;
    }
    const price = Number(p?.price) > 0 ? Number(p.price) : bar.price;

    if (heldCodes.has(code)) {
      reject(code, name, price, '已持有该标的（同一标的只留一笔，避免无意识的加仓）');
      continue;
    }
    if (openBuyCodes.has(code)) {
      reject(code, name, price, '已有在途买单未完成');
      continue;
    }

    const state = {
      equity: acc.equity,
      positionValue: acc.positionValue + reservedValue,
      positionCount: acc.positions.length + reservedCount,
      // 手工建单时没有日内权益快照 → 熔断不判定（回测里才有），如实说明而不是假装算过
      dayStartEquity: 0,
    };
    const gate = gateBuy({
      state,
      limits,
      price,
      maxVolumePct,
      volumeShares: bar.volume,
    });
    if (!gate.allowed) {
      reject(code, name, price, gate.reason);
      continue;
    }
    const wantQty = Number(p?.qty) > 0
      ? Math.floor(Number(p.qty) / LOT_SIZE) * LOT_SIZE
      : gate.maxQty;
    const qty = Math.min(wantQty, gate.maxQty);
    if (qty < LOT_SIZE) {
      reject(code, name, price, `可成交股数 ${qty} 不足 1 手（${LOT_SIZE} 股）`);
      continue;
    }
    const c = create({
      code,
      name,
      side: 'buy',
      qty,
      limitPrice: price,
      source,
      note: `${baseNote}｜闸门口径：${gate.reason}`,
    });
    if (!c.ok) {
      rejected += 1;
      results.push({ code, name, ok: false, orderId: 0, qty: 0, price, reason: c.error ?? '写入失败' });
      continue;
    }
    placed += 1;
    openBuyCodes.add(code);
    reservedValue += qty * price;
    reservedCount += 1;
    results.push({ code, name, ok: true, orderId: c.id, qty, price, reason: `放行：最多 ${gate.maxQty} 股；${gate.reason}` });
  }

  return {
    ok: placed > 0,
    placed,
    rejected,
    results,
    account: account(capital),
    note:
      '以上均为 paper 模拟单：仅落本机台账，不报单、不成交、不动真实资金。'
      + '建单只到「已提交」，成交要您按实际（或模拟）价格手动确认；被拦下的标的也留了一张 rejected 单，方便事后查原因。'
      + '单个账户初始资金按传入值计算（默认 10 万），只用于风控预算。',
  };
}

/* ===================== v0.9.45 实盘对账 ===================== */

/**
 * 导入券商成交流水（用户粘贴 CSV / 制表符）。
 *
 * ★ 这不是「连券商」。用户自己从券商客户端导出成交明细、粘贴进来，软件只负责解析与比对。
 * ★ `dryRun` 只解析不入库 —— 让用户先看清「解析出几笔、跳过了哪几行」再决定要不要写库。
 * ★ 解析失败的行**一条都不丢**，全部带行号与原因回传给 UI。
 */
function importBrokerFills(req?: { text: string; dryRun?: boolean }): {
  ok: boolean;
  parsed: number;
  inserted: number;
  skipped: { line: number; raw: string; reason: string }[];
  note: string;
} {
  const text = String(req?.text ?? '');
  if (!text.trim()) {
    return { ok: false, parsed: 0, inserted: 0, skipped: [], note: '没有粘贴任何内容' };
  }
  const r = parseBrokerCsv(text);
  const head = `识别到 ${r.fills.length} 笔成交（分隔符 ${r.delimiter === '\t' ? '制表符' : '逗号'}，`
    + `${r.headerDetected ? '含表头' : '无表头·按固定列序'}），跳过 ${r.skipped.length} 行。`;
  if (req?.dryRun === true) {
    return {
      ok: r.fills.length > 0,
      parsed: r.fills.length,
      inserted: 0,
      skipped: r.skipped,
      note: `${head}（试解析：未写入数据库）`,
    };
  }
  const inserted = dataService.brokerFillUpsertMany(
    r.fills.map((f) => ({
      tradeDate: f.tradeDate,
      code: f.code,
      name: f.name,
      side: f.side,
      qty: f.qty,
      price: f.price,
      fee: f.fee,
      brokerOrderId: f.brokerOrderId,
      raw: f.raw,
    })),
  );
  log.info(`[order] 导入券商流水 ${r.fills.length} 笔，新增 ${inserted} 笔（重复导入会被唯一键挡住）`);
  return {
    ok: inserted > 0 || r.fills.length > 0,
    parsed: r.fills.length,
    inserted,
    skipped: r.skipped,
    note:
      `${head}入库新增 ${inserted} 笔`
      + `（${r.fills.length - inserted} 笔为重复导入，已按「日期+代码+方向+数量+价格+编号」去重）。`
      + '★ 这些是**外部快照**：本机台账没有被改动，对账只做比对不改账。',
  };
}

/** 与已导入的券商流水做对账（不改任何台账，只出报告） */
function reconcileBroker(): BrokerReconcileReport {
  const rows = dataService.brokerFills();
  const fills = rows.map((r) => ({
    tradeDate: r.tradeDate,
    code: r.code,
    name: r.name,
    side: r.side,
    qty: r.qty,
    price: r.price,
    fee: r.fee,
    brokerOrderId: r.brokerOrderId,
    raw: '',
  }));
  const { from, to } = rangeOfFills(fills);
  return reconcileWithBroker(dataService.orders(), fills, { from, to });
}

function brokerFillList(): BrokerFillRow[] {
  return dataService.brokerFills();
}

function clearBrokerFills(): { ok: boolean; note: string } {
  dataService.brokerFillClear();
  log.info('[order] 券商流水已清空');
  return { ok: true, note: '已清空的只是导入的外部流水，本机 paper 台账一字未动。' };
}

export const orderService = {
  list,
  create,
  advance,
  remove,
  reconcile,
  transitions,
  canAdvance,
  account,
  placeFromSignals,
  importBrokerFills,
  reconcileBroker,
  brokerFillList,
  clearBrokerFills,
};
