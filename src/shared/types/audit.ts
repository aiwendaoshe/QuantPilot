/**
 * 审计与可复现契约（v0.9.39，对应静态审计维度 5/6 的整改）
 *
 * 设计立场：
 *  - 一次回测 / 一次信号冻结，必须能回答「当时用的是哪套参数、哪批数据」。
 *    没有这个绑定，事后任何数字都无法复算，也就无法证伪。
 *  - 指纹是**非加密的稳定摘要**，只用于「同/不同」的判定与对账，不做安全用途。
 *  - 快照只存 JSON 基本类型（number/boolean/string），保证跨版本可读、可 diff。
 */
import type { ParamValue } from './strategy';

/** 单条策略的参数快照（键已排序，序列化结果稳定） */
export interface StrategyParamSnapshot {
  id: string;
  enabled: boolean;
  params: Record<string, ParamValue>;
}

/** 一次计算所用的完整输入快照 */
export interface ConfigSnapshot {
  /** 稳定指纹（见 strategy/configSnapshot.ts）；同输入必同值 */
  hash: string;
  /** 全部策略的参数快照（含未启用的，便于还原「当时为什么没选它」） */
  strategies: StrategyParamSnapshot[];
  /** 本次计算的主策略（回测/前瞻类）；null = 选股全量（不针对单一策略） */
  strategyId: string | null;
  /** 数据版本：库内最新交易日 + K 线根数 + 池上限，用来判定「换没换数据」 */
  dataVersion: string;
  /** 软件版本，用于跨版本复现时区分行为差异 */
  appVersion: string;
  /** 回测选择模式（firstCome/topN），null = 非回测场景 */
  selectionMode: 'firstCome' | 'topN' | null;
  /** 快照生成时间（ISO），仅作留痕，不参与指纹 */
  builtAt: string;
}

/**
 * 抽样分层明细（v0.9.40）：让「样本代表全市场」可被检查，而不是被宣称。
 * 每层给出「全池有多少 / 进了多少」，一算就知道某层是不是被结构性漏掉了。
 */
export interface Stratum {
  /** 层名：sh-main / sh-star / sz-main / sz-gem / bj / other */
  key: string;
  /** 该层在全池中的标的数 */
  universe: number;
  /** 该层最终进入样本的标的数 */
  picked: number;
}

/**
 * 参与计算的池子口径。审计要求「样本从哪来」必须写进结果，
 * 否则「回测跑的是哪 500 只」只能靠翻代码猜。
 */
export interface PoolInfo {
  /** all = 时点存活全集；sampled = 受上限截断的确定性抽样；watchlist = 自选池 */
  mode: 'all' | 'sampled' | 'watchlist' | 'unknown';
  /** 实际参与计算的标的数 */
  poolSize: number;
  /** 库内标的总数（抽样前） */
  universeSize: number | null;
  /** 抽样种子（mode=sampled 时有值，保证同种子同样本） */
  seed: number | null;
  /** asOf 时点存活过滤是否生效（stocks 表缺 ipo/out 列时为 false） */
  pointInTime: boolean;
  /** v0.9.40：按板块分层抽样的明细（未抽样时为全池分层统计） */
  strata?: Stratum[];
  /** 人类可读口径说明，UI 原样展示 */
  note: string;
  /** v0.9.46：池内「时点在市、之后退市」的样本数（0 = 未检测到，不代表样本无偏差） */
  delistSampleCount?: number;
  /** v0.9.46：池的上市状态判定时点（空 = 按当前在市过滤，回测路径禁用） */
  asOf?: string;
  /** v0.9.47：K 线右界（回测终点），与 asOf 严格分离；空 = 未设右界 */
  barsAsOf?: string;
  /** v0.9.47：池构造语义 —— asOf=起点时点存活池；interval=区间内任意时点可交易的全景池 */
  universeMode?: 'asOf' | 'interval';
  /** v0.9.47：退市样本保底配额（0 = 未启用；>0 属有意过采样，须在净值解读时折算） */
  delistQuota?: number;
  /** v0.9.47：实际由保底配额补入的退市样本数 */
  delistQuotaHit?: number;
  /** v0.9.47：池内「回测区间内才 IPO」的新股数 */
  ipoSampleCount?: number;
}

