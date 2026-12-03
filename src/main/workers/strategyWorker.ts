// 策略计算 Worker：与 Electron 完全解耦（只用 strategy/ 纯 TS + node:worker_threads），
// 由 tsconfig.worker.json 单独编译为 dist-electron/src/main/workers/strategyWorker.js。
// 禁止在此文件 import 任何 electron 模块。
//
// 性能关键：选股/回测不再依赖主进程把整池结构化克隆传进来（全市场 5400×320≈173 万根，
// 克隆峰值 0.5~1.5GB）。改为 Worker 自己直连同一份 quantpilot.db 流式读、流式算，
// 只把 ~20 条信号回传（审计 PID-02）。
import { parentPort } from 'node:worker_threads';
import { allStrategies } from '../../../strategy/registry';
import { runBacktest } from '../../../strategy/backtest';
import { buildConfigSnapshot } from '../../../strategy/configSnapshot';
import { aggregateSignals, aggregateByFamily, aggregateByStrategy } from '../../../strategy/aggregate';
// v0.9.59：家族分注解（在有 K 线的地方算，渲染层只消费）
import { annotateFamily, familyOfType } from '../../../strategy/familyScore';
// v0.9.61：策略专属分（每个策略自己的维度）+ 市场宽度状态（等权横截面，不预测）
import { annotateStrategyScore } from '../../../strategy/strategyScore';
import { buildMarketRegime, breadthSampleOf } from '../../../strategy/marketRegime';
import type {
  StrategyBoardBucket,
  ResonanceEntry,
  ResonanceAttribution,
  ResonanceRiskSummary,
  MarketRegime,
} from '../../../src/shared/types/ipc';
import type { HealthStatus } from '../../../src/shared/types/strategyHealth';
import { isRiskName, resolveDelistWindowOfBars } from '../../../strategy/delistGuard';
import { indexFinancial, verdictOfIndexed } from '../../../strategy/financialGuard';
import { computeLimitUpPool, finalizeLimitUpPool, limitUpStreak } from '../../../strategy/limitup';
import { computeSentiment } from '../../../strategy/sentiment';
import { computeResonanceRank } from '../../../strategy/resonance';
import { runWalkForward } from '../../../strategy/walkForward';
import { runParamRobustness } from '../../../strategy/paramRobustness';
import {
  computeWindowSensitivity,
  computeFacts,
  loadTradingDays,
  newFactCaches,
  asJournalQuery,
} from '../../../strategy/journalFacts';
import { buildSignalJournalReview } from '../../../strategy/journalReview';
// v0.9.73：首板回调顶层择时门禁与主进程同口径（同一张 index_daily 表）
import { applyFirstBoardIndexGate } from '../../../strategy/indexRegime';
import {
  buildConfigComparison,
  buildMemoryEntries,
  type ConfigVariantOutcome,
  type ReplaySnapshot,
} from '../../../strategy/journalConfigCompare';
import type { ConfigComparison } from '../../../src/shared/types/signalJournal';
import {
  openPoolDb,
  scanPool,
  loadBacktestPoolAt,
  loadFinancialRows,
  loadIndexCloses,
  clampPool,
  POOL_HARD_CAP,
  SCREEN_BARS,
} from '../../../strategy/dbPool';
import type { Signal, StrategyId } from '../../../src/shared/types/signal';
import type { StockMeta, StockSeries } from '../../../src/shared/types/stock';
import type { BacktestOptions, BacktestResult } from '../../../src/shared/types/backtest';
import type {
  LimitUpPoolResult,
  LimitUpRow,
  SentimentResult,
  ResonanceRankResult,
} from '../../../src/shared/types/ipc';
import type { WorkerRequest, WorkerResponse, WorkerProgressResponse } from './protocol';

/**
 * v0.9.73：Worker 侧注入首板回调的沪深300 MA20 顶层门禁。
 * 无 dbPath（外部已传 pool 的测试路径）时不注入 → 策略保持 fail-closed（0 信号），
 * 绝不把「拿不到指数」解释成放行。读表失败同样不注入。
 */
function injectFirstBoardGate(strategies: ReturnType<typeof allStrategies>, dbPath?: string): void {
  if (!dbPath) return;
  try {
    applyFirstBoardIndexGate(strategies, loadIndexCloses(openPoolDb(dbPath), 'sh000300'));
  } catch {
    // fail-closed：保持策略默认门禁
  }
}

/**
 * M2：板块当日涨幅热力图（code → 所属板块涨跌幅 %）。
 * Worker 直连 SQLite 查 sectors/sector_members，一次性载入小 Map（几千条），
 * 给实时选股的「板块」评分轴提供真值。表不存在/无数据 → 空 Map → 评分回退代理值。
 */
function sectorHeatMap(db: ReturnType<typeof openPoolDb>): Map<string, number> {
  const map = new Map<string, number>();
  try {
    const rows = db
      .prepare(
        `SELECT m.code AS code, s.change_pct AS pct
           FROM sector_members m JOIN sectors s ON s.id = m.sector_id`,
      )
      .all() as { code: string; pct: number }[];
    for (const r of rows) {
      // 一票多板块时取第一个（行业板块通常唯一）
      if (!map.has(r.code)) map.set(r.code, Number(r.pct));
    }
  } catch {
    // 表尚未建（首次运行未刷新板块）→ 空 Map，走代理值，不让选股崩
  }
  return map;
}

