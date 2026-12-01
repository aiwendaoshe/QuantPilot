import type { DailyBar } from '../src/shared/types/stock';
import type { OrderSide } from '../src/shared/types/order';
import { limitUpRatio, isLimitDownStrict, isOneWordLimitUpStrict } from './indicators';
import { volMultiplierOf, DEFAULT_VOL_REF, VOL_MULT_MIN, VOL_MULT_MAX } from './liquidity';

/**
 * paper 成交判定（v0.9.42，动态测试日常化的地基）
 *
 * ★ 为什么必须单独一层：日常化＝「每天收盘后自动选股 → 挂单 → 次日按真实行情结算」。
 *   如果「成交没成交」这件事靠猜，整条纸面业绩曲线都是假的。所以成交判定做成**纯函数**：
 *   给定订单（方向/限价/数量）+ 次一交易日的真实 K 线，必然得到同一个结论，可被断言脚本逐条验证。
 *
 * ★ 建模口径（与 A 股限价单实际行为对齐，偏保守）：
 *   ① 只做**日频**判定：不模拟盘中逐笔，一天的 K 线就是当天全部信息；
 *   ② 买单：开盘价已低于限价 → 按开盘价成交（跳空低开，你不可能拿到更差的价）；
 *      盘中最低触及限价 → 按限价成交；全天未触及 → 当日撤单；
 *   ③ 卖单：镜像（开盘价已高于限价 → 按开盘价成交；盘中最高触及 → 按限价；未触及 → 撤单）；
 *   ④ **一字涨停买不进 / 一字跌停卖不掉**：开=高=低 且 封在板价，真实世界里挂单排队也成交不了，
 *      一律撤单并写明原因 —— 这一条是最容易把收益做虚的地方，必须显式挡住；
 *   ⑤ 停牌（无 K 线）→ 撤单并写明「停牌」，不假设成交；
 *   ⑥ 滑点只向**不利方向**且**不越限价**（限价单不会以优于限价的价格成交，也不会以差于限价的价格成交）。
 *
 * ★ 不建模的部分（如实写在这里，不许在界面上含糊）：
 *   · 盘口深度与排队位置（日频数据无法判断「排队排在第几位」）；
 *   · 一字板之外的部分成交（例如盘中封板前成交一半）——只按「全部成 / 全部不成」判定；
 *   · 退市整理期首日盘中的临时停牌（涨跌 30%/60% 各停一次，日 K 看不出停牌次数）。
 *
 * ★ v0.9.44 新增（成交建模升级，两条都是在把纸面收益往下压）：
 *   ⑦ **冲击成本**：成交价按参与率（本单股数 / 当日成交量）**平方根**劣化 ——
 *      买方更贵、卖方更便宜，且绝不越限价。参与率 5% 时约 2.2%，0.1% 时约 0.3%。
 *      成交量缺失（=0）时**不施加**冲击（没有分母就不能编数字），由调用方如实计数；
 *   ⑧ **部分成交的价格劣化**：容量截断后「只买到了其中一部分」时，冲击按**实际成交股数**
 *      算参与率，所以「买得越多越贵」这件事在部分成交上同样成立，不是一刀切。
 *
 * ★ v0.9.44 新增：**退市整理期首日无涨跌幅限制**（见 strategy/delistGuard.ts）。
 *   该日不存在「一字跌停封死卖不掉」这回事 —— 真实盘里那天是全市场最活跃的日子之一。
 *   把首日按 ±10% 判封板，会凭空制造一条卖不出去的假失败，且方向恰好是「少亏」。
 *
 * ★ v0.9.45 新增（两条都在把「卖得掉」这件事拉回真实）：
 *   ⑨ **可成交量上限 → 部分成交**。真实盘里「跌停缩量」时，你挂 5000 股可能只成交 300 股，
 *      剩下的继续排队。原实现只有「全部成 / 全部不成」两态，等于假设流动性永远够用。
 *      现在由调用方传入当日**有效可成交量**（`capacityShares`），超过就按上限成交并标明「部分成交」，
 *      未成交部分留在订单上（`partiallyFilled`），下一天自然流程继续处理。
 *      ★ 这是本项目第一次允许「一天只成交一部分」，所以判定结果里显式带 `partial` 标记，
 *        上层必须据此发 `partialFill` 事件（否则状态机与台账会分叉）。
 *   ⑩ **冲击成本 × 波动率乘数**。同样的参与率，日波动 8% 的妖股冲击远大于日波动 1% 的大盘股。
 *      σ 由调用方按近 20 日收益率算好传入（strategy/liquidity.dailyVolOf），缺失则不施加。
 */

