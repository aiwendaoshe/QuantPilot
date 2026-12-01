import type { StrategyId } from '../src/shared/types/signal';
import type { SignalJournalReview, ReviewRow } from '../src/shared/types/signalJournal';
import type { Forecast, ConfidenceTier, ForecastCalibration } from '../src/shared/types/decision';
import { FORECAST_DISCLAIMER } from '../src/shared/types/decision';

/**
 * 概率化前瞻（v0.9.38）——纯函数，零 IO。
 *
 * ★ 这是给主子的「预测」功能，但用专业量化里经得起实盘检验的形态：
 *   预测 = 基于**样本外**历史同类信号的条件期望估计 + 不确定性区间 + 置信度分级 + 可回溯校准，
 *   不是「明天涨到几块」的假预言。
 *
 * ★ 三条专业硬约束（防止把过拟合结果包装成预测）：
 *   ① pointEstimate / 胜率 / 分位区间 **只取样本外段**（后 30% asOf），样本内只用来暴露衰减；
 *   ② 样本内 vs 样本外均值差 → decayNote 明说「样本内调出来的效果有多少能外推」；
 *   ③ 每次前瞻留 calibration 记录，窗口到期后可回填 actualExcess 统计「前瞻是否校准」。
 *
 * ★ 措辞红线：类型层禁 targetPrice / guaranteed / shouldBuy；
 *   置信度只描述「历史统计证据强弱」，不写成「可买 / 推荐」。
 */

const percentile = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = (s.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return s[lo]!;
  return s[lo]! + (s[hi]! - s[lo]!) * (idx - lo);
};

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** 样本标准差（n-1）与均值 t 统计；n<2 或 sd=0 返回 null */
function tStatOf(xs: number[]): { t: number | null; sd: number | null } {
  if (xs.length < 2) return { t: null, sd: null };
  const m = mean(xs)!;
  const variance = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return { t: null, sd: 0 };
  return { t: m / (sd / Math.sqrt(xs.length)), sd };
}

const excesses = (rows: ReviewRow[]): number[] =>
  rows
    .filter((r) => r.status === 'reviewed' && typeof r.excess === 'number' && Number.isFinite(r.excess))
    .map((r) => r.excess as number);

const fmPct = (x: number | null): string => (x === null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);

function tierOf(n: number, outAvg: number | null, t: number | null): ConfidenceTier {
  if (n < 10) return 'insufficient';
  if (outAvg === null || outAvg <= 0) return 'no-outperform';
  if (n >= 30 && t !== null && t > 1.96) return 'evidence-strong';
  return 'evidence-limited';
}

const TIER_LABEL: Record<ConfidenceTier, string> = {
  insufficient: '样本外证据不足，不建议据此做任何推断',
  'no-outperform': '样本外未跑赢等权基准，历史上无正超额',
  'evidence-limited': '样本外有正超额，但样本量/显著性有限，仅可谨慎参考',
  'evidence-strong': '样本外正超额统计证据较充分（仍只是历史统计，不代表本次）',
};

/**
 * 构造某策略的概率化前瞻。
 * @param review 来自 computeReview 的复盘产物（逐行含 code + excess）
 * @param strategyId 目标策略
 * @param generatedAt 注入时间戳便于断言确定性；缺省取当前时刻
 */
