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
}

/** 计算类型：区分回测 / 样本外 / 参数敏感度 / 信号冻结 / 每日日常化（v0.9.42） */
export type RunKind = 'backtest' | 'walkforward' | 'paramRobustness' | 'journal' | 'screening' | 'paperDaily';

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
  note: string;
}
