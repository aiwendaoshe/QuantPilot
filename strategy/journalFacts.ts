/**
 * 信号日志复盘：共享「事实查库 + 逐窗口复盘编排」（v0.9.32）
 *
 * ⚠️ 本模块是 v0.9.32「窗口敏感度下放 Worker」的地基。它刻意只依赖：
 *   ① 一个最小的 sqlite 句柄接口 JournalQuery（prepare().get/all）——
 *      better-sqlite3（主进程 / Worker）与 node:sqlite（离线验证脚本）都满足；
 *   ② strategy/journalSql.ts 的 SQL 单一真源；
 *   ③ strategy/journalReview.ts 的纯统计函数。
 *   零 electron 依赖、零 worker_threads 依赖，可被主进程、Worker、验证脚本三方 import。
 *
 * 解决的问题：窗口敏感度原本在主进程 computeFacts 逐个窗口同步查库，
 * 等权基准是 CTE 重查询，日志攒到几十个基准日会阻塞主进程 / 卡住 UI。
 * 下放 Worker 后最怕「主进程一套 SQL、Worker 另一套 SQL」导致口径漂移，
 * 因此这里把查库 + 逐窗口调 buildSignalJournalReview 的编排做成共享函数：
 *   - 主进程 review() / windowSensitivity() 走它（退化路径）
 *   - Worker handleWindowSensitivity 走它（主路径）
 *   - 离线验证脚本用 node:sqlite 走它（证明两条路径逐字段一致）
 * 三条路径吃同一个 db 句柄接口、同一份 SQL、同一个算法，绝不另写简化版。
 */
import {
  buildSignalJournalReview,
  buildWindowSensitivity,
  type JournalFact,
} from './journalReview';
import {
  SQL_TRADING_DAYS,
  SQL_JOURNALS,
  SQL_BASE_PRICE,
  SQL_END_PRICE,
  SQL_BENCHMARK,
} from './journalSql';
import type {
  JournalEntry,
  JournalSourceFilter,
  SignalJournalReview,
  WindowSensitivity,
  WindowSensitivityRow,
  WindowProgressCallback,
} from '../src/shared/types/signalJournal';

/**
 * 最小 sqlite 句柄：只用到 prepare().all()/.get()。
 * better-sqlite3 的 Database、node:sqlite 的 DatabaseSync 都结构满足，
 * 因此主进程 / Worker / 验证脚本无需各自写 SQL，直接把句柄喂进来即可。
 */
export interface JournalQuery {
  prepare(sql: string): {
    all(...params: (string | number)[]): unknown[];
    get(...params: (string | number)[]): unknown;
  };
}

/** 把任意满足结构的 sqlite 句柄收窄成 JournalQuery（编译期断言，零运行时开销）。
 *  调用方若传入类型不完全对齐的 db（如 better-sqlite3 的 Statement 泛型），用它过一层桥。 */
export function asJournalQuery(db: unknown): JournalQuery {
  return db as JournalQuery;
}

/** 默认窗口敏感度持有期（交易日），与主记分卡默认 20 日一致 */
export const DEFAULT_SENSITIVITY_HORIZONS = [5, 10, 20, 30, 60];

