/**
 * Node 侧数据拉取编排器 —— 替代 python/baostock_fetcher.py 的写入路径（P3）。
 *
 * 设计前提（三条硬约束，来自 P2 对拍实测，改动前先看 docs/DATA_LAYER_MIGRATION.md §0.5）：
 *
 * ① **绝不重灌**：存量库是 baostock 的 qfq，腾讯是另一套 qfq，两者分红累积因子不同。
 *    实测 200 只 ×250 根：换源会让 37.54% 的行 close 改写。全量重灌既没必要又危险
 *    （2.5% 的票腾讯根本拿不到 qfq，重灌会把它们的历史整段抹掉）。
 *    → 故本文件只做「续拉」：`date < 库内最后一根` 的行**一律跳过不覆盖**。
 *
 * ② **amount 无源是既成事实**：腾讯 fqkline 只返回 6 字段（date/open/close/high/low/volume），
 *    没有成交额。新行 amount 写 0，再用腾讯快照（含当日成交额，单位万元）回填**当日**那根。
 *    → 绝不写 `volume × close` 估算：那是造假，违反「数据诚实化」铁律。
 *    → 历史行的 amount 保持 0，由 meta.amountCoverage 如实暴露给前端。
 *
 * ③ **可脱离 Electron 单测**：本文件不 import electron、不 import 原生模块（better-sqlite3），
 *    DB 与日志全部依赖注入。这样 P3 能在**副本库**上真跑 200 只写入验证，而不是靠语法检查交差。
 */
import {
  bootstrapDefaultProviders,
  fetchDailyBars,
  fetchSnapshot,
  fetchUniverse,
} from './providers/registry';
import {
  compareDailyClose,
  fetchSinaDailyClose,
  fetchTencentDailyClose,
} from './providers/crossSourceCheck';
import type { AdjustMode, ProviderBar, ProviderId, ProviderResult, QuoteItem } from './providers/types';
import {
  beginCheckpoint,
  finishCheckpoint,
  markCodeDone,
  type CheckpointSession,
} from './pullCheckpoint';
import type { PullProgress } from '@shared/types/ipc';

/** better-sqlite3 的最小子集 —— 只为让本文件不依赖原生模块类型 */
export interface SqliteLike {
  prepare(sql: string): SqliteStatementLike;
  exec(sql: string): unknown;
}

export interface SqliteStatementLike {
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
  run(...args: unknown[]): { changes: number };
}

export type PullMode = 'full' | 'incremental' | 'fill-missing';

export interface NodePullOptions {
  mode: PullMode;
  /** 目标标的数量；0 = 不截断（全市场） */
  universe: number;
  /**
   * 显式指定标的，跳过 resolveCodes 的名单/库内推导。
   * 用途：① 只更新自选股；② 离线验证（固定样本，可复现）。
   * 传了它时 mode 只影响 poolLimit 是否更新，不影响标的集合。
   */
  codes?: readonly string[];
  /** 单只回溯根数 */
  barsPerCode?: number;
  /** 拉取并发（实测腾讯 4~6 饱和） */
  concurrency?: number;
  /** 复权口径；默认 qfq（与存量库口径一致，改错会污染 369 万根） */
  adjust?: AdjustMode;
  /** 只统计不写库 */
  dryRun?: boolean;
  /** 是否用快照回填当日成交额（默认 true） */
  backfillAmount?: boolean;
  /**
   * 写库前跨源收盘价校验（默认 true）。
   * 仅对「本次真正要写的锚点日 / 新日期」比对；任一侧 unavailable 放行并记 degraded。
   * 传 false 可关闭，供 A/B 对照。
   */
  checkCrossSource?: boolean;
  /**
   * v0.9.75：标的级断点续拉（默认开）。
   * 传 false 可强制从清单第 0 只重跑（自检 / A/B 对照用）；正常业务路径不要关。
   */
  resume?: boolean;
}

/** 跨源差异超阈值、被跳过写入的单条明细 */
export interface CrossSourceBlockRecord {
  code: string;
  date: string;
  diffPct: number;
  tencentClose?: number;
  sinaClose?: number;
  reason: string;
}

