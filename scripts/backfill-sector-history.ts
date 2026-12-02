/**
 * 板块历史回填 CLI（v0.9.54）。
 *
 * 用法：npm run backfill:sector
 * 产出：sector_daily 表中 source='derived' 的带日期历史行。
 * ★ 自包含：不依赖被 gitignore 的 _smoke/，clone 后可直接运行；SQL 真源来自生产模块。
 *
 * ⚠️ 诚实边界：derived 用「当前成分快照 + 库内日 K」构造，成分归属变更无法还原。
 *    它是可复现的研究数据，不是 point-in-time 官方板块指数。真时序由 source='live'
 *    在每次板块刷新时逐日落库、从今往后积累。
 */
import { DatabaseSync } from 'node:sqlite';
import {
  SECTOR_DAILY_DDL,
  SQL_BACKFILL_DERIVED,
  SQL_UPSERT_SECTOR_DAILY,
  beijingTradingDay,
} from '../strategy/sectorHistory';

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';

function runBackfill(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 15000;');
    db.exec(SECTOR_DAILY_DDL);

    const snap = db.prepare('SELECT MAX(updated_at) AS t FROM sectors').get() as { t: string | null };
    if (!snap?.t) throw new Error('sectors 表为空：请先在应用内刷新板块，再执行回填');
    const asOf = beijingTradingDay(snap.t);

    const rows = db.prepare(SQL_BACKFILL_DERIVED).all(asOf) as {
      date: string; sectorId: string; changePct: number; amount: number; memberCount: number;
    }[];
    const createdAt = new Date().toISOString();
    const ins = db.prepare(SQL_UPSERT_SECTOR_DAILY);

    db.exec('BEGIN');
    try {
      for (const r of rows) {
        ins.run(r.date, r.sectorId, 'derived', r.changePct, r.amount, r.memberCount, asOf, createdAt);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    const stat = db.prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT sector_id) AS ns, MIN(date) AS dfrom, MAX(date) AS dto
         FROM sector_daily WHERE source='derived'`,
    ).get() as { n: number; ns: number; dfrom: string | null; dto: string | null };

    return { asOf, rows: rows.length, sectors: stat.ns, dateFrom: stat.dfrom, dateTo: stat.dto, source: 'derived' };
  } finally {
    db.close();
  }
}

console.log(JSON.stringify({ db: DB, ...runBackfill(DB) }, null, 2));