/** A 股现行费用参数（2023-08-28 印花税减半后的口径） */
export const FEES = {
  /** 佣金费率（万 2.5，双边） */
  commissionRate: 0.00025,
  /** 单笔最低佣金（元，双边，不足 5 元按 5 元收） */
  minCommission: 5,
  /** 印花税（卖出单边万 5） */
  stampTaxRate: 0.0005,
  /** 过户费（双边万 0.1，2022-04 起沪深统一） */
  transferFeeRate: 0.00001,
} as const;

/** 单笔交易费用（佣金 + 过户费 + 卖出印花税）。amount 为成交金额（元） */
export function tradeFee(side: OrderSide, amount: number): number {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return 0;
  const commission = Math.max(amt * FEES.commissionRate, FEES.minCommission);
  const transfer = amt * FEES.transferFeeRate;
  const stamp = side === 'sell' ? amt * FEES.stampTaxRate : 0;
  // 分位取整：真实券商按分结算，这里向上取整到分，避免长期低估成本
  return Math.ceil((commission + transfer + stamp) * 100) / 100;
}

/** 撤单原因（写进事件流水，事后能回答「为什么这只没成交」） */
export type FillBlock =
  | 'limitUpSealed'
  | 'limitDownSealed'
  | 'buyLimitNotTouched'
  | 'sellLimitNotTouched'
  | 'suspended'
  | 'badBar'
  /** v0.9.45：有效可成交量为 0（跌停缩量枯竭 / 停牌），一股都成交不了 */
  | 'noLiquidity';

export interface FillDecision {
  /** fill = 成交；cancel = 当日撤单 */
  action: 'fill' | 'cancel';
  /** 成交股数（cancel 为 0） */
  qty: number;
  /** 成交价（cancel 为 0，**不用 0 假装成交**） */
  price: number;
  /** 本笔费用（元；cancel 为 0） */
  fee: number;
  /** 成交金额（qty × price，不含费用） */
  amount: number;
  blocked: FillBlock | null;
  reason: string;
  /**
   * v0.9.45：是否为**部分成交**（委托量 > 当日有效可成交量）。
   * 上层必须据此发 `partialFill` 而不是 `fill` 事件，并在后续交易日继续处理剩余量。
   */
  partial?: boolean;
  /** v0.9.45：原始委托股数（部分成交时用于算剩余量） */
  requestedQty?: number;
}

export interface EvaluateFillInput {
  side: OrderSide;
  code: string;
  /** 名称用于判 ST 涨跌幅（5%/10%），缺失按普通股处理 */
  name: string;
  /** 委托限价（买单上限 / 卖单下限） */
  limitPrice: number;
  /** 委托数量（股） */
  qty: number;
  /** 次一交易日的 K 线；null = 当日停牌 */
  bar: DailyBar | null;
  /** 是否遵守涨跌停约束（默认 true；关掉只用于对照实验，日常化必须为 true） */
  respectLimit?: boolean;
  /** 滑点（只向不利方向，且不越限价），默认万 0.5 */
  slippage?: number;
  /**
   * v0.9.44：该日是否**无涨跌幅限制**（退市整理期首日）。
   * 为 true 时不做任何「封板」判定 —— 那天有真实竞价，一字形态只是极端涨跌，不是封死。
   */
  noPriceLimit?: boolean;
  /**
   * v0.9.44：当日成交量（股），用于算参与率 → 冲击成本。
   * 缺省或 ≤0 = 成交量未知 → **不施加冲击**（没有分母就不能编数字）。
   */
  volume?: number | null;
  /** v0.9.44：冲击成本系数（默认 0.10，见 DEFAULT_IMPACT_COEF） */
  impactCoef?: number;
  /**
   * v0.9.45：该股近 20 日收益率标准差（日波动）。
   * 缺失/≤0 → 波动率乘数按 1.0（不施加），**不假装低波动**。
   */
  sigma?: number | null;
  /** v0.9.45：波动率参考值（默认 2%），σ/参考 = 乘数，夹在 [0.5, 3] */
  volRef?: number;
  /**
   * v0.9.45：当日**有效可成交量**（股）。由 liquidity.sellableShares 算好传入。
   * 委托量超过它就按它成交，并标记 partial —— 这是「跌停缩量时卖不完」的唯一正确表达。
   * 缺省/null = 不做容量约束（旧行为）。
   */
  capacityShares?: number | null;
  /** v0.9.45：容量折减的说明（写进 reason，事后能查「凭什么只成交这些」） */
  liquidityNote?: string;
}

