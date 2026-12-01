# QuantPilot 静态审计报告（六维度 · 只读审计）

- 审计对象：`D:\workBuddySpace\quantpilot`（版本 0.9.38，HEAD `0c14895`）
- 审计时间：2026-12-01
- 审计方式：**纯静态**。只读源码、配置与数据文件；**未运行任何回测**、未启动 Electron、未写入数据库。
- 代码规模：`src/` 19,938 行（TS/Vue）+ 根目录 `strategy/` 算法层 46 个文件
- 判定口径：仅依据代码与配置中**可验证的事实**；无法从代码确认的一律标「证据不足」，不做推断。

---

## 一、结论表

| 维度 | 检查项 | 结论 | 证据（文件:行号） | 修复优先级 |
|---|---|---|---|---|
| 1 数据层 | 行情复权口径与统一实施 | 通过（附 2 处瑕疵） | `src/main/services/providers/tencentProvider.ts:62-64`（`dataAdjust='qfq'`）；`src/main/services/providers/registry.ts:116-125`（复权闸门，`need='qfq'` 时 sina/tdx 被拦）；`python/baostock_fetcher.py:47`（`ADJUST="2"` 注释写作「后复权」，实为前复权 → 注释错误） | 中 |
| 1 数据层 | 复权因子是否正确应用于信号与成交价 | 不通过（仅 Python 引擎路径） | `python/baostock_fetcher.py:46`（`FIELDS` 直接取 baostock 原始 `preclose`，未与 qfq `close` 对齐）；`src/main/services/adjustBias.ts:22`（修正只是一次性脚本 `_smoke/p4/fix_preclose.py`，未进管线）；Node 路径已正确：`src/main/services/pullRunner.ts:154-165`（preClose 由上一根 qfq close 推导） | 中 |
| 1 数据层 | 股票池是否含退市/长期停牌（幸存者偏差） | **不通过** | `python/baostock_fetcher.py:88-94`（`status != "1"` 直接 `continue`，退市股被剔除）；`python/baostock_fetcher.py:27-44`（`stocks` 表无 `outDate/status` 字段，无法构造时点存活池）；`src/main/services/dataService.ts:59-64`（Node 侧表结构同样无退市标记）；`README.md:442`（自述「不含已退市股」） | 高 |
| 1 数据层 | 停牌/长期无成交标的过滤 | 不通过 | `strategy/dbPool.ts:25-33`（选股 SQL 只按 code 取最近 N 根，无「最近交易日新鲜度」「停牌」「流动性下限」条件）；`python/baostock_fetcher.py:46`（未取 `tradestatus`，停牌日无标记） | 中 |
| 1 数据层 | 财务字段是否带 `announce_time` | 通过（不适用） | 全仓 grep 无 PE/净利润/营收字段；`src/main/services/extDataService.ts:249`（明示「财务基本面」未接入）。**一旦接入，必须先建 `announce_time` 并做 `announce_time < decision_time` 过滤** | 低（接入前置约束） |
| 2 回测引擎 | 向量化 vs 事件驱动 | 通过 | `strategy/backtest.ts:137`（`for (const date of ...)` 逐交易日撮合，事件驱动/日频）；`strategy/walkForward.ts:311`、`strategy/paramRobustness.ts:214` 均复用同一撮合器，无第二套引擎 | — |
| 2 回测引擎 | 信号时间戳是否显式 | 通过（附缺口） | `src/shared/types/signal.ts:22`（`date` = 触发日）；`strategy/backtest.ts:227-229`（`barsUpTo = bars.filter(b => b.date <= date)` 强制切片）；`src/main/services/dataService.ts:109`（日志表 `as_of`）。缺口：`src/shared/types/backtest.ts:4-17` 的 `Trade` 无 `signalDate`，成交无法反查信号时刻 | 低 |
| 2 回测引擎 | 交易成本完整性 | 通过（无冲击成本） | `strategy/backtest.ts:85-86`（佣金 + 最低 5 元）、`:111`（卖出印花税千 1）、`:151`/`:175`/`:183`（双边滑点 + 止损额外惩罚）；缺口：无冲击成本、无最小变动价位模型 | 中 |
| 2 回测引擎 | A 股规则原生支持（T+1/涨跌停/100 股） | 通过 | `strategy/backtest.ts:164`（T+1 守卫：买入当日不可卖）、`:232`（次日开盘成交）、`:152`/`:239`（`floor(.../100)*100` 整手）、`:89-99`（涨停买不进 / 跌停顺延卖）、`strategy/indicators.ts:260-265`（ST 5%/创业科创 20%/北交所 30%）；`Backtest.vue:19` 硬编码 `tPlusOne:true` 且 UI 无开关 | 低 |
| 2 回测引擎 | 成交量/流动性约束 | 不通过 | `strategy/backtest.ts` 全文无 `volume` 引用；`strategy/backtest.ts:152`（按现金 95% 直接取整手，不检查当日成交量能否承接） | 中 |
| 3 一致性 | 信号生成是否单一真源 | 通过 | `strategy/StrategyBase.ts:70`（唯一抽象 `generateSignal`）；调用点 `src/main/workers/strategyWorker.ts:108/136/190`、`strategy/backtest.ts:229`、`src/main/services/strategyService.ts:307` 全部指向同一实现；`strategy/registry.ts:15-27` 为唯一工厂 | — |
| 3 一致性 | 回测与实盘/仿真口径是否一致 | **不通过** | ① 排序：实盘按综合分排序取 Top-N `strategy/aggregate.ts:41`，回测完全不看分数、按池序先到先买 `strategy/backtest.ts:225-246`；② 仓位：回测单票约 95% 满仓 `strategy/backtest.ts:152`，实盘体检默认单票 10% `src/shared/types/entryCheck.ts:23`；③ 字段：板块真值只在实时路径注入 `src/main/workers/strategyWorker.ts:88-93`，回测恒 `null`（`strategy/scoring.ts:15-18`），导致同一信号的 `score` 两套口径 | 高 |
| 4 风控 | 是否存在下单前风控闸门 | **不通过（模块缺失）** | 全仓无订单/委托/持仓/账户表（`src/main/services/dataService.ts:59-151` 仅 9 张行情与日志表）；`src/main/services/dataService.ts:573` 自述「本软件不连券商、也没有股数概念」；`strategy/entryCheck.ts:33-40` 明确体检只输出形态完备度与风险事实，**不是**交易闸门 | 高 |
| 4 风控 | 订单状态机 / 断线恢复 / 状态对账 | **不通过（模块缺失）** | 全仓 grep 无 `Submitted/Accepted/PartiallyFilled` 等状态定义，无 order 表、无对账逻辑 | 高 |
| 4 风控 | 风控参数可配置且与策略解耦 | 不通过（部分） | 可配：`src/main/services/entryCheckService.ts:59-60`（止损/仓位 clamp）、`src/shared/types/entryCheck.ts:21-23`（默认止损 5%、单票 10%）；但**无任何执行层消费这些参数**，回测仓位硬编码 `0.95`（`strategy/backtest.ts:152`），止损只存在于回测 `options`（`:168`），与体检页参数互不相通 | 高 |
| 5 可审计性 | 单条历史信号能否不改代码回溯 | 不通过（部分可查、不可复算） | 可查：`signal_journal` 冻结 `as_of/strategy_id/score/price/reason/extra_json`（`src/main/services/dataService.ts:106-120`）；不可复算：`src/main/services/signalJournalService.ts:79-92` 的 `extra` 不含策略参数快照、不含 `breakdown` 因子分解、不含数据版本；且 qfq 序列随除权重绘（`strategy/backtest.ts:342` 自述），同一 `as_of` 今天重跑 ≠ 当年结果 | 中 |
| 5 可审计性 | 版本化配置 + 回测结果绑配置快照 | 不通过 | 配置以覆盖写方式存于 electron-store：`src/main/services/strategyService.ts:190`（`store.set('configs', all)`），无版本号/无 hash/无历史；`src/shared/types/backtest.ts:40-61` 的 `BacktestResult` 无 `params/configVersion` 字段；`data/reports/*.json` 实测顶层键亦无参数快照 | 中 |
| 6 资产化 | 策略代码是否可复用、可版本管理 | 通过 | 抽象基类 + 注册表 + 预设：`strategy/StrategyBase.ts:20-83`、`strategy/registry.ts:15-27`、`strategy/presets.ts:18-40`；参数单一真源 `strategy/StrategyBase.ts:52-63`；校验纯函数 `src/shared/strategyParamRules.ts`；全部入 git 版本管理 | — |
| 6 资产化 | 实验追踪（MLflow/Recorder）与配置入仓 | 不通过 | 仓库无策略 YAML/JSON 配置文件（仅 `electron-builder.yml` 等构建配置）；`strategy/journalConfigCompare.ts:1-20` 明确「纯内存不落库」，配置对比结果不留档；无任何 run/experiment 记录设施 | 中 |

