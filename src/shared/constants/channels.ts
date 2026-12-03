import type { IpcChannel, IpcEvent } from '../types/ipc';

/** 统一 IPC 通道常量，禁止在业务中硬编码字符串 */
export const IPC = {
  PULL_HISTORY: 'data:pullHistory',
  /** v0.9.75：查询断点续拉进度（不清零、不触发拉取） */
  PULL_CHECKPOINT: 'data:pullCheckpoint',
  DATA_STATUS: 'data:status',
  DETECT_PYTHON: 'data:detectPython',
  /** 设置页持久化 Python 解释器路径（meta.pythonPath） */
  SET_PYTHON_PATH: 'data:setPythonPath',
  /** v0.9.63 显示缩放（护眼字号）：读取当前档位 / 设置并全窗口生效 */
  DISPLAY_GET_ZOOM: 'display:getZoom',
  DISPLAY_SET_ZOOM: 'display:setZoom',
  DATA_HEALTH: 'data:dataHealth',
  MARKET_LIST: 'market:list',
  LIMITUP_POOL: 'limitup:pool',
  /** M3 市场情绪看板 */
  SENTIMENT_GET: 'sentiment:get',
  /** M2 板块/行业 */
  SECTOR_REFRESH: 'sector:refresh',
  SECTOR_LIST: 'sector:list',
  SECTOR_DETAIL: 'sector:detail',
  /** v0.9.67 行业/题材热度轮动状态刻画（非预测） */
  SECTOR_ROTATION: 'sector:rotation',
  /** v0.9.67 刷新题材/概念板块快照（落 theme_daily，逐日累积历史） */
  SECTOR_REFRESH_THEMES: 'sector:refreshThemes',
  STRATEGY_LIST: 'strategy:list',
  STRATEGY_CONFIG_GET: 'strategy:configGet',
  STRATEGY_CONFIG_SAVE: 'strategy:configSave',
  SCREENER_RUN: 'screener:run',
  BACKTEST_RUN: 'backtest:run',
  /** M5 回测报告导出 Excel */
  BACKTEST_EXPORT_EXCEL: 'backtest:exportExcel',
  /** M5 多策略横向对比 */
  BACKTEST_COMPARE: 'backtest:compare',
  /** M5 参数敏感度扫描 */
  BACKTEST_SENSITIVITY: 'backtest:sensitivity',
  /** v0.9.25 walk-forward 样本外检验（滚动窗口 + 双基准，非预测） */
  WALKFORWARD_RUN: 'walkforward:run',
  /** v0.9.26 参数稳健性热力图（双参数网格，识别过拟合） */
  PARAM_ROBUSTNESS_RUN: 'paramRobustness:run',
  /** v0.9.27 策略健康度总览（只读缓存汇总，非预测） */
  STRATEGY_HEALTH: 'health:strategy',
  /** v0.9.28 信号日志与事后复盘（冻结 / 重放 / 复盘 / 清空，非预测、非投资建议） */
  JOURNAL_SNAPSHOT_LIVE: 'journal:snapshotLive',
  JOURNAL_REPLAY: 'journal:replay',
  JOURNAL_REVIEW: 'journal:review',
  JOURNAL_CLEAR: 'journal:clear',
  /** v0.9.29 收盘自动冻结状态（只读内存态） */
  JOURNAL_AUTO_FREEZE_STATUS: 'journal:autoFreezeStatus',
  /** v0.9.31 窗口长度敏感度 / 本地 CSV 导出（非预测、非投资建议） */
  JOURNAL_WINDOW_SENSITIVITY: 'journal:windowSensitivity',
  JOURNAL_EXPORT_CSV: 'journal:exportCsv',
  /** v0.9.32 导出全部窗口长度敏感度结果为本地 CSV（自带口径与免责、仅本地写盘、不联网） */
  JOURNAL_EXPORT_WINDOW_CSV: 'journal:exportWindowCsv',
  /** v0.9.33 一键回补最近 N 个交易日（诊断样本，恒标 replay、绝不冒充真实推荐） */
  JOURNAL_BACKFILL_RECENT: 'journal:backfillRecent',
  /** v0.9.34 配置快照对比（同一批历史日 × 三组预设配置，replay 诊断、纯内存不落库、非配置推荐） */
  JOURNAL_COMPARE_CONFIGS: 'journal:compareConfigs',
  /** v0.9.35 入场前体检（形态完备度 + 风险事实，非买卖建议） */
  ENTRY_CHECK: 'entry:check',
  /** v0.9.35 历史同类样本对照（样本内/外分开，事后统计非预测） */
  ENTRY_HISTORY: 'entry:history',
  /** v0.9.36 体检 / 历史对照导出本地 CSV（自带口径免责、防公式注入、仅本地写盘） */
  ENTRY_EXPORT_CSV: 'entry:exportCsv',
  /** v0.9.38 决策支持：概率化前瞻（样本外统计估计，非价格预言） */
  DECISION_FORECAST: 'decision:forecast',
  /** v0.9.38 规则化候选清单（按用户自定义规则筛出，非买入指令） */
  DECISION_SCREEN: 'decision:screen',
  /** v0.9.38 按行业 / 规模分组的历史分布漂移（replay 事后切片） */
  DECISION_DRIFT: 'decision:drift',
  /** v0.9.38 多只股票批量体检（供批量 CSV） */
  DECISION_BATCH_CHECK: 'decision:batchCheck',
  /** v0.9.38 决策支持四类结果导出本地 CSV（服务层重算、自带免责、防公式注入） */
  DECISION_EXPORT_CSV: 'decision:exportCsv',
  /** v0.9.38 真实扩展数据同步（东财解禁 / 指数 / 市值，失败如实回传） */
  EXT_SYNC: 'ext:sync',
  /** v0.9.38 真实扩展数据状态（数据可得性与覆盖声明） */
  EXT_STATUS: 'ext:status',
  /** v0.9.39 模拟台账（paper，不连券商）：订单列表 / 建单 / 状态推进 / 删除 / 对账 */
  ORDER_LIST: 'order:list',
  ORDER_CREATE: 'order:create',
  ORDER_ADVANCE: 'order:advance',
  ORDER_DELETE: 'order:delete',
  ORDER_RECONCILE: 'order:reconcile',
  /** v0.9.40 paper 账户（由台账推导，唯一真相源） */
  ORDER_ACCOUNT: 'order:account',
  /** v0.9.40 从选股/候选清单批量建 paper 单（每笔必过闸门） */
  ORDER_PLACE: 'order:place',
  /** v0.9.50 UI 主下单接入 RMS/OMS 后的可审计查询：单笔轨迹 / 两本账对账 */
  ORDER_ENGINE_TRACE: 'order:engineTrace',
  ORDER_ENGINE_RECONCILE: 'order:engineReconcile',
  /** v0.9.45 实盘对账：导入券商成交流水（粘贴 CSV）/ 与本地台账比对 / 查看已导入流水 / 清空 */
  ORDER_IMPORT_BROKER: 'order:importBroker',
  ORDER_RECONCILE_BROKER: 'order:reconcileBroker',
  ORDER_BROKER_FILLS: 'order:brokerFills',
  ORDER_BROKER_CLEAR: 'order:brokerClear',
  /** v0.9.45 财报数据：拉取（东财，按报告期批量）/ 覆盖度 / 清空 / 报告期预览 */
  FINANCIAL_PULL: 'financial:pull',
  FINANCIAL_STATUS: 'financial:status',
  FINANCIAL_CLEAR: 'financial:clear',
  /** v0.9.42 动态测试就绪自检（R1–R9，只读） */
  AUDIT_READINESS: 'audit:readiness',
  /** v0.9.40 现场探针：真实池上跑一次小回测，用其台账自校验结果满足 R4 */
  AUDIT_READINESS_PROBE: 'audit:readinessProbe',
  /** v0.9.39 计算留痕（配置快照 + 数据版本 + 结果摘要）查询 */
  AUDIT_RUN_LOGS: 'audit:runLogs',
  /** v0.9.42 动态测试日常化：每日收盘流水线（跑一天 / 回补 N 天 / 状态 / 参数 / 重置） */
  PAPER_DAILY_STATUS: 'paper:status',
  PAPER_DAILY_RUN: 'paper:run',
  PAPER_DAILY_BACKFILL: 'paper:backfill',
  PAPER_DAILY_PARAMS_SAVE: 'paper:paramsSave',
  PAPER_DAILY_RESET: 'paper:reset',
  STOCK_DETAIL: 'stock:detail',
  /** v0.9.21 筹码分布（本地 K 线估算） */
  STOCK_CHIP: 'stock:chip',
  /** v0.9.21 龙虎榜（东财真实数据） */
  BILLBOARD_GET: 'billboard:get',
  /** v0.9.22 多周期趋势评估（技术状态，非预测） */
  STOCK_TREND: 'stock:trend',
  /** v0.9.23 全市场共振排行（批量技术状态扫描，非预测） */
  RANKING_RESONANCE: 'ranking:resonance',
  SCHEDULER_GET: 'scheduler:get',
  SCHEDULER_SET: 'scheduler:set',
  /** v0.9.65 飞书连通性自检：只发一条测试消息，不跑选股、不写台账 */
  SCHEDULER_TEST_PUSH: 'scheduler:testPush',
  /** v0.9.65 立即完整跑一次定时链路（选股 + 桌面通知 + 飞书），不必等到触发时刻 */
  SCHEDULER_RUN_NOW: 'scheduler:runNow',
  SOURCE_CONFIG: 'data:sourceConfig',
  SET_SOURCE_PREFERENCE: 'data:setSourcePreference',
  SET_PULL_ENGINE: 'data:setPullEngine',
  APP_INFO: 'app:info',
  /** v0.9.52：渲染层「非投资建议」按钮 → 主进程弹独立模态关于窗（原生风格） */
  APP_ABOUT: 'app:about',
  /** v0.9.58：操作必读（分步上手指引）→ 主进程弹独立窗口，不改变主窗当前页面 */
  APP_GUIDE: 'app:guide',
  /** 关于窗：渲染层实测内容高度 → 主进程按需调整窗口尺寸（去滚动条的正解） */
  FIT_WINDOW: 'window:fitContent',
  /** M4 自选股 */
  WATCH_LIST: 'watch:list',
  WATCH_UPSERT: 'watch:upsert',
  WATCH_REMOVE: 'watch:remove',
  WATCH_HAS: 'watch:has',
} as const satisfies Record<string, IpcChannel>;

/** 主进程 → 渲染进程的单向事件通道 */
export const IPC_EVENT = {
  PULL_PROGRESS: 'data:pullProgress',
  APP_NAVIGATE: 'app:navigate', // 主进程（托盘/菜单）→ 渲染进程路由跳转
  /** v0.9.33 窗口敏感度逐窗口计算进度（只带 done/total/horizon，绝不带中间结果） */
  JOURNAL_WINDOW_PROGRESS: 'journal:windowProgress',
} as const satisfies Record<string, IpcEvent>;
