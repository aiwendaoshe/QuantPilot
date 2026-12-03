# v0.9.63 · 实验策略重构与全市场成交额回填

日期：2026-12-03
范围：四项策略修复（LambdaRank / 短期反转 / 首板回调 / 质量成长）+ 界面默认关闭 + 年度回测 + 成交额全量回填准备
性质：paper / 离线研究，**不接真实资金，不构成投资建议**

---

## 0. 需求与前提复核（三处被实证推翻）

主子的任务书基于「系统告警：质量成长、短期反转、排序增强层因成本/逻辑缺陷负收益」。逐条查证后发现**三处前提与代码实况不符**，按实证口径处理，不做无根据的重写。

| 前提 | 实证结论 | 处置 |
|---|---|---|
| LambdaRank「每日强制按排序换仓」 | **不存在**。回测出场只有 `stopLoss / takeProfit / holdTimeout / endOfData / endOfRange / delistForced`（`strategy/backtest.ts:684-716`）；`frequency:daily` 只是决策日时钟；生产路径根本没注入 `rankScores`（`applyRankLayer` 只重排已入选信号、不改成员集合）。换手 2.41%→24.21% 来自**归因实验口径每日取 Top30**（`docs/LAMBDARANK_RANK_LAYER_2026-12-02.md:110`、`scripts/rank-economics.mjs:246`） | 不删不存在的代码；改为新增**缓冲带 + 最小持仓周期**机制，并用对照实验证明换手是否下降 |
| 行业指数「MA20 之上」可直接算 | `sector_daily` 表只有 `change_pct`（当日等权收益%），**没有指数收盘点位**；`stocks.industry` 覆盖 **0/5566**，可靠行业只在 `financial_factors.industry`（东财 BOARD_NAME，报告期自带） | 用 `change_pct` 累乘构造行业等权净值序列再算 MA20，严格 `date < 信号日` 取 20 点；`derived` 成分是当前快照（幸存者偏差）、`live` 只有 1 天，均如实披露 |
| 按 2022 / 2024 大跌年看收益 | 生产库 `daily` 只有 **2023-10-09 ~ 2026-12-02**（3,934,114 行）；**2022 年 0 行 / 0 只票**，2024 年 1,235,501 行 / 5,174 只票 | 2024 可测，2022 **个股层面无法验证**；指数侧 AKShare 可取（沪深300 从 2002 年），但指数历史不能替代个股池样本 |

---

## 1. 底座闸门：回测新增两个默认关闭的研究开关

四项修复需要「最小持仓周期」和「策略专属出场」两个公共能力，因此在 `BacktestOptions` 增加两个**显式注入才生效**的字段：

### 1.1 `minHoldDays?: number`（最小持仓周期，**下限**）
- 缺省 `0` = 不启用，生产数值逐字不变；语义与 `holdDays`（上限）相反。
- 生效期间：只允许**止损、数据末根 / 区间末根强平、退市强平**出场；止盈、持有超时、策略自定义卖出一律推迟到满足周期之后。
- 目的：抑制「第二天就换仓」的高换手，**不等于提高收益**。

### 1.2 `exitRule?: BacktestExitRule`（策略级卖出钩子）
- 缺省不注入 = 完全不启用；回调 `ctx.bars` 严格截断到**当日含当日**，杜绝未来函数。
- 返回 `{exit, priceMode?: 'open'|'close', detail?}`；`priceMode` 默认 `open`（开盘前可判定），`close` 仅供研究不可实盘复现。
- `detail` 落 `Trade.exitDetail`，便于逐笔审计是哪条策略出场规则触发的。
- 必须遵守 T+1、涨跌停不可卖、最小持仓周期等**全部既有撮合约束**，不改变撮合真实性。

### 1.3 专项闸门（14/14 PASS）
脚本：`_smoke/verify-exit-controls.mjs` + `_smoke/entry-exit-controls.ts`
- `omittedEqualsExplicitOff`：不传字段 == 显式关闭，逐字段一致（关键防造绿）。
- `minHoldBlocksEarlyExit` / `baselineHasEarlyTakeProfit`：最小周期真的挡住早退（缺省 10 笔 → 最小周期 5 笔）。
- `customExitFires` / `minHoldBlocksCustomExit`：自定义出场真触发且被最小周期约束。
- `zeroFutureLeak`：exitRule 读到的每根 bar 日期都 ≤ 决策日。
- 7 条源码锚点：类型声明、回测真读取、门禁顺序、明细落账、bars 截断。

---

## 2. 全市场成交额回填：缺口统计与分批机制

