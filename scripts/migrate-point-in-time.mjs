#!/usr/bin/env node
/**
 * v0.9.62 · 时点一致性元数据迁移（幂等）
 *
 * 给 daily 表加 fetched_date 列 + 两个触发器：
 *  ① 新行写入时记录拉取日；
 *  ② 价格/成交量被 UPDATE 时重新打标 —— 谁改写了历史，一眼可见。
 *
 * ★ 默认 dry-run；必须显式 --apply 才动库。
 * ★ --apply 前强制整库备份（fs.copyFileSync），备份失败立即中止。
 * ★ legacy 行 fetched_date 留空：迁移时无法知道真实拉取日，**不伪造**、不回填。
 * ★ 只加列/触发器，不改任何一行 OHLCV；不接真实资金，不构成投资建议。
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const APPLY = process.argv.includes('--apply');

const ADD_COLUMN = `ALTER TABLE daily ADD COLUMN fetched_date TEXT NOT NULL DEFAULT ''`;
const TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS daily_fetched_insert
   AFTER INSERT ON daily
   BEGIN
     UPDATE daily SET fetched_date = date('now')
     WHERE rowid = NEW.rowid AND (fetched_date IS NULL OR fetched_date = '');
   END`,
  `CREATE TRIGGER IF NOT EXISTS daily_price_rewrite_stamp
   AFTER UPDATE OF open, high, low, close, volume, preClose ON daily
   BEGIN
     UPDATE daily SET fetched_date = date('now') WHERE rowid = NEW.rowid;
   END`,
];

console.log(`目标库：${DB}`);
console.log(`模式：${APPLY ? 'APPLY（会先备份）' : 'DRY-RUN（只读）'}`);
if (!fs.existsSync(DB)) throw new Error('库文件不存在');

const db = new DatabaseSync(DB, { readOnly: !APPLY });
const cols = db.prepare('PRAGMA table_info(daily)').all().map((r) => r.name);
const hasCol = cols.includes('fetched_date');
const triggers = db.prepare(
  "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='daily'",
).all().map((r) => r.name);
console.log(`daily 列数 ${cols.length}；fetched_date ${hasCol ? '已存在' : '缺失'}`);
console.log(`现有触发器：${triggers.join(', ') || '无'}`);
db.close();

if (!APPLY) {
  console.log('\n将执行：');
  if (!hasCol) console.log(`  ${ADD_COLUMN}`);
  for (const t of TRIGGERS) console.log(`  ${t.split('\n')[0].trim()} ...`);
  console.log('\n确认后加 --apply 重跑（会先整库备份）。');
  process.exit(0);
}

// ------------------------------------------------------- 备份 → 迁移 → 验证
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backup = `${DB}.bak-${stamp}`;
console.log(`\n备份到：${backup}`);
fs.copyFileSync(DB, backup);
const bs = fs.statSync(backup).size;
console.log(`备份大小 ${bs} B`);
if (bs === 0) throw new Error('备份为空，拒绝继续');

const w = new DatabaseSync(DB);
try {
  if (!hasCol) w.exec(ADD_COLUMN);
  for (const t of TRIGGERS) w.exec(t);
  const after = w.prepare('PRAGMA table_info(daily)').all().map((r) => r.name);
  const afterTrig = w.prepare(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='daily'",
  ).all().map((r) => r.name);
  const stamped = w.prepare(
    "SELECT COUNT(*) AS n FROM daily WHERE fetched_date <> ''",
  ).get().n;
  console.log(`\n迁移后列数 ${after.length}；触发器 ${afterTrig.join(', ')}`);
  console.log(`legacy 行带拉取日标记：${stamped}（应为 0 —— 不伪造历史）`);
  if (!after.includes('fetched_date')) throw new Error('列迁移失败');
  for (const t of ['daily_fetched_insert', 'daily_price_rewrite_stamp']) {
    if (!afterTrig.includes(t)) throw new Error(`触发器缺失：${t}`);
  }
  if (stamped !== 0) throw new Error('legacy 行被误打标');
} finally {
  w.close();
}
console.log('\n完成。备份保留，确认无误后再决定是否删除。');
