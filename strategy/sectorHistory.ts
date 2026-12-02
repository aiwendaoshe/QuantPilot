/**
 * v0.9.54 板块历史时序：DDL / 回填 SQL / 只读纯函数。
 *
 * 设计铁律：
 *  1. 每一行必须有 date（交易日）、source（derived/live）、as_of（成分或快照日），可追溯。
 *  2. derived 用当前成分快照 + 库内日 K 构造，必须显式标注来源，禁止冒充 point-in-time 真值。
 *  3. 策略侧一律通过 strengthAt(..., signalDate, ...) 读取，内部强制 date < signalDate，
 *     从代码层面堵死「用当日板块涨幅选当日股票」的未来函数。
 *  4. 本文件不依赖 Electron / better-sqlite3 / node:sqlite，主进程与脚本可共用。
 */
import type {
  SectorDailyPoint,
  SectorDailyRow,
  SectorHistoryContext,
} from '../src/shared/types/sector';

/** sector_daily 表结构：主键含 source，保证 derived 与 live 两路并存互不覆盖 */
export const SECTOR_DAILY_DDL = `
CREATE TABLE IF NOT EXISTS sector_daily (
  date TEXT NOT NULL,
  sector_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('derived','live')),
  change_pct REAL NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  as_of TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (date, sector_id, source)
);
CREATE INDEX IF NOT EXISTS idx_sector_daily_date ON sector_daily(date);
CREATE INDEX IF NOT EXISTS idx_sector_daily_sector_date ON sector_daily(sector_id, date);
`;

/**
 * 回填 SQL：用当前成分快照 + daily 表构造板块每日等权收益。
 * - 只取当日有 K 线且 preClose>0 的成分（自动排除当时未上市/已退市/停牌的票）；
 * - 分母为该日有效成分数，避免「成分数突变」被误读为板块涨跌；
 * - 参数 1 = asOf（成分快照交易日），严禁传入回测区间右界之外的值。
 */
export const SQL_BACKFILL_DERIVED = `
SELECT d.date AS date,
       m.sector_id AS sectorId,
       SUM(d.close / d.preClose - 1.0) * 100.0 / COUNT(*) AS changePct,
       SUM(d.amount) AS amount,
       COUNT(*) AS memberCount
  FROM sector_members m
  JOIN daily d ON d.code = m.code
 WHERE d.preClose > 0 AND d.date <= ?
 GROUP BY m.sector_id, d.date
 ORDER BY d.date ASC, m.sector_id ASC
`;

/** 幂等 upsert：同一天/板块/来源只留一行，重复回填不放大样本 */
export const SQL_UPSERT_SECTOR_DAILY = `
INSERT INTO sector_daily(date, sector_id, source, change_pct, amount, member_count, as_of, created_at)
VALUES(?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(date, sector_id, source) DO UPDATE SET
  change_pct=excluded.change_pct, amount=excluded.amount,
  member_count=excluded.member_count, as_of=excluded.as_of, created_at=excluded.created_at
`;

/** UTC ISO -> 北京时间交易日（板块快照的 updated_at 是 UTC） */
export function beijingTradingDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

/** 从库内查询行构造策略上下文（按日期升序，严格裁掉 > lastDate 的点） */
export function buildSectorContext(args: {
  rows: SectorDailyRow[];
  members: { sectorId: string; code: string }[];
  source: SectorDailyRow['source'];
  asOf: string;
  lastDate?: string;
}): SectorHistoryContext {
  const lastDate = args.lastDate ?? '9999-12-31';
  const bySector = new Map<string, SectorDailyPoint[]>();
  for (const r of args.rows) {
    if (r.source !== args.source || r.date > lastDate) continue;
    let arr = bySector.get(r.sectorId);
    if (!arr) { arr = []; bySector.set(r.sectorId, arr); }
    arr.push({ date: r.date, changePct: r.changePct });
  }
  for (const arr of bySector.values()) arr.sort((a, b) => a.date.localeCompare(b.date));

  const memberOf = new Map<string, string[]>();
  for (const m of args.members) {
    let arr = memberOf.get(m.code);
    if (!arr) { arr = []; memberOf.set(m.code, arr); }
    if (!arr.includes(m.sectorId)) arr.push(m.sectorId);
  }
  return { bySector, memberOf, asOf: args.asOf, source: args.source, lastDate };
}

/**
 * 二分求「第一个 date >= signalDate」的下标。
 * pts 按日期升序，故 [0, end) 内全部严格早于信号日 —— 与逐点 filter 完全等价，
 * 但避免每天每板块 O(n) 全扫（v0.9.54 实测从 99s 降到秒级）。
 */
function visibleEnd(pts: SectorDailyPoint[], signalDate: string): number {
  let lo = 0;
  let hi = pts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid]!.date < signalDate) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 板块过去 lookback 个交易日的累计收益（%）；严格只用 date < signalDate 的点 */
export function strengthAt(
  ctx: SectorHistoryContext,
  sectorId: string,
  signalDate: string,
  lookback: number,
): { cumPct: number; days: number; lastDate: string } | null {
  const pts = ctx.bySector.get(sectorId);
  if (!pts || lookback <= 0) return null;
  // ★ 未来函数闸门：二分右界保证当日及之后的数据一律不可见
  const end = visibleEnd(pts, signalDate);
  if (end < lookback) return null;
  const win = pts.slice(end - lookback, end);
  let cum = 1;
  for (const p of win) cum *= 1 + p.changePct / 100;
  return {
    cumPct: (cum - 1) * 100,
    days: win.length,
    lastDate: win[win.length - 1]!.date,
  };
}

/** 按累计收益降序排名，返回完整榜单（供板块轮动选 topN） */
export function rankSectors(
  ctx: SectorHistoryContext,
  signalDate: string,
  lookback: number,
): { sectorId: string; cumPct: number; days: number; lastDate: string }[] {
  const out: { sectorId: string; cumPct: number; days: number; lastDate: string }[] = [];
  for (const id of ctx.bySector.keys()) {
    const s = strengthAt(ctx, id, signalDate, lookback);
    if (s) out.push({ sectorId: id, ...s });
  }
  return out.sort((a, b) => b.cumPct - a.cumPct || a.sectorId.localeCompare(b.sectorId));
}
