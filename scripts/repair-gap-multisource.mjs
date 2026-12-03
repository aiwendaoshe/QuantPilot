/**
 * v0.9.74：多源补齐库内 12-03 缺口（3557 → 5169）。
 *
 * 演示「多源自动轮主」：按 baostock → tickflow 顺序试，哪个源可用用哪个。
 * 被风控拉黑/熔断的源（登录返回 10001011）自动跳过，不硬扛、不假造数据。
 *
 * 硬约束：
 *  ① 只写库内缺失的 code+date，已有行一律不覆盖；
 *  ② 每只写前用库内最近 3 个重叠根与源 qfq 逐根对拍，超差整只跳过；
 *  ③ amount 用源返回的真实值（非估算）；
 *  ④ 不改历史、不碰资金路径。
 *
 * 用法：node scripts/repair-gap-multisource.mjs            （演练，不写）
 *       node scripts/repair-gap-multisource.mjs --write    （真写库）
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
function loadProvider(file, exportName, out) {
  execFileSync(
    `npx esbuild ${file} --bundle --platform=node --format=cjs --alias:@shared=./src/shared --outfile="${out}" --log-level=error`,
    { shell: true, stdio: 'inherit' },
  );
  return require(out)[exportName];
}
const BaoStockProvider = loadProvider(
  'src/main/services/providers/baostockProvider.ts', 'BaoStockProvider',
  'C:/Users/Administrator/AppData/Local/Temp/qp-v0974-bs.cjs',
);
const TickFlowProvider = loadProvider(
  'src/main/services/providers/tickflowProvider.ts', 'TickFlowProvider',
  'C:/Users/Administrator/AppData/Local/Temp/qp-v0974-tf.cjs',
);

const DB = 'C:/Users/Administrator/AppData/Roaming/quantpilot/quantpilot.db';
const WRITE = process.argv.includes('--write');
const TOL = 0.05;
const OVERLAP = 3;
const TARGET_DATES = new Set(['2026-12-01', '2026-12-02', '2026-12-03']);

if (WRITE) {
  const bak = DB + '.bak-v0974-repair';
  if (!existsSync(bak)) copyFileSync(DB, bak);
  console.log('备份:', bak);
}

const db = new DatabaseSync(DB, { readOnly: !WRITE });
const gaps = db.prepare(`
  SELECT d2.code FROM daily d2
  WHERE d2.date='2026-12-02'
    AND NOT EXISTS (SELECT 1 FROM daily d3 WHERE d3.code=d2.code AND d3.date='2026-12-03')
  ORDER BY d2.code
`).all().map((r) => r.code);
console.log(`缺口标的: ${gaps.length} 只`);

// 多源轮主：先探活，选一个可用源
const sources = [
  { name: 'baostock', p: new BaoStockProvider(), probe: 'sh.600000' },
  { name: 'tickflow', p: new TickFlowProvider(), probe: 'sh.600000' },
];
let active = null;
for (const s of sources) {
  try {
    // 8 秒硬超时：BaoStock 被封时登录握手会长时间挂起，不能拖垮整批
    const r = await Promise.race([
      s.p.getDailyBars(s.probe, { limit: 3, adjust: 'qfq' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('探活超时 8s')), 8000)),
    ]);
    console.log(`探活 ${s.name}: ${r.ok ? 'OK ' + r.value.length + ' 根' : 'FAIL ' + JSON.stringify(r.failure)}`);
    if (r.ok) { active = s; break; }
  } catch (e) { console.log(`探活 ${s.name}: EXCEPTION ${String(e)}`); }
  s.p.dispose();
}
if (!active) {
  console.log('没有可用源，放弃补齐（不假造数据）');
  db.close();
  process.exit(1);
}
console.log(`当前主源: ${active.name}`);

let inserted = 0, rejected = 0, failed = 0, noNew = 0;
const samples = [];
const BATCH = 12;
for (let i = 0; i < gaps.length; i += BATCH) {
  const chunk = gaps.slice(i, i + BATCH);
  const results = await Promise.all(chunk.map((code) => active.p.getDailyBars(code, { limit: 10, adjust: 'qfq' })));
  for (let j = 0; j < chunk.length; j += 1) {
    const code = chunk[j];
    const r = results[j];
    if (!r.ok) { failed += 1; if (samples.length < 10) samples.push(`${code}: 拉取失败 ${r.failure?.kind}`); continue; }
    const bars = r.value.filter((b) => TARGET_DATES.has(b.date));
    if (bars.length === 0) { noNew += 1; continue; }

    // 对拍门禁：库内最近 3 个重叠根 OHLC 逐根核对
    const dbBars = db.prepare('SELECT date,open,high,low,close FROM daily WHERE code=? ORDER BY date DESC LIMIT 6').all(code);
    const dbByDate = new Map(dbBars.map((b) => [b.date, b]));
    const common = bars.filter((b) => dbByDate.has(b.date)).slice(-OVERLAP);
    if (common.length === 0) { rejected += 1; if (samples.length < 10) samples.push(`${code}: 无重叠根`); continue; }
    let bad = '';
    for (const b of common) {
      const d = dbByDate.get(b.date);
      for (const k of ['open', 'high', 'low', 'close']) {
        if (Math.abs(Number(b[k]) - Number(d[k])) > TOL) { bad = `${b.date} ${k} 差异 ${Math.abs(b[k] - d[k]).toFixed(3)}`; break; }
      }
      if (bad) break;
    }
    if (bad) { rejected += 1; if (samples.length < 10) samples.push(`${code}: ${bad}`); continue; }

    const ins = db.prepare(`INSERT OR IGNORE INTO daily(code,date,open,high,low,close,volume,amount,preClose,fetched_date)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    const now = new Date().toISOString();
    for (const b of bars) {
      if (WRITE) {
        const res = ins.run(code, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount, b.preClose, now);
        inserted += res.changes;
      } else {
        inserted += 1;
      }
    }
  }
  console.log(`  进度 ${Math.min(i + BATCH, gaps.length)}/${gaps.length} 应插 ${inserted} 拒绝 ${rejected} 失败 ${failed}`);
}

const cover = db.prepare("SELECT date,count(*) n FROM daily WHERE date>='2026-12-01' GROUP BY date ORDER BY date").all();
console.log('补齐结果:', JSON.stringify({ source: active.name, inserted, rejected, failed, noNew, samples }));
console.log('最新覆盖:', JSON.stringify(cover));
console.log('integrity:', db.prepare('PRAGMA integrity_check').get());

sources.forEach((s) => s.p.dispose());
db.close();
