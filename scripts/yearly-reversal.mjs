/**
 * 短期反转 · 年度独立区间回测对照（paper / 离线研究）
 *
 * ★ 不接真实资金、不下单、不做交易；只跑生产 runBacktest 真算历史，不构成投资建议。
 * ★ 不改生产库：DatabaseSync 只读打开；报告只写 _smoke/out-yearly/。
 * ★ 逐年只改回测区间（BacktestRange），策略/池/成本不变 —— 与 _smoke/audit-strategies.mjs 同范式。
 * ★ 2022 年个股数据为 0 → 如实输出「不可验证：库内无 2022 个股数据」，
 *   不做任何「如果 2022 赚钱」的臆测。
 *
 * 用法：
 *   node scripts/yearly-reversal.mjs                 # 全量（4 区间 × 新/旧口径）
 *   node scripts/yearly-reversal.mjs --probe          # 冒烟：池 10 只 / 仅 2026
 *   node scripts/yearly-reversal.mjs --control maBullish  # 追加一个对照策略（可选）
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, '_smoke/out-yearly');
fs.mkdirSync(OUT, { recursive: true });

// 把生产真源打成裸 node 可跑的 CJS（用本地 esbuild，不联网、不装包）。
const BUNDLE = path.join(OUT, 'entry-yearly-reversal.cjs');
const rel = path.relative(ROOT, BUNDLE).split(path.sep).join('/');
const bundle = spawnSync(process.execPath, [
  path.join(ROOT, 'node_modules/esbuild/bin/esbuild'),
  'scripts/entry-yearly-reversal.ts', '--bundle', '--platform=node', '--format=cjs',
  `--outfile=${rel}`,
], { cwd: ROOT, encoding: 'utf8' });
if (bundle.status !== 0) throw new Error(`esbuild 打包入口失败：${bundle.stderr}`);

const require = createRequire(import.meta.url);
const B = require(BUNDLE);

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const PROBE = process.argv.includes('--probe');
const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const CONTROL_ID = opt('control', '');
const POOL_SIZE = PROBE ? 10 : Math.max(1, Number(opt('pool', '120')) || 120);

const lines = [];
const say = (s = '') => { console.log(s); lines.push(String(s)); };
const pct = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? (n * 100).toFixed(d) + '%' : String(n));
const f2 = (n, d = 3) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(d) : String(n));

const db = new DatabaseSync(DB, { readOnly: true });
const shim = {
  prepare(sql) {
    const st = db.prepare(sql);
    return {
      all: (...p) => st.all(...p),
      get: (...p) => st.get(...p),
      run: (...p) => st.run(...p),
      iterate: (...p) => st.iterate(...p),
    };
  },
};
const bounds = B.tradingDateBounds(shim);

// 与 config/strategy.yaml cost 段 + 历史审计口径一致（保持参数不变）。
const OPTS = {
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
};

say('='.repeat(78));
say('短期反转 · 年度独立区间回测 | paper/离线研究，不接真实资金，不构成投资建议');
say(`库：${DB} | 数据区间 ${bounds.from} ~ ${bounds.to} | 池上限 ${POOL_SIZE}`);

/* ---------------- 2022 可验证性（只读 SQL，先于任何回测结论） ---------------- */
const y2022 = db.prepare(
  "SELECT COUNT(*) AS rows, COUNT(DISTINCT code) AS codes FROM daily WHERE date>=? AND date<?",
).get('2022-01-01', '2023-01-01');
const y2022Verdict = y2022.rows > 0
  ? `库内 2022 有 ${y2022.rows} 行 / ${y2022.codes} 只票（可验证）`
  : `不可验证：库内无 2022 个股数据（2022 年 daily 行数=${y2022.rows}、股票数=${y2022.codes}；库内最早交易日 ${bounds.from}）`;
say(`\n2022 结论：${y2022Verdict}`);
if (y2022.rows === 0) {
  say('  → 不输出任何「2022 年是否赚钱」的判断，也不做「如果 2022 赚钱」的臆测。');
}

/* ---------------- 年度区间（只改区间，其它不变） ---------------- */
const ALL_YEARS = [
  { label: '2023(Q4)', startDate: '2023-10-09', endDate: '2023-12-31' },
  { label: '2024', startDate: '2024-01-01', endDate: '2024-12-31' },
  { label: '2025', startDate: '2025-01-01', endDate: '2025-12-31' },
  { label: '2026', startDate: '2026-01-01', endDate: bounds.to },
];
const YEARS = PROBE ? [ALL_YEARS[3]] : ALL_YEARS;

const tPool = Date.now();
const loaded = B.loadBacktestPoolAt(shim, POOL_SIZE, {
  asOf: bounds.from,
  endDate: bounds.to,
});
const pool = loaded.pool;
const bars = pool.reduce((a, s) => a + s.bars.length, 0);
say(`\n取池 ${pool.length} 只 / ${bars} 根 bar / ${Date.now() - tPool}ms`);
say(`池口径：${loaded.info?.note || '区间全景'}`);