/** 选股：优先在 Worker 线程计算（不阻塞主进程/渲染进程），
 * Worker 不可用或失败时回退主进程同步计算。
 */
function handleScreener(
  req: Extract<WorkerRequest, { kind: 'screener' }>,
): {
  signals: Signal[];
  filteredCount: number;
  financialUnknown: number;
  financialExcluded: number;
  familyTotals?: Record<'trend' | 'reversal', number>;
  activeFamilies?: Array<'trend' | 'reversal'>;
  /** v0.9.61：分策略榜单 / 共振池 / 市场宽度（仅 board==='strategy' 时产出前两项） */
  buckets?: StrategyBoardBucket[];
  resonance?: ResonanceEntry[];
  /** v0.9.66：被剔除的同源伪共振条数 */
  pseudoResonanceDropped?: number;
  /** v0.9.68：当日共振池宏观归因 */
  resonanceAttribution?: ResonanceAttribution;
  /** v0.9.69：共振池风控门禁摘要 */
  resonanceRisk?: ResonanceRiskSummary;
  marketRegime?: MarketRegime | null;
} {
  const strategies = allStrategies();
  for (const s of strategies) {
    const cfg = req.configs.find((c) => c.id === s.id);
    if (cfg) s.setConfig(cfg);
  }
  // v0.9.73：首板回调顶层门禁 —— 与主进程 buildStrategies() 读同一张指数表
  injectFirstBoardGate(strategies, req.dbPath);
  /**
   * v0.9.59：本次真正参与选股的策略家族（去重 + 固定顺序）。
   * 前端据此决定显示哪几个视图：没启用任何反转策略就只给趋势视图，
   * 而不是画一个永远空着的「视图B」让用户以为没机会。
   */
  const activeFamilies: Array<'trend' | 'reversal'> = [];
  for (const s of strategies) {
    if (!s.getConfig().enabled) continue;
    const fam = familyOfType(s.meta.type);
    if (!activeFamilies.includes(fam)) activeFamilies.push(fam);
  }
  /** 榜单口径：缺省 = 分族；false = 单榜（资金路径，保持 v0.9.58 逐字行为） */
  const familySplit = req.familySplit !== false;
  /**
   * v0.9.61 仪表盘口径：strategy = 每个启用策略一个独立 Tab（各自 Top10）；
   * family = v0.9.59 的两族榜单（保留兼容）。资金路径 familySplit:false 优先，仍是单榜。
   */
  const board: 'strategy' | 'family' = req.board === 'strategy' ? 'strategy' : 'family';
  /** 策略 id → 家族/类型：空桶没有 signal 可反推，必须由注册表注入 */
  const typeOf = new Map(strategies.map((x) => [x.id, x.meta.type] as const));
  /** 本次启用的策略（顺序 = 注册表顺序），决定出几个 Tab、以及 0 信号也要出桶 */
  const enabledIds = strategies.filter((x) => x.getConfig().enabled).map((x) => x.id);
  /**
   * v0.9.69：主进程注入的逐策略健康度。缺省一律「未评估」——
   * 不把没跑过检验的策略冒充合格，也不拿「没数据」当红灯。
   */
  const healthOf = (id: StrategyId): HealthStatus | undefined => req.healthStatuses?.[id];
  /**
   * v0.9.71：单榜（资金路径）也要把**未截断**全量信号算出的共振池/风控字段随结果回传。
   * ★ 只附加信息字段，绝不改 `signals` 单榜顺序与截断 —— 冻结、纸面流水线的资金口径保持逐字不变。
   * ★ 定时任务因此能与仪表盘共用一次扫描：推送不再拿「旧单榜 Top10」冒充共振池。
   */
  const flatBoardExtras = (all: Signal[]) => {
    const regime = buildMarketRegime(breadth);
    const sb = aggregateByStrategy(all, {
      strategyOrder: enabledIds,
      familyOf: (id) => familyOfType(typeOf.get(id) ?? 'trend'),
      regimeState: regime?.state,
      healthOf,
    });
    return {
      buckets: sb.buckets,
      resonance: sb.resonance,
      pseudoResonanceDropped: sb.pseudoResonanceDropped,
      resonanceAttribution: sb.resonanceAttribution,
      resonanceRisk: sb.resonanceRisk,
      activeFamilies,
      marketRegime: regime,
    };
  };
  /**
   * 市场宽度样本：每只**通过口径过滤**的标的贡献一条（20 日收益 + 是否站上 MA20/MA60）。
   * 只做横截面统计，不参与任何打分，也不回写信号。
   */
  const breadth: Parameters<typeof buildMarketRegime>[0][number][] = [];
  /* ---- v0.9.44 口径过滤：在池扫描阶段就排除，而不是选完 TopN 再筛 ---- */
  const exSt = req.filter?.excludeSt === true;
  const exDelist = req.filter?.excludeDelisting === true;
  /* ---- v0.9.45 财报口径：连亏两年 / 净资产为负（按公告日做时点判定） ---- */
  const finOpts = {
    excludeTwoYearLoss: req.filter?.excludeTwoYearLoss !== false,
    excludeNegativeEquity: req.filter?.excludeNegativeEquity !== false,
  };
  // ★ 判据必须与 finOpts 完全一致（都用 !== false）。曾写成 === true，
  //   传部分 filter（字段缺省）时会出现「finOpts 说要排除、needFin 却没进分支」的静默分歧。
  const needFin = finOpts.excludeTwoYearLoss || finOpts.excludeNegativeEquity;
  /**
   * 财报事实索引（一次读进内存）。
   * ★ 懒加载：没开这两条口径就一行 SQL 都不打。
   * ★ 读不到（老库无表 / 文件被锁）→ 空索引 → 每股 verdict.known=false → 不排除但计数。
   */
  let finIndex: Map<string, import('../../../src/shared/types/financial').FinancialRow[]> | null = null;
  const financialIndexOf = (): Map<string, import('../../../src/shared/types/financial').FinancialRow[]> => {
    if (finIndex) return finIndex;
    let rows: import('../../../src/shared/types/financial').FinancialRow[] = [];
    try {
      if (req.dbPath) rows = loadFinancialRows(openPoolDb(req.dbPath));
    } catch {
      rows = [];
    }
    finIndex = indexFinancial(rows);
    return finIndex;
  };
  let filteredCount = 0;
  /** 财报未知（无数据）的标的数 —— 必须如实回报，否则「排除 0 只」会被读成「市场很干净」 */
  let financialUnknown = 0;
  let financialExcluded = 0;
  /**
   * 该标的是否应在选股池阶段被排除。
   * @param allBars 该股**未按 asOf 切片**的完整（最近 N 根）序列 ——
   *   退市整理期窗口必须用「数据末尾」来定，用切片后的序列会把窗口判错：
   *   回补历史日时切片末根 = asOf，与退市日相隔很远，窗口就永远判不出来。
   */
  const excludedBy = (
    meta: { code: string; name: string; outDate?: string | null },
    allBars: { date: string }[],
    asOf?: string,
  ): string | null => {
    if (exSt && isRiskName(meta.name)) return 'ST/风险警示';
    if (exDelist) {
      const win = resolveDelistWindowOfBars(allBars as never, meta.outDate);
      if (win) {
        const cutoff = asOf || (allBars.length ? allBars[allBars.length - 1]!.date : '');
        const inTail = Boolean(cutoff) && win.dates.includes(cutoff);
        const afterTail = Boolean(cutoff) && cutoff > win.lastBarDate;
        if (inTail || afterTail) return '退市整理期/已退市';
      }
    }
    if (needFin) {
      const cutoff = asOf || (allBars.length ? allBars[allBars.length - 1]!.date : '');
      if (!cutoff) return null;
      const v = verdictOfIndexed(financialIndexOf(), meta.code, cutoff, finOpts);
      if (!v.known) {
        financialUnknown += 1;
        return null; // ★ 不知道就不排除（但已计数，UI 会显示「财报未知 N 只」）
      }
      if (v.excluded) {
        financialExcluded += 1;
        return `财报口径：${v.reason}`;
      }
    }
    return null;
  };
  // M2：板块当日涨幅热力图（实时选股专用；回测不注入，避免未来函数）
  // 审计修复（2026-11-29）：asOf 历史回看时也**禁用**真值注入——
  // sectors 表只存最新快照，用 T+N 的板块涨幅去评 T 日的 bar 是教科书式未来函数。
  // 历史回看一律回退 scoring.ts 的价格派生代理值（sectorReal=false，UI 如实标注低置信度）。
  const heat =
    req.dbPath && !req.asOf
      ? sectorHeatMap(openPoolDb(req.dbPath))
      : new Map<string, number>();
  const withSector = (m: StockMeta): StockMeta =>
    heat.size > 0 ? { ...m, sectorChangePct: heat.get(m.code) ?? null } : m;
  /** 标注该信号的板块轴是否用了真值（供 UI 如实说明） */
  const markSectorReal = (sig: Signal, code: string): void => {
    if (sig.breakdown) sig.sectorReal = heat.has(code);
  };

  // 兜底/测试：主进程已传 pool，则直接就地算（不碰库）
  if (req.pool) {
    const signals: Signal[] = [];
    const filtered = new Set<string>();
    for (const series of req.pool) {
      const asOf = req.asOf;
      // 排除判定按「每只票一次」做，不放进策略循环（否则 6 个策略各算一遍，纯浪费）
      if (excludedBy(series.meta, series.bars, asOf)) {
        filtered.add(series.meta.code);
        continue;
      }
      const bars = asOf ? series.bars.filter((b) => b.date <= asOf) : series.bars;
      if (bars.length === 0) continue;
      const sample = breadthSampleOf(bars);
      if (sample) breadth.push(sample);
      for (const strat of strategies) {
        if (!strat.getConfig().enabled) continue;
        const sig = strat.generateSignal(bars, withSector(series.meta));
        if (sig) {
          markSectorReal(sig, series.meta.code);
          annotateFamily(sig, bars);
          annotateStrategyScore(sig, bars);
          signals.push(sig);
        }
      }
    }
    // v0.9.59：flat 口径（纸面流水线/定时任务）与 v0.9.58 逐字一致，不悄悄改资金路径。
    // v0.9.71：只附加共振/风控信息字段，signals 仍是原来的单榜 TopN。
    if (!familySplit) {
      return {
        signals: aggregateSignals(signals).slice(0, req.topN),
        filteredCount: filtered.size,
        financialUnknown,
        financialExcluded,
        ...flatBoardExtras(signals),
      };
    }
    if (board === 'strategy') {
      const regime = buildMarketRegime(breadth);
      const sb = aggregateByStrategy(signals, {
        strategyOrder: enabledIds,
        familyOf: (id) => familyOfType(typeOf.get(id) ?? 'trend'),
        regimeState: regime?.state,
        healthOf,
      });
      return {
        signals: sb.buckets.flatMap((b) => b.signals),
        buckets: sb.buckets,
        resonance: sb.resonance,
        pseudoResonanceDropped: sb.pseudoResonanceDropped,
        resonanceAttribution: sb.resonanceAttribution,
        resonanceRisk: sb.resonanceRisk,
        filteredCount: filtered.size,
        financialUnknown,
        financialExcluded,
        activeFamilies,
        marketRegime: regime,
      };
    }
    const agg = aggregateByFamily(signals, req.topN);
    return {
      signals: agg.signals,
      filteredCount: filtered.size,
      financialUnknown,
      financialExcluded,
      familyTotals: agg.totals,
      activeFamilies,
      marketRegime: buildMarketRegime(breadth),
    };
  }

  // 主路径：Worker 直连 SQLite 流式取池 + 流式算信号（内存仅驻留「当前一只」K 线）
  if (!req.dbPath) throw new Error('[worker] 选股请求既未提供 pool 也未提供 dbPath');
  const db = openPoolDb(req.dbPath);
  const cap = clampPool(req.limit ?? 0, POOL_HARD_CAP);
  const recent = req.recentBars ?? SCREEN_BARS;
  const asOf = req.asOf;
  const signals: Signal[] = [];
  filteredCount = 0; // 池分支若未走到，这里重置一次，保证计数只反映本路径
  scanPool(
    db,
    { cap, asOf, order: 'desc', recentBars: recent },
    (meta, revBars) => {
      const bars = revBars.slice().reverse(); // 逆序取最近 N → 反转为升序
      // 排除判定用**未切片**的 bars（见 excludedBy 注释）；asOf 由它自己判断落点
      if (excludedBy(meta, bars, asOf)) {
        filteredCount += 1;
        return;
      }
      const slice = asOf ? bars.filter((b) => b.date <= asOf) : bars;
      if (slice.length === 0) return;
      const sample = breadthSampleOf(slice);
      if (sample) breadth.push(sample);
      for (const strat of strategies) {
        if (!strat.getConfig().enabled) continue;
        const sig = strat.generateSignal(slice, withSector(meta));
        if (sig) {
          markSectorReal(sig, meta.code);
          annotateFamily(sig, slice);
          annotateStrategyScore(sig, slice);
          signals.push(sig);
        }
      }
    },
  );
  if (!familySplit) {
    return {
      signals: aggregateSignals(signals).slice(0, req.topN),
      filteredCount,
      financialUnknown,
      financialExcluded,
      ...flatBoardExtras(signals),
    };
  }
  if (board === 'strategy') {
    const regime = buildMarketRegime(breadth);
    const sb = aggregateByStrategy(signals, {
      strategyOrder: enabledIds,
      familyOf: (id) => familyOfType(typeOf.get(id) ?? 'trend'),
      regimeState: regime?.state,
      // v0.9.71：主扫描路径过去漏传健康度，只有 pool 路径有一票否决 → 同一份共振两套判决。
      healthOf,
    });
    return {
      signals: sb.buckets.flatMap((b) => b.signals),
      buckets: sb.buckets,
      resonance: sb.resonance,
      pseudoResonanceDropped: sb.pseudoResonanceDropped,
      resonanceAttribution: sb.resonanceAttribution,
      resonanceRisk: sb.resonanceRisk,
      filteredCount,
      financialUnknown,
      financialExcluded,
      activeFamilies,
      marketRegime: regime,
    };
  }
  const agg = aggregateByFamily(signals, req.topN);
  return {
    signals: agg.signals,
    filteredCount,
    financialUnknown,
    financialExcluded,
    familyTotals: agg.totals,
    activeFamilies,
    marketRegime: buildMarketRegime(breadth),
  };
}

