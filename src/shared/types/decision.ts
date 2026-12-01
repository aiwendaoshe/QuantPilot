import type { ScoreBreakdown } from './signal';
import type { EntryPlan, CompletenessLevel } from './entryCheck';
import type { RiskLimits } from '../riskGate';

/**
 * 决策支持层共享类型（v0.9.38）——「概率化前瞻 + 规则化候选 + 真实扩展数据 + 分组漂移」。
 *
 * ★ 立场（与主子确认后正面落地）：
 *   主子要「有预测、有推荐、切实可用」。本层用专业量化里经得起实盘检验的形态满足：
 *     · 预测 = 基于**样本外**历史统计的概率化前瞻（条件期望 / 胜率 / 分位区间 / 置信度 / 可回溯校准），
 *       是「给定当前形态，历史同类未来收益分布」的统计估计，不是「明天涨到几块」的假预言；
 *     · 推荐 = 按**主子自定义规则**筛出的候选清单 Top-N（规则由用户设、每项带依据与按计划最大亏损），
 *       是「按你的规则排出的候选池」，不是「我保证这只赚钱」的荐股。
 *
 * ★ 类型层红线（与 v0.9.35/36 一脉相承，但本层允许统计前瞻字段）：
 *   禁止字段：targetPrice / guaranteed / shouldBuy / suitable / buySignal / sellSignal / verdict / rank-as-buy。
 *   允许字段：pointEstimate（条件期望）/ winRate / expectedRange / confidenceTier / candidates / rank（候选序号）。
 *   任何输出都不得把统计期望写成确定收益，不得把候选清单写成买入指令。
 */

/* ============================ 一、真实扩展数据（东财） ============================ */

/** 归一化后的解禁批次（FREE_DATE 是事前公开的解禁日程，不是行情数据） */
export interface UnlockRow {
  code: string;            // 不带市场前缀，如 '600519'
  name: string;
  freeDate: string;        // YYYY-MM-DD
  /** 解禁市值（万元，东财原始口径 LIFT_MARKET_CAP） */
  liftMarketCapWan: number | null;
  /** 占流通股本比例（东财 FREE_RATIO，原始口径，可能 >1 需原样保留不臆改） */
  freeRatio: number | null;
  freeSharesType: string;
  /** 数据录入/更新时间（东财 EUTIME），仅作可追溯标记，不当作首次公告日 */
  eutime: string;
}

/** 归一化后的指数日 K（严格 asOf 截断后用于大盘相对强弱，绝不读未来） */
export interface IndexBar {
  indexCode: string;       // 如 '1.000001'
  date: string;            // YYYY-MM-DD
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
}

/** 个股市值快照（东财 push2；★ 是「抓取时当前值」，不是历史时点市值） */
export interface MarketCapRow {
  code: string;            // 不带前缀
  name: string;
  /** 总市值（元）；优先 f20，回退 f116 */
  totalCap: number | null;
  /** 流通市值（元）；优先 f21，回退 f117 */
  floatCap: number | null;
  snappedAt: string;
}

/** 市值/规模档位（用 asOf 当日成交额分位或当前市值划分，口径见 caveats） */
export type CapTier = 'XS' | 'S' | 'M' | 'L' | 'XL' | 'UNKNOWN';

export const CAP_TIER_LABEL: Record<CapTier, string> = {
  XS: '小微', S: '偏小', M: '中等', L: '偏大', XL: '大型', UNKNOWN: '未分级',
};

/** 临近解禁提示（事前日历，只做风险提示，绝不参与评分/回测/前瞻标签） */
export interface UnlockHint {
  code: string;
  name: string;
  freeDate: string;
  daysAway: number;
  liftMarketCapWan: number | null;
  freeRatio: number | null;
  freeSharesType: string;
  note: string;
}

/** 数据源同步状态（UI 如实展示，网络失败不伪造） */
export interface ExtDataStatus {
  unlock: { rows: number; lastSync: string | null; lastError: string | null };
  index: { rows: number; indexCodes: string[]; lastSync: string | null; lastError: string | null };
  marketCap: { rows: number; lastSync: string | null; lastError: string | null };
  /** 数据可得性声明：哪些维度本地已接入、哪些仍不可核验 */
  coverageNotes: string[];
  disclaimer: string;
}

