/**
 * 信号日志与事后复盘（v0.9.28）
 *
 * ⚠️ 定位：把软件「说过的话」在 asOf 时点冻结存档（永不回写），事后用真实 K 线逐条回看，
 * 输出一张**可证伪的记分卡**——回答小白一句话：「这个软件历史上给出的观察信号，
 * N 个交易日后到底跑赢还是跑输全市场？」
 *
 * 五条诚实铁律（与 v0.9.22~0.9.27 一脉相承）：
 *   ① 只做事后统计，**绝不预测未来**、不给买卖方向、不给仓位指令；
 *   ② 结论档位刻意不设「可用 / 推荐 / 能赚钱」，最乐观档叫 positive-history，
 *      并明确「历史有正超额 ≠ 未来能复制 ≠ 买入依据」；
 *   ③ 未到期（pending）与数据缺失（invalid）单列、绝不悄悄剔除来美化胜率；
 *   ④ live（软件当时真实给出的结果）与 replay（历史重放重建的结果）**分开标注**——
 *      replay 不是「软件当时真的推荐过」，存在幸存者/参数偏差，不能冒充真实记录；
 *   ⑤ 这是**信号层面的价格变化观察**，不含手续费、滑点、T+1、涨跌停不可成交，
 *      不是可交易收益，实盘只会更差。全部内容非投资建议。
 */

/** 信号来源：live=冻结当时真实选股结果 / replay=历史重放重建（非真实推荐记录） */
export type JournalSource = 'live' | 'replay';

/** 来源筛选 */
export type JournalSourceFilter = 'all' | JournalSource;

/** 冻结入库的一条信号快照（写入后永不回写、永不篡改） */
export interface JournalEntry {
  id: number;
  /** 真实写入时刻（ISO），与 asOf 区分：asOf 是信号基准交易日 */
  capturedAt: string;
  /** 信号基准交易日（'YYYY-MM-DD'） */
  asOf: string;
  source: JournalSource;
  code: string;
  name: string;
  strategyId: string;
  signalType: string;
  /** 触发时的综合评分 0~100（冻结快照，仅用于展示/分层，不参与事后收益计算） */
  score: number;
  /** 触发价（冻结快照）；复盘收益一律以库内收盘为准，此值只用于核对 */
  price: number;
  /** 触发理由（人类可读，冻结快照） */
  reason: string;
}

/** 冻结写入时的入参（比 JournalEntry 多一个 extra_json 原文） */
export interface JournalInsertRow {
  capturedAt: string;
  asOf: string;
  source: JournalSource;
  code: string;
  name: string;
  strategyId: string;
  signalType: string;
  score: number;
  price: number;
  reason: string;
  /** 触发时的 extra 快照 JSON（只存档，不参与统计） */
  extraJson: string;
  /**
   * 冻结时所用配置快照的指纹（v0.9.39）；空串 = 该版本之前的记录，未留痕。
   * 与 run_log.config_hash 对应，可反查当时完整的策略参数与数据版本。
   */
  configHash?: string;
}

/** 单条复盘的判定状态 */
export type ReviewStatus = 'reviewed' | 'pending' | 'invalid';

/** 单条信号的事后复盘明细 */
export interface ReviewRow {
  id: number;
  /** 冻结写入时刻（ISO）；v0.9.34 用于按「数据快照批次」做口径体检 */
  capturedAt: string;
  asOf: string;
  source: JournalSource;
  code: string;
  name: string;
  strategyId: string;
  score: number;
  /** 冻结时记下的价格 */
  frozenPrice: number;
  /** 库内 ≤asOf 的最后一根收盘（收益计算的真实起点） */
  basePrice: number | null;
  /** 窗口终点日该股实际取到的收盘 */
  endPrice: number | null;
  /** 窗口终点交易日（全市场统一口径） */
  endDate: string | null;
  /** 冻结价与库内起点价的相对偏差；null=无法计算 */
  priceGap: number | null;
  /** 前向收益（小数，如 0.031 = +3.1%） */
  forwardReturn: number | null;
  /** 同期全市场等权收益（小数） */
  benchmarkReturn: number | null;
  /** 超额 = forwardReturn - benchmarkReturn */
  excess: number | null;
  /** 是否跑赢等权基准（excess > 0） */
  hit: boolean | null;
  status: ReviewStatus;
  /** 状态说明：pending / invalid 的具体原因，reviewed 时为空串 */
  note: string;
  reason: string;
}

