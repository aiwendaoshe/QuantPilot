/**
 * v0.9.63 全市场成交额回填的**分批编排器**（默认只读 / dry-run）。
 *
 * 设计原则：
 *  - `--stats` 纯 SQL 统计缺口，**不发任何网络请求**；
 *  - 每批只把 `--codes` 交给 python/akshare_amount_backfill.py，脚本本身幂等（只补 amount<=0 的行）；
 *  - 串行、限速、逐只提交；进度落盘，中断后重跑同一批会自动跳过已补标的；
 *  - **必须显式 --apply 才写库**，默认 dry-run；
 *  - 全程 paper/离线数据修复，不接真实资金，不构成投资建议。
 *
 * 用法：
 *   node scripts/amount-backfill-batches.mjs --stats
 *   node scripts/amount-backfill-batches.mjs --run --batch-index 0 --batch-size 120
 *   node scripts/amount-backfill-batches.mjs --run --batch-index 0 --batch-size 120 --apply
 */
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const PY = path.resolve(ROOT, 'python/.venv-akshare/Scripts/python.exe');
const FILLER = path.resolve(ROOT, 'python/akshare_amount_backfill.py');
const OUT = path.resolve(ROOT, '_smoke/out-amount-backfill');
const PROGRESS = path.join(OUT, 'progress.json');
fs.mkdirSync(OUT, { recursive: true });

const argv = process.argv.slice(2);
const has = (k) => argv.includes(k);
const val = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const db = new DatabaseSync(DB, { readOnly: true });

/** 只统计缺口，不联网 */
function stats() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM daily').get().n;
  const missing = db.prepare(
    'SELECT COUNT(*) AS n FROM daily WHERE amount IS NULL OR amount <= 0',
  ).get().n;
  const missingWithVolume = db.prepare(
    'SELECT COUNT(*) AS n FROM daily WHERE (amount IS NULL OR amount <= 0) AND volume > 0',
  ).get().n;
  const byYear = db.prepare(`
    SELECT substr(date,1,4) AS y, COUNT(*) AS n
    FROM daily WHERE amount IS NULL OR amount <= 0 GROUP BY 1 ORDER BY 1
  `).all();
  const codes = db.prepare(`
    SELECT d.code AS code, COUNT(*) AS gaps, MAX(d.date) AS lastGap
    FROM daily d WHERE d.amount IS NULL OR d.amount <= 0
    GROUP BY d.code ORDER BY gaps DESC
  `).all();
  const summary = {
    db: DB,
    generatedAt: new Date().toISOString(),
    totalRows: total,
    missingRows: missing,
    coveragePct: +(100 * (1 - missing / total)).toFixed(4),
    missingWithVolume,
    missingHaltedRows: missing - missingWithVolume,
    byYear,
    affectedCodes: codes.length,
    topCodes: codes.slice(0, 12),
    allCodes: codes.map((c) => c.code),
  };
  fs.writeFileSync(path.join(OUT, 'gap-stats.json'), JSON.stringify(summary, null, 2));
  console.log(`覆盖率 ${summary.coveragePct}%（缺失 ${missing} / 总 ${total}）`);
  console.log(`其中 ${missingWithVolume} 行有成交量（可补），${summary.missingHaltedRows} 行为停牌零成交（不应补）`);
  console.log(`受影响标的 ${codes.length} 只；按年：`);
  for (const y of byYear) console.log(`  ${y.y}: ${y.n}`);
  console.log(`统计：${path.join(OUT, 'gap-stats.json')}`);
  return summary;
}

if (has('--stats')) {
  stats();
  db.close();
  process.exit(0);
}

if (!has('--run')) {
  console.log('用法：--stats | --run --batch-index N --batch-size M [--apply] [--sleep 0.35]');
  db.close();
  process.exit(0);
}

const apply = has('--apply');
const idx = Number(val('--batch-index', '0'));
const size = Number(val('--batch-size', '120'));
const sleepS = val('--sleep', '0.35');
if (!Number.isInteger(idx) || idx < 0 || !Number.isInteger(size) || size <= 0) {
  throw new Error('batch-index 需为非负整数，batch-size 需为正整数');
}

const statsPath = path.join(OUT, 'gap-stats.json');
if (!fs.existsSync(statsPath)) stats();
const summary = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
const allCodes = summary.allCodes;
const offset = idx * size;
const batch = allCodes.slice(offset, offset + size);
if (!batch.length) {
  console.log(`批次 ${idx} 无标的（总 ${allCodes.length} 只）`);
  db.close();
  process.exit(0);
}

if (!fs.existsSync(PY)) throw new Error(`未找到隔离环境解释器：${PY}`);
if (!fs.existsSync(FILLER)) throw new Error(`未找到补全脚本：${FILLER}`);

const args = [
  FILLER,
  '--db', DB,
  '--codes', batch.join(','),
  '--sleep', sleepS,
  ...(apply ? ['--no-dry-run'] : ['--dry-run']),
];
console.log(`批次 ${idx}：标的 ${offset + 1}~${Math.min(offset + size, allCodes.length)} / ${allCodes.length}`);
console.log(`模式：${apply ? '真实写库（只补 amount）' : 'dry-run（不写库）'}`);
// ★ 关键：spawn 之前关闭编排器自己的只读连接。
//   否则父进程持有一个 SQLite 读连接、子进程又要写同一个库，可能撞上 "database is locked"。
db.close();
const t0 = Date.now();
const r = spawnSync(PY, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const elapsedS = +((Date.now() - t0) / 1000).toFixed(1);
const record = {
  batchIndex: idx,
  codes: batch,
  apply,
  elapsedS,
  exitCode: r.status,
  stdoutTail: (r.stdout || '').slice(-4000),
  stderrTail: (r.stderr || '').slice(-2000),
  at: new Date().toISOString(),
};

let progress = { batches: [] };
if (fs.existsSync(PROGRESS)) {
  try { progress = JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); } catch { /* 重建 */ }
}
progress.batches = (progress.batches || []).filter((b) => !(b.batchIndex === idx && b.apply === apply));
progress.batches.push(record);
progress.batches.sort((a, b) => a.batchIndex - b.batchIndex);
fs.writeFileSync(PROGRESS, JSON.stringify(progress, null, 2));

console.log((r.stdout || '').split('\n').slice(-16).join('\n'));
if (r.status !== 0) console.error((r.stderr || '').slice(-1200));
console.log(`耗时 ${elapsedS}s · 进度 ${path.join(PROGRESS)}`);
// db 已在 spawn 前关闭（避免占用写库连接），此处不再重复 close
process.exit(r.status === 0 ? 0 : 1);