/**
 * v0.9.28 信号日志批量历史重放：一次读池，对多个 asOf 分别切片生成信号。
 *
 * 为什么不循环调 screener：全市场读一次池约 25 秒，重放 8 个历史日若各扫一次要 3 分钟以上。
 * 这里只读一次池，按每只股票的升序 K 线对每个 asOf 做 <= 截断，分别喂给策略。
 *
 * ⚠️ 历史回看一律**禁用板块真值注入**（sectors 表只存最新快照，用 T+N 的板块涨幅
 * 去评 T 日的 bar 是教科书式未来函数），与 handleScreener 的 asOf 分支口径完全一致：
 * 评分「板块」轴自动回退价格派生代理值（sectorReal=false）。
 * 每个 asOf 桶独立聚合（同股多策略合并），互不影响，绝不会串日期。
 */
function handleJournalReplay(
  req: Extract<WorkerRequest, { kind: 'journalReplay' }>,
): { asOf: string; signals: Signal[] }[] {
  const strategies = allStrategies();
  for (const s of strategies) {
    const cfg = req.configs.find((c) => c.id === s.id);
    if (cfg) s.setConfig(cfg);
  }
  if (!req.dbPath) throw new Error('[worker] 历史重放请求缺少 dbPath');
  if (req.asOfList.length === 0) return [];

  injectFirstBoardGate(strategies, req.dbPath);
  const db = openPoolDb(req.dbPath);
  const cap = clampPool(req.limit ?? 0, POOL_HARD_CAP);
  const maxAsOf = req.asOfList.reduce((a, b) => (a > b ? a : b), '');
  const recent = req.recentBars ?? SCREEN_BARS;
  const topN = req.topN ?? 30;
  const buckets = req.asOfList.map((asOf) => ({ asOf, signals: [] as Signal[] }));

  scanPool(
    db,
    { cap, asOf: maxAsOf, order: 'desc', recentBars: recent },
    (meta, revBars) => {
      const bars = revBars.slice().reverse(); // SQL 逆序取最近 N → 反转为升序
      for (const bucket of buckets) {
        const slice = bars.filter((b) => b.date <= bucket.asOf);
        if (slice.length === 0) continue;
        for (const strat of strategies) {
          if (!strat.getConfig().enabled) continue;
          // 刻意不注入 withSector：历史回看禁用板块真值，防未来函数
          const sig = strat.generateSignal(slice, meta);
          if (sig) bucket.signals.push(sig);
        }
      }
    },
  );

  return buckets.map((b) => ({
    asOf: b.asOf,
    signals: aggregateSignals(b.signals).slice(0, topN),
  }));
}

