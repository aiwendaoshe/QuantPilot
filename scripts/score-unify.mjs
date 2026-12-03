#!/usr/bin/env node
/**
 * v0.9.62 · 榜单专属分回灌回测：口径统一对照（只读生产库，不改任何表）
 *
 * 用法: npm run score:unify
 * 前置: npm 脚本先用 esbuild 编译当前源码 → 杜绝预编译旧产物造成假绿。
 *
 * ★ 唯一变量：topN 的排序键。
 *   legacy   = 7 因子 rankScoreOf（v0.9.48 基线，生产默认）
 *   strategy = v0.9.61 榜单专属分 strategyScoreOf（按各策略自己的维度打分）
 *   同一 pool / range / schedule / 成本模型 / 持仓上限 / 成交口径，逐项一致。
 *
 * ★ 三道防造绿闸门：
 *   ① 源码锚点：确认 rankScoreMode 真被 backtest 用到（能力建好≠用上）；
 *   ② 开关关闭对照：不传 rankScoreMode 与显式 legacy 必须逐字段相同；
 *   ③ 未来函数探针：annotate 收到的 bars 右界必须 <= 决策日。
 *
 * ★ 全程 paper / 离线研究，不接真实资金，不构成投资建议。
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const OUT = path.resolve(ROOT, '_smoke/out-score-unify');
fs.mkdirSync(OUT, { recursive: true });
const B = require(path.join(OUT, 'entry-score-unify.cjs'));

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const POOL_SIZE = Number(process.env.POOL_SIZE || 300);
const START = process.env.BT_START || '2025-01-01';
const END = process.env.BT_END || '2025-12-31';
const MAX_POSITIONS = Number(process.env.MAX_POSITIONS || 5);
const HOLD_DAYS = Number(process.env.HOLD_DAYS || 20);
const ONLY = (process.env.STRATEGIES || '').split(',').map((s) => s.trim()).filter(Boolean);
const SEED = process.env.SEED ? Number(process.env.SEED) : undefined;

// ------------------------------------------------------- 0) 源码锚点（防「能力建好没用上」）
const btSrc = fs.readFileSync(path.join(ROOT, 'strategy/backtest.ts'), 'utf8');
const typeSrc = fs.readFileSync(path.join(ROOT, 'src/shared/types/backtest.ts'), 'utf8');
const anchors = {
  optionDeclared: /rankScoreMode\?: 'legacy' \| 'strategy'/.test(typeSrc),
  modeReadInBacktest: /options\.rankScoreMode === 'strategy'/.test(btSrc),
  annotateUsesTruncatedBars: /annotateStrategyScore\(sig, bars\)/.test(btSrc),
  rankingKeySwitched: /rankScore: strategyRank \? strategyScoreOf : rankScoreOf/.test(btSrc),
};
for (const [k, v] of Object.entries(anchors)) {
  if (!v) throw new Error(`源码锚点缺失：${k} —— 对照实验无效，先修链路`);
}

// ------------------------------------------------------------- 1) 生产库只读 + 取池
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
const loaded = B.loadBacktestPoolAt(shim, POOL_SIZE, {
  asOf: START, endDate: END, ...(SEED === undefined ? {} : { seed: SEED }),
});
const pool = loaded.pool;
db.close();
const dates = [...new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))]
  .sort().filter((d) => d >= START && d <= END);
if (!dates.length) throw new Error('区间内无交易日，检查 BT_START / BT_END');

// ------------------------------------------------------------- 2) 成本与回测公共入参
const BASE_OPTS = {
  initialCapital: 100_000, commissionRate: 0.00025, stampTaxRate: 0.001, minCommission: 5,
  slippage: 0.001, stopLossPct: 0.05, takeProfitPct: 0, tPlusOne: true,
  holdDays: HOLD_DAYS, respectLimitUpDown: true, selectionMode: 'topN',
  positionPct: 1 / MAX_POSITIONS, maxPositions: MAX_POSITIONS, maxVolumePct: 0.05,
};
const ZERO_COST = {
  ...BASE_OPTS,
  commissionRate: 0, stampTaxRate: 0, minCommission: 0, slippage: 0, impactCoef: 0,
};
const RANGE = { startDate: START, endDate: END };

const SPECS = [
  { key: 'maBullish', label: '均线多头（趋势）', Ctor: B.MaBullish },
  { key: 'limitUpReversal', label: '断板反包（反转）', Ctor: B.LimitUpReversal },
  { key: 'turtleBreakout', label: '海龟突破（突破）', Ctor: B.TurtleBreakout },
  { key: 'uptrendLimitDown', label: '上升跌停反包（反包）', Ctor: B.UptrendLimitDown },
].filter((s) => !ONLY.length || ONLY.includes(s.key));

const round = (x, n = 4) => (Number.isFinite(x) ? +x.toFixed(n) : null);
const summarize = (r) => ({
  finalCapital: round(r.finalCapital, 2),
  totalReturnPct: round((r.finalCapital / r.initialCapital - 1) * 100, 2),
  totalTrades: r.totalTrades,
  winRate: round(r.winRate),
  profitFactor: round(r.profitFactor),
  maxDrawdown: round(r.maxDrawdown),
  sharpe: round(r.sharpe),
  signalsGenerated: r.signalsGenerated,
  unfillableBuys: r.unfillableBuys,
  blockedSells: r.blockedSells,
  trades: r.trades.map((t) => ({ code: t.code, entryDate: t.entryDate, pnlPct: round(t.pnlPct) })),
});

const coreEquals = (a, b) => (
  a.finalCapital === b.finalCapital && a.totalTrades === b.totalTrades
  && a.signalsGenerated === b.signalsGenerated && a.winRate === b.winRate
  && a.maxDrawdown === b.maxDrawdown
);
const overlapOf = (a, b) => {
  const key = (t) => `${t.code}|${t.entryDate}`;
  const setB = new Set(b.trades.map(key));
  const shared = a.trades.filter((t) => setB.has(key(t))).length;
  const union = new Set([...a.trades, ...b.trades].map(key)).size;
  return { shared, union, jaccard: union ? round(shared / union) : 0 };
};

const report = {
  meta: {
    generatedAt: new Date().toISOString(), db: DB, poolSize: pool.length,
    requestedPool: POOL_SIZE, seed: SEED ?? B.DEFAULT_POOL_SEED,
    range: RANGE, tradingDays: dates.length,
    maxPositions: MAX_POSITIONS, holdDays: HOLD_DAYS,
    note: '退市样本保底配额是有意过采样，净值不可与全市场自然频率直接比',
  },
  anchors,
  strategies: [],
};

// ------------------------------------------------- 3) 候选级探针 + 4 次真跑回测
for (const spec of SPECS) {
  const t0 = Date.now();
  const inst = new spec.Ctor();

  // 3a) 纯候选探针：同一 strategy 实例、heldCodes=[]，分别按两把尺子选 topN
  let calls = 0;
  let futureLeak = 0;
  let maxBarsDate = '';
  let hitDays = 0;
  let totalHits = 0;
  let daysSetDiff = 0;
  let probeHitsMismatch = 0;
  let legacyStrategyScoreSum = 0;
  let strategyStrategyScoreSum = 0;
  for (const d of dates) {
    const hits = [];
    const probe = {
      generateSignal(bars, meta) {
        calls += 1;
        const last = bars[bars.length - 1]?.date ?? '';
        if (last > maxBarsDate) maxBarsDate = last;
        if (last > d) futureLeak += 1;
        const sig = inst.generateSignal(bars, meta);
        if (sig) {
          B.annotateStrategyScore(sig, bars);
          hits.push({
            code: sig.code,
            legacy: B.rankScoreOf(sig),
            strategy: B.strategyScoreOf(sig),
          });
        }
        return sig;
      },
    };
    const gen = B.generate_signals({
      date: d, universe: pool, strategy: probe, heldCodes: [],
      selectionMode: 'topN', maxPositions: MAX_POSITIONS,
    });
    // 候选层不变量：generate_signals 报的 hits 必须等于探针捕获的命中数（heldCodes 恒定为空）
    if (gen.hits !== hits.length) probeHitsMismatch += 1;
    if (!hits.length) continue;
    hitDays += 1;
    totalHits += hits.length;
    const top = (key) => hits.slice().sort((a, b) => b[key] - a[key] || a.code.localeCompare(b.code))
      .slice(0, MAX_POSITIONS);
    const l = top('legacy');
    const s = top('strategy');
    if (l.map((x) => x.code).join() !== s.map((x) => x.code).join()) daysSetDiff += 1;
    legacyStrategyScoreSum += l.reduce((acc, x) => acc + x.strategy, 0);
    strategyStrategyScoreSum += s.reduce((acc, x) => acc + x.strategy, 0);
  }
  if (futureLeak > 0) throw new Error(`${spec.key} 出现未来函数：${futureLeak} 次 bars 右界 > 决策日`);

  const run = (opts, mode) => {
    const s = new spec.Ctor();
    const o = mode === undefined ? { ...opts } : { ...opts, rankScoreMode: mode };
    return B.runBacktest(s, pool, o, RANGE);
  };
  const legacyNet = summarize(run(BASE_OPTS, 'legacy'));
  const strategyNet = summarize(run(BASE_OPTS, 'strategy'));
  const legacyGross = summarize(run(ZERO_COST, 'legacy'));
  const strategyGross = summarize(run(ZERO_COST, 'strategy'));
  // 开关关闭对照：不传字段必须与显式 legacy 逐字段一致（防「开关悄悄改了别的」）
  const omitted = summarize(run(BASE_OPTS, undefined));

  const inv = {
    // ★ 实测纠正假设：回测的 signalsGenerated 不能跨口径直接比 —— 两口径交易集分叉后
    //   现金/持仓状态不同，某些日期不再调用信号生成，命中数自然不同。
    //   真正同口径的「命中判定不受排序键影响」只能在候选层（heldCodes=[]）验。
    probeHitsConsistent: probeHitsMismatch === 0,
    backtestHitsDelta: strategyNet.signalsGenerated - legacyNet.signalsGenerated,
    omittedEqualsLegacy: coreEquals(omitted, legacyNet),
    legacyCostDrag: round(legacyGross.finalCapital - legacyNet.finalCapital, 2),
    strategyCostDrag: round(strategyGross.finalCapital - strategyNet.finalCapital, 2),
  };
  if (!inv.probeHitsConsistent) throw new Error(`${spec.key} 候选层命中数与探针不符 → 对照失效`);
  if (!inv.omittedEqualsLegacy) throw new Error(`${spec.key} 开关关闭竟改变结果 → 生产路径被污染`);

  report.strategies.push({
    key: spec.key, label: spec.label,
    probe: {
      signalCalls: calls, hitDays, totalHits, maxBarsDate, futureLeak, probeHitsMismatch,
      daysSetDiff, hitDaysPct: hitDays ? round(daysSetDiff / hitDays) : 0,
      avgStrategyScoreOfLegacyTop: hitDays ? round(legacyStrategyScoreSum / (hitDays * Math.min(MAX_POSITIONS, totalHits / Math.max(1, hitDays))), 2) : 0,
      avgStrategyScoreOfStrategyTop: hitDays ? round(strategyStrategyScoreSum / (hitDays * Math.min(MAX_POSITIONS, totalHits / Math.max(1, hitDays))), 2) : 0,
    },
    runs: { legacyNet, strategyNet, legacyGross, strategyGross },
    overlap: overlapOf(legacyNet, strategyNet),
    invariants: inv,
    netDeltaPct: round(strategyNet.finalCapital - legacyNet.finalCapital, 2),
    ms: Date.now() - t0,
  });
  process.stdout.write(
    `[${spec.key}] 候选命中 ${totalHits}（探针一致=${inv.probeHitsConsistent}）· 回测命中差 ${inv.backtestHitsDelta} · `
    + `选中集不同 ${daysSetDiff}/${hitDays} 天 · 净末值 ${legacyNet.finalCapital} → ${strategyNet.finalCapital} `
    + `(${report.strategies.at(-1).netDeltaPct >= 0 ? '+' : ''}${report.strategies.at(-1).netDeltaPct}) · `
    + `${Date.now() - t0}ms\n`,
  );
}

// ------------------------------------------------------------------- 4) 结论（不自动切换）
const improved = report.strategies.filter((s) => s.netDeltaPct > 0).length;
const worse = report.strategies.filter((s) => s.netDeltaPct < 0).length;
const flat = report.strategies.filter((s) => s.netDeltaPct === 0).length;
report.verdict = {
  improved,
  worse,
  flat,
  singlePath: true,
  switchProduction: false,
  reason: '单池、单区间、单路径的净值差不足以证明统计显著；成本与成交模型相同但交易集不同，收益差既可能来自排序改善也可能来自路径噪声。',
  nextStep: '若要切换，需做多种子 + 多年份 + walk-forward，并按 v0.9.57 成本 Bonferroni 口径复核。',
};

const file = `score_unify_s${report.meta.seed}_${START}_${END}.json`;
fs.writeFileSync(path.join(OUT, file), JSON.stringify(report, null, 2));
console.log('============================================================');
console.log(`锚点 ${Object.values(anchors).filter(Boolean).length}/${Object.keys(anchors).length} · `
  + `策略 ${report.strategies.length} · 净末值改善 ${improved} / 变差 ${worse} / 不变 ${flat}`);
console.log('结论：不自动切换生产口径（单路径对照，无统计显著性）');
console.log(`报告：${path.join(OUT, file)}`);
