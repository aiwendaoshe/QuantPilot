import type { DisplayZoomState, DisplayZoomSetResult } from './display';
import type { Signal, StrategyFamily } from './signal';
import type { FactorGroup } from '../constants/strategyGroups';
import type { RotationResult } from '../../../strategy/rotationAnalysis';
export type { RotationResult } from '../../../strategy/rotationAnalysis';
import type { ResonanceAttribution } from '../../../strategy/resonanceAttribution';
export type { ResonanceAttribution } from '../../../strategy/resonanceAttribution';
import type { ResonanceRiskSummary } from '../../../strategy/resonanceRisk';
export type { ResonanceRiskSummary } from '../../../strategy/resonanceRisk';
import type { StrategyConfig, StrategyMeta } from './strategy';
import type { BacktestResult, BacktestOptions, StrategyCompareResult, SensitivityResult } from './backtest';
import type { WalkForwardConfig, WalkForwardResult } from './walkForward';
import type { StrategyHealthResult } from './strategyHealth';
import type { ParamRobustnessConfig, ParamRobustnessResult } from './paramRobustness';
import type { StrategyId } from './signal';
import type { StockDetail } from './stock';
import type {
  EntryCheckResult,
  EntryPlan,
  HistoryComparison,
  EntryExportResult,
} from './entryCheck';
import type {
  Forecast,
  ScreeningResult,
  ScreeningRules,
  DriftResult,
  ExtDataStatus,
  ExtSyncResult,
  DecisionExportKind,
} from './decision';
import type {
  SchedulerConfig,
  FeishuPushResult,
  SchedulerRunNowResult,
} from './scheduler';
import type { ReadinessReport, RunKind, RunLogRow } from './audit';
import type {
  BrokerFillRow,
  BrokerReconcileReport,
  OrderBookView,
  OrderCreateInput,
  OrderAdvanceInput,
  OrderRecord,
  PaperAccountView,
  PlaceFromSignalsInput,
  PlaceFromSignalsResult,
  ReconcileReport,
} from './order';
import type { FinancialCoverage, FinancialPullResult } from './financial';
import type {
  PaperParams,
  PaperRunRequest,
  PaperDailyResult,
  PaperDailyStatus,
  PaperBackfillRequest,
  PaperBackfillResult,
} from './paper';
import type {
  SignalJournalReview,
  SnapshotResult,
  JournalClearResult,
  JournalSourceFilter,
  AutoFreezeStatus,
  WindowSensitivity,
  JournalExportResult,
  BackfillResult,
  WindowProgress,
  ConfigComparisonResult,
} from './signalJournal';

/** 策略组合预设概览（只读，持久化由 strategy:applyPreset 触发） */
export interface StrategyPresetInfo {
  id: string;
  name: string;
  description: string;
  enabled: StrategyId[];
}

/** 拉取范围（标的数）：0 = 全市场 */
export type PullUniverse = number;

/**
 * 选股范围（M4）：'all' = 全市场（默认）/ 'watchlist' = 只扫自选池。
 * 这两个范围的选股结果**互不相同**，所以必须进指纹缓存 key（见 strategyService.screenKeyOf），
 * 否则先扫全市场再扫自选会命中彼此的缓存、显示错结果。
 */
export type ScreenScope = 'all' | 'watchlist';

/** 自选股分组（M4）：内置三组 + 用户可自定义（存字符串，不做枚举硬限制） */
export type WatchGroup = string;

/** 自选股一行（M4，含最新行情快照与浮动盈亏） */
export interface WatchlistRow {
  code: string;
  name: string;
  industry: string;
  group: WatchGroup;
  note: string;
  /** 加入时间（ISO） */
  addedAt: string;
  /** 用户录入的成本价（元）；null = 未录入 */
  costPrice: number | null;
  /** 最新交易日（库内 ≤今日 的最大交易日） */
  date: string | null;
  close: number | null;
  preClose: number | null;
  changePct: number | null;
  /** 浮动盈亏（元）= (close - costPrice)×100？—— 单股金额需手数，UI 用比例；此处仅比例 */
  pnlPct: number | null;
  /** 该股最近一次选股是否命中信号（联查 signals，null=未跑过/无信号） */
  hit: boolean | null;
}

/** 新增/更新自选股入参 */
export interface WatchUpsert {
  code: string;
  group?: WatchGroup;
  note?: string;
  costPrice?: number | null;
}

/**
 * 选股结果（v0.9.7）：带「结果版本」的返回体。
 *
 * 选股本质是 f(数据 × 策略) 的纯函数 —— 输入没变，结果就不该重算。
 * 主进程按「数据日期 + K线根数 + 池上限 + 启用策略参数」算指纹，命中即复用缓存；
 * 这里如实回传 cached / computedAt / dataDate，让 UI 能回答「这排结果是几号算的」，
 * 绝不让旧结果冒充新结果。
 */
/**
 * v0.9.61 市场宽度状态（等权横截面统计，**不是指数点位预测**）。
 *
 * 用选股池里「收盘在 MA20 上方的比例 + 20 日收益中位数」判当前是普涨、震荡还是普跌。
 * 只做「这个环境适合哪类逻辑」的参考，不回答「明天涨还是跌」。
 */
export interface MarketRegime {
  state: '多头' | '震荡' | '偏空';
  /** 收盘在 MA20 上方的标的占比（0~1） */
  aboveMa20Ratio: number;
  /** 收盘在 MA60 上方的标的占比（0~1） */
  aboveMa60Ratio: number;
  /** 20 日收益中位数（小数） */
  medianRet20: number;
  /** 参与统计的标的数（<30 视为样本不足，state 由调用方按 null 处理） */
  sample: number;
  /** 判定依据（UI 原样展示） */
  basis: string;
  disclaimer: string;
}

/**
 * 单策略榜单（v0.9.61）。
 * 每个启用策略一个桶，桶内**只放该策略自己选出的票**，各自 Top N，互不抢名额。
 */
export interface StrategyBoardBucket {
  strategyId: StrategyId;
  name: string;
  family: StrategyFamily;
  /** 截断前的候选数（> signals.length 时 UI 必须显示「另有 N 只未展示」） */
  total: number;
  /** 已按本策略专属分排序、截断到 Top N */
  signals: Signal[];
}

/** 共振池里某一票被某个策略选中（带该策略给它的专属分） */
export interface ResonanceHit {
  strategyId: StrategyId;
  name: string;
  score: number;
  family: StrategyFamily;
  /** v0.9.66：该策略所属因子组（量价/情绪/基本面/其他） */
  group?: FactorGroup;
}

