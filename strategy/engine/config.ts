import type { Signal, StrategyId } from '../../src/shared/types/signal';
import type { ParamValue } from '../../src/shared/types/strategy';
import { loadYamlFile, safeNum } from './yaml';
import type { RoutingConfig } from '../routing';

/**
 * 策略资产化配置（实现 4）：把「股票池 / 因子权重 / 调仓频率 / 风控阈值 / 成本假设」
 * 全部收进一份 YAML，回测运行时整体快照留痕。
 *
 * ★ 与已有 configSnapshot.ts 的分工：那个管「策略参数指纹 + 数据版本」并写进 DB run_log；
 *   这里管「一次可复现实验的完整输入」，落盘成目录。两者共用 stableStringify 做指纹。
 */
export interface StrategySpec {
  strategy: {
    id: string;
    name: string;
    version: string;
    params: Record<string, ParamValue>;
  };
  universe: {
    mode: string;
    poolLimit: number;
    asOf: string;
    endDate: string;
    delistQuota: number;
    codes: string[];
  };
  factors: { weights: Record<string, number> };
  rebalance: {
    frequency: 'daily' | 'weekly' | 'monthly';
    selectionMode: 'topN' | 'firstCome';
    maxPositions: number;
    positionPct: number;
  };
  /** v0.9.53：市场状态路由（默认关闭，不改变现有 enabled 行为） */
  routing: RoutingConfig;
  risk: {
    configPath: string;
    maxSinglePct: number;
    maxDrawdownLiquidatePct: number;
    stopLossPct: number;
  };
  cost: {
    initialCapital: number;
    commissionRate: number;
    minCommission: number;
    stampTaxRate: number;
    slippage: number;
    impactCoef: number;
    fillPriceMode: 'nextOpen' | 'signalClose';
    holdDays: number;
    takeProfitPct: number;
  };
  backtest: { range: { startDate: string; endDate: string } };
  experiment: { tracker: 'filesystem'; outRoot: string };
}

export const DEFAULT_STRATEGY_SPEC: StrategySpec = {
  strategy: { id: 'maBullish', name: 'MaBullish', version: '0.0.0', params: {} },
  universe: { mode: 'pointInTime', poolLimit: 120, asOf: '', endDate: '', delistQuota: 8, codes: [] },
  factors: {
    weights: { trend: 0.2, volume: 0.15, fund: 0.1, sector: 0.05, pattern: 0.2, volatility: 0.15, strength: 0.15 },
  },
  rebalance: { frequency: 'daily', selectionMode: 'topN', maxPositions: 8, positionPct: 0.1 },
  routing: { enabled: false, unknownState: 'keep', rules: [] },
  risk: { configPath: 'config/risk.yaml', maxSinglePct: 0.3, maxDrawdownLiquidatePct: 0.15, stopLossPct: 0.05 },
  cost: {
    initialCapital: 100000, commissionRate: 0.00025, minCommission: 5, stampTaxRate: 0.001,
    slippage: 0.001, impactCoef: 0.1, fillPriceMode: 'nextOpen', holdDays: 5, takeProfitPct: 0,
  },
  backtest: { range: { startDate: '', endDate: '' } },
  experiment: { tracker: 'filesystem', outRoot: 'data/engine-runs' },
};