### 2.1 缺口实测（`scripts/amount-backfill-batches.mjs --stats`，纯 SQL 不联网）
| 指标 | 数值 |
|---|---|
| 总行数 | 3,934,114 |
| 缺失行 | 188,163 |
| 覆盖率 | **95.2171%** |
| 其中有成交量（可补） | **184,283** |
| 停牌零成交（不应补） | 3,880 |
| 受影响标的 | 5,231 只 |
| 按年缺口 | 2023: 37 / 2024: 2,057 / 2025: 1,029 / 2026: 185,040 |

覆盖率与历史审计的 95.22% 一致；2026 年缺口集中（83.84% 覆盖率口径得到印证）。

### 2.2 分批编排器（默认只读 / dry-run）
`scripts/amount-backfill-batches.mjs`：
- `--stats`：纯 SQL 统计缺口，不发任何网络请求。
- `--run --batch-index N --batch-size M [--apply]`：每批把 `--codes` 交给 `python/akshare_amount_backfill.py`；串行、限速（默认 0.35s）、指数退避。
- 底层脚本幂等：只 `UPDATE amount` 且只补 `amount<=0` 的行，**不覆盖已有真值、不写任何估算值、不碰 OHLCV**。
- 进度写 `_smoke/out-amount-backfill/progress.json`，中断重跑自动跳过已补标的。
- **必须显式 `--apply` 才写库**；默认 dry-run。

### 2.3 AKShare 两个已踩实的坑
1. AKShare 1.20.46+ 改名：`stock_zh_a_hist_em` / `stock_zh_a_hist_sina`，旧名 `stock_zh_a_hist` 直接 `AttributeError`。
2. 本机东方财富 push2 出口 IP 被限流（`Push2RateLimitError`），新浪源可用且原生返回真实成交额，脚本默认新浪优先。

---

## 3. 四项策略改造

| 修复 | 落地 | 关键判定 | 专项 |
|---|---|---|---|
| ① LambdaRank 高换手 | `strategy/rebalanceBuffer.ts` `planReplacement()` + `scripts/score-unify-lambdarank.mjs` 成本对照 | 缓冲带 20%（新分需 > 同行业最差持仓分 ×1.2 才换）；最小持仓周期 3 日；同行业无持仓走全局兜底并标 `fallbackGlobal`；行业未知跳过替换（宁可漏不可错）。行业用 `financial_factors` 的 PIT BOARD_NAME（`notice_date<T`），不用成分快照 | 15/15 |
| ② 短期反转接飞刀 | `strategy/ShortTermReversal.ts` | 原 4 条买入条件一条未放宽；新增量能确认 `volumeRatio(bars,5) > 1.5`（分母不含当日）与流动性过滤 `isAmountReliable(bars,20)` + `amount ≥ 1 亿`；两类剔除分别落 `amountUnreliable` / `belowMinAmount` 审计 | 16/16 |
| ③ 首板回调独立策略 | `strategy/FirstBoardPullback.ts`（新类）+ 5 处注册 | 首板（真涨停/非一字/窗口唯一）后 2-5 日、缩量回踩 MA5、不破首板开盘价；`firstBoardExitRule` 实现冲高不涨停即走 / 跌破 MA5 止损。`defaultEnabled=false`、不进任何预设 | 34/34 |
| ④ 质量成长择时门禁 | `strategy/sectorTrendGuard.ts` + `strategy/QualityGrowth.ts` | 顶层量价门禁：个股 `close ≥ MA60` 且所属行业净值在 MA20 之上；`sector_daily` 只有 `change_pct`，用累乘构造等权净值，严格 `date < 信号日` 取 20 点，样本不足返回 null 不放行。被否决的候选只 `return null`（留在备选池），不删名单 | 33/33 |

### 3.1 ★ 实测抓到并修掉的一处未来函数（未放宽任何标准）
代理交付 `firstBoardExitRule` 时用「当日 high/close」判定却按当日 open 成交 —— 拿收盘后才知道的信息决定开盘时的卖出，属未来函数（v0.9.41 同类问题已修过一次）。

修法：把 `BacktestExitContext.bars` 从**含当日**改为**严格截断到 T-1**（`bars.slice(0, i)`），语义变成「T-1 收盘后决策、T 日开盘价成交」，规则逻辑保持不变（`last` 自动变成上一交易日 K 线），零未来函数且可实盘复现。同步改掉注释里「当日/次日」的错误措辞。底座闸门新增 `noSameDayBarVisible` 真实探针，每次 exitRule 调用都校验传入序列不含当日 bar。**15/15 PASS**。

