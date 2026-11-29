/**
 * 信号日志事后复盘：纯统计引擎（v0.9.28）
 *
 * ⚠️ 本文件**不碰任何 IO**：所有行情事实由服务层查库后塞进 JournalFact[]，
 * 这里只做「前向收益 → 相对等权基准超额 → 胜率/t 统计 → 保守结论」的数学汇总。
 * 这样口径可以脱离 Electron / SQLite 单独单测，也杜绝在纯函数里偷偷灌未来数据。
 *
 * 刻意不做的事：
 *   - 不预测未来、不给买卖方向、不给仓位；
 *   - 不把 pending/invalid 悄悄剔除（它们单列、不进统计，避免美化胜率）；
 *   - 结论档位不含「可用 / 推荐 / 能赚钱」。
 */
import type {
  JournalEntry,
  JournalSource,
  JournalSourceFilter,
  ReviewRow,
  ExcessBin,
  SignalJournalReview,
  TrackVerdict,
  AttributionGroup,
  AttributionResult,
  JournalAttribution,
  RollingPoint,
  RollingTrend,
  SourceComparisonRow,
  SourceComparison,
  WindowSensitivityRow,
  WindowSensitivity,
  WindowConsistency,
  VintageCohort,
  VintageCheck,
} from '../src/shared/types/signalJournal';

/** 服务层查库后填好的「一条信号的事后事实」；纯函数不再读盘 */
export interface JournalFact {
  entry: JournalEntry;
  /** 全市场统一窗口终点交易日；null = 未到期（asOf 之后交易日不足 horizon） */
  endDate: string | null;
  /** 库内 ≤asOf 的最后一根收盘；null = 缺失 */
  basePrice: number | null;
  /** 窗口内该股最后一根收盘；null = 缺失 */
  endPrice: number | null;
  /** 同期全市场等权收益（小数）；null = 基准不可算 */
  benchmarkReturn: number | null;
  /** 服务层给出的缺失原因（basePrice/endPrice/benchmark 为空时展示） */
  dataNote?: string;
}

export interface BuildReviewInput {
  facts: JournalFact[];
  horizon: number;
  latestDate: string | null;
  sourceFilter: JournalSourceFilter;
  /** 参与统计所需的最小到期样本数，默认 30 */
  minSample?: number;
  /** 便于单测固定生成时刻 */
  generatedAt?: string;
}

const DEFAULT_MIN_SAMPLE = 30;
/** 冻结价与库内收盘偏差超过 1% 视为口径不一致，单独计数披露 */
const PRICE_GAP_THRESHOLD = 0.01;
/** t 统计达到这个阈值才敢说「统计上不能排除运气」以外的东西；刻意保守 */
const T_SIGNIFICANT = 2;

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) return s[mid]!;
  return (s[mid - 1]! + s[mid]!) / 2;
}

/** 样本标准差（n-1）；n<2 时为 null */
function sampleStd(xs: number[], m: number): number | null {
  if (xs.length < 2) return null;
  const ss = xs.reduce((a, b) => a + (b - m) ** 2, 0);
  const sd = Math.sqrt(ss / (xs.length - 1));
  return Number.isFinite(sd) ? sd : null;
}

/** 超额均值的 t 统计 = mean / (sd / sqrt(n)) */
function tStatOf(xs: number[]): number | null {
  const m = mean(xs);
  if (m === null || xs.length < 2) return null;
  const sd = sampleStd(xs, m);
  if (sd === null || sd <= 0) return null;
  const t = m / (sd / Math.sqrt(xs.length));
  return Number.isFinite(t) ? t : null;
}

function fmtPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