/** 超额收益分布的一个分箱（单位 %，供 ECharts 直方图） */
export interface ExcessBin {
  label: string;
  /** 下界（含，%）；-Infinity 用 -100 表示展示下界 */
  from: number;
  /** 上界（不含，%）；Infinity 用 100 表示展示上界 */
  to: number;
  count: number;
}

/**
 * 记分卡结论档位。刻意不设 ready/recommended/profitable 这类可当买入信号的档位：
 *  - insufficient     到期样本不足，证据不足以下任何结论
 *  - no-edge          历史上没跑赢等权市场
 *  - mixed            有正超额但统计上不能排除运气
 *  - positive-history 历史上有统计显著的正超额（仍绝不等于未来能复制）
 */
export type TrackVerdict = 'insufficient' | 'no-edge' | 'mixed' | 'positive-history';

/** 事后复盘整页返回 */
export interface SignalJournalReview {
  generatedAt: string;
  /** 复盘窗口（交易日） */
  horizon: number;
  /** 库内最新交易日；null=空库 */
  latestDate: string | null;
  sourceFilter: JournalSourceFilter;
  summary: {
    /** 冻结总条数（筛选后） */
    total: number;
    /** 已到期且数据齐全、真正参与统计的条数 */
    reviewed: number;
    /** 窗口未到期，不计入统计 */
    pending: number;
    /** 数据缺失（停牌/退市/基准不可算），不计入统计 */
    invalid: number;
    /** 冻结价与库内收盘偏差 >1% 的条数（口径核对，仍以库内为准） */
    priceMismatch: number;
    avgForward: number | null;
    medianForward: number | null;
    avgBenchmark: number | null;
    avgExcess: number | null;
    medianExcess: number | null;
    /** 跑赢等权基准的比例 0~1 */
    winRate: number | null;
    bestExcess: number | null;
    worstExcess: number | null;
    /** 超额均值的 t 统计（样本标准差，n-1）；n<2 或 sd=0 时为 null */
    tStat: number | null;
    /** 参与统计所需的最小到期样本数 */
    minSample: number;
  };
  verdict: TrackVerdict;
  verdictLabel: string;
  /** 给小白看的一句话结论（含真实数字，不粉饰） */
  headline: string;
  /** 判定依据，逐条摆出扎心数字 */
  reasons: string[];
  /** 保守的下一步动作 */
  whatToDo: string[];
  histogram: ExcessBin[];
  /** 逐条明细（按 asOf 降序 → 超额降序） */
  rows: ReviewRow[];
  bySource: { live: number; replay: number };
  byAsOf: { asOf: string; count: number }[];
  /** 口径披露（UI 原样展示） */
  notes: string[];
  method: string;
  disclaimer: string;
  /** v0.9.29 分组归因（按策略 / 评分区间 / 来源切片；非排行榜、非推荐） */
  attribution: JournalAttribution;
  /** v0.9.30 按时间的批次表现（滚动记分卡；非净值曲线、非预测、样本不足标注） */
  rolling: RollingTrend;
  /** v0.9.30 live / replay 口径差异对比（防 replay 稀释真实记录，带真实占比的稀释警告） */
  sourceComparison: SourceComparison;
  /** v0.9.34 按冻结批次（数据快照时间）分段的口径体检，只作数据质量提示、绝不改收益口径 */
  vintage: VintageCheck;
}

/** 冻结 / 批量重放返回 */
export interface SnapshotResult {
  ok: boolean;
  /** 失败原因；成功为 null */
  error: string | null;
  /** 实际采用的信号基准日（live 时是库内最新交易日；replay 时是多个，见 perAsOf） */
  asOf: string | null;
  source: JournalSource;
  written: number;
  /** 因 UNIQUE(as_of,source,code,strategy_id) 被忽略的条数（重复冻结不会污染统计） */
  skipped: number;
  /** 本次涉及的基准日数量 */
  asOfCount: number;
  perAsOf: { asOf: string; written: number; skipped: number }[];
  /** true=Worker 计算成功；false=Worker 不可用（此时应如实失败，不伪造） */
  worker: boolean;
  /** 供 UI 提示的一句人话 */
  message: string;
}

