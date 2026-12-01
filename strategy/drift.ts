import type { StrategyId } from '../src/shared/types/signal';
import type { SignalJournalReview, ReviewRow } from '../src/shared/types/signalJournal';
import type { DriftResult, DriftCohort, CapTier } from '../src/shared/types/decision';
import { DRIFT_DISCLAIMER, CAP_TIER_LABEL } from '../src/shared/types/decision';

/**
 * 按行业 / 规模分组的历史分布漂移观察（v0.9.38）——纯函数，零 IO。
 *
 * ★ 数据来自 computeReview 的逐行 review.rows（带 code + excess），收益口径与主记分卡零漂移；
 *   分组维度由调用方提供 lookup：
 *     · industryOf(code) → stocks.industry（静态字段，本地已有）
 *     · capTierOf(code)  → **信号发生日 asOf 当日成交额分位**作规模代理（零前视）
 *       —— 本地无历史市值字段；接入的当前市值快照存在时点错配，绝不用于历史分组。
 *
 * ★ 恒为 replay 事后统计：分组差异混合市场风格 / 行情阶段 / 样本量差异，
 *   不能归因于策略，不是分组择时信号；样本 < 10 的分组只标「观察、不做推断」。
 */

export interface DriftLookup {
  industryOf: (code: string) => string;
  /** 必须按「该条信号的 asOf」取当日成交额，不能用今天的成交额或当前市值（零前视） */
  capTierOf: (code: string, asOf: string) => CapTier;
}

const percentile = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = (s.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return s[lo]!;
  return s[lo]! + (s[hi]! - s[lo]!) * (idx - lo);
};

function cohort(key: string, label: string, rows: ReviewRow[]): DriftCohort {
  const xs = rows
    .filter((r) => r.status === 'reviewed' && typeof r.excess === 'number' && Number.isFinite(r.excess))
    .map((r) => r.excess as number);
  const positive = xs.filter((x) => x > 0).length;
  return {
    key,
    label,
    sampleCount: xs.length,
    avgExcess: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null,
    positiveShare: xs.length ? positive / xs.length : null,
    excessP25: percentile(xs, 0.25),
    excessP50: percentile(xs, 0.5),
    excessP75: percentile(xs, 0.75),
  };
}

function groupBy(rows: ReviewRow[], keyOf: (r: ReviewRow) => string, labelOf: (k: string) => string): DriftCohort[] {
  const m = new Map<string, ReviewRow[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const bucket = m.get(k) ?? [];
    bucket.push(r);
    m.set(k, bucket);
  }
  return [...m.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([k, rs]) => cohort(k, labelOf(k), rs));
}

export function buildDrift(
  review: SignalJournalReview,
  strategyId: StrategyId,
  lookup: DriftLookup,
  generatedAt = new Date(),
): DriftResult {
  const mine = review.rows.filter((r) => r.strategyId === strategyId);
  const industry = groupBy(mine, (r) => lookup.industryOf(r.code) || '未分类', (k) => k);
  const capTier = groupBy(mine, (r) => lookup.capTierOf(r.code, r.asOf), (k) => `${CAP_TIER_LABEL[k as CapTier] ?? k}（${k}）`);

  const smallIndustry = industry.filter((c) => c.sampleCount < 10).length;
  const smallCap = capTier.filter((c) => c.sampleCount < 10).length;

  const caveats = [
    `该策略历史记录 ${mine.length} 条；只统计 status=reviewed 且超额可算的行。`,
    `行业分 ${industry.length} 组（其中 ${smallIndustry} 组样本 < 10）、规模分 ${capTier.length} 组（其中 ${smallCap} 组样本 < 10）；样本 < 10 的分组仅观察、不做推断。`,
    '行业取 stocks 表静态字段，不随 asOf 变化；规模档取信号发生日 asOf 当日成交额分位作代理（零前视），不是历史市值。',
    '接入的当前市值快照存在时点错配（今天的值 ≠ 信号发生日的值），只用于当期展示，绝不用于历史分组。',
    '分组差异混合市场风格 / 行情阶段 / 市值风格 / 样本量差异，不能归因于策略本身，也不是分组择时信号。',
    '恒为 replay 事后重建，不含手续费、滑点，未按 T+1 不可成交过滤，存在幸存者偏差。',
  ];

  return {
    strategyId,
    horizon: review.horizon,
    generatedAt: generatedAt.toISOString(),
    industry,
    capTier,
    method: '分组依据：stocks.industry（静态字段）+ asOf 当日 daily.amount 分位（规模代理，零前视）；收益口径复用 computeReview 的 excess（前向收益 − 同期全市场等权收益）。',
    caveats,
    disclaimer: DRIFT_DISCLAIMER,
  };
}