### 3.2 LambdaRank 成本对照（磁盘实测产物为准，非叙述）
`_smoke/out-lambdarank-buffer/lambdarank_buffer_report.json`（默认 2026-01-01~03-31，Top30，buffer 20%，minHold 3）：

| 指标 | A 每日 Top30 强换 | B 缓冲带 + minHold3 |
|---|---|---|
| 日均换手 | 55.52% | 17.04%（−38.48pp）|
| 交易笔数 | 458 | 138（−320）|
| 净收益 | −11.55% | −0.37% |
| 毛收益 | −4.08% | +2.70% |
| 成本拖累 | 7,467.97 | 3,069.16（省 4,398.81）|

★ **A 是旧归因实验口径的模拟（每日全卖再按分买回），生产回测并不存在全量强卖**。净差 11.18pp 里毛差占 6.78pp，**不可全部归因为成本**；单池单区间无统计显著性，**不切换任何生产开关**。B 的 sell/buy 是影子组合预演，实际撮合受 T+1/涨跌停/现金/容量约束会分叉。

---

## 4. 界面默认与操作建议落地

- `strategy/presets.ts` 新增 `conservative` 预设（`enabled: ['maVolume','nShapeReversal']`）并设为 `DEFAULT_PRESET_ID`；A/B/C/D 原样保留可随时恢复。
- `StrategyConfig.vue` 五处 `enabled:true` 兜底改为 `defaultEnabledFor(id)`（4 个实验策略缺配置默认 false），新增「实验 · 默认关闭 / 实测负收益 / 不接真实资金」提示与一键「保守模式」按钮。
- `Guide.vue` 首板回调改为「已升级为独立策略，但默认关闭、未验证」；5 项实验清单仍全部标注默认禁用。专项 **28/28**。
- ★ **指令冲突的处理**：修复 3 要「开启首板回调实盘入口」，操作建议要「5 个策略全部关闭」。按金融铁律处理为**提供可启用入口（注册进 `allStrategies()` 使 UI 露出开关）+ `defaultEnabled=false` 默认关闭 + 不进任何预设 + 不接真实资金**。「入口可启用」≠「默认打开」。选股仪表盘 Tab 因此从 8 变 9（该 Tab 显示「未启用」），不影响资金路径。
- ★ 已保存过 `configs` 的老用户**不受新默认预设影响**（`strategyService` 仅在 configs 为空时应用预设），需在界面主动点「保守模式」才会切换。

### 4.1 护眼字号（主子追加需求 1）
全仓 `text-[Npx]` 硬编码约 492 行、24 个 `.vue` 全覆盖，另有 ECharts 内联 fontSize 与 SVG font-size 完全不吃 CSS `font-size`。逐行改必然漏改且改不到图表。因此用 **`webContents.setZoomFactor` 全局等比缩放**：
- 新建 `src/shared/types/display.ts`（四档 100/110/125/150%，出厂默认 **125%**）+ `src/main/services/displayService.ts`（electron-store 落盘 + `app.on('browser-window-created')` 自动应用到主窗/操作必读/关于窗）。
- IPC 六层齐全：`channels.ts` → `ipc.ts` 类型 → `ipc-router` → `preload` → `quant-api.d.ts` → `Settings.vue` 第 4 个 tab「显示与字号」，选档立即生效、无需重启。
- 顺手修掉 Settings 模板 `v-else` 导致 financial tab 同时渲染数据源块的结构怪异（改 `v-else-if="tab === 'source'"`）。
- 专项 **36/36**。代价如实写在界面：放大后逻辑视口变窄，密集表格可能触发响应式重排；Ctrl+± 是 Electron 单窗口临时缩放、不落盘。

### 4.2 入场检索支持代码与名称（主子追加需求 2）
「入场」在本软件是**入场前体检**（`EntryCheck.vue`），原输入框只认代码；而 `StockDetail.vue` 早已有完整「代码/名称」检索（`normalizeStockCode` + `filterMarket` + 候选下拉 + 最近 6 只）。
- 抽出可复用 `src/renderer/src/components/StockSearchInput.vue`，同时接入 `EntryCheck.vue`（体检参数）与 `App.vue` 顶栏（**常驻全局检索**，选定后跳真实路由 `/stock/:code`）。
- 支持 6 位代码 / 带前缀代码 / 中文名称；回车先代码归一化、认不出取候选第一条、仍无则明确提示。不新增 IPC、不猜市场。专项 **30/30 + 36/36**。

---

## 5. 年度回测与数据样本

`scripts/yearly-reversal.mjs`（池 120 只，成本口径同审计）：

