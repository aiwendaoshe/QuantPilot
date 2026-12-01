import type {
  BrokerPairRow,
  BrokerReconcileReport,
  OrderRecord,
  OrderSide,
  ReconcileIssue,
} from '../src/shared/types/order';

/**
 * 实盘对账（v0.9.45）—— 纯函数、零 IO。
 *
 * ★ 定位说清楚：本软件**不连券商**。对账的输入是用户自己从券商客户端导出的成交明细
 *   （复制粘贴成 CSV / 制表符），解析后与**本机 paper 台账**逐组比对。
 *   它的价值不是「自动同步」，而是把「我以为我买了」和「券商说我买了」摆在一起看，
 *   差异一条条列出来 —— 这一步没做，动态测试就永远只是「软件的自我评价」。
 *
 * ★ 为什么是「按 code+方向 分组」而不是「逐笔配对」：
 *   券商流水里有成交编号（broker_order_id），本机台账里没有对应字段，逐笔配对只能靠
 *   日期 + 价格猜，猜错了会把「两笔正常成交」误报成差异。分组比对（同一标的方向的
 *   合计股数 / 成交均价）不依赖猜测，差异一旦存在必然暴露，只是粒度粗一档。
 *   ★ 这一点必须写在 UI 上，不能让人以为这是逐笔核账。
 *
 * ★ 未建模：手续费差异（券商佣金率各不相同，本机按万 2.5 估）、印花税地区差异、
 *   融资融券、分红送股导致的成本价调整。
 */

/** 解析出的一条成交流水 */
export interface BrokerFill {
  tradeDate: string;
  code: string;
  name: string;
  side: OrderSide;
  qty: number;
  price: number;
  fee: number;
  brokerOrderId: string;
  raw: string;
}

export interface BrokerParseResult {
  fills: BrokerFill[];
  skipped: { line: number; raw: string; reason: string }[];
  /** 识别到的分隔符（`,` 或 `\t`），写进提示让用户知道按什么切的 */
  delimiter: ',' | '\t';
  /** 是否识别到表头 */
  headerDetected: boolean;
}

const DATE_RE = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})/;
const CODE_RE = /^(\d{6})(?:\.(SH|SZ|BJ))?$/i;

