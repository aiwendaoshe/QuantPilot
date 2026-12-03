import type { Signal, StrategyFamily, StrategyId } from '../src/shared/types/signal';
import type {
  MarketRegime,
  ResonanceEntry,
  ResonanceHit,
  ResonanceRiskSummary,
  StrategyBoardBucket,
} from '../src/shared/types/ipc';
import type { HealthStatus } from '../src/shared/types/strategyHealth';
import {
  classifyResonanceRisk,
  describeResonanceRisk,
} from './resonanceRisk';
import { STRATEGY_LABELS } from '../src/shared/constants/strategies';
import {
  strategyGroupOf,
  groupLabels,
  dimensionCount,
  type FactorGroup,
} from '../src/shared/constants/strategyGroups';
import { describeResonanceAttribution, type ResonanceAttribution } from './resonanceAttribution';
import { rankScoreOf } from './scoring';
import { familyOfType, familyScoreOf } from './familyScore';
import { strategyScoreOf } from './strategyScore';

/**
 * 同一只票在同一天被多个策略命中时，聚合成一条。
 * 保留分数最高的那条，并在 extra 里记：
 *   - hits：命中它（这）的策略数量
 *   - strategyIds：命中的策略 id（逗号分隔）
 *
 * 不聚合的话 TOP20 里会出现 3 张同一只票的卡，观感像 bug。
 */

/** 合并主信号需要同步的字段（换主信号时一起换，避免「策略是谁的」与「雷达是谁的」错配） */
interface MergeOptions {
  /** 谁是主信号：默认按 7 因子总分；家族榜单按家族分 */
  primaryOf: (s: Signal) => number;
  /** 主信号切换时是否连 reason / price 一起换（家族榜单要，历史全局榜单不动，保持旧行为） */
  syncNarrative: boolean;
}

function mergeGroup(input: Signal[], opts: MergeOptions): Signal[] {
  const byKey = new Map<string, Signal>();
  for (const sig of input) {
    if (!sig?.code || !sig.date) continue;
    const key = `${sig.code}|${sig.date}`;
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, {
        ...sig,
        // 家族归属必须落到输出上：UI 只认 signal.family，缺失就分不出视图。
        // 兜底由 type 反推（与 familyScore.annotateFamily 同一映射），不让「忘了解注」变成空榜。
        family: sig.family ?? familyOfType(sig.type),
        extra: { ...sig.extra, hits: 1, strategyIds: sig.strategyId },
      });
      continue;
    }
    const hits = Number(cur.extra.hits ?? 1) + 1;
    cur.extra.hits = hits;
    const ids = cur.extra.strategyIds;
    cur.extra.strategyIds =
      typeof ids === 'string' && ids ? `${ids},${sig.strategyId}` : String(sig.strategyId);
    // 主信号保留最高分那条的策略 id，便于卡片说明「由哪个策略给出」
    if (opts.primaryOf(sig) > opts.primaryOf(cur)) {
      cur.strategyId = sig.strategyId;
      // 雷达图跟随主信号，避免展示与评分不匹配的旧雷达
      if (sig.breakdown) cur.breakdown = sig.breakdown;
      // 审计修复：雷达图换了策略，板块真值标记必须同步，否则出现
      // 「雷达图来自 A 策略、真值标记来自 B 策略」的隐式错配
      if (sig.sectorReal !== undefined) cur.sectorReal = sig.sectorReal;
      // v0.9.59 家族分与因子同样跟随主信号
      if (sig.familyScore !== undefined) cur.familyScore = sig.familyScore;
      if (sig.familyFactors) cur.familyFactors = sig.familyFactors;
      cur.family = sig.family ?? cur.family;
      if (opts.syncNarrative) {
        cur.reason = sig.reason;
        cur.price = sig.price;
        cur.type = sig.type;
      }
    }
    cur.score = Math.max(cur.score, sig.score);
  }
  return Array.from(byKey.values());
}

