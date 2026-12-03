/**
 * 首板回调 A 阶段 · 20 交易日模拟盘计划评估（paper / 离线，不接真实资金）
 *
 * 同一池 / 同一成本 / 同一 5% 单票仓位 + 最多 3 只，只切换沪深300 MA20 顶层门禁，
 * 用生产 runBacktest（T+1 次日开盘成交）真跑最后 20 个交易日，输出净值曲线与开关对照。
 * 这不是纸面流水线实跑：paper_run 账户有状态，重跑要先重置已有 62 天记录，未获批准不擅自执行。
 *
 * 用法：node scripts/evaluate-firstboard-plan.mjs
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, '_smoke/out-firstboard-plan');
fs.mkdirSync(OUT, { recursive: true });
const BUNDLE = path.join(OUT, 'entry-bgc-validation.cjs');
const rel = path.relative(ROOT, BUNDLE).split(path.sep).join('/');
const bundle = spawnSync(process.execPath, [
  path.join(ROOT, 'node_modules/esbuild/bin/esbuild'),
  'scripts/entry-bgc-validation.ts', '--bundle', '--platform=node', '--format=cjs',
  `--outfile=${rel}`,
], { cwd: ROOT, encoding: 'utf8' });
if (bundle.status !== 0) throw new Error(`esbuild 打包失败：${bundle.stderr}`);
const B = createRequire(import.meta.url)(BUNDLE);

const DB = process.env.QUANTPILOT_DB || 'C:/Users/Administrator/AppData/Roaming/quantpilot/quantpilot.db';
const db = new DatabaseSync(DB, { readOnly: true });
const shim = {
  prepare(sql) {
    const st = db.prepare(sql);
    return { all: (...p) => st.all(...p), get: (...p) => st.get(...p), run: (...p) => st.run(...p), iterate: (...p) => st.iterate(...p) };
  },
};
const bounds = B.tradingDateBounds(shim);
const dates = db.prepare(
  "SELECT DISTINCT date FROM daily WHERE date<=? ORDER BY date DESC LIMIT 20",
).all(bounds.to).map((r) => r.date).sort();
const indexRows = db.prepare(
  "SELECT date, close FROM index_daily WHERE index_code='sh000300' ORDER BY date ASC",
).all();
const gate = B.makeIndexGate(indexRows, 20);
const pool = B.loadBacktestPoolAt(shim, Number(process.env.BGC_POOL || '300'), {
  asOf: bounds.from, endDate: bounds.to,
}).pool;

const withGate = new B.FirstBoardPullback();
withGate.setIndexGate(gate);
const withoutGate = new B.FirstBoardPullback({
  enabled: false, params: { ...withGate.meta.defaultParams, indexGateEnabled: 0 },
});

const OPTS = {
  initialCapital: 100_000,
  commissionRate: 0.00025, stampTaxRate: 0.001, minCommission: 5, slippage: 0.001,
  stopLossPct: 0.05, takeProfitPct: 0, tPlusOne: true, holdDays: 5,
  respectLimitUpDown: true, selectionMode: 'topN',
  // ★ A 阶段计划：单票 5%、最多 3 只
  positionPct: 0.05, maxPositions: 3,
  exitRule: B.firstBoardExitRule,
};
const RANGE = { startDate: dates[0], endDate: dates[dates.length - 1] };

const report = {
  generatedAt: new Date().toISOString(),
  mode: 'paper-offline-backtest',
  note: '不接真实资金；买入按信号次日开盘成交；与 paper_run 账户实跑不是同一条链路。',
  window: RANGE,
  positionPlan: { positionPct: 0.05, maxPositions: 3 },
  indexBasis: B.indexGateBasis(indexRows, RANGE.endDate, 20),
  poolSize: pool.length,
  variants: {},
};
for (const [key, strategy, label] of [
  ['gateOn', withGate, '沪深300 MA20 门禁开启（计划口径）'],
  ['gateOff', withoutGate, '门禁关闭（开关对照，不得作为推荐口径）'],
]) {
  const r = B.runBacktest(strategy, pool, OPTS, RANGE);
  report.variants[key] = {
    label,
    totalReturn: r.finalCapital / r.initialCapital - 1,
    sharpe: r.sharpe,
    maxDrawdown: r.maxDrawdown,
    trades: r.totalTrades,
    winRate: r.winRate,
    curve: r.equityCurve,
    tradesDetail: (r.trades ?? []).slice(0, 20),
  };
  console.log(`${label}: 收益=${((r.finalCapital / r.initialCapital - 1) * 100).toFixed(2)}% `
    + `夏普=${Number(r.sharpe).toFixed(3)} 回撤=${(r.maxDrawdown * 100).toFixed(2)}% `
    + `成交=${r.totalTrades}`);
}
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log('报告 →', path.join(OUT, 'report.json'));
db.close();