function normDate(s: string): string {
  const t = String(s ?? '').trim().replace(/[年月]/g, '-').replace(/日/g, '');
  const m = DATE_RE.exec(t);
  if (!m) return '';
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function dbCodeOf(numeric: string): string {
  const s = String(numeric ?? '').trim();
  const m = CODE_RE.exec(s);
  if (!m) return '';
  const digits = m[1] as string;
  const mk = (m[2] ?? '').toUpperCase();
  if (mk === 'SH') return `sh.${digits}`;
  if (mk === 'SZ') return `sz.${digits}`;
  if (mk === 'BJ') return `bj.${digits}`;
  if (digits.startsWith('6')) return `sh.${digits}`;
  if (digits.startsWith('4') || digits.startsWith('8') || digits.startsWith('92')) return `bj.${digits}`;
  return `sz.${digits}`;
}

function numOf(s: string): number {
  const t = String(s ?? '').replace(/[,，¥￥\s]/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : Number.NaN;
}

const HEADER_WORDS = ['日期', '时间', '代码', '证券', '名称', '操作', '方向', '业务', '数量', '股数', '价格', '均价', '金额', '费用', '佣金', '成交'];

/** 表头列名 → 语义字段 */
function headerIndexOf(cols: string[]): Partial<Record<'date' | 'code' | 'name' | 'side' | 'qty' | 'price' | 'fee' | 'id', number>> {
  const out: Partial<Record<'date' | 'code' | 'name' | 'side' | 'qty' | 'price' | 'fee' | 'id', number>> = {};
  const put = (key: keyof typeof out, i: number): void => {
    if (out[key] === undefined) out[key] = i;
  };
  cols.forEach((raw, i) => {
    const c = String(raw ?? '').trim();
    if (!c) return;
    if (/成交日期|委托日期|发生日期|^日期$|成交时间|^时间$/.test(c)) put('date', i);
    else if (/证券代码|股票代码|^代码$/.test(c)) put('code', i);
    else if (/证券名称|股票名称|^名称$|证券简称/.test(c)) put('name', i);
    else if (/买卖标志|操作|业务名称|委托类别|交易类别|^方向$|买卖方向/.test(c)) put('side', i);
    else if (/成交数量|成交股数|^数量$|^股数$/.test(c)) put('qty', i);
    else if (/成交均价|成交价格|^价格$|委托价格/.test(c)) put('price', i);
    else if (/手续费|佣金|净佣金|费用合计|^费用$/.test(c)) put('fee', i);
    else if (/成交编号|合同编号|委托编号|流水号/.test(c)) put('id', i);
  });
  return out;
}

/**
 * 解析券商成交明细（CSV / 制表符）。
 *
 * 两种模式：
 *  ① **有表头**（推荐）：按键名匹配列，容忍列顺序与多余列；
 *  ② **无表头**：只接受「日期, 代码, 名称, 方向, 数量, 价格[, 费用]" 这个顺序，
 *     且首个字段必须能解析成日期、第二个必须是 6 位代码 —— 否则整行跳过并给出原因。
 *
 * ★ 解析不了的**一律记进 skipped**，绝不默默丢掉：漏一行就可能把「对不上」错报成「对得上」。
 */
export function parseBrokerCsv(text: string): BrokerParseResult {
  const rawLines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const skipped: { line: number; raw: string; reason: string }[] = [];
  const fills: BrokerFill[] = [];
  if (!rawLines.length) {
    return { fills, skipped, delimiter: ',', headerDetected: false };
  }
  // 分隔符：制表符优先（从 Excel/券商客户端复制通常是制表符）
  const tabCount = rawLines.filter((l) => l.includes('\t')).length;
  const delimiter: ',' | '\t' = tabCount >= Math.ceil(rawLines.length / 2) ? '\t' : ',';
  const split = (l: string): string[] => (delimiter === '\t' ? l.split('\t') : l.split(','));

  let idx: ReturnType<typeof headerIndexOf> = {};
  let headerDetected = false;
  let start = 0;
  const firstCols = split(rawLines[0] as string).map((c) => c.trim());
  if (firstCols.some((c) => HEADER_WORDS.some((w) => c.includes(w))) && !normDate(firstCols[0] ?? '')) {
    idx = headerIndexOf(firstCols);
    headerDetected = true;
    start = 1;
  }

  for (let i = start; i < rawLines.length; i += 1) {
    const line = rawLines[i] as string;
    const cols = split(line).map((c) => c.trim().replace(/^"|"$/g, ''));
    const lineNo = i + 1;
    const skip = (reason: string): void => {
      skipped.push({ line: lineNo, raw: line, reason });
    };

    // 取字段：有表头按列号，无表头按固定位次
    const pick = (key: 'date' | 'code' | 'name' | 'side' | 'qty' | 'price' | 'fee' | 'id', pos: number): string => {
      const at = idx[key];
      const v = at !== undefined ? cols[at] : cols[pos];
      return String(v ?? '');
    };

    const date = normDate(pick('date', 0));
    if (!date) {
      skip('第 1 列（或「日期」列）不是可识别的日期');
      continue;
    }
    const code = dbCodeOf(pick('code', 1));
    if (!code) {
      skip('第 2 列（或「代码」列）不是 6 位证券代码');
      continue;
    }

    const sideRaw = pick('side', 3);
    // 券商写法极多：买入/证券买入/担保品买入/融资买入/买 → buy；其余同构
    const isBuy = /买/.test(sideRaw) && !/卖/.test(sideRaw);
    const isSell = /卖/.test(sideRaw) && !/买/.test(sideRaw);
    if (!isBuy && !isSell) {
      skip(`方向「${sideRaw || '空'}」无法识别为买/卖`);
      continue;
    }

    const qty = numOf(pick('qty', 4));
    const price = numOf(pick('price', 5));
    if (!Number.isFinite(qty) || qty <= 0) {
      skip('数量缺失或非正');
      continue;
    }
    if (!Number.isFinite(price) || price <= 0) {
      skip('成交价缺失或非正');
      continue;
    }

    const feeRaw = pick('fee', 6);
    const fee = numOf(feeRaw);
    fills.push({
      tradeDate: date,
      code,
      name: pick('name', 2).slice(0, 24),
      side: isBuy ? 'buy' : 'sell',
      qty,
      price,
      fee: Number.isFinite(fee) ? fee : 0,
      brokerOrderId: pick('id', 99) === '' ? '' : pick('id', 99),
      raw: line,
    });
  }

  return { fills, skipped, delimiter, headerDetected };
}

/** 一组配对（同一标的同一方向）的比对结果 */
export type { BrokerPairRow, BrokerReconcileReport } from '../src/shared/types/order';

/** 数量容差：券商可能拆单，成交量允许小差异（按 1 手算） */
const QTY_TOLERANCE = 100;
/** 均价容差（相对） */
const PRICE_TOLERANCE = 0.005;

/**
 * 与券商流水比对。
 *
 * @param orders 本机台账订单（只比 filled / partiallyFilled 的成交部分）
 * @param fills  解析后的券商流水
 * @param opts.from/to 比对区间（按订单成交日与流水成交日各自过滤）
 *
 * ★ 已知局限（写在返回值 note 里，不藏着）：
 *   · 按 code+方向 分组比对，不逐笔配对（本机没有券商成交编号）；
 *   · 只比数量与均价，不比手续费（券商佣金率与本机假设不同，比出来全是噪音）；
 *   · 「本机有单、券商没流水」不一定代表造假 —— 也可能是用户只导出了部分日期。
 */
export function reconcileWithBroker(
  orders: OrderRecord[],
  fills: BrokerFill[],
  opts: { from?: string; to?: string } = {},
): BrokerReconcileReport {
  const from = String(opts.from ?? '');
  const to = String(opts.to ?? '');
  const inRange = (d: string): boolean => (!from || d >= from) && (!to || d <= to);

  const useFills = fills.filter((f) => inRange(f.tradeDate));
  const useOrders = orders.filter((o) => {
    const d = String(o.createdAt ?? '').slice(0, 10);
    return o.filledQty > 0 && inRange(d);
  });

  const groupOf = (code: string, side: OrderSide): string => `${code}|${side}`;
  type G = { qty: number; amount: number; count: number };
  const local = new Map<string, G>();
  for (const o of useOrders) {
    const k = groupOf(o.code, o.side);
    const cur = local.get(k) ?? { qty: 0, amount: 0, count: 0 };
    cur.qty += o.filledQty;
    cur.amount += Number(o.avgFillPrice ?? 0) * o.filledQty;
    cur.count += 1;
    local.set(k, cur);
  }
  const broker = new Map<string, G>();
  for (const f of useFills) {
    const k = groupOf(f.code, f.side);
    const cur = broker.get(k) ?? { qty: 0, amount: 0, count: 0 };
    cur.qty += f.qty;
    cur.amount += f.price * f.qty;
    cur.count += 1;
    broker.set(k, cur);
  }

  const keys = new Set<string>([...local.keys(), ...broker.keys()]);
  const pairs: BrokerPairRow[] = [];
  const issues: ReconcileIssue[] = [];

  for (const k of [...keys].sort()) {
    const [code, side] = k.split('|') as [string, OrderSide];
    const l = local.get(k) ?? { qty: 0, amount: 0, count: 0 };
    const b = broker.get(k) ?? { qty: 0, amount: 0, count: 0 };
    const localAvg = l.qty > 0 ? l.amount / l.qty : null;
    const brokerAvg = b.qty > 0 ? b.amount / b.qty : null;

    let status: BrokerPairRow['status'] = 'match';
    let note = '';

    if (l.count === 0 && b.count > 0) {
      status = 'remote-only';
      note = `券商有 ${b.count} 笔成交（${b.qty} 股），本机台账无对应订单 —— 可能是漏记，也可能是这批单没走 paper 流水线`;
      issues.push({ orderId: null, code, kind: 'remote-only', detail: note });
    } else if (b.count === 0 && l.count > 0) {
      status = 'local-only';
      note = `本机有 ${l.count} 笔成交（${l.qty} 股），券商流水中没有 —— 请核对导入区间是否覆盖这些日期`;
      issues.push({ orderId: null, code, kind: 'local-only', detail: note });
    } else if (Math.abs(l.qty - b.qty) > QTY_TOLERANCE) {
      status = 'qty-mismatch';
      note = `成交股数不一致：本机 ${l.qty} 股 vs 券商 ${b.qty} 股（差 ${l.qty - b.qty} 股）`;
      issues.push({ orderId: null, code, kind: 'remote-qty-mismatch', detail: note });
    } else if (localAvg !== null && brokerAvg !== null && Math.abs(localAvg - brokerAvg) / brokerAvg > PRICE_TOLERANCE) {
      note = `成交均价差 ${(Math.abs(localAvg - brokerAvg) / brokerAvg * 100).toFixed(2)}%：`
        + `本机 ${localAvg.toFixed(3)} vs 券商 ${brokerAvg.toFixed(3)}（容差 ${(PRICE_TOLERANCE * 100).toFixed(1)}%）`;
      issues.push({ orderId: null, code, kind: 'remote-status-mismatch', detail: note });
    } else {
      note = `一致（本机 ${l.qty} 股 @ ${localAvg?.toFixed(3) ?? '—'} / 券商 ${b.qty} 股 @ ${brokerAvg?.toFixed(3) ?? '—'}）`;
    }

    pairs.push({
      code,
      side,
      localQty: l.qty,
      localAmount: l.amount,
      localAvgPrice: localAvg,
      brokerQty: b.qty,
      brokerAmount: b.amount,
      brokerAvgPrice: brokerAvg,
      localCount: l.count,
      brokerCount: b.count,
      status,
      note,
    });
  }

  const matched = pairs.filter((p) => p.status === 'match').length;
  return {
    checkedAt: new Date().toISOString(),
    brokerFills: useFills.length,
    localOrders: useOrders.length,
    pairs,
    issues,
    ok: issues.length === 0,
    note: useFills.length === 0
      ? '还没有导入券商成交流水 —— 此时无从对账（台账自身一致性请用「对账」按钮）'
      : `按「标的 + 方向」分组比对：${pairs.length} 组，完全一致 ${matched} 组，差异 ${issues.length} 条。`
        + `区间 ${from || '不限'} ~ ${to || '不限'}。`
        + '★ 已知局限：不逐笔配对（本机无券商成交编号）、不比手续费（券商佣金率各异）、'
        + '「本机有单券商没有」也可能只是导入区间没覆盖。',
  };
}

/** 从流水里推断比对区间（min~max 成交日），让 UI 不用手填 */
export function rangeOfFills(fills: BrokerFill[]): { from: string; to: string } {
  if (!fills.length) return { from: '', to: '' };
  const ds = fills.map((f) => f.tradeDate).filter(Boolean).sort();
  return { from: ds[0] ?? '', to: ds[ds.length - 1] ?? '' };
}