export function aggregateSignals(input: Signal[]): Signal[] {
  const out = mergeGroup(input, { primaryOf: (s) => s.score, syncNarrative: false });
  // v0.9.39：榜单排序改用「技术分」（剔除板块轴后归一），与回测的选股排序同口径。
  // 总分仍照常展示（含板块轴），但**排序不看板块** —— 回测拿不到历史板块真值，
  // 若榜单按含板块的总分排，就永远没法用回测验证「你看到的这个顺序」。
  out.sort((a, b) => rankScoreOf(b) - rankScoreOf(a) || a.code.localeCompare(b.code));
  return out;
}

export interface FamilyAggregate {
  /** 已经被「每族各自 topN」截断后的结果，两族拼在一起（族内有序，族间无大小关系） */
  signals: Signal[];
  /** 各族**截断前**的候选数：用来如实告诉用户「这个视图还有 N 只没展示」 */
  totals: Record<StrategyFamily, number>;
}

/**
 * v0.9.59 分族聚合（替代「全局排序后截断」）。
 *
 * ★ 为什么必须先分族再截断：原实现是 `aggregateSignals(all).slice(0, topN)` ——
 *   20 个名额由 7 因子总分决定，趋势票几乎占满，反转票在**截断这一步**就被扔掉了，
 *   前端再想分视图也没有料。分族后每族各自保留 topN，族间互不抢名额。
 *
 * ★ 族内排序键是 familyScore（各族自己的尺子）；total 记录截断前数量，
 *   避免用户误以为「视图B只有 3 只」是市场没机会。
 */
export function aggregateByFamily(input: Signal[], topN = 20): FamilyAggregate {
  const buckets: Record<StrategyFamily, Signal[]> = { trend: [], reversal: [] };
  for (const s of input) {
    if (!s?.code || !s.date) continue;
    buckets[familyOfType(s.type)].push(s);
  }
  const out: Signal[] = [];
  const totals: Record<StrategyFamily, number> = { trend: 0, reversal: 0 };
  for (const fam of ['trend', 'reversal'] as const) {
    const merged = mergeGroup(buckets[fam], {
      primaryOf: (s) => familyScoreOf(s),
      syncNarrative: true,
    });
    totals[fam] = merged.length;
    merged.sort(
      (a, b) => familyScoreOf(b) - familyScoreOf(a) || a.code.localeCompare(b.code),
    );
    out.push(...merged.slice(0, Math.max(0, topN)));
  }
  return { signals: out, totals };
}

/** 命中策略数（1 = 只有这一个策略，界面就不必再显示「+N 策略」角标） */
export function hitCount(sig: Pick<Signal, 'extra'>): number {
  const h = sig.extra?.hits;
  return typeof h === 'number' ? h : 1;
}

/** 每个策略榜单的默认名额（v0.9.61：Top 10，不再凑 20） */
export const STRATEGY_BUCKET_SIZE = 10;
/** 共振池默认展示条数 */
export const RESONANCE_LIMIT = 10;

export interface StrategyBoard {
  buckets: StrategyBoardBucket[];
  resonance: ResonanceEntry[];
  /** 各族/各策略被截断的合计（如实告诉用户「另有 N 只未展示」） */
  truncated: number;
  /** v0.9.66：被剔除的同源伪共振条数（命中策略全落同一因子组），UI 如实展示 */
  pseudoResonanceDropped?: number;
  /** v0.9.68：每日共振池的宏观归因（0 条时也要有可解释提示，不是空白） */
  resonanceAttribution?: ResonanceAttribution;
  /** v0.9.69：共振池风控门禁摘要（红灯一票否决 / 逆风降权 / 右侧高危） */
  resonanceRisk?: ResonanceRiskSummary;
}

/**
 * v0.9.61 分策略聚合（替代「分家族聚合」作为仪表盘口径）。
 *
 * ★ 为什么还要再拆一层：v0.9.59 把榜单拆成两族后，同族内两个策略仍然共用一把尺子 ——
 *   「海龟突破」的候选被按「均线多头」的权重排序，界面上还写着趋势分。
 *   这里给**每个策略一个独立桶**：桶内只放该策略选出的票、按该策略自己的维度排序、
 *   各自保留 Top N。跨桶不比较、不合并，从根本上消除「不同逻辑混在一个总分榜」。
 *
 * ★ 0 信号必须如实为 0：`strategyOrder` 里给了的策略即使一条没命中也要出桶，
 *   否则界面上会「这个 Tab 消失了」，用户会以为策略没启用而不是今天没机会。
 *
 * ★ 共振池从**未截断**的全量信号里算：某只票在两个策略里都排第 15 名也是共振，
 *   不能因为单策略只展示前 10 就被悄悄丢掉。
 */