/** 多策略共振：同一交易日被 ≥2 个**不同因子组**同时选中（v0.9.66 去同源伪共振） */
export interface ResonanceEntry {
  code: string;
  name: string;
  date: string;
  price: number;
  /** 命中的不同策略（长度 ≥2；同组多策略会都列出，但只算 1 个维度） */
  strategies: ResonanceHit[];
  /** 代表信号（专属分最高的那条，带完整因子明细供卡片展示） */
  signal: Signal;
  /** 跨族共振（趋势类 + 反转类同时选中）—— 两套逻辑互不相关，交集更值得看 */
  crossFamily: boolean;
  /** v0.9.66：命中的不同因子组（如 ['volumePrice','sentiment']） */
  factorGroups?: FactorGroup[];
  /** v0.9.66：共振维度中文标签（如 ['量价','情绪']） */
  dimensionLabels?: string[];
  /** v0.9.66：共振维度数 = 不同因子组数；≥2 才入池 */
  dimensions?: number;
  /** v0.9.69：是否允许进入「优先展示区（前 5）」；false = 红灯/逆风，只进降级观察区 */
  priority?: boolean;
  /** v0.9.69：排序权重（红灯 0 / 逆风 0.5 / 正常 1），仅用于排序，不进收益计算 */
  weight?: number;
  /** v0.9.69：风控加权后的排序分 */
  rankScore?: number;
  /** v0.9.69：命中红灯策略 id（一票否决依据） */
  redStrategyIds?: StrategyId[];
  /** v0.9.69：偏空/震荡下命中的趋势/突破策略 id（降权依据） */
  headwindStrategyIds?: StrategyId[];
  /** v0.9.69：风控判定依据（前端 title 原样展示） */
  riskReasons?: string[];
  /** v0.9.69：右侧高危（BIAS20 ≥ +15%），不是底部左侧共振 */
  rightSideHigh?: boolean;
  /** v0.9.69：右侧高危的具体口径（如 BIAS20 +18.42%） */
  rightSideText?: string | null;
  /** v0.9.70：高位追涨（BIAS ≥ 15% 或 20 日涨幅 ≥ 35%） */
  highChase?: boolean;
  /** v0.9.70：高位追涨的具体口径（两个数值摊开可复核） */
  highChaseText?: string | null;
  /** v0.9.70：是否允许在默认首页展示（偏空时只认纯 B/C；高位追涨一律否） */
  homeVisible?: boolean;
  /** v0.9.70：被移出默认首页的原因（红色折叠面板原样展示） */
  hideReason?: string | null;
  /** v0.9.70：安全标的（非红灯+非逆风+非高位追涨），用于顶部空仓横幅 */
  safe?: boolean;
}

export interface ScreenResult {
  signals: Signal[];
  /** true = 命中缓存直接返回，本次没有真的跑计算 */
  cached: boolean;
  /** 结果产生时间（ISO）；缓存命中时是缓存的产生时刻，不是「刚刚」 */
  computedAt: string | null;
  /** 结果依赖的数据日期（库内最后一根 K 线日期）；null = 未知 */
  dataDate: string | null;
  /** 本次指纹；排查「为什么命中 / 为什么没命中」时看它 */
  key: string;
  /**
   * v0.9.44：选股池里被「排除 ST / 退市整理」口径挡掉的标的数。
   * 如实回报，是因为「今天为什么只选出 2 只」必须能回答 —— 是信号少，还是被口径挡了。
   */
  filteredCount?: number;
  /**
   * v0.9.45：因**财报数据缺失**而无法判定的标的数（不排除，只是判不了）。
   * ★ 必须与 `financialExcluded` 分开显示：把「查不到」说成「没问题」是最常见的自欺。
   */
  financialUnknown?: number;
  /** v0.9.45：因「连亏两年 / 净资产为负」被排除的标的数 */
  financialExcluded?: number;
  /**
   * v0.9.59：各族**截断前**的候选数（trend / reversal）。
   * 分族后每族各自保留 topN，族间不再抢名额；这个数字用来如实告诉用户
   * 「视图里这 20 只是全部，还是另有 N 只没展示」。
   */
  familyTotals?: Record<StrategyFamily, number>;
  /**
   * v0.9.59：本次实际参与选股（enabled=true）的策略家族。
   * 用来决定前端显示哪几个视图 —— 「没启用任何趋势策略」时不该给一个空榜单。
   */
  activeFamilies?: StrategyFamily[];
  /**
   * v0.9.61：分策略榜单（每个启用策略一个桶，桶内 Top 10）与多策略共振池。
   * 只有 `board === 'strategy'`（仪表盘）才返回；资金路径（flat）不产生，
   * 避免「每天买什么」跟着界面改版一起变。
   */
  buckets?: StrategyBoardBucket[];
  resonance?: ResonanceEntry[];
  /** v0.9.66：被剔除的同源伪共振条数（命中策略全落同一因子组）；如实展示，不藏 */
  pseudoResonanceDropped?: number;
  /** v0.9.68：当日共振池宏观归因（0 条也要有解释，不是空白） */
  resonanceAttribution?: ResonanceAttribution;
  /** v0.9.69：共振池风控门禁摘要（红灯一票否决 / 逆风降权 / 右侧高危），后端算好 */
  resonanceRisk?: ResonanceRiskSummary;
  /** v0.9.61：本次选股池的等权市场宽度（样本不足时 null，不猜状态） */
  marketRegime?: MarketRegime | null;
}

/**
 * 选股口径过滤（v0.9.44）。
 * 默认**两项都开**：ST 涨跌幅 5% 且退市风险高，退市整理期 15 个交易日后强制摘牌，
 * 两者都与「按动量持有 N 天」的策略假设冲突。可以关，但关掉就是显式放宽口径。
 */
export interface ScreenFilter {
  /** 排除风险警示股（名称含 ST / *ST） */
  excludeSt?: boolean;
  /** 排除退市整理期 / 已退市标的 */
  excludeDelisting?: boolean;
  /**
   * v0.9.45 排除「连亏两年」（最近两个**已公告**年报归母净利润均为负）。
   * 按公告日做时点判定；无财报数据的标的不排除但计入 `financialUnknown`。
   */
  excludeTwoYearLoss?: boolean;
  /** v0.9.45 排除「净资产为负」（最新已公告一期归母股东权益 < 0） */
  excludeNegativeEquity?: boolean;
}

/** 应用信息（关于页 / 关于窗口用） */
export interface AppInfo {
  name: string;
  version: string;
  /** 版权主体，硬口径＝AI问道社 */
  copyright: string;
  electron: string;
  /** Chromium 版本（关于窗按参考图列出「Electron / Chrome / Node.js」三行） */
  chrome: string;
  node: string;
}

/** 涨停池单行（连板统计，v0.9.0） */
export interface LimitUpRow {
  code: string;
  name: string;
  industry: string;
  /** 收盘价 */
  close: number;
  /** 涨跌幅（小数，如 0.0998 表示 +9.98%） */
  changePct: number;
  /** 连板数（≥1） */
  streak: number;
  /** N天M板 的 N（窗口交易日数；与 streak 相等时 UI 只展示「n连板」） */
  windowDays: number;
  /** N天M板 的 M（窗口内涨停总数） */
  windowBoards: number;
  /** 本轮首个涨停日 */
  firstDate: string;
  /** 一字板（开盘=最高=最低） */
  isOneWord: boolean;
  /** 成交额（元） */
  amount: number;
  /** 按当前名称判定为 ST（历史时点可能已摘帽/戴帽，存在误判，UI 免责标注） */
  stSuspect: boolean;
}

/** 涨停池扫描结果 */
export interface LimitUpPoolResult {
  /** 实际判定交易日（= 请求 date 或库内 ≤date 的最大交易日） */
  date: string;
  /** 已按 streak desc → amount desc → code asc 排序 */
  rows: LimitUpRow[];
  /** 连板高度分布 */
  distribution: { first: number; two: number; threePlus: number; maxStreak: number };
  /** 命中 ST 判定的条数 */
  stSuspectCount: number;
}

