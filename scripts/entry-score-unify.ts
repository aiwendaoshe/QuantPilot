/**
 * v0.9.62 · 榜单专属分回灌回测的口径统一对照 esbuild 入口（只读真跑，不改库）
 *
 * 放在 scripts/ 而非 _smoke/：项目约定 _smoke/ 整体 gitignore、不随版本分发，
 * 而 npm run score:unify 需要本入口才能编译 → 必须入库才可复现。
 * 本文件只做导出聚合，不含任何业务逻辑。
 */
export { MaBullish } from '../strategy/MaBullish';
export { LimitUpReversal } from '../strategy/LimitUpReversal';
export { TurtleBreakout } from '../strategy/TurtleBreakout';
export { UptrendLimitDown } from '../strategy/UptrendLimitDown';
export { loadBacktestPoolAt, tradingDateBounds, DEFAULT_POOL_SEED } from '../strategy/dbPool';
export { runBacktest } from '../strategy/backtest';
export { generate_signals } from '../strategy/engine/signals';
export { rankScoreOf } from '../strategy/scoring';
export {
  annotateStrategyScore,
  strategyScoreOf,
  computeStrategyScore,
} from '../strategy/strategyScore';