export function buildForecast(
  review: SignalJournalReview,
  strategyId: StrategyId,
  generatedAt = new Date(),
): Forecast {
  const mine = review.rows
    .filter((r) => r.strategyId === strategyId)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));
  const reviewed = mine.filter((r) => r.status === 'reviewed');
  const cutoff = Math.floor(reviewed.length * 0.7);
  const inXs = excesses(reviewed.slice(0, cutoff));
  const outXs = excesses(reviewed.slice(cutoff));

  const outAvg = mean(outXs);
  const inAvg = mean(inXs);
  const winRate = outXs.length ? outXs.filter((x) => x > 0).length / outXs.length : null;
  const p25 = percentile(outXs, 0.25);
  const p75 = percentile(outXs, 0.75);
  const { t, sd } = tStatOf(outXs);
  const tier = tierOf(outXs.length, outAvg, t);

  // 样本内 → 样本外衰减：把「调参看起来很准、样本外打回原形」这件事用真实数字摆出来
  let decayNote: string;
  if (inAvg === null || outAvg === null) {
    decayNote = '样本内或样本外段无足够已到期样本，无法评估外推衰减。';
  } else {
    const drop = inAvg - outAvg;
    const ratio = inAvg > 0 ? outAvg / inAvg : null;
    decayNote = ratio === null
      ? `样本内均值 ${fmPct(inAvg)}、样本外均值 ${fmPct(outAvg)}；样本内本就无正超额，不存在可外推的优势。`
      : `样本内均值 ${fmPct(inAvg)} → 样本外均值 ${fmPct(outAvg)}（衰减 ${fmPct(-drop)}，外推保留 ${(ratio * 100).toFixed(0)}%）。`
        + (ratio < 0.5 ? '样本外大幅衰减，典型参数过拟合信号，切勿把样本内效果当作未来预期。' : '');
  }

  const forecastLabel =
    tier === 'insufficient'
      ? `样本外仅 ${outXs.length} 条已到期样本，证据不足，本前瞻不给可用结论。`
      : `历史同类样本外（${outXs.length} 条）条件期望超额 ${fmPct(outAvg)}，胜率 ${winRate === null ? '—' : `${(winRate * 100).toFixed(0)}%`}，`
        + `中间 50% 区间 [${fmPct(p25)}, ${fmPct(p75)}]。${TIER_LABEL[tier]}。`;

  const iso = generatedAt.toISOString();
  const calibration: ForecastCalibration = {
    forecastId: `fc-${strategyId}-${review.latestDate ?? 'nodata'}-${review.horizon}-${outXs.length}`,
    asOf: review.latestDate ?? '',
    strategyId,
    horizon: review.horizon,
    pointEstimate: outAvg,
    rangeLow: p25,
    rangeHigh: p75,
    sampleCount: outXs.length,
    generatedAt: iso,
    actualExcess: null,
    hitRange: null,
  };

  const caveats = [
    `该策略历史记录 ${mine.length} 条，其中已到期可统计 ${reviewed.length} 条；样本内 ${inXs.length} 条 / 样本外 ${outXs.length} 条。`,
    '前瞻点估计只用样本外段；样本内段仅用于暴露参数过拟合衰减，绝不并入点估计。',
    '样本外段只是 asOf 时间靠后的记录，不是真正未见过的独立数据；同一套参数已在这批历史上定型。',
    '中间 50% 区间是历史超额分位（P25–P75），不是「保证涨跌范围」；离散度大时单点估计不可依赖。',
    '存在幸存者偏差；不含手续费、滑点，未按 T+1 不可成交过滤；replay 是事后重建，不是当年真实推荐。',
    'calibration 记录留档，窗口到期后可回填实际超额统计前瞻是否校准；未到期前 actualExcess 恒为 null。',
    '置信度分级只描述历史统计证据强弱，任何档位都不等于「可买 / 保证盈利 / 本次会涨」。',
  ];

  return {
    strategyId,
    horizon: review.horizon,
    asOf: review.latestDate ?? '',
    generatedAt: iso,
    pointEstimate: outAvg,
    expectedRange: [p25, p75],
    winRate,
    sampleCount: outXs.length,
    inSampleCount: inXs.length,
    inSampleAvg: inAvg,
    outSampleAvg: outAvg,
    decayNote,
    confidenceTier: tier,
    confidenceLabel: TIER_LABEL[tier],
    forecastLabel,
    dispersion: sd,
    tStat: t,
    calibration,
    caveats,
    disclaimer: FORECAST_DISCLAIMER,
  };
}
