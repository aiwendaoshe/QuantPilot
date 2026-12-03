import type { HealthStatus } from '../src/shared/types/strategyHealth';
import type { MarketRegime, ResonanceEntry, ResonanceHit } from '../src/shared/types/ipc';
import type { Signal, StrategyFamily, StrategyId } from '../src/shared/types/signal';
import {
  strategyGroupOf,
  type FactorGroup,
} from '../src/shared/constants/strategyGroups';

/**
 * 共振池「风控优先」硬门禁（v0.9.69 建 / v0.9.70 终极收紧）—— 纯函数，只在共振
 * **排序与展示分区**上生效，不改任何策略的买卖信号、不改纸面流水线/资金路径的选股结果。
 *
 * ## 为什么要有这一层
 * 健康度红灯 / 市场偏空 / 位置偏高，过去都只在前端打标，共振池在 Worker 里另算一条线，
 * 于是「N 字反包亮红灯 + 选的票排第一」「偏空市里右侧突破票霸榜」可以同时发生。
 * 本模块把健康度、市场状态、位置因子作为**后端聚合输入**，让风控真正拥有否决权。
 *
 * ## 五条硬规则（都是降级/分区，不产生买入建议）
 * ① 命中任一红灯策略 → 剥夺「优先展示区」资格（一票否决），只进降级观察区。
 * ② 市场「偏空 / 震荡」且命中趋势/突破类 → 权重 ×0.5、不得进前 5。
 * ③ 高位追涨（BIAS20 ≥ +15% **或** 20 日涨幅 ≥ +35%）→ 打【高位追涨】标签，且
 *    「量价 + 情绪」共振的高位票**强制剥夺置顶资格**（v0.9.70 任务 1）。
 * ④ 市场「偏空」→ 默认首页只允许纯 B 组（情绪/反转）或 C 组（基本面防守）标的；
 *    含 volumePrice / other 的右侧票、以及高位追涨票，一律折叠进红色警告面板（v0.9.70 任务 2）。
 * ⑤ 安全标的 = 通过门禁（非红灯、非逆风）且非高位追涨；若为 0 条 → 顶部空仓横幅（v0.9.70 任务 4）。
 *
 * ★ 规则②用「偏空或震荡」而不是复用 `regimeSuitability()`（后者只把偏空判为不适配）：
 *   震荡市里突破同样容易假信号，这是共振池自己的展示口径，不影响 Tab 水印口径。
 * ★ 权重只用于**排序**，不进入任何收益/回测计算；绿灯 ≠ 能赚钱。
 */

/** 共振池优先展示区名额（主子指定「不得排入前 5 名」的硬上限） */
export const PRIORITY_ZONE_SIZE = 5;
/** 逆风趋势信号的排序权重（主子指定降低 50%） */
export const HEADWIND_WEIGHT = 0.5;
/** 高位追涨阈值①：相对 MA20 的正乖离 ≥ 15% */
export const RIGHT_SIDE_BIAS = 0.15;
/** 高位追涨阈值②：20 日涨幅 ≥ 35%（v0.9.70 任务 1） */
export const HIGH_CHASE_RET20 = 0.35;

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
  /** true = 允许进入「优先展示区（前 5）」；false = 只进降级观察区 */
  priority: boolean;
  /** 仅用于排序：红灯 0 / 逆风 0.5 / 正常 1 */
  weight: number;
  redStrategyIds: StrategyId[];
  headwindStrategyIds: StrategyId[];
  /** 判定依据（前端 title 原样展示，不二次解释） */
  reasons: string[];
  /** v0.9.69 兼容字段：BIAS20 ≥ +15% 的右侧高危 */
  rightSideHigh: boolean;
  rightSideText: string | null;
  /** v0.9.70：高位追涨（BIAS ≥ 15% 或 20 日涨幅 ≥ 35%） */
  highChase: boolean;
  /** v0.9.70：高位追涨的具体口径（含两个数值，摊开可复核） */
  highChaseText: string | null;
  /** v0.9.70：是否允许在默认首页展示（偏空时只认纯 B/C；高位追涨一律否） */
  homeVisible: boolean;
  /** v0.9.70：被移出默认首页的原因（前端红色折叠面板原样展示） */
  hideReason: string | null;
  /** v0.9.70：安全标的（非红灯 + 非逆风 + 非高位追涨），用于顶部空仓横幅 */
  safe: boolean;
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