function fmtPP(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)} 个百分点`;
}

/** 超额收益（%）分箱边界：展示用 -100/100 夹持，计数时首尾为开区间 */
const BIN_EDGES: { label: string; from: number; to: number }[] = [
  { label: '< -10%', from: -100, to: -10 },
  { label: '-10~-5%', from: -10, to: -5 },
  { label: '-5~-2%', from: -5, to: -2 },
  { label: '-2~0%', from: -2, to: 0 },
  { label: '0~2%', from: 0, to: 2 },
  { label: '2~5%', from: 2, to: 5 },
  { label: '5~10%', from: 5, to: 10 },
  { label: '> 10%', from: 10, to: 100 },
];

function buildHistogram(excessPct: number[]): ExcessBin[] {
  const bins = BIN_EDGES.map((b) => ({ ...b, count: 0 }));
  for (const v of excessPct) {
    let idx = BIN_EDGES.length - 1;
    for (let i = 0; i < BIN_EDGES.length - 1; i += 1) {
      if (v < BIN_EDGES[i + 1]!.from) {
        idx = i;
        break;
      }
    }
    bins[idx]!.count += 1;
  }
  return bins;
}

function verdictOf(
  n: number,
  minSample: number,
  avgExcess: number | null,
  t: number | null,
): TrackVerdict {
  if (n < minSample) return 'insufficient';
  if (avgExcess === null || avgExcess <= 0) return 'no-edge';
  if (t === null || t < T_SIGNIFICANT) return 'mixed';
  return 'positive-history';
}

const VERDICT_LABEL: Record<TrackVerdict, string> = {
  insufficient: '证据不足 · 样本不够',
  'no-edge': '历史未见优势',
  mixed: '有正超额 · 但可能只是运气',
  'positive-history': '历史有正超额 · 不等于未来',
};

// ---------------------------------------------------------------------------
// v0.9.29 · 分组归因（纯函数，事后切片，非排行榜）
//
// 刻意不做的事（与产品「非预测 / 非投资建议 / 小白守护」一脉相承）：
//   - 不按超额或胜率排序，不产出「最优组 / 推荐组 / 该买哪一组」；
//   - 每组复用记分卡的保守结论档位，样本不足恒为 insufficient；
//   - pending / invalid 单列计数，不进统计、不美化；
//   - 明确说明「分组后样本更薄 + 多重比较」会放大假差异。
// ---------------------------------------------------------------------------

/** 评分区间固定分箱（从低到高，绝不按表现重排） */
const SCORE_BANDS: { key: string; label: string; min: number; max: number }[] = [
  { key: 'lt60', label: '评分 < 60', min: -Infinity, max: 60 },
  { key: '60to70', label: '60 ~ 70', min: 60, max: 70 },
  { key: '70to80', label: '70 ~ 80', min: 70, max: 80 },
  { key: '80to90', label: '80 ~ 90', min: 80, max: 90 },
  { key: 'ge90', label: '评分 ≥ 90', min: 90, max: Infinity },
];

function scoreBandKeyOf(score: number): string {
  const b = SCORE_BANDS.find((x) => score >= x.min && score < x.max);
  return b ? b.key : SCORE_BANDS[SCORE_BANDS.length - 1]!.key;
}

/** 把一组 rows 汇总成一个归因分组（只统计 reviewed 且超额有效者） */
function summarizeGroup(
  key: string,
  label: string,
  rows: ReviewRow[],
  minSample: number,
): AttributionGroup {
  const excess: number[] = [];
  let pending = 0;
  let invalid = 0;
  for (const r of rows) {
    if (r.status === 'pending') {
      pending += 1;
    } else if (r.status === 'invalid') {
      invalid += 1;
    } else if (r.excess !== null && Number.isFinite(r.excess)) {
      excess.push(r.excess);
    }
  }
  const n = excess.length;
  const avgExcess = mean(excess);
  const medianExcess = median(excess);
  const winRate = n > 0 ? excess.filter((x) => x > 0).length / n : null;
  const tStat = tStatOf(excess);
  const verdict = verdictOf(n, minSample, avgExcess, tStat);
  return {
    key,
    label,
    sample: n,
    pending,
    invalid,
    avgExcess,
    medianExcess,
    winRate,
    tStat,
    verdict,
    verdictLabel: VERDICT_LABEL[verdict],
  };
}

/**
 * 按 key 把 rows 分桶，再按传入的「固定自然序」keyOrder 输出分组。
 * keyOrder 为空的桶（没有任何冻结记录）不展示，避免一堆空行干扰阅读。
 */
function groupBy(
  rows: ReviewRow[],
  keyOf: (r: ReviewRow) => string,
  labelOf: (key: string) => string,
  keyOrder: string[],
  minSample: number,
): AttributionGroup[] {
  const buckets = new Map<string, ReviewRow[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const arr = buckets.get(k);
    if (arr) arr.push(r);
    else buckets.set(k, [r]);
  }
  // 固定自然序优先；出现计划外的 key（如新策略 ID）追加在其后，按字典序兜底
  const planned = keyOrder.filter((k) => buckets.has(k));
  const extra = [...buckets.keys()].filter((k) => !keyOrder.includes(k)).sort();
  return [...planned, ...extra].map((k) =>
    summarizeGroup(k, labelOf(k), buckets.get(k)!, minSample),
  );
}

/**
 * 构建三维度归因。纯函数：只吃记分卡已经算好的 ReviewRow[]，不碰任何 IO。
 * 全部结论都是「对已发生样本的事后切片」，不含任何预测或选股指令。
 */
export function buildAttribution(rows: ReviewRow[], minSample: number): JournalAttribution {
  const reviewedTotal = rows.filter(
    (r) => r.status === 'reviewed' && r.excess !== null && Number.isFinite(r.excess),
  ).length;

  // 维度一：策略（按 strategyId 字典序 —— 固定自然序，不按超额排序）
  const strategyKeys = [...new Set(rows.map((r) => r.strategyId))].sort();
  const byStrategy: AttributionResult = {
    dimension: 'strategy',
    label: '按策略',
    groups: groupBy(
      rows,
      (r) => r.strategyId,
      (k) => k,
      strategyKeys,
      minSample,
    ),
    caveat: '各策略的启用状态、参数与行情阶段在冻结时并不相同，横向比较只能看「当时那批信号后来走成什么样」，不能据此判定某个策略更好。',
  };

  // 维度二：评分区间（从低到高固定顺序）
  const byScoreBand: AttributionResult = {
    dimension: 'scoreBand',
    label: '按评分区间',
    groups: groupBy(
      rows,
      (r) => scoreBandKeyOf(r.score),
      (k) => SCORE_BANDS.find((b) => b.key === k)?.label ?? k,
      SCORE_BANDS.map((b) => b.key),
      minSample,
    ),
    caveat: '评分只是冻结那一刻的横截面快照，不参与事后收益计算；把它拿来分档，只能观察「不同评分档的信号当时表现」，绝不等于「高分档未来更赚钱」。',
  };

  // 维度三：来源（live → replay 固定顺序）
  const bySource: AttributionResult = {
    dimension: 'source',
    label: '按来源',
    groups: groupBy(
      rows,
      (r) => r.source,
      (k) => (k === 'live' ? 'live · 真实记录' : 'replay · 历史重放'),
      ['live', 'replay'],
      minSample,
    ),
    caveat: 'replay 是事后重建、含幸存者与固定参数偏差，不能与 live 直接比高低；只有 live 才是软件当时真实给出的结果。',
  };

  const disclaimer =
    '分组归因只是把「已经复盘过的样本」按策略 / 评分 / 来源切成几片分别描述，属于事后切片，不是排行榜，更不是选股建议。'
    + '分组后每组样本更薄、随机波动更大，多个维度反复比较还会放大「看起来有差异」的假象（多重比较问题）。'
    + '样本不足 30 条的组一律标「证据不足」；任何一组出现正超额，都不代表该组未来更好，也不能据此挑选策略、评分档或来源来下单。'
    + '历史有正超额 ≠ 未来能复制 ≠ 买入依据。本页不构成投资建议、不预测未来走势。';

  const method =
    '对已到期且数据齐全（reviewed）的信号，按三个维度分别分组：策略 strategyId、冻结时的评分区间、来源 live/replay。'
    + '每组计算到期样本数、平均 / 中位超额、跑赢全市场等权的比例、超额均值 t 统计，并复用记分卡的保守结论档位（样本 < 30 恒为「证据不足」）。'
    + '分组按固定自然序排列（策略字典序 / 评分档从低到高 / live→replay），刻意不按超额或胜率排序，也不产出「最优组」。'
    + 'pending（未到期）与 invalid（数据缺失）单列计数、不进统计。收益口径与记分卡完全一致：库内前复权收盘、相对全市场等权、不含交易成本。';

  return {
    minSample,
    reviewedTotal,
    dimensions: [byStrategy, byScoreBand, bySource],
    disclaimer,
    method,
  };
}

// ---------------------------------------------------------------------------
// v0.9.30 · 按时间的批次表现 + live / replay 口径对比（纯函数，零 IO）
//
// 两个函数都只吃记分卡已经算好的 ReviewRow[]，不碰任何行情 / 数据库。
// 刻意不做的事（延续「非预测 / 非投资建议 / 小白守护」）：
//   - 滚动趋势绝不把各批次累加成净值 / 累计收益曲线（最易被误读成「策略在赚钱」）；
//   - 按 asOf 时间升序、live→replay 固定序，绝不按表现重排；
//   - 样本不足 minSample 明确标注、不下结论；
//   - 早 / 晚两段对比只是描述，绝不给「软件可信度变好 / 变差」的方向性外推或评级；
//   - 口径对比明确两类样本不能比高低，并把「replay 稀释真实记录」用真实占比点破。
// ---------------------------------------------------------------------------

/** 取一组 rows 里真正参与统计的超额序列（reviewed 且超额有效） */
function reviewedExcessOf(rows: ReviewRow[]): number[] {
  return rows
    .filter((r) => r.status === 'reviewed' && r.excess !== null && Number.isFinite(r.excess))
    .map((r) => r.excess as number);
}

/**
 * 按基准交易日 asOf 分桶，逐批给事后表现。
 * 这是「每一批冻结信号各自的结果」，彼此独立、不累加、按时间升序。
 */
export function buildRollingTrend(
  rows: ReviewRow[],
  minSample: number,
  sourceFilter: JournalSourceFilter,
): RollingTrend {
  const buckets = new Map<string, ReviewRow[]>();
  for (const r of rows) {
    const arr = buckets.get(r.asOf);
    if (arr) arr.push(r);
    else buckets.set(r.asOf, [r]);
  }
  // 时间升序，刻意不按表现重排
  const asOfKeys = [...buckets.keys()].sort();

  const points: RollingPoint[] = asOfKeys.map((asOf) => {
    const group = buckets.get(asOf)!;
    const excess = reviewedExcessOf(group);
    const n = excess.length;
    let pending = 0;
    let invalid = 0;
    for (const r of group) {
      if (r.status === 'pending') pending += 1;
      else if (r.status === 'invalid') invalid += 1;
    }
    return {
      asOf,
      sample: n,
      pending,
      invalid,
      avgExcess: mean(excess),
      medianExcess: median(excess),
      winRate: n > 0 ? excess.filter((x) => x > 0).length / n : null,
      sufficient: n >= minSample,
    };
  });

  const withData = points.filter((p) => p.sample > 0);
  const sufficientBuckets = withData.filter((p) => p.sufficient).length;

  // 早 / 晚两段「批次等权」对比：只对有到期样本的批次按时间切半
  let earlyAvgExcess: number | null = null;
  let lateAvgExcess: number | null = null;
  let earlyLateDelta: number | null = null;
  if (withData.length >= 2) {
    const half = Math.floor(withData.length / 2);
    const earlyVals = withData
      .slice(0, half)
      .map((p) => p.avgExcess)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const lateVals = withData
      .slice(half)
      .map((p) => p.avgExcess)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    earlyAvgExcess = mean(earlyVals);
    lateAvgExcess = mean(lateVals);
    if (earlyAvgExcess !== null && lateAvgExcess !== null) {
      earlyLateDelta = lateAvgExcess - earlyAvgExcess;
    }
  }

  let observation: string;
  if (points.length === 0) {
    observation = '当前筛选下没有任何冻结记录，暂时没有批次可看。';
  } else if (withData.length === 0) {
    observation = `共 ${points.length} 个基准日批次，但都还没有到期的可统计样本（窗口未到期或数据缺失），`
      + '暂时画不出任何事后结果。';
  } else {
    const posBuckets = withData.filter((p) => (p.avgExcess ?? 0) > 0).length;
    const negBuckets = withData.filter((p) => (p.avgExcess ?? 0) < 0).length;
    const dir =
      earlyLateDelta === null
        ? '批次数量不足以做早晚两段对比'
        : earlyLateDelta > 0.005
          ? `后半段批次等权平均超额比前半段高 ${fmtPP(earlyLateDelta)}`
          : earlyLateDelta < -0.005
            ? `后半段批次等权平均超额比前半段低 ${fmtPP(Math.abs(earlyLateDelta))}`
            : '前半段与后半段批次等权平均超额基本相近';
    observation = `共 ${points.length} 个基准日批次，其中 ${withData.length} 个有到期样本、`
      + `${sufficientBuckets} 个达到 ${minSample} 条门槛；这些批次里平均超额为正的 ${posBuckets} 个、为负的 ${negBuckets} 个。`
      + `按时间切成前后两段看：${dir}。`
      + '这只是把「已经发生的批次」摆出来描述，样本通常很薄、随机波动大，'
      + '既不能据此判断软件可信度正在变好还是变差，更不能外推到未来。';
  }

  const caveat =
    '这一栏是「每一批冻结信号各自的事后结果」，各批次彼此独立，'
    + '刻意不累加成净值 / 累计收益曲线 —— 一旦连成曲线，很容易被误读成「策略一直在赚钱」。'
    + '柱子按基准日时间顺序排列（不按表现重排），样本不足门槛的批次会单独标注、不下结论。'
    + '早期与近期批次的对比纯属事后描述，行情阶段、样本数、启用策略都不同，'
    + '不存在「软件越用越准 / 越来越差」这种可以外推的趋势；本栏不构成投资建议、不预测未来走势。';

  const method =
    '把已复盘的 ReviewRow 按基准交易日 asOf 分桶，每桶只统计 reviewed 且超额有效的样本，'
    + '算该批的到期样本数、平均 / 中位超额、跑赢比例；pending（未到期）与 invalid（数据缺失）单列计数、不进统计。'
    + '批次按 asOf 升序输出，样本数 < minSample 的批次标 sufficient=false。'
    + '早 / 晚两段对比只对有到期样本的批次按时间切半，各段取「批次等权」的平均超额（不是按条数加权），'
    + '两段之差仅作描述，不做显著性检验、不给方向性结论。收益口径与记分卡完全一致：库内前复权收盘、相对全市场等权、不含交易成本。';

  return {
    sourceFilter,
    points,
    minSample,
    bucketsWithData: withData.length,
    sufficientBuckets,
    earlyAvgExcess,
    lateAvgExcess,
    earlyLateDelta,
    observation,
    caveat,
    method,
  };
}

/**
 * live / replay 口径差异对比：把两类样本单列，并用真实占比点破「replay 稀释真实记录」。
 * 记分卡上方的总平均超额是两类**混合**算的，这里明确告诉用户该以谁为准。
 */
export function buildSourceComparison(
  rows: ReviewRow[],
  minSample: number,
  sourceFilter: JournalSourceFilter,
): SourceComparison {
  const makeRow = (source: JournalSource): SourceComparisonRow => {
    const group = rows.filter((r) => r.source === source);
    const excess = reviewedExcessOf(group);
    const n = excess.length;
    let pending = 0;
    let invalid = 0;
    for (const r of group) {
      if (r.status === 'pending') pending += 1;
      else if (r.status === 'invalid') invalid += 1;
    }
    const avgExcess = mean(excess);
    const tStat = tStatOf(excess);
    const verdict = verdictOf(n, minSample, avgExcess, tStat);
    return {
      source,
      label: source === 'live' ? 'live · 真实记录' : 'replay · 历史重放',
      total: group.length,
      reviewed: n,
      pending,
      invalid,
      avgExcess,
      medianExcess: median(excess),
      winRate: n > 0 ? excess.filter((x) => x > 0).length / n : null,
      tStat,
      verdict,
      verdictLabel: VERDICT_LABEL[verdict],
    };
  };
  // 固定 live → replay 顺序（即便某类为 0 条也保留该行，如实展示「没有被这类稀释」）
  const resultRows: SourceComparisonRow[] = [makeRow('live'), makeRow('replay')];
  const reviewedTotal = resultRows.reduce((a, r) => a + r.reviewed, 0);
  const liveRow = resultRows[0]!;
  const replayRow = resultRows[1]!;
  const liveShare = reviewedTotal > 0 ? liveRow.reviewed / reviewedTotal : null;
  const replayShare = reviewedTotal > 0 ? replayRow.reviewed / reviewedTotal : null;

  let dilutionNote: string;
  if (reviewedTotal === 0) {
    dilutionNote = '当前筛选下还没有到期的可统计样本，谈不上稀释；先按真实节奏积累记录再回来看。';
  } else {
    const lp = fmtPct(liveShare, 1);
    const rp = fmtPct(replayShare, 1);
    if (replayRow.reviewed === 0) {
      dilutionNote = '记分卡上方的「平均超额」目前全部来自 live（软件当时真实给出的结果）：'
        + `到期样本 ${reviewedTotal} 条里 live ${liveRow.reviewed} 条（${lp}）、replay 0 条。`
        + '总账没有被事后重建样本稀释，这是最干净的可证伪记录。';
    } else {
      dilutionNote = '记分卡上方的「平均超额」是把 live 与 replay 混在一起算的：'
        + `当前到期样本 ${reviewedTotal} 条里，live ${liveRow.reviewed} 条（${lp}）、`
        + `replay ${replayRow.reviewed} 条（${rp}）。`
        + 'replay 是用历史数据事后重建、不是软件当时真的推荐过，占比越高，总账越被诊断样本稀释 / 主导。'
        + '要看软件真实 track record，请把上方「来源」切到「仅 live」再看一遍记分卡，别把混合总账当成真实业绩。';
    }
    if (sourceFilter !== 'all') {
      dilutionNote += `（当前已按「${sourceFilter === 'live' ? '仅 live' : '仅 replay'}」筛选，上面的占比只针对该筛选下的样本。）`;
    }
  }

  const caveat =
    'live 与 replay 是两种口径不同的样本，刻意单列对比、绝不直接比高低：'
    + 'live 是软件在那一刻真实给出的选股结果（含实时板块真值），是唯一可证伪的真实 track record；'
    + 'replay 是拿历史数据事后重建的，禁用板块真值以防未来函数，含幸存者偏差与固定参数偏差，'
    + '它不是「软件当年真的推荐过」，看着跑赢或跑输都不能用来证明策略好坏。'
    + '把两类混在一张记分卡里算总平均会污染真实记录，因此这里给出各自占比；'
    + `两组结论都复用保守档位（样本不足 ${minSample} 条恒为「证据不足」）。`
    + '本栏不构成投资建议、不预测未来走势。';

  const method =
    '把已复盘的 ReviewRow 按来源切成 live / replay 两组（固定 live→replay 顺序，不按表现重排），'
    + '每组分别统计冻结总数、到期样本、pending / invalid、平均 / 中位超额、跑赢比例、t 统计，'
    + '并复用记分卡的保守结论档位。再按两组到期样本数算出各自在「混合总账」里的占比，'
    + '生成带真实数字的稀释警告。收益口径与记分卡完全一致，不含交易成本。';

  return { sourceFilter, rows: resultRows, liveShare, replayShare, dilutionNote, caveat, method };
}

// ---------------------------------------------------------------------------
// v0.9.31 · 窗口长度敏感度（纯函数，零 IO）
//
// 只吃服务层为「每个 horizon」分别查库后产出的轻量行 WindowSensitivityRow[]。
// 刻意不做的事：
//   - 绝不产出「最优窗口 / 推荐持有期 / 排名字段」——窗口不是可调优的旋钮；
//   - 固定按 horizon 升序输出，绝不按超额或胜率重排；
//   - 保守一票否决：任一窗口样本不足 minSample，整体即 insufficient；
//   - 5 个窗口用的是**同一批**冻结信号，不是 5 次独立验证，结论一致也不等于「被验证有效」；
//   - 全部是已发生样本的事后统计，不预测未来、不构成投资建议。
// ---------------------------------------------------------------------------

const CONSISTENCY_LABEL: Record<WindowConsistency, string> = {
  insufficient: '证据不足 · 有窗口样本不够',
  drifting: '结论随窗口漂移 · 不稳定',
  consistent: '各窗口结论一致 · 仍不等于未来',
};

export function buildWindowSensitivity(
  inputRows: WindowSensitivityRow[],
  minSample: number,
  sourceFilter: JournalSourceFilter,
  horizons: number[],
  generatedAt?: string,
): WindowSensitivity {
  // 固定按 horizon 升序（服务层已升序，这里再兜底；绝不按表现重排）
  const rows = [...inputRows].sort((a, b) => a.horizon - b.horizon);
  const hs = [...horizons].sort((a, b) => a - b);

  const insufficientRows = rows.filter((r) => !r.sufficient);
  const verdictSpread: string[] = [...new Set(rows.map((r) => r.verdict))];

  let consistency: WindowConsistency;
  if (rows.length === 0 || insufficientRows.length > 0) {
    // 保守一票否决：只要有窗口样本不足，就不下「一致 / 漂移」的方向性结论
    consistency = 'insufficient';
  } else if (verdictSpread.length > 1) {
    consistency = 'drifting';
  } else {
    consistency = 'consistent';
  }

  const positives = rows.filter((r) => (r.avgExcess ?? 0) > 0).length;
  const negatives = rows.filter((r) => (r.avgExcess ?? 0) < 0).length;
  const described = rows
    .map((r) => `${r.horizon}日 ${fmtPct(r.avgExcess)}（${r.verdictLabel}）`)
    .join('、');

  let observation: string;
  if (rows.length === 0) {
    observation = '没有可用的窗口结果，无法比较；请先冻结信号并等窗口到期。';
  } else {
    const lead = `同一批冻结信号在 ${rows.length} 个窗口下的事后结果：${described}。`;
    const tail =
      consistency === 'insufficient'
        ? `其中 ${insufficientRows.length} 个窗口到期样本不足 ${minSample} 条，按保守一票否决，整体不下任何一致性结论。`
          + '窗口越长未到期的样本通常越多，短长窗口的样本数本就不同，不能简单比高低。'
        : consistency === 'drifting'
          ? `平均超额为正的 ${positives} 个、为负的 ${negatives} 个，结论档位出现 ${verdictSpread.length} 种 —— `
            + '换个持有期就从「跑赢」变「跑输」，说明这个结论并不稳，尤其不能只挑好看的那个窗口来说事。'
          : `各窗口结论档位一致（${verdictSpread[0]}，平均超额为正 ${positives} 个 / 为负 ${negatives} 个），`
            + '但这只是「同一批样本在不同持有期」的事后统计一致，并非独立验证，'
            + '绝不等于策略被验证有效，更不能外推到未来。';
    observation = lead + tail;
  }

  const caveat =
    '这一栏是「同一批信号」在 5 / 10 / 20 / 30 / 60 个交易日窗口下各自的事后结果，'
    + '按窗口长度升序排列，刻意不按超额排序、不挑最优窗口、不推荐持有期。'
    + '窗口不是可以调出好结果的参数旋钮：只挑一个跑赢的窗口宣称策略有效，就是选择性呈现（p-hacking）。'
    + '各窗口用的是同一批冻结记录而非独立样本，长窗口未到期（pending）通常更多，'
    + '因此不同窗口的样本数与结论本就可能不同，横向看「是否稳定」即可，绝不能据此挑窗口下单。';

  const method =
    '服务层对同一批 JournalEntry，按每个 horizon 分别用全市场交易日历对齐统一终点日、查真实日 K，'
    + '各自调用同一个 buildSignalJournalReview 纯函数（保证收益 / 基准 / verdict 口径一字不差），'
    + '只取该窗口的到期样本数、平均超额、胜率、t 统计与保守结论档位组成一行。'
    + '本纯函数按 horizon 升序固定输出，sufficient = 到期样本 ≥ minSample；'
    + '一致性判定保守三态：任一窗口样本不足 → insufficient（一票否决）；'
    + '否则结论档位出现多种 → drifting；全部相同 → consistent（仍不等于未来能复制）。'
    + '收益口径与记分卡完全一致：库内前复权收盘、相对全市场等权、不含交易成本。';

  const disclaimer =
    '本栏只是对「软件过去说过的话」在不同持有期下的事后统计，用于自我证伪，'
    + '不构成任何投资建议，也不预测未来走势。历史结论一致或有正超额，都不等于未来能复制，更不是买入依据。'
    + 'A 股有风险，任何决策请自行判断并自负盈亏。（QuantPilot 所有分析均非投资建议。）';

  return {
    generatedAt: generatedAt ?? new Date().toISOString(),
    sourceFilter,
    horizons: hs,
    rows,
    minSample,
    consistency,
    consistencyLabel: CONSISTENCY_LABEL[consistency],
    verdictSpread,
    observation,
    caveat,
    method,
    disclaimer,
  };
}

/**
 * 汇总一页「可证伪的记分卡」。
 * 所有结论只用已到期、数据齐全的 reviewed 样本；pending/invalid 一律单列不进统计。
 */
// ---------------------------------------------------------------------------
// v0.9.34 · 冻结批次口径体检（按「数据快照时间 / capturedAt」分段）
//
// ⚠️ 这是**纯数据质量提示**，刻意与前面所有「收益视角」彻底切割：
//   - 只按 capturedAt 把记录分成「同一次冻结动作」的批次，统计
//     条数 / 到期 / pending / invalid / 冻结价偏差 / live·replay 构成 / asOf 覆盖；
//   - **绝不产出** avgExcess / winRate / verdict / best / rank / recommended ——
//     不 import verdictOf、不算任何超额，从代码结构上保证「不改收益口径」；
//   - 按 capturedAt 时间升序固定输出，不按条数 / 偏差重排；
//   - flags 只给「建议重新拉数据 / pending 正常 / 混合来源注意稀释 / 数据缺失」等口径提示，
//     不评价某批次「更好 / 更差」——那是把数据更新误读成策略评价。
// 零 IO、零查库，只读已算好的 ReviewRow[]。
// ---------------------------------------------------------------------------
export function buildVintageCheck(
  rows: ReviewRow[],
  minSample: number,
  sourceFilter: JournalSourceFilter,
): VintageCheck {
  const buckets = new Map<string, ReviewRow[]>();
  for (const r of rows) {
    // 兼容极老记录：capturedAt 缺失时归入一个显式的「未知快照」桶，绝不丢记录
    const key = r.capturedAt && r.capturedAt.length ? r.capturedAt : '未知冻结时刻';
    const arr = buckets.get(key);
    if (arr) arr.push(r);
    else buckets.set(key, [r]);
  }

  const cohorts: VintageCohort[] = [...buckets.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) // 时间升序固定
    .map(([batchKey, list]) => {
      let reviewed = 0;
      let pending = 0;
      let invalid = 0;
      let priceMismatch = 0;
      let live = 0;
      let replay = 0;
      let asOfFrom: string | null = null;
      let asOfTo: string | null = null;
      for (const r of list) {
        if (r.status === 'reviewed') reviewed += 1;
        else if (r.status === 'pending') pending += 1;
        else invalid += 1;
        // priceGap 只在 reviewed 行有值；>1% 记为冻结价与库内收盘口径偏差
        if (r.priceGap !== null && r.priceGap > PRICE_GAP_THRESHOLD) priceMismatch += 1;
        if (r.source === 'live') live += 1;
        else replay += 1;
        if (asOfFrom === null || r.asOf < asOfFrom) asOfFrom = r.asOf;
        if (asOfTo === null || r.asOf > asOfTo) asOfTo = r.asOf;
      }

      const flags: string[] = [];
      if (priceMismatch > 0) {
        flags.push(
          `该批有 ${priceMismatch} 条「冻结价 vs 当前库内收盘」偏差 >1%：多为行情快照更新 / 前复权(qfq)变化所致，`
            + '属数据口径现象，收益一律以库内收盘为准，本体检不改动任何收益数字。若想复核，重新拉取历史数据即可。',
        );
      }
      if (pending > 0) {
        flags.push(
          `该批 ${pending} 条尚未到期(pending)，属正常现象：等行情真正走完才会进入事后统计，绝不提前计入。`,
        );
      }
      if (invalid > 0) {
        flags.push(
          `该批 ${invalid} 条数据缺失(invalid，停牌 / 退市 / 基准不可算)，已单列、不计入统计。`,
        );
      }
      if (live > 0 && replay > 0) {
        flags.push(
          `该批同时含 live(${live}) 与 replay(${replay})：replay 是事后重建、会稀释真实记录占比，`
            + '想看软件真实给过什么请把「来源」切到「仅 live」。',
        );
      }
      if (priceMismatch === 0 && pending === 0 && invalid === 0 && reviewed > 0) {
        flags.push('该批数据齐全、冻结价与库内收盘一致、无未到期或缺失样本（仅陈述数据完整性，不代表表现）。');
      }

      return {
        batchKey,
        capturedAt: batchKey,
        total: list.length,
        reviewed,
        pending,
        invalid,
        priceMismatch,
        live,
        replay,
        asOfFrom,
        asOfTo,
        flags,
      };
    });

  const totalRecords = rows.length;
  const allMismatch = cohorts.reduce((s, c) => s + c.priceMismatch, 0);
  const allPending = cohorts.reduce((s, c) => s + c.pending, 0);
  const allInvalid = cohorts.reduce((s, c) => s + c.invalid, 0);
  const observation = totalRecords === 0
    ? '当前筛选下没有任何冻结记录，无从体检。冻结或重放之后，这里会按「冻结写入时刻」把记录分成批次。'
    : `共 ${cohorts.length} 个冻结批次 / ${totalRecords} 条记录：冻结价偏差>1% ${allMismatch} 条、`
      + `未到期 ${allPending} 条、数据缺失 ${allInvalid} 条。这些是**数据快照口径**的观察，`
      + '不改变记分卡里任何一个收益数字。（样本门槛 ' + minSample + ' 条仅作展示，体检不据此下收益结论。）';

  const caveat =
    '⚠ 这是**数据质量体检**，不是收益对比、更不是批次排行榜：不产出超额 / 胜率 / 结论档位，'
    + '不按表现排序，绝不改动记分卡任何收益口径，也不能据此说某批「更准 / 更好」。'
    + '批次按冻结写入时刻(capturedAt)升序固定排列；库内行情更新、前复权快照变化可能让旧批次的冻结价'
    + '与当前库内收盘对不上，这是口径现象，不是策略变好或变差。';

  const method =
    '把已算好的复盘明细 ReviewRow[] 按 capturedAt(同一次冻结动作共享一个写入时刻)分桶，'
    + '每桶只统计条数 / 到期 / pending / invalid / 冻结价偏差 / live·replay 构成 / asOf 覆盖，'
    + '并生成纯数据质量提示。全程只读内存、零查库、零收益计算，不触碰前向收益或超额。'
    + (sourceFilter !== 'all' ? `当前来源筛选：仅 ${sourceFilter}。` : '当前来源筛选：全部。');

  const disclaimer =
    '本视图仅描述数据快照的口径与完整性，不构成任何投资建议，也不预测未来走势。'
    + 'QuantPilot 所有分析均非投资建议。';

  return {
    sourceFilter,
    cohorts,
    batchCount: cohorts.length,
    totalRecords,
    minSample,
    observation,
    caveat,
    method,
    disclaimer,
  };
}

export function buildSignalJournalReview(input: BuildReviewInput): SignalJournalReview {
  const { facts, horizon, latestDate, sourceFilter } = input;
  const minSample = input.minSample ?? DEFAULT_MIN_SAMPLE;
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  const rows: ReviewRow[] = [];
  const reviewedExcess: number[] = [];
  const reviewedForward: number[] = [];
  const reviewedBenchmark: number[] = [];
  let pending = 0;
  let invalid = 0;
  let priceMismatch = 0;
  let live = 0;
  let replay = 0;
  const asOfCount = new Map<string, number>();

  for (const f of facts) {
    const e = f.entry;
    if (e.source === 'live') live += 1;
    else replay += 1;
    asOfCount.set(e.asOf, (asOfCount.get(e.asOf) ?? 0) + 1);

    const baseRow: ReviewRow = {
      id: e.id,
      capturedAt: e.capturedAt,
      asOf: e.asOf,
      source: e.source,
      code: e.code,
      name: e.name,
      strategyId: e.strategyId,
      score: e.score,
      frozenPrice: e.price,
      basePrice: f.basePrice,
      endPrice: f.endPrice,
      endDate: f.endDate,
      priceGap: null,
      forwardReturn: null,
      benchmarkReturn: f.benchmarkReturn,
      excess: null,
      hit: null,
      status: 'pending',
      note: '',
      reason: e.reason,
    };

    // ① 窗口未到期：库内 asOf 之后交易日不足 horizon，绝不拿部分窗口凑数
    if (f.endDate === null) {
      pending += 1;
      rows.push({
        ...baseRow,
        status: 'pending',
        note: `未到期：库内 ${e.asOf} 之后的交易日不足 ${horizon} 个，暂不计入统计`,
      });
      continue;
    }

    // ② 数据缺失 / 基准不可算：单列，不进统计
    const missing: string[] = [];
    if (f.basePrice === null || f.basePrice <= 0) missing.push('起点 K 线缺失');
    if (f.endPrice === null || f.endPrice <= 0) missing.push('窗口内终点 K 线缺失');
    if (f.benchmarkReturn === null) missing.push('同期等权基准不可算');
    if (missing.length > 0) {
      invalid += 1;
      rows.push({
        ...baseRow,
        status: 'invalid',
        note: `${missing.join('、')}${f.dataNote ? `（${f.dataNote}）` : ''}；不计入统计`,
      });
      continue;
    }

    const base = f.basePrice!;
    const end = f.endPrice!;
    const bench = f.benchmarkReturn!;
    const forward = end / base - 1;
    const excess = forward - bench;
    const gap = Math.abs(e.price - base) / base;
    if (gap > PRICE_GAP_THRESHOLD) priceMismatch += 1;

    reviewedForward.push(forward);
    reviewedBenchmark.push(bench);
    reviewedExcess.push(excess);
    rows.push({
      ...baseRow,
      priceGap: gap,
      forwardReturn: forward,
      excess,
      hit: excess > 0,
      status: 'reviewed',
      note: '',
    });
  }

  const n = reviewedExcess.length;
  const avgForward = mean(reviewedForward);
  const medianForward = median(reviewedForward);
  const avgBenchmark = mean(reviewedBenchmark);
  const avgExcess = mean(reviewedExcess);
  const medianExcess = median(reviewedExcess);
  const bestExcess = reviewedExcess.length ? Math.max(...reviewedExcess) : null;
  const worstExcess = reviewedExcess.length ? Math.min(...reviewedExcess) : null;
  const winRate = n > 0 ? reviewedExcess.filter((x) => x > 0).length / n : null;
  const tStat = tStatOf(reviewedExcess);
  const verdict = verdictOf(n, minSample, avgExcess, tStat);

  // ---- 给小白看的一句话结论：把扎心数字摆出来，不粉饰 ----
  let headline: string;
  if (verdict === 'insufficient') {
    headline = `证据不足：目前只有 ${n} 条到期且数据齐全的信号（至少需要 ${minSample} 条），`
      + `还不能下任何结论。另有 ${pending} 条未到期、${invalid} 条数据缺失，均未拿来凑数。`;
  } else if (verdict === 'no-edge') {
    headline = `历史复盘（${n} 条到期信号）：${horizon} 个交易日后平均跑输全市场等权 ${fmtPP(Math.abs(avgExcess ?? 0))}，`
      + `跑赢比例 ${fmtPct(winRate, 1)}。过去这批信号没看出优势。`;
  } else if (verdict === 'mixed') {
    headline = `历史复盘（${n} 条到期信号）：${horizon} 个交易日后平均跑赢全市场等权 ${fmtPP(avgExcess)}，`
      + `但 t = ${tStat === null ? '—' : tStat.toFixed(2)}，统计上还不能排除运气。`;
  } else {
    headline = `历史复盘（${n} 条到期信号）：${horizon} 个交易日后平均跑赢全市场等权 ${fmtPP(avgExcess)}`
      + `（t = ${tStat === null ? '—' : tStat.toFixed(2)}）。这是「已经发生」的历史统计，`
      + '不等于未来能复制，更不是买入依据。';
  }

  const reasons: string[] = [
    `到期并参与统计 ${n}/${facts.length} 条；未到期 ${pending} 条、数据缺失 ${invalid} 条，均未计入（不做幸存者挑选）。`,
    `来源构成：live ${live} 条（软件当时真实给出的结果）/ replay ${replay} 条（历史重放重建，NOT 当时的真实推荐记录）。`,
    `${horizon} 个交易日后平均前向收益 ${fmtPct(avgForward)}；同期全市场等权 ${fmtPct(avgBenchmark)}；平均超额 ${fmtPct(avgExcess)}（中位数 ${fmtPct(medianExcess)}）。`,
    `跑赢等权基准比例 ${fmtPct(winRate, 1)}；最好一笔超额 ${fmtPct(bestExcess)}，最差一笔 ${fmtPct(worstExcess)}；超额均值 t = ${tStat === null ? '—' : tStat.toFixed(2)}。`,
    `冻结价与库内收盘偏差 >1% 的有 ${priceMismatch} 条；收益计算一律以库内收盘为准，不用冻结价。`,
  ];
  if (replay > 0) {
    reasons.push('replay 样本是用历史数据事后重建的，含幸存者偏差与固定参数偏差，不能当成「软件当年真的推荐过」。');
  }
  if (priceMismatch > 0) {
    reasons.push('存在冻结价与库内收盘不一致：可能因复权口径更新或数据回填，已在明细里逐条列出 priceGap。');
  }

  const whatToDo: string[] = [
    '不要按这张表下单：它只统计已发生的价格变化，不含佣金、印花税、滑点，也不模拟 T+1 与涨跌停，实盘只会更差。',
    '想看策略层面的完整证据，请到「样本外检验」「参数稳健性」「策略健康度」三个页面交叉验证，别只看单一记分卡。',
  ];
  if (verdict === 'insufficient') {
    whatToDo.unshift('继续按真实节奏积累：每个交易日点一次「冻结当前信号」，攒够 30 条以上到期样本再回来看；也可以先用「生成历史复盘样本」补齐，但记得它是 replay、不是真实记录。');
  }
  if (replay > 0) {
    whatToDo.push('若要把记分卡当成产品可信度证据，请以 live 记录为准；replay 只用来做快速诊断，别对外宣称是历史业绩。');
  }

  const notes: string[] = [
    '价格口径：本地日 K 为前复权(qfq)。前向收益 = 终点收盘 / 起点收盘 - 1；起点取库内 ≤asOf 的最后一根收盘，终点取窗口内该股最后一根收盘（与全市场统一终点交易日对齐）。',
    '基准口径：全市场等权。同一 asOf → 同一终点交易日，逐只取起止收盘算收益后等权平均；当日无 K 线（停牌）的标的不纳入该基准。',
    '窗口口径：以全市场交易日历为准，asOf 之后第 horizon 个交易日为统一终点；不足 horizon 个交易日即「未到期(pending)」，绝不拿半截窗口凑数。',
    '成本口径：不含佣金、印花税、最低佣金、滑点，不模拟 T+1、涨跌停不可成交、停牌与强平。这是**信号层面的价格变化观察**，不是可交易收益。',
    '来源口径：live = 软件当时真实给出的选股结果（含实时板块真值）；replay = 用历史数据重建，禁用板块真值注入以防未来函数，不是当时的真实推荐记录，存在幸存者与固定参数偏差。',
    '统计口径：胜率 = 超额 > 0 的占比；t 统计用样本标准差(n-1)；到期样本不足 30 条一律不下结论。评分(score)只是冻结时的横截面快照，不参与任何事后收益计算。',
    '冻结纪律：日志按 UNIQUE(as_of, source, code, strategy_id) 幂等写入，写入后永不回写、永不篡改；重复冻结只会被忽略，不会灌水放大样本。',
    '数据边界：库内日 K 是本地前复权(qfq)快照，跨除权日与补拉回填可能带来绝对价格口径偏差；个股与等权基准取自同一份库、同一口径，因此「相对超额」自洽，但绝对收益数字不代表真实市场涨跌，请以相对超额为主。（v0.9.28 真实库抽样：起止价口径与逐日等权复合口径在 20 日窗口上相差 < 0.6 个百分点。）',
  ];

  const method = '把软件给出的选股信号在 asOf 时点冻结存档，等窗口到期后用真实日 K 逐条回看：'
    + '先算个股前向收益，再减去同期全市场等权收益得到超额，最后对超额做均值/中位数/胜率/t 统计与分箱直方图。'
    + '全程只用已发生的数据，不含任何预测；未到期与数据缺失单列，不参与统计。';

  const disclaimer = '本页只是对「软件过去说过的话」做事后统计，用于自我证伪，'
    + '不构成任何投资建议，也不预测未来走势。历史有正超额 ≠ 未来能复制 ≠ 买入依据；'
    + '过去的跑赢更不保证将来赚钱。A 股有风险，任何决策请自行判断并自负盈亏。'
    + '（QuantPilot 所有分析均非投资建议。）';

  rows.sort((a, b) => {
    if (a.asOf !== b.asOf) return a.asOf < b.asOf ? 1 : -1;
    const ea = a.excess ?? -Infinity;
    const eb = b.excess ?? -Infinity;
    return eb - ea;
  });

  const byAsOf = [...asOfCount.entries()]
    .map(([asOf, count]) => ({ asOf, count }))
    .sort((a, b) => (a.asOf < b.asOf ? 1 : -1));

  return {
    generatedAt,
    horizon,
    latestDate,
    sourceFilter,
    summary: {
      total: facts.length,
      reviewed: n,
      pending,
      invalid,
      priceMismatch,
      avgForward,
      medianForward,
      avgBenchmark,
      avgExcess,
      medianExcess,
      winRate,
      bestExcess,
      worstExcess,
      tStat,
      minSample,
    },
    verdict,
    verdictLabel: VERDICT_LABEL[verdict],
    headline,
    reasons,
    whatToDo,
    histogram: buildHistogram(reviewedExcess.map((x) => x * 100)),
    rows,
    bySource: { live, replay },
    byAsOf,
    notes,
    method,
    disclaimer,
    attribution: buildAttribution(rows, minSample),
    rolling: buildRollingTrend(rows, minSample, sourceFilter),
    sourceComparison: buildSourceComparison(rows, minSample, sourceFilter),
    vintage: buildVintageCheck(rows, minSample, sourceFilter),
  };
}