/**
 * 单日情绪快照（M3）：一天的全市场情绪横截面。
 * 涨跌家数/涨停/跌停/连板分布都用**交易所严格口径**（isLimitUp/DownStrict），
 * 而不是「涨跌幅≥9.5%」这种粗判——ST 5%、创业板/科创 20% 会被误判。
 */
export interface SentimentSnapshot {
  /** 实际判定的交易日（库内 ≤date 的最大交易日） */
  date: string;
  /** 有行情的标的总数（本池） */
  total: number;
  up: number;
  down: number;
  flat: number;
  /** 涨停家数 */
  limitUp: number;
  /** 跌停家数 */
  limitDown: number;
  /** 连板高度分布：key=连板数，value=家数（1=首板） */
  streakDist: Record<string, number>;
  /** 最高连板高度（空间板） */
  maxStreak: number;
  /** 全市场当日总成交量（股）与总成交额（元）；amount 多为 0 时为 null（源不提供，诚实） */
  totalVolume: number;
  totalAmount: number | null;
  /** 有成交额标的占比 0~1；=null 表示当日无样本。totalAmount 只覆盖这部分标的，UI 应标明 */
  amountCoverage: number | null;
  /** 昨日涨停数据缺失、情绪分用了中性 5 分填充（v0.9.24 审计修复） */
  scorePartial: boolean;
  /** 情绪温度 0~100（详见 sentiment.ts 打分口径） */
  score: number;
  /** 温度档位：冰点/偏冷/中性/偏热/过热 */
  level: SentimentLevel;
  /** 昨日涨停股今日表现（打板赚钱效应）：平均涨跌幅 %；null=昨日无涨停 */
  yesterdayLimitUpPerf: number | null;
}

/** 情绪温度档位 */
export type SentimentLevel = '冰点' | '偏冷' | '中性' | '偏热' | '过热';

/** 情绪看板整页返回（M3） */
export interface SentimentResult {
  /** 当日横截面 */
  current: SentimentSnapshot;
  /** 近 N 日历史（按日期升序，用于画曲线） */
  history: SentimentSnapshot[];
}

/** 板块一行（M2，落库自新浪行业板块） */
export interface SectorRow {
  id: string;
  name: string;
  stockCount: number;
  /** 板块涨跌幅 % */
  changePct: number;
  /** 板块总成交额（元） */
  amount: number;
  leaderCode: string;
  leaderName: string;
  leaderChangePct: number;
  /** 库内已有行情的成分股数（≤ stockCount；差额=库外的票） */
  memberCount: number;
  updatedAt: string;
}

/** 板块成分股一行（带库内最新行情；库外成分只给代码/名称） */
export interface SectorMemberRow {
  code: string;
  name: string;
  /** 是否在本地行情库（false = 仅板块源有、库内无 K 线） */
  inLibrary: boolean;
  close: number | null;
  changePct: number | null;
  /** 该股最近一次选股是否命中信号 */
  hit: boolean | null;
}

/** 板块详情 = 板块行 + 成分股 */
export interface SectorDetail extends SectorRow {
  members: SectorMemberRow[];
}

/**
 * 筹码分布：单个价位档（v0.9.21）。
 * price = 该档价格中枢；ratio = 该档筹码占比（0~100，所有档之和≈100）。
 */
export interface ChipBin {
  price: number;
  ratio: number;
}

/**
 * 筹码分布结果（v0.9.21，本地 K 线估算口径）。
 *
 * ⚠️ 诚实边界：这是「用日 K 的成交量在 [low,high] 区间按三角形分布摊派 + 换手衰减」
 * 得到的**成本分布估算**，不是交易所逐笔成交/股东名册的真实筹码。
 * 真实筹码需 Level-2 逐笔 + 流通股本，本地库不具备，UI 必须标注口径。
 */
export interface ChipDistributionResult {
  code: string;
  /** 基准交易日（最后一根 K 线日期） */
  date: string;
  /** 基准收盘价（前复权 qfq 口径，与 K 线一致） */
  currentPrice: number;
  /** 筹码档位（按价格升序） */
  bins: ChipBin[];
  /** 获利盘比例 0~100（当前价之下的筹码占比） */
  profitRatio: number;
  /** 加权平均成本 */
  avgCost: number;
  /** 90% 筹码成本区间 [low, high] */
  range90: { low: number; high: number };
  /** 90% 集中度 = 1 - (high-low)/(high+low)，**越大越集中**（v0.9.24 审计修复，原方向相反） */
  concentration90: number;
  /** 90% 相对宽度 = (high-low)/(high+low)，越大越分散（原 concentration90 的值，保留口径） */
  width90: number;
  /** 最大筹码峰价位 */
  mainPeakPrice: number;
  /** 参与计算的 K 线根数 */
  bars: number;
  /** 口径说明（UI 原样展示，保证诚实标注） */
  method: string;
}

/** 龙虎榜上榜记录（v0.9.21，东财 datacenter-web） */
export interface BillboardRow {
  /** 上榜交易日 'YYYY-MM-DD' */
  date: string;
  /** 上榜原因（如「日涨幅达到15%的前5只证券」） */
  reason: string;
  /** 收盘价 */
  close: number;
  /** 涨跌幅 % */
  changePct: number;
  /** 龙虎榜净买入额（元） */
  netAmount: number | null;
  /** 买入额（元） */
  buyAmount: number | null;
  /** 卖出额（元） */
  sellAmount: number | null;
  /** 成交额（元） */
  accumAmount: number | null;
  /** 席位查询用的 TRADE_ID（字符串，避免精度丢失） */
  tradeId: string;
}

/** 龙虎榜买卖席位一行 */
export interface BillboardSeat {
  /** 营业部名称（如「机构专用」「华鑫证券…上海分公司」） */
  name: string;
  /** 买入额（元） */
  buy: number;
  /** 卖出额（元） */
  sell: number;
  /** 净额（元）= buy - sell */
  net: number;
  /** 近 3 日该席位上榜后上涨概率 0~100；null=无数据 */
  winRate3d: number | null;
}

/** 龙虎榜详情（某只股票的上榜记录 + 展开席位） */
export interface BillboardResult {
  code: string;
  /** 数据源标识；'eastmoney' = 东财真实数据 */
  source: 'eastmoney';
  /** 数据是否真实取得；false 时 rows 为空、error 给出原因（UI 必须如实展示，不伪造） */
  ok: boolean;
  /** 失败原因（网络不通/接口变更等）；成功时 null */
  error: string | null;
  /** 上榜记录（按日期倒序，最多 limit 条） */
  rows: BillboardRow[];
  /** 各上榜记录对应的买卖席位，key = tradeId */
  seats: Record<string, { buy: BillboardSeat[]; sell: BillboardSeat[] }>;
  /** 取数时间（ISO）；失败时仍回传，便于排查 */
  fetchedAt: string;
}

// ---- v0.9.22 多周期趋势评估（技术状态评估，非未来走势预测）----
/** 周期档位 */
export type CycleKey = 'short' | 'mid' | 'long';
/** 趋势状态标签（技术状态，非涨跌预言） */
export type TrendState = '多头排列' | '偏强震荡' | '横盘震荡' | '偏弱震荡' | '空头排列';

/** 单周期评估结果 */
export interface CycleAssessment {
  key: CycleKey;
  label: string;
  /** 该周期对应的均线组合与样本（人话，UI 展示） */
  basis: string;
  /** 趋势强度 0~100（多头排列且均线向上=高） */
  strength: number;
  state: TrendState;
  /** 依据说明（为什么给这个状态/强度） */
  detail: string;
  bars: number;
}