| 年度 | 新口径净收益 | 交易 / 胜率 / 回撤 | 近似旧口径净收益 |
|---|---|---|---|
| 2023(Q4) | −0.48% | 3 / 0% / 0.86% | −0.99% |
| 2024 | **+2.11%** | 25 / 60% / 5.02% | −0.89% |
| 2025 | −7.01% | 33 / 24% / 11.07% | +4.00% |
| 2026 | +9.95% | 39 / 44% / 6.33% | −11.71% |

★ **2022 年无法验证**：生产库 `daily` 最早 2023-10-09，2022 年 0 行 / 0 只票。指数侧 AKShare 可取（沪深300 2002 起、中证500 2005 起、中证全指腾讯源可取 2022），但**指数历史不能替代个股池样本**。主子期望的「2022 大跌年赚钱即反脆弱策略」这条，当前数据下给不出结论，脚本明确输出「不可验证」，不做任何臆测。
★ 年度池含 8/120 退市样本**有意过采样**（约 6.7% vs 全市场约 2%），系统性拉低净值，不可与修复前口径直接比「策略变好/变差」。
★ 「旧口径」只是 `volMult=1/minAmount=0` 的**近似**：`isAmountReliable` 质检在策略源码内硬编码、参数关不掉，故新旧差异不可全部归因于量能过滤。
★ 结论：短期反转在 2024（大跌年）转正 +2.11%，但 2025/2026 方向翻转，**样本不足以宣称「反脆弱策略」**，仍保持默认禁用。

指数接入脚本 `python/akshare_index_backfill.py` 已就绪（新浪/腾讯双源、来源标记闸门防混写、默认 dry-run），**本次未写库**；`index_daily` 目前只有上证综指 22 行。专项 **34/34**。

---

## 6. 工程核验

| 项目 | 结果 |
|---|---|
| `typecheck`（node+web） / `lint` / `build` | 全 0 错误 |
| 新增/复跑专项 | exit-controls 15/15、短期反转 16/16、首板回调 34/34、质量成长门禁 33/33、缓冲带 15/15、保守预设 28/28、字号+检索 36/36、入场检索 30/30、年度数据 34/34、口径对照 9/9、时点护栏 16/16、跨源 ALL PASS、成交额风控 25/25、Python 通道 27/27 |
| 全量回归 | **56 套 · 52 PASS / 4 FAIL**；4 个失败与 v0.9.62 基线逐字一致（journal-v0931 / v0932 / verify-journal 崩溃 `screeningSql is not a function` / ui-v0937），**无新增失败** |
| 安装包 | `release/QuantPilot-Setup-0.9.63.exe`（88,077,640 B）；asar 内核验版本 0.9.63、主进程 `setZoomFactor`/`browser-window-created`、渲染层「显示与字号 / 浦发银行 / setDisplayZoom / 保守模式」全部命中 |

---

## 7. 诚实边界

1. 全量成交额回填**已于主子明确确认「现在开始分批真实写库」后启动并全部完成**（v0.9.65 收口）：首批 60 只 `--apply` 补入 764 行、库级完整性闸门 4/4 PASS；随后 87 批后台串行跑完，合计 89 批（1 dry-run + 88 apply）、5,231/5,231 只、补入 **184,283 行**、0 失败、源全新浪。最终覆盖率 **95.2171% → 99.9014%**（缺失 3,880 / 3,934,114）；全库完整性闸门重跑仍 4/4 PASS（真值零覆盖、库内新补≡自报、缺口守恒 `3880+184283=188163`、补入值全为正）。剩余 3,880 行经 `--stats` 实读**全为停牌零成交**（`missingWithVolume=0`），影响 107 只，按口径不补、不估算、不追求账面 100%。详见 `docs/HEALTH_REFRESH_FEISHU_AMOUNT_2026-12-03.md` §3。
2. 2022 个股数据为 0，任何「2022 大跌年赚钱」的结论都无法在个股层面验证。
3. 行业指数 MA20 由 `change_pct` 累乘构造，不是交易所官方指数点位；`derived` 成分快照有幸存者偏差，`live` 仅 1 天。
4. 四项策略修复都保持**默认关闭**：代码能力就绪 ≠ 实测正收益 ≠ 应启用。
5. 「首板回调开启实盘入口」与「5 个策略全部关闭」的冲突：按金融铁律处理为**提供可启用入口 + 默认关闭 + 不接真实资金**，最终由主子决定是否手动开启。
6. 全程 paper / 离线研究，不接真实资金，**不构成投资建议**。