export function aggregateByStrategy(
  input: Signal[],
  opts?: {
    bucketSize?: number;
    strategyOrder?: StrategyId[];
    resonanceLimit?: number;
    /**
     * 策略 → 家族（来自注册表 meta.type）。0 信号桶没有 signal 可反推家族，
     * 必须由调用方注入，否则空桶会被默认成 trend、界面上把反转策略列进趋势组。
     */
    familyOf?: (id: StrategyId) => StrategyFamily;
    /**
     * 市场宽度状态：v0.9.68 用于归因文案；v0.9.69 起参与**共振池展示风控**
     * （偏空/震荡 + 趋势突破类 → 降权 0.5 且不得进前 5）。
     * 仍不产生任何买卖信号，也不进入纸面流水线/资金路径。
     */
    regimeState?: MarketRegime['state'];
    /**
     * v0.9.69：逐策略健康度红灯快照（来自策略健康度缓存）。
     * 未注入 = 全部按「未评估」处理，不冒充合格、也不擅自降级。
     */
    healthOf?: (id: StrategyId) => HealthStatus | undefined;
  },
): StrategyBoard {
  const bucketSize = Math.max(1, opts?.bucketSize ?? STRATEGY_BUCKET_SIZE);
  const resonanceLimit = Math.max(0, opts?.resonanceLimit ?? RESONANCE_LIMIT);

  // ① 按策略分组（组内按 code 去重，保留专属分更高的一条）
  const byStrategy = new Map<StrategyId, Map<string, Signal>>();
  const order: StrategyId[] = [];
  for (const id of opts?.strategyOrder ?? []) {
    if (!order.includes(id)) order.push(id);
  }
  for (const sig of input) {
    if (!sig?.code || !sig.date) continue;
    const id = sig.strategyId;
    if (!byStrategy.has(id)) {
      byStrategy.set(id, new Map());
      if (!order.includes(id)) order.push(id);
    }
    const m = byStrategy.get(id)!;
    const prev = m.get(sig.code);
    if (!prev || strategyScoreOf(sig) > strategyScoreOf(prev)) m.set(sig.code, sig);
  }

  // ② 每桶排序 + 截断
  const buckets: StrategyBoardBucket[] = [];
  let truncated = 0;
  for (const id of order) {
    const rows = Array.from(byStrategy.get(id)?.values() ?? []);
    rows.sort((a, b) => strategyScoreOf(b) - strategyScoreOf(a) || a.code.localeCompare(b.code));
    const kept = rows.slice(0, bucketSize);
    truncated += Math.max(0, rows.length - kept.length);
    buckets.push({
      strategyId: id,
      name: STRATEGY_LABELS[id] ?? String(id),
      family:
        rows[0]?.family
        ?? (rows[0] ? familyOfType(rows[0].type) : opts?.familyOf?.(id) ?? 'trend'),
      total: rows.length,
      signals: kept,
    });
  }

  // ③ 共振池（v0.9.66）：同一 code|date 被 ≥2 个**不同因子组**命中。
  // ★ 去同源伪共振：A 组内 4 个策略（均线多头/趋势/海龟/放量）底层都是多头量价，
  //   同时命中同一只票是必然、不是独立证据。维度数按「不同因子组」算，同组只算 1 维。
  interface Acc {
    best: Signal;
    hits: Map<StrategyId, ResonanceHit>;
  }
  const byCode = new Map<string, Acc>();
  for (const sig of input) {
    if (!sig?.code || !sig.date) continue;
    const key = `${sig.code}|${sig.date}`;
    const cur = byCode.get(key);
    const family = sig.family ?? familyOfType(sig.type);
    const group = strategyGroupOf(sig.strategyId);
    const hit: ResonanceHit = {
      strategyId: sig.strategyId,
      name: STRATEGY_LABELS[sig.strategyId] ?? String(sig.strategyId),
      score: strategyScoreOf(sig),
      family,
      group,
    };
    if (!cur) {
      byCode.set(key, { best: sig, hits: new Map([[sig.strategyId, hit]]) });
      continue;
    }
    const prev = cur.hits.get(sig.strategyId);
    if (!prev || hit.score > prev.score) cur.hits.set(sig.strategyId, hit);
    if (strategyScoreOf(sig) > strategyScoreOf(cur.best)) cur.best = sig;
  }

  const resonance: ResonanceEntry[] = [];
  let pseudoResonanceDropped = 0;
  for (const acc of byCode.values()) {
    const hits = Array.from(acc.hits.values());
    if (hits.length < 2) continue; // 连 2 个策略都没有，谈不上共振
    const groups: FactorGroup[] = Array.from(new Set(hits.map((h) => h.group ?? strategyGroupOf(h.strategyId))));
    const dimensions = dimensionCount(groups);
    // ★ 核心门槛：只有 ≥2 个不同因子组才算真共振；全落在同组 = 伪共振，直接剔除。
    if (dimensions < 2) {
      pseudoResonanceDropped += 1;
      continue;
    }
    // 排序看「共振维度数」优先（不是策略数），其次看代表信号的专属分（同分按代码稳定排序）
    hits.sort((a, b) => b.score - a.score || String(a.strategyId).localeCompare(String(b.strategyId)));
    const baseScore = dimensions * 1000 + hits.length * 100 + strategyScoreOf(acc.best);
    // v0.9.69：风控判决在**后端**完成，前端只消费结果，不重推一遍规则。
    const familyOfHit = (id: StrategyId): StrategyFamily =>
      hits.find((h) => h.strategyId === id)?.family
      ?? opts?.familyOf?.(id)
      ?? familyOfType(acc.best.type);
    const risk = classifyResonanceRisk({
      hits,
      signal: acc.best,
      baseScore,
      regimeState: opts?.regimeState,
      healthOf: (id) => opts?.healthOf?.(id),
      familyOf: familyOfHit,
    });
    resonance.push({
      code: acc.best.code,
      name: acc.best.name,
      date: acc.best.date,
      price: acc.best.price,
      strategies: hits,
      signal: acc.best,
      crossFamily: new Set(hits.map((h) => h.family)).size > 1,
      factorGroups: groups,
      dimensionLabels: groupLabels(groups),
      dimensions,
      priority: risk.priority,
      weight: risk.weight,
      rankScore: risk.rankScore,
      redStrategyIds: risk.redStrategyIds,
      headwindStrategyIds: risk.headwindStrategyIds,
      riskReasons: risk.reasons,
      rightSideHigh: risk.rightSideHigh,
      rightSideText: risk.rightSideText,
      highChase: risk.highChase,
      highChaseText: risk.highChaseText,
      homeVisible: risk.homeVisible,
      hideReason: risk.hideReason,
      safe: risk.safe,
    });
  }
  // v0.9.69：先按「有没有资格进优先展示区」分区，再按风控加权分排序。
  // ★ 这样即使降级条目的原始分更高，也永远排在通过门禁的条目之后；
  //   前端再把 priority=true 的前 5 条画进「优先展示区」，其余画进「降级观察区」。
  resonance.sort(
    (a, b) =>
      Number(b.priority !== false) - Number(a.priority !== false)
      || (b.rankScore ?? 0) - (a.rankScore ?? 0)
      || (b.dimensions ?? b.strategies.length) - (a.dimensions ?? a.strategies.length)
      || b.strategies.length - a.strategies.length
      || strategyScoreOf(b.signal) - strategyScoreOf(a.signal)
      || a.code.localeCompare(b.code),
  );

  const shown = resonance.slice(0, resonanceLimit);
  return {
    buckets,
    resonance: shown,
    truncated,
    pseudoResonanceDropped,
    resonanceAttribution: describeResonanceAttribution(
      input,
      resonance.length,
      opts?.regimeState,
    ),
    resonanceRisk: describeResonanceRisk(shown, opts?.regimeState),
  };
}
