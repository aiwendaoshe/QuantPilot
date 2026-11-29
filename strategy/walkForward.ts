import type { DailyBar, StockMeta, StockSeries } from '../src/shared/types/stock';
import type { Trade } from '../src/shared/types/backtest';
import type { Signal, StrategyId } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import type {
  WalkForwardConfig,
  WalkForwardResult,
  WalkForwardWindow,
  CurveSummary,
  AlphaStat,
} from '../src/shared/types/walkForward';
import { StrategyBase } from './StrategyBase';
import { runBacktest } from './backtest';

/**
 * Walk-forward 样本外检验（v0.9.25）—— 专业用途是「挤水分」，不是「找圣杯」。
 *
 * ⚠️ 口径诚实声明：本软件策略参数固定，没有训练段拟合，所以这不是教科书意义的
 * 「训练→测试」walk-forward。这里做的是：
 *   ① 按自然月切不重叠窗口，逐段跑严格回测（T+1/涨跌停/成本全开），段末强制清仓，
 *      资金滚动到下一窗口 → 拼出一条真正的样本外净值曲线；
 *   ② 与两个基准对比：等权买入持有（市场平均）、seeded 随机选股（运气基线）。
 *   ③ 逐窗超额收益算 t 统计量、胜窗率，给出分级结论。
 * 窗口数少时 t 检验功效很低；qfq 前复权会随除权重绘；结论绝不构成投资建议。
 */

interface WindowRange {
  testStart: string;
  testEnd: string;
  tradingDays: number;
}

const RISK_FREE = 0.02;
const TRADING_DAYS = 252;
/** qfq 前复权序列里相邻 close 的异常跳变阈值（排除数据错误/极端事件） */
const MAX_DAILY_MOVE = 0.35;

// ---------- 基础统计 ----------

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0;
}

function std(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** 可复现伪随机（mulberry32），保证同一 seed 每次得到同一条基准曲线 */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- 窗口切分 ----------

/** 按自然月边界切不重叠窗口（避免固定根数切块随时间漂移） */
export function buildWindows(dates: string[], windowMonths: number): WindowRange[] {
  const step = Math.max(1, Math.min(12, Math.floor(windowMonths)));
  const groups = new Map<number, string[]>();
  for (const d of dates) {
    const y = Number(d.slice(0, 4));
    const m = Number(d.slice(5, 7));
    if (!Number.isFinite(y) || !Number.isFinite(m)) continue;
    const bucket = Math.floor((y * 12 + m - 1) / step);
    const arr = groups.get(bucket) ?? [];
    arr.push(d);
    groups.set(bucket, arr);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, arr]) => ({
      testStart: arr[0] as string,
      testEnd: arr[arr.length - 1] as string,
      tradingDays: arr.length,
    }))
    // 太短的碎窗口统计噪声大，直接剔除
    .filter((w) => w.tradingDays >= 20);
}

// ---------- 随机选股基准策略 ----------

/**
 * 每日从池内随机选一只（seeded），复用同一个 runBacktest 撮合器。
 * 这样随机基准与真实策略的 T+1 / 涨跌停 / 成本 / 止损口径完全一致，对比才公平。
 */
class RandomBaseline extends StrategyBase {
  readonly id: StrategyId;
  readonly meta: StrategyMeta;
  private readonly rng: () => number;
  private readonly codes: string[];
  private currentDay = '';
  private targetCode = '';

  constructor(codes: string[], seed: number) {
    super();
    // id 占位：只用于结果标识，不参与任何撮合/信号逻辑，绝不影响真实策略
    this.id = 'maBullish';
    this.meta = {
      id: this.id,
      name: '随机选股基准',
      type: 'trend',
      description: 'seeded 随机每日选一只，用于检验策略信号是否优于运气',
      defaultParams: {},
      paramSchema: [],
    };
    this.codes = codes;
    this.rng = mulberry32(seed);
  }

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    if (!bars.length || !this.codes.length) return null;
    const date = bars[bars.length - 1]!.date;
    // 只在日期「递增」时重抽：停牌股的 bars 末根日期较旧，不能触发重置，
    // 否则同一天内会因为遍历到停牌股而反复改目标，破坏「每天恰好一只」的语义。
    if (date > this.currentDay) {
      this.currentDay = date;
      this.targetCode = this.codes[Math.floor(this.rng() * this.codes.length)] ?? '';
    }
    if (meta.code !== this.targetCode) return null;
    return {
      code: meta.code,
      name: meta.name,
      date,
      strategyId: this.id,
      type: 'trend',
      score: 50,
      price: bars[bars.length - 1]!.close,
      reason: '随机基准（seeded，非策略信号）',
      extra: {},
    };
  }

  score(): number {
    return 0;
  }
}