/** 涨停池：Worker 直连 SQLite 流式扫（兜底 pool 由主进程预取传入） */
function handleLimitup(
  req: Extract<WorkerRequest, { kind: 'limitup' }>,
): LimitUpPoolResult {
  if (req.pool) {
    // 兜底/测试路径：主进程已读好的池逐只算（computeLimitUpPool 面向 db，这里内联等价逻辑）
    const rows: LimitUpRow[] = [];
    let latestDate = '';
    for (const series of req.pool) {
      const bars = series.bars;
      if (bars.length > 0 && bars[bars.length - 1].date > latestDate) {
        latestDate = bars[bars.length - 1].date;
      }
      const hit = limitUpStreak(series.meta.code, series.meta.name, bars, req.asOf);
      if (hit) {
        let endIdx = bars.length - 1;
        if (req.asOf) {
          while (endIdx >= 0 && bars[endIdx].date > req.asOf) endIdx--;
        }
        rows.push({
          ...hit,
          industry: series.meta.industry,
          amount: endIdx >= 0 ? bars[endIdx].amount : 0,
        });
      }
    }
    return finalizeLimitUpPool(rows, latestDate, req.asOf);
  }
  if (!req.dbPath) throw new Error('[worker] 涨停池请求既未提供 pool 也未提供 dbPath');
  return computeLimitUpPool(openPoolDb(req.dbPath), {
    limit: req.limit,
    asOf: req.asOf,
  });
}

