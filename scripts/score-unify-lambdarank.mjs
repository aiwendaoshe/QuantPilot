#!/usr/bin/env node
/**
 * v0.9.63 · LambdaRank 缓冲带成本对照（只读生产库，不改生产配置，不写库）
 *
 * 用法: 先 esbuild 编译 entry-lambdarank-buffer.ts，再 node 本脚本；
 *       专项 verify-rebalance-buffer.mjs 会自动串起这两步。
 *
 * ★ 同一池 / 同一窗口 / 同一成本 / 同一每日 Top30 候选，唯一变量是换仓机制：
 *   A = 每日 Top30 强换（旧归因口径：每天卖出全部持仓、按当日 LambdaRank 分买回 Top30）
 *   B = 缓冲带 + minHoldDays=3：调仓日由 planReplacement 决定 keep/sell/buy，
 *       并把 minHoldDays 注入 runBacktest（最小周期内只允许止损/末根/退市强平）。
 *
 * ★ 成本不另造模型：runBacktest 内已扣佣金/印花/双边滑点/冲击；
 *   ZERO_COST 只是关掉全部成本开关得到「毛净值」，毛−净 = 全部成本拖累。
 *
 * ★ 两道防造绿闸门：
 *   ① 源码锚点：确认 planReplacement 真被调用、minHoldDays 真传进 runBacktest；
 *   ② 运行时计数：planCalls > 0 且 minHoldRuns > 0，否则直接 throw。
 *
 * ★ 对照是「机制隔离」而非收益承诺：影子组合假设计划买入全部成交，实际撮合受
 *   T+1 / 涨跌停 / 现金 / 容量约束会分叉，报告中如实披露。全程 paper / 离线研究，
 *   不接真实资金，不构成投资建议。
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const OUT = path.resolve(ROOT, '_smoke/out-lambdarank-buffer');
fs.mkdirSync(OUT, { recursive: true });
const B = require(path.join(OUT, 'entry-lambdarank-buffer.cjs'));

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const START = process.env.BT_START || '2026-01-01';
const END = process.env.BT_END || '2026-03-31';
const TOP_N = Number(process.env.TOP_N || 30);
const BUFFER_PCT = Number(process.env.BUFFER_PCT ?? 0.2);
const MIN_HOLD_DAYS = Number(process.env.MIN_HOLD_DAYS ?? 3);
const HOLD_DAYS = Number(process.env.HOLD_DAYS || 60);

// ------------------------------------------------ 0) 源码锚点（防「能力建好没用上」）
const src = {
  entry: fs.readFileSync(path.join(ROOT, 'scripts/entry-lambdarank-buffer.ts'), 'utf8'),
  script: fs.readFileSync(path.join(ROOT, 'scripts/score-unify-lambdarank.mjs'), 'utf8'),
  buffer: fs.readFileSync(path.join(ROOT, 'strategy/rebalanceBuffer.ts'), 'utf8'),
  bt: fs.readFileSync(path.join(ROOT, 'strategy/backtest.ts'), 'utf8'),
  types: fs.readFileSync(path.join(ROOT, 'src/shared/types/backtest.ts'), 'utf8'),
};
const anchors = {
  planReplacementExported: /export \{ planReplacement \}/.test(src.entry),
  planReplacementImplemented: /export function planReplacement\(/.test(src.buffer),
  planReplacementCalled: /B\.planReplacement\(/.test(src.script),
  bufferPctConfigured: /bufferPct:\s*BUFFER_PCT/.test(src.script),
  minHoldDaysOptionDeclared: /minHoldDays\?: number/.test(src.types),
  minHoldDaysUsedInBacktest: /heldDays < minHoldDays/.test(src.bt),
  minHoldDaysPassedToRunBacktest: /minHoldDays:\s*minHoldDays/.test(src.script),
};
for (const [k, v] of Object.entries(anchors)) {
  if (!v) throw new Error(`源码锚点缺失：${k} —— 对照实验无效，先修链路`);
}

let planCalls = 0;
let minHoldRuns = 0;
/** 包装调用：确保 planReplacement 真的被执行（运行时计数，非仅源码文本） */
const planReplacement = (arg) => {
  planCalls += 1;
  return B.planReplacement(arg);
};

// -------------------------------------------------------- 1) 生产库只读 + 取池
const db = new DatabaseSync(DB, { readOnly: true });
const factorRows = db.prepare(B.SQL_FACTORS_LIST).all();
const factors = B.indexFactors(factorRows);
const mh = db.prepare(
  'SELECT model_hash AS modelHash, COUNT(*) AS n FROM rank_scores GROUP BY model_hash ORDER BY n DESC LIMIT 1',
).get();
const modelHash = mh?.modelHash || '';
const scoreRows = db.prepare(
  'SELECT date, code, score FROM rank_scores WHERE model_hash = ? AND date >= ? AND date <= ? ORDER BY date, code',
).all(modelHash, START, END);

