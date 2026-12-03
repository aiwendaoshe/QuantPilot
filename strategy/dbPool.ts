import { createRequire } from 'node:module';
import type { Database, Statement } from 'better-sqlite3';
import type { DailyBar, StockMeta, StockSeries } from '../src/shared/types/stock';
import type { PoolInfo, Stratum } from '../src/shared/types/audit';
import type { FinancialRow } from '../src/shared/types/financial';
import { isAliveAt, hasPointInTimeFacts, clampSeed, DEFAULT_POOL_SEED, seededShuffle, stratifiedSample, marketBucketOf } from './universe';
import { scanUniverseHealth } from './universeHealth';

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
/**
 * v0.9.47：退市样本**保底配额**（仅回测时点池启用）。
 *
 * 阶段二复测发现：120 只池按 2.25% 抽样率，107 只退市股期望只进 ~2.4 只，
 * 实测抽到 1 只 —— 判据「完全不含 → FAIL」虽已满足，但「策略在退市样本上被检验」
 * 只有 1 个样本，代表性脆弱且随种子波动。这里在分层抽样之外**预留固定名额**，
 * 保证每次回测都有 ≥N 只退市样本入池。
 *
 * ⚠️ 这是**有意过采样**：全市场退市占比约 2%，8/120 ≈ 6.7%，会系统性拉低净值。
 *    必须在 PoolInfo.note 与回测 notes 里明示，绝不能拿修复前后的净值直接比「策略变好/变差」。
 */
export const DEFAULT_DELIST_QUOTA = 8;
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

/**
 * v0.9.73：读取宽基指数收盘序列，供 FirstBoardPullback 顶层择时门禁注入。
 * 严格只取 date<=asOf（调用方决定 asOf），缺表/缺数据返回空数组 → 消费侧 fail-closed。
 * 与 dataService.indexCloses() 读同一张 index_daily 表，保证主进程与 Worker 同口径。
 */
export function loadIndexCloses(
  db: Pick<Database, 'prepare'>,
  indexCode = 'sh000300',
  asOf?: string,
): Array<{ date: string; close: number }> {
  try {
    const rows = (asOf
      ? db.prepare('SELECT date, close FROM index_daily WHERE index_code=? AND date<=? ORDER BY date ASC').all(indexCode, asOf)
      : db.prepare('SELECT date, close FROM index_daily WHERE index_code=? ORDER BY date ASC').all(indexCode)) as Array<{ date: string; close: number }>;
    return rows.filter((r) => r && typeof r.date === 'string' && Number.isFinite(r.close) && r.close > 0);
  } catch {
    return [];
  }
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
  /**
   * v0.9.46：K 线取数的**右界**（`d.date <= barsAsOf`），与 asOf 严格解耦。
   *
   * asOf 只判「该日是否处于上市状态」，barsAsOf 只限「能看到哪天之前的 K 线」。
   * 缺省回落到 asOf（选股路径的旧口径完全不变）。
   *
   * ★ 回测必须把「回测终点」传到这里：若拿 asOf（回测起点）当 K 线右界，
   *   会把「起点之后才退市」的标的的历史 K 线整段切掉 —— 那是另一种方向的未来函数错误，
   *   而且不报错、只会让池里的退市股只剩起点当天一根 bar。
   */
  barsAsOf?: string;
  /** 抽样种子：缺省用固定默认值（保证同配置重跑同样本） */
  seed?: number;
  /**
   * v0.9.47：回测终点，仅在 intervalUniverse 下使用 —— 用于识别
   * 「区间内才 IPO 的新股」与「起点在市、区间内退市」的样本。选股路径不传、行为不变。
   */
  endDate?: string;
  /**
   * v0.9.47：启用「区间全景」池语义。
   *
   * 旧语义（asOf 时点存活池）只保留「回测起点那一瞬间在市」的标的，会漏掉两类样本：
   *   ① 回测区间内才 IPO 的新股（跑到那些日期时它们明明可交易）；
   *   ② 靠 2.25% 随机抽样才能进池的退市股（代表性随种子波动，实测只抽到 1 只）。
   * 区间全景 = 「回测区间内**任意**一个交易日可交易过的标的」，
   * 并对退市样本设保底配额。K 线仍按 barsAsOf（终点）切右界，IPO 前无 bar 即为天然防未来函数。
   */
  intervalUniverse?: boolean;
  /** v0.9.47：退市样本保底配额（0 = 关闭；缺省 DEFAULT_DELIST_QUOTA） */
  delistQuota?: number;
  /**
   * 取池前要剔除的代码（选股路径的 stale/delisted 健康度过滤）。
   * 显式 opt-in：回测路径不传，避免破坏「退市样本保底配额」的幸存者偏差检验语义。
   */
  excludeCodes?: ReadonlySet<string>;
}