/** 清空日志返回 */
export interface JournalClearResult {
  ok: boolean;
  deleted: number;
  error: string | null;
}

// ---------------------------------------------------------------------------
// v0.9.29 · 分组归因（事后切片，非排行榜、非推荐）
// ---------------------------------------------------------------------------

/** 归因维度：策略 / 评分区间 / 来源 */
export type AttributionDimension = 'strategy' | 'scoreBand' | 'source';

/**
 * 单组归因统计。刻意复用记分卡的保守结论档位：
 * 任何一组样本不足 minSample 一律 insufficient，绝不给「这组更好」的暗示。
 */
export interface AttributionGroup {
  /** 分组键（策略 ID / 评分档标签 / 来源字面量） */
  key: string;
  /** 展示名 */
  label: string;
  /** 该组到期且数据齐全、真正参与统计的条数 */
  sample: number;
  /** 该组未到期 / 数据缺失条数（单列，不进统计） */
  pending: number;
  invalid: number;
  avgExcess: number | null;
  medianExcess: number | null;
  winRate: number | null;
  tStat: number | null;
  /** 复用 TrackVerdict：样本不足恒为 insufficient */
  verdict: TrackVerdict;
  verdictLabel: string;
}

export interface AttributionResult {
  dimension: AttributionDimension;
  label: string;
  /**
   * 分组刻意按**固定自然序**排列（策略名字典序 / 评分档从低到高 / live→replay），
   * 绝不按超额或胜率排序 —— 一排序就变成「最优组排行榜」，会诱导用户按组下单。
   */
  groups: AttributionGroup[];
  /** 该维度的一句话诚实提醒（UI 原样展示） */
  caveat: string;
}

export interface JournalAttribution {
  /** 与记分卡一致的最小样本门槛 */
  minSample: number;
  /** 参与归因的到期样本总数（等于记分卡 summary.reviewed） */
  reviewedTotal: number;
  dimensions: AttributionResult[];
  /** 全局免责（UI 醒目展示） */
  disclaimer: string;
  /** 口径说明（UI 原样展示） */
  method: string;
}

// ---------------------------------------------------------------------------
// v0.9.29 · 收盘定时自动冻结（默认关闭，显式知情开启）
// ---------------------------------------------------------------------------

/** 定时自动冻结的运行状态（主进程内存态，重启即清零，如实标注） */
export interface AutoFreezeStatus {
  /** 定时任务总开关是否启用（autoFreeze 生效的前提） */
  schedulerEnabled: boolean;
  /** 收盘后自动把当日真实信号冻结为 live 记录的开关 */
  autoFreeze: boolean;
  /** 触发时刻 HH:MM */
  schedule: string;
  /** 本次进程内最近一次自动冻结结果；null = 本次启动尚未触发过 */
  last: {
    /** 触发时刻 ISO */
    at: string;
    /** 采用的信号基准交易日 */
    asOf: string | null;
    written: number;
    skipped: number;
    ok: boolean;
    error: string | null;
  } | null;
  /** 本次进程内自动冻结累计触发次数 */
  totalRuns: number;
  /** 本次进程内自动冻结累计写入条数 */
  totalWritten: number;
  /** 诚实说明（UI 原样展示） */
  note: string;
}

// ---------------------------------------------------------------------------
// v0.9.30 · 按时间的批次表现（滚动记分卡）
//
// ⚠️ 刻意不做的事（延续「非预测 / 非投资建议 / 小白守护」）：
//   - 这些点是「每一批冻结信号各自的事后结果」，彼此独立，
//     **绝不累加成一条净值 / 累计收益曲线**（那样最容易被误读成「策略在赚钱」）；
//   - 按 asOf 时间升序排列，不按表现重排；
//   - 每批样本不足 minSample 明确标注 sufficient=false，不下任何结论；
//   - 早/晚两段对比只是把已发生样本切成两半做**描述**，
//     绝不给「软件可信度变好/变差」的方向性外推或评级。
// ---------------------------------------------------------------------------