/**
 * 取池：直接按窗口内被打分的 code 取全量日 K。
 * ★ 不能用 loadBacktestPoolAt：它硬上限 500 只且按代码升序取，与 rank_scores 的池
 *   只有 ~14 只重合，Top30 会退化成 Top7，对照失去意义（这是口径修复，不是放宽判定）。
 */
const scoredCodes = [...new Set(scoreRows.map((r) => r.code))];
const byCode = new Map();
for (let i = 0; i < scoredCodes.length; i += 200) {
  const part = scoredCodes.slice(i, i + 200);
  const holes = part.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT s.code AS code, s.name AS name, s.market AS market, s.out_date AS outDate,
           d.date AS date, d.open AS open, d.high AS high, d.low AS low, d.close AS close,
           d.volume AS volume, d.amount AS amount, d.preClose AS preClose
      FROM daily d JOIN stocks s ON s.code = d.code
     WHERE d.code IN (${holes}) AND d.date <= ?
     ORDER BY d.code, d.date
  `).all(...part, END);
  for (const r of rows) {
    let s = byCode.get(r.code);
    if (!s) {
      s = { meta: { code: r.code, name: r.name, industry: '', market: r.market, outDate: r.outDate ?? '' }, bars: [] };
      byCode.set(r.code, s);
    }
    s.bars.push({
      date: r.date, open: r.open, high: r.high, low: r.low, close: r.close,
      volume: r.volume, amount: r.amount, preClose: r.preClose,
    });
  }
}
db.close();
const pool = [...byCode.values()];
if (pool.length < TOP_N) {
  throw new Error(`打分覆盖不足：池内 ${pool.length} 只 < TopN ${TOP_N}`);
}

const scoreByDate = new Map();
for (const r of scoreRows) {
  let m = scoreByDate.get(r.date);
  if (!m) { m = new Map(); scoreByDate.set(r.date, m); }
  m.set(r.code, r.score);
}
const barDatesByCode = new Map(
  pool.map((s) => [s.meta.code, new Set(s.bars.map((b) => b.date))]),
);
const dates = [...new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))]
  .sort().filter((d) => d >= START && d <= END);
if (!dates.length) throw new Error('区间内无交易日，检查 BT_START / BT_END');

/** 时点行业：financial_factors(PIT BOARD_NAME)，严格 announce_time < T；不可用返回 '' */
const industryAt = (code, date) => B.pitFactorAt(factors.get(code), date)?.industry || '';

// ------------------------------- 2) 每日 Top30 候选（旧归因口径的「每日强换」标的）
const targets = new Map();       // date -> 当日 LambdaRank 分降序 Top30
for (const d of dates) {
  const sm = scoreByDate.get(d);
  if (!sm || sm.size < TOP_N) continue;
  const daySet = new Set();
  for (const s of pool) {
    if (sm.has(s.meta.code) && barDatesByCode.get(s.meta.code)?.has(d)) daySet.add(s.meta.code);
  }
  const top = [...daySet].sort((a, b) => sm.get(b) - sm.get(a) || a.localeCompare(b)).slice(0, TOP_N);
  if (top.length) targets.set(d, top);
}
const effectiveDates = dates.filter((d) => targets.has(d));
if (effectiveDates.length < 3) throw new Error('有效打分日不足 3 个，无法做换仓对照');

// --------------------------------- 3) 用 planReplacement 预演 B 的调仓计划（影子组合）
const buyPlanA = new Map();
const sellPlanA = new Map();
const buyPlanB = new Map();
const sellPlanB = new Map();
const planLog = [];
const shadowA = new Map();        // A 影子组合：code -> 影子建仓日 index（T+1 开盘成交）
const shadowB = new Map();        // B 影子组合：code -> 影子建仓日 index
let seeded = false;

for (let i = 0; i < dates.length; i += 1) {
  const d = dates[i];
  const top = targets.get(d);
  if (!top) continue;

  if (!seeded) {
    // 同一初始组合：A/B 都在首个有效打分日按当日 Top30 建仓，之后才分叉
    for (const c of top) { shadowA.set(c, i + 1); shadowB.set(c, i + 1); }
    buyPlanA.set(d, new Set(top));
    sellPlanA.set(d, new Set());
    buyPlanB.set(d, new Set(top));
    sellPlanB.set(d, new Set());
    planLog.push({ date: d, seeded: true, size: top.length });
    seeded = true;
    continue;
  }

  // A：旧归因口径 —— 每日卖出全部持仓，按当日 Top30 买回（全量换手）
  sellPlanA.set(d, new Set(shadowA.keys()));
  buyPlanA.set(d, new Set(top));
  shadowA.clear();
  for (const c of top) shadowA.set(c, i + 1);

  // B：缓冲带替换计划；heldDays 由影子建仓日推算，负/0 都由 minHoldDays 保护
  const plan = planReplacement({
    held: [...shadowB.keys()],
    candidates: top,
    scoreOf: (code) => scoreByDate.get(d)?.get(code) ?? null,
    industryOf: (code) => industryAt(code, d),
    bufferPct: BUFFER_PCT,
    minHoldDays: MIN_HOLD_DAYS,
    heldDaysOf: (code) => Math.max(0, i - (shadowB.get(code) ?? i)),
  });
  sellPlanB.set(d, new Set(plan.sell));
  buyPlanB.set(d, new Set(plan.buy));
  planLog.push({ date: d, ...plan.stats, sell: plan.sell, buy: plan.buy });
  for (const c of plan.sell) shadowB.delete(c);
  for (const c of plan.buy) shadowB.set(c, i + 1); // 信号日 T、T+1 开盘成交
}

// --------------------------------------------------- 4) 探针策略 + 回测（4 次真跑）
class ProbeStrategy {
  constructor(sellPlan, buyPlan, label) {
    this.id = 'lambdarankBufferProbe';
    this.meta = { id: this.id, name: label, type: 'trend', description: label, defaultParams: {}, paramSchema: [] };
    this.sellPlan = sellPlan;
    this.buyPlan = buyPlan;
  }

  generateSignal(bars, meta) {
    const d = bars[bars.length - 1]?.date ?? '';
    if (!this.buyPlan.get(d)?.has(meta.code)) return null;
    return { code: meta.code, signalDate: d, score: 1, breakdown: undefined };
  }
}

const RANGE = { startDate: START, endDate: END };
const BASE_OPTS = {
  initialCapital: 100_000, commissionRate: 0.00025, stampTaxRate: 0.001, minCommission: 5,
  slippage: 0.001, stopLossPct: 0.05, takeProfitPct: 0, tPlusOne: true,
  holdDays: HOLD_DAYS, respectLimitUpDown: true, selectionMode: 'topN',
  positionPct: 1 / TOP_N, maxPositions: TOP_N, maxVolumePct: 0.05,
};
const ZERO_COST = {
  ...BASE_OPTS,
  commissionRate: 0, stampTaxRate: 0, minCommission: 0, slippage: 0, impactCoef: 0,
};

const runBacktest = (sellPlan, buyPlan, label, costOpts, minHoldDays) => {
  const strategy = new ProbeStrategy(sellPlan, buyPlan, label);
  const opts = {
    ...costOpts,
    minHoldDays: minHoldDays,
    exitRule: (ctx) => {
      if (sellPlan.get(ctx.date)?.has(ctx.code)) {
        return { exit: true, priceMode: 'open', detail: 'bufferPlanSell' };
      }
      return null;
    },
  };
  if (minHoldDays > 0) minHoldRuns += 1; // 运行时确认 minHoldDays 真被传给 runBacktest
  return B.runBacktest(strategy, pool, opts, RANGE);
};

const forcedNet = runBacktest(sellPlanA, buyPlanA, 'A_每日Top30强换', BASE_OPTS, 0);
const bufferNet = runBacktest(sellPlanB, buyPlanB, 'B_缓冲带+minHold3', BASE_OPTS, MIN_HOLD_DAYS);
const forcedGross = runBacktest(sellPlanA, buyPlanA, 'A_每日Top30强换_零成本', ZERO_COST, 0);
const bufferGross = runBacktest(sellPlanB, buyPlanB, 'B_缓冲带+minHold3_零成本', ZERO_COST, MIN_HOLD_DAYS);

if (planCalls <= 0) throw new Error('运行时计数：planReplacement 从未被调用');
if (minHoldRuns !== 2) throw new Error(`运行时计数：minHoldDays 传入次数 ${minHoldRuns} ≠ 2`);

// ------------------------------------------------------------- 5) 指标汇总
const round = (x, n = 4) => (Number.isFinite(x) ? +x.toFixed(n) : null);
const summarize = (r) => {
  const byEntry = new Map();
  const byExit = new Map();
  for (const t of r.trades) {
    byEntry.set(t.entryDate, (byEntry.get(t.entryDate) ?? 0) + 1);
    byExit.set(t.exitDate, (byExit.get(t.exitDate) ?? 0) + 1);
  }
  const allDates = new Set([...byEntry.keys(), ...byExit.keys()]);
  let turnoverSum = 0;
  for (const d of allDates) {
    turnoverSum += ((byEntry.get(d) ?? 0) + (byExit.get(d) ?? 0)) / TOP_N;
  }
  const explicitFees = r.trades.reduce(
    (a, t) => a + ((t.exitPrice - t.entryPrice) * t.qty - t.netPnl), 0,
  );
  return {
    finalCapital: round(r.finalCapital, 2),
    totalReturnPct: round((r.finalCapital / r.initialCapital - 1) * 100, 2),
    totalTrades: r.totalTrades,
    avgDailyTurnoverPct: round((turnoverSum / (allDates.size || 1)) * 100, 2),
    explicitFees: round(explicitFees, 2),
    signalsGenerated: r.signalsGenerated,
    maxDrawdown: round(r.maxDrawdown),
    sharpe: round(r.sharpe),
    exitReasons: r.trades.reduce((m, t) => {
      m[t.reason] = (m[t.reason] ?? 0) + 1;
      return m;
    }, {}),
  };
};

const s = {
  forcedNet: summarize(forcedNet),
  bufferNet: summarize(bufferNet),
  forcedGross: summarize(forcedGross),
  bufferGross: summarize(bufferGross),
};
const deltas = {
  turnoverPctPoint: round(s.forcedNet.avgDailyTurnoverPct - s.bufferNet.avgDailyTurnoverPct, 2),
  tradeCountDelta: s.forcedNet.totalTrades - s.bufferNet.totalTrades,
  netReturnPctPoint: round(s.forcedNet.totalReturnPct - s.bufferNet.totalReturnPct, 2),
  grossReturnPctPoint: round(s.forcedGross.totalReturnPct - s.bufferGross.totalReturnPct, 2),
  costDragForced: round(s.forcedGross.finalCapital - s.forcedNet.finalCapital, 2),
  costDragBuffer: round(s.bufferGross.finalCapital - s.bufferNet.finalCapital, 2),
};
deltas.costDragSaved = round(deltas.costDragForced - deltas.costDragBuffer, 2);

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    purpose: 'v0.9.63 LambdaRank 高换手修复：缓冲带 + minHoldDays 成本对照（机制隔离，非收益承诺）',
    mode: 'dry-run', productionConfigChanged: false, databaseWrites: 0,
    db: path.basename(DB), poolLoaded: pool.length,
    range: RANGE, tradingDays: dates.length,
    effectiveScoreDays: effectiveDates.length, modelHash,
    topN: TOP_N, bufferPct: BUFFER_PCT, minHoldDays: MIN_HOLD_DAYS, holdDays: HOLD_DAYS,
  },
  anchors,
  runtime: { planCalls, minHoldRuns },
  config: { baseOpts: BASE_OPTS, zeroCostOpts: ZERO_COST },
  plans: {
    days: planLog.length,
    forcedFullSellDays: [...sellPlanA.values()].filter((v) => v.size > 0).length,
    bufferSellDays: [...sellPlanB.values()].filter((v) => v.size > 0).length,
    planReplacements: planLog.reduce((a, p) => a + (p.replacements ?? 0), 0),
    globalFallbacks: planLog.reduce((a, p) => a + (p.globalFallbacks ?? 0), 0),
    industryUnknownSkips: planLog.reduce((a, p) => a + (p.industryUnknown ?? 0), 0),
    minHoldLocked: planLog.reduce((a, p) => a + (p.minHoldLocked ?? 0), 0),
    sample: planLog.slice(0, 5),
  },
  runs: s,
  deltas,
  honestNotes: [
    'A 是旧归因口径的模拟：每日先卖出全部持仓、再按当日 LambdaRank 分买回 Top30；生产回测并不存在这种全量强卖',
    'B 的 sell/buy 由 planReplacement 在调仓日决定；影子组合假设计划买入全部成交，实际受 T+1/涨跌停/现金/容量约束会分叉',
    '行业来自 financial_factors 的 PIT BOARD_NAME（notice_date < T），不用 sector_members 当前快照，避免前视偏差',
    '零成本口径仅用于隔离成本变量，不可实盘复现，不用于任何收益宣称',
    'minHoldDays 是下限：生效期间只允许止损/末根/区间末根/退市强平出场，止盈/超时/自定义卖出都被推迟',
    '本实验只证明换手与成本的变化，不证明收益改善；净差里含毛差（每日强换本身的路径/噪声），不能把全部净值差归因为成本',
    '单池单区间无统计显著性，不切换任何生产开关',
    '全程 paper / 离线研究，不接真实资金，不构成投资建议',
  ],
};

const outPath = path.join(OUT, 'lambdarank_buffer_report.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({
  anchors, runtime: report.runtime, plans: report.plans,
  runs: s, deltas, outPath: path.relative(ROOT, outPath).replace(/\\/g, '/'),
}, null, 2));
