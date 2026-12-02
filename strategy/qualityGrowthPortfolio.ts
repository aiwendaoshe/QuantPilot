/**
 * v0.9.55 质量成长多因子 · 四层组合构建器（纯函数、零 IO）。
 *
 * ★ 严格按四层顺序执行，任一层不通过则不输出信号：
 *   ① 基础过滤（ST / 停牌 / 上市不足 90 交易日 / PIT 财务）
 *   ② 行业中性化（行业内截面百分位排名 → [0,1] → 质量·成长等权合成）
 *   ③ 低波过滤 + 高动量剔除（全市场分位，作用于合成得分后的候选）
 *   ④ 组合构建（TopN 等权 + 可审计输出 + 换手率 + 行业集中度 WARN）
 *
 * ★ 口径歧义处理：用户文本第三层写「在合成得分之前」，但层号顺序是第二层合成。
 *   本实现默认按层号顺序（排名基于完整行业样本，排除在合成得分之后、TopN 之前）；
 *   提供 exclusionBeforeRank=true 可把排除前置到排名前，验证脚本跑两种口径对照。
 *
 * ★ 行业分类：数据源为东财 BOARD_NAME（报告期自带，非当前快照），**不是申万**。
 *   生产库无申万表、stocks.industry 覆盖 0 —— 报告中如实标注，绝不冒充申万。
 *
 * ★ 口径披露：ROE / 毛利率为东财报告期原生比率（WEIGHTAVG_ROE / XSMLL），
 *   数据源未提供 TTM 比率字段；同比为 YSTZ / SJLTZ。均非推算代理值。
 */
import type { StockSeries } from '../src/shared/types/stock';
import type { DailyBar } from '../src/shared/types/stock';
import { isRiskName } from './delistGuard';
import { pitFactorAt, type FinancialFactorRow } from './qualityGrowthData';

export interface QualityGrowthOptions {
  topN: number;
  rebalanceDays: number;
  volWindow: number;
  volCutPct: number;
  momWindow: number;
  momCutPct: number;
  minIndustrySize: number;
  minListingDays: number;
  exclusionBeforeRank: boolean;
  industryConcentrationWarn: number;
  startDate: string;
  endDate: string;
}

export const DEFAULT_QUALITY_OPTS: QualityGrowthOptions = {
  topN: 30,
  rebalanceDays: 20,
  volWindow: 60,
  volCutPct: 0.30,
  momWindow: 20,
  momCutPct: 0.20,
  minIndustrySize: 5,
  minListingDays: 90,
  exclusionBeforeRank: false,
  industryConcentrationWarn: 0.40,
  startDate: '',
  endDate: '',
};

export interface HoldingAudit {
  code: string;
  name: string;
  industry: string;
  roe: number | null;
  grossMargin: number | null;
  revenueYoY: number | null;
  netProfitYoY: number | null;
  vol60: number;
  ret20: number;
  qualityScore: number;
  growthScore: number;
  composite: number;
  industrySize: number;
}

export interface RebalanceReport {
  date: string;
  layer1: {
    st: number; suspended: number; listing: number; ipoUnknown: number;
    insufficientHistory: number; pitUnknown: number;
    noFactors: number; input: number; remaining: number;
  };
  layer2: {
    industriesTotal: number; industriesSkipped: number; stocksSkipped: number; ranked: number;
  };
  layer3: {
    volExcluded: number; momExcluded: number;
    volCutoff: number; momCutoff: number; remaining: number;
  };
  layer4: {
    selected: number; turnoverPct: number; maxIndustryShare: number;
    maxIndustry: string; warn: boolean;
  };
  holdings: HoldingAudit[];
  /** 每个调仓期都完成了严格 announce_time < T 的 PIT 对齐 */
  pitAligned: true;
}

export interface QualityGrowthResult {
  rebalances: RebalanceReport[];
  /** 调仓日 -> (code -> 合成得分)，供策略类注入 runBacktest */
  schedule: Map<string, Map<string, number>>;
  notes: string[];
}

interface Candidate {
  code: string;
  name: string;
  industry: string;
  roe: number | null;
  grossMargin: number | null;
  revenueYoY: number | null;
  netProfitYoY: number | null;
  vol60: number;
  ret20: number;
  bars: DailyBar[];
  reportDate: string;
  noticeDate: string;
}

