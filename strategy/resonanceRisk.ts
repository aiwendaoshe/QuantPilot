import type { HealthStatus } from '../src/shared/types/strategyHealth';
import type { MarketRegime, ResonanceEntry, ResonanceHit } from '../src/shared/types/ipc';
import type { Signal, StrategyFamily, StrategyId } from '../src/shared/types/signal';

/**
 * 共振池「风控优先」硬门禁（v0.9.69）—— 纯函数，只在共振**排序与展示分区**上生效，
 * 不改任何策略的买卖信号、不改纸面流水线/资金路径的选股结果。
 *
 * ## 为什么要单独做一层
 * v0.9.61~68 的健康度红灯只在前端 Tab 上打标，共振池在 Worker 里另算一条线，
 * 两条线从未交汇 —— 于是「N 字反包已亮红灯」和「它选的票排在共振池第一」可以同时发生。
 * 本模块把健康度快照作为**后端聚合输入**，让红灯真正拥有否决权。
 *
 * ## 三条硬规则（都是降级/分区，不产生买入建议）
 * ① 命中任一红灯策略 → 整条共振剥夺「优先展示区」资格（一票否决），只进降级观察区。
 * ② 市场为「偏空 / 震荡」且命中趋势/突破类 → 权重 ×0.5，且**不得进入前 5 名**。
 * ③ 右侧高危（BIAS20 ≥ +15%）→ 打灰色标签，提示这不是底部左侧共振。
 *
 * ★ 规则②用「偏空或震荡」而不是复用 `regimeSuitability()`（后者只把偏空判为不适配）：
 *   震荡市里突破同样容易假信号，这是共振池自己的展示口径，不影响 Tab 水印口径。
 * ★ 权重只用于**排序**，不进入任何收益/回测计算；绿灯 ≠ 能赚钱。
 */

/** 共振池优先展示区名额（主子指定「不得排入前 5 名」的硬上限） */
export const PRIORITY_ZONE_SIZE = 5;
/** 逆风趋势信号的排序权重（主子指定降低 50%） */
export const HEADWIND_WEIGHT = 0.5;
/** 右侧高危阈值：相对 MA20 的正乖离 ≥ 15% */
export const RIGHT_SIDE_BIAS = 0.15;

export interface ResonanceRiskInput {
  hits: readonly ResonanceHit[];
  signal: Signal;
  /** 未加风控的原始排序分（共振维度/策略数/专属分的综合，由聚合层给出） */
  baseScore: number;
  regimeState?: MarketRegime['state'];
  /** 逐策略健康度；缺证据返回 undefined，按「未评估」处理，不冒充合格也不降级 */
  healthOf: (id: StrategyId) => HealthStatus | undefined;
  familyOf: (id: StrategyId) => StrategyFamily;
}

export interface ResonanceRiskVerdict {
  /** true = 允许进入优先展示区（前 5）；false = 只进降级观察区 */
  priority: boolean;
  /** 仅用于排序：红灯 0 / 逆风 0.5 / 正常 1 */
  weight: number;
  redStrategyIds: StrategyId[];
  headwindStrategyIds: StrategyId[];
  /** 判定依据（前端 title 原样展示，不二次解释） */
  reasons: string[];
  rightSideHigh: boolean;
  rightSideText: string | null;
  /** 风控加权后的排序分 */
  rankScore: number;
}

/**
 * 取信号的 MA20 正乖离（小数）。
 * 优先读 `extra.bias20`（评分注解在有人K线的地方写入的**小数**），
 * 退化读策略因子里的 `bias20` 展示值（形如 "+18.42%"）。读不到就返回 null，
 * 宁可不打标签，也不拿「没数据」当「右侧高危」。
 */
export function bias20Of(signal: Signal): number | null {
  const raw = signal.extra?.bias20;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const f = signal.strategyFactors?.find((x) => x.key === 'bias20');
  if (f) {
    const m = /([+-]?\d+(?:\.\d+)?)\s*%/.exec(f.value ?? '');
    if (m) {
      const n = Number.parseFloat(m[1]!);
      if (Number.isFinite(n)) return n / 100;
    }
  }
  return null;
}