/** 情绪看板（M3）：Worker 直连 SQLite 流式扫（纯本地算，零新数据源） */
function handleSentiment(
  req: Extract<WorkerRequest, { kind: 'sentiment' }>,
): SentimentResult {
  if (!req.dbPath) throw new Error('[worker] 情绪请求未提供 dbPath');
  return computeSentiment(openPoolDb(req.dbPath), {
    limit: req.limit,
    asOf: req.asOf,
    historyDays: req.historyDays,
  });
}

/** 全市场共振排行（v0.9.23）：Worker 直连 SQLite 流式扫，主进程零克隆 */
function handleResonanceRank(
  req: Extract<WorkerRequest, { kind: 'resonanceRank' }>,
): ResonanceRankResult {
  if (!req.dbPath) throw new Error('[worker] 共振排行请求未提供 dbPath');
  return computeResonanceRank(openPoolDb(req.dbPath), {
    limit: req.limit,
    topN: req.topN,
    asOf: req.asOf,
  });
}

/** walk-forward 样本外检验（v0.9.25）：Worker 直连 SQLite 读全量历史，多次回测 + 双基准 */
function handleWalkForward(
  req: Extract<WorkerRequest, { kind: 'walkForward' }>,
): ReturnType<typeof runWalkForward> {
  const strat = allStrategies().find((s) => s.id === req.strategyId);
  if (!strat) throw new Error(`未知策略: ${req.strategyId}`);
  if (req.configs) {
    const cfg = req.configs.find((c) => c.id === req.strategyId);
    if (cfg) strat.setConfig(cfg);
  }
  let pool: StockSeries[];
  if (req.pool) {
    pool = req.pool;
  } else {
    if (!req.dbPath) throw new Error('[worker] walk-forward 请求既未提供 pool 也未提供 dbPath');
    // v0.9.46：按检验起点构造时点存活池，起点在市、区间内退市的样本必须留在池里。
    // config 的起止日可选，缺省时 loadBacktestPoolAt 自动回落到库内首/末交易日。
    pool = loadBacktestPoolAt(openPoolDb(req.dbPath), req.limit ?? 0, {
      asOf: req.config.startDate ?? '',
      endDate: req.config.endDate ?? '',
    }).pool;
  }
  injectFirstBoardGate([strat], req.dbPath);
  return runWalkForward(strat, pool, req.config);
}

