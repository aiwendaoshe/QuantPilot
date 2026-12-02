/**
 * v0.9.56 · LambdaRank 排序层（信号链末端，非独立策略）
 *
 * 定位：不新增 StrategyBase 子类、不改「买什么」，只改「先买哪些」。
 *   - 输入是 generate_signals 已经产出（topN 截断后 / firstCome 原序）的信号数组；
 *   - 输出是**同一批成员**按离线 LambdaRank 打分降序的稳定重排；
 *   - 未提供打分表时恒等返回，生产路径默认零行为影响（六项作弊检测数值逐字不变）。
 *
 * 硬约束（可断言）：
 *   ① ordered 与 before 的 code 多重集完全一致 —— 集合不变，只变顺序；
 *   ② 无分数 / 分数表为空 → 返回原序，不猜测、不删样本；
 *   ③ 分数缺失的 code 排在有分数者之后，且保持原有相对顺序（稳定）。
 *
 * 打分表是**离线训练产物**（scripts/train_lambdarank.py），按 date 索引，
 * 带 asOf / modelHash / labelHorizon，供审计追溯；本模块零 IO、零时钟、零数据库。
 */
import type { SignalDraft } from './engine/types';

/** 逐日打分表（离线产物读模型） */
export interface RankScoreRow {
  date: string;
  code: string;
  score: number;
}

export interface RankScoreTable {
  /** 训练数据截止日（Purged Split 的训练右界），早于该日的打分不可用于样本外验证 */
  asOf: string;
  /** 模型 + 配置的哈希，防止「换了模型但沿用旧分数」 */
  modelHash: string;
  objective: string;
  labelHorizon: number;
  /** date -> (code -> score) */
  scores: Map<string, Map<string, number>>;
}

/** 从扁平行构造按日索引的打分表（纯函数，供 main 进程 / 验证脚本共用） */
export function buildRankScoreTable(
  rows: readonly RankScoreRow[],
  meta: { asOf: string; modelHash: string; objective?: string; labelHorizon?: number },
): RankScoreTable {
  const scores = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (!r?.date || !r?.code || !Number.isFinite(r.score)) continue;
    let m = scores.get(r.date);
    if (!m) { m = new Map<string, number>(); scores.set(r.date, m); }
    m.set(r.code, r.score);
  }
  return {
    asOf: meta.asOf,
    modelHash: meta.modelHash,
    objective: meta.objective ?? 'lambdarank',
    labelHorizon: meta.labelHorizon ?? 5,
    scores,
  };
}

export interface RankLayerOptions {
  /** 头部组合规模（归因用，缺省 min(10, n) 与 NDCG@10 对齐） */
  headSize?: number;
  /** 单一行业占比 WARN 阈值，缺省 0.40（沿用质量成长第四层口径） */
  concentrationWarn?: number;
  /** 上一期头部组合 code（换手率计算用） */
  prevHead?: readonly string[];
  /** code -> 行业；缺失归 '(未分类)' */
  industryByCode?: ReadonlyMap<string, string>;
}

export interface IndustrySlice {
  industry: string;
  count: number;
  share: number;
}

export interface RankLayerAttribution {
  date: string;
  candidateCount: number;
  headSize: number;
  beforeHead: string[];
  afterHead: string[];
  industryBefore: IndustrySlice[];
  industryAfter: IndustrySlice[];
  maxIndustryBefore: string;
  maxShareBefore: number;
  maxIndustryAfter: string;
  maxShareAfter: number;
  warnBefore: boolean;
  warnAfter: boolean;
  /** 排序后新增行业集中风险：原本不 WARN，排序后 WARN；或最大份额上升超过阈值 */
  newConcentrationRisk: boolean;
  /** 头部组合相邻期换手率（%），排序前 / 排序后 */
  turnoverBefore: number;
  turnoverAfter: number;
  turnoverDelta: number;
  /** 硬约束 ①：成员集合不变 */
  unchangedSet: boolean;
  /** 有打分的候选数 / 打分缺失数 */
  scoredCount: number;
  missingCount: number;
  /** 排序层是否真的改变了顺序 */
  orderChanged: boolean;
  rankApplied: boolean;
}

export interface RankLayerResult<T extends { code: string }> {
  ordered: T[];
  attribution: RankLayerAttribution;
}