/** 一个基准交易日那一批冻结信号的事后表现 */
export interface RollingPoint {
  asOf: string;
  /** 该批到期且数据齐全、真正参与统计的条数 */
  sample: number;
  /** 该批未到期 / 数据缺失条数（单列，不进统计） */
  pending: number;
  invalid: number;
  avgExcess: number | null;
  medianExcess: number | null;
  winRate: number | null;
  /** sample >= minSample 才为 true；样本不足的点刻意标注，不下结论 */
  sufficient: boolean;
}

export interface RollingTrend {
  /** 当前来源筛选（切到「仅 live / 仅 replay」时如实标注统计范围） */
  sourceFilter: JournalSourceFilter;
  /** 按 asOf 升序（时间正序）；刻意不按表现重排、更不累加成净值 */
  points: RollingPoint[];
  /** 与记分卡一致的最小样本门槛 */
  minSample: number;
  /** 有到期样本的批次数 */
  bucketsWithData: number;
  /** 样本达标的批次数 */
  sufficientBuckets: number;
  /** 前半段 / 后半段各批次平均超额的「批次等权」均值（纯描述，样本极薄） */
  earlyAvgExcess: number | null;
  lateAvgExcess: number | null;
  /** 后半 - 前半（小数）；仅作已发生样本的两段对比，不是趋势预测 */
  earlyLateDelta: number | null;
  /** 纯描述性观察，明确「不外推 / 不能据此判断未来」 */
  observation: string;
  /** 醒目提醒（UI 原样展示） */
  caveat: string;
  method: string;
}

// ---------------------------------------------------------------------------
// v0.9.30 · live / replay 口径差异对比（防 replay 稀释真实记录）
//
// 记分卡上方的「平均超额」是把 live 与 replay **混在一起**算的。
// 本节把两类样本单列对比，并用真实占比数字点明：
//   - 只有 live 是软件当时真实给出的结果（可证伪的真实 track record）；
//   - replay 是事后重建、含幸存者与固定参数偏差，占比越高越稀释 / 主导总账；
//   - 两类**不能直接比高低**（replay 看着好不等于策略好，反之亦然）。
// ---------------------------------------------------------------------------

export interface SourceComparisonRow {
  source: JournalSource;
  label: string;
  /** 该来源冻结总条数 */
  total: number;
  /** 到期且数据齐全、真正参与统计的条数 */
  reviewed: number;
  pending: number;
  invalid: number;
  avgExcess: number | null;
  medianExcess: number | null;
  winRate: number | null;
  tStat: number | null;
  /** 复用记分卡保守结论档位：样本不足恒 insufficient */
  verdict: TrackVerdict;
  verdictLabel: string;
}

export interface SourceComparison {
  /** 当前来源筛选 */
  sourceFilter: JournalSourceFilter;
  /** 固定 live → replay 顺序 */
  rows: SourceComparisonRow[];
  /** 记分卡总账里 live / replay 到期样本占比（0~1）；null=无到期样本 */
  liveShare: number | null;
  replayShare: number | null;
  /** 稀释 / 污染警告，带真实数字（UI 醒目展示） */
  dilutionNote: string;
  /** 口径差异核心提醒（UI 原样展示） */
  caveat: string;
  method: string;
}

// ---------------------------------------------------------------------------
// v0.9.31 · 窗口长度敏感度（同一批信号 × 多个持有期，防「挑好看的窗口」）
//
// ⚠️ 刻意不做的事（延续「非预测 / 非投资建议 / 小白守护」）：
//   - 绝不产出「最优窗口 / 推荐持有期 / 排名字段」——一给就变成参数调优旋钮，
//     挑一个好看的窗口宣称策略有效，本质就是选择性呈现（p-hacking）；
//   - 固定按 horizon 升序输出，绝不按超额或胜率重排；
//   - 保守一票否决：任一窗口到期样本不足 minSample，整体即「证据不足」；
//   - 结论随窗口漂移时如实点破，绝不含糊成「大体有效」；
//   - 全部是已发生样本的事后统计，不预测未来、不构成投资建议。
// ---------------------------------------------------------------------------