/**
 * 取信号 20 日涨幅（小数，v0.9.70 任务 1）。
 * 优先读 `extra.ret20`（评分注解写的小数），退化读 `mom20` 因子展示值。
 * 读不到返回 null —— 与 bias20Of 同一诚实口径：缺数据不打高危标签。
 */
export function ret20Of(signal: Signal): number | null {
  const raw = signal.extra?.ret20;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const f = signal.strategyFactors?.find((x) => x.key === 'mom20');
  if (f) {
    const m = /([+-]?\d+(?:\.\d+)?)\s*%/.exec(f.value ?? '');
    if (m) {
      const n = Number.parseFloat(m[1]!);
      if (Number.isFinite(n)) return n / 100;
    }
  }
  return null;
}

const pct = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`;

/** 单条共振的风控判决。 */
export function classifyResonanceRisk(input: ResonanceRiskInput): ResonanceRiskVerdict {
  const redStrategyIds = input.hits
    .filter((h) => input.healthOf(h.strategyId) === 'red')
    .map((h) => h.strategyId);
  const headwind = input.regimeState === '偏空' || input.regimeState === '震荡';
  const headwindStrategyIds = headwind
    ? input.hits.filter((h) => input.familyOf(h.strategyId) === 'trend').map((h) => h.strategyId)
    : [];

  // 因子组从命中策略推导（hits 自带 group；缺失按注册表兜底，unknown → other）
  const groups: FactorGroup[] = Array.from(
    new Set(input.hits.map((h) => h.group ?? strategyGroupOf(h.strategyId))),
  );
  const hasVolumePrice = groups.includes('volumePrice');
  const hasSentiment = groups.includes('sentiment');
  const hasFundamental = groups.includes('fundamental');
  const hasOther = groups.includes('other');

  const bias = bias20Of(input.signal);
  const ret20 = ret20Of(input.signal);
  const biasHigh = bias !== null && bias >= RIGHT_SIDE_BIAS;
  const retHigh = ret20 !== null && ret20 >= HIGH_CHASE_RET20;
  const highChase = biasHigh || retHigh;
  const rightSideHigh = biasHigh; // v0.9.69 兼容：只按 BIAS
  const rightSideText = biasHigh
    ? `BIAS20 ${pct(bias!)}（≥15%），右侧高位而非底部左侧共振`
    : null;
  const highChaseText = highChase
    ? `【高位追涨】${[
        biasHigh ? `BIAS20 ${pct(bias!)}(≥15%)` : '',
        retHigh ? `20日涨幅 ${pct(ret20!)}(≥35%)` : '',
      ].filter(Boolean).join('、')}；非底部左侧共振`
    : null;

  // ★ v0.9.70 核心修复：v0.9.69 的 rightSideHigh 只打标签、priority 仍为 true，
  //   于是「高位追涨票照排前 5」—— 主子说的「风控未能阻断」就在这里。
  //   现在高位追涨（含量价+情绪高位共振）一票降级，剥夺置顶资格。
  const priority = redStrategyIds.length === 0
    && headwindStrategyIds.length === 0
    && !highChase;
  const weight = redStrategyIds.length > 0
    ? 0
    : headwindStrategyIds.length > 0
      ? HEADWIND_WEIGHT
      : highChase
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
  if (retHigh) reasons.push(`20日涨幅 ${pct(ret20!)} ≥ 35%，属连续大涨后的高位追涨`);
  if (highChase) {
    reasons.push('【高位追涨】已剥夺置顶资格，强制降级到高危观察区，禁止推荐交易');
  }

  // —— v0.9.70 任务 2：默认首页可见性（后端判定，前端只消费）——
  // 偏空：默认首页只认纯 B（情绪/反转）或 C（基本面防守），且必须是真共振（≥2 组）。
  // 量价 / 未知组 / 高位追涨一律不进默认首页，折叠进红色警告面板。
  const bearish = input.regimeState === '偏空';
  const pureDefensive = !hasVolumePrice && !hasOther && (hasSentiment || hasFundamental);
  let hideReason: string | null = null;
  if (redStrategyIds.length > 0) {
    hideReason = '命中红灯策略，已剥夺优先权，仅展示、禁止推荐交易';
  } else if (highChase) {
    hideReason = `${highChaseText} —— 已剥夺置顶资格，降级到高危观察区`;
  } else if (bearish && !pureDefensive) {
    // ★ 纯防御组（基本面/情绪，无 volumePrice/other）豁免——C 组基本面防守在偏空恰恰是该出手的，
    //   即使其 meta.type=trend（质量成长）也不算「纯右侧趋势票」，不能被这条误杀。
    hideReason = '当前市场「偏空」，纯右侧趋势/突破或含未知维度的共振禁止展示在默认首页，已折叠隐藏';
  } else if (!pureDefensive && headwindStrategyIds.length > 0) {
    // 同理：逆风隐藏只针对含右侧维度的组合；纯防御组在偏空/震荡豁免。
    hideReason = `当前市场「${input.regimeState}」与趋势/突破类不适配，已降权并移出默认首页`;
  }
  const homeVisible = hideReason === null;
  // 安全标的：非红灯 + 非逆风 + 非高位追涨（与 homeVisible 的区别：多头市里的右侧票也算安全）
  const safe = priority && !highChase;

  return {
    priority,
    weight,
    redStrategyIds,
    headwindStrategyIds,
    reasons,
    rightSideHigh,
    rightSideText,
    highChase,
    highChaseText,
    homeVisible,
    hideReason,
    safe,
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
  /** 带【右侧高危】标签的条数（v0.9.69 兼容） */
  rightSideHighCount: number;
  /** v0.9.70：带【高位追涨】标签的条数 */
  highChaseCount: number;
  /** v0.9.70：允许在默认首页展示的条数 */
  homeVisibleCount: number;
  /** v0.9.70：从默认首页折叠隐藏的条数 */
  hiddenCount: number;
  /** v0.9.70：安全标的数（非高位 + 市场顺风 + 非红灯） */
  safeCount: number;
  /** v0.9.70：顶部空仓横幅；安全标的为 0 且共振池非空时给出 */
  emptyBanner: string | null;
  /** 参与判定的市场状态；样本不足为 null，不拿没数据当偏空 */
  regimeState: MarketRegime['state'] | null;
  /** 判定依据（把数字摊开，可复核） */
  basis: string;
  disclaimer: string;
}

/**
 * 汇总共振池风险，生成顶部警告。
 * ★ 全部降级时用主子指定的原文；部分降级时改成「部分」，避免把 1 条说成「均来自」。
 * ★ v0.9.70：安全标的为 0 → 顶部空仓横幅用主子原文，一字不改。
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
  let highChaseCount = 0;
  let homeVisibleCount = 0;
  let hiddenCount = 0;
  let safeCount = 0;
  for (const e of entries) {
    if (e.rightSideHigh) rightSideHighCount += 1;
    if (e.highChase) highChaseCount += 1;
    if (e.priority === false) demotedCount += 1;
    else priorityCount += 1;
    if (e.redStrategyIds?.length) redCount += 1;
    if (e.headwindStrategyIds?.length) headwindCount += 1;
    if (e.homeVisible !== false) homeVisibleCount += 1;
    else hiddenCount += 1;
    if (e.safe) safeCount += 1;
  }

  let warning: string | null = null;
  if (demotedCount > 0) {
    warning = priorityCount === 0
      ? '当前共振股票均来自高危策略或逆风环境，系统已强制降级，建议空仓观望。'
      : `当前共振池有 ${demotedCount} 条来自高危策略或逆风环境，系统已强制降级（不进前 ${PRIORITY_ZONE_SIZE} 名），建议空仓观望。`;
  }

  // 主子指定原文：环境无符合安全边际的真共振标的一律空仓观望。
  // 只在「本次真的跑出了共振、但一条都不安全」时给；0 条共振由归因模块单独解释，不重复刷屏。
  const emptyBanner = entries.length > 0 && safeCount === 0
    ? '当前环境无符合安全边际的真共振标的，建议今日空仓观望。'
    : null;

  const basis = [
    `共振 ${entries.length} 条：通过门禁 ${priorityCount} 条、降级 ${demotedCount} 条`,
    `红灯命中 ${redCount} 条、逆风趋势命中 ${headwindCount} 条`,
    `高位追涨 ${highChaseCount} 条（其中 BIAS 口径 ${rightSideHighCount} 条）`,
    `默认首页可见 ${homeVisibleCount} 条、折叠隐藏 ${hiddenCount} 条、安全标的 ${safeCount} 条`,
    `市场状态 ${regimeState ?? '样本不足（不判逆风、不按偏空隐藏）'}`,
  ].join(' · ');

  return {
    warning,
    redCount,
    headwindCount,
    demotedCount,
    priorityCount,
    rightSideHighCount,
    highChaseCount,
    homeVisibleCount,
    hiddenCount,
    safeCount,
    emptyBanner,
    regimeState: regimeState ?? null,
    basis,
    disclaimer: '门禁只做排序降级与提示，不预测涨跌、不产生买入建议；绿灯也不等于能赚钱。',
  };
}
