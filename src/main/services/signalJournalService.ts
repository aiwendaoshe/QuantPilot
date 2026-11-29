/**
 * 信号日志与事后复盘服务（v0.9.28）
 *
 * 编排四件事，自己不算数学、不写 SQL：
 *   snapshotLive  冻结「屏幕上那批真实选股结果」（走实时选股链路，含板块真值）
 *   snapshotReplay 批量历史重放（Worker 一次读池、多 asOf 切片，禁用板块真值防未来函数）
 *   review        读日志 → 查真实 K 线 → 交给 strategy/journalReview.ts 纯函数汇总
 *   clear         用户二次确认后清空
 *
 * 两条不能破的口径：
 *   ① live 与 replay 分开标注。replay 是事后重建，不是「软件当年真的推荐过」。
 *   ② 复盘窗口以**全市场交易日历**为准：asOf 之后第 horizon 个交易日是统一终点，
 *      个股与等权基准都用同一个终点，绝不拿不同长度的窗口互相比。
 */
import log from 'electron-log';
import { writeFileSync } from 'node:fs';
import { computeService } from './computeService';
import { dataService } from './dataService';
import { strategyService } from './strategyService';
// v0.9.32：查库 + 逐窗口复盘编排统一走共享模块（主进程 / Worker / 验证脚本同一份 SQL + 算法）
import {
  computeReview,
  computeWindowSensitivity,
  normalizeHorizons,
} from '../../../strategy/journalFacts';
import { buildJournalCsv, buildWindowSensitivityCsv } from '../../../strategy/journalCsv';
import { SCREEN_BARS } from '../../../strategy/dbPool';
import type { Signal } from '../../shared/types/signal';
import type { SchedulerConfig } from '../../shared/types/scheduler';
import type {
  JournalInsertRow,
  JournalSource,
  JournalSourceFilter,
  SignalJournalReview,
  SnapshotResult,
  JournalClearResult,
  AutoFreezeStatus,
  WindowSensitivity,
  JournalExportResult,
} from '../../shared/types/signalJournal';

const DEFAULT_TOP_N = 30;
const DEFAULT_HORIZON = 20;
const DEFAULT_STEP_DAYS = 15;
const DEFAULT_MAX_POINTS = 8;

