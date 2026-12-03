/**
 * B/C 组重构 · 全样本外回测验证（paper / 离线研究）
 *
 * ★ 不接真实资金、不下单，不构成投资建议。
 * ★ 只读取生产库；报告写 _smoke/out-bgc-validation/，绝不改生产数据。
 * ★ 指标来自生产 runBacktest / runWalkForward 真跑；2022 个股数据为 0 → 如实「不可验证」。
 * ★ 全部买入以信号次日开盘成交（引擎默认 nextOpen），滑点/印花税/佣金全开。
 *
 * 用法：node scripts/validate-bgc.mjs
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, '_smoke/out-bgc-validation');
fs.mkdirSync(OUT, { recursive: true });

const BUNDLE = path.join(OUT, 'entry-bgc-validation.cjs');
const rel = path.relative(ROOT, BUNDLE).split(path.sep).join('/');
const bundle = spawnSync(process.execPath, [
  path.join(ROOT, 'node_modules/esbuild/bin/esbuild'),
  'scripts/entry-bgc-validation.ts', '--bundle', '--platform=node', '--format=cjs',
  `--outfile=${rel}`,
], { cwd: ROOT, encoding: 'utf8' });
if (bundle.status !== 0) throw new Error(`esbuild 打包失败：${bundle.stderr}`);
const require = createRequire(import.meta.url);
const B = require(BUNDLE);

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/quantpilot/quantpilot.db';
const db = new DatabaseSync(DB, { readOnly: true });
const shim = {
  prepare(sql) {
    const st = db.prepare(sql);
    return {
      all: (...p) => st.all(...p), get: (...p) => st.get(...p),
      run: (...p) => st.run(...p), iterate: (...p) => st.iterate(...p),
    };
  },
};
const bounds = B.tradingDateBounds(shim);
const POOL_SIZE = Number(process.env.BGC_POOL || '300');
const loaded = B.loadBacktestPoolAt(shim, POOL_SIZE, { asOf: bounds.from, endDate: bounds.to });
const pool = loaded.pool;

// ---- 2022 数据可验证性（先于任何回测结论） ----
const y2022 = db.prepare(
  "SELECT COUNT(*) AS rows, COUNT(DISTINCT code) AS codes FROM daily WHERE date>=? AND date<?",
).get('2022-01-01', '2023-01-01');

// ---- 指数门禁：沪深300 真实日线（新浪不复权，已回填 index_daily/sh000300） ----
const indexRows = db.prepare(
  "SELECT date, close FROM index_daily WHERE index_code='sh000300' ORDER BY date ASC",
).all();
if (indexRows.length < 20) throw new Error(`沪深300 日线仅 ${indexRows.length} 根，门禁不可用`);
const indexGate = B.makeIndexGate(indexRows, 20);
const indexBasis = B.indexGateBasis(indexRows, bounds.to, 20);

// ---- 质量成长：四层组合名单 + 顶层指数门禁 + 个股 MA60（行业 MA20 因代码映射不通显式关闭） ----
const factorRows = db.prepare(B.SQL_FACTORS_LIST).all();
const factors = B.indexFactors(factorRows);
const dates = [...new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))].sort();
const ipoDates = new Map(
  db.prepare('SELECT code, ipo_date AS ipoDate FROM stocks').all().map((r) => [r.code, r.ipoDate]),
);
const combo = B.buildQualityGrowthPortfolio({
  pool, factors, dates, ipoDates,
  opts: { startDate: bounds.from, endDate: bounds.to, topN: 30, rebalanceDays: 20 },
});
const qg = new B.QualityGrowth();
qg.setSchedule(combo.schedule);
qg.setIndexGate(indexGate);
// 行业 MA20 门禁的代码映射（financial_factors.industry ↔ sector_daily.sector_id）当前不通；
// 这里注入恒 true 只关闭这一道**额外**门禁，个股 MA60 在 QualityGrowth 内部仍生效。
qg.setTrendGuard({ industryAboveMa20: () => true });

// ---- 策略集 ----
const sr = new B.ShortTermReversal();
const fb = new B.FirstBoardPullback();
// v0.9.73：B 组首板回调与质量成长同口径注入沪深300 MA20 顶层门禁；
// 缺指数时 makeIndexGate 返回 null → 策略恒空仓（fail-closed），绝不静默放行。
fb.setIndexGate(indexGate);
// 开关对照：indexGateEnabled=0 只用于量化「门禁到底筛掉了什么」，不进入推荐口径。
const fbNoGate = new B.FirstBoardPullback({
  enabled: false, params: { ...fb.meta.defaultParams, indexGateEnabled: 0 },
});
const A = B.allStrategies().filter((s) => s.id === 'maBullish' || s.id === 'maVolume');
const maBullish = A.find((s) => s.id === 'maBullish');
const maVolume = A.find((s) => s.id === 'maVolume');
if (!maBullish || !maVolume) throw new Error('A 组代表策略 maBullish/maVolume 缺失');

// 旧口径近似：只用于「是否由负转正」的方向对照，底分型硬编码无法用参数关闭。
const srLegacy = new B.ShortTermReversal({
  enabled: false, params: { ...sr.meta.defaultParams, maxDropPct: -0.15, volMult: 1, minAmount: 0 },
});

// ---- 成本口径：与 config/strategy.yaml + 既有审计一致 ----
const BASE_OPTS = {
  initialCapital: 100_000,
  commissionRate: 0.00025,
  stampTaxRate: 0.001,
  minCommission: 5,
  slippage: 0.001,
  stopLossPct: 0.05,
  takeProfitPct: 0,
  tPlusOne: true,
  holdDays: 5,
  respectLimitUpDown: true,
  selectionMode: 'topN',
  positionPct: 0.10,
  maxPositions: 6,
  maxVolumePct: 0.05,
  // 买入口径不传 = 引擎默认 nextOpen（信号次日开盘），绝不用 signalClose
};
const QG_OPTS = { ...BASE_OPTS, holdDays: 20, positionPct: 1 / 30, maxPositions: 30 };

const YEARS = [
  { label: '2023(Q4)', startDate: '2023-10-09', endDate: '2023-12-31' },
  { label: '2024', startDate: '2024-01-01', endDate: '2024-12-31' },
  { label: '2025', startDate: '2025-01-01', endDate: '2025-12-31' },
  { label: '2026', startDate: '2026-01-01', endDate: bounds.to },
];

const STRATS = [
  { key: 'shortTermReversal', label: 'B组-短期反转(新)', strategy: sr, opts: BASE_OPTS },
  { key: 'shortTermReversalLegacy', label: 'B组-短期反转(旧口径近似)', strategy: srLegacy, opts: BASE_OPTS },
  { key: 'firstBoardPullback', label: 'B组-首板回调(新·沪深300门禁)', strategy: fb, opts: { ...BASE_OPTS, exitRule: B.firstBoardExitRule } },
  { key: 'firstBoardPullbackNoGate', label: 'B组-首板回调(开关对照·无门禁)', strategy: fbNoGate, opts: { ...BASE_OPTS, exitRule: B.firstBoardExitRule } },
  { key: 'qualityGrowth', label: 'C组-质量成长(指数+MA60门禁)', strategy: qg, opts: QG_OPTS },
  { key: 'maBullish', label: 'A组-均线多头(对照)', strategy: maBullish, opts: BASE_OPTS },
  { key: 'maVolume', label: 'A组-均线放量(对照)', strategy: maVolume, opts: BASE_OPTS },
];

const report = {
  generatedAt: new Date().toISOString(),
  mode: 'paper-offline',
  note: '不接真实资金、不下单，不构成投资建议。买入一律信号次日开盘（引擎默认 nextOpen）。',
  db: DB,
  dataBounds: bounds,
  y2022: {
    rows: y2022.rows, codes: y2022.codes,
    verdict: y2022.rows > 0 ? '库内有 2022 数据，可验证' : '不可验证：库内无 2022 个股数据（0 行）',
  },
  pool: { size: pool.length, info: loaded.info },
  indexGate: { rows: indexRows.length, span: [indexRows[0]?.date, indexRows.at(-1)?.date], basis: indexBasis },
  qualitySchedule: { rebalances: combo.rebalances.length, note: '行业 MA20 门禁因代码映射不通显式关闭；个股 MA60 仍生效' },
  costs: { commissionRate: 0.00025, stampTaxRate: 0.001, slippage: 0.001, minCommission: 5 },
  oos: {},
  yearly: {},
  correlation: {},
  decision: {},
};

const pct = (n, d = 2) => (Number.isFinite(n) ? (n * 100).toFixed(d) + '%' : String(n));
const f3 = (n) => (Number.isFinite(n) ? n.toFixed(3) : String(n));
const say = (s) => console.log(s);

say('='.repeat(84));
say('B/C 组重构 · 全样本外回测验证 | paper/离线研究，不接真实资金');
say(`库 ${bounds.from} ~ ${bounds.to} | 池 ${pool.length} 只 | 沪深300 ${indexRows.length} 根`);
say(`2022：${report.y2022.verdict}`);
say(`指数门禁：${indexBasis}`);

for (const v of STRATS) {
  const t = Date.now();
  const wf = B.runWalkForward(v.strategy, pool, {
    startDate: bounds.from, endDate: bounds.to,
    windowMonths: 6, benchmarkRuns: 0, includeEqualWeight: false,
    options: v.opts,
  });
  const s = wf.summary.strategy;
  report.oos[v.key] = {
    label: v.label,
    totalReturn: s.totalReturn,
    sharpe: s.sharpe,
    maxDrawdown: s.maxDrawdown,
    windows: wf.windows.length,
    trades: s.totalTrades,
    curve: wf.strategyCurve,
  };
  say(`\n[OOS] ${v.label}: 收益=${pct(s.totalReturn)} 夏普=${f3(s.sharpe)} 回撤=${pct(s.maxDrawdown)} `
    + `窗口=${wf.windows.length} 成交=${s.totalTrades} (${Date.now() - t}ms)`);

  const years = {};
  for (const y of YEARS) {
    const r = B.runBacktest(v.strategy, pool, v.opts, { startDate: y.startDate, endDate: y.endDate });
    years[y.label] = {
      netReturn: r.finalCapital / r.initialCapital - 1,
      sharpe: r.sharpe, maxDrawdown: r.maxDrawdown,
      trades: r.totalTrades, winRate: r.winRate,
    };
    say(`   ${y.label}: ${pct(years[y.label].netReturn)} 夏普=${f3(r.sharpe)} 回撤=${pct(r.maxDrawdown)} 成交=${r.totalTrades}`);
  }
  years['2022'] = { netReturn: null, sharpe: null, maxDrawdown: null, verdict: report.y2022.verdict };
  report.yearly[v.key] = years;
}

// ---- 日收益相关系数：与 A 组（maBullish + maVolume 等权日收益）对比 ----
function dailyReturns(curve) {
  const out = new Map();
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1], b = curve[i];
    if (a.equity > 0 && b.equity > 0) out.set(b.date, b.equity / a.equity - 1);
  }
  return out;
}
function pearson(a, b) {
  const dates = [...a.keys()].filter((d) => b.has(d)).sort();
  const n = dates.length;
  if (n < 20) return null;
  const xs = dates.map((d) => a.get(d)), ys = dates.map((d) => b.get(d));
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : null;
}
const aB = dailyReturns(report.oos.maBullish.curve);
const aV = dailyReturns(report.oos.maVolume.curve);
const groupA = new Map();
for (const d of new Set([...aB.keys(), ...aV.keys()])) {
  groupA.set(d, ((aB.get(d) ?? 0) + (aV.get(d) ?? 0)) / 2);
}
for (const key of ['shortTermReversal', 'firstBoardPullback', 'qualityGrowth']) {
  const r = dailyReturns(report.oos[key].curve);
  report.correlation[key] = {
    vsGroupA: pearson(r, groupA),
    vsMaBullish: pearson(r, aB),
    vsMaVolume: pearson(r, aV),
  };
  const c = report.correlation[key];
  say(`\n[相关] ${key} vs A组=${f3(c.vsGroupA)} (vs 均线多头=${f3(c.vsMaBullish)} / 均线放量=${f3(c.vsMaVolume)})`);
}

// ---- 启用判定：主子条件 = 短反转/首板收益由负转正 且 与 A 组相关 < 0.5 ----
const srNew = report.oos.shortTermReversal.totalReturn;
const srOld = report.oos.shortTermReversalLegacy.totalReturn;
const fbNew = report.oos.firstBoardPullback.totalReturn;
const qgNew = report.oos.qualityGrowth.totalReturn;
const cSr = report.correlation.shortTermReversal.vsGroupA;
const cFb = report.correlation.firstBoardPullback.vsGroupA;
const cQg = report.correlation.qualityGrowth.vsGroupA;
const passSr = srNew > 0 && srNew > srOld && cSr !== null && cSr < 0.5;
const passFb = fbNew > 0 && cFb !== null && cFb < 0.5;
const passQg = qgNew > 0 && cQg !== null && cQg < 0.5;
report.decision = {
  criterion: '样本外净收益 > 0；短反转须 > 旧口径近似；与 A 组日收益相关系数 < 0.5',
  shortTermReversal: { pass: passSr, oosReturn: srNew, legacyApproxReturn: srOld, correlation: cSr },
  firstBoardPullback: { pass: passFb, oosReturn: fbNew, correlation: cFb },
  // v0.9.73 开关对照：同一池/同一成本下只切顶层门禁，不能拿无门禁的收益当推荐口径
  firstBoardGateComparison: {
    withGate: fbNew,
    withoutGate: report.oos.firstBoardPullbackNoGate.totalReturn,
    indexBasis: indexBasis,
  },
  qualityGrowth: { pass: passQg, oosReturn: qgNew, correlation: cQg },
  allPass: passSr && passFb && passQg,
  action: passSr && passFb && passQg
    ? '三项达标 → 按任务书启用三策略并允许参与真共振'
    : '未全部达标 → 保持禁用，不参与真共振；如实列出未达标项',
};
say(`\n${'='.repeat(84)}`);
say(`判定：${report.decision.action}`);
say('报告：_smoke/out-bgc-validation/report.json');

const strip = (o) => {
  const c = JSON.parse(JSON.stringify(o));
  for (const k of Object.keys(c.oos ?? {})) delete c.oos[k].curve;
  return c;
};
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(strip(report), null, 2));
db.close();
