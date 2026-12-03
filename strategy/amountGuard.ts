import type { DailyBar } from '../src/shared/types/stock';

/** 默认质检窗口：20 根（约一个月的交易日）。 */
export const AMOUNT_GUARD_WINDOW = 20;

/**
 * 成交额可靠性质检（数据管道改造 2 · 策略强制风控）。
 *
 * 判定：最近 window 根（不足 window 则取全部）K 线的 amount 必须每一根都
 *   ① 是 number 且 Number.isFinite（排除 NaN / ±Infinity / undefined / 字符串）
 *   ② 严格 > 0
 * 任一不满足即返回 false，调用方策略必须剔除该标的、不得出信号。
 *
 * ★ 为什么 0 一律视为不可靠：生产库 daily.amount 里的 0 表示「源未提供」
 *   （腾讯日 K 不返回成交额，Node 写库对缺失固定写 0），并不是「当日零成交」。
 *   本工程绝不拿 volume × close 估算补齐 —— 估算值一旦写进 amount，会污染
 *   成交额门槛、量能因子与回测，且事后无法与真值区分。宁可剔除，也不造假。
 */
export function isAmountReliable(
  bars: DailyBar[],
  window: number = AMOUNT_GUARD_WINDOW,
): boolean {
  if (!Array.isArray(bars) || bars.length === 0) return false;
  // 非法窗口不静默退化为「检查全部」：回退到默认值，行为可预测。
  const w = Number.isFinite(window) && window >= 1
    ? Math.floor(window)
    : AMOUNT_GUARD_WINDOW;
  // 用下标而非 slice(-w)：w=0 时 slice(-0) 会取全部，语义反转。
  const start = bars.length > w ? bars.length - w : 0;
  for (let i = start; i < bars.length; i++) {
    const amount = bars[i]?.amount;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return false;
    }
  }
  return true;
}

/**
 * 剔除审计：generateSignal 返回 null 时没有 Signal.reason/extra 可供携带，
 * 所以把「因何剔除」显式落在这里（reason/extra 字段与信号侧同构），
 * 供审计脚本与回测后处理读取。有界（最近 500 条），不参与任何选股/评分。
 */
export interface AmountGuardRejection {
  strategyId: string;
  code: string;
  date: string;
  reason: 'amountUnreliable';
  extra: { window: number; checkedBars: number };
}

const rejections: AmountGuardRejection[] = [];

export function recordAmountGuardRejection(entry: AmountGuardRejection): void {
  rejections.push(entry);
  if (rejections.length > 500) rejections.shift();
}

export function getAmountGuardRejections(): readonly AmountGuardRejection[] {
  return rejections;
}

export function clearAmountGuardRejections(): void {
  rejections.length = 0;
}