/** 60 日已实现波动率（日收益标准差，非年化，口径在报告说明） */
function realizedVol(bars: DailyBar[], window: number): number {
  const n = Math.min(window + 1, bars.length);
  if (n < 3) return Number.NaN;
  const rets: number[] = [];
  for (let i = bars.length - n + 1; i < bars.length; i += 1) {
    const prev = bars[i - 1]!.close;
    const cur = bars[i]!.close;
    if (prev > 0 && Number.isFinite(cur)) rets.push(cur / prev - 1);
  }
  if (rets.length < 2) return Number.NaN;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance);
}

/** 20 日累计收益率 */
function momentumRet(bars: DailyBar[], window: number): number {
  if (bars.length < window + 1) return Number.NaN;
  const base = bars[bars.length - 1 - window]!.close;
  const last = bars[bars.length - 1]!.close;
  return base > 0 ? last / base - 1 : Number.NaN;
}

/** 分位数（线性插值，p∈[0,1]） */
function quantile(sortedAsc: number[], p: number): number {
  if (!sortedAsc.length) return Number.NaN;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = (sortedAsc.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo]!;
  return sortedAsc[lo]! + (sortedAsc[hi]! - sortedAsc[lo]!) * (idx - lo);
}

/** 行业内百分位排名 [0,1]；并列取平均秩；null 返回 null（不参与该因子） */
function pctRankMap(values: (number | null)[]): (number | null)[] {
  const present = values
    .map((v, i) => ({ v, i }))
    .filter((x): x is { v: number; i: number } => x.v !== null && Number.isFinite(x.v));
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (present.length === 0) return out;
  if (present.length === 1) { out[present[0]!.i] = 0.5; return out; }
  const sorted = [...present].sort((a, b) => a.v - b.v);
  // 并列：同值取相同秩（平均秩）
  let k = 0;
  while (k < sorted.length) {
    let j = k;
    while (j + 1 < sorted.length && sorted[j + 1]!.v === sorted[k]!.v) j += 1;
    const avgRank = (k + j) / 2;
    for (let t = k; t <= j; t += 1) out[sorted[t]!.i] = avgRank / (sorted.length - 1);
    k = j + 1;
  }
  return out;
}

