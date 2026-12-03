import log from 'electron-log';
import { computeService } from './computeService';
import { dataService } from './dataService';
import { buildStrategies } from './strategyService';
import { saveSnapshot, loadSnapshot, snapshotMeta, clearSnapshot } from './healthSnapshotStore';
import { computeParamRobustness } from '../../../strategy/paramRobustness';
import { loadBacktestPoolAt, openPoolDb } from '../../../strategy/dbPool';
import { buildConfigSnapshot, dataVersionOf } from '../../../strategy/configSnapshot';
import { persistRunLog } from './runLog';
import { getAppInfo } from '../appInfo';
import type { StrategyId } from '../../shared/types/signal';
import type {
  ParamRobustnessConfig,
  ParamRobustnessResult,
} from '../../shared/types/paramRobustness';

/**
 * 参数稳健性热力图调度（v0.9.26）：N×M 格 × 严格回测，耗时随格数线性增长，
 * 必须走 Worker；Worker 不可用时回退主进程（会卡界面，日志如实记录）。
 * 指纹缓存：同一份数据 + 同一组参数重复点直接复用。网格参数与策略参数都进指纹。
 */
interface CacheEntry {
  key: string;
  result: ParamRobustnessResult;
}

let cache: CacheEntry | null = null;
let running: Promise<ParamRobustnessResult> | null = null;

function cacheKey(strategyId: StrategyId, config: ParamRobustnessConfig): string {
  const status = dataService.getStatus();
  const params = buildStrategies().find((s) => s.id === strategyId)?.getConfig().params ?? {};
  return JSON.stringify({
    strategyId,
    config,
    params,
    barTo: status.barTo ?? '',
    dataSource: status.dataSource ?? '',
    poolLimit: dataService.poolLimit(),
  });
}

async function compute(
  strategyId: StrategyId,
  config: ParamRobustnessConfig,
): Promise<ParamRobustnessResult> {
  const strategies = buildStrategies();
  const configs = strategies.map((s) => s.getConfig());
  const limit = config.poolLimit ?? dataService.poolLimit();
  const dbPath = dataService.dbPath();

  const res = await computeService.call({
    kind: 'paramRobustness',
    dbPath,
    limit,
    strategyId,
    configs,
    config,
  });
  if (res && res.ok && res.kind === 'paramRobustness') return res.result;
  if (res && !res.ok) log.warn('[paramRobustness] Worker 计算失败，回退主进程:', res.error);

  // v0.9.46：主进程兜底路径与 Worker 同一口径 —— 按 config 区间起点做时点存活过滤。
  const pool = loadBacktestPoolAt(openPoolDb(dbPath), limit, {
    asOf: config.startDate,
    endDate: config.endDate,
  }).pool;
  return computeParamRobustness(pool, config);
}

async function run(req: {
  strategyId: StrategyId;
  config: ParamRobustnessConfig;
}): Promise<ParamRobustnessResult> {
  if (running) return running;
  running = (async () => {
    const key = cacheKey(req.strategyId, req.config);
    if (cache?.key === key) return cache.result;
    const result = await compute(req.strategyId, req.config);
    cache = { key, result };
    // v0.9.65：结论持久化（带数据版本），重启后健康度总览仍能读到
    saveSnapshot('paramRobustness', result);
    // v0.9.39：稳健性网格同样留痕（哪套配置、哪批数据、结论档位）
    const st = dataService.getStatus();
    persistRunLog(
      'paramRobustness',
      buildConfigSnapshot({
        configs: buildStrategies().map((s) => s.getConfig()),
        strategyId: req.strategyId,
        dataVersion: dataVersionOf({ barTo: st.barTo, barCount: st.barCount, poolLimit: st.poolLimit }),
        appVersion: getAppInfo().version,
        selectionMode: null,
      }),
      req.strategyId,
      { cells: result.cells.length, verdict: result.verdict, xAxis: result.xAxis.key, yAxis: result.yAxis.key },
    );
    return result;
  })().finally(() => {
    running = null;
  });
  return running;
}

/**
 * v0.9.27 策略健康度总览专用：只读最近一次结论，绝不触发重算。
 * v0.9.65：内存优先；内存为空时从盘上恢复「上次运行」的结论，数据版本不一致则判 stale、返回 null。
 */
function peek(): ParamRobustnessResult | null {
  if (cache) return cache.result;
  const s = loadSnapshot<ParamRobustnessResult>('paramRobustness');
  return s && !s.stale ? s.result : null;
}

/** v0.9.65：供总览页展示来源/时刻/过期状态，不参与判定 */
function peekMeta() {
  return snapshotMeta('paramRobustness', cache !== null);
}

export const paramRobustnessService = {
  run,
  peek,
  peekMeta,
  clearCache(): void {
    cache = null;
    clearSnapshot('paramRobustness');
    log.info('[paramRobustness] 缓存与盘上快照已显式作废（数据/口径变动，需重扫网格）');
  },
};