/** 风险收益位置：基于趋势修正后的支撑/压力与赔率 */
export interface RiskReward {
  price: number;
  resistance: number;
  support: number;
  /** 上方空间 %（已按中期趋势修正） */
  upsidePct: number;
  /** 下方空间 % */
  downsidePct: number;
  /** 风险收益比 = upside/downside；下方≈0 时 null（诚实留空） */
  rewardRisk: number | null;
  window: number;
  /** v0.9.60：中期趋势状态（决定压力位怎么取） */
  midState: string;
  /** 修正前的压力位＝近 window 日最高（原口径，用于对照披露） */
  rawResistance: number;
  /** 修正前的上方空间 %（原口径） */
  rawUpsidePct: number;
  /** 压力位取法（如「MA20 压制位」「近20日反弹高点」「近60日高点（趋势上沿）」） */
  resistanceBasis: string;
  /** 支撑位取法（如「近60日最低」「前低已破，按 2×ATR 外推」） */
  supportBasis: string;
  /** 是否因中期趋势被修正；true 时 UI 必须同时展示修正前口径 */
  trendAdjusted: boolean;
}

/** 小白守护：风险等级 + 红旗清单 + 仓位纪律 */
export interface BeginnerGuard {
  riskLevel: '低' | '中' | '高' | '极高';
  /** 风险分 0~100（越高越危险） */
  riskScore: number;
  /** 触发的红旗，空数组=无明显红旗 */
  redFlags: string[];
  /** 仓位纪律建议（保守话术，非投资建议） */
  discipline: string;
}

/** 概率情景：以历史波动为尺度的区间估计，明确不是预测 */
export interface Scenario {
  name: string;
  low: number;
  high: number;
  note: string;
}

/** 三周期趋势评估总结果 */
export interface TrendAnalysisResult {
  code: string;
  date: string;
  cycles: CycleAssessment[];
  /** 方向一致性 0~100（v0.9.24 语义收窄：只表达同向程度，不再混入强度；空头共振同样可得高分） */
  consensus: number;
  /** 三周期平均强度 0~100（从 consensus 拆出，方向化：多头高/空头低） */
  strengthAvg: number;
  consensusLabel: string;
  riskReward: RiskReward;
  guard: BeginnerGuard;
  scenarios: Scenario[];
  /** 一句话总评（状态描述，不含买卖指令） */
  summary: string;
  /** 免责/口径说明（UI 原样展示） */
  disclaimer: string;
  bars: number;
}

// ---- v0.9.23 全市场多周期共振排行（批量技术状态扫描，非涨跌预测）----
/**
 * 共振排行单行：把单票 analyzeTrend 的关键结论压成可排序的一行。
 * ⚠️ consensus 是「技术状态一致性 + 强度」，不是上涨概率；riskAdjusted 只是风险惩罚后的展示分，
 * 排序靠前 ≠ 值得买。UI 必须连同 disclaimer 一起展示。
 */
export interface ResonanceRankRow {
  code: string;
  name: string;
  industry: string;
  /** 该股最后一根 K 线日期 */
  date: string;
  /** 名称含 ST（含 *ST）——风险结构不同（5% 涨跌停/退市风险），UI 必须显著标注 */
  isSt: boolean;
  /** 收盘（复权口径，与本地 K 线一致） */
  close: number;
  /** 最新涨跌幅 %（相对上一根 K 线收盘） */
  changePct: number;
  consensus: number;
  /** 方向：偏多 / 偏空 / 分歧（由三周期状态计数得出） */
  direction: '偏多' | '偏空' | '分歧';
  /** 三周期状态与强度（短/中/长） */
  states: { short: TrendState; mid: TrendState; long: TrendState };
  strengths: { short: number; mid: number; long: number };
  riskLevel: BeginnerGuard['riskLevel'];
  riskScore: number;
  /** 风险调整分 = consensus × (100 - riskScore) / 100，仅用于「不让高风险票霸榜」的排序 */
  riskAdjusted: number;
  rewardRisk: number | null;
  upsidePct: number;
  downsidePct: number;
  /** 红旗条数（越多越危险） */
  redFlagCount: number;
  bars: number;
}

/** 全市场共振扫描结果 */
export interface ResonanceRankResult {
  /** 全库最新交易日（扫描基准日） */
  date: string | null;
  /** 实际扫到的标的数 */
  scanned: number;
  /** 样本足够、成功评估的标的数 */
  eligible: number;
  /** 按 consensus 降序的 TOP N 行 */
  rows: ResonanceRankRow[];
  /** 方向分布（基于 eligible） */
  distribution: { bull: number; bear: number; mixed: number };
  computedAt: string;
  /** true = 命中内存缓存，本次没有真扫 */
  cached: boolean;
  /** 口径说明（UI 原样展示） */
  method: string;
  /** 免责声明（UI 原样展示） */
  disclaimer: string;
}

/** 回填模式：full=全量重建 / incremental=增量 / fill-missing=补拉缺失标的（v0.9.2） */
export type PullMode = 'full' | 'incremental' | 'fill-missing';

