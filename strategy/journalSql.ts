/**
 * 信号日志复盘的 SQL 单一真源（v0.9.32）
 *
 * ⚠️ 为什么单独抽一个文件：v0.9.32 把「窗口长度敏感度」下放到 Worker 线程计算，
 * 而主进程（better-sqlite3）、Worker（better-sqlite3）、离线验证脚本（node:sqlite）
 * 三方都要查同样的「交易日历 / 冻结记录 / 起止收盘 / 等权基准」。
 * 若各写一份 SQL，哪怕差一个 WHERE 条件，事后复盘口径就会悄悄漂移 —— 比慢更危险。
 * 因此所有查库 SQL 在这里只定义一次，dataService 与 journalFacts 一律引用本文件常量。
 *
 * 纯常量、零 import、零 electron 依赖，可被任意线程 / 运行时加载。
 */

/** 全市场交易日历（升序、去重）。GROUP BY date 走 idx_daily_date */
export const SQL_TRADING_DAYS =
  'SELECT date FROM daily GROUP BY date ORDER BY date ASC';

/** 全部冻结记录（as_of 降序 → 评分降序）。SQL 别名直接对齐 JournalEntry 字段名 */
export const SQL_JOURNALS =
  `SELECT id, captured_at AS capturedAt, as_of AS asOf, source, code, name,
          strategy_id AS strategyId, signal_type AS signalType, score, price, reason
     FROM signal_journal ORDER BY as_of DESC, score DESC, id ASC`;

/** 收益起点：库内 ≤asOf 的最后一根收盘（停牌/非交易日自动容错）。params: [code, asOf] */
export const SQL_BASE_PRICE =
  'SELECT close FROM daily WHERE code=? AND date<=? ORDER BY date DESC LIMIT 1';

/** 收益终点：窗口 (asOf, endDate] 内该股最后一根收盘。params: [code, asOf, endDate] */
export const SQL_END_PRICE =
  'SELECT close FROM daily WHERE code=? AND date>? AND date<=? ORDER BY date DESC LIMIT 1';

/**
 * 同期全市场等权收益：逐只取 asOf 收盘 → 窗口内最后一根收盘，等权平均。
 * 用 CTE 先算每只的终点日，再用 PK(code,date) 精确 join 起止两根，
 * 避免「JOIN daily b ON code」把 388 万行全展开；与个股口径完全对齐（同一终点交易日）。
 * params: [asOf, endDate, asOf]
 */
export const SQL_BENCHMARK =
  `WITH ends AS (
     SELECT code, MAX(date) AS end_date
       FROM daily WHERE date > ? AND date <= ? GROUP BY code
   )
   SELECT AVG((b.close - a.close) / a.close) AS r
     FROM daily a
     JOIN ends e ON e.code = a.code
     JOIN daily b ON b.code = a.code AND b.date = e.end_date
    WHERE a.date = ? AND a.close > 0 AND b.close > 0`;
