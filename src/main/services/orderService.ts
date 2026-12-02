import log from 'electron-log';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataService } from './dataService';
import {
  applyEvent,
  reconcileBook,
  summarizeBook,
  buildPaperAccount,
  canAdvance,
  ORDER_TRANSITIONS,
} from '../../../strategy/orderMachine';
import { AuditLog } from '../../../strategy/engine/AuditLog';
import { RiskManager } from '../../../strategy/engine/RiskManager';
import { SimBroker } from '../../../strategy/engine/SimBroker';
import { OrderManager } from '../../../strategy/engine/OrderManager';
import {
  omsActionOf,
  orderDraftFromUi,
  portfolioStateFromAccount,
  riskManagerForUi,
} from '../../../strategy/engine/uiOrderBridge';
import type { AuditEntry, PortfolioState, RiskVerdict } from '../../../strategy/engine/types';
import { gateBuy, sanitizeRiskLimits, LOT_SIZE, DEFAULT_RISK_LIMITS, type RiskLimits } from '../../shared/riskGate';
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

/* ===================== v0.9.50：UI 主下单路径接入 RMS / OMS ===================== */

interface UiEngineSession {
  audit: AuditLog;
  /** v0.9.51：原始 YAML 风控配置保留在会话里，paper 日常化按自身上限重新取严（不放宽） */
  yamlRisk: RiskManager;
  risk: RiskManager;
  broker: SimBroker;
  oms: OrderManager;
  /** DB 数字订单号 → OMS 字符串订单号；进程重启后从审计流水反查 */
  byDbOrder: Map<number, string>;
  snapshotFile: string;
}

let uiEngine: UiEngineSession | null = null;