export const DEFAULT_FILL_SLIPPAGE = 0.0005;

/**
 * 冲击成本系数。
 *
 * 模型：`冲击 = coef × sqrt(参与率)`，参与率 = 本单股数 / 当日成交量。
 * 这是 Almgren 一类「平方根冲击」的简化版：参与率翻 4 倍，冲击翻 1 倍。
 *
 * 取 0.10 的依据（可被证伪的量级，不是精确标定）：
 *   · 参与率 0.1%（小单）→ 0.32%，约等于半个买卖价差；
 *   · 参与率 1%          → 1.00%；
 *   · 参与率 5%（本项目容量上限）→ 2.24%。
 * 真实冲击还取决于波动率与盘口厚度，日 K 拿不到这两样，所以只保留「越大越贵」这个方向
 * 和可调系数 —— **宁可承认是近似，也不假装精确**。
 */
export const DEFAULT_IMPACT_COEF = 0.1;

/**
 * 冲击成本（比率，恒 ≥ 0）。参与率按**实际成交股数**算，因此部分成交也自动适用。
 * 成交量未知（≤0）时返回 0：没有分母就宁可不动，也不拿常数糊上去。
 *
 * v0.9.45：新增 `volMult`（波动率乘数，默认 1）。同样 1% 的参与率，日波动 8% 的标的
 * 冲击显著大于日波动 1% 的标的 —— 盘口深度随波动率收缩。乘数由调用方按 σ 算好传入
 * （strategy/liquidity.volMultiplierOf），并在那里夹好 [0.5, 3] 边界。
 */
export function impactOf(
  qty: number,
  volume: number | null | undefined,
  coef = DEFAULT_IMPACT_COEF,
  volMult = 1,
): number {
  const q = Number(qty);
  const v = Number(volume);
  if (!Number.isFinite(q) || q <= 0) return 0;
  if (!Number.isFinite(v) || v <= 0) return 0;
  const c = Number.isFinite(coef) && Number(coef) >= 0 ? Number(coef) : DEFAULT_IMPACT_COEF;
  const m = Number.isFinite(volMult) && volMult > 0 ? Number(volMult) : 1;
  const participation = Math.min(1, q / v);
  return c * Math.sqrt(participation) * m;
}

function cancel(blocked: FillBlock, reason: string): FillDecision {
  return { action: 'cancel', qty: 0, price: 0, fee: 0, amount: 0, blocked, reason };
}

/** 一字跌停（开=高=低 且 收在跌停价）→ 全天封死，卖不掉 */
export function isOneWordLimitDownStrict(bar: DailyBar, ratio: number): boolean {
  return (
    isLimitDownStrict(bar, ratio) &&
    Math.abs(bar.open - bar.high) < 1e-6 &&
    Math.abs(bar.open - bar.low) < 1e-6
  );
}

/**
 * 判定一张**限价单**在给定交易日的成交结果。
 *
 * 调用约定：订单在 T 日收盘后挂出，本函数在 T+1 收盘后（拿到 T+1 的完整 K 线）被调用一次。
 * 一张单只判定一次，不引入「跨日挂单」状态 —— 未成交即当日撤单，
 * 若退出条件仍在，下一天的自然流程会重新挂出（订单表里会留下一串 cancelled，
 * 这正是「每天都试、每天都卖不掉」的真实记录，而不是把失败隐藏掉）。
 */