/** 某一个复盘窗口下，同一批信号的事后结果（轻量行，供横向对比） */
export interface WindowSensitivityRow {
  /** 复盘窗口（交易日） */
  horizon: number;
  /** 该窗口到期且数据齐全、真正参与统计的条数 */
  reviewed: number;
  pending: number;
  invalid: number;
  avgExcess: number | null;
  winRate: number | null;
  tStat: number | null;
  /** 复用记分卡的保守结论档位 */
  verdict: TrackVerdict;
  verdictLabel: string;
  /** reviewed >= minSample 才为 true */
  sufficient: boolean;
}

/** 窗口一致性判定：保守三态，刻意不设「已验证有效」这类绿灯 */
export type WindowConsistency = 'insufficient' | 'drifting' | 'consistent';

export interface WindowSensitivity {
  generatedAt: string;
  sourceFilter: JournalSourceFilter;
  /**
   * v0.9.32 计算通道（可选，由服务层附加，纯函数 buildWindowSensitivity 不产出）：
   *  worker        = 下放 Worker 线程查库复盘（主进程不阻塞，默认路径）
   *  main-fallback = Worker 不可用/超时/失败，退化主进程同步计算
   * 两条路径复用同一份共享 SQL + 算法，结果口径一字不差；如实标注供 UI 说明，不构成任何结论。
   */
  computeVia?: 'worker' | 'main-fallback';
  /** 该次计算耗时（毫秒，服务层附加，纯函数不产出）；仅供 UI 说明，非性能指标承诺 */
  elapsedMs?: number;
  /** 实际跑过的窗口（升序，固定序） */
  horizons: number[];
  /** 按 horizon 升序固定输出，绝不按表现重排 */
  rows: WindowSensitivityRow[];
  minSample: number;
  consistency: WindowConsistency;
  consistencyLabel: string;
  /** 出现过的结论档位（如实展示漂移，不合并成一句好听的话） */
  verdictSpread: string[];
  /** 带真实数字的一致性观察 */
  observation: string;
  /** 醒目提醒（UI 原样展示） */
  caveat: string;
  method: string;
  disclaimer: string;
}

// ---------------------------------------------------------------------------
// v0.9.31 · 本地 CSV 导出结果（仅本地写盘、不联网、非投资建议）
// ---------------------------------------------------------------------------

export interface JournalExportResult {
  ok: boolean;
  /** 用户在保存框点了取消 */
  canceled: boolean;
  /** 实际写盘路径；失败/取消为 null */
  path: string | null;
  /** 写入字节数（含 UTF-8 BOM） */
  bytes: number;
  /** 导出的逐条明细行数 */
  rows: number;
  error: string | null;
}

// ---------------------------------------------------------------------------
// v0.9.33 · 一键回补最近 N 个交易日（显式「诊断入口」）
//
// ⚠️ 诚实定位（断言锁死，不是口号）：
//   - 按**当前策略配置**对历史行情做事后回放，落库 source **恒为 replay**；
//   - 它**不是**「软件当时真的给出过这些信号」，绝不是 live 真实 track record，
//     不能冒充业绩、不能当买入依据；
//   - 「最近 N 个交易日」里越靠近今天的样本，在 N 日复盘窗口下**必然未到期(pending)**，
//     复盘时单列、绝不计入统计；本结果如实给出到期提示，绝不粉饰；
//   - 回补会抬高 replay 占比、稀释真实 live 记录（呼应 v0.9.30 口径对比），必须醒目提示。
// 只用于快速凑「诊断样本」观察复盘链路，不构成投资建议、不预测未来走势。
// ---------------------------------------------------------------------------

export interface BackfillResult extends SnapshotResult {
  /** 固定标记：一次「最近 N 日连续回补」诊断动作 */
  mode: 'recent-backfill';
  /** 实际回补的连续交易日（升序，长度 = days） */
  asOfList: string[];
  /** 最新一个基准日（= 库内最新交易日） */
  latestAsOf: string | null;
  /** 经 clamp 后实际回补的交易日数 */
  days: number;
  /** 到期情况诚实提示（UI 原样展示） */
  expiryNote: string;
  /** replay 稀释警告（UI 醒目展示） */
  dilutionWarning: string;
  /** 醒目免责（UI 原样展示） */
  disclaimer: string;
}

// ---------------------------------------------------------------------------
// v0.9.33 · 窗口敏感度逐窗口计算进度（主进程 → 渲染进程单向推送）
//
// ⚠️ 刻意只带「进度」不带任何结果：绝不在中途泄露某窗口的超额 / 胜率 / verdict ——
// 那会诱导用户看到某个好看窗口就急着按它下单，正是 p-hacking。
// 完整结果只在全部窗口算完后一次性返回。
// ---------------------------------------------------------------------------