export interface NodePullStats {
  /** 新插入的行数 */
  inserted: number;
  /** 更新（覆盖当日未完成那根）的行数 */
  updated: number;
  /** 因「库内已有该日期」而跳过的行数 —— P2 结论：不重灌，这是预期行为不是失败 */
  skippedExisting: number;
  /** 拉失败的标的数 */
  failed: number;
  /** 拿不到 qfq（响应只有 day 没有 qfqday）被跳过、保留库内原数据的标的数 */
  noAdjust: number;
  /** 用快照回填了当日成交额的标的数 */
  amountBackfilled: number;
  /** 本次目标标的数 */
  codes: number;
  /** 全市场名单总数（fill-missing/full 时才有） */
  universeSize: number | null;
  /** 实际使用的 provider（按成功次数降序） */
  providers: ProviderId[];
  /** 失败明细（最多 20 条，供日志） */
  failures: string[];
  /** 本次实际做了跨源比对的 code+date 数 */
  crossSourceChecked: number;
  /** 跨源差异 >0.5% 被阻止写入的 code+date 数 */
  crossSourceBlocked: number;
  /** 任一侧 unavailable、放行但降级的 code+date 数 */
  crossSourceDegraded: number;
  /** 被阻止写入的明细（code + date + 差异 + 两侧 close） */
  blocked: CrossSourceBlockRecord[];
  /** v0.9.72：由 TickFlow 兜底供数的标的数（主源故障时） */
  fallbackUsed: number;
  /** v0.9.72：兜底源与库内重叠根对拍不一致、整只拒绝写入的标的数 */
  fallbackRejected: number;
  /** v0.9.72：兜底拒绝/通过的样例（最多 20 条，供日志与 UI 明示） */
  fallbackSamples: string[];
  /** v0.9.75：本次是断点续拉时，断点前的已完成只数（否则 0） */
  resumedFrom: number;
}

