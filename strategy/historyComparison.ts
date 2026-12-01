import type { StrategyId } from '../src/shared/types/signal';
import type {
  HistoryCohort,
  HistoryComparison,
} from '../src/shared/types/entryCheck';
import type { SignalJournalReview, ReviewRow } from '../src/shared/types/signalJournal';

/**
 * 历史同类样本对照（v0.9.35）——纯函数，零 IO。
 *
 * ★ 输入是 buildSignalJournalReview 的产物，不另算收益、不改任何口径；
 *   所以这里展示的超额 / 正超额占比与主记分卡逐字段一致。
 *
 * ★ 样本内/外按 asOf 时间顺序切分（前 70% / 后 30%），不是随机切分，
 *   但这仍**不是真正的样本外**：所有记录都来自同一批历史行情与同一套已定参数。
 *   caveats 会如实写明，绝不把历史分布读成「这次也会涨」。
 */

export const HISTORY_COMPARISON_DISCLAIMER =
  '历史同类样本只是对已发生行情的事后统计，不是本次交易的结果预测，不构成投资建议；' +
  '样本外段仅按 asOf 时间顺序切分，仍受数据窥探与幸存者偏差影响；统计不含手续费、滑点，未按 T+1 不可成交过滤。' +
  '自然月分组用于观察分布漂移，不是按月择时信号，恒为 replay 事后重建。';

const percentiles = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
};

function cohort(
  label: string,
  split: HistoryCohort['split'],
  rows: ReviewRow[],
  bucketBy: string,
  month: string | null = null,
): HistoryCohort {
  const excesses = rows
    .filter((r) => r.status === 'reviewed' && typeof r.excess === 'number' && Number.isFinite(r.excess))
    .map((r) => r.excess as number);
  const positive = excesses.filter((x) => x > 0).length;
  return {
    label,
    split,
    month,
    sampleCount: excesses.length,
    avgExcess: excesses.length ? excesses.reduce((a, b) => a + b, 0) / excesses.length : null,
    positiveShare: excesses.length ? positive / excesses.length : null,
    excessP25: percentiles(excesses, 0.25),
    excessP50: percentiles(excesses, 0.5),
    excessP75: percentiles(excesses, 0.75),
    bucketBy,
  };
}

/**
 * 按策略汇总历史同类样本；样本内/外按 asOf 时间顺序切分。
 * 只有 status=reviewed 的行进入统计，pending/invalid 单列在 caveats 里披露。
 */
export function buildHistoryComparison(
  review: SignalJournalReview,
  strategyId: StrategyId,
  generatedAt = new Date(),
): HistoryComparison {
  const mine = review.rows
    .filter((r) => r.strategyId === strategyId)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));

  const reviewed = mine.filter((r) => r.status === 'reviewed');
  const cutoff = Math.floor(reviewed.length * 0.7);
  const inRows = reviewed.slice(0, cutoff);
  const outRows = reviewed.slice(cutoff);

  const pending = mine.filter((r) => r.status === 'pending').length;
  const invalid = mine.filter((r) => r.status === 'invalid').length;
  const priceGap = mine.filter((r) => typeof r.priceGap === 'number' && Math.abs(r.priceGap as number) > 0.01).length;

  const cohorts: HistoryCohort[] = [
    cohort('样本内段（较早 70% asOf）', 'in-sample', inRows, 'asOf 时间顺序前 70%'),
    cohort('样本外段（较晚 30% asOf）', 'out-of-sample', outRows, 'asOf 时间顺序后 30%'),
  ];

  // v0.9.36：按 asOf 自然月分组观察分布漂移。只统计 reviewed 行，月份取 YYYY-MM。
  // 这是「事后按月看分布是否漂移」，不是按月择时信号；恒为 replay 历史统计。
  const byMonth = new Map<string, ReviewRow[]>();
  for (const r of reviewed) {
    const month = r.asOf.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    const bucket = byMonth.get(month) ?? [];
    bucket.push(r);
    byMonth.set(month, bucket);
  }
  const monthlyCohorts: HistoryCohort[] = [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, rows]) => cohort(`${month}（历史回放）`, 'monthly', rows, `asOf 自然月 ${month}`, month));

  return {
    strategyId,
    cohorts,
    monthlyCohorts,
    totalSamples: reviewed.length,
    caveats: [
      `该策略历史记录 ${mine.length} 条，其中已到期可统计 ${reviewed.length} 条、未到期 ${pending} 条、无效 ${invalid} 条。`,
      `冻结价与库内收盘偏差 >1% 的记录 ${priceGap} 条；收益一律以库内收盘为真值。`,
      '样本外段只是时间靠后的记录，不是真正未见过的独立数据；同一套参数已在这批历史上定型，存在数据窥探偏差。',
      '只统计已发生行情，存在幸存者偏差；不含手续费、滑点，未按 T+1 不可成交过滤。',
      'replay 是事后重建，不是软件当年真实给出的推荐；live 与 replay 不合并统计。',
      '样本数少于 30 时不适合做统计推断，界面会原样显示样本数，不做「够用了」的暗示。',
      `自然月分组共 ${monthlyCohorts.length} 个月；月度差异混合了市场风格 / 市值 / 行情阶段变化，不能归因于策略本身，也不是按月择时信号。`,
      '所有月度分段同样是 replay 事后重建的历史统计，不是软件当年真实给出的推荐；单月过少样本（<5）仅供观察，不做推断。',
    ],
    disclaimer: HISTORY_COMPARISON_DISCLAIMER,
    generatedAt: generatedAt.toISOString(),
  };
}
