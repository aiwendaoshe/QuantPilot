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
  JournalSourceFilter,
  ReviewRow,
  ExcessBin,
  SignalJournalReview,
  TrackVerdict,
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

/**
 * 汇总一页「可证伪的记分卡」。
 * 所有结论只用已到期、数据齐全的 reviewed 样本；pending/invalid 一律单列不进统计。
 */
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
  };
}