// ---------- 等权买入持有基准 ----------

/** 每条日收益列表 = 当日池内所有有效个股的 close/前一根close - 1 */
function buildDailyReturns(pool: StockSeries[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const s of pool) {
    for (let i = 1; i < s.bars.length; i++) {
      const prev = s.bars[i - 1]!.close;
      const cur = s.bars[i]!;
      if (!(prev > 0) || !(cur.close > 0)) continue;
      const r = cur.close / prev - 1;
      if (!Number.isFinite(r) || Math.abs(r) >= MAX_DAILY_MOVE) continue;
      const arr = map.get(cur.date) ?? [];
      arr.push(r);
      map.set(cur.date, arr);
    }
  }
  return map;
}

interface BenchmarkRun {
  curve: { date: string; equity: number }[];
  returns: number[];
}

/** 等权买入持有：每日等权再平衡，成本按窗口进度线性分摊到窗口末一次性扣清 */
function runEqualWeight(
  windows: WindowRange[],
  dailyReturns: Map<string, number[]>,
  initialCapital: number,
  options: WalkForwardConfig['options'],
): BenchmarkRun {
  const cost =
    2 * (options.commissionRate + options.slippage) + (options.stampTaxRate ?? 0.001);
  const allDates = [...dailyReturns.keys()].sort();
  let equity = initialCapital;
  const curve: { date: string; equity: number }[] = [];
  const returns: number[] = [];

  for (const w of windows) {
    const dates = allDates.filter((d) => d >= w.testStart && d <= w.testEnd);
    if (!dates.length) continue;
    let ratio = 1;
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i]!;
      const rets = dailyReturns.get(d) ?? [];
      const daily = rets.length ? mean(rets) : 0;
      ratio *= 1 + daily;
      const progress = dates.length > 1 ? i / (dates.length - 1) : 1;
      curve.push({ date: d, equity: equity * ratio * (1 - cost * progress) });
    }
    const net = equity * ratio * (1 - cost);
    returns.push(equity > 0 ? net / equity - 1 : 0);
    equity = net;
  }
  return { curve, returns };
}

// ---------- 曲线汇总与 alpha ----------

function summarizeCurve(
  curve: { date: string; equity: number }[],
  initialCapital: number,
): CurveSummary {
  const final = curve.length ? curve[curve.length - 1]!.equity : initialCapital;
  const totalReturn = initialCapital > 0 ? final / initialCapital - 1 : 0;
  // 窗口不足一年时外推年化只作参考（结果里明确提示）
  const annualizedReturn =
    curve.length > 1 ? Math.pow(Math.max(1e-9, 1 + totalReturn), TRADING_DAYS / curve.length) - 1 : 0;

  const rets: number[] = [];
  for (let i = 1; i < curve.length; i++) {
    const prev = curve[i - 1]!.equity;
    if (prev > 0) rets.push(curve[i]!.equity / prev - 1);
  }
  const rfDaily = RISK_FREE / TRADING_DAYS;
  const sd = std(rets);
  const sharpe = sd > 0 ? ((mean(rets) - rfDaily) / sd) * Math.sqrt(TRADING_DAYS) : 0;

  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of curve) {
    if (p.equity > peak) peak = p.equity;
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - p.equity) / peak);
  }
  return { totalReturn, annualizedReturn, sharpe, maxDrawdown };
}

function buildAlphaStat(
  excess: (number | null)[],
  strategyAnnual: number,
  baselineAnnual: number | null,
  label: string,
): AlphaStat | null {
  const vals = excess.filter((x): x is number => x !== null && Number.isFinite(x));
  if (!vals.length || baselineAnnual === null) return null;
  const n = vals.length;
  const m = mean(vals);
  const sd = std(vals);
  const tStat = sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
  const winWindows = vals.filter((x) => x > 0).length;

  let verdict: AlphaStat['verdict'];
  let verdictLabel: string;
  if (n < 4) {
    verdict = 'insufficient';
    verdictLabel = `仅 ${n} 个窗口（<4），样本太少无法给出统计结论`;
  } else if (tStat > 2 && m > 0 && winWindows / n >= 0.6) {
    verdict = 'positive';
    verdictLabel = `样本外显著跑赢${label}（${winWindows}/${n} 窗，t=${tStat.toFixed(2)}），仍需更多年份验证`;
  } else if (tStat < -2 && m < 0) {
    verdict = 'negative';
    verdictLabel = `样本外显著跑输${label}（t=${tStat.toFixed(2)}），策略可能失效或过拟合`;
  } else {
    verdict = 'none';
    verdictLabel = `未能以统计显著的方式跑赢${label}，不能认定存在 alpha`;
  }
  return {
    annualizedExcess: strategyAnnual - baselineAnnual,
    meanWindowExcess: m,
    tStat,
    winWindows,
    totalWindows: n,
    verdict,
    verdictLabel,
  };
}

