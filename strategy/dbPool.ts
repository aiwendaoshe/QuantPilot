import { createRequire } from 'node:module';
import type { Database, Statement } from 'better-sqlite3';
import type { DailyBar, StockMeta, StockSeries } from '../src/shared/types/stock';
import type { PoolInfo } from '../src/shared/types/audit';
import type { FinancialRow } from '../src/shared/types/financial';
import { isAliveAt, hasPointInTimeFacts, clampSeed, DEFAULT_POOL_SEED, stratifiedSample, marketBucketOf } from './universe';

// 选股/回测取池的「数据库直读」层：Worker 线程直接连同一份 quantpilot.db，
// 主进程只传 {dbPath, limit, recentBars}，彻底免去「主进程读全池 → 结构化克隆整池」
// 传给 Worker 的 1.73M 对象序列化开销（审计 PID-02）。本文件是纯 TS、零 electron 依赖，
// 主进程兜底路径与 Worker 计算路径共用同一套批量取池逻辑（PID-07）。
//
// ★ v0.9.39 整改（静态审计维度 1「池子系统性偏差」）：
//   原实现用 `ORDER BY code LIMIT ?` 直接截断 —— 实测取到的是「沪市主板代码段前 N 只」，
//   深市/创业板/科创板一只都没进样本。现在改成：
//     ① 先读全量代码 + 上市/退市事实（stocks 表），按 asOf 做**时点存活**过滤；
//     ② 用固定种子的确定性洗牌抽样，替代按代码序截断（同种子 → 同样本，可复现）；
//     ③ 取数按 code 分块（IN 列表），避免 5400 只一次绑定过多参数。
//   仍未解决的部分（如实声明）：退市前的连续跌停、流动性枯竭的成交建模 —— 本版本未做。

/** 选股池上限硬顶：对齐沪深 A 股全市场（约 5400 只）。 */
export const POOL_HARD_CAP = 5400;
/** 回测池上限（回测要读全量历史，比选股池更重） */
export const BACKTEST_POOL_CAP = 500;
/** 选股时每只股票取最近 N 根 K 线（策略最长需约 250 交易日样本） */
export const SCREEN_BARS = 320;
/** 单次 IN 查询的代码块大小（SQLite 绑定参数上限保守取值） */
const CODE_CHUNK = 800;

/** 把上限收敛成实际可用值：0 表示不限制，但仍受硬顶保护 */
export function clampPool(limit: number, cap: number): number {
  if (limit === 0) return cap;
  return Math.min(limit, cap);
}

type Row = StockMeta & DailyBar;

/** 按 code 分组的流式读取（SQL 必须按 code,date 排序） */
export function streamSeries(
  db: Pick<Database, 'prepare'>,
  sql: string,
  params: unknown[],
  onSeries: (meta: StockMeta, bars: DailyBar[]) => void,
  perCodeLimit?: number,
): void {
  const stmt = db.prepare(sql) as Statement<unknown[]>;
  const iter = stmt.iterate(...params) as Iterable<Row>;
  let cur: { meta: StockMeta; bars: DailyBar[]; count: number } | null = null;
  for (const r of iter) {
    if (!cur || cur.meta.code !== r.code) {
      if (cur) onSeries(cur.meta, cur.bars);
      cur = {
        // v0.9.41：outDate 随 meta 一起带出（老库无该列时为 null，回测据此判定「不知道就不假设」）
        meta: { code: r.code, name: r.name, industry: r.industry, market: r.market, outDate: r.outDate ?? null },
        bars: [],
        count: 0,
      };
    }
    if (perCodeLimit === undefined || cur.count < perCodeLimit) {
      cur.bars.push({
        date: r.date,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: r.volume,
        amount: r.amount,
        preClose: r.preClose,
      });
      cur.count++;
    }
  }
  if (cur) onSeries(cur.meta, cur.bars);
}

const dbCache = new Map<string, Database>();

/**
 * 供 Worker 直连 SQLite：打开与主进程同一份 quantpilot.db。
 * 优先只读打开（避免与 Python 抓取写锁竞争）；文件尚不存在（极端首跑）时退回普通打开。
 * 连接按 dbPath 缓存复用（同一 Worker 进程内 screener/backtest 共享一次打开）。
 */
export function openPoolDb(dbPath: string): Database {
  const cached = dbCache.get(dbPath);
  if (cached) return cached;
  const nodeRequire = createRequire(__filename);
  const Database = nodeRequire('better-sqlite3') as typeof import('better-sqlite3');
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    // 首跑且库未建好（理论不会发生，main 启动时 dataService.init 已建库）
    db = new Database(dbPath);
  }
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 15000');
  dbCache.set(dbPath, db);
  return db;
}

