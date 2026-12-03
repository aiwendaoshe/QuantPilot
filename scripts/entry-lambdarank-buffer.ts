/**
 * v0.9.63 · LambdaRank 缓冲带成本对照实验 esbuild 入口。
 *
 * ★ 放在 scripts/ 而非 _smoke/：项目约定 `_smoke/` 整体 gitignore、不随版本分发，
 *   而对照脚本需要本入口 esbuild 编译当前源码 → 必须入库才可复现。
 *
 * 本文件只做导出聚合，不含任何业务逻辑；实验规则全部在
 * strategy/rebalanceBuffer.ts 与 scripts/score-unify-lambdarank.mjs。
 */
export { planReplacement } from '../strategy/rebalanceBuffer';
export type {
  ReplacementInput, ReplacementPlan, ReplacementDecision, ReplacementReason,
} from '../strategy/rebalanceBuffer';
export { runBacktest } from '../strategy/backtest';
export { loadBacktestPoolAt, tradingDateBounds } from '../strategy/dbPool';
export {
  SQL_FACTORS_LIST, indexFactors, pitFactorAt,
} from '../strategy/qualityGrowthData';
export { buildRankScoreTable, applyRankLayer } from '../strategy/rankLayer';
export { generate_signals } from '../strategy/engine/signals';
export { rankScoreOf, computeBreakdown } from '../strategy/scoring';