/**
 * 选池：时点存活过滤 → 确定性洗牌 → 截断。
 * 返回 codes 与该池的口径说明（PoolInfo 直接进回测结果，让「样本从哪来」可被检查）。
 */
/** 按最终 codes 重建分层明细（含保底配额补入的标的，避免 strata 只报「余量抽样」那一半） */
function strataOf(universe: readonly string[], picked: readonly string[]): Stratum[] {
  const u = new Map<string, number>();
  for (const c of universe) {
    const k = marketBucketOf(c);
    u.set(k, (u.get(k) ?? 0) + 1);
  }
  const p = new Map<string, number>();
  for (const c of picked) {
    const k = marketBucketOf(c);
    p.set(k, (p.get(k) ?? 0) + 1);
  }
  return [...u.keys()].sort().map((k) => ({ key: k, universe: u.get(k) ?? 0, picked: p.get(k) ?? 0 }));
}

export function pickPoolCodes(
  db: Pick<Database, 'prepare'>,
  opts: PickOptions,
): { codes: string[]; info: PoolInfo } {
  const facts = readCodeFacts(db, true);
  const universeSize = facts.length;
  const pit = hasPointInTimeFacts(facts);
  const alive = facts.filter(
    (f) => isAliveAt(f, opts.asOf) && !(opts.excludeCodes?.has(f.code) ?? false),
  );
  const cap = opts.cap > 0 ? opts.cap : alive.length;
  const seed = clampSeed(opts.seed);

  const outByCode = new Map(facts.map((f) => [f.code, (f.outDate ?? '').trim()]));
  const ipoByCode = new Map(facts.map((f) => [f.code, (f.ipoDate ?? '').trim()]));
  const asOf = (opts.asOf ?? '').trim();
  const endDate = (opts.endDate ?? '').trim();
  const barsAsOf = (opts.barsAsOf ?? '').trim();
  // 只有「回测时点池」才启用区间全景；选股路径不传这些字段，行为与 v0.9.46 完全一致。
  const interval = Boolean(opts.intervalUniverse && asOf && endDate);

  let codes: string[];
  let strata: Stratum[];
  let poolUniverseSize: number;
  let delistSampleCount = 0;
  let delistQuota = 0;
  let delistQuotaHit = 0;
  let ipoSampleCount = 0;
  let intervalNote = '';

  if (!interval) {
    // ---- 旧语义：asOf 时点存活池（或按当前在市），确定性分层抽样 ----
    const allCodes = alive.map((f) => f.code);
    const s = stratifiedSample(allCodes, cap, marketBucketOf, seed);
    codes = s.picked.slice().sort();
    strata = s.strata;
    poolUniverseSize = allCodes.length;
    // asOf 已过滤：带 out_date 的必然是「asOf 时仍在市、之后退市」；未传 asOf 一律记 0，不假装有样本。
    delistSampleCount = asOf ? codes.filter((c) => (outByCode.get(c) ?? '') !== '').length : 0;
  } else {
    // ---- v0.9.47 区间全景：回测区间内任意交易日可交易过的标的，且退市样本有保底配额 ----
    const aliveSet = new Set(alive.map((f) => f.code));
    const ipoNew = facts.filter((f) => {
      const ipo = (f.ipoDate ?? '').trim();
      const out = (f.outDate ?? '').trim();
      if (!ipo || ipo <= asOf || ipo > endDate) return false; // 起点前已上市 / 终点后才上市
      if (out && out <= ipo) return false; // 上市即退市、事实异常，不纳入
      return true;
    });
    const universeCodes = [...aliveSet];
    for (const f of ipoNew) if (!aliveSet.has(f.code)) universeCodes.push(f.code);

    // 退市样本保底：在分层抽样之外**预留名额**，不再靠 2.25% 抽样率碰运气。
    // 候选 = 起点在市且「区间内退市」，正是幸存者偏差要检验的那批样本。
    const delistCandidates = alive
      .filter((f) => {
        const out = (f.outDate ?? '').trim();
        return out !== '' && out > asOf && out <= endDate;
      })
      .map((f) => f.code);
    delistQuota = Math.max(0, Math.floor(opts.delistQuota ?? DEFAULT_DELIST_QUOTA));
    const quotaCodes = seededShuffle(delistCandidates, (seed ^ 0x9e3779b9) >>> 0)
      .slice(0, Math.min(delistQuota, delistCandidates.length));
    delistQuotaHit = quotaCodes.length;
    const quotaSet = new Set(quotaCodes);

    // 余量按板块分层抽样，池大小严格 = cap（候选足够时）
    const rest = universeCodes.filter((c) => !quotaSet.has(c));
    const s = stratifiedSample(rest, Math.max(0, cap - quotaCodes.length), marketBucketOf, seed);
    codes = [...quotaCodes, ...s.picked].sort();
    strata = strataOf(universeCodes, codes);
    poolUniverseSize = universeCodes.length;
    delistSampleCount = codes.filter((c) => (outByCode.get(c) ?? '') > asOf).length;
    ipoSampleCount = codes.filter((c) => {
      const ipo = ipoByCode.get(c) ?? '';
      return ipo !== '' && ipo > asOf && ipo <= endDate;
    }).length;
    intervalNote =
      `；区间全景：纳入「${asOf} 之后、${endDate} 之前 IPO」新股 ${ipoSampleCount} 只；`
      + `退市样本保底配额 ${delistQuota} 只（实补 ${delistQuotaHit} 只）—— `
      + '⚠️ 属**有意过采样**（全市场退市占比约 2%，此处约 6.7%），会系统性拉低净值，'
      + '不可与修复前/关闭配额的净值直接比「策略变好或变差」';
  }

  const sampled = poolUniverseSize > cap;
  const stratumNote = strata
    .filter((s) => s.universe > 0)
    .map((s) => `${s.key} ${s.picked}/${s.universe}`)
    .join('、');
  const pitNote = opts.asOf
    ? (pit
      ? `已按 ${opts.asOf} 时点过滤上市状态；池内含已退市标的 ${delistSampleCount} 只（该日仍在市、之后退市）${intervalNote}`
      : 'stocks 表暂无上市/退市日期，时点过滤未生效')
    : '⚠️ 未做时点过滤（按当前在市取池）：回测路径禁止使用此口径，存在幸存者偏差';

  const info: PoolInfo = {
    mode: sampled ? 'sampled' : 'all',
    poolSize: codes.length,
    universeSize,
    seed: sampled ? seed : null,
    pointInTime: Boolean(opts.asOf) && pit,
    strata,
    delistSampleCount,
    asOf: opts.asOf ?? '',
    barsAsOf: barsAsOf || undefined,
    universeMode: interval ? 'interval' : 'asOf',
    ...(interval ? { delistQuota, delistQuotaHit, ipoSampleCount } : {}),
    note: sampled
      ? `从 ${universeSize} 只中按板块分层、种子 ${seed} 抽取 ${codes.length} 只（层内洗牌，不按代码序截断）；分层：${stratumNote}；${pitNote}`
      : `全量 ${codes.length} 只（未截断）；分层：${stratumNote}；${pitNote}`,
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
    // v0.9.46：K 线右界用 barsAsOf（回测终点），上市状态判定用 asOf（回测起点），两者不再混用。
    const q = codesSql(chunk, opts.order, opts.barsAsOf ?? opts.asOf, withPit);
    streamSeries(db, q.sql, q.params, onSeries, opts.recentBars);
  }
  return info;
}