/** 开发态与打包态都能找到 config/risk.yaml；找不到时 RiskManager 会回退并如实记 WARN */
function riskConfigPath(): string {
  const cwd = process.cwd();
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? cwd;
  const candidates = [
    join(cwd, 'config', 'risk.yaml'),
    join(resources, 'config', 'risk.yaml'),
    join(resources, 'app.asar', 'config', 'risk.yaml'),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

/**
 * 引擎会话单例：审计日志与 quantpilot.db 同目录，simulate 快照也落同目录。
 * ★ 重启顺序：先恢复仿真接口快照（远端真相源），再从审计流水重放 OMS 本地态，
 *   这样 reconcile() 在重启后仍有两方可比，不会「永远自洽」造假绿。
 */
function engine(): UiEngineSession {
  if (uiEngine) return uiEngine;
  const dir = dirname(dataService.dbPath());
  const audit = new AuditLog(dir, 'engine-audit.jsonl');
  const yamlRisk = RiskManager.fromYaml(riskConfigPath(), audit);
  const broker = new SimBroker();
  const oms = new OrderManager(broker, audit, { mode: 'simulation' });
  const snapshotFile = join(dir, 'engine-broker-snapshot.json');
  if (existsSync(snapshotFile)) {
    try {
      broker.restore(JSON.parse(readFileSync(snapshotFile, 'utf8')));
    } catch (err) {
      audit.append({
        component: 'ENGINE', kind: 'ui.broker.restore-failed', decision: 'WARN',
        reason: `仿真接口快照恢复失败，远端视为空：${err instanceof Error ? err.message : String(err)}`,
        summary: { snapshotFile },
      });
    }
  }
  const restored = oms.restore();
  const risk = riskManagerForUi(yamlRisk, audit, DEFAULT_RISK_LIMITS);
  audit.append({
    component: 'ENGINE', kind: 'ui.engine.ready', decision: 'INFO',
    reason: 'UI 主下单路径已接入 RMS/OMS；全程 paper/仿真，不连券商',
    mode: 'simulation',
    summary: { configPath: yamlRisk.configPath, configSource: yamlRisk.source, restored, riskSource: risk.source },
  });
  uiEngine = { audit, yamlRisk, risk, broker, oms, byDbOrder: new Map(), snapshotFile };
  return uiEngine;
}

/** 每次 OMS 事件同步后持久化仿真接口快照（重启后对账的远端真相源） */
function persistBroker(e: UiEngineSession): void {
  try {
    writeFileSync(e.snapshotFile, JSON.stringify(e.broker.snapshot()), 'utf8');
  } catch (err) {
    log.warn(`[order] 仿真接口快照写入失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** DB 订单号 → OMS 订单号（内存优先，重启后查审计流水） */
function findOmsId(e: UiEngineSession, dbOrderId: number): string | null {
  const direct = e.byDbOrder.get(dbOrderId);
  if (direct) return direct;
  const row = e.audit.query({ component: 'ENGINE', kind: 'ui.order.bridged' })
    .find((r) => Number(r.summary.dbOrderId) === dbOrderId);
  return row ? String(row.orderId ?? '') : null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function listAll(): { orders: OrderRecord[]; events: OrderEvent[] } {
  return { orders: withResolvedNames(dataService.orders()), events: dataService.orderEvents() };
}

/**
 * v0.9.60：把「名称为空 / 名称就是代码」的订单补上中文名。
 *
 * 为什么在展示层修而不是只修写入路径：库里已经存在一批 name = code 的历史订单
 * （早期从候选批量建单只传了代码），光改写入救不了它们，而 UI 上一列 `sh.600187`
 * 等于没有名字。这里只改**返回值**，不动库 —— 台账是 append-only 的账本，
 * 为了好看去改历史记录是本末倒置。
 */
function withResolvedNames(orders: OrderRecord[]): OrderRecord[] {
  const missing = [...new Set(orders.filter((o) => !o.name || o.name === o.code).map((o) => o.code))];
  if (missing.length === 0) return orders;
  let names: Map<string, string>;
  try {
    names = dataService.namesOf(missing);
  } catch {
    return orders;
  }
  if (names.size === 0) return orders;
  return orders.map((o) => {
    if (o.name && o.name !== o.code) return o;
    const n = names.get(o.code);
    return n ? { ...o, name: n } : o;
  });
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

interface CreateOpts {
  /** placeFromSignals 已判过闸门，reject 留痕单不再判第二次 */
  skipRisk?: boolean;
  limits?: RiskLimits;
  capital?: number;
  maxVolumePct?: number;
  signalDate?: string;
}

/**
 * ★ v0.9.50：这里曾是「只校验参数就写库」的旁路 —— 静态审计点名的
 *   「主下单路径没过前置闸门」就在此处闭合。所有买入单先经 RiskManager.check，
 *   放行后再由 OrderManager.submit 产生 on_order/on_trade 事件流水；
 *   DB 台账保留为第二本账，两本账在 engineReconcile() 里按订单 ID 核对。
 */
function create(req: OrderCreateInput | undefined, opts: CreateOpts = {}): { ok: boolean; id: number; error: string | null } {
  const code = String(req?.code ?? '').trim();
  if (!code) return { ok: false, id: 0, error: '缺少股票代码' };
  const side = req?.side === 'sell' ? 'sell' : 'buy';
  const qtyRaw = Number(req?.qty);
  if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) return { ok: false, id: 0, error: '数量必须为正数' };
  if (side === 'buy' && qtyRaw % LOT_SIZE !== 0) {
    return { ok: false, id: 0, error: `买入数量必须是 ${LOT_SIZE} 股的整数倍（当前 ${qtyRaw}）` };
  }
  const limitPrice = Number(req?.limitPrice);
  const fillPrice = Number(req?.fillPrice);
  const fillNow = req?.fillNow === true;
  if (fillNow && (!Number.isFinite(fillPrice) || fillPrice <= 0)) {
    return { ok: false, id: 0, error: '「建单即成交」必须填写正的成交价' };
  }
  const source = req?.source === 'candidate' || req?.source === 'signal' ? req.source : 'manual';
  // v0.9.60：没给名称就查库补中文名，别再让台账上只剩一行冷冰冰的代码
  const name = String(req?.name ?? '').trim() || dataService.namesOf([code]).get(code) || code;
  const baseNote = String(req?.note ?? '');
  const bar = latestBarOf(code);
  // 参考价优先级：成交价 > 限价 > 本地日 K 收盘价；都没有就交给闸门以「价格无效」拒绝，绝不猜价
  const refPrice = fillNow ? fillPrice
    : (Number.isFinite(limitPrice) && limitPrice > 0 ? limitPrice : (bar?.price ?? 0));

  const e = engine();
  let verdict: RiskVerdict;
  let qty = qtyRaw;

  if (side === 'buy' && !opts.skipRisk) {
    const capital = Number(opts.capital) > 0 ? Number(opts.capital) : 100000;
    const limits = sanitizeRiskLimits(opts.limits ?? DEFAULT_RISK_LIMITS);
    const acc = buildPaperAccount(dataService.orders(), capital, latestPriceOf);
    const state = portfolioStateFromAccount(acc, {
      limits,
      capital,
      maxVolumePct: Number(opts.maxVolumePct) || 0,
      priceByCode: { [code]: refPrice },
      volumeByCode: bar ? { [code]: Number(bar.volume) || 0 } : {},
      // 手工建单没有日内 / 历史权益快照：0 = 不判定，不是「没触发」
      dayStartEquity: 0,
      peakEquity: 0,
      lotSize: LOT_SIZE,
    });
    verdict = e.risk.check({
      code, side, refPrice, requestedQty: qty, state,
      summary: { source, fillNow, path: 'UI_ORDER_CREATE' },
    });
    if (!verdict.allowed) {
      log.warn(`[order] RMS 拒绝 ${code} ${qty} 股：${verdict.reason}`);
      return { ok: false, id: 0, error: `风控闸门拒绝：${verdict.reason}` };
    }
    if (verdict.maxQty > 0 && verdict.maxQty < qty) qty = verdict.maxQty;
  } else {
    verdict = {
      allowed: true, maxQty: qty, budget: refPrice * qty,
      rule: side === 'sell' ? 'sell-not-buy-gate' : 'prechecked-by-placeFromSignals',
      reason: side === 'sell'
        ? '卖单不经过买入预算闸门（gateBuy 只判买入），如实留痕'
        : '本笔已由 placeFromSignals 预过闸门，RMS 决策见前置审计',
    };
    if (side === 'sell') {
      e.audit.append({
        component: 'ENGINE', kind: 'ui.risk.sell-bypass', decision: 'INFO',
        reason: verdict.reason, mode: 'simulation',
        summary: { code, qty, refPrice, source },
      });
    }
  }

  const at = nowIso();
  const id = dataService.orderCreate({
    code,
    name,
    side,
    status: fillNow ? 'filled' : 'submitted',
    orderQty: qty,
    filledQty: fillNow ? qty : 0,
    avgFillPrice: fillNow ? fillPrice : null,
    limitPrice: Number.isFinite(limitPrice) && limitPrice > 0 ? limitPrice : null,
    source,
    note: `${baseNote}｜RMS=${verdict.rule}`.trim(),
    at,
  });
  if (id <= 0) return { ok: false, id: 0, error: '写入失败（数据库被占用？）' };

  const draft = orderDraftFromUi({
    code, name, side, qty, refPrice,
    signalDate: opts.signalDate ?? at.slice(0, 10),
    verdict, stopLossPct: e.risk.stopLossPct,
  });
  const sub = e.oms.submit(draft);
  if (!sub.accepted) {
    // 仿真接口拒收就把刚写的 DB 单撤掉，绝不留「本地有单、发送端没有」的孤儿
    dataService.orderDelete(id);
    return { ok: false, id: 0, error: `仿真接口拒收：${sub.reason}` };
  }
  e.byDbOrder.set(id, sub.orderId);
  e.audit.append({
    component: 'ENGINE', kind: 'ui.order.bridged', decision: 'INFO',
    reason: 'UI 建单已接入 RMS 闸门 + OMS 事件流水（paper）',
    orderId: sub.orderId, mode: 'simulation',
    summary: { dbOrderId: id, code, side, qty, refPrice, riskRule: verdict.rule, source },
  });
  if (fillNow) e.oms.fill(sub.orderId, qty, fillPrice, '建单即成交（paper）');
  persistBroker(e);
  log.info(`[order] 建单 #${id} ${code} ${side} ${qty} 股（paper 台账 + OMS ${sub.orderId}，非实盘成交）`);
  return { ok: true, id, error: null };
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

  // ★ v0.9.50：DB 台账推进成功后同步 OMS 事件流水（同一套 applyEvent 规则，不另写状态机）
  const action = omsActionOf(type);
  if (action) {
    const e = engine();
    const omsId = findOmsId(e, id);
    if (omsId) {
      const reason = String(req?.reason ?? '');
      const omsQty = Number(req?.qty) || (type === 'fill' || type === 'partialFill' ? order.orderQty - order.filledQty : 0);
      const omsPrice = Number.isFinite(price) && price > 0 ? price : 0;
      let sr: { ok: boolean; error: string | null };
      switch (action) {
        case 'fill': sr = e.oms.fill(omsId, omsQty, omsPrice, reason || '全部成交（paper）'); break;
        case 'partialFill': sr = e.oms.partialFill(omsId, omsQty, omsPrice, reason || '部分成交（paper）'); break;
        case 'cancel': sr = e.oms.cancel(omsId, reason || '撤单（paper）'); break;
        case 'reject': sr = e.oms.reject(omsId, reason || '拒绝（paper）'); break;
      }
      if (!sr.ok) {
        // 不回滚 DB：两本账的差异要能被看见并留痕，静默回滚才是真危险
        e.audit.append({
          component: 'ENGINE', kind: 'ui.oms.sync-failed', decision: 'WARN',
          reason: sr.error ?? 'OMS 同步失败', orderId: omsId, mode: 'simulation',
          summary: { dbOrderId: id, type, from: order.status, to: r.core.status },
        });
      }
      persistBroker(e);
    } else {
      e.audit.append({
        component: 'ENGINE', kind: 'ui.oms.no-mapping', decision: 'WARN',
        reason: 'DB 订单无 OMS 映射（v0.9.50 之前创建），本次状态变更未进 OMS 流水',
        orderId: String(id), mode: 'simulation',
        summary: { type, from: order.status, to: r.core.status },
      });
    }
  }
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
    }, { skipRisk: true });
    if (c.ok) {
      advance({ orderId: c.id, type: 'reject', reason });
    }
    results.push({ code, name, ok: false, orderId: c.ok ? c.id : 0, qty: 0, price, reason });
  };

  // v0.9.60：批量建单通常只传代码，一次性查名，别让每张单都退化成 `sh.600187`
  const nameMap = dataService.namesOf(
    picks.map((p) => String(p?.code ?? '').trim()).filter((c) => c.length > 0),
  );

  for (const p of picks) {
    const code = String(p?.code ?? '').trim();
    if (!code) continue;
    const name = String(p?.name ?? '').trim() || nameMap.get(code) || code;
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
    }, { limits, capital, maxVolumePct });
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

/* ===================== v0.9.51：paper 日常化复用同一引擎会话 ===================== */

/**
 * ★ 为什么直接复用 orderService 的 engine()：
 *   paper 每日自动建单是**最后一条 DB 写入路径**。若另建一个 AuditLog / SimBroker，
 *   审计与仿真快照就会分裂成两本互不相干的账，engineReconcile 永远显示「没有漂移」——
 *   那正是静态审计点名的假绿。这里只加薄适配函数，DB 台账写入仍留在 paperDailyService
 *   （它带 fee 与历史业务时刻，不能改走 advance() 丢字段）。
 */

export interface DailyRiskCheckInput {
  code: string;
  refPrice: number;
  requestedQty: number;
  state: PortfolioState;
  limits: RiskLimits;
  signalDate: string;
  tradeDate: string;
  at?: string;
}

/** 每日自动建单的前置风控：与 UI 一样按「YAML ∩ paper 参数上限」取严，绝不静默放宽 */
export function dailyRiskCheck(input: DailyRiskCheckInput): RiskVerdict {
  const e = engine();
  const limits = sanitizeRiskLimits(input.limits);
  const risk = riskManagerForUi(e.yamlRisk, e.audit, limits, 'PAPER_DAILY_BUY');
  if (input.at) e.audit.setAtOverride(input.at);
  try {
    return risk.check({
      code: input.code,
      side: 'buy',
      refPrice: Number(input.refPrice),
      requestedQty: Number(input.requestedQty),
      state: input.state,
      summary: {
        path: 'PAPER_DAILY_BUY',
        tradeDate: input.tradeDate,
        signalDate: input.signalDate,
        source: 'paperDaily',
      },
    });
  } finally {
    if (input.at) e.audit.clearAtOverride();
  }
}

export interface DailyOrderSubmittedInput {
  dbOrderId: number;
  code: string;
  name: string;
  side: 'buy' | 'sell';
  qty: number;
  refPrice: number;
  signalDate: string;
  tradeDate: string;
  verdict: RiskVerdict;
  stopLossPct?: number;
  at?: string;
}

/** DB 建单成功后同步 OMS：kind 沿用 ui.order.bridged，保证重启后 findOmsId 仍能反查 */
export function dailyOrderSubmitted(input: DailyOrderSubmittedInput): {
  ok: boolean; orderId: string; error: string | null;
} {
  const e = engine();
  const draft = orderDraftFromUi({
    code: input.code,
    name: input.name,
    side: input.side,
    qty: Number(input.qty),
    refPrice: Number(input.refPrice),
    signalDate: input.signalDate,
    verdict: input.verdict,
    stopLossPct: Number(input.stopLossPct) || e.risk.stopLossPct,
  });
  if (input.at) e.audit.setAtOverride(input.at);
  try {
    const sub = e.oms.submit(draft);
    if (!sub.accepted) {
      e.audit.append({
        component: 'ENGINE', kind: 'daily.order.rejected-by-broker', decision: 'REJECT',
        reason: `仿真接口拒收：${sub.reason}`, mode: 'simulation',
        summary: { dbOrderId: input.dbOrderId, tradeDate: input.tradeDate, code: input.code, qty: input.qty },
      });
      return { ok: false, orderId: '', error: sub.reason };
    }
    e.byDbOrder.set(input.dbOrderId, sub.orderId);
    e.audit.append({
      component: 'ENGINE', kind: 'ui.order.bridged', decision: 'INFO',
      reason: 'paper 日常建单已接入 RMS 闸门 + OMS 事件流水（paper/仿真）',
      orderId: sub.orderId, mode: 'simulation',
      summary: {
        dbOrderId: input.dbOrderId, code: input.code, side: input.side, qty: input.qty,
        refPrice: input.refPrice, riskRule: input.verdict.rule,
        source: 'paperDaily', path: input.side === 'buy' ? 'PAPER_DAILY_BUY' : 'PAPER_DAILY_EXIT',
        tradeDate: input.tradeDate, signalDate: input.signalDate,
      },
    });
    persistBroker(e);
    return { ok: true, orderId: sub.orderId, error: null };
  } finally {
    if (input.at) e.audit.clearAtOverride();
  }
}

export interface DailyOrderEventInput {
  dbOrderId: number;
  type: OrderEventType;
  qty?: number;
  price?: number | null;
  reason?: string;
  tradeDate: string;
  at?: string;
}

/** DB 结算事件成功后同步 OMS；历史单无映射时如实 WARN，不伪造轨迹 */
export function dailyOrderEvent(input: DailyOrderEventInput): { ok: boolean; error: string | null } {
  const e = engine();
  const omsId = findOmsId(e, Number(input.dbOrderId));
  const action = omsActionOf(input.type);
  if (!action) return { ok: true, error: null }; // accept 由 submit 自动产生，不重复同步
  if (!omsId) {
    e.audit.append({
      component: 'ENGINE', kind: 'daily.oms.unmapped', decision: 'WARN',
      reason: 'DB 订单没有 OMS 映射（引擎接入前创建），本次只记 DB 台账，不伪造引擎轨迹',
      mode: 'simulation',
      summary: { dbOrderId: input.dbOrderId, type: input.type, tradeDate: input.tradeDate },
    });
    return { ok: false, error: '无 OMS 映射（接入前创建）' };
  }
  if (input.at) e.audit.setAtOverride(input.at);
  try {
    const qty = Number(input.qty) || 0;
    const price = Number(input.price) || 0;
    const reason = String(input.reason ?? '');
    let sr: { ok: boolean; error: string | null };
    switch (action) {
      case 'fill': sr = e.oms.fill(omsId, qty, price, reason || 'paper 日常结算（全部成交）'); break;
      case 'partialFill': sr = e.oms.partialFill(omsId, qty, price, reason || 'paper 日常结算（部分成交）'); break;
      case 'cancel': sr = e.oms.cancel(omsId, reason || 'paper 日常结算（撤单）'); break;
      case 'reject': sr = e.oms.reject(omsId, reason || 'paper 日常结算（拒单）'); break;
    }
    if (!sr.ok) {
      // 不回滚 DB：两本账的差异必须能被看见，静默回滚才是真危险
      e.audit.append({
        component: 'ENGINE', kind: 'daily.oms.sync-failed', decision: 'WARN',
        reason: sr.error ?? 'OMS 同步失败', orderId: omsId, mode: 'simulation',
        summary: { dbOrderId: input.dbOrderId, type: input.type, tradeDate: input.tradeDate },
      });
    }
    persistBroker(e);
    return sr;
  } finally {
    if (input.at) e.audit.clearAtOverride();
  }
}

/* ===================== v0.9.50：可审计查询入口 ===================== */

/** 一笔 DB 订单的完整引擎层轨迹（RMS 决策 + OMS 状态变更 + 对账），按订单 ID 查询 */
function engineTrace(dbOrderId: number): {
  dbOrderId: number;
  omsOrderId: string | null;
  entries: AuditEntry[];
  note: string;
} {
  const e = engine();
  const omsId = findOmsId(e, Number(dbOrderId));
  const entries = omsId ? e.audit.trace(omsId) : [];
  return {
    dbOrderId: Number(dbOrderId),
    omsOrderId: omsId,
    entries,
    note: omsId
      ? `轨迹来自独立审计日志（${e.audit.file}），按 OMS 订单 ID ${omsId} 过滤；全程 paper/仿真。`
      : '该 DB 订单没有 OMS 映射（v0.9.50 之前创建），无引擎层轨迹。',
  };
}

/** 两本账按订单 ID 对账：OMS 本地态 vs 仿真接口 + DB 台账覆盖度 */
function engineReconcile() {
  const e = engine();
  const omsReport = e.oms.reconcile();
  const orders = dataService.orders();
  const dbUnmapped = orders.filter((o) => !findOmsId(e, o.id)).map((o) => o.id);
  return {
    ...omsReport,
    dbOrders: orders.length,
    dbUnmapped,
    ok: omsReport.ok && dbUnmapped.length === 0,
    note: omsReport.note + ` DB 台账 ${orders.length} 笔，其中 ${dbUnmapped.length} 笔无 OMS 映射（v0.9.50 之前创建）。`,
  };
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
  engineTrace,
  engineReconcile,
  importBrokerFills,
  reconcileBroker,
  brokerFillList,
  clearBrokerFills,
};