/**
 * 计算类型：区分回测 / 样本外 / 参数敏感度 / 信号冻结 / 每日日常化 / 就绪探针。
 *
 * ★ v0.9.43 把「就绪探针」从 backtest 里拆成独立 kind，一举两得：
 *   ① 探针留痕能被自己的缓存按 kind 精确命中（不必靠 summary_json 里的 probe:true 做 LIKE 匹配，那种匹配又脏又易碎）；
 *   ② 「用户自己跑的回测」与「软件为自检跑的回测」在留痕里不再是同一种东西 —— 混在一起时，
 *      「最近一次回测」到底是谁跑的，只能靠翻 JSON 才知道。
 */
export type RunKind =
  | 'backtest'
  | 'walkforward'
  | 'paramRobustness'
  | 'journal'
  | 'screening'
  | 'paperDaily'
  | 'readinessProbe';

/** run_log 一行（即一次可复现的计算留痕） */
export interface RunLogRow {
  id: number;
  kind: RunKind;
  createdAt: string;
  configHash: string;
  configJson: string;
  dataVersion: string;
  appVersion: string;
  strategyId: string;
  summaryJson: string;
}

/** 写入 run_log 的入参（id 由库生成） */
export type RunLogInput = Omit<RunLogRow, 'id'>;

/**
 * 动态测试就绪自检（v0.9.40）
 *
 * 存在的意义：上一轮审计结论是「不具备动态测试条件」。整改完不能只说「修好了」——
 * 把「具备条件」写成 8 条能在真实库上现算的判据，每项都带数字证据，不合格就是不合格。
 */
export interface ReadinessItem {
  /** R1–R9 固定编号，便于跨版本对比同一项的通过情况（R9 于 v0.9.42 增加） */
  id: string;
  title: string;
  /** pass = 合格；warn = 不阻断但需知情；fail = 阻断（任一 fail 即不具备条件） */
  status: 'pass' | 'warn' | 'fail';
  /** 人类可读结论，带真实数字 */
  detail: string;
  /** 判定依据（口径说明，供第三方复核） */
  evidence: string;
}

/**
 * 探针缓存状态（v0.9.43）
 *
 * 探针本身是「跑一次 120 只 × 120 日的完整小回测」，代价 30~60 秒。
 * 但它的**输入**只有三样：策略参数、数据版本、软件版本 —— 三者都没变，
 * 重跑一次的结果必然相同，重跑就只是让用户白等。
 *
 * 于是把这三样做成缓存键，命中就直接复用库里的真实留痕。
 * ★ 缓存里存的是「当时真的跑过」这件事，不是伪造的通过结论：
 *   跑失败不写留痕 → 失败永远命中不了 → 不会出现「缓存说通过、其实没跑过」。
 */
export interface ProbeCacheInfo {
  /** 三键是否命中（= 库里已有同一组输入的真实探针留痕） */
  available: boolean;
  /** 命中时那条留痕的时间；未命中为 null */
  verifiedAt: string | null;
  /** 距今天然小时数（未命中为 null）；用来在界面上说清「这个结论有多旧」 */
  ageHours: number | null;
  /** 当前输入的配置指纹（16 位 sha1） */
  configHash: string;
  /** 当前数据版本串（bars:日期/根数|pool:上限） */
  dataVersion: string;
  appVersion: string;
  /** 命中时：那条留痕当时跑在哪个线程 */
  via: 'worker' | 'main' | null;
  /** 命中时：那次跑的订单数 / 事件重放自校验结果 */
  orders: number;
  replayConsistent: boolean | null;
}

/** 后台预跑状态（v0.9.43）：让「已经在后台算了」成为可见事实，而不是突然变快说不清原因 */
export type ProbeWarmState = 'idle' | 'running' | 'done' | 'failed';

export interface ReadinessReport {
  checkedAt: string;
  /** 是否具备进入动态测试的条件（= 无任何 fail） */
  ready: boolean;
  items: ReadinessItem[];
  /** 阻断项（fail） */
  blockers: string[];
  /** 知情项（warn） */
  warns: string[];
  /**
   * v0.9.41：最近一次现场探针跑在哪个线程。
   * `worker` = 计算线程（主进程不阻塞）；`main` = Worker 不可用时的兜底（会短暂阻塞窗口事件）；
   * `null` = 本次会话还没跑过探针。
   */
  probeVia?: 'worker' | 'main' | null;
  /** v0.9.43：本次探针结果从哪来 —— `cache` 命中旧留痕（秒出）/ `fresh` 现场重算 / `null` 本次没跑 */
  probeHit?: 'cache' | 'fresh' | null;
  /** v0.9.43：缓存三键的现状（每次自检都现算，供界面提前告知「点下去会快」） */
  probeCache?: ProbeCacheInfo | null;
  /** v0.9.43：后台预热状态 */
  probeWarm?: ProbeWarmState;
  note: string;
}