/** 参数稳健性热力图（v0.9.26）：Worker 读一次池，网格每格复用跑回测 */
function handleParamRobustness(
  req: Extract<WorkerRequest, { kind: 'paramRobustness' }>,
): ReturnType<typeof runParamRobustness> {
  const strat = allStrategies().find((s) => s.id === req.strategyId);
  if (!strat) throw new Error(`未知策略: ${req.strategyId}`);
  if (req.configs) {
    const cfg = req.configs.find((c) => c.id === req.strategyId);
    if (cfg) strat.setConfig(cfg);
  }
  let pool: StockSeries[];
  if (req.pool) {
    pool = req.pool;
  } else {
    if (!req.dbPath) throw new Error('[worker] 热力图请求既未提供 pool 也未提供 dbPath');
    // v0.9.46：网格每格复用同一份池，池口径同样按回测起点做时点过滤（与主回测一致）。
    pool = loadBacktestPoolAt(openPoolDb(req.dbPath), req.limit ?? 0, {
      asOf: req.config.startDate,
      endDate: req.config.endDate,
    }).pool;
  }
  injectFirstBoardGate([strat], req.dbPath);
  return runParamRobustness(strat, pool, req.config);
}

/**
 * 窗口长度敏感度（v0.9.32）：把「5 个窗口 × 重 CTE 基准」的查库 + 复盘从主进程搬到 Worker，
 * 主界面不再被同步查库卡住。刻意复用 strategy/journalFacts.ts 的共享编排 ——
 * 与主进程退化路径同一份 SQL（journalSql.ts）、同一个 buildSignalJournalReview 算法，
 * 绝不为了「跑在 Worker 里」另写简化口径。Worker 直连只读 db，主进程零数据克隆。
 *
 * v0.9.33：onProgress 每算完一个窗口由共享编排回调一次，这里转成一条中间进度消息
 * 发回主进程（只带 done/total/horizon，绝不带该窗口的超额 / 结论）。
 */
function handleWindowSensitivity(
  req: Extract<WorkerRequest, { kind: 'windowSensitivity' }>,
  onProgress?: (p: WorkerProgressResponse['payload']) => void,
): ReturnType<typeof computeWindowSensitivity> {
  if (!req.dbPath) throw new Error('[worker] 窗口敏感度请求缺少 dbPath');
  const q = asJournalQuery(openPoolDb(req.dbPath));
  return computeWindowSensitivity(q, req.source ?? 'all', req.horizons ?? [], undefined, onProgress);
}

/**
 * 配置快照对比（v0.9.34）：**一次读池**，对 (配置组 × asOf) 每个切片分别生成信号，
 * 再用与主记分卡完全相同的共享编排（journalFacts.computeFacts + buildSignalJournalReview）
 * 逐组复盘，最后交给 buildConfigComparison 组装。全程纯内存、绝不写 signal_journal 表。
 *
 * ⚠️ 关键口径保证（与 v0.9.32 一脉相承）：
 *   - 三组配置各自用**独立的策略实例**（setConfig 会改实例状态，绝不共享实例导致串味）；
 *   - 所有组共用同一个只读 db 句柄、同一份交易日历 days、同一组 FactCaches ——
 *     base/end 按 (code,asOf) 缓存、bench 按 (asOf,endDate) 缓存，与配置组无关，可安全共享，
 *     省掉重复的等权基准 CTE 重查询；
 *   - 历史回看一律**禁用板块真值注入**（与 handleJournalReplay 一致，防未来函数）。
 */
function handleConfigComparison(
  req: Extract<WorkerRequest, { kind: 'configComparison' }>,
): ConfigComparison {
  if (!req.dbPath) throw new Error('[worker] 配置对比请求缺少 dbPath');
  const db = openPoolDb(req.dbPath);
  const q = asJournalQuery(db);
  const days = loadTradingDays(q);
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  const latestDate = days.length ? days[days.length - 1]! : null;
  const cap = clampPool(req.limit ?? 0, POOL_HARD_CAP);
  const maxAsOf = req.asOfList.reduce((a, b) => (a > b ? a : b), '');
  const recent = req.recentBars ?? SCREEN_BARS;
  const topN = req.topN ?? 30;

  // 每组配置：独立策略实例 + 每个 asOf 一个信号桶
  const groups = req.variants.map((v) => {
    const strategies = allStrategies();
    for (const s of strategies) {
      const cfg = v.configs.find((c) => c.id === s.id);
      if (cfg) s.setConfig(cfg);
    }
    injectFirstBoardGate(strategies, req.dbPath);
    return {
      variant: v,
      strategies: strategies.filter((s) => s.getConfig().enabled),
      buckets: req.asOfList.map((asOf) => ({ asOf, signals: [] as Signal[] })),
    };
  });

  scanPool(
    db,
    { cap, asOf: maxAsOf, order: 'desc', recentBars: recent },
    (meta, revBars) => {
      const bars = revBars.slice().reverse(); // SQL 逆序取最近 N → 反转为升序
      for (const g of groups) {
        for (const bucket of g.buckets) {
          const slice = bars.filter((b) => b.date <= bucket.asOf);
          if (slice.length === 0) continue;
          for (const strat of g.strategies) {
            // 刻意不注入 withSector：历史回看禁用板块真值，防未来函数
            const sig = strat.generateSignal(slice, meta);
            if (sig) bucket.signals.push(sig);
          }
        }
      }
    },
  );

  // 所有组共用同一组 FactCaches（与配置无关），省掉重复的等权基准 CTE
  const caches = newFactCaches();
  const capturedAt = new Date().toISOString();
  let minSample = 30;
  const outcomes: ConfigVariantOutcome[] = groups.map((g) => {
    const snapshots: ReplaySnapshot[] = g.buckets.map((b) => ({
      asOf: b.asOf,
      signals: aggregateSignals(b.signals).slice(0, topN),
    }));
    // 纯内存 JournalEntry[]（恒 replay、不落库）→ 共享查库编排 → 同一个 buildSignalJournalReview
    const entries = buildMemoryEntries(snapshots, capturedAt);
    const facts = computeFacts(q, entries, req.horizon, days, dayIdx, caches);
    const review = buildSignalJournalReview({
      facts,
      horizon: req.horizon,
      latestDate,
      sourceFilter: 'replay',
      generatedAt: capturedAt,
    });
    minSample = review.summary.minSample; // 各组一致，取纯函数返回，绝不另写常量
    return {
      key: g.variant.key,
      signalCount: entries.length,
      reviewed: review.summary.reviewed,
      pending: review.summary.pending,
      invalid: review.summary.invalid,
      avgExcess: review.summary.avgExcess,
      winRate: review.summary.winRate,
      tStat: review.summary.tStat,
      verdict: review.verdict,
      verdictLabel: review.verdictLabel,
    };
  });

  return buildConfigComparison({
    variants: req.variants.map((v) => ({ key: v.key, label: v.label, description: v.description })),
    outcomes,
    horizon: req.horizon,
    asOfList: req.asOfList,
    minSample,
    generatedAt: capturedAt,
  });
}

