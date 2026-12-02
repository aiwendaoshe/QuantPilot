import type { Signal, StrategyFamily } from '../src/shared/types/signal';
import { rankScoreOf } from './scoring';
import { familyOfType, familyScoreOf } from './familyScore';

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