function clampInt(v: number | undefined, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function atOrBefore(days: string[], date: string): string | null {
  for (let i = days.length - 1; i >= 0; i -= 1) {
    if (days[i]! <= date) return days[i]!;
  }
  return null;
}

function toInsertRows(
  signals: Signal[],
  asOf: string,
  source: JournalSource,
  capturedAt: string,
): JournalInsertRow[] {
  return signals
    // 防御未来函数：触发日晚于基准日的信号一律不冻结（正常链路下不会出现）
    .filter((s) => s.date <= asOf)
    .map((s) => ({
      capturedAt,
      asOf,
      source,
      code: s.code,
      name: s.name,
      strategyId: s.strategyId,
      signalType: s.type,
      score: s.score,
      price: s.price,
      reason: s.reason,
      extraJson: JSON.stringify(s.extra ?? {}),
    }));
}

function fail(source: JournalSource, error: string): SnapshotResult {
  return {
    ok: false,
    error,
    asOf: null,
    source,
    written: 0,
    skipped: 0,
    asOfCount: 0,
    perAsOf: [],
    worker: false,
    message: error,
  };
}

/**
 * 幂等冻结一批「已经算好的」信号 —— 不重跑选股，直接落库。
 * 供两条链路复用：
 *   ① snapshotLive：先跑实时选股（含板块真值）→ 再冻结屏幕上那批真实结果；
 *   ② autoFreezeTick：定时任务刚跑完选股 → 复用同一份结果，绝不为留痕再扫一遍全市场。
 * 复用同一份结果是诚实性要求：另起一次扫描可能因指纹/时点差异拿到「另一批」信号，
 * 那就不是「软件当时真实给出的结果」了。
 */
function freezeFromResult(
  signals: Signal[],
  asOf: string | null,
  source: JournalSource,
  capturedAt: string,
): SnapshotResult {
  if (!asOf) return fail(source, '库内没有交易日，无法冻结信号（请先拉取历史数据）');
  const rows = toInsertRows(signals, asOf, source, capturedAt);
  const { written, skipped } = dataService.journalInsert(rows);
  const message =
    rows.length === 0
      ? `${asOf} 没有命中任何选股信号，本次没有可冻结的记录。`
      : `已冻结 ${written} 条真实信号（${asOf}，基于库内最新交易日数据）；重复 ${skipped} 条已忽略。`;
  log.info(`[signalJournal] ${source} 冻结 ${written} 条 / 忽略 ${skipped} 条 · asOf=${asOf}`);
  return {
    ok: true,
    error: null,
    asOf,
    source,
    written,
    skipped,
    asOfCount: 1,
    perAsOf: [{ asOf, written, skipped }],
    // 信令来自实时选股链路（Worker 或指纹缓存）；冻结本身只做幂等 INSERT，不另起计算
    worker: true,
    message,
  };
}

/** 冻结当前选股信号（live）。命中仪表盘指纹缓存时毫秒级返回，不重复扫全市场。 */
async function snapshotLive(req: { topN?: number }): Promise<SnapshotResult> {
  const topN = clampInt(req.topN, DEFAULT_TOP_N, 10, 100);
  const capturedAt = new Date().toISOString();
  try {
    const res = await strategyService.runScreener({}, topN);
    return freezeFromResult(res.signals, res.dataDate, 'live', capturedAt);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[signalJournal] live 冻结失败:', msg);
    return fail('live', `冻结失败：${msg}`);
  }
}

/**
 * 批量历史重放（replay）：一次读池、多个 asOf 分别切片。
 * 采样点一律保证「之后至少还有 horizon 个交易日」，否则复盘全是 pending、没有统计意义。
 * Worker 不可用/失败时如实失败、不写任何记录 —— 绝不伪造样本。
 */
async function snapshotReplay(req: {
  from?: string;
  to?: string;
  stepDays?: number;
  maxPoints?: number;
  topN?: number;
  horizon?: number;
}): Promise<SnapshotResult> {
  const capturedAt = new Date().toISOString();
  const topN = clampInt(req.topN, DEFAULT_TOP_N, 10, 100);
  const horizon = clampInt(req.horizon, DEFAULT_HORIZON, 1, 60);
  const stepDays = clampInt(req.stepDays, DEFAULT_STEP_DAYS, 5, 60);
  const maxPoints = clampInt(req.maxPoints, DEFAULT_MAX_POINTS, 2, 16);

  const days = dataService.tradingDays();
  const latest = days.length ? days[days.length - 1]! : null;
  if (!latest || days.length < 60) {
    return fail('replay', '库内交易日不足 60 个，无法做有统计意义的历史重放（请先拉取历史数据）');
  }
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  /** 允许的最大基准日索引：其后必须还留够 horizon 个交易日 */
  const upperIdx = days.length - 1 - horizon;
  if (upperIdx < 1) return fail('replay', '库内数据太短，凑不出一个完整的复盘窗口');

  const fromDay = req.from ? atOrBefore(days, req.from) : days[Math.max(0, upperIdx - 240)]!;
  const toDay = req.to ? atOrBefore(days, req.to) : days[upperIdx]!;
  let fromIdx = fromDay ? (dayIdx.get(fromDay) ?? 0) : 0;
  let toIdx = toDay ? (dayIdx.get(toDay) ?? upperIdx) : upperIdx;
  toIdx = Math.min(toIdx, upperIdx);
  fromIdx = Math.max(0, Math.min(fromIdx, toIdx));

  // 从最新可用日往回按 stepDays 采样，再反转为升序
  const picks: string[] = [];
  for (let i = toIdx; i >= fromIdx && picks.length < maxPoints; i -= stepDays) {
    picks.push(days[i]!);
  }
  picks.reverse();
  if (picks.length < 2) {
    return fail('replay', '采样点不足 2 个，请把日期区间放宽或减小采样间隔');
  }

  // 每只要取够「最早 asOf + 策略所需样本」：SCREEN_BARS 已含约 250 根历史 + 裕量，再补上跨日跨度
  const firstIdx = dayIdx.get(picks[0]!) ?? 0;
  const lastIdx = dayIdx.get(picks[picks.length - 1]!) ?? upperIdx;
  const span = Math.max(0, lastIdx - firstIdx);
  const recentBars = Math.min(1500, SCREEN_BARS + span + 20);

  let res;
  try {
    res = await computeService.call({
      kind: 'journalReplay',
      dbPath: dataService.dbPath(),
      limit: dataService.poolLimit(),
      configs: strategyService.getConfig(),
      asOfList: picks,
      recentBars,
      topN,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[signalJournal] replay Worker 调用异常:', msg);
    return fail('replay', `后台重放失败：${msg}（未写入任何记录）`);
  }
  if (!res || !res.ok || res.kind !== 'journalReplay') {
    return fail('replay', '后台计算不可用或已超时，本次未写入任何记录（绝不伪造样本）');
  }

  const perAsOf: { asOf: string; written: number; skipped: number }[] = [];
  let written = 0;
  let skipped = 0;
  for (const snap of res.snapshots) {
    const rows = toInsertRows(snap.signals, snap.asOf, 'replay', capturedAt);
    const r = dataService.journalInsert(rows);
    written += r.written;
    skipped += r.skipped;
    perAsOf.push({ asOf: snap.asOf, written: r.written, skipped: r.skipped });
  }
  const message =
    `已重放 ${picks.length} 个历史基准日（${picks[0]} ~ ${picks[picks.length - 1]}），`
    + `冻结 ${written} 条 replay 样本，重复 ${skipped} 条已忽略。`
    + '注意：replay 是历史重建，不是软件当时真的推荐过。';
  log.info(
    `[signalJournal] replay 完成 ${picks.length} 个基准日 / ${written} 条 / 忽略 ${skipped} 条 · recentBars=${recentBars}`,
  );
  return {
    ok: true,
    error: null,
    asOf: picks[picks.length - 1]!,
    source: 'replay',
    written,
    skipped,
    asOfCount: picks.length,
    perAsOf,
    worker: true,
    message,
  };
}

/**
 * 事后复盘：读日志 → 查真实 K 线 → 纯函数汇总。全程只用已发生的数据。
 * v0.9.32 起查库与汇总统一委托共享模块 computeReview（主进程 db 句柄喂进去），
 * 与 Worker 的窗口敏感度走同一份 SQL + 同一个 buildSignalJournalReview，口径零漂移。
 */
function review(req: { horizon?: number; source?: JournalSourceFilter }): SignalJournalReview {
  const horizon = clampInt(req.horizon, DEFAULT_HORIZON, 1, 60);
  const sourceFilter: JournalSourceFilter = req.source ?? 'all';
  return computeReview(dataService.journalQuery(), horizon, sourceFilter);
}

/** 清空日志：必须显式二次确认，避免误点抹掉唯一的可证伪记录 */
function clear(req: { confirm: boolean }): JournalClearResult {
  if (!req.confirm) return { ok: false, deleted: 0, error: '未确认，未清空（信号日志是不可重建的真实记录）' };
  const deleted = dataService.journalClear();
  log.info(`[signalJournal] 用户确认清空日志，删除 ${deleted} 条`);
  return { ok: true, deleted, error: null };
}

// ---------------------------------------------------------------------------
// v0.9.29 · 收盘定时自动冻结
//
// 由 schedulerService 在「选股已完成、同一份真实结果还在手里」时调用，
// 复用 freezeFromResult 幂等落库，绝不为留痕再跑一次全市场扫描。
// 状态是**进程内内存态**：只反映本次启动以来的自动冻结动作，重启即清零，
// 如实标注，绝不伪装成持久统计；永久留痕以 signal_journal 表为准。
// ---------------------------------------------------------------------------
interface AutoFreezeMemory {
  last: AutoFreezeStatus['last'];
  totalRuns: number;
  totalWritten: number;
}

const autoFreezeMemory: AutoFreezeMemory = {
  last: null,
  totalRuns: 0,
  totalWritten: 0,
};

/**
 * 定时任务调用：把本次选股的真实结果冻结为 live 记录。
 * 任何异常都吞成一条失败留痕，绝不让自动冻结拖垮通知 / 飞书主流程。
 * @param signals 定时任务刚算出的信号（与推送给用户的是同一份）
 * @param asOf    本次选股所依赖的库内最新交易日
 */
function autoFreezeTick(signals: Signal[], asOf: string | null): void {
  const at = new Date().toISOString();
  autoFreezeMemory.totalRuns += 1;
  try {
    const r = freezeFromResult(signals, asOf, 'live', at);
    autoFreezeMemory.totalWritten += r.written;
    autoFreezeMemory.last = {
      at,
      asOf,
      written: r.written,
      skipped: r.skipped,
      ok: r.ok,
      error: r.ok ? null : r.error,
    };
    log.info(
      `[signalJournal] 定时自动冻结完成 · asOf=${asOf ?? '—'} 写入 ${r.written} 条 / 忽略 ${r.skipped} 条`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    autoFreezeMemory.last = { at, asOf, written: 0, skipped: 0, ok: false, error: msg };
    log.warn('[signalJournal] 定时自动冻结失败（不影响通知主流程）:', msg);
  }
}

/** 只读状态查询：把内存态与当前定时任务配置拼成 UI 可展示的诚实说明 */
function autoFreezeStatus(cfg: SchedulerConfig): AutoFreezeStatus {
  const schedule = `${String(cfg.hour).padStart(2, '0')}:${String(cfg.minute).padStart(2, '0')}`;
  const effective = cfg.enabled && cfg.autoFreeze;
  const note = effective
    ? `自动冻结已开启：定时任务在每日 ${schedule} 选股完成后，会把同一份真实结果幂等冻结为 live 记录（不重跑选股）。`
      + '仅当「应用正在运行 + 定时任务启用 + 到达触发时刻」三者同时满足才会留痕；'
      + '应用关闭、休眠、非交易日或当天未触发的日子不会自动补记录，也不会伪造。'
      + '同一交易日重复触发只会被 UNIQUE 约束忽略，不会灌水放大样本。'
    : cfg.enabled
      ? '定时任务已启用，但「收盘自动冻结」开关关闭 —— 当前只做选股与通知，不会自动往信号日志里写记录。'
        + '如需长期积累真实 track record，请在「设置 → 定时任务」里显式开启该开关。'
      : '定时任务未启用，自动冻结不会运行。需要「定时任务启用 + 收盘自动冻结开启」两者同时满足才会在每日触发时留痕。'
        + '开关默认关闭，是否让软件自动留痕完全由你决定。';
  return {
    schedulerEnabled: cfg.enabled,
    autoFreeze: cfg.autoFreeze,
    schedule,
    last: autoFreezeMemory.last,
    totalRuns: autoFreezeMemory.totalRuns,
    totalWritten: autoFreezeMemory.totalWritten,
    note: `${note} 上面的「最近一次 / 累计」是本次启动以来的内存统计，重启即清零；永久留痕以 signal_journal 表为准。`,
  };
}

// ---------------------------------------------------------------------------
// v0.9.31 窗口长度敏感度（同一批信号 × 多个持有期）
// v0.9.32 下放 Worker：日志攒多后 5 窗口 × CTE 重基准同步查库会卡死主界面，
//   改为优先丢给 Worker 线程计算；Worker 不可用/失败/超时则退化主进程同步算。
//
// 两条路径都调用 strategy/journalFacts.ts 的同一个 computeWindowSensitivity：
//   - 主路径 db 句柄 = Worker 内 openPoolDb(dbPath)（只读直连，主进程零数据克隆）
//   - 退化路径 db 句柄 = 主进程 dataService.journalQuery()
//   同一份共享 SQL（journalSql.ts）+ 同一个 buildSignalJournalReview，口径一字不差。
// ---------------------------------------------------------------------------

async function windowSensitivity(req: {
  source?: JournalSourceFilter;
  horizons?: number[];
}): Promise<WindowSensitivity> {
  const sourceFilter: JournalSourceFilter = req.source ?? 'all';
  const horizons = normalizeHorizons(req.horizons);
  const t0 = Date.now();

  // ① 主路径：Worker 线程查库 + 复盘，主进程 / UI 不被 CTE 重查询阻塞
  try {
    const res = await computeService.call({
      kind: 'windowSensitivity',
      dbPath: dataService.dbPath(),
      source: sourceFilter,
      horizons,
    });
    if (res && res.ok && res.kind === 'windowSensitivity' && res.result) {
      const elapsedMs = Date.now() - t0;
      log.info(
        `[signalJournal] 窗口敏感度 Worker 完成 · ${horizons.join('/')} 日 · ${elapsedMs}ms · via=worker`,
      );
      return { ...res.result, computeVia: 'worker', elapsedMs };
    }
    log.warn('[signalJournal] 窗口敏感度 Worker 无结果，退化主进程同步计算（同一份共享编排）');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[signalJournal] 窗口敏感度 Worker 异常，退化主进程同步计算:', msg);
  }

  // ② 退化路径：Worker 不可用/失败/超时 → 主进程同步算，如实标注，绝不静默改口径
  const fallback = computeWindowSensitivity(dataService.journalQuery(), sourceFilter, horizons);
  const elapsedMs = Date.now() - t0;
  log.info(
    `[signalJournal] 窗口敏感度主进程退化完成 · ${horizons.join('/')} 日 · ${elapsedMs}ms · via=main-fallback`,
  );
  return { ...fallback, computeVia: 'main-fallback', elapsedMs };
}

// ---------------------------------------------------------------------------
// v0.9.31 · 本地 CSV 导出（仅本地写盘、不联网、非投资建议）
//
// CSV 文本由 strategy/journalCsv.ts 纯函数生成（零 IO 可单测），
// 本层只负责：复用 review() 拿一页记分卡 → 生成文本 → 加 UTF-8 BOM 写盘。
// 保存框由 ipc-router 弹出，路径完全由用户选定，本层不猜路径、不联网、不上传。
// ---------------------------------------------------------------------------
function exportCsv(
  filePath: string,
  req: { horizon?: number; source?: JournalSourceFilter },
): JournalExportResult {
  try {
    const r = review(req);
    const text = buildJournalCsv(r);
    // UTF-8 BOM：Excel / WPS 打开中文不乱码
    const buf = Buffer.from(`\uFEFF${text}`, 'utf8');
    writeFileSync(filePath, buf);
    log.info(
      `[signalJournal] CSV 已导出：${filePath}（${r.rows.length} 条明细 / ${buf.length} 字节）`,
    );
    return {
      ok: true,
      canceled: false,
      path: filePath,
      bytes: buf.length,
      rows: r.rows.length,
      error: null,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[signalJournal] CSV 导出失败:', msg);
    return {
      ok: false,
      canceled: false,
      path: null,
      bytes: 0,
      rows: 0,
      error: `导出失败：${msg}`,
    };
  }
}

// ---------------------------------------------------------------------------
// v0.9.32 · 导出「全部窗口长度敏感度结果」为本地 CSV
//
// 复用 windowSensitivity()（同样 Worker 优先 + 主进程退化）拿整页结果，
// 再交给 buildWindowSensitivityCsv 纯函数生成文本 —— 文件自带完整口径与免责，
// 绝不导出「只有超额数字、没有免责」的裸表。窗口结果为空也如实写文件（rows=0），不伪造。
// 仅本地写盘、不联网、非投资建议。
// ---------------------------------------------------------------------------
async function exportWindowCsv(
  filePath: string,
  req: { source?: JournalSourceFilter; horizons?: number[] },
): Promise<JournalExportResult> {
  try {
    const ws = await windowSensitivity(req);
    const text = buildWindowSensitivityCsv(ws);
    const buf = Buffer.from(`\uFEFF${text}`, 'utf8');
    writeFileSync(filePath, buf);
    log.info(
      `[signalJournal] 窗口敏感度 CSV 已导出：${filePath}（${ws.rows.length} 行 / ${buf.length} 字节 / via=${ws.computeVia ?? '—'}）`,
    );
    return {
      ok: true,
      canceled: false,
      path: filePath,
      bytes: buf.length,
      rows: ws.rows.length,
      error: null,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[signalJournal] 窗口敏感度 CSV 导出失败:', msg);
    return {
      ok: false,
      canceled: false,
      path: null,
      bytes: 0,
      rows: 0,
      error: `导出失败：${msg}`,
    };
  }
}

export const signalJournalService = {
  snapshotLive,
  snapshotReplay,
  review,
  clear,
  autoFreezeTick,
  autoFreezeStatus,
  windowSensitivity,
  exportCsv,
  exportWindowCsv,
};