/* ---------------- 新/旧口径对照（配置开关，不改策略源码） ---------------- */
const base = new B.ShortTermReversal();
const defaultParams = { ...base.meta.defaultParams };
const src = fs.readFileSync(path.join(ROOT, 'strategy/ShortTermReversal.ts'), 'utf8');
const volKeys = Object.keys(defaultParams).filter((k) => /vol|amount/i.test(k));

// 旧口径：用 params 关掉放量倍数与成交额门槛（复刻「量能过滤之前」的判定）。
const legacyParams = { ...defaultParams, volMult: 1, minAmount: 0 };
for (const k of Object.keys(defaultParams)) {
  if (k !== 'volMult' && /vol/i.test(k) && /mult|factor|ratio/i.test(k)) legacyParams[k] = 1;
  if (k !== 'minAmount' && /amount/i.test(k) && /^min/i.test(k)) legacyParams[k] = 0;
}
const legacy = new B.ShortTermReversal({ enabled: false, params: legacyParams });

let comparabilityNote;
if (!volKeys.length) {
  comparabilityNote = '当前 ShortTermReversal 无 volMult/minAmount 量能过滤参数，旧口径=默认口径，不构成有效对照。';
} else if (/isAmountReliable\(/.test(src)) {
  comparabilityNote = '旧口径用 params volMult=1 / minAmount=0 关闭放量倍数与成交额门槛；'
    + '但 isAmountReliable 质检在策略源码内硬编码、无法用参数关闭，且 minAmount=0 超出 paramSchema 声明下限（5e7）。'
    + '因此这是【近似旧口径】，不是严格旧口径：含 amount=0（源未提供）的标的仍会被硬编码质检剔除，'
    + '不可把新旧差异全部归因于量能过滤。';
} else {
  comparabilityNote = '旧口径用 params volMult=1 / minAmount=0 关闭量能过滤，可作为对照。';
}
say(`\n口径对照：${comparabilityNote}`);

const VARIANTS = [
  { key: 'default', label: '新口径（当前默认参数）', strategy: base, params: defaultParams },
  { key: 'legacy', label: '旧口径（volMult=1/minAmount=0，近似）', strategy: legacy, params: legacyParams },
];
if (CONTROL_ID) {
  const control = B.allStrategies().find((s) => s.id === CONTROL_ID);
  if (!control) throw new Error(`--control ${CONTROL_ID} 不在 allStrategies() 中`);
  VARIANTS.push({ key: 'control', label: `对照策略 ${CONTROL_ID}`, strategy: control, params: control.meta.defaultParams });
}

/* ---------------- 逐年真跑 ---------------- */
const report = {
  generatedAt: new Date().toISOString(),
  mode: 'paper-offline',
  note: 'paper/离线研究：不接真实资金、不下单，不构成投资建议。',
  db: DB,
  dataBounds: bounds,
  probe: PROBE,
  pool: { size: pool.length, bars, info: loaded.info },
  y2022: {
    rows: y2022.rows,
    codes: y2022.codes,
    verdict: y2022Verdict,
    reason: y2022.rows === 0
      ? '生产库 daily 覆盖始于 2023-10-09，2022 年 0 行 / 0 只票；无法验证个股策略 2022 年表现。'
      : '库内 2022 有个股数据。',
  },
  years: YEARS,
  backtestOptions: OPTS,
  comparabilityNote,
  variants: [],
};

for (const v of VARIANTS) {
  const row = { key: v.key, label: v.label, params: v.params, years: {} };
  for (const y of YEARS) {
    const t = Date.now();
    const r = B.runBacktest(v.strategy, pool, OPTS, {
      startDate: y.startDate,
      endDate: y.endDate,
    });
    row.years[y.label] = {
      netReturn: r.finalCapital / r.initialCapital - 1,
      trades: r.totalTrades,
      winRate: r.winRate,
      maxDrawdown: r.maxDrawdown,
      sharpe: r.sharpe,
      signals: r.signalsGenerated,
      days: r.equityCurve.length,
      range: [r.startDate, r.endDate],
      ms: Date.now() - t,
    };
    const s = row.years[y.label];
    say(`  ${v.label} ${y.label}：净收益=${pct(s.netReturn)} 交易=${s.trades} 胜率=${pct(s.winRate)} `
      + `最大回撤=${pct(s.maxDrawdown)} 信号=${s.signals} 天数=${s.days} (${s.ms}ms)`);
  }
  report.variants.push(row);
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(OUT, 'report.txt'), lines.join('\n') + '\n');
}

say('\n' + '='.repeat(78));
say(`结论：${y2022Verdict}`);
say('报告：_smoke/out-yearly/report.json + report.txt（paper/离线研究，不构成投资建议）');
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(OUT, 'report.txt'), lines.join('\n') + '\n');
db.close();