/** IPC 请求载荷映射：channel -> 入参 */
export interface IpcRequestMap {
  'data:pullHistory': {
    force?: boolean;
    universe?: PullUniverse;
    lookbackYears?: number;
    /** v0.9.2：显式模式；缺省按 force 语义（true=full / false=incremental） */
    mode?: PullMode;
    /** v0.9.75：false = 忽略断点、从清单第 0 只重跑（默认 true） */
    resume?: boolean;
  };
  /** v0.9.75：查询上次中断的拉取任务（不触发拉取） */
  'data:pullCheckpoint': void;
  'data:status': void;
  /**
   * 探测 Python 环境；path 非空时先持久化再探测（设置页「检测环境」用）。
   * 不传则用已保存路径 → QUANTPILOT_PYTHON → py -3/python3 兜底。
   */
  'data:detectPython': { path?: string };
  /** 只保存解释器路径（空串=清空），不做探测 */
  'data:setPythonPath': { path: string };
  /** 数据健康：本地覆盖度（v0.9.2） */
  'data:dataHealth': void;
  'market:list': void;
  /** 涨停池：date 缺省 = 库内最新交易日 */
  'limitup:pool': { date?: string };
  /** M3 市场情绪：date 缺省 = 库内最新交易日；historyDays = 回看天数（默认 30） */
  'sentiment:get': { date?: string; historyDays?: number };
  'strategy:list': void;
  'strategy:configGet': void;
  'strategy:configSave': { configs: StrategyConfig[] };
  /**
   * 应用组合预设：presetId 决定启用开关列表；
   * 可选 configs = 前端当前草稿（用于保留用户已调、尚未保存的参数）。
   * 铁律：预设「只管开关、不动参数」。
   */
  'strategy:applyPreset': { presetId: string; configs?: StrategyConfig[] };
  'strategy:listPresets': void;
  // force=true 强制重算（「重新选股」按钮）；缺省 = 让主进程按指纹决定要不要真跑
  // scope='watchlist' 时只扫自选池（M4）；缺省/'all' = 全市场
  'screener:run': {
    date?: string;
    force?: boolean;
    scope?: ScreenScope;
    filter?: ScreenFilter;
    /** v0.9.61：'strategy' = 分策略榜单（每策略 Top10 + 共振池）；缺省仍是 v0.9.59 两族口径 */
    board?: 'strategy' | 'family';
  };
  'backtest:run': {
    strategyId: StrategyId;
    startDate: string;
    endDate: string;
    options: BacktestOptions;
  };
  /** M5 导出最近一次回测为 Excel；主进程弹保存对话框，写盘后返回路径（取消=null） */
  'backtest:exportExcel': void;
  /** M5 多策略横向对比：同区间同参数下各跑一次回测 */
  'backtest:compare': {
    strategyIds: string[];
    startDate: string;
    endDate: string;
    options: BacktestOptions;
  };
  /** v0.9.25 walk-forward 样本外检验：滚动窗口 + 双基准（非预测，仅诊断） */
  'walkforward:run': { strategyId: StrategyId; config: WalkForwardConfig };
  /** v0.9.26 参数稳健性热力图：双参数网格 × 严格回测（识别过拟合，非找最优） */
  'paramRobustness:run': { strategyId: StrategyId; config: ParamRobustnessConfig };
  /** v0.9.27 策略健康度总览：只读三个工具的缓存结论做保守汇总，不触发任何重算 */
  'health:strategy': void;
  /** v0.9.28 冻结「当前真实选股结果」为 live 日志（命中仪表盘缓存，毫秒级） */
  'journal:snapshotLive': { topN?: number };
  /** v0.9.28 批量历史重放（replay）：Worker 一次读池、多 asOf 切片，禁用板块真值防未来函数 */
  'journal:replay': {
    from?: string;
    to?: string;
    stepDays?: number;
    maxPoints?: number;
    topN?: number;
    horizon?: number;
  };
  /** v0.9.28 事后复盘记分卡（只用已发生数据，非预测、非投资建议） */
  'journal:review': { horizon?: number; source?: JournalSourceFilter };
  /** v0.9.28 清空日志：必须显式二次确认 */
  'journal:clear': { confirm: boolean };
  /** v0.9.35 入场前体检：只截至选定交易日，输出形态完备度与风险事实，非买卖建议 */
  'entry:check': {
    code: string;
    /** 可选：截至哪一日（YYYY-MM-DD）；留空取库内最新交易日 */
    asOf?: string;
    plan?: EntryPlan;
  };
  /** v0.9.35 历史同类样本对照：样本内/外分开，事后统计非预测 */
  'entry:history': { strategyId: StrategyId; horizon?: number; source?: JournalSourceFilter };
  /** v0.9.36 导出本地 CSV：服务层按同一口径重算后写盘，绝不信任渲染层传来的结果对象 */
  'entry:exportCsv': {
    kind: 'check' | 'history';
    /** 由主进程保存对话框选定后补全；渲染层不传 */
    filePath?: string;
    /** kind=check 的重算参数 */
    code?: string;
    asOf?: string;
    plan?: EntryPlan;
    /** kind=history 的重算参数 */
    strategyId?: StrategyId;
    horizon?: number;
    source?: JournalSourceFilter;
  };
  /** v0.9.38 概率化前瞻：基于历史样本外统计的条件期望估计，非价格预言、非收益承诺 */
  'decision:forecast': { strategyId: StrategyId; horizon?: number; source?: JournalSourceFilter };
  /** v0.9.38 规则化候选清单：按主子自定义规则筛出的候选池，非买入指令 */
  'decision:screen': { rules: ScreeningRules; plan?: EntryPlan; asOf?: string };
  /** v0.9.38 按行业 / 规模分组的历史分布漂移（replay 事后切片，非择时） */
  'decision:drift': { strategyId: StrategyId; horizon?: number; source?: JournalSourceFilter };
  /** v0.9.38 多只股票批量体检（供批量 CSV 导出） */
  'decision:batchCheck': { codes: string[]; asOf?: string; plan?: EntryPlan };
  /** v0.9.38 决策支持四类结果导出本地 CSV（filePath 由保存对话框补全，渲染层不传） */
  'decision:exportCsv': {
    kind: DecisionExportKind;
    filePath?: string;
    codes?: string[];
    asOf?: string;
    plan?: EntryPlan;
    rules?: ScreeningRules;
    strategyId?: StrategyId;
    horizon?: number;
    source?: JournalSourceFilter;
  };
  /** v0.9.38 真实扩展数据同步（东财解禁 / 指数 / 市值；失败如实回传，绝不伪造） */
  'ext:sync': { kind?: 'unlock' | 'index' | 'marketCap' | 'all' };
  /** v0.9.38 真实扩展数据状态（数据可得性与覆盖声明） */
  'ext:status': void;
  /** v0.9.39 模拟台账（paper，不连券商） */
  'order:list': void;
  'order:create': OrderCreateInput;
  'order:advance': OrderAdvanceInput;
  'order:delete': { id: number };
  /** 对账：remote 为用户从券商导出后粘贴的外部快照（可选） */
  'order:reconcile': { remote?: { code: string; filledQty: number; status?: string }[] } | void;
  /** v0.9.40 paper 账户（由台账推导） */
  'order:account': { initialCapital?: number } | void;
  /** v0.9.40 从选股/候选清单批量建 paper 单（每笔必过闸门，只到 submitted 不假装成交） */
  'order:place': PlaceFromSignalsInput;
  /** v0.9.50 UI 主下单接入 RMS/OMS 后：按订单 ID 查轨迹 / 两本账对账（只读） */
  'order:engineTrace': { orderId?: number; id?: number } | void;
  'order:engineReconcile': void;
  /**
   * v0.9.45 实盘对账：粘贴券商成交明细（CSV/制表符，列顺序容错），解析后入库。
   * ★ 这是**用户自愿导入的外部快照**，软件不连券商、不自动同步。
   */
  'order:importBroker': { text: string; dryRun?: boolean };
  /** 与已导入的券商流水做逐笔比对（不传 = 读库内全部流水） */
  'order:reconcileBroker': void;
  'order:brokerFills': void;
  'order:brokerClear': void;
  /** v0.9.45 财报数据（东财，按报告期全市场批量拉取） */
  'financial:pull': { refDate?: string; annualYears?: number; quarters?: number; replace?: boolean } | void;
  'financial:status': void;
  'financial:clear': void;
  /** v0.9.42 动态测试就绪自检（R1–R9） */
  'audit:readiness': void;
  /**
   * v0.9.40 现场探针：真实池上跑一次小回测，用其台账自校验结果满足 R4。
   * v0.9.43 起按「配置指纹 + 数据版本 + 软件版本」三键缓存，命中即秒出；
   * `force: true` 强制无视缓存重算（想复核缓存结论是否仍成立时用）。
   */
  'audit:readinessProbe': { force?: boolean } | void;
  /** v0.9.39 计算留痕查询（回测/样本外/稳健性/冻结各写一条） */
  'audit:runLogs': { limit?: number; kind?: RunKind };
  /** v0.9.42 动态测试日常化：每日收盘流水线（成交由日频限价规则判定，全部 paper） */
  'paper:status': void;
  'paper:run': PaperRunRequest | void;
  'paper:backfill': PaperBackfillRequest | void;
  'paper:paramsSave': Partial<PaperParams>;
  'paper:reset': { confirm: string };
  /** v0.9.29 收盘自动冻结状态（只读内存态，非预测） */
  'journal:autoFreezeStatus': void;
  /** v0.9.31 窗口长度敏感度：同一批信号按多个 horizon 各复盘一次（防挑好看的窗口，非推荐） */
  'journal:windowSensitivity': {
    source?: JournalSourceFilter;
    /** 自定义窗口（交易日）；留空 = [5,10,20,30,60]，最多 8 个、范围 1~60 */
    horizons?: number[];
  };
  /** v0.9.31 导出记分卡 + 逐条明细为本地 CSV（弹保存框选路径，仅本地写盘、不联网） */
  'journal:exportCsv': { horizon?: number; source?: JournalSourceFilter };
  /** v0.9.32 导出全部窗口长度敏感度结果为本地 CSV（自带口径与免责、仅本地写盘、非投资建议） */
  'journal:exportWindowCsv': { source?: JournalSourceFilter; horizons?: number[] };
  /**
   * v0.9.33 一键回补最近 N 个连续交易日：按当前策略配置做事后回放。
   * ⚠️ 产物恒为 replay 诊断样本，绝不是「软件当时真实推荐过」，不能冒充 live 记录。
   */
  'journal:backfillRecent': {
    /** 回补最近几个连续交易日（1~20，缺省 5） */
    days?: number;
    /** 每个基准日冻结的 TOP N（10~100，缺省 30） */
    topN?: number;
  };
  /**
   * v0.9.34 配置快照对比：同一批历史日 × 三组**系统预设**配置（当前/全默认/单策略基线）。
   * ⚠️ 请求里**不接受 configs** —— 用户不能自由调参，从 IPC 契约上杜绝参数优化器。
   * 整段在 Worker 内完成，纯内存不落库、恒标 replay、非预测、非投资建议。
   */
  'journal:compareConfigs': {
    from?: string;
    to?: string;
    stepDays?: number;
    maxPoints?: number;
    topN?: number;
    horizon?: number;
  };
  /** M5 参数敏感度扫描：某数值参数网格取值各跑一次回测（不写回用户配置） */
  'backtest:sensitivity': {
    strategyId: string;
    paramKey: string;
    startDate: string;
    endDate: string;
    options: BacktestOptions;
    values: number[];
  };
  'stock:detail': { code: string };
  /** v0.9.21 筹码分布：基于本地 K 线的成本分布估算 */
  'stock:chip': { code: string; bins?: number };
  /** v0.9.21 龙虎榜：东财上榜记录 + 买卖席位（可指定日期，缺省最近 N 条） */
  'billboard:get': { code: string; limit?: number; date?: string };
  /** v0.9.22 多周期趋势评估：技术状态评估（非未来走势预测） */
  'stock:trend': { code: string };
  /** v0.9.23 全市场共振排行：Worker 流式扫描，force=true 强制重算；topN/asOf 可选（v0.9.24 补齐链路） */
  'ranking:resonance': { force?: boolean; topN?: number; asOf?: string };
  'scheduler:get': void;
  'scheduler:set': { config: SchedulerConfig };
  /** v0.9.65 飞书连通性自检：只发一条测试消息，不跑选股 */
  'scheduler:testPush': void;
  /** v0.9.65 立即完整跑一次定时链路（选股 + 通知 + 飞书） */
  'scheduler:runNow': void;
  'app:info': void;
  /** v0.9.52：请求主进程弹出独立模态关于窗（不跳路由，点确定不关主窗） */
  'app:about': void;
  /** v0.9.58：请求主进程弹出「操作必读」独立窗口（不跳主窗路由） */
  'app:guide': void;
  /** v0.9.63 显示缩放：读取当前档位（无入参） */
  'display:getZoom': void;
  /** v0.9.63 显示缩放：设置档位（任意数值会被夹取到最近预设档） */
  'display:setZoom': { factor: number };
  /**
   * 关于窗：渲染层把「内容实测高度」上报给主进程，主进程据此 setContentSize。
   *
   * 为什么不写死窗口高度：字体/DPI/缩放下内容高度会漂移，任何硬编码值早晚会
   * 溢出（→ 出现滚动条）或留大片空白。窗口不接收非关于窗的请求（主进程按 sender 校验）。
   */
  'window:fitContent': { height: number };
  /** P4：设置页「数据源」区块的全部输入 */
  'data:sourceConfig': void;
  'data:setSourcePreference': { cap: Capability; provider: ProviderId };
  'data:setPullEngine': { engine: PullEngine };
  /** M4 自选股：列表（带最新行情 + 信号命中联查） */
  'watch:list': void;
  /** M4 自选股：新增或更新（按 code upsert） */
  'watch:upsert': WatchUpsert;
  /** M4 自选股：移出 */
  'watch:remove': { code: string };
  /** M4 自选股：是否已自选（StockDetail 按钮态） */
  'watch:has': { code: string };
  /** M2 板块：拉取并落库板块列表+成分（首次/刷新用） */
  'sector:refresh': { withMembers?: boolean };
  /** M2 板块：板块列表（按涨幅/成交额排序） */
  'sector:list': { sort?: 'changePct' | 'amount' };
  /** M2 板块：板块详情（含成分股+库内行情） */
  'sector:detail': { id: string };
  /** v0.9.67 行业/题材热度轮动状态刻画（非预测）；kind 区分行业/题材 */
  'sector:rotation': { kind?: 'industry' | 'theme'; lookback?: number };
  /** v0.9.67 刷新题材快照（落 theme_daily） */
  'sector:refreshThemes': void;
}

