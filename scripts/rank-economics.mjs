#!/usr/bin/env node
/**
 * v0.9.57 · LambdaRank 排序层经济性对照（成本扣除净值 + 打分覆盖率 + 顺序探针）
 *
 * 用法: npm run rank:economics
 * 前置: npm 脚本会先用 esbuild 编译当前源码（杜绝预编译旧产物造成假绿）。
 *
 * ★ 核心设计（不另造成本模型）：
 *   runBacktest 内已扣 佣金万2.5(最低5元) / 卖出印花千1 / 双边滑点千1 /
 *   冲击成本(参与率平方根)。所以「成本扣除净值对照」= 直接跑两条比 finalCapital。
 *   再把成本开关全关跑一遍得「毛净值」，毛 − 净 = 全部成本拖累（滑点/冲击也含在内）。
 *   4 次回测：基线×含成本 / 排序×含成本 / 基线×零成本 / 排序×零成本。
 *   除 rankScores 与成本开关外入参完全一致（同一 pool / range / schedule / OPTS）→ 唯一变量。
 *
 * ★ 打分从生产库 rank_scores 表读（验证「训练产物→落表→信号链」闭环），不用离线 jsonl。
 * ★ 只读生产库，不写任何表。全程 paper / 离线研究，不接真实资金，不构成投资建议。
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const OUT = path.resolve(ROOT, '_smoke/out-econ');
const RANK_OUT = path.resolve(ROOT, '_smoke/out-rank');
fs.mkdirSync(OUT, { recursive: true });
const B = require(path.join(OUT, 'entry-econ.cjs'));

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const report = JSON.parse(fs.readFileSync(path.join(RANK_OUT, 'rank_report.json'), 'utf8'));
const sp = report.split;
const modelHash = report.model.modelHash;
const VALID_FROM = sp.validFrom;
const VALID_TO = sp.validTo;

// ---------------------------------------------------------------- 1) 生产库只读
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

// ------------------------------------------- 2) 池 / 因子 / 组合（v0.9.55 真跑同口径）
const POOL_SIZE = 300;
const bounds = B.tradingDateBounds(shim);
const loaded = B.loadBacktestPoolAt(shim, POOL_SIZE, { asOf: bounds.from, endDate: bounds.to });
const pool = loaded.pool;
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

// ------------------------------------- 3) 打分表（从 rank_scores 表读，验落表闭环）
const scoreRows = db.prepare(
  'SELECT date, code, score, as_of, model_hash FROM rank_scores WHERE model_hash = ? ORDER BY date, code',
).all(modelHash);
const asOfValues = [...new Set(scoreRows.map((r) => r.as_of))];
db.close();

const jsonlRows = fs.readFileSync(path.join(RANK_OUT, 'rank_scores.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const table = B.buildRankScoreTable(scoreRows, {
  asOf: sp.trainTo, modelHash, objective: 'lambdarank', labelHorizon: 5,
});
const rankScores = table.scores;

// ------------------------------------------- 4) 打分覆盖率 + 顺序探针（按调仓日）
const probeStrategy = new B.QualityGrowth();
probeStrategy.setSchedule(combo.schedule);
// v0.9.68：本脚本验证排序层经济性，顶层指数门禁由独立专项覆盖 → 此处显式放行，保持唯一变量。
probeStrategy.setIndexGate(() => true);
const coverage = [];
for (const [d, dayMap] of combo.schedule) {
  if (d < VALID_FROM || d > VALID_TO) continue;
  const codes = [...dayMap.keys()];
  const s = rankScores.get(d);
  const scored = s ? codes.filter((c) => s.has(c)).length : 0;
  // 用同一 generate_signals 复算「已决定买什么」，再看排序层是否真的改了先后
  const gen = B.generate_signals({
    date: d, universe: pool, strategy: probeStrategy, heldCodes: [],
    selectionMode: 'topN', maxPositions: 30, rankScore: B.rankScoreOf,
  });
  const before = gen.signals.map((x) => x.code);
  const after = B.applyRankLayer(gen.signals, s).map((x) => x.code);
  const setSame = before.length === after.length
    && [...before].sort().join() === [...after].sort().join();
  coverage.push({
    date: d,
    scheduleSize: codes.length,
    scoredInSchedule: scored,
    scheduleCoverage: codes.length ? +(scored / codes.length).toFixed(4) : 0,
    selectedSize: before.length,
    scoredInSelected: s ? before.filter((c) => s.has(c)).length : 0,
    orderChanged: before.some((c, i) => c !== after[i]),
    orderDeltaPositions: before.filter((c, i) => c !== after[i]).length,
    membersUnchanged: setSame,
    rankScoresOnDate: s ? s.size : 0,
  });
}

// ------------------------------------------------------------ 5) 4 次真跑回测
const BASE_OPTS = {
  initialCapital: 100_000, commissionRate: 0.00025, stampTaxRate: 0.001, minCommission: 5,
  slippage: 0.001, stopLossPct: 0.05, takeProfitPct: 0, tPlusOne: true, holdDays: 20,
  respectLimitUpDown: true, selectionMode: 'topN', positionPct: 1 / 30,
  maxPositions: 30, maxVolumePct: 0.05,
};
const ZERO_COST = {
  ...BASE_OPTS,
  commissionRate: 0, stampTaxRate: 0, minCommission: 0, slippage: 0, impactCoef: 0,
};
const RANGE = { startDate: VALID_FROM, endDate: VALID_TO };

const run = (opts, scores) => {
  const qg = new B.QualityGrowth();
  qg.setSchedule(combo.schedule);
  qg.setIndexGate(() => true);
  const t = Date.now();
  const r = B.runBacktest(qg, pool, scores ? { ...opts, rankScores: scores } : opts, RANGE);
  return { r, ms: Date.now() - t };
};
const netBase = run(BASE_OPTS, null);
const netRank = run(BASE_OPTS, rankScores);
const grossBase = run(ZERO_COST, null);
const grossRank = run(ZERO_COST, rankScores);

const summarize = ({ r, ms }) => {
  // 逐笔显性费用 = (exitPrice - entryPrice)*qty - netPnl = 卖佣金 + 印花 + 买佣金
  // （exitPrice/entryPrice 已含滑点与冲击，故这部分不重复计入）
  const explicitFees = r.trades.reduce(
    (a, t) => a + ((t.exitPrice - t.entryPrice) * t.qty - t.netPnl), 0,
  );
  const netPnlSum = r.trades.reduce((a, t) => a + t.netPnl, 0);
  return {
    finalCapital: +r.finalCapital.toFixed(2),
    totalReturn: +(r.finalCapital / r.initialCapital - 1).toFixed(6),
    sharpe: +r.sharpe.toFixed(4),
    maxDrawdown: +r.maxDrawdown.toFixed(6),
    totalTrades: r.totalTrades,
    winRate: +r.winRate.toFixed(4),
    profitFactor: +r.profitFactor.toFixed(4),
    explicitFees: +explicitFees.toFixed(2),
    netPnlSum: +netPnlSum.toFixed(2),
    // 台账自校验：全平仓后 ΣnetPnl 应等于净资金变动
    ledgerGap: +(netPnlSum - (r.finalCapital - r.initialCapital)).toFixed(2),
    equityPoints: r.equityCurve.length,
    firstEquityDate: r.equityCurve[0]?.date ?? null,
    lastEquityDate: r.equityCurve[r.equityCurve.length - 1]?.date ?? null,
    ms,
  };
};

const tradeKeys = (r) => new Set(r.trades.map((t) => `${t.entryDate}|${t.code}`));
const setOverlap = (a, b) => {
  const inter = [...a].filter((k) => b.has(k)).length;
  return {
    base: a.size, ranked: b.size, intersection: inter,
    jaccard: a.size + b.size - inter > 0 ? +(inter / (a.size + b.size - inter)).toFixed(4) : 0,
  };
};

const out = {
  generatedAt: new Date().toISOString(),
  purpose: 'v0.9.57 排序层经济性验证：成本扣除净值对照（只读真跑，不改生产代码）',
  config: {
    db: path.basename(DB), poolSize: POOL_SIZE, pool: pool.length,
    poolBars: pool.reduce((a, s) => a + s.bars.length, 0),
    bounds, range: RANGE, modelHash, asOf: sp.trainTo,
    qualityOpts: { startDate: bounds.from, endDate: bounds.to, topN: 30, rebalanceDays: 20 },
    rebalancePeriods: combo.rebalances.length,
    rebalancePeriodsInValidRange: coverage.length,
    baseOpts: BASE_OPTS, zeroCostOpts: ZERO_COST,
    rankScoreRowsInDb: scoreRows.length,
    rankScoreRowsInJsonl: jsonlRows.length,
    rankScoreAsOfValues: asOfValues,
    rankScoreDates: rankScores.size,
  },
  coverage,
  runs: {
    baseline_net: summarize(netBase),
    ranked_net: summarize(netRank),
    baseline_gross: summarize(grossBase),
    ranked_gross: summarize(grossRank),
  },
  deltas: {
    grossDelta: +(grossRank.r.finalCapital - grossBase.r.finalCapital).toFixed(2),
    netDelta: +(netRank.r.finalCapital - netBase.r.finalCapital).toFixed(2),
    costDrag_baseline: +(grossBase.r.finalCapital - netBase.r.finalCapital).toFixed(2),
    costDrag_ranked: +(grossRank.r.finalCapital - netRank.r.finalCapital).toFixed(2),
    costDragDelta: +((grossRank.r.finalCapital - netRank.r.finalCapital)
      - (grossBase.r.finalCapital - netBase.r.finalCapital)).toFixed(2),
    tradeOverlap_net: setOverlap(tradeKeys(netBase.r), tradeKeys(netRank.r)),
    tradeOverlap_gross: setOverlap(tradeKeys(grossBase.r), tradeKeys(grossRank.r)),
    orderChangedDays: coverage.filter((c) => c.orderChanged).length,
    allMembersUnchanged: coverage.every((c) => c.membersUnchanged),
    daysWithScores: coverage.filter((c) => c.rankScoresOnDate > 0).length,
    daysWithoutScores: coverage.filter((c) => c.rankScoresOnDate === 0).length,
    daysWithoutScoresList: coverage.filter((c) => c.rankScoresOnDate === 0).map((c) => c.date),
    scoredDaysFullCoverage: coverage.filter((c) => c.rankScoresOnDate > 0)
      .every((c) => c.scheduleCoverage === 1),
  },
  equityCurves: {
    baseline_net: netBase.r.equityCurve,
    ranked_net: netRank.r.equityCurve,
    baseline_gross: grossBase.r.equityCurve,
    ranked_gross: grossRank.r.equityCurve,
  },
};

// ------------------------------------------------------------------ 6) 判定
const d = out.deltas;
let verdict;
let verdictReason;
if (d.orderChangedDays === 0) {
  verdict = '排序层在该生产口径下未产生任何顺序变化（打分未覆盖到调仓日入选名单）';
  verdictReason = '排序层代码路径虽已接入，但 rank_scores 的候选池与质量成长调仓名单不重合，故净值对照不构成有效检验；须先对齐口径再谈经济性。';
} else if (Math.abs(d.grossDelta) < 0.01 && Math.abs(d.netDelta) < 0.01) {
  verdict = '排序层改变了先买顺序但未改变净值与成本';
  verdictReason = '在 topN 截断 + 现金约束下，重排未造成实际成交集合差异；v0.9.56 报告的 24.21% 换手是「每日 Top10 模拟组合」口径，不等于本撮合口径的真实换手。';
} else if (d.grossDelta > 0 && d.netDelta <= 0) {
  verdict = '成本吃光全部增量，不建议启用';
  verdictReason = '毛口径有正增量、扣成本后归零或转负 → 交易成本（含滑点/冲击）吃掉排序层全部收益。';
} else if (d.netDelta > 0) {
  verdict = '扣成本后仍有正增量';
  verdictReason = '净口径仍优于基线，但须结合多 seed / 多重检验校正与过拟合边界再判断能否启用。';
} else {
  verdict = '排序层降低净值，不建议启用';
  verdictReason = '毛口径与净口径均未优于基线。';
}
out.verdict = verdict;
out.verdictReason = verdictReason;
out.economicsRecommendEnable = d.netDelta > 0 && d.costDragDelta <= 0;
out.honestNotes = [
  '成本不另造模型：runBacktest 内已扣佣金/印花/双边滑点/冲击；毛净值由同一框架关闭全部成本开关得到，毛−净即全部成本拖累',
  '显性费用逐笔可精确拆出 = (exitPrice-entryPrice)*qty - netPnl；滑点与冲击已内化在成交价，无法单列',
  '质量成长为每 20 交易日调仓一次，而 v0.9.56 归因是「每日按 qg_score 取 Top30」模拟，两者口径不同，覆盖率已逐日披露',
  'rank_scores 仅覆盖验证集 195 个交易日；打分表按决策日注入，禁止用未来日期打分',
  '零成本口径仅用于隔离成本变量，不可实盘复现，不用于任何收益宣称',
  '★ v0.9.56 遗留数据缺口：dataset 在 2026-10 整月与 2026-11-01~12 无任何样本（生产库 daily 表同期有完整日 K），故 2026-10-28 调仓日无打分、排序层在该日自动零影响；本轮不修 v0.9.56 产物，如实披露',
  '排序层默认禁用；本验证全程 paper / 离线研究，不接真实资金，不构成投资建议',
];

const outPath = path.join(OUT, 'rank_economics.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');
console.log(JSON.stringify({
  config: {
    pool: out.config.pool, range: out.config.range,
    rankScoreRowsInDb: out.config.rankScoreRowsInDb,
    rankScoreRowsInJsonl: out.config.rankScoreRowsInJsonl,
    rebalancePeriodsInValidRange: out.config.rebalancePeriodsInValidRange,
  },
  coverage: {
    orderChangedDays: d.orderChangedDays,
    avgScheduleCoverage: +(coverage.reduce((a, c) => a + c.scheduleCoverage, 0) / (coverage.length || 1)).toFixed(4),
    allMembersUnchanged: d.allMembersUnchanged,
  },
  runs: out.runs,
  deltas: d,
  verdict, verdictReason,
  economicsRecommendEnable: out.economicsRecommendEnable,
  outPath: path.relative(ROOT, outPath).replace(/\\/g, '/'),
}, null, 2));
