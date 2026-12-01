import log from 'electron-log';
import { computeService } from './computeService';
import { dataService } from './dataService';
import { buildStrategies } from './strategyService';
import { runWalkForward } from '../../../strategy/walkForward';
import { loadBacktestPoolAt, openPoolDb } from '../../../strategy/dbPool';
import { buildConfigSnapshot, dataVersionOf } from '../../../strategy/configSnapshot';
import { persistRunLog } from './runLog';
import { getAppInfo } from '../appInfo';
import type { StrategyId } from '../../shared/types/signal';
import type { WalkForwardConfig, WalkForwardResult } from '../../shared/types/walkForward';

/**
 * walk-forward 检验调度（v0.9.25）：一次检验 = 多窗口 × (策略 + 随机基准 N 次)，
 * 耗时约一分钟，必须走 Worker；Worker 不可用时回退主进程（会卡界面，日志如实记录）。
 * 指纹缓存：同一份数据 + 同一组参数重复点「开始检验」直接复用，不让用户白等。
 */
interface CacheEntry {
  key: string;
  result: WalkForwardResult;
}

let cache: CacheEntry | null = null;
let running: Promise<WalkForwardResult> | null = null;

function cacheKey(strategyId: StrategyId, config: WalkForwardConfig): string {
  const status = dataService.getStatus();
  // 策略参数必须进指纹：用户在「策略配置」页调参后，同一份 config 也必须重算，
  // 否则会命中旧结果——这是比数据更新更隐蔽的失效场景。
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
  config: WalkForwardConfig,
): Promise<WalkForwardResult> {
  const strategies = buildStrategies();
  const configs = strategies.map((s) => s.getConfig());
  const limit = config.poolLimit ?? dataService.poolLimit();
  const dbPath = dataService.dbPath();

  const res = await computeService.call({
    kind: 'walkForward',
    dbPath,
    limit,
    strategyId,
    configs,
    config,
  });
  if (res && res.ok && res.kind === 'walkForward') return res.result;
  if (res && !res.ok) log.warn('[walkForward] Worker 计算失败，回退主进程:', res.error);

  const strat = strategies.find((s) => s.id === strategyId);
  if (!strat) throw new Error(`未知策略: ${strategyId}`);
  // v0.9.46：主进程兜底路径与 Worker 同一口径 —— 按检验起点做时点存活过滤。
  const pool = loadBacktestPoolAt(openPoolDb(dbPath), limit, {
    asOf: config.startDate ?? '',
    endDate: config.endDate ?? '',
  }).pool;
  return runWalkForward(strat, pool, config);
}
async function run(req: {
  strategyId: StrategyId;
  config: WalkForwardConfig;
}): Promise<WalkForwardResult> {
  // 并发锁：检验耗时长，连点按钮只跑一次（UI 也会禁用按钮，这里兜底）
  if (running) return running;
  running = (async () => {
    const key = cacheKey(req.strategyId, req.config);
    if (cache?.key === key) return cache.result;
    const result = await compute(req.strategyId, req.config);
    cache = { key, result };
    // v0.9.39：样本外检验同样留痕（配置 + 数据版本 + 窗口结论摘要）
    const st = dataService.getStatus();
    persistRunLog(
      'walkforward',
      buildConfigSnapshot({
        configs: buildStrategies().map((s) => s.getConfig()),
        strategyId: req.strategyId,
        dataVersion: dataVersionOf({ barTo: st.barTo, barCount: st.barCount, poolLimit: st.poolLimit }),
        appVersion: getAppInfo().version,
        selectionMode: null,
      }),
      req.strategyId,
      {
        windows: result.windows.length,
        // 逐窗超额为正的窗口数（事后描述，不给「策略可信度」评级）
        windowsBeatingEqual: result.windows.filter((w) => (w.excessVsEqual ?? -1) > 0).length,
        windowsBeatingRandom: result.windows.filter((w) => (w.excessVsRandom ?? -1) > 0).length,
        windowMonths: result.windowMonths,
        benchmarkRuns: result.benchmarkRuns,
      },
    );
    return result;
  })().finally(() => {
    running = null;
  });
  return running;
}

/**
 * v0.9.27 策略健康度总览专用：只读最近一次缓存，绝不触发重算。
 * 单次检验约一分钟，总览页打开时静默重跑会卡界面；没跑过返回 null，
 * 由总览页标「未评估」并引导用户去样本外检验页。结果自带 strategyId/strategyName，
 * 总览页会如实显示「这是针对哪个策略的检验」，不冒充全策略结论。
 */
function peek(): WalkForwardResult | null {
  return cache ? cache.result : null;
}

export const walkForwardService = {
  run,
  peek,
  clearCache(): void {
    cache = null;
  },
};