interface CodeFacts {
  code: string;
  ipoDate: string;
  outDate: string;
  listStatus: number;
}

/**
 * 读全量代码 + 上市事实（仅 stocks 表，几千行，忽略不计）。
 * 老库（迁移未跑 / 列缺失）→ 退回「只有 code」的最小事实集，绝不因此报错。
 */
function readCodeFacts(db: Pick<Database, 'prepare'>, onlyWithBars: boolean): CodeFacts[] {
  const base = onlyWithBars
    ? 'FROM stocks WHERE code IN (SELECT DISTINCT code FROM daily)'
    : 'FROM stocks';
  try {
    return db
      .prepare(`SELECT code AS code, ipo_date AS ipoDate, out_date AS outDate, list_status AS listStatus ${base}`)
      .all() as CodeFacts[];
  } catch {
    const codes = (db.prepare(`SELECT code AS code ${base}`).all() as { code: string }[]).map((r) => r.code);
    return codes.map((code) => ({ code, ipoDate: '', outDate: '', listStatus: 1 }));
  }
}

export interface PickOptions {
  /** 目标标的数上限（0 = 不限制，受调用方硬顶约束） */
  cap: number;
  /** 时点：按该日判定「是否在上市状态」；缺省 = 当前在市 */
  asOf?: string;
  /** 抽样种子：缺省用固定默认值（保证同配置重跑同样本） */
  seed?: number;
}

/**
 * 选池：时点存活过滤 → 确定性洗牌 → 截断。
 * 返回 codes 与该池的口径说明（PoolInfo 直接进回测结果，让「样本从哪来」可被检查）。
 */
export function pickPoolCodes(
  db: Pick<Database, 'prepare'>,
  opts: PickOptions,
): { codes: string[]; info: PoolInfo } {
  const facts = readCodeFacts(db, true);
  const universeSize = facts.length;
  const pit = hasPointInTimeFacts(facts);
  const alive = facts.filter((f) => isAliveAt(f, opts.asOf));
  const cap = opts.cap > 0 ? opts.cap : alive.length;
  const seed = clampSeed(opts.seed);

  // v0.9.40：按板块分层抽样（沪主板/沪科创/深主板/创业板/北交所按真实比例入样），
  // 保证「样本代表全市场」可被检查 —— 纯随机在 500 只规模下会让某些层样本过薄。
  const allCodes = alive.map((f) => f.code);
  const { picked, strata } = stratifiedSample(allCodes, cap, marketBucketOf, seed);
  const sampled = allCodes.length > cap;
  const codes = picked.slice().sort();

  const stratumNote = strata
    .filter((s) => s.universe > 0)
    .map((s) => `${s.key} ${s.picked}/${s.universe}`)
    .join('、');

  const info: PoolInfo = {
    mode: sampled ? 'sampled' : 'all',
    poolSize: codes.length,
    universeSize,
    seed: sampled ? seed : null,
    pointInTime: Boolean(opts.asOf) && pit,
    strata,
    note: sampled
      ? `从 ${universeSize} 只中按板块分层、种子 ${seed} 抽取 ${codes.length} 只（层内洗牌，不按代码序截断）；分层：${stratumNote}；` +
        (opts.asOf ? (pit ? `已按 ${opts.asOf} 时点过滤上市状态` : 'stocks 表暂无上市/退市日期，时点过滤未生效') : '')
      : `全量 ${codes.length} 只（未截断）；分层：${stratumNote}；` +
        (opts.asOf ? (pit ? `已按 ${opts.asOf} 时点过滤上市状态` : 'stocks 表暂无上市/退市日期，时点过滤未生效') : ''),
  };
  return { codes, info };
}

/** 用代码集构建取数 SQL（可带 asOf 右界 = 防未来函数的第二道锁） */
function codesSql(
  codes: string[],
  order: 'asc' | 'desc',
  asOf?: string,
  withPit = true,
): { sql: string; params: unknown[] } {
  const placeholders = codes.map(() => '?').join(',');
  const dir = order === 'asc' ? 'ASC' : 'DESC';
  const where = `WHERE d.code IN (${placeholders})${asOf ? ' AND d.date <= ?' : ''}`;
  // v0.9.41：带出 out_date 供回测做「退市前成交建模」；老库未迁移时退回不带该列（不能因此报错）
  const pitCol = withPit ? 's.out_date AS outDate,' : '';
  const sql = `
SELECT s.code AS code, s.name AS name, s.industry AS industry, s.market AS market,
       ${pitCol}
       d.date AS date, d.open AS open, d.high AS high, d.low AS low, d.close AS close,
       d.volume AS volume, d.amount AS amount, d.preClose AS preClose
FROM daily d
JOIN stocks s ON s.code = d.code
${where}
ORDER BY d.code, d.date ${dir}`;
  return { sql, params: asOf ? [...codes, asOf] : [...codes] };
}

