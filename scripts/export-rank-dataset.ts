/**
 * v0.9.56 · LambdaRank 排序层训练数据导出（只读生产库，不造数）
 *
 * 用法：npm run rank:dataset [-- --pool=300 --out=_smoke/out-rank/dataset.jsonl]
 *
 * 每行 = 一个「交易日 × 候选股票」样本，字段：
 *   date, code, qg_score, first_board, mom20, vol60,
 *   turnover_proxy, log_mktcap_proxy, industry, fwd5, label
 *
 * ★ 诚实边界（数据前提实测，见 docs）：
 *   - daily 表只有 OHLCV + amount + preClose，**没有换手率、没有流通市值**；
 *     stock_mktcap 只有 3 行当日快照。因此：
 *       turnover_proxy   = 当日成交量 / 过去 20 日均量（相对活跃度，**非真实换手率**）
 *       log_mktcap_proxy = ln(当日成交额 amount)（流动性规模代理，**非流通市值对数**）
 *     两者在报告里显式标注为代理，绝不冒充原始字段。
 *   - 行业取自 financial_factors.industry（东财 BOARD_NAME，非申万），经 PIT 严格 < T 对齐。
 *   - 「阶段二首板回调」项目内无同名策略；用 limitup.ts 同源判定构造首板事件特征，
 *     命中=1、未命中=0（用户要求「无事件时填 0」），并如实标注映射。
 *   - fwd5 = close[T+5]/close[T]-1 **只作标签**，不进特征；Purged Split 的 purge/embargo
 *     负责切断标签窗口，防止标签泄露到验证期。
 *
 * ★ 无未来函数：每个 bar 索引 i 的特征只用 bars[0..i]；PIT 用 announce_time < date。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadBacktestPoolAt, tradingDateBounds } from '../strategy/dbPool';
import { SQL_FACTORS_LIST, indexFactors, pitFactorAt } from '../strategy/qualityGrowthData';
import { isRiskName } from '../strategy/delistGuard';
import { isLimitUpStrict, isOneWordLimitUpStrict, limitUpRatio } from '../strategy/indicators';
import type { DailyBar } from '../src/shared/types/stock';

const ROOT = process.cwd();
const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const args = process.argv.slice(2);
const POOL_SIZE = Number((args.find((a) => a.startsWith('--pool=')) || '').split('=')[1] || 300);
const OUT = path.resolve(ROOT, (args.find((a) => a.startsWith('--out=')) || '').split('=')[1]
  || '_smoke/out-rank/dataset.jsonl');
const LABEL_HORIZON = 5;

const db = new DatabaseSync(DB, { readOnly: true });
// dbPool 需要 better-sqlite3 形状的 prepare；node:sqlite 的 DatabaseSync 用 shim 适配（跨进程只读铁律）
const shim = {
  prepare(sql: string) {
    const st = db.prepare(sql);
    return {
      all: (...p: unknown[]) => st.all(...p),
      get: (...p: unknown[]) => st.get(...p),
      run: (...p: unknown[]) => st.run(...p),
      iterate: (...p: unknown[]) => st.iterate(...p),
    };
  },
} as never;

const bounds = tradingDateBounds(shim);
const { pool } = loadBacktestPoolAt(shim, POOL_SIZE, { asOf: bounds.from, endDate: bounds.to });
const factorRows = db.prepare(SQL_FACTORS_LIST).all() as Parameters<typeof indexFactors>[0];
const factors = indexFactors(factorRows);
const ipoRows = db.prepare('SELECT code, ipo_date AS ipoDate FROM stocks').all() as { code: string; ipoDate: string }[];
const ipoDates = new Map(ipoRows.map((r) => [r.code, r.ipoDate]));
const allDates = [...new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))].sort();

interface RawSample {
  date: string; code: string; name: string;
  roe: number | null; grossMargin: number | null;
  revenueYoY: number | null; netProfitYoY: number | null;
  industry: string;
  mom20: number; vol60: number; turnoverProxy: number; logMktcapProxy: number;
  firstBoard: number; fwd5: number;
  barIdx: number;
}

/** 行业内百分位 [0,1]；并列取平均秩（与 qualityGrowthPortfolio 同口径） */
function pctRankMap(values: (number | null)[]): (number | null)[] {
  const present = values.map((v, i) => ({ v, i }))
    .filter((x): x is { v: number; i: number } => x.v !== null && Number.isFinite(x.v));
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (!present.length) return out;
  if (present.length === 1) { out[present[0]!.i] = 0.5; return out; }
  const sorted = [...present].sort((a, b) => a.v - b.v);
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
const meanOf = (vals: (number | null)[]): number | null => {
  const xs = vals.filter((v): v is number => v !== null && Number.isFinite(v));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
};
function realizedVol(bars: readonly DailyBar[], end: number, window: number): number {
  const n = Math.min(window + 1, end + 1);
  if (n < 3) return Number.NaN;
  const rets: number[] = [];
  for (let i = end - n + 2; i <= end; i += 1) {
    const prev = bars[i - 1]!.close, cur = bars[i]!.close;
    if (prev > 0 && Number.isFinite(cur)) rets.push(cur / prev - 1);
  }
  if (rets.length < 2) return Number.NaN;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
}

const byDate = new Map<string, RawSample[]>();
const skipped = { st: 0, suspended: 0, listing: 0, insufficientHistory: 0, pitUnknown: 0, noFactors: 0, noLabel: 0 };

for (const s of pool) {
  const bars = s.bars;
  const code = s.meta.code, name = s.meta.name;
  if (isRiskName(name)) { skipped.st += 1; continue; }
  const ipo = (ipoDates.get(code) ?? '').trim();

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]!;
    const T = bar.date;
    // ① 上市不足 90 交易日（真实 ipo_date，不用 bars 长度）
    const tIdx = allDates.indexOf(T);
    const listingCutoff = tIdx >= 90 ? allDates[tIdx - 90]! : '';
    if (ipo && listingCutoff && ipo > listingCutoff) { skipped.listing += 1; continue; }
    // ② 60 日波动率 / 20 日动量必须有足够 K 线（算不出绝不填 0）
    if (i < 61) { skipped.insufficientHistory += 1; continue; }
    // ③ PIT：announce_time 严格 < T
    const f = pitFactorAt(factors.get(code), T);
    if (!f) { skipped.pitUnknown += 1; continue; }
    if (![f.roe, f.grossMargin, f.revenueYoY, f.netProfitYoY]
      .some((v) => v !== null && Number.isFinite(v))) { skipped.noFactors += 1; continue; }
    // ④ 标签：未来 5 个交易日收盘收益（只作标签）
    const fwd = bars[i + LABEL_HORIZON];
    if (!fwd || !Number.isFinite(bar.close) || bar.close <= 0) { skipped.noLabel += 1; continue; }

    const vol60 = realizedVol(bars, i, 60);
    const mom20 = bars[i - 20]!.close > 0 ? bar.close / bars[i - 20]!.close - 1 : Number.NaN;
    if (!Number.isFinite(vol60) || !Number.isFinite(mom20)) { skipped.insufficientHistory += 1; continue; }
    const volWindow = bars.slice(Math.max(0, i - 19), i + 1);
    const avgVol = volWindow.reduce((a, b) => a + b.volume, 0) / volWindow.length;
    const turnoverProxy = avgVol > 0 ? bar.volume / avgVol : Number.NaN;
    const logMktcapProxy = bar.amount > 0 ? Math.log(bar.amount) : Number.NaN;
    if (!Number.isFinite(turnoverProxy) || !Number.isFinite(logMktcapProxy)) { skipped.insufficientHistory += 1; continue; }

    // 首板事件（阶段二输出近似）：过去 2~5 日内出现过「非一字、前 5 日仅此一板」的涨停
    let firstBoard = 0;
    for (let k = Math.max(1, i - 5); k <= i - 2; k += 1) {
      const b = bars[k]!;
      const ratio = limitUpRatio(code, name, b.date);
      if (!isLimitUpStrict(b, ratio) || isOneWordLimitUpStrict(b, ratio)) continue;
      let boards = 0;
      for (let t = Math.max(0, k - 4); t <= k; t += 1) {
        if (isLimitUpStrict(bars[t]!, limitUpRatio(code, name, bars[t]!.date))) boards += 1;
      }
      if (boards === 1) { firstBoard = 1; break; }
    }

    const row: RawSample = {
      date: T, code, name,
      roe: f.roe, grossMargin: f.grossMargin,
      revenueYoY: f.revenueYoY, netProfitYoY: f.netProfitYoY,
      industry: f.industry || '(未分类)',
      mom20, vol60, turnoverProxy, logMktcapProxy, firstBoard,
      fwd5: fwd.close / bar.close - 1,
      barIdx: i,
    };
    let arr = byDate.get(T);
    if (!arr) { arr = []; byDate.set(T, arr); }
    arr.push(row);
  }
}