---

## 二、判定说明（为什么这样判）

### 维度 1
- **复权是前复权（qfq），且被闸门强制统一。** 日 K 层只允许 `dataAdjust='qfq'` 的源进入降级链，sina/tdx 的「不复权」K 线在结构上进不了库，这一点实现质量高于多数自研项目。
- 但 2 处瑕疵会污染「涨跌幅类」信号：① `python/baostock_fetcher.py:47` 把 `adjustflag=2` 注释成「后复权」（实为前复权），维护者极易误判口径；② baostock 的 `preclose` 是**未复权昨收**，与 qfq `close` 混用会在除权日算出假涨停/假跌停，当年的修正只是一次性脚本（`adjustBias.ts:22`），**没有回归入库管线** —— 一旦用户切到 Python 引擎重灌数据，缺陷原样复发。Node 路径（`pullRunner.ts:154-165`）已从上一根 close 推导 preClose，无此问题。
- **幸存者偏差成立且已自我披露。** 名单来自 `query_stock_basic()` 的当前快照并按 `status=1` 过滤，`stocks` 表也没有 `outDate`。这意味着：库里根本没有已退市标的的历史，任何「历史胜率/超额」都在一个「活到今天的样本」上统计 —— 这是教科书级幸存者偏差。`README.md:442` 已如实写明「不含已退市股」，属于**已知未修**，不是隐瞒。
- 财务数据完全未接入，因此「announce_time 前视」这一类风险当前为零；但这也是未来接入时必须先立的规矩。

