// Worker 线程通信协议 —— 纯类型定义（编译期擦除，Worker 与主进程共用）。
// 注意：本文件用相对路径导入 shared 类型，避免依赖构建系统的别名配置。
import type { StockSeries } from '../../shared/types/stock';
import type { Signal, StrategyId } from '../../shared/types/signal';
import type { HealthStatus } from '../../shared/types/strategyHealth';
import type { StrategyConfig } from '../../shared/types/strategy';
import type { BacktestOptions, BacktestResult } from '../../shared/types/backtest';
import type {
  LimitUpPoolResult,
  SentimentResult,
  ResonanceRankResult,
  ScreenFilter,
  StrategyBoardBucket,
  ResonanceEntry,
  ResonanceAttribution,
  ResonanceRiskSummary,
  MarketRegime,
} from '../../shared/types/ipc';
import type { WalkForwardConfig, WalkForwardResult } from '../../shared/types/walkForward';
import type { ParamRobustnessConfig, ParamRobustnessResult } from '../../shared/types/paramRobustness';
import type {
  JournalSourceFilter,
  WindowSensitivity,
  WindowProgress,
  ConfigVariantKey,
  ConfigComparison,
} from '../../shared/types/signalJournal';

/**
 * 选股载荷：Worker 直连 SQLite 自己读池（见 dbPool.ts），主进程只传轻量参数，
 * 不再结构化克隆整池（审计 PID-02）。pool 仅在 Worker 不可用/兜底测试时由主进程预取传入。
 */
export interface ScreenerPayload {
  kind: 'screener';
  /** 数据库文件路径（主进程用 app.getPath 算好传入，Worker 无 app 模块）。
   *  仅当未提供 pool 时必需（Worker 直连 SQLite 路径）。 */
  dbPath?: string;
  /** 选股池上限（0 = 用硬顶 5400）；来自 dataService.poolLimit() */
  limit?: number;
  /** 每只取最近 N 根；缺省 SCREEN_BARS */
  recentBars?: number;
  /** 用户保存的策略配置；空数组 = 全部用默认配置 */
  configs: StrategyConfig[];
  /** 截止日期（含当日），缺省 = 序列末根 */
  asOf?: string;
  topN: number;
  /**
   * v0.9.59：榜单口径。true/缺省 = 按家族分别聚合、每族各自 topN（仪表盘用）；
   * false = v0.9.58 的全局聚合 + 全局 topN（纸面流水线 / 定时通知 / 信号冻结用）。
   */
  familySplit?: boolean;
  /**
   * v0.9.61：仪表盘榜单口径。'strategy' = 每个启用策略一个独立桶（各自 Top10）+ 共振池；
   * 缺省/'family' = v0.9.59 的两族榜单。`familySplit:false`（资金路径）优先，仍是单榜。
   */
  board?: 'strategy' | 'family';
  /**
   * v0.9.44 口径过滤：排除 ST / 退市整理标的。
   * 在**池扫描阶段**就过滤，而不是选完 TopN 再筛 —— 后者会让 `topN=5` 实际只出 2 只。
   */
  filter?: ScreenFilter;
  /** 兜底/测试用：主进程已读好的池 */
  pool?: StockSeries[];
  /**
   * v0.9.69：策略健康度快照（逐策略 status），供共振池做红灯一票否决。
   * 缺省 = 全部「未评估」：不冒充合格，也不擅自降级。
   */
  healthStatuses?: Partial<Record<StrategyId, HealthStatus>>;
}

/** 回测载荷：同 ScreenerPayload，Worker 直连 SQLite 读全量历史 */
export interface BacktestPayload {
  kind: 'backtest';
  dbPath?: string;
  /** 回测池上限（0 = 用硬顶 500） */
  limit?: number;
  strategyId: StrategyId;
  /**
   * 策略参数配置（用户「策略配置」页保存的）。
   * ⚠️ v0.9.20 修复：此前本载荷**没有** configs，Worker 用 `allStrategies()` 的**默认参数**跑回测，
   * 完全忽略用户调过的策略参数；而主进程兜底路径 `buildStrategies()` **会**应用配置 →
   * 两条路径结果不一致（Worker 正常=默认参数，Worker 挂了=用户参数）。
   * 传 configs 后与 ScreenerPayload 口径统一，参数敏感度扫描也依赖它。
   */
  configs?: StrategyConfig[];
  options: BacktestOptions;
  range?: { startDate: string; endDate: string };
  /** v0.9.39 审计留痕：软件版本 + 数据版本，供 Worker 组装配置快照（Worker 无 electron app 模块） */
  appVersion?: string;
  dataVersion?: string;
  /** 兜底/测试用：主进程已读好的池 */
  pool?: StockSeries[];
}

/** 涨停池载荷：Worker 直连 SQLite 流式扫尾部 30 根（strategy/limitup.ts） */
export interface LimitUpPayload {
  kind: 'limitup';
  dbPath?: string;
  /** 池上限（0 = 硬顶 5400） */
  limit?: number;
  /** 指定交易日（缺省 = 末根） */
  asOf?: string;
  /** 兜底/测试用：主进程已读好的池 */
  pool?: StockSeries[];
}