function clampInt(v: number | undefined, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 归一化窗口列表：去重、升序、1~60 收敛、最多 8 个；空则回退默认 5 个 */
export function normalizeHorizons(raw: number[] | undefined): number[] {
  const list = (raw ?? DEFAULT_SENSITIVITY_HORIZONS)
    .map((h) => clampInt(h, 20, 1, 60))
    .filter((h, i, arr) => arr.indexOf(h) === i)
    .sort((a, b) => a - b)
    .slice(0, 8);
  return list.length ? list : [...DEFAULT_SENSITIVITY_HORIZONS];
}

// ---------------------------------------------------------------------------
// 查库（只读）：SQL 全部来自 journalSql.ts 单一真源
// ---------------------------------------------------------------------------

export function loadTradingDays(q: JournalQuery): string[] {
  const rows = q.prepare(SQL_TRADING_DAYS).all() as { date: string }[];
  return rows.map((r) => r.date);
}

export function loadEntries(q: JournalQuery, sourceFilter: JournalSourceFilter): JournalEntry[] {
  const all = q.prepare(SQL_JOURNALS).all() as JournalEntry[];
  return sourceFilter === 'all' ? all : all.filter((e) => e.source === sourceFilter);
}

function queryBasePrice(q: JournalQuery, code: string, asOf: string): number | null {
  const r = q.prepare(SQL_BASE_PRICE).get(code, asOf) as { close: number } | undefined;
  return r && Number.isFinite(r.close) && r.close > 0 ? r.close : null;
}

function queryEndPrice(
  q: JournalQuery,
  code: string,
  asOf: string,
  endDate: string,
): number | null {
  const r = q.prepare(SQL_END_PRICE).get(code, asOf, endDate) as { close: number } | undefined;
  return r && Number.isFinite(r.close) && r.close > 0 ? r.close : null;
}

function queryBenchmark(q: JournalQuery, asOf: string, endDate: string): number | null {
  const r = q.prepare(SQL_BENCHMARK).get(asOf, endDate, asOf) as { r: number | null } | undefined;
  return r && r.r !== null && Number.isFinite(r.r) ? r.r : null;
}

// ---------------------------------------------------------------------------
// 事实查库缓存：v0.9.31 起跨多个 horizon 共享；v0.9.32 起随共享模块一起下放 Worker
// ---------------------------------------------------------------------------

export interface FactCaches {
  bench: Map<string, number | null>;
  base: Map<string, number | null>;
  end: Map<string, number | null>;
}

export function newFactCaches(): FactCaches {
  return { bench: new Map(), base: new Map(), end: new Map() };
}

/**
 * 事后复盘的事实查库：全部按 key 缓存，避免几百条记录打几百次 SQL。
 * 与主进程原 computeFacts 逐字等价，只是查库改走 q（单一真源 SQL）。
 * endByAsOf 依赖 horizon，故留在外层每个窗口独立计算。
 */
export function computeFacts(
  q: JournalQuery,
  entries: JournalEntry[],
  horizon: number,
  days: string[],
  dayIdx: Map<string, number>,
  caches: FactCaches = newFactCaches(),
): JournalFact[] {
  const endByAsOf = new Map<string, string | null>();
  return entries.map((e) => {
    if (!endByAsOf.has(e.asOf)) {
      const idx = dayIdx.get(e.asOf);
      const end = idx !== undefined && idx + horizon < days.length ? days[idx + horizon]! : null;
      endByAsOf.set(e.asOf, end);
    }
    const endDate = endByAsOf.get(e.asOf)!;
    if (endDate === null) {
      // 未到期：不查任何行情，纯函数会单列 pending
      return { entry: e, endDate: null, basePrice: null, endPrice: null, benchmarkReturn: null };
    }

    const benchKey = `${e.asOf}|${endDate}`;
    if (!caches.bench.has(benchKey)) {
      caches.bench.set(benchKey, queryBenchmark(q, e.asOf, endDate));
    }
    const baseKey = `${e.code}|${e.asOf}`;
    if (!caches.base.has(baseKey)) {
      caches.base.set(baseKey, queryBasePrice(q, e.code, e.asOf));
    }
    const endKey = `${e.code}|${e.asOf}|${endDate}`;
    if (!caches.end.has(endKey)) {
      caches.end.set(endKey, queryEndPrice(q, e.code, e.asOf, endDate));
    }

    return {
      entry: e,
      endDate,
      basePrice: caches.base.get(baseKey)!,
      endPrice: caches.end.get(endKey)!,
      benchmarkReturn: caches.bench.get(benchKey)!,
      dataNote: '按全市场交易日历对齐的统一窗口，无未来数据',
    };
  });
}

// ---------------------------------------------------------------------------
// 编排：完整一页复盘 / 逐窗口敏感度
// ---------------------------------------------------------------------------

/** 完整一页记分卡（主进程 review() 复用，口径与 Worker 完全一致） */
export function computeReview(
  q: JournalQuery,
  horizon: number,
  sourceFilter: JournalSourceFilter,
  generatedAt?: string,
): SignalJournalReview {
  const days = loadTradingDays(q);
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  const latestDate = days.length ? days[days.length - 1]! : null;
  const entries = loadEntries(q, sourceFilter);
  const facts = computeFacts(q, entries, horizon, days, dayIdx);
  return buildSignalJournalReview({ facts, horizon, latestDate, sourceFilter, generatedAt });
}

/**
 * 逐窗口敏感度：同一批冻结记录 × 多个 horizon，各查一次真实日 K、各调一次
 * buildSignalJournalReview（保证收益 / 基准 / verdict 口径一字不差），
 * 最后交给 buildWindowSensitivity 汇总。跨窗口共享 FactCaches 压掉重复 CTE。
 *
 * 这是主进程退化路径与 Worker 主路径**共同调用**的唯一编排入口。
 *
 * v0.9.33：新增**可选** onProgress 回调，每算完一个窗口报一次「已完成 N/total」。
 * 回调只带 done/total/horizon、绝不带收益 / verdict；它是不影响返回值的纯副作用，
 * 不传时行为与 v0.9.32 完全一致（验证脚本逐字段 JSON 一致断言不受影响）。
 * 主进程退化路径与 Worker 主路径都把同一个回调传进来，故 UI 进度语义一致。
 */
export function computeWindowSensitivity(
  q: JournalQuery,
  sourceFilter: JournalSourceFilter,
  horizons: number[],
  generatedAt?: string,
  onProgress?: WindowProgressCallback,
): WindowSensitivity {
  const hs = normalizeHorizons(horizons);
  const days = loadTradingDays(q);
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  const latestDate = days.length ? days[days.length - 1]! : null;
  const entries = loadEntries(q, sourceFilter);
  const caches = newFactCaches();

  // minSample 直接取纯函数返回，避免另写常量造成口径漂移
  let minSample = 30;
  const rows: WindowSensitivityRow[] = hs.map((h, i) => {
    const facts = computeFacts(q, entries, h, days, dayIdx, caches);
    const r = buildSignalJournalReview({
      facts,
      horizon: h,
      latestDate,
      sourceFilter,
      generatedAt,
    });
    minSample = r.summary.minSample;
    // 逐窗口进度：只报「第几个算完了」，不泄露任何中间结果（防 p-hacking）
    onProgress?.({ done: i + 1, total: hs.length, horizon: h });
    return {
      horizon: h,
      reviewed: r.summary.reviewed,
      pending: r.summary.pending,
      invalid: r.summary.invalid,
      avgExcess: r.summary.avgExcess,
      winRate: r.summary.winRate,
      tStat: r.summary.tStat,
      verdict: r.verdict,
      verdictLabel: r.verdictLabel,
      sufficient: r.summary.reviewed >= r.summary.minSample,
    };
  });
  return buildWindowSensitivity(rows, minSample, sourceFilter, hs, generatedAt);
}
