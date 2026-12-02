/**
 * v0.9.56 · 把离线训练产物导入生产库 rank_scores 表（幂等、可审计）
 * 用法：npm run rank:import
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  RANK_SCORE_DDL, SQL_UPSERT_RANK_SCORE, SQL_LIST_RANK_SCORES,
} from '../strategy/rankScoreStore';

const ROOT = process.cwd();
const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const OUT = path.resolve(ROOT, '_smoke/out-rank');
const report = JSON.parse(fs.readFileSync(path.join(OUT, 'rank_report.json'), 'utf8'));
const rows = fs.readFileSync(path.join(OUT, 'rank_scores.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

const db = new DatabaseSync(DB);
db.exec(RANK_SCORE_DDL);
const asOf = report.split.trainTo;
const modelHash = report.model.modelHash;
const createdAt = new Date().toISOString();
const ins = db.prepare(SQL_UPSERT_RANK_SCORE);
db.exec('BEGIN');
try {
  for (const r of rows) ins.run(r.date, r.code, r.score, asOf, modelHash, 'lambdarank', createdAt);
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
}
const count = (db.prepare(SQL_LIST_RANK_SCORES).all(modelHash) as unknown[]).length;
db.close();
console.log(JSON.stringify({
  imported: rows.length, storedForHash: count, asOf, modelHash,
  table: 'rank_scores', db: path.basename(DB),
  note: '同一 (date, code, model_hash) 幂等覆盖；换模型会产生新哈希、旧分数保留可回溯',
}, null, 2));