export interface WindowProgress {
  /** 已完成窗口数（1..total） */
  done: number;
  /** 总窗口数 = normalizeHorizons(horizons).length */
  total: number;
  /** 刚完成的窗口（交易日） */
  horizon: number;
  /** 计算通道（服务层附加，共享纯编排不猜）：worker=后台线程 / main-fallback=主进程退化 */
  via?: 'worker' | 'main-fallback';
  /** 阶段（服务层附加）：running=还在算 / done=全部窗口完成 */
  phase?: 'running' | 'done';
}

/** 共享编排的进度回调：只产出「完成到第几个窗口」，不带任何结果字段 */
export type WindowProgressCallback = (p: Pick<WindowProgress, 'done' | 'total' | 'horizon'>) => void;

// ---------------------------------------------------------------------------
// v0.9.34 · 冻结批次口径体检（按「数据快照时间」分段）
//
// ⚠️ 定位（断言锁死，不是口号）：这是**数据质量提示**，不是收益对比、不是排行榜。
//   - 只回答「这些记录是在怎样的数据快照下冻的、库更新后有没有口径漂移风险」：
//     每段给冻结条数 / 到期 / pending / invalid / 冻结价偏差 / live·replay 构成 / asOf 覆盖；
//   - **绝不产出 avgExcess / winRate / verdict / best / rank / recommended** ——
//     一旦按批次比收益高低，就会诱导「挑某批数据下单」，且把数据更新误读成策略变好/变差；
//   - **绝不改任何收益口径**：收益始终以库内收盘为准、口径与记分卡完全一致，
//     本视图只多一层「按 capturedAt 分段」的观察，纯只读、零 IO、零查库；
//   - 按 capturedAt **时间升序固定输出**，不按任何指标重排；
//   - flags 只给「建议重新拉取数据 / 该批多为 pending / 混合来源注意稀释」这类数据质量提示。
// 全部非预测、非投资建议。
// ---------------------------------------------------------------------------

/** 一个冻结批次（同一 capturedAt = 同一次冻结动作、同一份数据快照） */
export interface VintageCohort {
  /** 批次键：冻结写入时刻 capturedAt（同一次动作的每条记录共享） */
  batchKey: string;
  /** ISO 冻结时刻（展示用） */
  capturedAt: string;
  /** 该批冻结总条数 */
  total: number;
  reviewed: number;
  pending: number;
  invalid: number;
  /** 冻结价与库内收盘偏差 >1% 的条数 */
  priceMismatch: number;
  /** live / replay 构成 */
  live: number;
  replay: number;
  /** 该批覆盖的信号基准日范围 [最早, 最晚]；空批为 null */
  asOfFrom: string | null;
  asOfTo: string | null;
  /** 纯数据质量提示（描述，不评好坏、不给收益方向） */
  flags: string[];
}

export interface VintageCheck {
  /** 当前来源筛选（切「仅 live / 仅 replay」时如实标注统计范围） */
  sourceFilter: JournalSourceFilter;
  /** 按 capturedAt 时间升序固定输出，绝不按条数 / 偏差重排 */
  cohorts: VintageCohort[];
  /** 批次数 */
  batchCount: number;
  /** 参与体检的记录总数 */
  totalRecords: number;
  /** 与记分卡一致的最小样本门槛（仅展示，体检**不**据此下任何收益结论） */
  minSample: number;
  /** 带真实数字的口径观察 */
  observation: string;
  /** 醒目提醒（UI 原样展示） */
  caveat: string;
  method: string;
  disclaimer: string;
}