/** 情绪看板载荷（M3）：Worker 直连 SQLite 流式扫（strategy/sentiment.ts），零新数据源 */
export interface SentimentPayload {
  kind: 'sentiment';
  dbPath?: string;
  /** 池上限（0 = 硬顶 5400） */
  limit?: number;
  /** 指定交易日（缺省 = 末根，即最新交易日） */
  asOf?: string;
  /** 情绪曲线回看交易日数（缺省 30） */
  historyDays?: number;
}

/** 全市场共振排行载荷（v0.9.23）：Worker 直连 SQLite 流式扫尾部 300 根 */
export interface ResonanceRankPayload {
  kind: 'resonanceRank';
  dbPath?: string;
  /** 池上限（0 = 硬顶 5400） */
  limit?: number;
  /** 返回条数（默认 200） */
  topN?: number;
  asOf?: string;
}

/** walk-forward 样本外检验载荷（v0.9.25）：多次回测 + 双基准，Worker 直连 SQLite 读池 */
export interface WalkForwardPayload {
  kind: 'walkForward';
  dbPath?: string;
  limit?: number;
  strategyId: StrategyId;
  configs?: StrategyConfig[];
  config: WalkForwardConfig;
  /** 兜底/测试用：主进程已读好的池 */
  pool?: StockSeries[];
}

/** 参数稳健性热力图载荷（v0.9.26）：Worker 读一次池，网格每格复用跑回测 */
export interface ParamRobustnessPayload {
  kind: 'paramRobustness';
  dbPath?: string;
  limit?: number;
  strategyId: StrategyId;
  configs?: StrategyConfig[];
  config: ParamRobustnessConfig;
  /** 兜底/测试用：主进程已读好的池 */
  pool?: StockSeries[];
}

/**
 * 信号日志批量历史重放载荷（v0.9.28）。
 * 为什么不循环调 screener：全市场读一次池约 25 秒，重放 8 个历史日若各扫一次要 3 分钟以上。
 * 这里让 Worker **只读一次池**，在内存里对每个 asOf 切片分别生成信号，一次扫描产出全部样本。
 */
export interface JournalReplayPayload {
  kind: 'journalReplay';
  dbPath: string;
  limit?: number;
  /** 用户保存的策略配置（与实时选股同一口径） */
  configs: StrategyConfig[];
  /** 需要重放的历史基准交易日（升序；服务层从全市场交易日历采样） */
  asOfList: string[];
  /** 每只取最近 N 根；必须覆盖「最早 asOf + 策略所需样本(约 250 根)」 */
  recentBars?: number;
  /** 每个 asOf 保留的 TOP N 信号 */
  topN?: number;
}

/**
 * 窗口长度敏感度载荷（v0.9.32）。
 * 为什么下放 Worker：窗口敏感度要对同一批日志按 5 个窗口各查一次真实日 K，
 * 等权基准是 CTE 重查询；日志攒到几十个基准日后，同步查库会阻塞主进程 / 卡住 UI。
 * Worker 直连同一份 quantpilot.db，复用与主进程**完全相同**的共享查库编排
 * （strategy/journalFacts.ts + strategy/journalSql.ts），口径零漂移。
 * 主进程只传 { dbPath, source, horizons }，不克隆任何行情数据。
 */
export interface WindowSensitivityPayload {
  kind: 'windowSensitivity';
  dbPath: string;
  source?: JournalSourceFilter;
  /** 自定义窗口（交易日）；留空 = [5,10,20,30,60]，由共享 normalizeHorizons 归一化 */
  horizons?: number[];
}

/**
 * 配置快照对比载荷（v0.9.34）。
 * 同一批历史基准日 × 多组预设配置（当前 / 全默认 / 单策略基线），
 * Worker **只读一次池**，对 (配置组 × asOf) 每个切片分别生成信号，
 * 再在 Worker 内用同一份共享 SQL + buildSignalJournalReview 逐组复盘、
 * 交给 buildConfigComparison 组装。全程纯内存、不写 signal_journal 表。
 *
 * 为什么整段放 Worker：既有「全市场读池约 25 秒」又有「逐组等权基准 CTE 重查询」，
 * 放主进程会卡死 UI；且 Worker 直连同一份 quantpilot.db，与主记分卡口径一字不差。
 */
export interface ConfigComparisonPayload {
  kind: 'configComparison';
  dbPath: string;
  limit?: number;
  /** 固定序的配置组（用户不能自由调参，只有这三组预设） */
  variants: {
    key: ConfigVariantKey;
    label: string;
    description: string;
    configs: StrategyConfig[];
  }[];
  /** 同一批历史基准交易日（升序），所有组共用 */
  asOfList: string[];
  /** 统一复盘窗口（交易日） */
  horizon: number;
  /** 每只取最近 N 根；必须覆盖「最早 asOf + 策略所需样本(约 250 根)」 */
  recentBars?: number;
  /** 每个 (配置组, asOf) 保留的 TOP N 信号 */
  topN?: number;
}