export interface NodePullDeps {
  db: SqliteLike;
  onProgress?: (p: PullProgress) => void;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

const DEF = {
  barsPerCode: 320,
  concurrency: 5,
  adjust: 'qfq' as AdjustMode,
};

/**
 * 空闲看门狗（P4）：连续这么多秒没有任何「进度 / 日志 / 完成一只」的活动就判定数据源挂死。
 *
 * ⚠️ 为什么必须自己配看门狗：Node 的 fetch 在 TCP 半开（对端不回 FIN、也不回数据）时
 * **不会**触发超时，会一直挂着 —— 实测腾讯 fqkline 就有约 1.6% 的单只请求能进入这个状态，
 * 不设兜底的话整批 5400 只就永远停在 3% 进度上，用户只能干等或强杀。
 * 这里用「空闲」而不是「总时长」作判据：全市场拉取本来就可能跑几十分钟，只有**卡死**才该中止。
 *
 * 取值：默认 30s（15~30s 这个量级实测足够区分「网络抖动」和「真挂了」，
 * 单只正常耗时 40~700ms）；设成 0 或负数可关闭（自动化回归测试用）。
 */
function idleTimeoutMs(): number {
  const raw = Number(process.env.QUANTPILOT_IDLE_TIMEOUT_MS ?? 30_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

const NOOP_LOG: NonNullable<NodePullDeps['log']> = () => undefined;

function rowCount(v: unknown): number {
  if (v && typeof v === 'object' && 'c' in v) return Number((v as { c: unknown }).c) || 0;
  return 0;
}

/**
 * 单只票的写入。
 *
 * 只看「库内最后一根」这个锚点，语义三条：
 *   date <  锚点 → 跳过（历史不覆盖，P2 结论）
 *   date == 锚点 → UPSERT（当日可能未收盘，需要修正；amount 保留旧值）
 *   date >  锚点 → INSERT（这才是真正的"续拉"）
 */
function writeOne(
  db: SqliteLike,
  code: string,
  bars: ProviderBar[],
  dryRun: boolean,
): { inserted: number; updated: number; skipped: number } {
  const out = { inserted: 0, updated: 0, skipped: 0 };
  if (bars.length === 0) return out;

  const anchor = db
    .prepare('SELECT date AS date, close AS close, preClose AS preClose FROM daily WHERE code=? ORDER BY date DESC LIMIT 1')
    .get(code) as { date: string; close: number; preClose: number } | undefined;

  const upsert = db.prepare(
    `INSERT INTO daily(code,date,open,high,low,close,volume,amount,preClose)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(code,date) DO UPDATE SET
       open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
       volume=excluded.volume, preClose=excluded.preClose,
       -- v0.9.73：日K源给的 amount 是收盘终值，优先于快照盘中值；源没给(0)才保留旧值。
       -- 旧规则「只要已有 amount>0 就保留」会把盘中快照值永久钉死（12-02 错值根因）。
       amount=CASE WHEN excluded.amount > 0 THEN excluded.amount ELSE daily.amount END`,
  );
  const exists = db.prepare('SELECT 1 AS x FROM daily WHERE code=? AND date=?');

  // 库内最后一根的 close 是衔接基准：新行的 preClose 从它推导，保证与老序列自洽
  let prev = anchor ? Number(anchor.close) || 0 : 0;
  const asc = bars.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  for (const b of asc) {
    if (anchor && b.date < anchor.date) {
      out.skipped += 1;
      continue;
    }
    const isAnchor = anchor !== undefined && b.date === anchor.date;
    // 锚点行的前收保持库内原值（不该被改写）；新行的前收取上一根 close
    const preClose = isAnchor ? Number(anchor?.preClose) || 0 : prev > 0 ? prev : b.preClose;

    if (!dryRun) {
      if (!isAnchor) {
        upsert.run(code, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount, preClose);
        out.inserted += 1;
      } else {
        // 先判存，才能把 inserted / updated 分开统计（better-sqlite3 的 changes 不区分）
        if (exists.get(code, b.date)) {
          upsert.run(code, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount, preClose);
          out.updated += 1;
        } else {
          upsert.run(code, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount, preClose);
          out.inserted += 1;
        }
      }
    } else {
      // dry-run：靠 exists 判定归属，不写库
      if (exists.get(code, b.date)) out.updated += 1;
      else out.inserted += 1;
    }
    prev = b.close;
  }
  return out;
}

interface CrossSourceFilterResult {
  bars: ProviderBar[];
  checked: number;
  blocked: CrossSourceBlockRecord[];
  degraded: number;
}

/**
 * 单只最多比对几个日期。增量续拉通常只有 1~2 个日期，不受影响；
 * fill-missing 对新标的会返回 320 根，全查会打出 640 次 HTTP —— 这里只查最近 5 个待写日期，
 * 更早的新日期照常写入（不校验 ≠ 阻止），避免把校验变成全市场压测。
 */
const MAX_CROSS_SOURCE_DATES = 5;

/**
 * 写库前的跨源闸门：只对「本次真要写的日期」比对。
 *
 * 与 writeOne 的锚点语义严格对齐：date < 锚点 → 本来就不写，绝不让校验去阻止历史日期；
 * date == 锚点（UPSERT）/ date > 锚点（INSERT）→ 各做一次腾讯 vs 新浪不复权收盘价比对。
 * ⚠️ 这里刻意用 'none' 而不是 opts.adjust：新浪没有复权参数，只有两边同用不复权才可比；
 *    校验只是「数据质量闸门」，绝不拿对照源去写 qfq 库（LOCKED 不变）。
 */
async function filterBarsByCrossSource(
  db: SqliteLike,
  code: string,
  bars: ProviderBar[],
  log: NonNullable<NodePullDeps['log']>,
): Promise<CrossSourceFilterResult> {
  const out: CrossSourceFilterResult = { bars: [], checked: 0, blocked: [], degraded: 0 };
  const anchor = db
    .prepare('SELECT date AS date FROM daily WHERE code=? ORDER BY date DESC LIMIT 1')
    .get(code) as { date: string } | undefined;
  const candidateDates = new Set<string>();
  for (const b of bars) {
    if (anchor !== undefined && b.date < anchor.date) continue;
    candidateDates.add(b.date);
  }
  const targets = [...candidateDates].sort().slice(-MAX_CROSS_SOURCE_DATES);
  if (targets.length === 0) {
    out.bars = bars;
    return out;
  }

  const blockedDates = new Set<string>();
  for (const date of targets) {
    try {
      const [t, s] = await Promise.all([
        fetchTencentDailyClose(code, date),
        fetchSinaDailyClose(code, date),
      ]);
      const cmp = compareDailyClose({
        code,
        date,
        tencentClose: t.close,
        sinaClose: s.close,
      });
      out.checked += 1;
      if (cmp.degraded) {
        // unavailable 不是 mismatch：放行写入，但如实记账，别把数据源抖动伪装成「已校验」
        out.degraded += 1;
        log('warn', `[crossSource] ${code} ${date} ${cmp.reason}`);
        continue;
      }
      if (cmp.blockWrite) {
        blockedDates.add(date);
        out.blocked.push({
          code,
          date,
          diffPct: cmp.diffPct,
          tencentClose: t.close,
          sinaClose: s.close,
          reason: cmp.reason,
        });
        log('warn', `[crossSource] ${code} ${date} 已阻止写入：${cmp.reason}`);
      }
    } catch (e) {
      // 兜底：比较链路自身异常同样按 degraded 放行，绝不让校验故障反过来打断拉数
      out.checked += 1;
      out.degraded += 1;
      log('warn', `[crossSource] ${code} ${date} 校验异常，降级放行：${String(e)}`);
    }
  }
  out.bars = blockedDates.size === 0 ? bars : bars.filter((b) => !blockedDates.has(b.date));
  return out;
}

// ---------------------------------------------------------------------------
// v0.9.72：跨源兜底的重叠根对拍闸门
// ---------------------------------------------------------------------------

/** 对拍只需要四个价格字段；由调用方从库内取最近 5 根 */
export interface OverlapPriceBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** 兜底源允许的绝对价格偏差（元）：正常同口径只差 2 位小数四舍五入，1% 级别的复权因子漂移会被拦下 */
export const FALLBACK_PRICE_TOL = 0.05;
const FALLBACK_OVERLAP_DATES = 3;

export interface FallbackOverlapInput {
  provider: ProviderId;
  dbBars: readonly OverlapPriceBar[];
  fetchedBars: readonly ProviderBar[];
  tolerance?: number;
}

export interface FallbackOverlapResult {
  ok: boolean;
  reason: string;
  checkedDates: string[];
  worstDiff: number;
}

/**
 * 纯函数：兜底源写库前的重叠根对拍。
 *
 * 主源（tencent）直接放行 —— 它本来就是库内口径的定义者。
 * 兜底源（tickflow）虽然同声明 qfq，但不同实现的复权因子会漂移（实测 sh.600882 约 1%）：
 * 只有「与库内最近最多 3 个共同交易日的 OHLC 全部一致」才允许追加新根；
 * 无重叠日 / 任一根超差 → 整只拒绝，绝不写库、绝不覆盖历史。
 */
export function checkFallbackOverlap(input: FallbackOverlapInput): FallbackOverlapResult {
  const base: FallbackOverlapResult = { ok: true, reason: '', checkedDates: [], worstDiff: 0 };
  if (input.provider !== 'tickflow') return { ...base, reason: '主源无需跨源对拍' };

  const tol = Number.isFinite(input.tolerance) ? (input.tolerance as number) : FALLBACK_PRICE_TOL;
  const dbByDate = new Map(input.dbBars.map((b) => [b.date, b]));
  const fetchedByDate = new Map(input.fetchedBars.map((b) => [b.date, b]));
  const common = [...dbByDate.keys()]
    .filter((d) => fetchedByDate.has(d))
    .sort()
    .slice(-FALLBACK_OVERLAP_DATES);
  if (common.length === 0) {
    return {
      ...base,
      ok: false,
      reason: '兜底源与库内无重叠交易日，无法证明同口径（整只跳过，历史未改动）',
    };
  }

  let worstDiff = 0;
  for (const date of common) {
    const dbBar = dbByDate.get(date) as OverlapPriceBar;
    const fb = fetchedByDate.get(date) as ProviderBar;
    for (const key of ['open', 'high', 'low', 'close'] as const) {
      const a = Number(dbBar[key]);
      const b = Number(fb[key]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        return {
          ...base,
          ok: false,
          checkedDates: common,
          worstDiff,
          reason: `${date} ${key} 非有限数值，口径无法确认（整只跳过）`,
        };
      }
      const diff = Math.abs(a - b);
      worstDiff = Math.max(worstDiff, diff);
      if (diff > tol) {
        return {
          ...base,
          ok: false,
          checkedDates: common,
          worstDiff: diff,
          reason: `${date} ${key} 差异 ${diff.toFixed(4)} 元 > ${tol} 元，跨源口径不一致（整只跳过）`,
        };
      }
    }
  }
  return {
    ...base,
    checkedDates: common,
    worstDiff,
    reason: `重叠根对拍通过（${common.join('、')}，最大偏差 ${worstDiff.toFixed(4)} 元）`,
  };
}

/** 给任意 Promise 套一个硬超时（不取消底层请求，只看结果等不等得起） */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return p;
  return new Promise<T>((resolve, reject): void => {
    const timer = setTimeout((): void => {
      reject(new Error(`${label}超时（${ms}ms 未返回）`));
    }, ms);
    p.then(
      (v): void => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown): void => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** 目标标的清单：incremental = 库内已有；full / fill-missing = 全市场名单 */
async function resolveCodes(
  db: SqliteLike,
  mode: PullMode,
  universe: number,
  progress: (p: PullProgress) => void,
  log: NonNullable<NodePullDeps['log']>,
): Promise<{ codes: string[]; universeSize: number | null; names: Map<string, string> }> {
  const names = new Map<string, string>();
  if (mode === 'incremental') {
    const rows = db
      .prepare(
        'SELECT code AS code FROM daily GROUP BY code ORDER BY code' +
          (universe > 0 ? ' LIMIT ?' : ''),
      )
      .all(...(universe > 0 ? [universe] : [])) as { code: string }[];
    log('info', `[pullRunner] 增量模式：库内已有 ${rows.length} 只标的`);
    return { codes: rows.map((r) => r.code), universeSize: null, names };
  }

  progress({
    phase: 'code-list',
    done: 0,
    total: 0,
    bars: 0,
    message: '正在获取全市场名单…',
  });
  const u = await fetchUniverse(universe > 0 ? universe : undefined);
  if (!u.ok) {
    // 名单拿不到 = 本次无法定位目标，宁可空手返回也不要拿库内旧名单凑合（旧名单可能已退市）
    log('error', `[pullRunner] 全市场名单获取失败：${u.failure.kind} ${u.failure.message}`);
    return { codes: [], universeSize: null, names };
  }
  for (const it of u.value) names.set(it.code, it.name);

  let codes = u.value.map((it) => it.code);
  if (mode === 'fill-missing') {
    // 补名单：目标 = 全市场 − 库内已有
    const have = new Set(
      (db.prepare('SELECT code AS code FROM daily GROUP BY code').all() as { code: string }[]).map(
        (r) => r.code,
      ),
    );
    codes = codes.filter((c) => !have.has(c));
    log('info', `[pullRunner] 补名单：全市场 ${u.value.length} − 库内 ${have.size} = 待补 ${codes.length}`);
  }
  return { codes, universeSize: u.value.length, names };
}

/** 顺带维护 stocks 表：新标的要登记，否则选股池 JOIN 不到 */
function ensureStock(
  db: SqliteLike,
  code: string,
  name: string,
  dryRun: boolean,
): void {
  if (dryRun || name === '') return;
  const market = code.startsWith('sh.') ? 'sh' : code.startsWith('sz.') ? 'sz' : 'bj';
  db.prepare(
    `INSERT INTO stocks(code,name,industry,market) VALUES(?,?,?,?)
     ON CONFLICT(code) DO UPDATE SET name=excluded.name`,
  ).run(code, name, '', market);
}

/**
 * 用腾讯快照回填**当日**成交额。
 * 只补当日：快照没有历史成交额，历史行的 amount 只能保持 0（诚实缺口，见文件头约束②）。
 */
async function backfillTodayAmount(
  db: SqliteLike,
  latestDates: Map<string, string>,
  dryRun: boolean,
  log: NonNullable<NodePullDeps['log']>,
  timeoutMs: number,
): Promise<number> {
  if (dryRun || latestDates.size === 0) return 0;
  const codes = [...latestDates.keys()];
  let snap: ProviderResult<QuoteItem[]>;
  try {
    // 超时兜底：快照用的是和 K 线同一个 fetch（默认无超时），TCP 半开时会无限挂着
    snap = await withTimeout(fetchSnapshot(codes), timeoutMs, '快照回填');
  } catch (e) {
    const why = timeoutMs <= 0 ? String(e) : `${String(e)}（${timeoutMs}ms）`;
    log('warn', `[pullRunner] 快照回填放弃，当日成交额不补：${why}`);
    return 0;
  }
  if (!snap.ok) {
    log('warn', `[pullRunner] 快照获取失败，当日成交额不回填：${snap.failure.message}`);
    return 0;
  }
  const upd = db.prepare(
    'UPDATE daily SET amount=? WHERE code=? AND date=? AND (amount IS NULL OR amount<=0)',
  );
  let n = 0;
  for (const q of snap.value) {
    const d = latestDates.get(q.code);
    if (d === undefined) continue;
    if (q.amount <= 0) continue;
    // v0.9.73：盘中快照成交额不是终值，绝不能写进日线（12-02 错值根因）。
    // 有时间戳的源必须「快照日期==目标交易日 且 已过 15:05」；无时间戳的源维持旧行为。
    const snapAt = q.snapshotAt;
    if (snapAt && snapAt.length >= 12) {
      const snapDate = `${snapAt.slice(0, 4)}-${snapAt.slice(4, 6)}-${snapAt.slice(6, 8)}`;
      const hhmm = snapAt.slice(8, 12);
      if (snapDate !== d || hhmm < '1505') {
        log('warn', `[pullRunner] ${q.code} 快照时间 ${snapAt} 非 ${d} 收盘后，成交额不回填（避免盘中值冒充终值）`);
        continue;
      }
    }
    // 只回填本次写入的最新那根，避免拿实时快照去覆盖任意历史日
    const r = upd.run(q.amount, q.code, d);
    n += r.changes;
  }
  return n;
}

/**
 * 执行 Node 路径拉取。
 *
 * 单只失败**不影响整批**（全市场 5000+ 只里有几只挂掉是常态），
 * 但失败数会如实进 stats.failed，由上层决定要不要告警。
 */
export async function runNodePull(
  deps: NodePullDeps,
  opts: NodePullOptions,
): Promise<NodePullStats> {
  const { db } = deps;
  const progress = deps.onProgress ?? ((): void => undefined);
  const log = deps.log ?? NOOP_LOG;
  const barsPerCode = opts.barsPerCode ?? DEF.barsPerCode;
  const concurrency = Math.max(1, opts.concurrency ?? DEF.concurrency);
  const adjust = opts.adjust ?? DEF.adjust;
  const dryRun = opts.dryRun === true;
  const doBackfill = opts.backfillAmount !== false;
  const doCrossSourceCheck = opts.checkCrossSource !== false;

  const stats: NodePullStats = {
    inserted: 0,
    updated: 0,
    skippedExisting: 0,
    failed: 0,
    noAdjust: 0,
    amountBackfilled: 0,
    codes: 0,
    universeSize: null,
    providers: [],
    failures: [],
    crossSourceChecked: 0,
    crossSourceBlocked: 0,
    crossSourceDegraded: 0,
    blocked: [],
    fallbackUsed: 0,
    fallbackRejected: 0,
    fallbackSamples: [],
    resumedFrom: 0,
  };

  // 自包含：registry 的 providers 初始为空，不装配会导致 fetchDailyBars 直接 'exhausted'。
  // 幂等（重复注册同 id 会被忽略），调用方忘了装配也不会静默全失败。
  bootstrapDefaultProviders();

  const resolved =
    opts.codes !== undefined
      ? { codes: [...opts.codes], universeSize: null, names: new Map<string, string>() }
      : await resolveCodes(db, opts.mode, opts.universe, progress, log);
  // v0.9.75：清单必须稳定可复现 —— full/fill-missing 直接吃新浪名单返回顺序，
  // 不排序的话同一批票两次顺序不同，指纹对不上、断点永远失效。排序不改变任何业务语义。
  const codes = [...resolved.codes].sort();
  const { universeSize, names } = resolved;
  stats.codes = codes.length;
  stats.universeSize = universeSize;
  if (codes.length === 0) {
    progress({ phase: 'error', done: 0, total: 0, bars: 0, message: '未取到目标标的清单' });
    return stats;
  }

  // 显式 codes（自选股更新 / 离线测试）不参与全市场断点：否则一次「更新自选」会把
  // 正在进行的全量回填快照清掉。只有按 mode/universe 推导出来的任务才建 checkpoint。
  const useCheckpoint = opts.resume === true || (opts.resume !== false && opts.codes === undefined);
  let session: CheckpointSession | null = null;
  let pendingCodes = codes;
  let done = 0;
  let barsBase = 0;

  if (useCheckpoint) {
    session = beginCheckpoint(db, {
      mode: opts.mode,
      universe: opts.universe,
      codes,
      barsPerCode,
      adjust,
    });
    pendingCodes = session.pendingCodes;
    done = session.done;
    barsBase = session.bars;
    stats.resumedFrom = session.resumed ? session.done : 0;
    progress({
      phase: 'fetch',
      done,
      total: codes.length,
      bars: barsBase,
      message: session.resumed
        ? `断点续拉：已完成 ${done}/${codes.length} 只，本次继续剩余 ${pendingCodes.length} 只…`
        : `开始拉取 ${codes.length} 只标的的日 K（${adjust}）…`,
    });
    log(
      'info',
      `[pullRunner] ${session.resumed ? '断点续拉' : '新任务'} fingerprint=${session.fingerprint} done=${done}/${codes.length} pending=${pendingCodes.length}`,
    );
  } else {
    progress({
      phase: 'fetch',
      done: 0,
      total: codes.length,
      bars: 0,
      message: `开始拉取 ${codes.length} 只标的的日 K（${adjust}）…`,
    });
  }

  const hitCount = new Map<ProviderId, number>();
  const latestDates = new Map<string, string>();

  // 并发拉取；每只内部自带跨源重试，这里只负责收口与进度
  const pending = pendingCodes.map((code) => async (): Promise<void> => {
    const r = await fetchDailyBars(code, { limit: barsPerCode, adjust });
    if (!r.ok) {
      // no-data ≠ 故障：该源确实没有这只票的这个复权口径。
      // ⚠️ 旧注释写「近期大比例除权股专属」已被 2026-10-06 实测证伪（见 providers/types.ts 与
      // meta.knownAdjustBias 名单）：新端点（proxy.finance.qq.com）一直返回 qfqday，只是那几只票
      // 另有原因落到这里，不再按「除权股」归因。
      // 单列统计，不拉低「成功率」，也不写进 failures（它不是错误，是事实）。
      if (r.failure.kind === 'no-data') {
        stats.noAdjust += 1;
        return;
      }
      stats.failed += 1;
      if (stats.failures.length < 20) {
        stats.failures.push(`${code}: ${r.failure.kind} ${r.failure.message}`);
      }
      return;
    }
    hitCount.set(r.provider, (hitCount.get(r.provider) ?? 0) + 1);

    const bars = r.value;
    if (bars.length === 0) {
      // 拿不到 qfq（响应里只有 day 没有 qfqday）的票：跳过并保留库内原数据，绝不擦除
      stats.noAdjust += 1;
      if (stats.failures.length < 20) stats.failures.push(`${code}: 无 ${adjust} 数据，保留库内原值`);
      return;
    }

    // v0.9.72：兜底源只允许在「与库内重叠根同口径」时追加新根。
    // 对拍不过 = 整只跳过（不写锚点日、不覆盖历史），并如实计数给 UI。
    if (r.provider === 'tickflow') {
      const dbBars = db
        .prepare('SELECT date AS date, open AS open, high AS high, low AS low, close AS close FROM daily WHERE code=? ORDER BY date DESC LIMIT 5')
        .all(code) as OverlapPriceBar[];
      const guard = checkFallbackOverlap({ provider: r.provider, dbBars, fetchedBars: bars });
      if (!guard.ok) {
        stats.fallbackRejected += 1;
        if (stats.fallbackSamples.length < 20) stats.fallbackSamples.push(`${code}: ${guard.reason}`);
        log('warn', `[fallback] ${code} 拒绝兜底写入：${guard.reason}`);
        return;
      }
      stats.fallbackUsed += 1;
      log('info', `[fallback] ${code} 由 TickFlow 兜底，${guard.reason}`);
    }

    // 跨源闸门：只挡本次待写的 code+date；历史日期在 writeOne 里本来就被跳过
    const filtered = doCrossSourceCheck
      ? await filterBarsByCrossSource(db, code, bars, log)
      : { bars, checked: 0, blocked: [], degraded: 0 };
    stats.crossSourceChecked += filtered.checked;
    stats.crossSourceBlocked += filtered.blocked.length;
    stats.crossSourceDegraded += filtered.degraded;
    stats.blocked.push(...filtered.blocked);

    const w = writeOne(db, code, filtered.bars, dryRun);
    stats.inserted += w.inserted;
    stats.updated += w.updated;
    stats.skippedExisting += w.skipped;

    const last = filtered.bars.reduce((m, b) => (b.date > m ? b.date : m), filtered.bars[0]?.date ?? '');
    if (last !== '') latestDates.set(code, last);
    ensureStock(db, code, names.get(code) ?? '', dryRun);
  });

  // ------------------------------------------------------------------
  // 空闲看门狗：只要有任何活动（进度 / 日志 / 完成一只）就重置计时
  // ------------------------------------------------------------------
  const idleMs = idleTimeoutMs();
  let lastActivity = Date.now();
  let watchdogReject: ((e: Error) => void) | null = null;
  const watchdog = new Promise<never>((_resolve, reject): void => {
    watchdogReject = reject;
  });
  const touch = (): void => {
    lastActivity = Date.now();
  };
  const watchdogTimer =
    idleMs > 0
      ? setInterval((): void => {
          const idle = Date.now() - lastActivity;
          if (idle <= idleMs) return;
          const sec = Math.round(idle / 1000);
          const msg = `数据源无响应：已 ${sec}s 无任何进度输出（阈值 ${Math.round(idleMs / 1000)}s）`;
          log('error', `[pullRunner] ${msg}，本次拉取已中止（可用 QUANTPILOT_IDLE_TIMEOUT_MS=0 关闭看门狗）`);
          progress({ phase: 'error', done, total: codes.length, bars: barsBase + stats.inserted + stats.updated, message: msg });
          if (watchdogReject) watchdogReject(new Error(msg));
        }, 5_000)
      : null;

  try {
    // 自带并发上限的调度（不引三方库，与 providers/http.ts 的 mapLimit 同思路）
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= pending.length) return;
        const code = pendingCodes[i] as string;
        await (pending[i] as () => Promise<void>)();
        done += 1;
        touch();
        // v0.9.75：逐只落盘，中断时最后一只也算数；下次只拉剩余标的。
        if (session) {
          markCodeDone(db, session.jobId, code, done, barsBase + stats.inserted + stats.updated);
        }
        const ts = new Date().toISOString().slice(11, 19);
        if (done % 20 === 0 || done === codes.length) {
          progress({
            phase: 'fetch',
            done,
            total: codes.length,
            bars: barsBase + stats.inserted + stats.updated,
            message: `已拉取 ${done}/${codes.length} 只，新增 ${stats.inserted} 根（${ts}）`,
          });
        }
      }
    });
    // ⚠️ 必须是 race 不是 all：watchdog 正常时永远 pending，
    // 用 all 会把「K 线 1 秒拉完」的批次硬生生挂到 30s 超时才放行（P4 实测踩过）。
    // race 下：正常走完就往下走，看门狗先超时则中断整批，
    // 已进入的请求由 fetch 自身超时收尾，不会再拖着进程。
    await Promise.race([Promise.all(workers), watchdog]);
  } catch (e) {
    // 看门狗/异常中断：状态落 aborted 但**保留 done 明细**，下次同指纹点击即可续拉。
    if (session) {
      finishCheckpoint(db, session.jobId, false, done, barsBase + stats.inserted + stats.updated);
    }
    throw e;
  } finally {
    log('info', `[pullRunner] K 线阶段结束（done=${done}/${codes.length}），摘掉看门狗`);
    // K 线阶段结束 → 立刻摘掉看门狗。
    // ⚠️ 回填阶段绝不共用它：回填只是「补当日成交额」的可选优化，
    // 快照源慢/挂只该少补几行 amount，不该把已经拉完的整批结果一起判死（P4 实测踩过：60 只全拉完
    // 却因为回填卡住 30s，被看门狗连同抛出，用户眼看「什么都补上了却报失败」）。
    if (watchdogTimer !== null) clearInterval(watchdogTimer);
  }

  try {
    if (doBackfill) {
      // 独立超时（默认 20s，0=不限制）：快照源挂了就少补几行 amount 并 warn，
      // 绝不因此让「K 线已经全拉完」的整批结果变成一次失败。
      const snapMs = Number(process.env.QUANTPILOT_SNAPSHOT_TIMEOUT_MS ?? 20_000) || 0;
      stats.amountBackfilled = await backfillTodayAmount(
        db,
        latestDates,
        dryRun,
        log,
        snapMs > 0 ? snapMs : Infinity,
      );
    }

    stats.providers = [...hitCount.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);

    const totalBars = barsBase + stats.inserted + stats.updated;
    progress({
      phase: 'done',
      done: codes.length,
      total: codes.length,
      bars: totalBars,
      message: `完成：新增 ${stats.inserted} 根 / 更新 ${stats.updated} 根 / 失败 ${stats.failed} 只 / 跨源阻止 ${stats.crossSourceBlocked} 根 / 兜底 ${stats.fallbackUsed} 只（对拍拒绝 ${stats.fallbackRejected}）${stats.resumedFrom > 0 ? ` · 本次自 ${stats.resumedFrom} 只断点续拉` : ''}`,
    });
    log(
      'info',
      `[pullRunner] 完成 inserted=${stats.inserted} updated=${stats.updated} skipped=${stats.skippedExisting} failed=${stats.failed} noAdjust=${stats.noAdjust} amountBackfilled=${stats.amountBackfilled} crossChecked=${stats.crossSourceChecked} crossBlocked=${stats.crossSourceBlocked} crossDegraded=${stats.crossSourceDegraded} fallbackUsed=${stats.fallbackUsed} fallbackRejected=${stats.fallbackRejected} resumedFrom=${stats.resumedFrom}`,
    );
    if (session) {
      finishCheckpoint(db, session.jobId, true, codes.length, totalBars);
    }
    return stats;
  } catch (e) {
    if (session) {
      finishCheckpoint(db, session.jobId, false, done, barsBase + stats.inserted + stats.updated);
    }
    throw e;
  }
}

/** 库内 K 线总根数（供上层写 meta / 断言 barCount 不下降） */
export function barCount(db: SqliteLike): number {
  return rowCount(db.prepare('SELECT COUNT(*) c FROM daily').get());
}

/** 成交额覆盖率：真实有 amount 的行占比（换源后这个数会缓慢下降，如实暴露给前端） */
export function amountCoverage(db: SqliteLike): number {
  const total = rowCount(db.prepare('SELECT COUNT(*) c FROM daily').get());
  if (total === 0) return 0;
  const withAmount = rowCount(
    db.prepare('SELECT COUNT(*) c FROM daily WHERE amount IS NOT NULL AND amount > 0').get(),
  );
  return withAmount / total;
}