// ---------------------------------------------------------------------------
// v0.9.34 · 配置快照对比（同一批历史日 × 多组策略配置，replay 诊断）
//
// ⚠️ 定位（断言锁死，不是口号）：这是**「换配置结论会不会变」的敏感性观察**，
//   绝不是「调参就能变好」、更不是配置排行榜。
//   - 只回答「用几组预设配置对同一批历史日回放，事后记分卡结论是否一致」；
//   - **绝不产出 bestConfig / optimal / rank / recommended / winner** ——
//     在同一批已发生行情上挑最高超额的配置，本质是数据窥探(p-hacking / 参数过拟合)，
//     样本外几乎必然失效；固定按**输入序**输出，不按超额重排；
//   - 全部是 replay 事后重建，**恒标 replay**、含幸存者/固定参数偏差，不是软件当时真推荐过；
//   - **纯内存不落库**：绝不写 signal_journal、绝不稀释真实 live 记录占比；
//   - 保守一致性：任一组样本不足 minSample → 整体 insufficient（一票否决）；
//     verdict 不一致 → drifting；一致 → consistent（标签仍叫「不等于未来」）。
//   - 三组配置是**预设固定**（当前 / 全默认 / 单策略基线），用户**不能自由调参**——
//     从产品形态上就不给「调参旋钮」，避免被读成优化工具。
// 全部事后统计，非预测、非投资建议。
// ---------------------------------------------------------------------------

/** 预设配置变体（固定，不可自由调参） */
export type ConfigVariantKey = 'current' | 'allDefaults' | 'singleBaseline';

export interface ConfigVariantMeta {
  key: ConfigVariantKey;
  label: string;
  /** 该配置的口径说明（UI 展示，让人知道差异是什么、不是「更好」） */
  description: string;
}

/** 某一组配置在「同一批历史日」上的事后记分卡轻量行 */
export interface ConfigComparisonRow {
  key: ConfigVariantKey;
  label: string;
  description: string;
  /** 该组在这批历史日上回放出的信号条数（纯内存，未落库） */
  signalCount: number;
  /** 到期且数据齐全、真正参与统计的条数 */
  reviewed: number;
  pending: number;
  invalid: number;
  avgExcess: number | null;
  winRate: number | null;
  tStat: number | null;
  /** 复用记分卡的保守结论档位（样本不足恒 insufficient） */
  verdict: TrackVerdict;
  verdictLabel: string;
  sufficient: boolean;
}

/** 配置一致性判定：保守三态，刻意不设「已验证有效」这类绿灯 */
export type ConfigConsistency = 'insufficient' | 'drifting' | 'consistent';

export interface ConfigComparison {
  generatedAt: string;
  /** 固定标记：一次「同一批历史日 × 多组预设配置」的 replay 诊断动作 */
  mode: 'config-replay-diagnostic';
  /** 恒为 replay —— 绝无 live，从类型上杜绝冒充真实记录 */
  source: JournalSource;
  /** 复盘窗口（交易日），所有组共用同一窗口 */
  horizon: number;
  /** 同一批历史基准日（升序），所有组共用 */
  asOfList: string[];
  /** 实际跑过的配置组（固定输入序） */
  variants: ConfigVariantMeta[];
  /** 按固定输入序输出，绝不按超额 / 胜率重排 */
  rows: ConfigComparisonRow[];
  minSample: number;
  consistency: ConfigConsistency;
  consistencyLabel: string;
  /** 出现过的结论档位（如实展示漂移，不合并成一句好听的话） */
  verdictSpread: string[];
  /** 带真实数字的一致性观察 */
  observation: string;
  /** 醒目提醒（UI 原样展示） */
  caveat: string;
  method: string;
  disclaimer: string;
  /** 醒目：本次纯内存诊断，未写入任何 signal_journal 记录 */
  persistenceNote: string;
  /** 计算通道（服务层附加，纯函数不产出）：恒为 worker —— 本功能整段在后台线程完成，无主进程退化 */
  computeVia?: 'worker' | 'main-fallback';
  /** 该次计算耗时（毫秒，服务层附加）；仅供 UI 说明，非性能指标承诺 */
  elapsedMs?: number;
}

/**
 * 服务层返回包装：配置对比整段在 Worker 内完成（读全市场池 25s + 逐组复盘），
 * 没有主进程退化路径 —— Worker 不可用 / 失败 / 超时一律 **如实失败、绝不伪造样本**，
 * 与 snapshotReplay / backfillRecent 一脉相承。
 */
export interface ConfigComparisonResult {
  ok: boolean;
  /** 失败原因；成功为 null */
  error: string | null;
  /** 成功时的完整对比结果；失败为 null */
  comparison: ConfigComparison | null;
}