/**
 * 主进程兜底用的「选股池」：批量取最近 recentBars 根（升序返回）。
 *
 * ★ 健康度过滤接在这里（dataService.ts 的真实取池入口）而不是 scanPool/pickPoolCodes 全局：
 *   scanPool 同时服务回测的「区间全景 + 退市样本保底配额」，全局剔除 delisted 会把
 *   有意保留的退市样本抹掉；选股路径不需要这类样本，剔除 stale/delisted 才是正确口径。
 *   checkUniverseHealth=false 可关闭，供 A/B 对照。
 */
export function loadScreeningPool(
  db: Pick<Database, 'prepare'>,
  limit: number,
  recentBars: number,
  opts?: { asOf?: string; seed?: number; staleDays?: number; checkUniverseHealth?: boolean },
): StockSeries[] {
  const cap = clampPool(limit, POOL_HARD_CAP);
  const out: StockSeries[] = [];
  let excludeCodes: ReadonlySet<string> | undefined;
  if (opts?.checkUniverseHealth !== false) {
    const health = scanUniverseHealth(db, { staleDays: opts?.staleDays, asOf: opts?.asOf });
    excludeCodes = new Set([...health.staleCodes, ...health.delistedCodes]);
  }
  scanPool(
    db,
    { cap, asOf: opts?.asOf, seed: opts?.seed, order: 'desc', recentBars, excludeCodes },
    (meta, bars) => {
      out.push({ meta, bars: bars.slice().reverse() });
    },
  );
  return out;
}

