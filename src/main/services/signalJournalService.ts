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
import { computeService } from './computeService';
import { dataService } from './dataService';
import { strategyService } from './strategyService';
import { buildSignalJournalReview, type JournalFact } from '../../../strategy/journalReview';
import { SCREEN_BARS } from '../../../strategy/dbPool';
import type { Signal } from '../../shared/types/signal';
import type {
  JournalEntry,
  JournalInsertRow,
  JournalSource,
  JournalSourceFilter,
  SignalJournalReview,
  SnapshotResult,
  JournalClearResult,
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
 * 冻结当前选股信号（live）。
 * 刻意调 strategyService.runScreener 而不是自己重算：冻结的必须是**用户屏幕上看到的那批结果**，
 * 且实时链路含板块真值；命中仪表盘的指纹缓存时毫秒级返回，不重复扫全市场。
 */
async function snapshotLive(req: { topN?: number }): Promise<SnapshotResult> {
  const topN = clampInt(req.topN, DEFAULT_TOP_N, 10, 100);
  const capturedAt = new Date().toISOString();
  try {
    const res = await strategyService.runScreener({}, topN);
    const asOf = res.dataDate;
    if (!asOf) return fail('live', '库内没有交易日，无法冻结信号（请先拉取历史数据）');
    const rows = toInsertRows(res.signals, asOf, 'live', capturedAt);
    const { written, skipped } = dataService.journalInsert(rows);
    const message =
      rows.length === 0
        ? `${asOf} 没有命中任何选股信号，本次没有可冻结的记录。`
        : `已冻结 ${written} 条真实信号（${asOf}，基于 ${res.dataDate ?? '—'} 数据）；重复 ${skipped} 条已忽略。`;
    log.info(`[signalJournal] live 冻结 ${written} 条 / 忽略 ${skipped} 条 · asOf=${asOf}`);
    return {
      ok: true,
      error: null,
      asOf,
      source: 'live',
      written,
      skipped,
      asOfCount: 1,
      perAsOf: [{ asOf, written, skipped }],
      worker: true,
      message,
    };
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

/** 事后复盘：读日志 → 查真实 K 线 → 纯函数汇总。全程只用已发生的数据 */
function review(req: { horizon?: number; source?: JournalSourceFilter }): SignalJournalReview {
  const horizon = clampInt(req.horizon, DEFAULT_HORIZON, 1, 60);
  const sourceFilter: JournalSourceFilter = req.source ?? 'all';
  const days = dataService.tradingDays();
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  const latestDate = days.length ? days[days.length - 1]! : null;

  const all: JournalEntry[] = dataService.journals();
  const entries = sourceFilter === 'all' ? all : all.filter((e) => e.source === sourceFilter);

  // 四类查库结果都按 key 缓存：同一 asOf / 同一 code 只查一次，避免几百条记录打几百次 SQL
  const endByAsOf = new Map<string, string | null>();
  const benchCache = new Map<string, number | null>();
  const baseCache = new Map<string, number | null>();
  const endCache = new Map<string, number | null>();

  const facts: JournalFact[] = entries.map((e) => {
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
    if (!benchCache.has(benchKey)) {
      benchCache.set(benchKey, dataService.journalBenchmark(e.asOf, endDate));
    }
    const baseKey = `${e.code}|${e.asOf}`;
    if (!baseCache.has(baseKey)) {
      baseCache.set(baseKey, dataService.journalBasePrice(e.code, e.asOf));
    }
    const endKey = `${e.code}|${e.asOf}|${endDate}`;
    if (!endCache.has(endKey)) {
      endCache.set(endKey, dataService.journalEndPrice(e.code, e.asOf, endDate));
    }

    return {
      entry: e,
      endDate,
      basePrice: baseCache.get(baseKey)!,
      endPrice: endCache.get(endKey)!,
      benchmarkReturn: benchCache.get(benchKey)!,
      dataNote: '按全市场交易日历对齐的统一窗口，无未来数据',
    };
  });

  return buildSignalJournalReview({ facts, horizon, latestDate, sourceFilter });
}

/** 清空日志：必须显式二次确认，避免误点抹掉唯一的可证伪记录 */
function clear(req: { confirm: boolean }): JournalClearResult {
  if (!req.confirm) return { ok: false, deleted: 0, error: '未确认，未清空（信号日志是不可重建的真实记录）' };
  const deleted = dataService.journalClear();
  log.info(`[signalJournal] 用户确认清空日志，删除 ${deleted} 条`);
  return { ok: true, deleted, error: null };
}

export const signalJournalService = {
  snapshotLive,
  snapshotReplay,
  review,
  clear,
};
