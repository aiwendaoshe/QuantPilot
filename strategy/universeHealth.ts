/**
 * 标的池健康度：识别「在市但长期无日 K」(stale) 与「已退市」(delisted)。
 *
 * - 纯函数 classifyUniverseHealth / isDelistedAt：无 IO、可直接单测；
 * - scanUniverseHealth / activeUniverseCodes：只读查询 production DB，绝不写库；
 * - 默认 stale 阈值 30 个**交易日**（用 daily 的交易日历取最近 N 个 distinct date，
 *   而不是自然日，避免周末/节假日把阈值稀释）。
 *
 * 背景：生产库 5566 只中约 100 只在市标的近 30 个交易日零日 K，343 只 out_date 非空。
 * 这些票进选股池只会产出空序列/失真信号，必须在取池时自动剔除。
 *
 * ⚠️ 本模块仅用于 paper / 离线研究的数据质量治理，不构成任何投资建议。
 */
import type { Database } from 'better-sqlite3';

export const DEFAULT_STALE_DAYS = 30;

export interface UniverseHealthOptions {
  /** 近 N 个交易日无日 K 判 stale，默认 30 */
  staleDays?: number;
  /** 判定基准日；缺省 = 库内最新交易日 */
  asOf?: string;
}

export interface UniverseCodeFacts {
  code: string;
  name: string;
  ipoDate: string;
  outDate: string;
  listStatus: number;
  /** 最近 N 个交易日中有日 K 的根数 */
  barsInWindow: number;
  /** 该窗口内最后一根日 K 日期（完整 lastBarDate 由 DB 侧补） */
  lastBarInWindow: string | null;
}

export type UniverseHealthStatus = 'active' | 'stale' | 'delisted';

/** 纯函数：是否退市。out_date 非空按 asOf 判定；list_status=0 是最新状态事实，一律排除。 */
export function isDelistedAt(f: Pick<UniverseCodeFacts, 'outDate' | 'listStatus'>, asOf = ''): boolean {
  if (f.listStatus === 0) return true;
  const out = (f.outDate ?? '').trim();
  if (out === '') return false;
  return asOf === '' || asOf >= out;
}

/** 纯函数：单只标的的健康分类。delisted 优先于 stale（退市本来就不该有近期 K 线）。 */
export function classifyUniverseHealth(
  f: UniverseCodeFacts,
  asOf = '',
): UniverseHealthStatus {
  if (isDelistedAt(f, asOf)) return 'delisted';
  return f.barsInWindow > 0 ? 'active' : 'stale';
}

export interface UniverseHealthRow {
  code: string;
  name: string;
  status: UniverseHealthStatus;
  /** 库内最后一根日 K；无数据为 null */
  lastBarDate: string | null;
  /** 最近 N 个交易日中有日 K 的根数 */
  barsInWindow: number;
  /** 窗口内缺失的交易日数 */
  missingTradingDays: number;
  outDate: string;
  listStatus: number;
  reason: string;
}

export interface UniverseHealthReport {
  /** 实际基准日（传入 asOf 或库内最新交易日） */
  asOf: string;
  staleDays: number;
  windowStart: string;
  windowEnd: string;
  total: number;
  active: number;
  stale: number;
  delisted: number;
  rows: UniverseHealthRow[];
  activeCodes: string[];
  staleCodes: string[];
  delistedCodes: string[];
}

interface CodeFactsDbRow {
  code: string;
  name: string;
  ipoDate: string;
  outDate: string;
  listStatus: number;
}

interface WindowBarRow {
  code: string;
  lastDate: string;
  nBars: number;
}

/** 最近 N 个交易日（升序），右界受 asOf 约束；idx_daily_date 保证不会全表扫。 */
function recentTradingDates(
  db: Pick<Database, 'prepare'>,
  staleDays: number,
  asOf: string,
): string[] {
  const n = Math.max(1, Math.floor(staleDays));
  const rows = (
    asOf === ''
      ? db.prepare('SELECT DISTINCT date AS date FROM daily ORDER BY date DESC LIMIT ?').all(n)
      : db.prepare('SELECT DISTINCT date AS date FROM daily WHERE date <= ? ORDER BY date DESC LIMIT ?').all(asOf, n)
  ) as { date: string }[];
  return rows.map((r) => r.date).sort();
}