/** 主进程兜底用的「回测池」：批量取全量历史（升序返回），同时带回池子口径 */
export function loadBacktestPoolWithInfo(
  db: Pick<Database, 'prepare'>,
  limit: number,
  opts?: Omit<PickOptions, 'cap'>,
): { pool: StockSeries[]; info: PoolInfo } {
  const cap = clampPool(limit, BACKTEST_POOL_CAP);
  const out: StockSeries[] = [];
  // v0.9.47：整包透传（endDate / intervalUniverse / delistQuota 一并下去），
  // 不再逐字段手抄 —— 手抄式转发正是「新增字段忘了传」这类静默 bug 的温床。
  const info = scanPool(db, { ...opts, cap, order: 'asc' }, (meta, bars) => {
    out.push({ meta, bars });
  });
  return { pool: out, info };
}

/** 兼容旧签名的回测池（供非回测路径 / 显式传 asOf 的调用方使用） */
export function loadBacktestPool(
  db: Pick<Database, 'prepare'>,
  limit: number,
  opts?: Omit<PickOptions, 'cap'>,
): StockSeries[] {
  return loadBacktestPoolWithInfo(db, limit, opts).pool;
}

/**
 * v0.9.46：库内交易日历的首/末交易日，供「没有显式给区间」的回测入口兜底。
 * MIN/MAX 走 idx_daily_date，不做全表扫描（getStatus() COUNT(*) 744ms 的假优化教训）。
 */
export function tradingDateBounds(db: Pick<Database, 'prepare'>): { from: string; to: string } {
  try {
    const r = db.prepare('SELECT MIN(date) AS lo, MAX(date) AS hi FROM daily').get() as
      | { lo: string | null; hi: string | null }
      | undefined;
    return { from: r?.lo ?? '', to: r?.hi ?? '' };
  } catch {
    return { from: '', to: '' };
  }
}

/** 回测专用取池参数：显式要求时点，杜绝「能力建好但调用没传参」的幸存者偏差 */
export interface BacktestPoolOptions {
  /** 池的上市状态判定时点（回测起点；空串时自动取库内首个交易日） */
  asOf?: string;
  /** K 线右界（回测终点；空串时取库内末个交易日，等价于读全量历史） */
  endDate?: string;
  seed?: number;
  /** v0.9.47：退市样本保底配额（0 = 关闭；缺省 DEFAULT_DELIST_QUOTA=8） */
  delistQuota?: number;
}

/**
 * v0.9.46：所有回测路径**唯一**的取池入口（主进程兜底与 Worker 共用，口径不许分叉）。
 *
 * 阶段二动态作弊检测（docs/AUDIT_CHEAT_DYNAMIC_2026-12-02.md）测试 3 判 FAIL 的根因：
 * `isAliveAt` / 分层抽样 / `stocks.out_date` 这些能力 v0.9.39~41 就建好了，
 * 但回测入口一直调 `loadBacktestPool(db, limit)` 不传 asOf →
 * `isAliveAt(f, undefined)` 直接按**当前** list_status 过滤，343 只退市股全被挡在池外。
 * 只看代码会以为已经修好，动态跑一次才会发现「能力在、调用没用上」。
 *
 * 这里做三件事：
 *  ① 强制按 `asOf`（回测起点）判定上市状态 —— 起点在市、区间内退市的样本**必须留在池里**；
 *  ② 把 K 线右界单独设为 `endDate`（回测终点），绝不用 asOf 去切 K 线；
 *  ③ v0.9.47：启用「区间全景」语义 —— 纳入区间内才 IPO 的新股，并对退市样本设保底配额，
 *     把 v0.9.46 复测里「120 只只随机抽到 1 只退市股」的代表性缺口补上。
 *
 * ⚠️ 保底配额是**有意过采样**（8/120 ≈ 6.7% vs 全市场约 2%），会系统性拉低净值。
 *    这是为了让策略真在退市样本上被检验，不是策略变差的证据；已在 PoolInfo.note /
 *    回测 notes 里明示。IPO 新股在 ipo_date 之前没有 K 线，barsUpTo 为空即不产生信号，
 *    天然不构成未来函数（测试 3 会逐只核对）。
 */
export function loadBacktestPoolAt(
  db: Pick<Database, 'prepare'>,
  limit: number,
  opts: BacktestPoolOptions,
): { pool: StockSeries[]; info: PoolInfo } {
  const bounds = tradingDateBounds(db);
  const asOf = (opts.asOf ?? '').trim() || bounds.from;
  const endDate = (opts.endDate ?? '').trim() || bounds.to;
  return loadBacktestPoolWithInfo(db, limit, {
    asOf,
    barsAsOf: endDate,
    endDate,
    seed: opts.seed,
    intervalUniverse: true,
    delistQuota: opts.delistQuota ?? DEFAULT_DELIST_QUOTA,
  });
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