/**
 * 探测 stocks 是否已迁移出 out_date（v0.9.41）。
 * 缓存到 db 句柄上：同一连接只探一次，避免每次取池都多打一条 SQL。
 * 老库未迁移 → 返回 false → 取数 SQL 不带该列，行为回到 v0.9.40（不崩、不静默改口径）。
 */
const pitColumnProbe = new WeakMap<object, boolean>();
function hasOutDateColumn(db: Pick<Database, 'prepare'>): boolean {
  const key = db as unknown as object;
  const cached = pitColumnProbe.get(key);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    db.prepare('SELECT out_date FROM stocks LIMIT 0').all();
    ok = true;
  } catch {
    ok = false;
  }
  pitColumnProbe.set(key, ok);
  return ok;
}

/**
 * 统一池扫描入口：选池 → 分块取数 → 逐只回调。
 * 所有「扫全池」的路径（选股 / 涨停池 / 共振 / 证据回放 / 回测）都走这里，
 * 避免各写一套 SQL 导致「同一个池子，两处口径」（审计维度 3 的老问题）。
 */
export function scanPool(
  db: Pick<Database, 'prepare'>,
  opts: PickOptions & { order: 'asc' | 'desc'; recentBars?: number },
  onSeries: (meta: StockMeta, bars: DailyBar[]) => void,
): PoolInfo {
  const { codes, info } = pickPoolCodes(db, opts);
  const withPit = hasOutDateColumn(db);
  for (let i = 0; i < codes.length; i += CODE_CHUNK) {
    const chunk = codes.slice(i, i + CODE_CHUNK);
    const q = codesSql(chunk, opts.order, opts.asOf, withPit);
    streamSeries(db, q.sql, q.params, onSeries, opts.recentBars);
  }
  return info;
}

/** 主进程兜底用的「选股池」：批量取最近 recentBars 根（升序返回） */
export function loadScreeningPool(
  db: Pick<Database, 'prepare'>,
  limit: number,
  recentBars: number,
  opts?: { asOf?: string; seed?: number },
): StockSeries[] {
  const cap = clampPool(limit, POOL_HARD_CAP);
  const out: StockSeries[] = [];
  scanPool(db, { cap, asOf: opts?.asOf, seed: opts?.seed, order: 'desc', recentBars }, (meta, bars) => {
    out.push({ meta, bars: bars.slice().reverse() });
  });
  return out;
}

/** 主进程兜底用的「回测池」：批量取全量历史（升序返回），同时带回池子口径 */
export function loadBacktestPoolWithInfo(
  db: Pick<Database, 'prepare'>,
  limit: number,
  opts?: { asOf?: string; seed?: number },
): { pool: StockSeries[]; info: PoolInfo } {
  const cap = clampPool(limit, BACKTEST_POOL_CAP);
  const out: StockSeries[] = [];
  const info = scanPool(db, { cap, asOf: opts?.asOf, seed: opts?.seed, order: 'asc' }, (meta, bars) => {
    out.push({ meta, bars });
  });
  return { pool: out, info };
}

/** 兼容旧签名的回测池（walkForward / paramRobustness 仍在用） */
export function loadBacktestPool(
  db: Pick<Database, 'prepare'>,
  limit: number,
  opts?: { asOf?: string; seed?: number },
): StockSeries[] {
  return loadBacktestPoolWithInfo(db, limit, opts).pool;
}

/** 默认抽样种子（对外暴露，便于 UI 显示「本样本用哪个种子复现」） */
export { DEFAULT_POOL_SEED };

/**
 * v0.9.45：一次性把全量财报事实读进内存（选股层做时点判定用）。
 *
 * ★ 为什么不逐只查库：全市场 5400 只 × 每股一条 SELECT，即使有索引也要几十秒，
 *   而整张 financial 表通常只有几万行（几千只 × 近 3 年 8 期），一次读进来的代价可以忽略。
 * ★ 老库没有这张表 → 返回空数组，语义是「财报未知 → 不排除但计数」，**不报错也不假装没问题**。
 */
export function loadFinancialRows(db: Pick<Database, 'prepare'>): FinancialRow[] {
  try {
    const rows = db
      .prepare(
        `SELECT code AS code, report_date AS reportDate, notice_date AS noticeDate,
                report_type AS reportType, net_profit AS netProfit, parent_equity AS parentEquity,
                revenue AS revenue, eps AS eps, source AS source, fetched_at AS fetchedAt
           FROM financial`,
      )
      .all() as FinancialRow[];
    return rows.map((r) => ({
      ...r,
      reportType: (r.reportType ?? 'UNKNOWN') as FinancialRow['reportType'],
    }));
  } catch {
    return [];
  }
}
