/**
 * v0.9.57 · 排序层经济性验证 esbuild 入口（只读真跑，不改库）
 *
 * ★ 放在 scripts/ 而非 _smoke/：项目约定 `_smoke/` 整体 gitignore、不随版本分发，
 *   而 `npm run rank:economics` 需要本入口才能 esbuild 编译 → 必须入库才可复现。
 *
 * 复用 v0.9.55 质量成长真跑口径（同一 runBacktest / 池 / schedule 构造）
 * 与 v0.9.56 排序层打分表；本文件只做导出聚合，不含任何业务逻辑。
 */
export { QualityGrowth } from '../strategy/QualityGrowth';
export {
  buildQualityGrowthPortfolio, DEFAULT_QUALITY_OPTS,
} from '../strategy/qualityGrowthPortfolio';
export {
  SQL_FACTORS_LIST, indexFactors,
} from '../strategy/qualityGrowthData';
export { loadBacktestPoolAt, tradingDateBounds } from '../strategy/dbPool';
export { runBacktest } from '../strategy/backtest';
export { buildRankScoreTable, applyRankLayer } from '../strategy/rankLayer';
export { generate_signals } from '../strategy/engine/signals';
export { rankScoreOf } from '../strategy/scoring';