// 第二遍：按交易日做「行业中性化」得质量成长得分 + 横截面 5 档标签 + group
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const fd = fs.openSync(OUT, 'w');
let groups = 0, rows = 0, skippedSmall = 0;
const dates = [...byDate.keys()].sort();
for (const T of dates) {
  const list = byDate.get(T)!;
  if (list.length < 5) { skippedSmall += 1; continue; } // 分 5 档至少需要 5 个样本
  // 行业中性化：行业内四因子百分位 → 质量/成长等权 → composite（阶段一口径）
  const byInd = new Map<string, RawSample[]>();
  for (const r of list) {
    let a = byInd.get(r.industry);
    if (!a) { a = []; byInd.set(r.industry, a); }
    a.push(r);
  }
  const score = new Map<string, number>();
  for (const [, arr] of byInd) {
    if (arr.length < 5) continue; // 行业样本不足不参与排名（阶段一第二层口径）
    const roeR = pctRankMap(arr.map((r) => r.roe));
    const gmR = pctRankMap(arr.map((r) => r.grossMargin));
    const revR = pctRankMap(arr.map((r) => r.revenueYoY));
    const npR = pctRankMap(arr.map((r) => r.netProfitYoY));
    for (let k = 0; k < arr.length; k += 1) {
      const q = meanOf([roeR[k] ?? null, gmR[k] ?? null]);
      const g = meanOf([revR[k] ?? null, npR[k] ?? null]);
      if (q === null || g === null) continue;
      score.set(arr[k]!.code, (q + g) / 2);
    }
  }
  if (score.size < 5) { skippedSmall += 1; continue; }
  // 横截面 5 档标签：按 fwd5 升序秩分位（0 最差 ~ 4 最好）
  const ranked = list.filter((r) => score.has(r.code))
    .sort((a, b) => a.fwd5 - b.fwd5 || a.code.localeCompare(b.code));
  const n = ranked.length;
  for (let k = 0; k < n; k += 1) {
    const r = ranked[k]!;
    const label = Math.min(4, Math.floor((k / n) * 5));
    fs.writeSync(fd, JSON.stringify({
      date: T, code: r.code,
      qg_score: +score.get(r.code)!.toFixed(6),
      first_board: r.firstBoard,
      mom20: +r.mom20.toFixed(6),
      vol60: +r.vol60.toFixed(6),
      turnover_proxy: +r.turnoverProxy.toFixed(6),
      log_mktcap_proxy: +r.logMktcapProxy.toFixed(6),
      industry: r.industry,
      fwd5: +r.fwd5.toFixed(6),
      label,
    }) + '\n');
    rows += 1;
  }
  groups += 1;
}
fs.closeSync(fd);
db.close();
console.log(JSON.stringify({
  out: path.relative(ROOT, OUT), bounds, poolSize: pool.length,
  groups, rows, skippedSmall, skipped, labelHorizon: LABEL_HORIZON,
  notes: [
    'turnover_proxy / log_mktcap_proxy 为可审计代理，非真实换手率/流通市值',
    'industry 为东财 BOARD_NAME（PIT 对齐），非申万',
    'first_board 为 limitup.ts 同源判定的首板事件近似，无事件填 0',
  ],
}, null, 2));