/** 稳定重排：有分数者按分数降序（同分保持原序），无分数者整体后置且保持原序 */
export function applyRankLayer<T extends { code: string }>(
  before: readonly T[],
  scoreByCode: ReadonlyMap<string, number> | null | undefined,
): T[] {
  if (!scoreByCode || scoreByCode.size === 0) return before.slice();
  const indexed = before.map((s, i) => ({ s, i, has: scoreByCode.has(s.code) }));
  const scored = indexed.filter((x) => x.has);
  const unscored = indexed.filter((x) => !x.has);
  scored.sort((a, b) => {
    const d = (scoreByCode.get(b.s.code) ?? 0) - (scoreByCode.get(a.s.code) ?? 0);
    return d !== 0 ? d : a.i - b.i;
  });
  // 稳定：unscored 按原序，整体排在 scored 之后
  return [...scored, ...unscored].map((x) => x.s);
}

function industryDist(codes: readonly string[], industryByCode?: ReadonlyMap<string, string>): IndustrySlice[] {
  const m = new Map<string, number>();
  for (const c of codes) {
    const ind = industryByCode?.get(c) || '(未分类)';
    m.set(ind, (m.get(ind) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([industry, count]) => ({ industry, count, share: codes.length ? count / codes.length : 0 }))
    .sort((a, b) => b.share - a.share || a.industry.localeCompare(b.industry));
}

/** 相邻期头部组合换手率：新进入数 / 本期规模（%） */
function turnoverPct(prev: readonly string[], cur: readonly string[]): number {
  if (!cur.length) return 0;
  const p = new Set(prev);
  const changed = cur.filter((c) => !p.has(c)).length;
  return (changed / cur.length) * 100;
}

/**
 * 排序层 + 可审计归因（纯函数）。
 * 严格自检：重排前后 code 多重集必须一致，否则判定 rankApplied=false 并返回原序，绝不静默改集合。
 */
export function rankSignalDraftWithAudit(
  signals: readonly SignalDraft[],
  table: RankScoreTable | null | undefined,
  date: string,
  opts: RankLayerOptions = {},
): RankLayerResult<SignalDraft> {
  const headSize = Math.min(opts.headSize ?? 10, signals.length);
  const warnPct = opts.concentrationWarn ?? 0.4;
  const byCode = table?.scores.get(date) ?? null;
  const ordered = applyRankLayer(signals, byCode);

  const multisetEqual = (a: readonly SignalDraft[], b: readonly SignalDraft[]): boolean => {
    if (a.length !== b.length) return false;
    const ca = a.map((x) => x.code).sort();
    const cb = b.map((x) => x.code).sort();
    return ca.every((c, i) => c === cb[i]);
  };
  const unchangedSet = multisetEqual(signals, ordered);
  const safeOrdered = unchangedSet ? ordered : signals.slice(); // 兜底：集合被改 → 退回原序
  const rankApplied = !!byCode && byCode.size > 0 && unchangedSet;

  const beforeHead = signals.slice(0, headSize).map((s) => s.code);
  const afterHead = safeOrdered.slice(0, headSize).map((s) => s.code);
  const db = industryDist(beforeHead, opts.industryByCode);
  const da = industryDist(afterHead, opts.industryByCode);
  const maxB = db[0] ?? { industry: '', share: 0 };
  const maxA = da[0] ?? { industry: '', share: 0 };
  const warnBefore = maxB.share > warnPct;
  const warnAfter = maxA.share > warnPct;

  const scoredCount = signals.filter((s) => byCode?.has(s.code)).length;
  const missingCount = signals.length - scoredCount;
  const orderChanged = safeOrdered.some((s, i) => s.code !== signals[i]?.code);

  return {
    ordered: safeOrdered,
    attribution: {
      date,
      candidateCount: signals.length,
      headSize,
      beforeHead,
      afterHead,
      industryBefore: db,
      industryAfter: da,
      maxIndustryBefore: maxB.industry,
      maxShareBefore: +maxB.share.toFixed(4),
      maxIndustryAfter: maxA.industry,
      maxShareAfter: +maxA.share.toFixed(4),
      warnBefore,
      warnAfter,
      newConcentrationRisk: (warnAfter && !warnBefore) || maxA.share - maxB.share > warnPct,
      turnoverBefore: +turnoverPct(opts.prevHead ?? [], beforeHead).toFixed(2),
      turnoverAfter: +turnoverPct(opts.prevHead ?? [], afterHead).toFixed(2),
      turnoverDelta: +(turnoverPct(opts.prevHead ?? [], afterHead) - turnoverPct(opts.prevHead ?? [], beforeHead)).toFixed(2),
      unchangedSet,
      scoredCount,
      missingCount,
      orderChanged,
      rankApplied,
    },
  };
}