### 维度 2
- 引擎是**日频事件驱动**（逐交易日推进：先撮合挂单 → 再判退出 → 再生成信号 → 记权益），不是向量化。walk-forward、参数敏感度、随机基准全部复用同一个 `runBacktest`，不存在「一套引擎算净值、另一套引擎算基准」的隐患。
- 时间戳机制是「构造即约束」：信号函数只拿到 `date <= 当日` 的切片，而不是靠事后过滤。这比「有 decision_time 列但忘了用」更可靠。缺口只是 `Trade` 不落信号日，属于可追溯性细节，不是未来函数风险。
- 成本口径基本完整（佣金含 5 元最低、卖出印花税、双边滑点、止损额外惩罚）。缺的是**冲击成本与容量约束**：`qty` 只受现金约束，不受当日成交量约束，小盘股上会系统性高估可执行性。
- A 股三条硬规则（T+1 / 涨跌停 / 整手）都有原生实现，且 T+1 在 UI 层不可关闭（`Backtest.vue:19` 硬编码），这一点值得肯定。

### 维度 3
- **信号逻辑是单一真源**：选股、回测、历史回放、涨停池全部调用同一个 `generateSignal`，没有第二份副本。这是本项目最大的架构优点。
- **但「回测验证的东西」和「用户实际看到的东西」不是一回事**，这是本次审计最需要点破的一条：
  1. 实盘：全市场扫 → 按 7 因子综合分排序 → 取 Top-N 榜单（`aggregate.ts:41`）；
  2. 回测：同一批信号里按**池内代码顺序**先到先买，一次只买得起一只（95% 现金），**分数完全不参与决策**（`backtest.ts:225-246`）。
  3. 于是回测回答的是「这个形态出现过多少次、随后 5 天涨没涨」，而不是「我照榜单买前 3 只，结果如何」。把前者当后者用，是最常见的量化自欺。
  4. 叠加「板块真值仅实时注入」这一点，同一只票在实盘与回测里连 `score` 都不是同一口径。

### 维度 4
- 这**不是实现缺陷，而是产品边界**：软件不连券商、不下单，所以「下单前风控闸门」「订单状态机」「断线对账」在代码里根本不存在（不是写得不好，是没有）。作为选股/诊断工具这是自洽的；作为「要进入动态测试（模拟盘/实盘）」的系统，这是三个硬缺口。
- 更需要注意的是：体检页给出的止损 5% / 单票 10%，**没有任何执行层消费它**，回测里的仓位是硬编码 95%。用户容易误以为「体检参数 = 系统风控参数」，实际两者互不相通。

