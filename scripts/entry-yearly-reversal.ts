/**
 * 年度反转回测入口：只导出生产真源，供 esbuild 打成裸 node 可跑的 CJS。
 *
 * ★ paper / 离线研究脚手架：不接真实资金、不下单，不构成投资建议。
 * ★ 本文件不新增/修改任何策略，只做导出；所有收益来自生产 runBacktest 真跑。
 */
export { runBacktest } from '../strategy/backtest';
export { loadBacktestPoolAt, tradingDateBounds } from '../strategy/dbPool';
export { allStrategies } from '../strategy/registry';
export { ShortTermReversal } from '../strategy/ShortTermReversal';