/** 等权合成：只用可得因子，全部不可得则返回 null */
function meanOf(vals: (number | null)[]): number | null {
  const xs = vals.filter((v): v is number => v !== null && Number.isFinite(v));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** 第三层：全市场波动率/动量分位剔除（纯计算，可前置或后置） */
function applyExclusions<T extends Candidate>(list: T[], opts: QualityGrowthOptions) {
  const vols = list.map((c) => c.vol60).filter(Number.isFinite).sort((a, b) => a - b);
  const moms = list.map((c) => c.ret20).filter(Number.isFinite).sort((a, b) => a - b);
  const volCutoff = quantile(vols, 1 - opts.volCutPct); // 前 30% 的边界
  const momCutoff = quantile(moms, 1 - opts.momCutPct); // 前 20% 的边界
  const kept: T[] = [];
  let volExcluded = 0;
  let momExcluded = 0;
  for (const c of list) {
    if (Number.isFinite(c.vol60) && c.vol60 > volCutoff) { volExcluded += 1; continue; }
    if (Number.isFinite(c.ret20) && c.ret20 > momCutoff) { momExcluded += 1; continue; }
    kept.push(c);
  }
  return { kept, volExcluded, momExcluded, volCutoff, momCutoff };
}

/** 第二层：行业中性化排名 + 等权合成 */
function neutralize(list: Candidate[], opts: QualityGrowthOptions) {
  const groups = new Map<string, Candidate[]>();
  for (const c of list) {
    const arr = groups.get(c.industry);
    if (arr) arr.push(c);
    else groups.set(c.industry, [c]);
  }
  let industriesSkipped = 0;
  let stocksSkipped = 0;
  const ranked: (Candidate & { qualityScore: number; growthScore: number; composite: number; industrySize: number })[] = [];
  for (const [, arr] of groups) {
    if (arr.length < opts.minIndustrySize) {
      industriesSkipped += 1;
      stocksSkipped += arr.length;
      continue;
    }
    const roeR = pctRankMap(arr.map((c) => c.roe));
    const gmR = pctRankMap(arr.map((c) => c.grossMargin));
    const revR = pctRankMap(arr.map((c) => c.revenueYoY));
    const npR = pctRankMap(arr.map((c) => c.netProfitYoY));
    for (let i = 0; i < arr.length; i += 1) {
      const q = meanOf([roeR[i] ?? null, gmR[i] ?? null]);
      const g = meanOf([revR[i] ?? null, npR[i] ?? null]);
      if (q === null || g === null) continue; // 任一侧完全无数据 → 不输出信号
      ranked.push({ ...arr[i]!, qualityScore: q, growthScore: g, composite: (q + g) / 2, industrySize: arr.length });
    }
  }
  return { ranked, industriesTotal: groups.size, industriesSkipped, stocksSkipped };
}

export function buildQualityGrowthPortfolio(args: {
  pool: StockSeries[];
  factors: Map<string, FinancialFactorRow[]>;
  dates: string[];
  /** 真实上市日期 code -> YYYY-MM-DD（stocks.ipo_date）。缺失时保守放行并计数 */
  ipoDates?: Map<string, string>;
  opts?: Partial<QualityGrowthOptions>;
}): QualityGrowthResult {
  const opts: QualityGrowthOptions = { ...DEFAULT_QUALITY_OPTS, ...args.opts };
  const allDates = args.dates;
  const dates = allDates.filter((d) => d >= opts.startDate && d <= opts.endDate);
  const rebalances: RebalanceReport[] = [];
  const schedule = new Map<string, Map<string, number>>();
  let previous = new Set<string>();

  for (let i = 0; i < dates.length; i += opts.rebalanceDays) {
    const T = dates[i]!;
    const l1 = { st: 0, suspended: 0, listing: 0, ipoUnknown: 0, insufficientHistory: 0, pitUnknown: 0, noFactors: 0, input: args.pool.length, remaining: 0 };
    const base: Candidate[] = [];
    // ★ 「上市不足 90 交易日」必须用真实 ipo_date，不能用 bars 长度：
    //   生产库日K从 2023-10-09 起，那是**数据起点**不是上市日，用 bars 数会把几乎全池误杀。
    //   取 T 之前第 minListingDays 个交易日作为截止，ipo_date 晚于它 = 上市不足。
    const tIdx = allDates.indexOf(T);
    const listingCutoff = tIdx >= opts.minListingDays ? allDates[tIdx - opts.minListingDays]! : '';

    // ── 第一层：基础过滤（严格按顺序，先过这层才谈 PIT 因子） ──────────────
    for (const s of args.pool) {
      if (isRiskName(s.meta?.name)) { l1.st += 1; continue; }
      const bars = s.bars.filter((b) => b.date <= T); // 严格裁掉未来 K 线
      if (bars.length === 0 || bars[bars.length - 1]!.date !== T) { l1.suspended += 1; continue; }
      const ipo = (args.ipoDates?.get(s.meta.code) ?? '').trim();
      if (ipo && listingCutoff && ipo > listingCutoff) { l1.listing += 1; continue; }
      if (!ipo || !listingCutoff) l1.ipoUnknown += 1; // 数据源未提供 / 历史不足 → 保守放行，绝不凭猜测删样本
      // ★ 60 日波动率 / 20 日动量必须有足够 K 线；算不出就剔除，绝不把 NaN 当 0 输出
      if (bars.length < Math.max(opts.volWindow, opts.momWindow) + 1) { l1.insufficientHistory += 1; continue; }
      // ★ PIT：announce_time 严格 < T
      const f = pitFactorAt(args.factors.get(s.meta.code), T);
      if (!f) { l1.pitUnknown += 1; continue; }
      const hasFactor = [f.roe, f.grossMargin, f.revenueYoY, f.netProfitYoY]
        .some((v) => v !== null && Number.isFinite(v));
      if (!hasFactor) { l1.noFactors += 1; continue; }
      base.push({
        code: s.meta.code,
        name: s.meta.name,
        industry: f.industry || '(未分类)',
        roe: f.roe, grossMargin: f.grossMargin,
        revenueYoY: f.revenueYoY, netProfitYoY: f.netProfitYoY,
        vol60: realizedVol(bars, opts.volWindow),
        ret20: momentumRet(bars, opts.momWindow),
        bars,
        reportDate: f.reportDate,
        noticeDate: f.noticeDate,
      });
    }
    l1.remaining = base.length;

    // ── 第三层（可选前置）：用户文本「在合成得分之前」的口径 ──────────────
    let listForRank = base;
    let earlyExcl: ReturnType<typeof applyExclusions> | null = null;
    if (opts.exclusionBeforeRank) {
      earlyExcl = applyExclusions(base, opts);
      listForRank = earlyExcl.kept;
    }

    // ── 第二层：行业中性化（行业内百分位 → [0,1] → 等权合成） ───────────
    const n2 = neutralize(listForRank, opts);
    let ranked = n2.ranked;

    // ── 第三层（默认按层号顺序）：合成得分后、TopN 前剔除 ────────────────
    let volExcluded = 0, momExcluded = 0, volCutoff = Number.NaN, momCutoff = Number.NaN;
    if (!opts.exclusionBeforeRank) {
      const ex = applyExclusions(ranked, opts);
      volExcluded = ex.volExcluded; momExcluded = ex.momExcluded;
      volCutoff = ex.volCutoff; momCutoff = ex.momCutoff;
      ranked = ex.kept;
    } else if (earlyExcl) {
      volExcluded = earlyExcl.volExcluded; momExcluded = earlyExcl.momExcluded;
      volCutoff = earlyExcl.volCutoff; momCutoff = earlyExcl.momCutoff;
    }

    // ── 第四层：TopN 等权 + 可审计输出 ──────────────────────────────────
    ranked.sort((a, b) => b.composite - a.composite || a.code.localeCompare(b.code));
    const chosen = ranked.slice(0, opts.topN);
    const codes = new Map<string, number>();
    const holdings: HoldingAudit[] = chosen.map((c) => {
      codes.set(c.code, c.composite);
      return {
        code: c.code, name: c.name, industry: c.industry,
        roe: c.roe, grossMargin: c.grossMargin,
        revenueYoY: c.revenueYoY, netProfitYoY: c.netProfitYoY,
        vol60: +c.vol60.toFixed(6), ret20: +c.ret20.toFixed(6),
        qualityScore: +c.qualityScore.toFixed(4), growthScore: +c.growthScore.toFixed(4),
        composite: +c.composite.toFixed(4), industrySize: c.industrySize,
      };
    });
    const newSet = new Set(codes.keys());
    const changed = [...newSet].filter((c) => !previous.has(c)).length;
    const turnoverPct = opts.topN > 0 ? (changed / opts.topN) * 100 : 0;
    const byIndustry = new Map<string, number>();
    for (const h of holdings) byIndustry.set(h.industry, (byIndustry.get(h.industry) ?? 0) + 1);
    let maxIndustry = '', maxShare = 0;
    for (const [ind, n] of byIndustry) {
      const share = holdings.length ? n / holdings.length : 0;
      if (share > maxShare) { maxShare = share; maxIndustry = ind; }
    }

    schedule.set(T, codes);
    rebalances.push({
      date: T,
      layer1: l1,
      layer2: {
        industriesTotal: n2.industriesTotal, industriesSkipped: n2.industriesSkipped,
        stocksSkipped: n2.stocksSkipped, ranked: n2.ranked.length,
      },
      layer3: { volExcluded, momExcluded, volCutoff, momCutoff, remaining: ranked.length },
      layer4: {
        selected: holdings.length,
        turnoverPct: +turnoverPct.toFixed(2),
        maxIndustryShare: +maxShare.toFixed(4),
        maxIndustry,
        warn: maxShare > opts.industryConcentrationWarn,
      },
      holdings,
      pitAligned: true,
    });
    previous = newSet;
  }

  const notes = [
    `PIT 对齐完成：每个调仓期只使用 announce_time < T 的最新财务字段（严格小于，非 <=）。`,
    `行业分类来源：东财 BOARD_NAME（报告期自带），非申万；生产库 stocks.industry 覆盖 0、无申万表。`,
    `ROE/毛利率为东财报告期原生比率（WEIGHTAVG_ROE/XSMLL），数据源未提供 TTM 比率字段，未做 TTM 推算。`,
    `60 日波动率为日收益标准差（未年化）；20 日收益率为区间累计收益。`,
    `换手率口径：本期名单相对上期新增只数 / N（单侧换手估计）。`,
    `exclusionBeforeRank=${opts.exclusionBeforeRank}：${opts.exclusionBeforeRank ? '排除前置到排名前' : '按层号顺序，排除在合成得分后、TopN 前'}。`,
  ];
  return { rebalances, schedule, notes };
}