/** 同步结果（ext:sync 返回） */
export interface ExtSyncResult {
  ok: boolean;
  kind: 'unlock' | 'index' | 'marketCap' | 'all';
  fetched: number;
  written: number;
  error: string | null;
  syncedAt: string;
}

/* ============================ 二、概率化前瞻（预测） ============================ */

/** 置信度分级：样本外统计证据的强弱，措辞刻意避开「可买/推荐」 */
export type ConfidenceTier =
  | 'insufficient'      // 样本外样本 < 10：证据不足，不建议据此推断
  | 'no-outperform'     // 样本外均值 ≤ 0：样本外未跑赢等权基准
  | 'evidence-limited'  // 有正超额但样本量/显著性不足
  | 'evidence-strong';  // 样本量大且样本外正超额显著（仍只是「历史统计」）

/**
 * 可回溯校准记录：专业预测与算命的根本区别。
 * 每次前瞻都留一条「我说了什么 + 依据 + 时点」，之后窗口到期可回填 actualExcess 对照，
 * 长期统计「前瞻是否校准」，而不是永不复盘的单向断言。
 */
export interface ForecastCalibration {
  forecastId: string;
  asOf: string;
  strategyId: string;
  horizon: number;
  pointEstimate: number | null;
  rangeLow: number | null;
  rangeHigh: number | null;
  sampleCount: number;
  generatedAt: string;
  /** 窗口到期后由复盘口径回填的实际超额；未到期恒为 null */
  actualExcess: number | null;
  /** 是否落在 [rangeLow, rangeHigh] 内；未到期恒为 null */
  hitRange: boolean | null;
}

export interface Forecast {
  strategyId: string;
  horizon: number;
  asOf: string;
  generatedAt: string;
  /** 核心前瞻：基于样本外段的条件期望超额（小数） */
  pointEstimate: number | null;
  /** 前瞻区间 [P25, P75]，明确是离散区间而非保证区间 */
  expectedRange: [number | null, number | null];
  /** 样本外正超额占比（历史胜率，非本次胜率） */
  winRate: number | null;
  /** 样本外已到期可统计样本数 */
  sampleCount: number;
  inSampleCount: number;
  /** 样本内条件期望（用于暴露参数过拟合衰减） */
  inSampleAvg: number | null;
  /** 样本外条件期望（= pointEstimate 的独立列，便于对比） */
  outSampleAvg: number | null;
  /** 样本外相对样本内的衰减说明（扎心数字，防把样本内调参结果当预测） */
  decayNote: string;
  confidenceTier: ConfidenceTier;
  confidenceLabel: string;
  /** 真正可读的前瞻结论（如「历史同类样本外超额中枢 +1.8%，胜率 58%」） */
  forecastLabel: string;
  /** 超额标准差（离散度，越大越不可依赖单点估计） */
  dispersion: number | null;
  tStat: number | null;
  calibration: ForecastCalibration;
  caveats: string[];
  disclaimer: string;
}

export const FORECAST_DISCLAIMER =
  '本前瞻是基于历史同类信号样本外统计的条件期望估计，不是价格预言、不是收益承诺、不构成投资建议；' +
  '样本外段仅按 asOf 时间顺序切分，仍来自同一批历史行情与同一套已定参数，存在数据窥探与幸存者偏差；' +
  '统计不含手续费、滑点，未按 T+1 不可成交过滤；历史分布不代表本次结果，任何置信度都不保证未来收益。';

/* ============================ 三、规则化候选清单（推荐） ============================ */

/** 主子自设的候选筛选规则（软件不替用户决定风险偏好） */
export interface ScreeningRules {
  /** 形态完备度下限 0-100 */
  minCompleteness: number;
  /** 最多允许的「本地可验证风险事实」条数（不含数据覆盖声明） */
  maxRiskFlags: number;
  /** 是否排除带 block 级风险项的标的 */
  excludeBlock: boolean;
  /** 是否要求 7 因子中趋势强度达标（>=60） */
  requireTrend: boolean;
  /** 候选池来源 */
  pool: 'watchlist' | 'recent-signals' | 'all';
  /** 最多输出条数 */
  topN: number;
  /**
   * v0.9.39 组合级风控上限（与回测的 RiskGate 同一份定义）。
   * 缺省用 DEFAULT_RISK_LIMITS；此处只做「按规则一次建满 Top-N 会不会越过总仓位」的机械判定。
   */
  riskLimits?: RiskLimits;
}