/**
 * 动态测试就绪「现场探针」（v0.9.41）：在计算线程里跑一次真实完整回测，
 * 把订单台账（含事件重放自校验结果）回传主进程落 run_log。
 *
 * 与主进程兜底路径 `runProbeInMain` 的口径必须一字不差：
 * 同一只策略（maBullish）、同一套固定参数、同一个池上限与区间长度。
 * 差别只在“在哪个线程算”，绝不在“算什么”。
 */
function handleReadinessProbe(req: Extract<WorkerRequest, { kind: 'readinessProbe' }>): BacktestResult {
  const probeLimit = Math.max(1, Math.floor(Number(req.limit ?? 120)));
  const probeDays = Math.max(20, Math.floor(Number(req.recentDays ?? 120)));
  const strat = allStrategies().find((s) => s.id === 'maBullish');
  if (!strat) throw new Error('探针需要 maBullish 策略，但策略注册表里没有它');
  const db = openPoolDb(req.dbPath);
  // v0.9.46：探针也是回测，池口径必须与主回测一致 —— 按库内首个交易日做时点存活过滤，
  // K 线右界取库内末日（读全量历史），由 runBacktest 自己按最近 probeDays 切片。
  // 与 readinessService.runProbeInMain 一字不差，绝不允许两条路径口径分叉。
  const loaded = loadBacktestPoolAt(db, probeLimit, {});
  const dates = [...new Set(loaded.pool.flatMap((s) => s.bars.map((b) => b.date)))].sort();
  const startDate = dates[Math.max(0, dates.length - probeDays)] ?? '';
  const endDate = dates[dates.length - 1] ?? '';
  if (!startDate || !endDate) throw new Error('本地没有可用日 K，无法执行探针');
  const options: BacktestOptions = {
    initialCapital: 100000,
    commissionRate: 0.00025,
    slippage: 0.001,
    stopLossPct: 0.07,
    takeProfitPct: 0,
    tPlusOne: true,
    holdDays: 8,
    selectionMode: 'topN',
    positionPct: 0.1,
    maxPositions: 6,
    maxVolumePct: 0.05,
  };
  const configSnapshot = buildConfigSnapshot({
    configs: [{ id: 'maBullish', enabled: true, params: strat.getConfig().params }],
    strategyId: 'maBullish',
    dataVersion: req.dataVersion ?? 'unknown',
    appVersion: req.appVersion ?? 'unknown',
    selectionMode: 'topN',
  });
  return runBacktest(strat, loaded.pool, options, { startDate, endDate }, {
    configSnapshot,
    poolInfo: loaded.info,
  });
}