/**
 * 动态测试就绪「现场探针」载荷（v0.9.41）。
 *
 * 为什么下放 Worker：探针要跑一次**真实的完整回测**（120 只池 × 最近 120 个交易日，
 * 常态 30~60 秒）。v0.9.40 时它在主进程同步跑，期间窗口事件迟滞 —— 用一次卡顿换一次举证，
 * 属于能改就该改的取舍。下放计算线程后主进程只等结果，渲染进程照常可交互。
 *
 * 三条克制（与主进程兜底路径完全一致，不因换了线程就放宽）：
 *  ① 池上限 120、区间最近 120 个交易日 —— 目的是验证状态机，不是求收益；
 *  ② 策略固定 maBullish、参数固定，**不允许调用方挑一个跑得好看的配置来自证**；
 *  ③ 结果只用于台账自校验，不写入任何「业绩」类字段。
 */
export interface ReadinessProbePayload {
  kind: 'readinessProbe';
  dbPath: string;
  /** 池上限（默认 120） */
  limit?: number;
  /** 回测区间长度（交易日，默认 120） */
  recentDays?: number;
  /** 软件版本 / 数据版本（Worker 无 electron app 模块，由主进程算好传入） */
  appVersion?: string;
  dataVersion?: string;
}

export type WorkerPayload =
  | ScreenerPayload
  | BacktestPayload
  | LimitUpPayload
  | SentimentPayload
  | ResonanceRankPayload
  | WalkForwardPayload
  | ParamRobustnessPayload
  | JournalReplayPayload
  | WindowSensitivityPayload
  | ConfigComparisonPayload
  | ReadinessProbePayload;

export type WorkerRequest = WorkerPayload & { id: number };

export type WorkerResponse =
  | {
      kind: 'screener';
      id: number;
      ok: true;
      signals: Signal[];
      filteredCount?: number;
      /** v0.9.45：财报未知 / 财报口径排除的标的数（分开回报，「查不到」≠「没问题」） */
      financialUnknown?: number;
      financialExcluded?: number;
      /** v0.9.59：分族截断前的候选数 + 本次启用的家族（决定前端显示几个视图） */
      familyTotals?: Record<'trend' | 'reversal', number>;
      activeFamilies?: Array<'trend' | 'reversal'>;
      /** v0.9.61：分策略榜单 + 共振池 + 市场宽度（前两项仅 board==='strategy'） */
      buckets?: StrategyBoardBucket[];
      resonance?: ResonanceEntry[];
      /** v0.9.66：被剔除的同源伪共振条数 */
      pseudoResonanceDropped?: number;
      /** v0.9.68：当日共振池宏观归因 */
      resonanceAttribution?: ResonanceAttribution;
      /** v0.9.69：共振池风控门禁摘要（红灯一票否决 / 逆风降权 / 右侧高危） */
      resonanceRisk?: ResonanceRiskSummary;
      marketRegime?: MarketRegime | null;
    }
  | { kind: 'backtest'; id: number; ok: true; result: BacktestResult }
  | { kind: 'limitup'; id: number; ok: true; result: LimitUpPoolResult }
  | { kind: 'sentiment'; id: number; ok: true; result: SentimentResult }
  | { kind: 'resonanceRank'; id: number; ok: true; result: ResonanceRankResult }
  | { kind: 'walkForward'; id: number; ok: true; result: WalkForwardResult }
  | { kind: 'paramRobustness'; id: number; ok: true; result: ParamRobustnessResult }
  | { kind: 'windowSensitivity'; id: number; ok: true; result: WindowSensitivity }
  | { kind: 'configComparison'; id: number; ok: true; result: ConfigComparison }
  | { kind: 'readinessProbe'; id: number; ok: true; result: BacktestResult }
  | {
      kind: 'journalReplay';
      id: number;
      ok: true;
      snapshots: { asOf: string; signals: Signal[] }[];
    }
  | { id: number; ok: false; error: string };

/**
 * v0.9.33 · Worker 逐窗口「进度」中间消息（不是最终响应）。
 *
 * 为什么单独一条消息类型：computeService.call 原本是严格的一次 request-response，
 * 收到任何 WorkerResponse 就 finish(resolve)。窗口最多 8 个、每个窗口都要跑一次
 * 等权基准 CTE，全程同步算可能十几秒，UI 只显示「后台计算中…」不知道到哪一步。
 * 这里让 Worker 在每算完一个窗口时先 postMessage 一条 progress 消息，
 * computeService 收到后**只转发给 onProgress、不结束 Promise**，
 * 最终仍由那条 ok:true 的 WorkerResponse 一次性返回完整结果。
 *
 * ⚠️ payload 只带 done/total/horizon（WindowProgress 的 via/phase 由服务层附加），
 * 绝不带某窗口的超额 / 胜率 / verdict —— 中途泄露好看窗口会诱导按窗口下单(p-hacking)。
 */
export interface WorkerProgressResponse {
  id: number;
  /** 判别标志：true=中间进度，不参与 finish */
  progress: true;
  kind: 'windowSensitivity';
  payload: WindowProgress;
}

/** Worker → 主进程的所有消息（最终响应 / 中间进度） */
export type WorkerMessage = WorkerResponse | WorkerProgressResponse;