export const DEFAULT_SCREENING_RULES: ScreeningRules = {
  minCompleteness: 60,
  maxRiskFlags: 2,
  excludeBlock: true,
  requireTrend: false,
  pool: 'watchlist',
  topN: 10,
};

/** 单个候选（带入选依据与按计划最大亏损；rank 只是清单序号，不是「越前越该买」） */
export interface CandidateItem {
  rank: number;
  code: string;
  name: string;
  industry: string;
  capTier: CapTier;
  completeness: number;
  completenessLevel: CompletenessLevel;
  /** 入选依据：由哪些达标项构成（只陈述规则命中，不写「建议买入」） */
  reasons: string[];
  /** 本地可验证风险事实条数（不含数据覆盖声明） */
  riskCount: number;
  riskLabels: string[];
  /** 临近解禁提示（真实数据源，可能为空） */
  unlockHint: string | null;
  /** 按用户自设计划：最大单笔亏损占总资金比例 */
  maxLossOfCapital: number;
  /** 7 因子明细，供核对 */
  breakdown: ScoreBreakdown;
}

/** 组合级敞口判定结果（v0.9.39）：把「N 只 × 单票仓位」这个乘法摆到用户面前 */
export interface ScreeningRiskGate {
  limits: RiskLimits;
  plannedExposure: number;
  allowed: boolean;
  reason: string;
}

export interface ScreeningResult {
  generatedAt: string;
  asOf: string;
  rules: ScreeningRules;
  plan: EntryPlan;
  candidates: CandidateItem[];
  /** 扫描 / 通过 / 淘汰 的只数，透明度 */
  scanned: number;
  passed: number;
  rejected: number;
  /** 数据源状态：候选池为空/网络失败如实说明，不伪造候选 */
  poolNote: string;
  /** v0.9.39：按当前规则建满清单时的组合敞口判定（不拦截出清单，只如实提示） */
  riskGate: ScreeningRiskGate;
  caveats: string[];
  disclaimer: string;
}

export const SCREENING_DISCLAIMER =
  '本清单是按您自定义规则（完备度门槛 / 风险红线 / 止损仓位）筛出的候选池，不是买入指令、不构成投资建议；' +
  '形态完备度高只代表当前技术形态符合条件的程度高，不代表未来会涨；排序只是规则命中程度，不是收益排名。' +
  '止损、仓位、持有天数由您自设，软件只把「按您的计划最大亏损多少」算清楚，不替您做风险偏好决策。';

/* ============================ 四、分组漂移 ============================ */

export interface DriftCohort {
  key: string;
  label: string;
  sampleCount: number;
  avgExcess: number | null;
  positiveShare: number | null;
  excessP25: number | null;
  excessP50: number | null;
  excessP75: number | null;
}

export interface DriftResult {
  strategyId: string;
  horizon: number;
  generatedAt: string;
  industry: DriftCohort[];
  capTier: DriftCohort[];
  /** 分组口径说明：哪些是静态字段、哪些有前视/时点错配 */
  method: string;
  caveats: string[];
  disclaimer: string;
}

export const DRIFT_DISCLAIMER =
  '按行业 / 规模分组只是对已发生信号超额分布的事后切片，不是分组择时、不是策略归因、不构成投资建议；' +
  '行业为 stocks 表静态字段；规模档用信号发生日 asOf 当日成交额分位作代理（零前视），' +
  '接入的当前市值快照只用于当期展示、存在时点错配，绝不用于历史分组；' +
  '分组差异混合市场风格 / 行情阶段 / 样本量差异，样本 < 10 的分组不做推断，恒为 replay 事后重建。';

/* ============================ 五、批量导出的入参 ============================ */

export type DecisionExportKind = 'batch-check' | 'candidates' | 'forecast' | 'drift';