function handle(req: WorkerRequest): WorkerResponse {
  try {
    if (req.kind === 'readinessProbe') {
      return { kind: 'readinessProbe', id: req.id, ok: true, result: handleReadinessProbe(req) };
    }
    if (req.kind === 'windowSensitivity') {
      return {
        kind: 'windowSensitivity',
        id: req.id,
        ok: true,
        result: handleWindowSensitivity(req),
      };
    }
    if (req.kind === 'configComparison') {
      return {
        kind: 'configComparison',
        id: req.id,
        ok: true,
        result: handleConfigComparison(req),
      };
    }
    if (req.kind === 'walkForward') {
      return { kind: 'walkForward', id: req.id, ok: true, result: handleWalkForward(req) };
    }
    if (req.kind === 'paramRobustness') {
      return {
        kind: 'paramRobustness',
        id: req.id,
        ok: true,
        result: handleParamRobustness(req),
      };
    }
    if (req.kind === 'resonanceRank') {
      return { kind: 'resonanceRank', id: req.id, ok: true, result: handleResonanceRank(req) };
    }
    if (req.kind === 'screener') {
      {
        const out = handleScreener(req);
        // ★ v0.9.45：三个计数必须一起回传。漏掉 financial* 会让「财报口径排除 N 只」
        //   永远显示 0（假绿），而 filteredCount 里其实已经含了这些标的（口径仍生效），
        //   于是出现「明明多排除了几百只、报告却说 0」的自相矛盾。
        return {
          kind: 'screener', id: req.id, ok: true,
          signals: out.signals,
          filteredCount: out.filteredCount,
          financialUnknown: out.financialUnknown,
          financialExcluded: out.financialExcluded,
          // v0.9.59：分族候选数与启用家族也必须回传，否则前端只能看到「截断后的 40 只」，
          // 无法区分「就这么多」与「还有 N 只没展示」，也没法决定显示哪个视图。
          familyTotals: out.familyTotals,
          activeFamilies: out.activeFamilies,
          buckets: out.buckets,
          resonance: out.resonance,
          // v0.9.66/68：这两个字段过去在这里被漏传 → 前端「剔除伪共振数」恒 0、归因缺失。
          pseudoResonanceDropped: out.pseudoResonanceDropped,
          resonanceAttribution: out.resonanceAttribution,
          resonanceRisk: out.resonanceRisk,
          marketRegime: out.marketRegime,
        };
      }
    }
    if (req.kind === 'journalReplay') {
      return {
        kind: 'journalReplay',
        id: req.id,
        ok: true,
        snapshots: handleJournalReplay(req),
      };
    }
    if (req.kind === 'limitup') {
      return { kind: 'limitup', id: req.id, ok: true, result: handleLimitup(req) };
    }
    if (req.kind === 'sentiment') {
      return { kind: 'sentiment', id: req.id, ok: true, result: handleSentiment(req) };
    }
    const strat = allStrategies().find((s) => s.id === req.strategyId);
    if (!strat) throw new Error(`未知策略: ${req.strategyId}`);
    // 应用用户「策略配置」页保存的参数（v0.9.20 修复：此前回测用默认参数，忽略用户调参；
    // 且与主进程兜底 buildStrategies() 口径不一致）。敏感度扫描也靠它把参数覆盖值传进来。
    if (req.configs) {
      const cfg = req.configs.find((c) => c.id === req.strategyId);
      if (cfg) strat.setConfig(cfg);
    }
    // 兜底/测试：主进程已传 pool 则用之；否则 Worker 直连 SQLite 读全量历史
    let pool: StockSeries[];
    let poolInfo;
    if (req.pool) {
      pool = req.pool;
      poolInfo = {
        mode: 'unknown' as const,
        poolSize: pool.length,
        universeSize: null,
        seed: null,
        pointInTime: false,
        note: '主进程预取的池（测试/兜底路径），抽样口径未知',
      };
    } else {
      if (!req.dbPath) throw new Error('[worker] 回测请求既未提供 pool 也未提供 dbPath');
      // v0.9.46（阶段二动态作弊检测 P0）：按回测起点构造时点存活池，
      // 让「起点在市、区间内退市」的标的进池；K 线右界单独用回测终点，绝不拿起点切 K 线。
      const loaded = loadBacktestPoolAt(openPoolDb(req.dbPath), req.limit ?? 0, {
        asOf: req.range?.startDate ?? '',
        endDate: req.range?.endDate ?? '',
      });
      pool = loaded.pool;
      poolInfo = loaded.info;
    }
    // v0.9.73：回测同样注入真实指数门禁，否则回测会假设「永远放行」，与生产选股不是同一策略
    injectFirstBoardGate([strat], req.dbPath);
    // v0.9.39：配置快照随结果返回（Worker 侧算，主进程兜底同口径），让「这次按什么参数、哪批数据算的」可追溯
    const configSnapshot = buildConfigSnapshot({
      configs: req.configs ?? [],
      strategyId: req.strategyId,
      dataVersion: req.dataVersion ?? 'unknown',
      appVersion: req.appVersion ?? 'unknown',
      selectionMode: req.options?.selectionMode === 'firstCome' ? 'firstCome' : 'topN',
    });
    const result = runBacktest(strat, pool, req.options, req.range, { configSnapshot, poolInfo });
    return { kind: 'backtest', id: req.id, ok: true, result };
  } catch (e) {
    return { id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

parentPort?.on('message', (req: WorkerRequest) => {
  // v0.9.33 窗口敏感度：唯一带中间进度的任务。
  // 先逐窗口发 progress 消息（主进程只转发、不结束请求），最后再发一次 ok 完整结果。
  // 其他 kind 一律走 handle() 的一次 request-response，行为完全不变。
  if (req.kind === 'windowSensitivity') {
    try {
      const result = handleWindowSensitivity(req, (p) => {
        const msg: WorkerProgressResponse = {
          id: req.id,
          progress: true,
          kind: 'windowSensitivity',
          payload: p,
        };
        parentPort?.postMessage(msg);
      });
      const done: WorkerResponse = {
        kind: 'windowSensitivity',
        id: req.id,
        ok: true,
        result,
      };
      parentPort?.postMessage(done);
    } catch (e) {
      const failed: WorkerResponse = {
        id: req.id,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
      parentPort?.postMessage(failed);
    }
    return;
  }
  parentPort?.postMessage(handle(req));
});