### 维度 5
- 能做到「查得到」：每条信号冻结了触发日、价格、分数、理由。
- 做不到「复算得出」：没有参数快照、没有因子中间值、没有数据版本，且前复权历史会随每次除权重绘。严格意义上，**今天无法证明「当年的分数就是按当时那套参数、那批数据算出来的」**。
- 配置没有版本：`store.set('configs', all)` 是覆盖写，用户改一次参数，历史就无法对齐。

### 维度 6
- 代码层资产化做得不错：抽象基类 + 注册表 + 参数单一真源 + 校验函数 + git。
- 但「实验」不是资产：没有 YAML 配置入仓，没有 run 记录，配置对比结果明确「纯内存不落库」，回测结果文件不带参数。等于每次实验都是一次性的。

---

## 三、是否具备进入动态测试阶段的条件

### 结论：**不具备。**

三条阻断级问题（任一未解，动态测试的结论都不可信）：

| 阻断项 | 性质 | 说明 |
|---|---|---|
| **B1 无订单与风控层** | 能力缺失 | 无风控闸门、无订单状态机、无对账。动态测试的「测试对象」尚不存在，现在上模拟盘只能靠人工台账，无法复现也无法归因。 |
| **B2 股票池系统性偏差** | 统计有效性 | 池子剔除全部退市股（幸存者偏差）；回测池上限 500 只且按 `code` 字典序截断（`dbPool.ts:13`、`36-44`），实际只覆盖沪市主板代码段，不含深市/创业板/科创板。任何「历史胜率 X%」都无法外推到全市场。 |
| **B3 回测 ≠ 实盘口径** | 结论可信性 | 排序机制（分数 vs 池序）、仓位（95% vs 10%）、板块评分轴（真值 vs 空值）三处不一致。回测结论不能作为实盘参数依据。 |

### 可以放行的范围

若把「动态测试」定义为**纸上观察（paper observation）**——每日冻结 live 信号、到期后按真实收盘记账、不涉及任何下单——**当前版本可以进入**，且项目已有的信号日志 + 事后记分卡正是为此设计的（`signalJournalService.ts`、`journalReview.ts`）。这属于「可证伪的观察」，不属于「动态测试」。

### 进入动态测试前的最小整改清单（按依赖顺序）

1. **配置快照化**（前置，成本最低）：回测结果与每批信号绑定 `{strategyId, params, dataVersion, qfqDate}` 的 hash 并落库，消灭「改了参数就说不清」。
2. **池子修偏差**：`stocks` 增 `ipoDate/outDate/status`，按 `as_of` 构造时点存活池；回测池改为**随机抽样或全市场分片**，禁止 `ORDER BY code LIMIT` 当样本。
3. **回测对齐实盘**：把「Top-N 排序 + 单票 10% 仓位 + 相同板块口径」做成回测的显式模式，与「先到先买 95%」并存但必须标注，最终验证只认前者。
4. **容量约束**：`qty` 增加「不超过当日成交量 X%」的硬约束。
5. **风控前置层**：即使不下单，也应先有独立的 `RiskGate`（单票上限/总仓位/单日亏损熔断）在信号进入「待执行」队列前拦截，为将来接模拟盘预留唯一入口。
6. **订单层**：`orders` 表 + 状态机 + 对账，才是动态测试的真正起点。

---

## 四、审计局限（如实声明）

- 未运行任何回测与抓取，**未验证实际库内数据**（数据库在 `app.getPath('userData')` 下，属运行时产物）；所有关于「数据里有什么」的判断均基于入库代码与表结构。
- 「回测池 500 只 = 沪市主板代码段」由 SQL 语义（`ORDER BY code LIMIT 500`，`sh.` < `sz.`）推导，未对实际库做 count 校验。
- `python/baostock_fetcher.py` 在打包版中不可用（`README.md:214`），其缺陷只影响切换到 Python 引擎的 dev 场景，等级定为「中」而非「高」。
- 未审计渲染层 UI 逻辑（如前端二次计算、缓存展示），本次范围限于数据、引擎、一致性、风控、可审计性、资产化六个维度。