/** 单条共振的风控判决。 */
export function classifyResonanceRisk(input: ResonanceRiskInput): ResonanceRiskVerdict {
  const redStrategyIds = input.hits
    .filter((h) => input.healthOf(h.strategyId) === 'red')
    .map((h) => h.strategyId);
  const headwind = input.regimeState === '偏空' || input.regimeState === '震荡';
  const headwindStrategyIds = headwind
    ? input.hits.filter((h) => input.familyOf(h.strategyId) === 'trend').map((h) => h.strategyId)
    : [];

  const bias = bias20Of(input.signal);
  const rightSideHigh = bias !== null && bias >= RIGHT_SIDE_BIAS;
  const rightSideText = rightSideHigh
    ? `BIAS20 ${bias! >= 0 ? '+' : ''}${(bias! * 100).toFixed(2)}%（≥15%），右侧高位而非底部左侧共振`
    : null;

  const priority = redStrategyIds.length === 0 && headwindStrategyIds.length === 0;
  const weight = redStrategyIds.length > 0
    ? 0
    : headwindStrategyIds.length > 0
      ? HEADWIND_WEIGHT
      : 1;

  const reasons: string[] = [];
  if (redStrategyIds.length > 0) {
    const names = input.hits
      .filter((h) => redStrategyIds.includes(h.strategyId))
      .map((h) => h.name)
      .join('、');
    reasons.push(`红灯策略一票否决（${names}）：剥夺优先展示区资格，仅进降级观察区`);
  }
  if (headwindStrategyIds.length > 0) {
    const names = input.hits
      .filter((h) => headwindStrategyIds.includes(h.strategyId))
      .map((h) => h.name)
      .join('、');
    reasons.push(
      `当前市场「${input.regimeState}」与趋势/突破类不适配（${names}）：权重×0.5，禁止进入前 ${PRIORITY_ZONE_SIZE} 名`,
    );
  }
  if (rightSideText) reasons.push(rightSideText);

  return {
    priority,
    weight,
    redStrategyIds,
    headwindStrategyIds,
    reasons,
    rightSideHigh,
    rightSideText,
    rankScore: +(input.baseScore * weight).toFixed(4),
  };
}

/** 共振池顶部风险摘要：后端算好，前端只照抄，避免两处各写一套规则 */
export interface ResonanceRiskSummary {
  /** 黄色紧急警告；没有降级条目时为 null */
  warning: string | null;
  /** 含红灯策略的共振条数 */
  redCount: number;
  /** 含逆风趋势策略的共振条数 */
  headwindCount: number;
  /** 被降级（不进优先区）的共振条数，已去重 */
  demotedCount: number;
  /** 通过全部门禁的共振条数 */
  priorityCount: number;
  /** 带【右侧高危】标签的条数 */
  rightSideHighCount: number;
  /** 参与判定的市场状态；样本不足为 null，不拿没数据当偏空 */
  regimeState: MarketRegime['state'] | null;
  /** 判定依据（把数字摊开，可复核） */
  basis: string;
  disclaimer: string;
}

/**
 * 汇总共振池风险，生成顶部警告。
 * ★ 全部降级时用主子指定的原文；部分降级时改成「部分」，避免把 1 条说成「均来自」。
 */
export function describeResonanceRisk(
  entries: readonly ResonanceEntry[],
  regimeState?: MarketRegime['state'],
): ResonanceRiskSummary {
  let redCount = 0;
  let headwindCount = 0;
  let demotedCount = 0;
  let priorityCount = 0;
  let rightSideHighCount = 0;
  for (const e of entries) {
    if (e.rightSideHigh) rightSideHighCount += 1;
    if (e.priority === false) demotedCount += 1;
    else priorityCount += 1;
    if (e.redStrategyIds?.length) redCount += 1;
    if (e.headwindStrategyIds?.length) headwindCount += 1;
  }

  let warning: string | null = null;
  if (demotedCount > 0) {
    warning = priorityCount === 0
      ? '当前共振股票均来自高危策略或逆风环境，系统已强制降级，建议空仓观望。'
      : `当前共振池有 ${demotedCount} 条来自高危策略或逆风环境，系统已强制降级（不进前 ${PRIORITY_ZONE_SIZE} 名），建议空仓观望。`;
  }

  const basis = [
    `共振 ${entries.length} 条：通过门禁 ${priorityCount} 条、降级 ${demotedCount} 条`,
    `红灯命中 ${redCount} 条、逆风趋势命中 ${headwindCount} 条`,
    `右侧高危 ${rightSideHighCount} 条`,
    `市场状态 ${regimeState ?? '样本不足（不判逆风）'}`,
  ].join(' · ');

  return {
    warning,
    redCount,
    headwindCount,
    demotedCount,
    priorityCount,
    rightSideHighCount,
    regimeState: regimeState ?? null,
    basis,
    disclaimer: '门禁只做排序降级与提示，不预测涨跌、不产生买入建议；绿灯也不等于能赚钱。',
  };
}