export function evaluateFill(input: EvaluateFillInput): FillDecision {
  const side: OrderSide = input.side === 'sell' ? 'sell' : 'buy';
  const qty = Math.floor(Number(input.qty) || 0);
  const limit = Number(input.limitPrice);
  if (qty <= 0) return cancel('badBar', '委托数量非正，不判定成交');
  if (!Number.isFinite(limit) || limit <= 0) return cancel('badBar', '缺少有效限价，不判定成交');

  const bar = input.bar;
  if (!bar) return cancel('suspended', '当日无 K 线（停牌/未上市），不假设成交');
  if (!(bar.open > 0) || !(bar.close > 0) || !(bar.high > 0) || !(bar.low > 0)) {
    return cancel('badBar', '当日 K 线价格异常（存在非正值），不判定成交');
  }

  const respectLimit = input.respectLimit !== false;
  const noLimit = input.noPriceLimit === true;
  const slip = Number.isFinite(input.slippage) && Number(input.slippage) >= 0
    ? Number(input.slippage)
    : DEFAULT_FILL_SLIPPAGE;
  const ratio = limitUpRatio(input.code, input.name ?? '', bar.date);
  const vol = Number(input.volume ?? bar.volume);
  const impactCoef = Number.isFinite(input.impactCoef) && Number(input.impactCoef) >= 0
    ? Number(input.impactCoef)
    : DEFAULT_IMPACT_COEF;
  // v0.9.45：波动率乘数（σ 缺失 → 1.0，不施加也不假装低波动）
  const volMult = volMultiplierOf(input.sigma, Number(input.volRef) || DEFAULT_VOL_REF, VOL_MULT_MIN, VOL_MULT_MAX);
  /**
   * v0.9.45：有效可成交量约束 —— 先算「今天到底能成交多少股」，成交价再按这个量算冲击。
   * ★ 顺序不能反：若先按委托量算价、再截断数量，等于「按买满的冲击去成交一小部分」，
   *   方向反而是高估冲击；反过来先截断再算价，参与率才是真实的分母口径。
   */
  const capRaw = input.capacityShares === undefined || input.capacityShares === null
    ? Number.NaN
    : Number(input.capacityShares);
  const hasCap = Number.isFinite(capRaw);
  const cappedQty = hasCap ? Math.max(0, Math.floor(capRaw)) : qty;
  const fillQty = Math.min(qty, cappedQty);
  const capacityNote = hasCap && fillQty < qty
    ? `｜当日有效可成交量 ${cappedQty} 股 < 委托 ${qty} 股`
      + `${input.liquidityNote ? `（${input.liquidityNote}）` : ''}`
    : input.liquidityNote
      ? `｜${input.liquidityNote}`
      : '';

  const done = (rawPrice: number): FillDecision => {
    // v0.9.44：参与率越高，成交价越差（买方上推、卖方下压）；成交量未知时不施加
    // v0.9.45：再乘波动率乘数；参与率按**实际成交股数**算（部分成交不吃满冲击）
    const impact = impactOf(fillQty, vol, impactCoef, volMult);
    // 滑点只向不利方向、且绝不越限价（限价单的价格边界是硬约束）
    const adverse = side === 'buy' ? 1 + slip + impact : 1 - slip - impact;
    const withSlip = rawPrice * adverse;
    const px = side === 'buy'
      ? Math.min(withSlip, limit)
      : Math.max(withSlip, limit);
    const price = Math.round(px * 1000) / 1000;
    const amount = Math.round(price * fillQty * 100) / 100;
    // 冲击把价格顶到限价上时，如实说明「已顶格」，不假装拿到了更好的价
    const hitLimit = side === 'buy' ? withSlip > limit + 1e-9 : withSlip < limit - 1e-9;
    const volNote = volMult !== 1 ? `（波动率 ×${volMult.toFixed(2)}）` : '';
    const impactNote = impact > 0
      ? `｜冲击 ${(impact * 100).toFixed(3)}%（参与率 ${(Math.min(1, fillQty / vol) * 100).toFixed(3)}%）${volNote}`
        + (hitLimit ? '，已顶到限价' : '')
      : '';
    const partial = fillQty < qty;
    return {
      action: 'fill',
      qty: fillQty,
      price,
      fee: tradeFee(side, amount),
      amount,
      blocked: null,
      reason: `以 ${price} 成交 ${fillQty} 股（金额 ${amount} 元，费用含在 fee）`
        + (partial ? `【部分成交：委托 ${qty} 股，剩余 ${qty - fillQty} 股顺延】` : '')
        + impactNote + capacityNote,
      partial,
      requestedQty: qty,
    };
  };

  /**
   * ① 一字封板：必须在「容量」与「限价是否触及」之前判。
   *    封死那天无论盘口挂了多少量都成交不了，先报「封板」比先报「无量」更能说明真相。
   *    v0.9.44：无涨跌幅限制日没有涨跌停价，这条不适用。
   */
  if (side === 'buy') {
    if (respectLimit && !noLimit && isOneWordLimitUpStrict(bar, ratio)) {
      return cancel('limitUpSealed', `一字涨停（${(ratio * 100).toFixed(0)}% 封板），全天无买入机会`);
    }
  } else if (respectLimit && !noLimit && isOneWordLimitDownStrict(bar, ratio)) {
    // v0.9.44：无涨跌幅限制日（退市整理期首日）不存在「跌停封死」——那天是真实竞价，
    // 按 ±10% 判封板会凭空制造一条卖不出去的假失败，而方向恰好是「少亏」，属系统性乐观偏差。
    return cancel('limitDownSealed', `一字跌停（-${(ratio * 100).toFixed(0)}% 封死），全天无卖出机会`);
  }

  /* ② v0.9.45：有效可成交量为 0（跌停缩量枯竭 / 停牌）→ 一股都成交不了，如实撤单 */
  if (fillQty <= 0) {
    return cancel(
      'noLiquidity',
      hasCap
        ? `当日有效可成交量 ${cappedQty} 股，不足 1 股${input.liquidityNote ? `（${input.liquidityNote}）` : ''}，本次无法成交`
        : '可成交量为 0，本次无法成交',
    );
  }

  if (side === 'buy') {
    // ③ 开盘即低于限价 → 按开盘价成交（跳空低开）
    if (bar.open <= limit + 1e-9) return done(bar.open);
    // ④ 盘中最低触及限价 → 按限价成交
    if (bar.low <= limit + 1e-9) return done(limit);
    // ⑤ 全天未触及 → 撤单
    return cancel('buyLimitNotTouched', `全天最低 ${bar.low} 高于限价 ${limit}，未成交`);
  }

  if (bar.open >= limit - 1e-9) return done(bar.open);
  if (bar.high >= limit - 1e-9) return done(limit);
  return cancel('sellLimitNotTouched', `全天最高 ${bar.high} 低于限价 ${limit}，未成交`);
}

/**
 * 挂单价：以基准价为锚，按容忍度偏移。
 * 买单上浮（好成交），卖单下压（好成交）—— 这是真实挂单习惯，也让「信号对但跳空买不到」的
 * 假失败大幅减少。容忍度默认 2%，可由用户调。
 */
export function limitPriceOf(basePrice: number, side: OrderSide, bufferPct: number): number {
  const base = Number(basePrice);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const b = Number.isFinite(bufferPct) && bufferPct >= 0 ? Math.min(bufferPct, 0.2) : 0.02;
  const raw = side === 'buy' ? base * (1 + b) : base * (1 - b);
  return Math.round(raw * 100) / 100;
}

/**
 * 买入可成交股数：整手向下取整。
 * 与 riskGate.LOT_SIZE 同一常量级，但这里不 import 它，避免纯函数模块拉进跨层依赖。
 */
export function roundLots(qty: number, lot = 100): number {
  const n = Math.floor(Number(qty) || 0);
  if (n <= 0) return 0;
  return Math.floor(n / lot) * lot;
}