/** 老库（stocks 缺 out_date/list_status）退回最小事实集，绝不因列缺失把池子清空。 */
function readFacts(db: Pick<Database, 'prepare'>): CodeFactsDbRow[] {
  try {
    return db
      .prepare(
        'SELECT code AS code, name AS name, ipo_date AS ipoDate, out_date AS outDate, list_status AS listStatus FROM stocks',
      )
      .all() as CodeFactsDbRow[];
  } catch {
    return (db.prepare('SELECT code AS code, name AS name FROM stocks').all() as { code: string; name: string }[]).map(
      (r) => ({ code: r.code, name: r.name, ipoDate: '', outDate: '', listStatus: 1 }),
    );
  }
}

/**
 * 只读扫描全池健康度。返回清单供观测/选股使用，不修改任何表。
 */
export function scanUniverseHealth(
  db: Pick<Database, 'prepare'>,
  opts: UniverseHealthOptions = {},
): UniverseHealthReport {
  const staleDays = Math.max(1, Math.floor(opts.staleDays ?? DEFAULT_STALE_DAYS));
  const asOfArg = (opts.asOf ?? '').trim();
  const dates = recentTradingDates(db, staleDays, asOfArg);
  const asOf = asOfArg || dates[dates.length - 1] || '';
  const facts = readFacts(db);

  const barsByCode = new Map<string, WindowBarRow>();
  if (dates.length > 0) {
    const rows = db
      .prepare(
        `SELECT code AS code, MAX(date) AS lastDate, COUNT(DISTINCT date) AS nBars
         FROM daily WHERE date >= ? AND date <= ? GROUP BY code`,
      )
      .all(dates[0] as string, dates[dates.length - 1] as string) as WindowBarRow[];
    for (const r of rows) barsByCode.set(r.code, r);
  }

  const report: UniverseHealthReport = {
    asOf,
    staleDays,
    windowStart: dates[0] ?? '',
    windowEnd: dates[dates.length - 1] ?? '',
    total: facts.length,
    active: 0,
    stale: 0,
    delisted: 0,
    rows: [],
    activeCodes: [],
    staleCodes: [],
    delistedCodes: [],
  };

  for (const f of facts) {
    const b = barsByCode.get(f.code);
    const barsInWindow = Number(b?.nBars ?? 0);
    const status = classifyUniverseHealth(
      {
        code: f.code,
        name: f.name,
        ipoDate: f.ipoDate ?? '',
        outDate: f.outDate ?? '',
        listStatus: Number(f.listStatus ?? 1),
        barsInWindow,
        lastBarInWindow: b?.lastDate ?? null,
      },
      asOf,
    );

    let lastBarDate = b?.lastDate ?? null;
    if (status === 'stale') {
      // 只有异常票才补查全历史最后一根（约百只），避免全库 GROUP BY 的开销
      const r = db.prepare('SELECT MAX(date) AS d FROM daily WHERE code=?').get(f.code) as { d: string | null } | undefined;
      lastBarDate = r?.d ?? null;
    }
    const reason =
      status === 'delisted'
        ? Number(f.listStatus ?? 1) === 0
          ? 'list_status=0（已退市）'
          : `out_date=${(f.outDate ?? '').trim()}（已退市）`
        : status === 'stale'
          ? `近 ${dates.length} 个交易日无日 K（库内最后一根 ${lastBarDate ?? '无'}）`
          : '';

    report.rows.push({
      code: f.code,
      name: f.name,
      status,
      lastBarDate,
      barsInWindow,
      missingTradingDays: Math.max(0, dates.length - barsInWindow),
      outDate: (f.outDate ?? '').trim(),
      listStatus: Number(f.listStatus ?? 1),
      reason,
    });
    if (status === 'active') {
      report.active += 1;
      report.activeCodes.push(f.code);
    } else if (status === 'stale') {
      report.stale += 1;
      report.staleCodes.push(f.code);
    } else {
      report.delisted += 1;
      report.delistedCodes.push(f.code);
    }
  }
  return report;
}

/** 选股池可用代码：自动剔除 stale 与 delisted；只读，不改库。 */
export function activeUniverseCodes(
  db: Pick<Database, 'prepare'>,
  opts: UniverseHealthOptions = {},
): string[] {
  return scanUniverseHealth(db, opts).activeCodes;
}
