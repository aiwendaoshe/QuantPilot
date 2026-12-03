/**
 * 宽基指数顶层择时门禁（v0.9.68，paper / 离线研究）。
 *
 * 只回答一个问题：截至决策日 T（含 T 收盘），沪深300（或指定宽基）是否站上 MA20？
 * - 数据不足 20 根 → 返回 null（**不知道**，消费侧一律当作「不放行」）；
 * - 严格 date <= asOf，绝不读未来 K 线；
 * - 不复权指数点位来自 index_daily / sh000300（新浪源，已真实回填 948 根）。
 *
 * ★ 不是涨跌预测：只做「环境是否允许这类策略出手」的否决式门禁，不产生买入信号。
 * ★ 不构成投资建议，不接真实资金。
 */

export interface IndexCloseBar {
  date: string;
  close: number;
}

/** 决策日 T 收盘后：最后一根 K 线必须 <= T，MA20 取截至 T 的最近 20 根收盘。 */
export function indexAboveMa20(
  rows: readonly IndexCloseBar[],
  asOf: string,
  window = 20,
): boolean | null {
  const n = Math.max(2, Math.floor(window));
  const valid = rows
    .filter((r) => r && r.date <= asOf && Number.isFinite(r.close) && r.close > 0)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date));
  if (valid.length < n) return null;
  const tail = valid.slice(-n);
  const ma = tail.reduce((s, r) => s + r.close, 0) / n;
  return tail[tail.length - 1]!.close > ma;
}

/** 把指数序列绑成「日期 → 是否放行」的门禁函数；数据缺失一律 null（fail closed）。 */
export function makeIndexGate(rows: readonly IndexCloseBar[], window = 20) {
  return (date: string): boolean | null => indexAboveMa20(rows, date, window);
}

/** 供报告/审计使用的人类可读依据 */
export function indexGateBasis(
  rows: readonly IndexCloseBar[],
  asOf: string,
  window = 20,
): string {
  const verdict = indexAboveMa20(rows, asOf, window);
  const n = Math.max(2, Math.floor(window));
  const valid = rows
    .filter((r) => r && r.date <= asOf && Number.isFinite(r.close) && r.close > 0)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date));
  if (valid.length < n) {
    return `沪深300 截至 ${asOf} 仅 ${valid.length} 根有效日线（需 ${n} 根）→ 门禁未知，不放行`;
  }
  const tail = valid.slice(-n);
  const ma = tail.reduce((s, r) => s + r.close, 0) / n;
  return `沪深300 ${asOf} 收 ${tail[tail.length - 1]!.close.toFixed(2)}，MA${n} ${ma.toFixed(2)}`
    + ` → ${verdict ? '站上，放行' : '未站上，空仓'}`;
}