/**
 * 数据来源标识。
 *
 * ⚠️ 判「是不是演示数据」**一律用 `=== 'mock'`**，绝不要写 `=== 'baostock'` ——
 * 那是 R1 已经踩过的坑：换源后旧判据恒为 false，守卫形同虚设（见 services/mockGuard.ts）。
 * 除 'mock' 之外的都是真实行情，只是取的源不同。
 */
export type DataSourceId = 'baostock' | 'tencent' | 'sina' | 'tdx' | 'tickflow' | 'mock';

/**
 * 能力层（P4）：界面上「数据源」分三层各自选源。
 * 日 K 层只有一个选项且**锁死**腾讯 qfq —— 库里 369 万根就是这个口径，换源会改写 37% 的行。
 */
export type Capability = 'universe' | 'snapshot' | 'dailyBars';

/** 行情源标识（与 providers/types.ts 的 ProviderId 同名同源，渲染层直接复用） */
export type ProviderId = 'baostock' | 'tencent' | 'sina' | 'tdx' | 'tickflow';

/** 拉取引擎：node（默认，零依赖）/ python（旧 baostock 实验路径） */
export type PullEngine = 'node' | 'python';

/** 设置页用的源健康状态灯 */
export interface ProviderStatusInfo {
  id: ProviderId;
  label: string;
  /** 需要额外安装依赖（TDX 为 true） */
  optional: boolean;
  requiredPackage: string | null;
  breaker: 'closed' | 'open' | 'half-open';
  preferredIn: Capability | null;
}

export interface LayerStatusInfo {
  cap: Capability;
  options: ProviderId[];
  available: ProviderId[];
  preferred: ProviderId | null;
}