/** 深度合并（只处理本项目 YAML 里出现的两层映射，不做通用递归，避免把数组/标量误合） */
function mergeSpec(raw: unknown, base: StrategySpec): StrategySpec {
  const o = (raw ?? {}) as Record<string, unknown>;
  const m = (k: string): Record<string, unknown> =>
    (o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]) ? o[k] : {}) as Record<string, unknown>;
  const s = m('strategy'), u = m('universe'), f = m('factors'), r = m('rebalance');
  const rt = m('routing'), rk = m('risk'), c = m('cost'), b = m('backtest'), e = m('experiment');
  const br = (b.range && typeof b.range === 'object' ? b.range : {}) as Record<string, unknown>;
  const w = (f.weights && typeof f.weights === 'object' ? f.weights : {}) as Record<string, unknown>;
  return {
    strategy: {
      id: String(s.id ?? base.strategy.id),
      name: String(s.name ?? base.strategy.name),
      version: String(s.version ?? base.strategy.version),
      params: (s.params && typeof s.params === 'object' ? s.params : {}) as Record<string, ParamValue>,
    },
    universe: {
      mode: String(u.mode ?? base.universe.mode),
      poolLimit: Math.round(safeNum(u.poolLimit, base.universe.poolLimit, 1, 5000)),
      asOf: String(u.asOf ?? base.universe.asOf),
      endDate: String(u.endDate ?? base.universe.endDate),
      delistQuota: Math.round(safeNum(u.delistQuota, base.universe.delistQuota, 0, 5000)),
      codes: Array.isArray(u.codes) ? u.codes.map(String) : [],
    },
    factors: {
      weights: Object.keys(w).length
        ? Object.fromEntries(Object.entries(w).map(([k, v]) => [k, safeNum(v, 0, 0, 10)]))
        : { ...base.factors.weights },
    },
    rebalance: {
      frequency: (['daily', 'weekly', 'monthly'] as const).includes(r.frequency as 'daily')
        ? (r.frequency as StrategySpec['rebalance']['frequency'])
        : base.rebalance.frequency,
      selectionMode: r.selectionMode === 'firstCome' ? 'firstCome' : 'topN',
      maxPositions: Math.round(safeNum(r.maxPositions, base.rebalance.maxPositions, 1, 1000)),
      positionPct: safeNum(r.positionPct, base.rebalance.positionPct),
    },
    routing: {
      enabled: rt.enabled === true,
      unknownState: rt.unknownState === 'none' ? 'none' : 'keep',
      rules: Array.isArray(rt.rules)
        ? rt.rules.flatMap((x): RoutingConfig['rules'] => {
            if (!x || typeof x !== 'object') return [];
            const y = x as Record<string, unknown>;
            if (typeof y.state !== 'string' || !Array.isArray(y.enabled)) return [];
            return [{
              state: y.state,
              enabled: y.enabled.filter((z): z is StrategyId => typeof z === 'string'),
              ...(typeof y.note === 'string' ? { note: y.note } : {}),
            }];
          })
        : [],
    },
    risk: {
      configPath: String(rk.configPath ?? base.risk.configPath),
      maxSinglePct: safeNum(rk.maxSinglePct, base.risk.maxSinglePct),
      maxDrawdownLiquidatePct: safeNum(rk.maxDrawdownLiquidatePct, base.risk.maxDrawdownLiquidatePct),
      stopLossPct: safeNum(rk.stopLossPct, base.risk.stopLossPct),
    },
    cost: {
      initialCapital: safeNum(c.initialCapital, base.cost.initialCapital, 1, 1e12),
      commissionRate: safeNum(c.commissionRate, base.cost.commissionRate),
      minCommission: safeNum(c.minCommission, base.cost.minCommission, 0, 1e6),
      stampTaxRate: safeNum(c.stampTaxRate, base.cost.stampTaxRate),
      slippage: safeNum(c.slippage, base.cost.slippage),
      impactCoef: safeNum(c.impactCoef, base.cost.impactCoef, 0, 10),
      fillPriceMode: c.fillPriceMode === 'signalClose' ? 'signalClose' : 'nextOpen',
      holdDays: Math.round(safeNum(c.holdDays, base.cost.holdDays, 1, 1000)),
      takeProfitPct: safeNum(c.takeProfitPct, base.cost.takeProfitPct, 0, 10),
    },
    backtest: {
      range: {
        startDate: String(br.startDate ?? base.backtest.range.startDate),
        endDate: String(br.endDate ?? base.backtest.range.endDate),
      },
    },
    experiment: {
      tracker: 'filesystem',
      outRoot: String(e.outRoot ?? base.experiment.outRoot),
    },
  };
}

export interface SpecLoadResult {
  spec: StrategySpec;
  source: 'file' | 'default';
  path: string;
  error?: string;
}

export function loadStrategySpec(path: string): SpecLoadResult {
  const r = loadYamlFile<StrategySpec>(path, DEFAULT_STRATEGY_SPEC, mergeSpec);
  return { spec: r.value, source: r.source, path: r.path, error: r.error };
}

/**
 * 由 YAML 因子权重生成评分函数。
 * ★ 缺省（信号无 breakdown）时退回 sig.score，与 rankScoreOf 的兜底口径一致；
 * ★ 权重和不必为 1，内部归一化；全 0 时退回等权，不静默产出 0 分。
 */
export function factorScoreOf(weights: Record<string, number>): (sig: Signal) => number {
  const keys = ['trend', 'volume', 'fund', 'sector', 'pattern', 'volatility', 'strength'] as const;
  const w = keys.map((k) => Math.max(0, Number(weights[k]) || 0));
  const total = w.reduce((a, b) => a + b, 0);
  const nw = total > 0 ? w.map((x) => x / total) : keys.map(() => 1 / keys.length);
  return (sig: Signal): number => {
    const bd = sig.breakdown;
    if (!bd) return sig.score;
    let s = 0;
    keys.forEach((k, i) => { s += (Number(bd[k]) || 0) * (nw[i] as number); });
    return Math.max(0, Math.min(100, Math.round(s)));
  };
}
