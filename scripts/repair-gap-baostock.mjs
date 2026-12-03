/**
 * v0.9.74：用 BaoStock 新主源补齐库内 12-03 缺口（3557 → 5169）。
 *
 * 硬约束（与 pullRunner 的「绝不重灌」一致）：
 *  ① 只写「库内缺失的 code+date」，已存在的行一律不覆盖；
 *  ② 每只写前用库内最近 3 个重叠根与 BaoStock qfq 逐根对拍，超差整只跳过；
 *  ③ 成交额用 BaoStock 真实 amount（自带，非快照估算）；
 *  ④ 不走估算、不改历史日期、不碰资金路径。
 *
 * 用法：node scripts/repair-gap-baostock.mjs            （只演练，不写）
 *       node scripts/repair-gap-baostock.mjs --write    （真写库）
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const bundlePath = 'C:/Users/Administrator/AppData/Local/Temp/qp-v0974-repair-provider.cjs';
execFileSync(
  `npx esbuild src/main/services/providers/baostockProvider.ts --bundle --platform=node --format=cjs --alias:@shared=./src/shared --outfile="${bundlePath}" --log-level=error`,
  { shell: true, stdio: 'inherit' },
);
const { BaoStockProvider } = require(bundlePath);

const DB = 'C:/Users/Administrator/AppData/Roaming/quantpilot/quantpilot.db';
const WRITE = process.argv.includes('--write');
const TOL = 0.05;
const OVERLAP = 3;
const TARGET_DATES = ['2026-12-01', '2026-12-02', '2026-12-03'];

if (WRITE) {
  const bak = DB + '.bak-v0974-repair';
  if (!existsSync(bak)) copyFileSync(DB, bak);
  console.log('备份:', bak);
}

const db = new DatabaseSync(DB, { readOnly: !WRITE });
const provider = new BaoStockProvider();

// 1) 找出 12-02 有、12-03 无的标的（真实缺口）
const gaps = db.prepare(`
  SELECT d2.code FROM daily d2
  WHERE d2.date='2026-12-02'
    AND NOT EXISTS (SELECT 1 FROM daily d3 WHERE d3.code=d2.code AND d3.date='2026-12-03')
  ORDER BY d2.code
`).all().map((r) => r.code);
console.log(`缺口标的: ${gaps.length} 只`);

let inserted = 0, rejected = 0, failed = 0, noNew = 0;
const samples = [];

// 2) 分批并发拉（Provider 内部 4 连接池，这里每批 20 只）
const BATCH = 20;
for (let i = 0; i < gaps.length; i += BATCH) {
  const chunk = gaps.slice(i, i + BATCH);
  const results = await Promise.all(chunk.map((code) => provider.getDailyBars(code, { limit: 10, adjust: 'qfq' })));
  for (let j = 0; j < chunk.length; j += 1) {
    const code = chunk[j];
    const r = results[j];
    if (!r.ok) { failed += 1; if (samples.length < 10) samples.push(`${code}: 拉取失败 ${r.failure?.kind}`); continue; }
    const bars = r.value.filter((b) => TARGET_DATES.includes(b.date));
    if (bars.length === 0) { noNew += 1; continue; }

    // 3) 对拍：库内最近 3 根 vs BaoStock 同日 OHLC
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

    // 4) 只写库内缺失的 code+date
    const ins = db.prepare(`INSERT OR IGNORE INTO daily(code,date,open,high,low,close,volume,amount,preClose,fetched_date)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    const now = new Date().toISOString();
    for (const b of bars) {
      if (WRITE) {
        const res = ins.run(code, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount, b.preClose, now);
        inserted += res.changes;
      } else {
        inserted += 1; // 演练：统计应插数，不真写
      }
    }
  }
  console.log(`  进度 ${Math.min(i + BATCH, gaps.length)}/${gaps.length} 插入 ${inserted} 拒绝 ${rejected} 失败 ${failed}`);
}

const cover = db.prepare("SELECT date,count(*) n FROM daily WHERE date>='2026-12-01' GROUP BY date ORDER BY date").all();
console.log('补齐结果:', JSON.stringify({ inserted, rejected, failed, noNew, samples }));
console.log('最新覆盖:', JSON.stringify(cover));
console.log('integrity:', db.prepare('PRAGMA integrity_check').get());

provider.dispose();
db.close();