/**
 * 已知口径偏差条目：库里「口径不自洽但已定位、已处理 / 有意保留」的行。
 *
 * 为什么显式记成名单而不是靠扫描现算（P4/P5 教训）：
 *   P4 用 `abs(preClose - lag(close)) / lag(close) > 5%` 扫出来 3 行、修完复验归零，
 *   结果**下一次再扫就扫不出任何东西了**——偏差已经消失，可「这段代码为什么存在、
 *   未来怎么防范」这件事必须留痕，否则下一个人换源重灌时会重蹈覆辙。
 *   所以名单是**事实记录**，不是实时检测结果；UI 只做如实提示，不做自动判定。
 */
export interface AdjustBiasEntry {
  code: string;
  /** 受影响的日期（可能有多个除权日） */
  dates: string[];
  /** 偏差类型 */
  kind: 'preClose-unadjusted' | 'missing-qfq' | 'amount-gap';
  /** 一句话说清「哪里错了、错成什么样」 */
  detail: string;
  /** 处理动作 */
  fix: string;
  /** 状态：fixed=已修复留痕 / retained=有意保留（如 no-data 的老行） */
  status: 'fixed' | 'retained';
  /** 记录写入时间（ISO） */
  recordedAt: string;
}

export interface SourceConfig {
  providers: ProviderStatusInfo[];
  layers: LayerStatusInfo[];
  engine: PullEngine;
  /** 日 K 层锁死说明（不给切换，见 §0.5 换源改写 37.54% 的实测） */
  dailyLock: { provider: ProviderId; adjust: 'qfq' };
  /** 本机是否检测到 Python 解释器（只判解释器，不判桥脚本） */
  pythonAvailable: boolean;
  /** 用户在设置页保存的解释器路径（meta.pythonPath）；null=未配置，走环境变量/自动探测 */
  pythonPath: string | null;
  /**
   * Python 桥脚本（baostock_fetcher.py）是否在位。
   * v0.9.5 起打包版不再随包发布 python/，这里会是 false → UI 必须把「Python / baostock（实验）」置灰。
   */
  pythonScriptReady: boolean;
  /** 库内带成交额（amount≠0）的行占比 0~1；换源后新行 amount=0，这个数会缓慢下降 */
  amountCoverage: number | null;
  /** 已知口径偏差名单（meta.knownAdjustBias）；空数组 = 库里没这回事 */
  adjustBias: AdjustBiasEntry[];
}

/** 本地行情库状态 */
export interface DbStatus {
  stockCount: number;
  /** 真正带 K 线的标的数（可能小于 stockCount：目标内但有标的没取到数据） */
  poolCount: number;
  barCount: number;
  /** 最后一次写入时间（ISO 字符串） */
  lastUpdate: string | null;
  /** 见 DataSourceId；判断是否演示数据用 === 'mock'。null = 真正空库（尚未拉过数据），不亮演示红标 */
  dataSource: DataSourceId | null;
  /** K 线起始日期 */
  barFrom: string | null;
  /** K 线截止日期 */
  barTo: string | null;
  /** 当前选股池上限（0=全部） */
  poolLimit: number;
  /** 最近一次写入实际命中的源（meta.provider） */
  provider: ProviderId | null;
  /** 最近一次写入的复权口径（meta.adjust） */
  adjust: 'qfq' | 'hfq' | 'none' | null;
  /** 库内带成交额占比（meta.amountCoverage）；null=从未统计 */
  amountCoverage: number | null;
  /**
   * 当前拉取引擎（meta.pullEngine）：'node'（默认，零依赖）/ 'python'（旧 baostock 实验路径）。
   * Dashboard 的进度条文案要按这个显示，不能写死「baostock 逐只拉取」。
   */
  engine: PullEngine;
  /**
   * 当前日 K **主源**（M6）：锁死腾讯 qfq，用户不可切换；v0.9.72 起主源故障时可自动走
   * TickFlow 同口径备用源（见 fallback* 字段），但 LOCKED 与主源标识都不变。
   */
  dailySource: ProviderId;
  /** 日 K 源熔断状态（M6）：closed=正常 / open=已熔断（日 K 暂不可用）/ half-open=试探中 */
  dailyBreaker: 'closed' | 'open' | 'half-open';
  /**
   * 日 K 主源是否处于「降级/不可用」态（M6）。
   * open/half-open = 腾讯熔断；v0.9.72 起仍可能由 TickFlow 兜底，
   * UI 必须同时展示 fallbackUsed/fallbackRejected，不能只说「拉不到」。
   */
  degraded: boolean;
  /** 最近一次拉取实际兜底成功的源（null = 未走兜底）；目前只可能是 tickflow */
  fallbackProvider: ProviderId | null;
  /** 最近一次拉取由兜底源供数的标的数 */
  fallbackUsed: number;
  /** 因跨源重叠根对拍不一致被整只拒绝写入的标的数（保护历史库，不算失败） */
  fallbackRejected: number;
  /** 最近一次发生兜底的拉取时间（ISO） */
  fallbackAt: string | null;
}

/** 数据健康（v0.9.2）：本地标的覆盖度——universeSize 缺失表示尚未跑过全市场口径回填 */
export interface DataHealth {
  /** 库内标的总数（stocks 表） */
  stocksCount: number;
  /** 最近一次全市场口径名单总数（meta.universeSize；null=未知） */
  universeSize: number | null;
  /** 最后一次写入时间（ISO 字符串） */
  lastUpdate: string | null;
}

/** 拉取历史数据结果 */
export interface PullResultPayload {
  inserted: number;
  updated: number;
  error: string | null;
  /** 见 DataSourceId；判演示数据用 === 'mock' */
  source?: DataSourceId;
  /** 本次目标标的数 */
  codes?: number;
  /** 本次未取到数据的标的数（服务端波动） */
  failed?: number;
  /** 本次全市场名单总数（fill-missing/全量时由名单接口返回） */
  universeSize?: number;
  /** v0.9.75：断点续拉时的断点值（已完成只数），0 = 从头开始 */
  resumedFrom?: number;
}

/** v0.9.75 拉取断点查询（active=false 表示没有未完成的任务） */
export interface PullCheckpointPayload {
  active: boolean;
  mode: PullMode | null;
  universe: number;
  done: number;
  total: number;
  bars: number;
  updatedAt: string;
}

/** Python 通道关心的三个依赖；版本值为 null 表示未安装或探测失败 */
export type PythonModuleName = 'pandas' | 'baostock' | 'akshare';

/** 单个依赖的真实探测结果（来自 -c 执行，不是猜的） */
export interface PythonModuleStatus {
  name: PythonModuleName;
  installed: boolean;
  version: string | null;
  /** 缺失时给出的可执行安装命令；已安装为 null */
  installCommand: string | null;
}

/** 持久化 Python 解释器路径的结果；path=null 表示已清空配置 */
export interface PythonPathSetResult {
  ok: boolean;
  error: string | null;
  path: string | null;
}

/** Python/baostock 环境探测结果（结构化，错误不静默） */
export interface PythonDetectResult {
  /** 命中的可用解释器路径；null 表示未找到带 baostock 的解释器（保留旧 UI 语义） */
  found: string | null;
  /** 本次展示用的解释器路径（优先用户配置；可能是缺少依赖的那个，供用户按提示修补） */
  path: string | null;
  /** sys.version_info 前三位，如 "3.12.4"；探测失败为 null */
  version: string | null;
  /** 本次 path 的来源：用户配置 / 环境变量 / 自动探测 */
  source: 'configured' | 'env' | 'auto' | null;
  /** 已生成的全部候选路径（诊断用） */
  candidates: string[];
  /** 实际尝试过的候选（按顺序，用于定位卡在哪一步） */
  tried: string[];
  /** pandas / baostock / akshare 各自有无 */
  modules: PythonModuleStatus[];
  /** 每个候选的失败原因（不静默吞错）；全部成功时为空数组 */
  errors: string[];
  /** 缺失模块的安装命令汇总，UI 可直接展示 */
  installCommands: string[];
}

