import type { DailyBar } from '../src/shared/types/stock';
import type { OrderSide } from '../src/shared/types/order';
import { limitUpRatio, isLimitDownStrict, isOneWordLimitUpStrict } from './indicators';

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
 *   · 冲击成本、盘口深度、部分成交（日频数据无法判断「排队排在第几位」）；
 *   · 大额单对成交价的推动 —— 容量只在建单前用「当日成交量 × 比例」做静态截断（见 riskGate）。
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
  | 'badBar';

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
}

export const DEFAULT_FILL_SLIPPAGE = 0.0005;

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
  const slip = Number.isFinite(input.slippage) && Number(input.slippage) >= 0
    ? Number(input.slippage)
    : DEFAULT_FILL_SLIPPAGE;
  const ratio = limitUpRatio(input.code, input.name ?? '', bar.date);

  const done = (rawPrice: number): FillDecision => {
    // 滑点只向不利方向、且绝不越限价（限价单的价格边界是硬约束）
    const withSlip = side === 'buy' ? rawPrice * (1 + slip) : rawPrice * (1 - slip);
    const px = side === 'buy'
      ? Math.min(withSlip, limit)
      : Math.max(withSlip, limit);
    const price = Math.round(px * 1000) / 1000;
    const amount = Math.round(price * qty * 100) / 100;
    return {
      action: 'fill',
      qty,
      price,
      fee: tradeFee(side, amount),
      amount,
      blocked: null,
      reason: `以 ${price} 成交 ${qty} 股（金额 ${amount} 元，费用含在 fee）`,
    };
  };

  if (side === 'buy') {
    // ① 一字涨停：买不进。必须在「限价是否触及」之前判，否则限价 ≥ 涨停价时会误判成交
    if (respectLimit && isOneWordLimitUpStrict(bar, ratio)) {
      return cancel('limitUpSealed', `一字涨停（${(ratio * 100).toFixed(0)}% 封板），全天无买入机会`);
    }
    // ② 开盘即低于限价 → 按开盘价成交（跳空低开）
    if (bar.open <= limit + 1e-9) return done(bar.open);
    // ③ 盘中最低触及限价 → 按限价成交
    if (bar.low <= limit + 1e-9) return done(limit);
    // ④ 全天未触及 → 撤单
    return cancel('buyLimitNotTouched', `全天最低 ${bar.low} 高于限价 ${limit}，未成交`);
  }

  // 卖单
  if (respectLimit && isOneWordLimitDownStrict(bar, ratio)) {
    return cancel('limitDownSealed', `一字跌停（-${(ratio * 100).toFixed(0)}% 封死），全天无卖出机会`);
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