// ---------- 主入口 ----------

export function runWalkForward(
  strategy: StrategyBase,
  pool: StockSeries[],
  config: WalkForwardConfig,
): WalkForwardResult {
  const allDates = Array.from(new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))).sort();
  const inScope = allDates.filter(
    (d) => (!config.startDate || d >= config.startDate) && (!config.endDate || d <= config.endDate),
  );
  const windows = buildWindows(inScope, config.windowMonths);
  if (!windows.length) {
    throw new Error('样本不足：没有足够的交易日划分有效窗口（每窗口至少 20 个交易日）');
  }

  const opts = config.options;
  const initial = opts.initialCapital;
  let capital = initial;

  const strategyCurve: { date: string; equity: number }[] = [];
  const allTrades: Trade[] = [];
  const rows: WalkForwardWindow[] = [];

  const dailyReturns = config.includeEqualWeight ? buildDailyReturns(pool) : new Map<string, number[]>();
  const eq = config.includeEqualWeight
    ? runEqualWeight(windows, dailyReturns, initial, opts)
    : null;
  const codes = pool.map((s) => s.meta.code);

  const randomCurve: { date: string; equity: number }[] = [];
  const runs = Math.max(0, Math.min(12, Math.floor(config.benchmarkRuns)));

  for (let wi = 0; wi < windows.length; wi++) {
    const w = windows[wi]!;
    const range = { startDate: w.testStart, endDate: w.testEnd };

    // ① 真实策略：资金从上一段期末滚动，段末 runBacktest 已强制清仓（endOfRange）
    const r = runBacktest(strategy, pool, { ...opts, initialCapital: capital }, range);
    strategyCurve.push(...r.equityCurve);
    allTrades.push(...r.trades);
    const stratRet = r.initialCapital > 0 ? r.finalCapital / r.initialCapital - 1 : 0;

    // ② 随机基准：同一窗口、同一撮合器、同一成本，只换选股规则；多次重复取均值
    let randRet: number | null = null;
    let randStd: number | null = null;
    if (runs > 0) {
      const runCurves: { date: string; equity: number }[][] = [];
      const runRets: number[] = [];
      for (let k = 0; k < runs; k++) {
        // seed 绑定窗口序号+重复序号，保证整次检验可复现
        const baseline = new RandomBaseline(codes, 20260101 + wi * 1000 + k);
        const rr = runBacktest(baseline, pool, { ...opts, initialCapital: capital }, range);
        runCurves.push(rr.equityCurve);
        runRets.push(capital > 0 ? rr.finalCapital / capital - 1 : 0);
      }
      if (runCurves.length && runCurves[0]!.length) {
        const avgCurve = runCurves[0]!.map((p, i) => ({
          date: p.date,
          equity: mean(runCurves.map((c) => c[i]?.equity ?? capital)),
        }));
        randomCurve.push(...avgCurve);
        randRet = mean(runRets);
        randStd = std(runRets);
      }
    }

    const eqRet = eq ? (eq.returns[wi] ?? null) : null;
    rows.push({
      index: wi + 1,
      testStart: w.testStart,
      testEnd: w.testEnd,
      tradingDays: w.tradingDays,
      strategyReturn: stratRet,
      equalWeightReturn: eqRet,
      randomReturn: randRet,
      randomStd: randStd,
      excessVsEqual: eqRet === null ? null : stratRet - eqRet,
      excessVsRandom: randRet === null ? null : stratRet - randRet,
      trades: r.totalTrades,
      winRate: r.winRate,
      maxDrawdown: r.maxDrawdown,
    });

    capital = r.finalCapital;
  }

  const stratSummary = summarizeCurve(strategyCurve, initial);
  const wins = allTrades.filter((t) => t.netPnl > 0);
  const losses = allTrades.filter((t) => t.netPnl < 0);
  const gp = wins.reduce((s, t) => s + t.pnlPct, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.pnlPct, 0));
  const summary = {
    strategy: {
      ...stratSummary,
      winRate: allTrades.length ? wins.length / allTrades.length : 0,
      // 跨窗口资金规模会变，用收益率百分比加总（金额口径会偏向后期大资金窗口）
      profitFactor: gl > 0 ? gp / gl : gp > 0 ? 99 : 0,
      totalTrades: allTrades.length,
    },
    equalWeight: eq ? summarizeCurve(eq.curve, initial) : null,
    random: randomCurve.length ? summarizeCurve(randomCurve, initial) : null,
  };

  const alpha = {
    vsEqualWeight: buildAlphaStat(
      rows.map((x) => x.excessVsEqual),
      stratSummary.annualizedReturn,
      summary.equalWeight?.annualizedReturn ?? null,
      '等权买入持有',
    ),
    vsRandom: buildAlphaStat(
      rows.map((x) => x.excessVsRandom),
      stratSummary.annualizedReturn,
      summary.random?.annualizedReturn ?? null,
      '随机选股',
    ),
    conclusion: '',
  };

  const a = alpha.vsEqualWeight;
  const ar = alpha.vsRandom;
  if (!a) {
    alpha.conclusion = '未启用基准，无法判断策略是否有超额收益。请开启「等权基准」后重跑。';
  } else if (a.verdict === 'positive') {
    alpha.conclusion =
      `样本外 ${a.totalWindows} 个窗口中 ${a.winWindows} 个跑赢等权市场，年化超额 ${(a.annualizedExcess * 100).toFixed(1)}%（t=${a.tStat.toFixed(2)}）。` +
      (ar ? ` 相对随机选股：${ar.verdictLabel}。` : '') +
      ' 但这只说明历史样本外表现较好，不能预测未来，更不等于买入推荐。';
  } else if (a.verdict === 'negative') {
    alpha.conclusion =
      `样本外年化超额 ${(a.annualizedExcess * 100).toFixed(1)}%（t=${a.tStat.toFixed(2)}），${a.verdictLabel}。` +
      ' 建议优先检查参数是否过拟合，而不是加大仓位。';
  } else {
    alpha.conclusion =
      `${a.verdictLabel}（${a.winWindows}/${a.totalWindows} 窗跑赢，年化超额 ${(a.annualizedExcess * 100).toFixed(1)}%，t=${a.tStat.toFixed(2)}）。` +
      (ar ? ` 相对随机选股：${ar.verdictLabel}。` : '') +
      (stratSummary.totalReturn < 0 && allTrades.length > 50
        ? ` 本区间交易 ${allTrades.length} 笔，频繁进出的累计佣金/印花税/滑点很可能是主要损耗之一。`
        : ' 没有稳定超额时，交易成本与滑点足以吃掉账面收益。');
  }

  return {
    strategyId: strategy.id,
    strategyName: strategy.meta.name,
    initialCapital: initial,
    startDate: inScope[0] ?? '',
    endDate: inScope[inScope.length - 1] ?? '',
    windowMonths: config.windowMonths,
    benchmarkRuns: runs,
    totalTradingDays: inScope.length,
    windows: rows,
    strategyCurve,
    equalWeightCurve: eq?.curve ?? [],
    randomCurve,
    summary,
    alpha,
    notes: [
      `窗口切分：按自然月每 ${config.windowMonths} 个月一段，共 ${rows.length} 段；段末强制清仓，资金滚动到下一窗口——这是样本外净值，不是把样本内收益平均。`,
      '策略参数固定，没有「训练段拟合参数」环节，因此本检验的本质是「滚动稳定性 + 基准对比」，不是教科书意义上训练→测试的 walk-forward。',
      '两个基准：等权买入持有 = 买下池内所有股票（市场平均）；随机选股 = 每日 seeded 随机选一只，共用同一回测撮合器（T+1/涨跌停/成本一致）。',
      runs > 0
        ? `随机基准重复 ${runs} 次取均值，逐窗标准差已列出——若策略收益落在随机基准标准差范围内，说明信号可能只是运气。`
        : '未运行随机基准，无法区分「真选股能力」与「运气」。',
      '年化收益在总区间不足一年时按 252 交易日外推，仅作参考；t 统计量在小窗口数下功效很低。',
    ],
    disclaimer:
      '本模块是历史样本的统计诊断，不是未来走势预测，也不构成投资建议。qfq 前复权序列会随后续除权重绘，历史绝对价位并非当时实盘价；' +
      '止损按日线理想价成交（已加滑点惩罚），无法还原日内路径。过去跑赢基准不代表未来能复制，赚钱靠认知、纪律与风控，任何软件都给不了保证。',
  };
}