/** A 股行情行（本地库已有标的的最新一根 K 线汇总） */
export interface MarketRow {
  code: string;
  name: string;
  industry: string;
  market: string;
  /** 最新交易日 */
  date: string;
  close: number;
  preClose: number;
  /** 涨跌额 */
  change: number;
  /** 涨跌幅 % */
  changePct: number;
  /** 成交量（手） */
  volume: number;
  /** 成交额（元） */
  amount: number;
  /** 本地 K 线根数 */
  bars: number;
  barFrom: string;
  barTo: string;
}

/** 拉取进度事件（主进程 → 渲染进程单向推送） */
export interface PullProgress {
  phase: 'code-list' | 'fetch' | 'done' | 'error';
  done: number;
  total: number;
  bars: number;
  message: string;
}

/** IPC 响应载荷映射：channel -> 返回值 */
export interface IpcResponseMap {
  'data:pullHistory': PullResultPayload;
  'data:pullCheckpoint': PullCheckpointPayload;
  'data:status': DbStatus;
  'data:sourceConfig': SourceConfig;
  'data:setSourcePreference': { ok: boolean; error: string | null };
  'data:setPullEngine': { ok: boolean; error?: string | null };
  'data:detectPython': PythonDetectResult;
  'data:setPythonPath': PythonPathSetResult;
  'data:dataHealth': DataHealth;
  'market:list': MarketRow[];
  'limitup:pool': LimitUpPoolResult;
  'sentiment:get': SentimentResult;
  'strategy:list': StrategyMeta[];
  'strategy:configGet': StrategyConfig[];
  'strategy:configSave': { ok: boolean };
  'strategy:applyPreset': { ok: boolean; presetId: string; count: number };
  'strategy:listPresets': StrategyPresetInfo[];
  'screener:run': ScreenResult;
  'backtest:run': BacktestResult;
  'backtest:exportExcel': { ok: boolean; path?: string | null; error?: string | null; canceled?: boolean };
  'backtest:compare': StrategyCompareResult;
  'backtest:sensitivity': SensitivityResult;
  'walkforward:run': WalkForwardResult;
  'paramRobustness:run': ParamRobustnessResult;
  'health:strategy': StrategyHealthResult;
  'journal:snapshotLive': SnapshotResult;
  'journal:replay': SnapshotResult;
  'journal:review': SignalJournalReview;
  'journal:clear': JournalClearResult;
  'entry:check': EntryCheckResult | null;
  'entry:history': HistoryComparison;
  'entry:exportCsv': EntryExportResult;
  'decision:forecast': Forecast;
  'decision:screen': ScreeningResult;
  'decision:drift': DriftResult;
  'decision:batchCheck': EntryCheckResult[];
  'decision:exportCsv': EntryExportResult;
  'ext:sync': ExtSyncResult[];
  'ext:status': ExtDataStatus;
  'order:list': OrderBookView;
  'order:create': { ok: boolean; id: number; error: string | null };
  'order:advance': { ok: boolean; order: OrderRecord | null; error: string | null };
  'order:delete': { ok: boolean; error: string | null };
  'order:reconcile': ReconcileReport;
  'order:account': PaperAccountView;
  'order:place': PlaceFromSignalsResult;
  'order:engineTrace': {
    dbOrderId: number;
    omsOrderId: string | null;
    entries: Array<{
      seq: number;
      at: string;
      component: string;
      kind: string;
      decision?: string;
      reason?: string;
      orderId?: string;
      mode?: string;
      summary: Record<string, unknown>;
    }>;
    note: string;
  };
  'order:engineReconcile': {
    checkedAt: string;
    localOrders: number;
    remoteOrders: number;
    issues: Array<{ orderId: string; kind: string; detail: string }>;
    ok: boolean;
    note: string;
    dbOrders: number;
    dbUnmapped: number[];
  };
  'order:importBroker': {
    ok: boolean;
    /** 解析出的成交流水条数 */
    parsed: number;
    /** 实际入库条数（唯一键去重后） */
    inserted: number;
    /** 解析失败/被跳过的行（带行号与原因，不静默丢弃） */
    skipped: { line: number; raw: string; reason: string }[];
    note: string;
  };
  'order:reconcileBroker': BrokerReconcileReport;
  'order:brokerFills': BrokerFillRow[];
  'order:brokerClear': { ok: boolean; note: string };
  'financial:pull': FinancialPullResult;
  'financial:status': FinancialCoverage & { periods: string[] };
  'financial:clear': { ok: boolean; note: string };
  'audit:readiness': ReadinessReport;
  'audit:readinessProbe': ReadinessReport;
  'audit:runLogs': RunLogRow[];
  'paper:status': PaperDailyStatus;
  'paper:run': PaperDailyResult;
  'paper:backfill': PaperBackfillResult;
  'paper:paramsSave': { ok: boolean; params: PaperParams };
  'paper:reset': { ok: boolean; deletedOrders: number; error: string | null };
  'journal:autoFreezeStatus': AutoFreezeStatus;
  'journal:windowSensitivity': WindowSensitivity;
  'journal:exportCsv': JournalExportResult;
  'journal:exportWindowCsv': JournalExportResult;
  'journal:backfillRecent': BackfillResult;
  'journal:compareConfigs': ConfigComparisonResult;
  'stock:detail': StockDetail | null;
  'stock:chip': ChipDistributionResult | null;
  'billboard:get': BillboardResult;
  'stock:trend': TrendAnalysisResult | null;
  'ranking:resonance': ResonanceRankResult;
  'scheduler:get': SchedulerConfig;
  'scheduler:set': { ok: boolean };
  'scheduler:testPush': FeishuPushResult;
  'scheduler:runNow': SchedulerRunNowResult;
  'app:info': AppInfo;
  'app:about': void;
  'app:guide': void;
  /** v0.9.63 显示缩放状态（factor/presets/defaultFactor） */
  'display:getZoom': DisplayZoomState;
  /** v0.9.63 设置结果 */
  'display:setZoom': DisplayZoomSetResult;
  'window:fitContent': void;
  'watch:list': WatchlistRow[];
  'watch:upsert': { ok: boolean; error?: string | null };
  'watch:remove': { ok: boolean };
  'watch:has': { has: boolean };
  'sector:refresh': { ok: boolean; sectors: number; members: number; error?: string | null };
  'sector:list': SectorRow[];
  'sector:detail': SectorDetail | null;
  'sector:rotation': RotationResult;
  'sector:refreshThemes': { ok: boolean; themes: number; error?: string | null };
}

/** IPC 事件映射：主进程 -> 渲染进程单向推送 */
export interface IpcEventMap {
  'data:pullProgress': PullProgress;
  'app:navigate': { path: string };
  /** v0.9.33 窗口敏感度逐窗口进度（只带进度、不带任何中间结果） */
  'journal:windowProgress': WindowProgress;
}

export type IpcChannel = keyof IpcRequestMap;
export type IpcEvent = keyof IpcEventMap;
