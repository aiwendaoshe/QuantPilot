/**
 * B/C 组重构回测验证入口（paper / 离线研究，不接真实资金）。
 * 只导出生产真源给 scripts/validate-bgc.mjs；本文件不含任何业务逻辑。
 */
export { runBacktest } from '../strategy/backtest';
export { runWalkForward } from '../strategy/walkForward';
export { loadBacktestPoolAt, tradingDateBounds } from '../strategy/dbPool';
export { allStrategies } from '../strategy/registry';
export { ShortTermReversal } from '../strategy/ShortTermReversal';
export {
  FirstBoardPullback,
  firstBoardExitRule,
} from '../strategy/FirstBoardPullback';
export { QualityGrowth } from '../strategy/QualityGrowth';
export {
  buildQualityGrowthPortfolio,
} from '../strategy/qualityGrowthPortfolio';
export { SQL_FACTORS_LIST, indexFactors } from '../strategy/qualityGrowthData';
export { makeIndexGate, indexGateBasis } from '../strategy/indexRegime';
