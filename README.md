# QuantPilot · 专业 A 股短线选股桌面软件

[![Build Windows](https://github.com/aiwendaoshe/QuantPilot/actions/workflows/build.yml/badge.svg)](https://github.com/aiwendaoshe/QuantPilot/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/aiwendaoshe/QuantPilot?label=release)](https://github.com/aiwendaoshe/QuantPilot/releases)

> 国内镜像（Gitee）：[gitee.com/aiwendaoshe/quant-pilot](https://gitee.com/aiwendaoshe/quant-pilot)

技术栈：**Electron + Vue 3 + TypeScript(strict) + Vite + Pinia + TailwindCSS + ECharts + better-sqlite3**

> 想参与开发？见 [CONTRIBUTING.md](CONTRIBUTING.md)；构建与发版由 GitHub Actions 自动完成——给仓库打 `v*` tag 即自动构建并发布 Release 安装包。

> 当前版本：**v0.9.38 · 决策支持 + 真实扩展数据源版**（主子要求「有预测、有推荐、切实可用」并同时落地三任务：① **概率化前瞻**——基于历史样本外统计的条件期望超额 / 胜率 / P25–P75 区间 / 置信度分级 / 样本内→样本外衰减 / 可回溯校准，是统计估计不是价格预言；② **规则化候选清单**——按主子自定义规则（完备度门槛 / 风险红线 / 止损仓位 / 候选池 / TopN）筛出的候选池 Top-N，每项带入选依据、风险项与按计划最大亏损，不是买入指令；③ **真实扩展数据源**——东财直连接入解禁日历(RPT_LIFT_STAGE)/指数日K(push2his)/个股市值(push2 ulist)，新增 3 张表 + 抓取服务 + 未来函数审查（解禁为事前公开日历仅作提示、指数严格 asOf 截断、市值快照标注时点错配），失败如实回传绝不伪造；④ **按行业/规模分组漂移**——行业用 stocks 静态字段、规模用 asOf 当日成交额分位代理（零前视），恒标 replay；⑤ **多只批量体检 CSV** + 前瞻/候选/漂移/批量四类本地 CSV（服务层重算、自带免责、防公式注入、BOM）。新增「决策支持」导航组与独立视图。**预测＝样本外统计的条件期望估计，推荐＝按您规则筛出的候选池；不把不确定性包装成保证上涨、不构成投资建议。** 75 项断言全过（含真实在线抓取与真实库写入实证）。）
>
> 历史版本：**v0.9.37 · UI 专业重构版**（主子反馈「界面设计不专业」，按专业量化软件标准重构信息架构与视觉：① **左侧分组侧栏**——原 16 项平铺顶栏按工作流归为 6 组（总览 / 行情观察 / 自选与交易 / 策略研究 / 验证与复盘 / 系统），每项带线性图标 + 中英双行标签 + 悬浮说明 + 当前项左侧强调条，侧栏可折叠并持久化；② **顶部状态栏**——面包屑（分组 > 页面）、数据源芯片（演示/空库/真实）、库内数据截止日、选股结果版本时刻、忙碌脉冲、非投资建议角标，全部接真实 store 字段不摆样子；③ **深色专业终端设计系统**——四级背景分层、三级文字、涨红跌绿铁律、等宽数字对齐、细滚动条、focus-visible 键盘可达、统一 `qp-panel/qp-btn/qp-table/qp-section-title` 组件类，`src/renderer/src/style.css` 从 17 行扩为完整 token 体系。仅重构导航壳与设计系统，**不动任何业务视图算法与数据口径**，历史结果保持可比。50 项静态断言全过 + Chrome headless 眼检两页确认。**本软件是技术形态诊断工具，非投资建议。**）
>
> 历史版本：**v0.9.36 · 体检扩充 + 月度分布 + 本地 CSV 导出版**（承接 v0.9.35 并按审计第十六章三条下一步继续：① **体检扩充**——新增 3 项本地日 K 可算的风险事实（向上跳空缺口、近 20 日收盘高点、近 20 日涨停频率），并把「限售解禁日历」「指数背离」做成 **info 级「数据覆盖声明」**：本地日 K 与股票表无这些字段，**明确告知无法核验、请自行到交易所/行情软件核对**，绝不伪造解禁日或指数序列，`coverage:true` 与真风险分开呈现。② **历史对照自然月分组**——按 `asOf` 的 YYYY-MM 给每月样本数/平均超额/正超额占比与 P25/P50/P75，caveats 明说「月度差异混合市场风格，**不能归因于策略、不是按月择时信号**、恒为 replay、单月<5 不做推断」。③ **本地 CSV 导出**——体检与历史对照各可导出，服务层按同一口径**重算后写盘**（不信任前端结果对象、防篡改免责），复用 `csvCell` 防公式注入、自带完整口径与免责、UTF-8 BOM、数字用原始小数。真实库只读 **55 项断言全过**；详见 [docs/AUDIT_2026-11-29.md](docs/AUDIT_2026-11-29.md) 第十七章。**仍不预测未来、不输出买卖建议、不构成投资建议——没有任何功能能选出「真正适合入场」的股票。**）
>
> 历史版本：**v0.9.35 · 策略参数治理 + 入场前体检版**（承接主子「配置策略不专业、想知道参数是否合理、能否选出真正适合入场的股票」的诉求，做**诚实版重构**：① **参数治理**——14 个数据占位参数 + 7 个不生效的 `holdDays` 全部从配置页移出（共 23 项标记 `effective:false`，旧配置兼容保留但不再误导）；逐参数补口径/单位/经验依据说明（帮助图标），默认值三处合一（真源＝`meta.defaultParams`，杜绝界面 1.4/算法 1.2 的口径漂移）；保存前共享纯函数校验范围、0 值、均线递增与激活窗口交叉约束；`limitPct` 改成百分比显示并支持北交所 30%，金额显示为亿元。② **评分量纲统一**——七个策略全部走同一套 7 因子加权评分（MaBullish 手写加分、海龟涨幅×200 已移除），评分只表示技术形态完备度，**不是收益预测**。③ **量能口径统一**——三个趋势策略统一为「今日量 ÷ 前 5 日均量（不含当日）」、阈值 1.5。④ **入场前体检**（主子明确要的「能不能进」做成可验证形态，不是预测器）——形态完备度 + 本地可验证风险红线（ST / 流动性 / 波动 / 乖离 / 一字板 / 数据不足）+ 用户自设止损/仓位/持有天数算最大亏损占比；结构里**没有任何 signal/recommend/shouldBuy/suitable/verdict/rank/targetPrice 字段**。⑤ **历史同类样本对照**——复用 `computeReview` 同一口径，按 asOf 时间顺序分样本内/外两段，给样本数、平均超额、正超额占比与 P25/P50/P75，caveats 明说「样本外不是真独立数据、幸存者偏差、不含费用、T+1 不可成交、replay 不等于真实推荐」。真实库 5224 标的 / 388 万根日 K **129 项断言全过**；详见 [docs/AUDIT_2026-11-29.md](docs/AUDIT_2026-11-29.md) 第十六章。**任何参数与体检都不能选出「真正适合入场」的股票——入场取决于买入之后的价格，属于未来；本软件不预测、不推荐、不构成投资建议。**）
>
> 上一版：**v0.9.34 · 配置快照对比 + 冻结批次口径体检版**（承接 v0.9.33 结尾两条遗留建议，一次做完：① **配置快照对比**——对**同一批历史交易日**各回放三组**系统预设**配置（当前 / 全默认 / 单策略基线），回答「换配置结论会不会变」；⚠️ 从 IPC 契约上就**不接受 `configs`、用户不能自由调参**，产品形态上不给「参数旋钮」，三组由服务层硬编码、按输入序输出、绝不按超额重排，返回体无任何 `bestConfig / optimal / rank / recommended / winner` 字段，文案点破「在同一批已发生行情上挑最高超额配置 = 数据窥探(p-hacking) / 参数过拟合、样本外几乎必然失效」；恒标 `replay`、**纯内存不落库**（信号只在内存里参与复盘，`signal_journal` 计数前后不变、绝不稀释真实 live），保守一票否决三态 `insufficient / drifting / consistent`；整段在 Worker 内一次读池、多配置×多 asOf 切片、共享同一份 `computeFacts` + `buildSignalJournalReview`，口径与主记分卡零漂移，Worker-only 如实失败、绝不伪造。② **冻结批次口径体检**——纯函数按 `capturedAt`（数据快照写入时刻）把已算好的复盘行分段，**只给数据质量提示**（条数 / 到期 / pending / invalid / 冻结价偏差 / live·replay 构成 / asOf 覆盖 + 建议重拉数据等 flags），**绝不产出超额 / 胜率 / 结论 / 排名、绝不改动记分卡任何一个收益数字**，零 IO 挂在 `buildSignalJournalReview` 返回体上，服务层 / IPC / Worker **全部零改动**。真实库 5224 标的 / 388 万根日 K 端到端验证 **66 项断言全过**：真起 Electron node 模式的 Worker 产物跑通 `configComparison`（1 条 ok、恒 replay、3 组、2 asOf）、不落库前后 `signal_journal` 计数 `26 = 26`、固定序 + 一票否决、批次体检不产收益字段。详见 [docs/AUDIT_2026-11-29.md](docs/AUDIT_2026-11-29.md) 第十五章）。
>
> 上一版：**v0.9.33 · 一键回补（诊断入口）+ Worker 逐窗口进度版**（承接 v0.9.32 结尾两条遗留建议，一次做完：① **一键回补最近 N 个连续交易日**——按当前策略配置走 Worker 一次读池、多 asOf 切片回放，作为**显式诊断入口**快速凑复盘样本；从架构上把落库 `source` **写死为 replay**（`replayAndFreeze` 无写成 live 的入口），返回体带 `mode / asOfList / expiryNote / dilutionWarning / disclaimer`，明说「不是软件当时真的推荐过、不能冒充真实 track record」「最近 N 日大多未到期(pending)、单列不进统计」「回补会抬高 replay 占比、稀释真实 live 记录」，绝不当业绩、不当买入依据。② **Worker 逐窗口进度回报**——`computeService.call` 原先严格一次 request-response，现新增可选进度回调与 `WorkerProgressResponse` 中间消息类型；Worker 每算完一个窗口先发一条 `progress` 消息，主进程只转发给**发起请求的那个 sender** 且不结束 Promise，最终仍由 `ok` 响应一次性返回完整结果；UI 显示「已完成 3/8 窗口 + 进度条 + 计算通道」，**进度刻意只带 `done/total/horizon`、绝不泄露某窗口的超额或结论**（防看到好看窗口就下单）。两条路径（Worker / 主进程退化）透传同一个共享编排回调并如实标注 `via`；导出 CSV 复用本方法但不传回调，不误触发进度。真实库 5224 标的 / 388 万根日 K 端到端验证 **69 项断言全过**：真起 Electron node 模式的 Worker 产物收到「3 条 progress + 1 条 ok」，Worker(better-sqlite3) 与共享编排(node:sqlite) 逐窗口逐字段一致；回补连续 5 日、幂等 `15/0 → 0/15`、最近 5 日在 20 日窗口下全部 `endDate=null` 且 `reviewed=0`。详见 [docs/AUDIT_2026-11-29.md](docs/AUDIT_2026-11-29.md) 第十四章）。
> 下方「阶段一~七」为历史交付日志，最新功能总览见下节。

## 快速开始

**方式一 · 直接下载安装包（推荐）**
前往 [Releases](https://github.com/aiwendaoshe/QuantPilot/releases) 下载最新的 `QuantPilot-Setup-<version>.exe`，双击按向导安装即可。

**方式二 · 从源码构建**
```bash
# 环境要求：Node.js 20+，Windows 10/11
npm install
npm run dev        # 开发模式（Electron + Vite 热更新）
# 或构建安装包：
npm run dist:win   # 产物位于 release/QuantPilot-Setup-<version>.exe
```

> 数据说明：首次运行会从公开行情源（腾讯 / 新浪）拉取 A 股日 K 与名单，存于**本机 SQLite，不上传任何数据**。

## 功能总览（v0.9.38）

### 行情数据层
| 能力 | 说明 |
|---|---|
| 日 K | 腾讯财经前复权 qfq（`proxy.finance.qq.com` 主源 + `web.ifzq.gtimg.cn` 备用源，**同源 host 级 failover**） |
| 名单 / 快照 | 新浪（hs_a 全市场名单，含北交所过滤） |
| 板块 | 新浪行业板块（49 个行业，含涨幅/成交额/领涨股 + 成分股） |
| 数据诚实化 | 成交额 `amount` 源不提供即留 0 + `amountCoverage` 如实暴露，**不拿 volume×close 估算造假**；`DbStatus` 明示当前日K源与熔断降级态 |

### 选股引擎
- **7 个内置策略**：均线多头 / 趋势共振 / 断板反包 / N字反包 / 海龟突破 / 均线放量突破 / 上升跌停反包。
- **7 因子评分雷达**（趋势/量能/资金/板块/形态/波动/强度）：**板块轴接 M2 真实板块涨幅**（未刷新板块时回退价格派生代理，UI 如实标注）；回测 `score()` 刻意不注入板块数据（防未来函数）。
- **选股范围**（仪表盘切换）：全市场 / **仅自选池**。
- **指纹缓存**：数据/策略/范围未变则复用结果，切页不重扫。

### 四大工作台
| 页面 | 能力 |
|---|---|
| **仪表盘** | 选股结果（TOP20）+ 雷达图 + 引擎感知进度 + 陈旧结果提示 |
| **市场情绪** | 情绪温度计 0–100（涨停占比/涨跌比/连板高度/打板溢价固定权重）+ 30日曲线 + 连板梯队（**交易所严格涨跌停口径**） |
| **板块 / 行业** | 49 行业涨幅榜（按涨幅/成交额排序）+ 成分股详情（叠加库内行情） |
| **共振排行**（v0.9.23） | 全市场 5000+ 只批量扫短/中/长周期状态 → 方向分布 + 共振度 + 赔率 + 红旗的 TOP 榜；Worker 直连 SQLite 流式扫描（约 25 秒），方向/风险/排序可筛，**评估非预测、榜单非推荐** |
| **涨停池** | 连板高度 + N天M板（严格口径，含一字板/ST 标注） |
| **我的自选** | 加自选/移出 + 分组 + 成本价→浮动盈亏（比例，**非券商账户**）+ 信号命中联查 |
| **回测** | **审计修复版**：严格 T+1（买入当日不可卖）+ 涨跌停不可成交建模（涨停买不进/跌停顺延，按 ST5%/主板10%/创业科创20%/北交所30% 区分）+ 印花税千1仅卖出 + 最低5元佣金 + 区间强平 + 无风险利率夏普；**报告维度**（分年/分月收益、持仓期分布、离场原因、**最大回撤区间**、单笔极值）+ **导出 Excel(.xlsx)**（5 表：摘要/分年/分月/交易明细/权益曲线） |
| **样本外检验**（v0.9.25） | 顶部导航「样本外检验」→ 按自然月滚动切窗口，逐段严格回测、段末清仓、资金滚动拼净值；对比**等权买入持有**与 **seeded 随机选股**（同撮合器/成本口径，可重复 N 次）双基准；输出逐窗超额、t 统计量、胜窗率与分级结论。Worker 后台计算，界面不卡；同参数同数据命中缓存 |
| **参数稳健性热力图**（v0.9.26） | 顶部导航「参数稳健性」→ 任选两个参数（回测参数或策略数值参数）各取 2~9 个值构成 N×M 网格，Worker 读一次池逐格跑严格回测；红涨绿跌矩阵 + 悬停看夏普/回撤/交易数；**过拟合诊断**：正收益格占比、收益中位数、最优点落差、好格连通率，自动区分「稳定平台 / 孤立尖峰 / 大面积亏损 / 混合」，诚实标注网格搜索的数据窥探偏差 |
| **策略健康度总览**（v0.9.27） | 顶部导航「健康度」+ **仪表盘首页横幅** → 只读三个工具的内存缓存（毫秒级、绝不静默重跑分钟级计算），汇总成四项体检（数据 / 历史超额 / 参数稳健性 / 当前技术状态）红黄绿灯 + 一句话结论 + 判定依据（含真实实证数字）+ 下一步动作；三工具最近一次结论快照如实带策略名。**保守一票否决**：关键检验没跑 = 证据不足，alpha 或稳健性亮红灯 = 不建议依赖；最乐观档只叫「未见明显红线」，从不说「可以用」；技术横截面明确标注仅供参考、不参与绿灯 |
| **信号日志与事后复盘**（v0.9.28） | 顶部导航「信号复盘」→ 把选股信号在 asOf 时点**冻结存档（UNIQUE 幂等、永不回写）**，等窗口到期后用真实日 K 逐条回看：个股前向收益 vs 同期全市场等权收益 → 超额 / 胜率 / t 统计 / 超额分布直方图（红涨绿跌）+ 逐条明细（冻结价 / 终点日 / 命中 / 状态）。两种来源分开标注：**live**＝软件当时真实给出的结果，**replay**＝历史重放重建（Worker 一次读池、多 asOf 切片，禁用板块真值防未来函数，**不是当年真的推荐过**）。未到期(pending)与数据缺失(invalid)单列、绝不悄悄剔除来美化胜率；结论档位刻意不设「可用 / 推荐 / 能赚钱」，最乐观档也明说「历史有正超额 ≠ 未来能复制 ≠ 买入依据」；**不含手续费 / 滑点 / T+1 / 涨跌停，是价格变化观察而非可交易收益** |
| **自动冻结 + 分组归因**（v0.9.29） | ① **收盘定时自动冻结**：「设置 → 定时任务」新增开关（**默认关闭**），开启后定时任务选股完成会把**同一份真实结果**幂等冻结为 live 记录（复用结果、不重跑全市场扫描），长期攒出可信 track record；复盘页顶部状态条显示开关状态、触发时刻、最近一次结果、本次启动累计触发/写入（内存态，重启清零，如实标注）；仅「应用运行 + 定时任务启用 + 到点触发」三者同时满足才留痕，非交易日/未触发不伪造、不补记录。② **分组归因视图**：复盘页新增按策略 / 评分区间 / 来源三维度切片，各组展示到期样本、平均/中位超额、胜率、t 统计与保守结论档位（样本 <30 恒「证据不足」）；**刻意按固定自然序排列、不按超额或胜率排序、不产出「最优组」**，醒目横幅点明「这不是排行榜、多重比较会放大假差异、任何一组正超额都不代表未来更好」，绝不诱导挑组下单 |
| **滚动记分卡 + 口径对比**（v0.9.30） | ① **按时间的批次表现**：把已复盘信号按 asOf 分桶成时间序列，ECharts 柱状图每批一根柱（红＝该批平均跑赢等权 / 绿＝平均跑输，样本不足门槛的柱淡色＋灰描边，零线＝与等权持平），下方逐批明细表 + 一句纯描述性观察 + 早 / 晚两段「批次等权」对比数字；**刻意不累加、不连成净值曲线、不按表现重排**，醒目横幅点明「这不是净值 / 累计收益曲线」「不存在可以外推的趋势」。② **live / replay 口径对比**：固定两行表格分列冻结总数 / 到期样本 / 平均超额 / 胜率 / t 统计与保守结论，顶部**稀释警告带真实占比**（如 live 66.7% / replay 33.3%），说明「上方总平均超额是两类混合算的、replay 占比越高越稀释真实记录」，caveat 明确两类口径不同、不能直接比高低、replay 不是当年真的推荐过。均为纯函数吃已算好的 `ReviewRow[]`，不改任何落库 / IPC 契约 |
| **窗口长度敏感度 + 本地 CSV 导出**（v0.9.31） | ① **窗口长度敏感度**：同一批冻结信号按 5/10/20/30/60 日窗口**分别查真实日 K 各复盘一次**（跨窗口共享查库缓存，复用同一个 `buildSignalJournalReview` 保证口径一字不差），表格按窗口升序固定排列、绝不按超额重排、不产出最优窗口；一致性保守三态 `insufficient`（任一窗口样本不足，一票否决）/ `drifting`（结论档位漂移）/ `consistent`（仍标注不等于未来），观察文案带真实数字点破「换个持有期就从跑赢变跑输」。② **本地 CSV 导出**：弹系统保存框选路径，导出记分卡摘要 + 全部口径披露 + 三个区块免责 + 逐条明细（18 列），UTF-8 BOM 保证 Excel/WPS 中文不乱码，`csvCell` 对 `= + - @` 与控制字符开头文本前置单引号防公式注入，收益用原始小数便于线下复核；仅本地写盘、不联网、非投资建议 |
| **窗口敏感度下放 Worker + 全窗口 CSV 导出**（v0.9.32） | ① **下放 Worker**：5 窗口 × 等权基准 CTE 的查库/复盘从主进程搬到后台线程，主界面不被长时同步查库卡住；抽 `strategy/journalFacts.ts`（共享查库编排）+ `strategy/journalSql.ts`（6 条 SQL 单一真源），**主进程 / Worker(better-sqlite3) / 验证脚本(node:sqlite) 三方同一份 SQL + 同一个 `buildSignalJournalReview`**，口径零漂移；Worker 不可用/失败/超时退化主进程同步算（同一份共享编排），UI 如实标注计算通道 `computeVia=worker / main-fallback` 与耗时，主记分卡 `review()` 也复用共享编排。② **导出全部窗口 CSV**：整页窗口结果（元信息 + 一致性观察 + 醒目提醒 + 汇总口径 + 免责 + 逐窗口 10 列指标）一次性写 UTF-8 BOM 本地 CSV，脱离 UI 仍自带完整口径与免责、防公式注入、仅本地写盘不联网。真实库 81 项断言全过（两独立句柄逐字段一致） |
| **一键回补 + 逐窗口进度**（v0.9.33） | ① **一键回补最近 N 个连续交易日**：按当前策略配置回放，作显式「诊断入口」快速凑样本；落库 `source` 在 `replayAndFreeze` 里**写死为 replay**，从架构上杜绝把事后回放伪造为 live 真实记录；返回体带 `mode / asOfList / expiryNote / dilutionWarning / disclaimer`，醒目提示「不是软件当时真的推荐过」「最近 N 日大多 pending、单列不进统计」「会稀释真实 live 占比、想看真实记录请切仅 live」。沿用 UNIQUE 幂等（重复回补不灌水），与 `snapshotReplay` 复用同一冻结口径。② **Worker 逐窗口进度**：新增 `WorkerProgressResponse` 中间消息 + `computeService.call` 可选 `onProgress`（进度消息只转发、不结束 Promise），Worker 每算完一个窗口回报，IPC 事件只发给发起请求的 sender（校验 `isDestroyed()`），UI 显示「已完成 N/total 窗口 + 进度条 + 后台线程/主进程退化」；**进度只带 `done/total/horizon`、绝不带任何中间收益或结论**，完整结果仍只在算完后一次性给出。真实库 69 项断言全过（真起 Worker 3 条 progress + 1 条 ok、两条路径逐字段一致） |
| **决策支持：概率化前瞻 + 规则化候选 + 真实扩展数据 + 分组漂移 + 批量 CSV**（v0.9.38） | 预测＝样本外统计的条件期望/胜率/区间/置信度/衰减/可回溯校准（非价格预言）；推荐＝按主子自定义规则筛出的候选清单 Top-N（非买入指令）；东财直连接入解禁日历/指数日K/个股市值 3 类真实数据 + 未来函数审查（失败如实回传不伪造）；按行业/规模档的历史超额分布漂移（零前视、恒标 replay）；多只批量体检与四类结果本地 CSV（服务层重算、自带免责、防公式注入、BOM）。新增「决策支持」导航组与独立视图。75 项断言含真实在线抓取与真实库写入实证。 |
| **专业 UI 重构：左侧分组侧栏 + 深色终端设计系统**（v0.9.37） | 16 项平铺顶栏 → 6 组侧栏（总览/行情观察/自选与交易/策略研究/验证与复盘/系统），图标+中英双行标签+当前项强调条+折叠持久化；顶部面包屑 + 真实状态芯片（数据源/数据日期/结果版本/忙碌/非投资建议）；深色调色 token、等宽数字、细滚动条、键盘可达、统一组件类。**只重构导航壳与样式，不动任何业务算法与数据口径**；50 项静态断言 + 双页眼检。 |
| **体检扩充 + 月度分布 + 本地 CSV 导出**（v0.9.36） | ① 体检新增 3 项本地可算风险事实（跳空缺口 / 近 20 日高点 / 近 20 日涨停频率）；「解禁日历 / 指数背离」因本地无数据，做成 info 级**数据覆盖声明**，明说无法核验、请自行核对，绝不伪造，与真风险分开展示。② 历史对照增加**自然月分组**观察分布漂移，明说不能归因策略、不是按月择时、恒为 replay、单月<5 不推断。③ 体检与历史对照可**导出本地 CSV**：服务层重算后写盘、自带口径免责、防公式注入、UTF-8 BOM、原始小数。**不预测、不输出买卖建议、不构成投资建议**；真实库 55 项断言全过。 |
| **策略参数治理 + 入场前体检 + 历史同类样本对照**（v0.9.35） | ① 配置页只显示**真正生效**的参数（23 项数据占位/持仓天数已隐藏，帮助图标给口径与单位）；默认值三处合一、保存前校验范围与交叉约束、`limitPct` 百分比+北交所 30%。② 七策略评分统一为 7 因子形态完备度、量能统一为「前 5 日均量不含当日 ×1.5」。③ **入场前体检**：形态完备度 + ST/流动性/波动/乖离/一字板等风险事实 + 自设止损仓位算最大亏损占比，结论只有「较高/一般/偏低 + N 项风险提示」。④ **历史同类样本对照**：样本内/外分开，给分布与偏差披露。**不预测涨跌、不输出买卖建议、不构成投资建议**；真实库 129 项断言全过。 |
| **配置快照对比 + 冻结批次口径体检**（v0.9.34） | ① **配置快照对比**：对**同一批历史交易日**各回放三组**系统预设**配置（当前 / 全默认 / 单策略基线），看「换配置结论会不会变」。⚠️ IPC 契约**不接受 `configs`、用户不能自由调参**（三组由服务层硬编码），按输入序输出、绝不按超额重排，返回体无 `bestConfig / optimal / rank / recommended / winner`，保守三态 `insufficient / drifting / consistent`（一票否决），caveat 点破「同一批行情挑最高超额配置 = 数据窥探/参数过拟合、样本外必然失效」；**恒标 replay、纯内存不落库**（`signal_journal` 计数前后不变、不稀释 live），整段在 Worker 内一次读池、多配置×多 asOf 切片，共享同一份 `computeFacts` + `buildSignalJournalReview` 口径零漂移，Worker-only 如实失败。② **冻结批次口径体检**：纯函数按 `capturedAt`（数据快照写入时刻）分段，**只给数据质量提示**（条数/到期/pending/invalid/冻结价偏差/live·replay 构成/asOf 覆盖 + 建议重拉数据等 flags），**绝不产出超额/胜率/结论/排名、绝不改动记分卡任何收益数字**，零 IO 挂在 `buildSignalJournalReview` 返回体上，服务层/IPC/Worker 全部零改动。真实库 66 项断言全过（真起 Worker 跑通 `configComparison`、不落库 `26 = 26`） |
| **个股详情** | K 线 + 信号标记 + **多周期趋势评估**（v0.9.22，短/中/长周期技术状态 + 共振度 + 支撑压力/赔率 + 小白守护红旗 + 条件情景，**评估非预测**）+ **筹码分布**（v0.9.21，本地 K 线估算的成本峰/获利盘/90%成本区间，ECharts 横向筹码图）+ **龙虎榜**（v0.9.21，东方财富上榜记录与买卖席位 TOP5，可展开/刷新） |

### 诚实性铁律（贯穿全项目）
- **无未来函数**：回测 T+1 次日成交、信号仅依赖截至当日的 K 线；实时板块涨幅**只用于实时选股**，绝不进回测；`asOf` 历史回看时禁用板块真值注入（v0.9.24 修复）。
- **数据不伪造**：源没有的字段留空并如实暴露覆盖率，不估算。
- **不虚构模块**：`fund`（资金流）无真实数据源，维持价格派生代理值并显式标注，不假装是主力净流入。
- **筹码分布是估算**：本地无逐笔成交/流通股本，筹码分布用「三角分布摊派 + 换手率代理衰减」的成本密集区估算，UI 明示口径，不当作交易所真实持仓分布。
- **龙虎榜失败如实报**：龙虎榜取数失败（网络/接口变更）显示错误原因而非伪造席位；未上榜是正常结果，与故障区分。
- **趋势评估≠走势预测**：多周期模块只评估「截至最新 K 线的短期/中期/长期技术状态 + 风险收益比」，**明确宣称短期价格不可确定性预测**；每个结论附「依据」，并原样展示免责声明。赔率高只代表上方空间大，不代表划算，UI 结合趋势与风险等级提示。
- **回测成交真实**（v0.9.24）：涨停封板不买入（记 `unfillableBuys`）、跌停封死顺延卖出（记 `blockedSells`），结果页原样披露；修复前存在当日买当日卖与僵尸成交，修复后收益会下降——这是挤掉虚高后的正确方向。
- **样本外检验≠策略有效**（v0.9.25）：策略参数固定、没有训练段，检验本质是「滚动稳定性 + 基准对比」，不是教科书意义的训练→测试 walk-forward；窗口数少时 t 统计量功效很低。真实库实证 `maBullish` 样本外 **-71.22%**、同期等权 **+11.18%**、随机选股 -62.60%，6 窗仅 1 窗跑赢（t=-1.25）——软件如实揭短，不粉饰策略。
- **热力图≠最优参数推荐**（v0.9.26）：全样本网格搜索出的「最优格」天然乐观（数据窥探偏差）。本工具的价值是识别**孤立尖峰**（邻域差、单点突出＝过拟合警讯）与**稳定平台**（好参数连成片＝对参数不敏感），绝不给你一组「能赚钱的参数」。真实库实测 `maBullish` 在 3×3 网格中 0 格盈利，直接判定策略在这段行情失效。
- **健康度总览≠可用性认证**（v0.9.27）：三条铁律——① 关键检验没跑过就是「证据不足」，**不把「没报错」当合格**；② 历史 alpha 或参数稳健性任一亮红灯即一票否决；③ **永不输出「可以用 / 建议买入 / 能赚钱」**，最乐观档只叫「未见明显红线」，并明说历史通过 ≠ 未来能复制。今日技术横截面只作参考、不参与绿灯。工具结论快照如实标注所针对的策略名，不冒充全策略结论。真实库端到端实证（60 只池 / 6 窗 / 3×3 网格）：样本外 **-40.9%** vs 等权 **+8.9%**（t=-2.61 显著跑输）、9 格全亏 → 结论「不建议依赖」。
- **信号复盘≠历史业绩 / 不是买入依据**（v0.9.28）：五条铁律——① 只统计**已发生**的价格变化，绝不预测未来；② 结论档位不设「可用 / 推荐 / 能赚钱」，最乐观档 `positive-history` 也明说不等于未来；③ **pending（未到期）与 invalid（数据缺失）单列、不进统计**，绝不悄悄剔除美化胜率；④ `live` 与 `replay` 分开标注，replay 是事后重建、含幸存者/固定参数偏差，**不能冒充「软件当年真的推荐过」**；⑤ 不含佣金/印花税/滑点、不模拟 T+1 与涨跌停，**不是可交易收益，实盘只会更差**。收益一律以库内真实收盘为准（冻结价只用于核对偏差），个股与等权基准共用全市场统一终点交易日。真实库抽样核验：起止价口径与逐日等权复合口径在 20 日窗口上相差 < 0.6 个百分点。
- **分组归因≠排行榜 / 自动冻结≠自动下单**（v0.9.29）：三条铁律——① 分组**按固定自然序**排列（策略名字典序 / 评分档低→高 / live→replay），刻意不按超额或胜率排序，代码里没有任何 `best/rank/recommended` 字段，方法说明明写「不产出最优组」；② 分组后样本更薄、反复比较多维度会放大假差异（多重比较），每组样本 <30 一律「证据不足」，即便某组出现统计显著正超额也**不能据此挑策略/挑评分档/挑来源下单**，免责声明原样展示；③ 自动冻结**默认关闭**、需用户显式知情开启，只在「应用运行 + 定时任务启用 + 到点触发」三条件同时满足时用同一份真实结果幂等留痕（UNIQUE 保证同日重复不灌水），非交易日/未触发/应用没开都不伪造、不补记录，状态条「累计」是本次启动内存态、重启清零并如实标注。真实库端到端 70 项断言全过。
- **滚动记分卡≠净值曲线 / 口径对比≠挑来源**（v0.9.30）：四条铁律——① 各批次彼此独立、按 asOf 时间升序，**刻意不累加成净值 / 累计收益曲线**（连成线最易被误读成「策略一直在赚钱」），结构里没有任何 `equityCurve / cumulative / nav` 字段；② 早 / 晚两段对比用「批次等权」均值、只作**事后描述**，不做显著性检验、不给「软件可信度变好 / 变差」的方向性外推或评级，样本不足门槛的批次标 `sufficient=false` 不下结论；③ 记分卡上方的总「平均超额」是 live 与 replay **混合**算的，本节用真实占比数字点破稀释风险，明确只有 live 是软件当时真实给出的可证伪记录、replay 是事后重建含幸存者 / 固定参数偏差，两类**绝不直接比高低**；④ 两个能力都是零 IO 纯函数挂在 `buildSignalJournalReview` 返回体上，**不改任何落库、不改 IPC 契约**，收益口径与记分卡完全一致。真实库端到端 91 项断言全过（4 基准日 / 20 条到期样本：early -5.49% → late +8.64%，delta +14.13pct，恰好印证批次波动大、不可外推）。
- **窗口敏感度≠最优持有期 / CSV≠业绩凭证**（v0.9.31）：五条铁律——① 5 个窗口用的是**同一批冻结信号**、不是 5 次独立验证，按 horizon 升序固定输出、绝不按超额排序，返回体里没有任何 `bestHorizon / optimal / rank / recommended` 字段，文案明写「只挑一个跑赢的窗口宣称策略有效就是选择性呈现(p-hacking)」；② **保守一票否决**：任一窗口到期样本 <30 条，整体即「证据不足」，不下「一致 / 漂移」的方向性结论；即便 5 窗口结论一致，也只叫「各窗口结论一致 · 仍不等于未来」，绝不给绿灯；③ 窗口越长未到期(pending)通常越多，不同窗口样本数本就不同，横向只作稳定性描述、不能据此挑窗口下单；④ CSV 导出**自带完整口径与免责**（notes / method / disclaimer 与三个区块 caveat 原样写入），绝不产出一张「只有收益数字、没有免责」的裸表；防 CSV 公式注入，收益为原始小数、不预乘 100，仅本地写盘不联网；⑤ 两个能力都不改动任何冻结记录，CSV 由零 IO 纯函数生成、窗口敏感度复用同一复盘纯函数，收益口径与记分卡完全一致。真实库端到端 85 项断言全过（5 窗口平均超额 0.45% / 0.95% / 2.80% / 1.81% / 17.69%，差异巨大恰好坐实不可挑窗口）。
- **下放 Worker≠另写一套口径 / 全窗口 CSV≠业绩汇总**（v0.9.32）：四条铁律——① 把窗口敏感度查库搬进后台线程只为**不阻塞界面**，绝不为了「跑在 Worker 里」另写简化 SQL 或简化算法：`strategy/journalSql.ts` 定义 6 条复盘 SQL 单一真源、`strategy/journalFacts.ts` 定义共享查库编排，主进程 / Worker(better-sqlite3) / 验证脚本(node:sqlite) **同一份 SQL + 同一个 `buildSignalJournalReview`**，两个独立 sqlite 句柄跑同一编排逐字段 JSON 完全一致（真实库 81 项断言全过，含与 `computeReview(20)` 的 reviewed/超额/胜率/t/verdict 逐项相等）；② Worker 不可用/失败/超时一律退化主进程同步算（同一份共享编排），`computeVia=worker / main-fallback` 与耗时**如实标注**，绝不静默改口径、绝不假装秒出，纯函数不产出这两个字段（仅服务层附加）；③ 导出全部窗口 CSV 自带元信息 + 一致性观察 + 醒目提醒 + 汇总口径 + 免责 + 逐窗口 10 列指标，文件脱离 UI 仍不会被断章取义，防公式注入、收益原始小数、仅本地写盘不联网，**绝不产出只有超额数字没有免责的裸表**；④ 下放 Worker 与导出都不改动任何冻结记录、不改口径、不构成投资建议、不预测未来走势；窗口结果为空也如实写文件（rows=0），不伪造。
- **一键回补≠真实记录 / 进度≠中间结果**（v0.9.33）：五条铁律——① 回补是**按当前策略配置对已发生行情的事后回放**，落库 `source` 在服务层 `replayAndFreeze` 里**写死为 `replay`**，代码层面没有任何把它写成 `live` 的入口（live 只由 `freezeFromResult` 从「屏幕上那批真实结果」产生）；返回体与 UI 明说「不是软件当时真的推荐过，不是真实 track record，不能冒充业绩，更不能当买入依据」，用源码级断言锁死；② 回补取**连续最近 N 个交易日**，越靠近今天越可能未到期，如实给出 `expiryNote`（20 日窗口下末尾 20 日的基准日全部 pending、单列不计入统计），**绝不为让数字好看而剔除**；③ 回补会抬高 replay 占比、稀释真实 live 记录，`dilutionWarning` 直接指引「想看软件真实给过什么，请切仅 live」，呼应 v0.9.30 口径对比；④ 逐窗口进度**只带 `done/total/horizon`**，绝不中途泄露某窗口的超额 / 胜率 / verdict —— 那会诱导看到某个好看窗口就急着下单（p-hacking），完整结果只在全部窗口算完后一次性给出，且断言锁死进度对象只有三个 key；⑤ 两条计算通道（Worker / 主进程退化）透传同一个共享编排回调、`via` 如实标注，导出 CSV 不传回调、不误触发进度；全部功能不预测未来、不构成投资建议、不改动任何冻结记录的收益口径。真实库 69 项断言全过（真起 Worker 3 条 progress + 1 条 ok、回补幂等 15/0 → 0/15、最近 5 日全部 pending）。
- **配置对比≠调参优化器 / 批次体检≠收益对比**（v0.9.34）：六条铁律——① 配置对比对**同一批历史交易日**回放，IPC 契约**不接受 `configs`，用户不能自由调参**（三组配置由服务层硬编码：当前 / 全默认 / 单策略基线），产品形态上就不给「参数旋钮」；按输入序输出、绝不按超额重排，返回体无任何 `bestConfig / optimal / rank / recommended / winner` 字段，caveat 点破「在同一批已发生行情上挑最高超额配置 = 数据窥探(p-hacking) / 参数过拟合、样本外几乎必然失效；结论随配置漂移恰恰说明记分卡对参数敏感、不能当稳定证据」；② 恒标 `replay`（`source` 类型 + 文案双重锁死）、**纯内存不落库**：信号只在内存里参与复盘，`signal_journal` 计数前后不变（真实库 `26 = 26` 断言），绝不稀释真实 live 记录；③ 保守一致性三态 `insufficient`（任一组样本 <30 条一票否决）/ `drifting` / `consistent`（标签仍写「不等于未来能复制」、绝不给绿灯）；④ 整段在 Worker 内一次读池、多配置×多 asOf 切片，三组各自独立策略实例（防 `setConfig` 串味）、共用同一份 `computeFacts`（含跨组共享 FactCaches）+ 同一个 `buildSignalJournalReview`，口径与主记分卡零漂移；Worker-only、失败/超时如实报错、绝不伪造样本；⑤ 冻结批次口径体检按 `capturedAt` 分段，**只给数据质量提示**（条数 / 到期 / pending / invalid / 冻结价偏差 / live·replay 构成 / asOf 覆盖 + 建议重拉数据等 flags），**绝不产出超额 / 胜率 / 结论 / 排名、绝不改动记分卡任何一个收益数字**，零 IO 挂在返回体上、服务层 / IPC / Worker 全部零改动；⑥ 两个能力全部事后统计、不预测未来、不构成投资建议。真实库 66 项断言全过（真起 Worker 跑通 `configComparison`、固定序 + 一票否决、批次体检无任何收益字段）。
- **预测≠预言 / 推荐≠买入指令 / 候选≠收益排名**（v0.9.38）：主子明确要求「有预测、有推荐」，本版正面落地，但用专业量化经得起实盘检验的形态：预测是**基于样本外历史统计的条件期望估计**（给点估计、P25–P75 区间、胜率、置信度分级、样本内外衰减、可回溯校准），绝不写成「明天涨到几块 / 保证盈利」；推荐是**按主子自定义规则筛出的候选池**，排序只是规则命中程度，不是收益排名、不是买入优先级。**唯一不做的，是把不确定性包装成保证上涨的假承诺**——这对真金白银没好处。扩展数据（解禁/指数/市值）失败如实回传、绝不伪造；「未核验 ≠ 无风险」；市值快照存在时点错配，绝不用于历史分组收益。
- **界面专业≠结论可靠**（v0.9.37）：UI 重构只改善「信息架构与视觉表达」，**不改变任何策略算法、评分口径、数据范围或诚实边界**。侧栏分组只是功能入口归类，不代表「按此顺序操作就能赚钱」；顶栏数据源/数据日期/结果版本芯片接真实字段，**演示数据会显性标红提示**，绝不把 mock 数据伪装成真实行情；「非投资建议」角标常驻顶栏。无论界面多专业，本软件仍是技术形态诊断工具，不预测未来、不输出买卖建议、不构成投资建议。
- **数据覆盖声明≠风险已排除 / 月度漂移≠择时信号 / CSV 导出≠推荐清单**（v0.9.36）：三条新铁律——① 体检里「本地无解禁日历 / 无指数序列」只作 `coverage:true` 的 **info 级声明**，明确「未核验 ≠ 无风险，请自行到交易所 / 行情软件核对」，绝不编造解禁日或指数点位冒充已算出的风险；新增的跳空 / 高点 / 涨停频率均只用本地日 K 可验证字段，只陈述事实不推断涨跌。② 历史对照自然月分组是**事后看分布漂移**，月度差异混合市场风格与行情阶段，不能归因于策略、更不是「按某月买」的择时信号，恒为 replay 事后重建。③ 导出的 CSV 文件会脱离 UI 被转发，因此**服务层重算后写盘**（前端传来的结果对象不被信任，防篡改免责）、自带完整免责与口径、复用 `csvCell` 防公式注入（文本以 `=+-@tab CR` 开头前置单引号）、数字用原始小数便于复核；导出的不是「买入清单」。真实库 55 项断言全过；仍不预测、不构成投资建议。
- **参数合理≠能选出会涨的股票 / 入场体检≠买入建议**（v0.9.35）：五条铁律——① 参数治理只保证「**定义自洽、口径统一、没有无效旋钮**」，默认值来自常见经验值而**非最优解**；历史已证同一批行情上调参看着更准＝数据窥探/过拟合，样本外几乎必然失效，v0.9.34 的配置对比正是用来观察「结论会不会随配置漂移」而非挑最优。② 评分量纲统一为 7 因子形态完备度（0-100），是**技术形态打分**不是收益率/胜率/买入信号；移除了海龟「涨幅×200」与均线策略手写加分两种异质量纲。③ 入场体检输出的字段被类型层禁止出现 `signal/recommend/shouldBuy/suitable/verdict/rank/targetPrice`；风险红线只列 ST、流动性、波动、乖离、一字板不可成交、数据不足等**本地可验证事实**，不做未来推断；止损/仓位/持有天数由用户自设，软件只算「若触发最大亏损占资金多少」，不保证止损能成交。④ 历史同类样本对照复用主记分卡 `computeReview` 口径，样本内/外按 asOf 时间顺序切分并**明说不是真独立样本外**，附幸存者偏差、不含费用、T+1 不可成交、replay≠真实推荐的 caveats；样本少于 30 不暗示「够用了」。⑤ 全链路不预测未来、不构成投资建议；**没有任何功能能选出「真正适合入场」的股票**——入场是否合适取决于买入之后的价格，属于未来，任何声称能做到的都是误导。真实库 129 项断言全过（含体检不含买卖字段、asOf 截断无未来函数、真实个股 sh.600814 体检完备度 53/风险 1 条）。
- **共振排行≠买入推荐**（v0.9.23）：批量榜的排序分对「下跌途中高赔率」「ST/*ST 涨跌停与退市结构」做了显式降权（验证时确实发现偏空票靠高赔率霸榜，已用方向权重 0.3 修正）；风险分只覆盖波动/追高/暴涨暴跌，**不含基本面**。榜单默认偏多优先，偏空结果可切换查看作规避名单；任何排名都不代表未来涨跌。

## 目录结构

```
quantpilot/
├── src/
│   ├── main/                # Electron 主进程（Node/TS）
│   │   ├── ipc-router/      # 类型安全 IPC 统一注册（禁止裸 ipcMain.on）
│   │   ├── workers/         # strategyWorker(worker_threads 计算线程) + protocol(通信协议)
│   │   ├── services/        # dataService(含 journalQuery 句柄暴露) / strategyService / schedulerService(定时选股+收盘自动冻结) / computeService(Worker调度+可选进度回调) / sectorService(板块) / billboardService(龙虎榜·东财) / resonanceService(共振排行·缓存) / walkForwardService(样本外检验·缓存) / paramRobustnessService(热力图·缓存) / strategyHealthService(健康度·只读缓存汇总) / signalJournalService(信号日志·冻结/重放/v0.9.33 一键回补[诊断入口]/v0.9.34 配置快照对比[三组预设·纯内存不落库]/复盘/自动冻结/状态/窗口敏感度[Worker优先+主进程退化+逐窗口进度]/CSV/全窗口CSV)
│   │   └── main.ts
│   ├── preload/             # contextBridge 暴露 quantApi
│   ├── renderer/            # Vue3 渲染进程
│   │   └── src/
│   │       ├── views/       # Dashboard / Market(A股行情) / LimitUp(涨停池) / Sentiment(市场情绪) / Sectors(板块) / ResonanceRank(共振排行) / Watchlist(我的自选) / StrategyConfig(v0.9.35 参数治理：只渲染生效参数+帮助图标+百分比/亿元显示+实时校验+诚实护栏) / Backtest / WalkForward(样本外检验) / ParamRobustness(参数稳健性) / StrategyHealth(健康度总览) / SignalJournal(信号日志与事后复盘·含滚动记分卡 / 口径对比 / 窗口敏感度[计算通道标注+逐窗口进度] / CSV 导出 / 全窗口 CSV 导出 / v0.9.33 一键回补[诊断入口] / v0.9.34 配置快照对比[三组预设] + 冻结批次口径体检[纯数据质量提示]) / EntryCheck(v0.9.35 入场前体检 + 历史同类样本对照·非买卖建议；v0.9.36 增加数据覆盖声明分区 + 自然月分布表 + 两处本地 CSV 导出按钮) / DecisionSupport(v0.9.38 概率化前瞻+规则化候选+分组漂移+批量CSV·非买入指令) / StockDetail / Settings / About
│   │       ├── App.vue      # v0.9.37 UI 重构（v0.9.38 扩为 7 组）：左侧分组折叠侧栏 + 顶部面包屑/真实状态芯片 + 内容区；关于页仍 fullscreen 独占
│   │       ├── style.css    # v0.9.37 深色专业终端设计系统：四级背景/三级文字 token、涨红跌绿、等宽数字、细滚动条、focus-visible、qp-* 组件类
│   │       ├── config/navigation.ts # v0.9.38 导航信息架构单一真源：17 项归 7 组（新增「决策支持」），groupOf/activeItemOf 处理动态路由
│   │       ├── components/  # AppIcon(零依赖线性 SVG 图标集) / SignalTag / StockCard / KLineChart / ScoreRadar / EquityChart / ChipChart(筹码峰) / BillboardPanel(龙虎榜) / TrendPanel(多周期趋势)
│   │       ├── utils/       # market.ts（行情表纯函数：涨跌配色/格式化/排序/统计，可离线单测）
│   │       ├── stores/      # Pinia
│   │       ├── api/         # 类型安全 quantApi 封装
│   │       └── routers/
│   └── shared/              # 主/渲染进程共享（禁止 any）
│       ├── types/           # stock / signal / strategy / backtest / ipc / scheduler / entryCheck / decision / signalJournal
│       ├── reportCore.ts    # 回测报告分析维度（纯函数，主/渲染进程共用）
│       └── constants/       # channels / strategies(STRATEGY_LABELS 全名 + STRATEGY_SHORT 中文短名)
├── strategy/                # 策略引擎（与 Electron 解耦，可独立 Node 运行）
│   ├── StrategyBase.ts      # 抽象基类：generateSignal + score + backtest
│   ├── indicators.ts        # MA/EMA/高点/低点/DMI(±DI,ADX)/量比/涨跌停/重采样
│   ├── scoring.ts           # 7 因子评分分解（板块轴支持真实板块涨幅注入）
│   ├── backtest.ts          # 通用回测器（T+1/手续费/滑点/止损/止盈，无未来函数）
│   ├── limitup.ts           # 涨停池（连板/N天M板，严格涨跌停口径）
│   ├── sentiment.ts         # 市场情绪看板（涨跌停/连板/情绪温度）
│   ├── chip.ts              # 筹码分布估算（v0.9.21：三角分布+换手衰减，纯 TS 可单测）
│   ├── trend.ts             # 多周期趋势评估（v0.9.22：短/中/长技术状态+共振+赔率+小白守护，评估非预测）
│   ├── resonance.ts         # 全市场共振排行（v0.9.23：Worker 流式扫 5000+ 只，风险/赔率/方向加权，非预测）
│   ├── walkForward.ts       # 样本外检验（v0.9.25：滚动窗口 + 等权/随机双基准 + t 统计量，seeded 可复现）
│   ├── paramRobustness.ts   # 参数稳健性热力图（v0.9.26：双参数网格 + 过拟合诊断，复用一次读池）
│   ├── health.ts            # 策略健康度聚合（v0.9.27：纯函数，只读缓存汇总 + 一票否决，永不给「可以用」绿灯）
│   ├── journalSql.ts        # v0.9.32 复盘 SQL 单一真源（6 条常量，主进程/Worker/验证脚本共用，杜绝口径漂移）
│   ├── journalFacts.ts      # v0.9.32 共享查库编排（最小 JournalQuery 接口 + computeFacts/computeReview/computeWindowSensitivity；零 electron 依赖，主进程退化与 Worker 主路径同一入口）；v0.9.33 加可选 onProgress 逐窗口进度（只带 done/total/horizon，不传时行为不变）
│   ├── journalReview.ts     # 信号日志事后复盘纯统计（v0.9.28 记分卡；v0.9.29 buildAttribution 分组归因；v0.9.30 滚动/口径对比；v0.9.31 buildWindowSensitivity 窗口长度敏感度：固定升序/一票否决/无最优窗口；v0.9.34 buildVintageCheck 冻结批次口径体检[按 capturedAt 分段·只给数据质量提示·绝不产收益字段]。零 IO 可单测、非净值曲线、非外推）
│   ├── journalConfigCompare.ts  # v0.9.34 配置快照对比纯函数（buildConfigComparison 固定输入序/一票否决/无最佳配置字段/恒 replay；buildMemoryEntries 信号→纯内存 JournalEntry 防未来函数、绝不落库。零 IO 可单测）
│   ├── entryCheck.ts        # v0.9.35 入场前体检纯函数：7因子形态完备度 + 可验证风险红线 + 用户自设计划的最大亏损占比。类型层禁买卖建议字段、零 IO、asOf 截断无未来函数；v0.9.36 增 3 项本地可算风险（跳空/20日高点/涨停频率）+ 2 项 coverage 数据覆盖声明（解禁/指数，本地无数据不伪造）
│   ├── historyComparison.ts # v0.9.35 历史同类样本对照纯函数：按 asOf 时间顺序分样本内/外，给分布与偏差披露，复用 computeReview 口径不另算收益；v0.9.36 增 monthlyCohorts 自然月分组（恒 replay、非择时）
│   ├── entryCsv.ts          # v0.9.36 体检/历史对照本地 CSV 渲染纯函数；v0.9.38 扩为六类（增批量体检/候选清单/前瞻/分组漂移）：复用 csvCell 防公式注入、自带完整口径与免责、数字用原始小数，零 IO
│   ├── extData.ts           # v0.9.38 东财真实扩展数据解析+未来函数审查纯函数：解禁/指数日K/市值三类解析（兼容 f20f21 与 f116f117）、upcomingUnlocks 事前日历仅提示、truncateIndexBars 严格 asOf 截断、capTier 规模档、auditNoLookAhead。零 IO 可单测
│   ├── forecast.ts          # v0.9.38 概率化前瞻纯函数：只用样本外段给条件期望/胜率/P25–P75/置信度分级、样本内→外衰减、可回溯校准结构。类型禁 targetPrice/guaranteed/shouldBuy；零 IO
│   ├── screening.ts         # v0.9.38 规则化候选清单纯函数：按主子自定义规则过滤/排序/TopN，每项带入选依据、风险条数、按计划最大亏损。rank 只是清单序号、非买入优先级；零 IO
│   ├── drift.ts             # v0.9.38 行业/规模分组漂移纯函数：基于 review.rows 逐行 code+excess，capTierOf(code,asOf) 用信号发生日成交额分位代理（零前视）。恒标 replay、非择时；零 IO
│   ├── strategyParamRules.ts(v0.9.35, src/shared/) # 参数校验与死参数清理：范围/0值/交叉约束 + sanitize，前后端共用、零 IO
│   ├── journalCsv.ts        # 本地 CSV 导出纯函数（v0.9.31 csvCell 防注入 + buildJournalCsv 记分卡/明细；v0.9.32 buildWindowSensitivityCsv 全窗口结果自带口径与免责，零 IO 可单测）
│   ├── sentiment.ts         # 市场情绪（情绪温度/涨跌家数/连板分布，纯本地算）
│   ├── xlsx.ts              # 零依赖 xlsx 生成器（手写 ZIP+XML，供回测导出）
│   ├── MaBullish.ts         # 均线多头 + 量能确认
│   ├── TrendFollower.ts     # 策略A 趋势选股（多周期共振）
│   ├── LimitUpReversal.ts   # 策略B 断板反包
│   ├── NShapeReversal.ts    # 策略C N字反包
│   ├── TurtleBreakout.ts    # 策略D 海龟突破（20日新高+亿级成交+阳线）
│   ├── MaVolume.ts          # 策略E 均线放量突破
│   ├── UptrendLimitDown.ts  # 策略F 上升跌停反包
│   ├── registry.ts          # 策略注册表（统一返回全部策略实例）
│   ├── report.ts            # 回测报告（JSON + HTML；分析维度已抽到 shared/reportCore）
│   ├── mockData.ts          # 可复现合成数据（离线兜底，含拟真公司名池）
│   └── dbPool.ts            # Worker 直连 SQLite 流式取池（免结构化克隆整池）
├── python/
│   ├── baostock_fetcher.py  # [dev 仅保留] 旧 Python/baostock 实验引擎；安装包已不再附带，默认走 Node 内置源
│   └── requirements.txt
├── docs/
│   └── USER_GUIDE.md        # 用户使用文档（面向最终用户）
├── data/
│   ├── *.db                 # SQLite 行情库（运行时生成）
│   ├── reports/             # 回测报告（JSON + HTML，phase2-demo 产出）
│   └── preview/             # 零依赖 Dashboard 视觉预览
├── tsconfig.worker.json     # Worker 线程单独编译配置（→ dist-electron/）
└── electron-builder.yml     # 打包配置（asar/asarUnpack/extraResources/nsis/dmg）
```

## 快速开始

```bash
# 1. 安装依赖（需要 Node 18+；本机无 pnpm 用 npm 亦可）
npm install          # 或 pnpm install

# 2. 开发模式（自动先编译 Worker → Vite 热更新 + Electron）
npm run dev

# 3. 仅验证策略引擎与数据链路（无需 Electron/Python）
npm run strategy:demo

# 3b. 阶段二：6 大策略信号 + 全策略回测对比报告（产出 data/reports/）
npm run strategy:phase2

# 3c. 阶段四：Worker 线程集成测试（选股+回测双链路，真实 spawn 线程）
npm run verify:worker

# 4. 类型检查（strict）
npm run typecheck

# 5. 打包（Windows nsis / macOS dmg；产物在 release/）
npm run dist          # 全平台
npm run dist:win      # 仅 Windows：release/QuantPilot-Setup-0.9.9.exe
```

## 数据源说明

- **默认 Node 内置源（v0.9.4 起弃用 Python/baostock 主链路）**：`pullRunner.ts` 的 `runNodePath()` 经腾讯财经 `proxy.finance.qq.com` 前复权日 K 接口拉取全市场约 5400 只（沪深主板/创业板/科创板，不含北交所）写入 SQLite，**无需本机安装 Python**。安装包已不再附带 Python 数据桥（`electron-builder.yml` 的 `extraResources.python` 已删除），Python/baostock 仅作为 dev 实验引擎（`meta.pullEngine='python'`）保留在源码层，切到该引擎时设置页会如实提示「安装包未附带 Python 数据桥」。
- **三层 Provider 选源**：`MarketDataProvider` + 注册表 + 熔断（Breaker），按 `Capability='universe'|'snapshot'|'dailyBars'` 各自选源；`dailyBars` 层**锁死腾讯 qfq**（`LOCKED={dailyBars:'tencent'}`，非法切换直接 throw），用户偏好 `preferred` 持久化到 `meta.providerPref.<cap>`，某层熔断时自动回退次源。
- **写入语义（诚实、只续不重灌）**：`date < 库内最后一根` 跳过；`==` 执行 UPSERT（`amount` 用 `CASE WHEN daily.amount>0 THEN daily.amount ELSE excluded.amount` 保真）；`>` 才 INSERT；成交额缺口**如实暴露**（`meta.amountCoverage`），绝不 `volume×close` 估算；个别 `no-data`（如大比例除权股）单列统计、不重试、不计失败。
- **已知口径偏差名单** `meta.knownAdjustBias`（4 条：3 条 `preClose` 未复权已修复 + 1 条 `missing-qfq` 已证伪留档）：`adjustBias.ts` 顶层不依赖 electron，解析失败降级为空名单；设置页黄框如实列出并注明「留档，非实时检测结果」。
- **状态诚实标注**：`meta.dataSource` 区分「演示数据 / 真实行情」，状态条与 `DbStatus`（`provider/adjust/amountCoverage/engine`）显式可见，杜绝 mock 冒充真实更新时间或覆盖真实库。
- **设置页「数据源」区块**：三层卡片（日 K 显示「已锁死 · 接口固定 · 腾讯财经 · 前复权 qfq」）+ 状态灯（正常/熔断/探测中/需装依赖）+ 下拉选源 + 拉取引擎两按钮 + 底部成交额覆盖率，全部经 `data:sourceConfig` / `data:setSourcePreference` / `data:setPullEngine` 三通道驱动。
## 架构要点

1. **类型安全 IPC**：`shared/types/ipc.ts` 定义 `IpcRequestMap/IpcResponseMap`，`ipc-router` 用泛型强制 handler 签名，preload 暴露 `window.quantApi.invoke<C>(...)`，**全程禁止 any、禁止裸 `ipcMain.on`**。
2. **策略引擎与 Electron 解耦**：`strategy/` 纯 TS、只吃 `DailyBar[]`，可在 Node 用 `tsx` 直接回测，是阶段一验证数据链路的关键。
3. **零未来函数**：回测时仅把 `date <= 当日` 的 K 线喂给 `generateSignal`，信号与执行分离（T+1 次日开盘成交）。
4. **渲染进程不碰 Node**：所有系统/DB 访问经 preload + IPC。
5. **单向事件推送**：长时间拉取经 `IPC_EVENT.PULL_PROGRESS`（`data:pullProgress`）实时推进度到所有窗口，前端进度条即时刷新。

## 阶段一验证结果（strategy:demo）

- 信号生成：强趋势样本命中均线多头信号（评分 91 / 93），非趋势样本正确过滤。
- 回测：44 笔交易，胜率 100%，期末 21.4 万（10 万起始），最大回撤 0.08%，夏普 13.28（合成数据理想化，仅验证链路）。

## 阶段二交付说明（strategy:phase2）

**6 大策略全部落地**（均继承 `StrategyBase`，实现 `generateSignal` + `score`，禁止未来函数）：

| 策略       | 文件                    | 核心触发条件                                                                  |
| -------- | --------------------- | ----------------------------------------------------------------------- |
| A 趋势选股   | `TrendFollower.ts`    | 均线多头+方向；量能确认；DMI(+DI>-DI 且 ADX>25)；日/周/月多周期共振                           |
| B 断板反包   | `LimitUpReversal.ts`  | 真涨停非一字、5 日仅一板、量能>前日 1.2 倍、振幅>3%；回调守 95% 开盘价且回撤≤5%；站 MA20 向上；首板后 2-5 日反包 |
| C N字反包   | `NShapeReversal.ts`   | 涨停激活股性；调整≤3 日、幅度小；均线多头；回踩 MA5 低吸 / 反包涨停打板                               |
| D 海龟突破   | `TurtleBreakout.ts`   | 20 日新高 + 成交额过亿 + 阳线防诱多；按涨幅降序输出                                          |
| E 均线放量突破 | `MaVolume.ts`         | 均线多头且全向上 + 量能≥MA5×1.5 + 站上 MA20                                         |
| F 上升跌停反包 | `UptrendLimitDown.ts` | MA20 向上的上升趋势中现跌停，次日反包收复（阳线站回 MA20）                                      |

**回测引擎增强**：在原有 T+1 / 手续费 / 滑点 / 止损基础上，新增**止盈（takeProfitPct）**；并将持仓周期改为由回测选项权威控制（`options.holdDays`）。修复一个关键资金结算 bug——个股数据末根强制平仓（`endOfData`），避免持仓在个股无数据的后续日期被权益曲线静默丢弃。

**7 因子动态评分**：`scoring.ts` 输出 趋势/量能/资金/板块/形态/波动/相对强度 七维分解，作为信号 `breakdown` 字段（前端雷达图数据源），综合评分加权汇总。注：资金流向与板块热度为代理值（mock 无真实主力净流入/行业指数），接入真实行情后替换 proxy 即可。

**回测报告（JSON + 可视化）**：`report.ts` 生成

- `data/reports/<strategyId>.json` —— 完整回测结果（净值/成交/指标）
- `data/reports/<strategyId>.html` —— 自包含 HTML（内嵌 SVG 净值曲线 + 回撤水下图 + 买卖点标记 + 成交明细表，无外部依赖，离线可看）
- `data/reports/comparison.html` —— 6 策略横向对比表

**阶段二验证结果**（合成场景数据，10 万起始，手续费 0.03%/滑点 0.1%/止损 7%/T+1）：

| 策略       | 信号 | 交易 | 胜率   | 回撤    | 夏普    | 期末     |
| -------- | -- | -- | ---- | ----- | ----- | ------ |
| 趋势选股 A   | 2  | 47 | 100% | 0.55% | 11.63 | 27.1 万 |
| 断板反包 B   | 2  | 10 | 100% | 0.00% | 4.39  | 10.8 万 |
| N字反包 C   | 1  | 17 | 100% | 0.88% | 1.94  | 13.8 万 |
| 海龟突破 D   | 1  | 7  | 100% | 0.03% | 5.23  | 12.2 万 |
| 均线放量 E   | 2  | 71 | 100% | 0.23% | 15.03 | 39.6 万 |
| 上升跌停反包 F | 1  | 4  | 100% | 0.00% | 3.85  | 10.8 万 |

> 胜率/盈亏比均为理想化（合成数据每笔信号后均设计为正向运动），仅用于验证策略逻辑正确性与链路无未来函数；接入真实行情后指标将呈现真实分布。

## 已知限制（截至阶段二）

- 前端 Dashboard 仍只读 `MaBullish` 占位；阶段二新增的 6 策略尚未在 Vue 前端可视化（阶段三填充策略配置/回测面板/个股详情 + 雷达图）。
- 资金流向、板块热度因子为代理值，需真实数据接入后替换。
- 多标的资金分配仍为单仓顺序（一次一笔），组合层资金曲线在阶段三/四细化。
- Electron 完整构建需在具备网络/Python 的宿主机 `npm install && npm run dev` 验证（沙箱无法联网装包，运行期验证在用户机完成）。

---

## 阶段三交付说明（前端界面 + 集成）

**全部 5 个页面 + 类型安全 IPC 集成完成**，Electron 主进程 / IPC / 渲染进程三层贯通。

### 新增/改造文件

| 层    | 文件                                                            | 说明                                                         |
| ---- | ------------------------------------------------------------- | ---------------------------------------------------------- |
| 共享类型 | `shared/types/scheduler.ts`                                   | `SchedulerConfig` 定时任务配置                                   |
| 共享类型 | `shared/types/{stock,signal}.ts`                              | 新增 `StockDetail` / `SignalMark`                            |
| 共享类型 | `shared/types/ipc.ts`                                         | 新增 3 通道：`stock:detail` / `scheduler:get` / `scheduler:set` |
| 主进程  | `main/services/schedulerService.ts`                           | 每日定时选股 → electron 通知 + 飞书 webhook 推送                       |
| 主进程  | `main/services/strategyService.ts`                            | 新增 `getStockDetail`（近 240 根 K 线 + 全策略信号标记）                 |
| 主进程  | `main/ipc-router/index.ts`                                    | 注册 3 个新 handler（仍走唯一注册入口）                                  |
| 主进程  | `main/main.ts`                                                | app ready 后 `schedulerService.start()`                     |
| 图表   | `renderer/components/chartOptions.ts`                         | ECharts option 纯函数（K线/雷达/净值）                               |
| 图表   | `renderer/components/{KLineChart,ScoreRadar,EquityChart}.vue` | 三个 ECharts 组件（init/setOption/resize/dispose 防泄漏）           |
| 页面   | `renderer/views/Dashboard.vue`                                | TOP20 卡片网格（评分降序、信号标签、迷你雷达、点击进详情）                           |
| 页面   | `renderer/views/StrategyConfig.vue`                           | 按 `meta.paramSchema` 动态渲染参数 + 启停 + 保存                      |
| 页面   | `renderer/views/Backtest.vue`                                 | 选策略/区间/资金/风控 → 净值+回撤+明细表                                   |
| 页面   | `renderer/views/StockDetail.vue`                              | K 线（均线/量能/信号标记）+ 信号列表 + 筹码/龙虎榜占位                           |
| 页面   | `renderer/views/Settings.vue`                                 | 定时任务开关 + 飞书 webhook + 立即选股                                 |
| 状态   | `renderer/stores/stockStore.ts`                               | 扩展全部页面所需 state/actions                                     |
| 导航   | `renderer/App.vue` + `routers/index.ts`                       | 新增「定时任务」入口                                                 |

### 关键实现点

1. **图表用 ECharts（用户原始要求）**：K 线含 MA5/10/20 + 成交量 + 信号 `markPoint` 按类型配色；雷达渲染 7 因子 `breakdown`；回测页净值 + 回撤水下图。组件在 `onBeforeUnmount` 调 `dispose` 防内存泄漏。
2. **策略配置动态化**：前端不硬编码参数，全部从 `strategy:list` 返回的 `meta.paramSchema`（number/boolean/select 三类）渲染；保存经 electron-store 持久化，下次选股/回测自动 `setConfig` 重载。
3. **定时任务（主进程调度）**：每分钟轮询，命中 `hour:minute` 即运行 `runScreener` → 桌面 `Notification` + 飞书 `fetch` POST。配置持久化，应用启动自动 `start()`。
4. **渲染进程零 Node 访问**：所有数据经 `window.quantApi.invoke<C>()` 类型安全 IPC，无 `ipcRenderer`/`fs` 直连。

### 验证情况（如实说明）

- ✅ **策略引擎层（纯 TS）**：离线 `tsc` 严格编译零错误，阶段一/二 demo 回归全绿，`MaBullish` 补齐 `breakdown` 无破坏。
- ✅ **前后端接口一致性**：已 grep 核对——前端 9 个 `invoke` 通道全部命中 `IpcRequestMap`，响应类型与 Pinia store 字段一一对应。
- ⚠️ **Electron 渲染进程运行期验证**：沙箱 `registry.npmjs.org` 证书被代理拦截，无法 `npm install`（缺 vue/echarts/electron 类型），故 `npm run dev` / `vue-tsc` 需在你本机执行。代码已按 strict + `<script setup lang="ts">` + 类型化 IPC 编写。
- 🔎 **零依赖预览**：`data/preview/dashboard-preview.html` 用自绘 SVG 雷达 + 卡片，复用阶段二真实选股数据，双击即可在浏览器查看 Dashboard 视觉效果（无需安装任何依赖）。


### 运行命令

```bash
cd D:/workBuddySpace/quantpilot
npm install                 # 本机执行（Node18+，Python3+baostock 可选）
npm run dev                # 启动 Electron + Vue 开发环境（含 HMR）
npm run build              # vue-tsc 类型检查 + vite 打包
npm run typecheck          # 严格类型检查（含 vue-tsc）
```

### 已知限制（截至阶段三）

- 筹码分布、龙虎榜为占位实现，需接入真实数据源（东方财富/开盘啦接口）后填充。
- 资金流向、板块热度因子仍为代理值（mock 无真实主力净流入/行业指数）。
- 回测为单标的顺序成交（无组合层资金分配 / 多标的并发限制）。
- 定时任务依赖主进程常驻运行（最小化到托盘亦可）；跨日时区以本机系统时间为准。

---

## 阶段四交付说明（Worker 优化 + 打包 + 文档，v0.4.0）

### 1. 性能优化：Worker 线程计算引擎

重计算（全市场选股 / 历史回测）从主进程移入 **worker_threads 计算线程**，选股/回测期间 UI 不再卡顿：

| 文件                                     | 职责                                                 |
| -------------------------------------- | -------------------------------------------------- |
| `src/main/workers/protocol.ts`         | 通信协议（纯类型，编译期擦除）                                    |
| `src/main/workers/strategyWorker.ts`   | Worker 实体：与 Electron 完全解耦，只依赖 `strategy/` 纯 TS     |
| `src/main/services/computeService.ts`  | 调度：懒创建 Worker → 120s 超时终止 → **任何失败自动回退主进程同步计算**    |
| `src/main/services/strategyService.ts` | `runScreener/runBacktest` 改为 async，Worker 优先、主进程兜底 |

- Worker 由 `tsconfig.worker.json` 单独编译为 `dist-electron/src/main/workers/strategyWorker.js`（`npm run build:worker`，`dev`/`build` 已自动串联）。
- 环境变量 `QUANTPILOT_NO_WORKER=1` 可强制禁用 Worker（调试用）。
- 主进程读 SQLite → 结构化克隆传给 Worker → 返回信号/回测结果；数据流无共享内存依赖。

### 2. 打包适配（electron-builder v0.4.0）

- **asar 开启** + `asarUnpack: **/*.node`（better-sqlite3 原生模块必须解包）。
- **extraResources**：`python/` 释放到 `resources/python`——asar 内的路径 Python 解释器读不到，`dataService` 已按 `app.isPackaged` 自动切换 `process.resourcesPath`。
- **数据库**始终在 `userData/quantpilot.db`（打包后可写、升级不丢数据）。
- Win 产出 `release/QuantPilot-Setup-0.4.0.exe`（NSIS 可选目录 + 桌面/开始菜单快捷方式）；Mac 产出 dmg。暂不启用自动更新（`publish: null`，需要时加 generic 通道）。
- 版本号三段式递增（0.1.0 → 0.4.0），**不同名不覆盖**历史安装包。

### 3. 验证结果（沙箱离线实跑）

- ✅ Worker 编译（tsconfig.worker.json，strict）EXIT 0。
- ✅ **Worker 集成测试**（`npm run verify:worker`，真实 spawn 线程）：选股 11 只×7 策略 → 命中 2 只、评分降序正确、耗时 69ms；maBullish 回测 → 134 笔、期末 55.99 万、耗时 217ms、资金结算正确。
- ✅ 阶段一/二 demo 回归全绿（6 策略信号 + 数据链路）。
- ⚠️ electron-builder 实际打 exe 需联网 `npm install` 后在你本机执行 `npm run dist:win`（沙箱无法装包）；配置已按 better-sqlite3 原生模块 + Python 脚本释放做适配。

### 4. 文档

- `docs/USER_GUIDE.md`：面向最终用户的使用文档（安装/数据回填/选股/调参/回测/定时任务+飞书/常见问题/风险提示）。

---

## 阶段五交付说明（数据回填修复 + 中文信号 + A 股行情页，v0.5.1）

针对用户反馈的三条问题（全量回填后股票数仍显示 201 只 / K 线信号全英文且被图例遮挡 / 缺少本地行情总览页）逐项修复。

### 1. 全量回填真正重建标的池（问题①）

**根因**：旧版①`runPython` 给"全量"硬编码传 `--limit 200`（用户选的范围被丢弃）；②全量只 `DELETE FROM daily` 不清 `stocks`，残留"只登记无 K 线"的脏行 → 股票数虚高成 201。

**修复**：

| 位置                             | 改动                                                                                                                                   |   |                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | - | ------------------------------------------ |
| `python/baostock_fetcher.py`   | 新增 `market_universe()`（合并 codes+names 一次拉取）、`local_codes()`、`purge_non_targets(conn, targets)`（临时表比对后清 `stocks` **与** `daily` 的非目标行） |   |                                            |
| `python/baostock_fetcher.py`   | 新增 `--local-only`：增量＝只续拉库内已有标的，不新增、不受 `--limit` 截断；起点改为 `最后交易日 + 1 天`（旧版"早于窗口就抬到窗口起点"导致每只全窗口重拉）                                      |   |                                            |
| `python/baostock_fetcher.py`   | 进度格式 `progress i/total pct=P bars=N phase=fetch`；统计 `inserted/updated/failed/skipped` 如实返回                                           |   |                                            |
| `main/services/dataService.ts` | 全量传用户选的 `universe`；解析 stderr 进度 → `IPC_EVENT.PULL_PROGRESS` 推给所有窗口；修 `??` 与 \`                                                       |   | `优先级 bug；dev 模式 PY 路径改用`app.getAppPath()\` |
| `renderer/views/Dashboard.vue` | 「范围」下拉（200/500/1000/2000，localStorage 持久化）+ 实时进度条（% + 已写入根数）+ `poolCount` 提示；点全量回填前显示目标只数                                            |   |                                            |

### 2. K 线信号中文 + 不被遮挡（问题②）

**根因**：`label.formatter` 直接输出 `m.strategyId`（camelCase 英文）；同日多策略 pin 全部叠在 `high*1.02`，被图例压字。

**修复**（`renderer/components/chartOptions.ts`）：

- `markLabel()`：按交易日聚合多策略 → 中文短名（单策略用 `STRATEGY_SHORT`，2 个用 `a/b`，>2 个用 `信号×N`）。
- `buildMarkPoints()`：每天 ≤1 个 pin，标签 `position:'top'`、三档错位 `distance:4+(i%3)*12`、深色背景气泡防压字。
- `yAxis[0].max = v => v.max*1.07` 顶部留白、`grid[0].top=58`、`legend.top=2` 给图例与 pin 让位。
- `shared/constants/strategies.ts` 新增 `STRATEGY_SHORT` / `SIGNAL_TYPE_LABELS` / `strategyLabel()` / `strategyShort()`。
- `views/StockDetail.vue`：顶部行情条（最新价/涨跌额/涨跌幅）+ 中文信号汇总与说明。

### 3. 新增「A 股行情」页（问题③）

- 路由 `/market`，导航新增「A 股行情」入口（App.vue + routers/index.ts）。
- 面板字段：代码 / 名称 / 最新价 / 涨跌额 / 涨跌幅 / 成交额 / 成交量 / K 线根数 / 区间。
- 功能：搜索框过滤、按涨跌排序、分页加载更多（每页 200）、涨跌配色（**涨红跌绿**，A 股口径）。
- 后端 `dataService.getMarketList()` 单次 JOIN 计算涨跌幅（不再逐只回捞）；类型新增 `MarketRow`、`PullProgress`。
- 纯函数抽到 `renderer/utils/market.ts`（`pctClass/fmtPct/fmtChange/fmtAmount/fmtVolume/filterMarket/sortMarket/marketStats`），可离线单测。

### 4. 验证情况（如实说明）

- ✅ `typecheck:node` / `typecheck:web` 全绿。
- ✅ `_smoke/test_fetcher.py`：Python 抓取器双向语义（全量清非目标 / 增量只续拉 / 起点续拉）全部通过。
- ✅ `_smoke/test_marks.ts`：K 线信号聚合 + 中文标签（无 `[A-Za-z]{2,}` 泄漏）+ 错位高度断言全绿。
- ✅ `_smoke/test_market.ts`：行情页纯逻辑 16/16 通过。
- ✅ 产物自检：`app.asar` 内可匹配到 `A股行情` / `market:list` / `data:pullProgress` / `信号×` / `确认全量回填`。
- ⚠️ **GUI 运行期未截图验证**（沙箱 Electron 窗口起不来），新增页的视觉细节请你在安装后点「A 股行情」实测确认。

### 5. 打包坑位记录

- 根目录残留 `vite.config.js`（`vue-tsc -b` 时代的产物）会让 Vite 优先加载 `.js` 而忽略 `.ts`，报 `Rollup failed to resolve import "@shared/constants/channels"` → **删掉 `vite.config.js` / `vite.config.d.ts` 后重建即通过**。
- 同时在 main/preload 的 `vite.resolve.alias` 里补 `@shared` / `@renderer` 别名（新增了值导入 `@shared/constants/channels`）。

### 6. v0.5.1 追加：加「全市场」档 + 选股池放开到 5400

用户追问「全量也只拉范围数量吗」——**是的，v0.5.0 的「范围」最高只有 2000 只**，卡在三处：前端 `UNIVERSE_OPTIONS` 最大档 2000、`runPython` 全量必带 `--limit universe`、`POOL_HARD_CAP=2000`。Python 侧 `--limit 0` 本就支持全市场。

| 改动                            | 位置                                | 说明                                                                                       |
| ----------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| 新增「全市场（约 5400 只）」档            | `stores/stockStore.ts`            | `UNIVERSE_OPTIONS` 加 `value: 0`（0 = 不截断），`loadUniverse()` 可持久化 0                         |
| 选股池硬顶 2000 → 5400             | `main/services/dataService.ts`    | 全市场 5400 只 × 最近 320 根 ≈ 173 万根，对齐沪深 A 股；想缩回可用 `meta.poolLimit` / `QUANTPILOT_POOL_LIMIT` |
| `universe=0` 不再被 `\|\|` 吃成默认值 | `dataService.ts`                  | `req.universe ?? (poolLimit() > 0 ? poolLimit() : DEFAULT_UNIVERSE)`，0 是合法值              |
| Worker 超时 120s → 600s         | `computeService.ts`               | 全市场选股常态就是分钟级，120s 会误杀成「回退主进程」（更慢）；可用 `QUANTPILOT_WORKER_TIMEOUT_MS` 覆盖                   |
| 全量跳过「已最新」标的                   | `python/baostock_fetcher.py`      | 全量仍清非目标（股票数准确），但本地已含最新交易日的标的直接 skip，省掉每次重跑的几千次无效请求                                       |
| 文案去「0 只」                      | `Dashboard.vue` / `stockStore.ts` | `universeLabel` 把 0 显示成「全市场（沪深 A 股）」；「重新选股」按钮在全市场档提示耗时数分钟                                |

**口径澄清（回答「什么时候能拉全 A 股」）**：

- 全市场 = `query_stock_basic()` 里 `type=1` + `status=1` 且前缀属于 `("sh.6","sz.0","sz.3")`，即**沪深主板 / 创业板 / 科创板约 5400 只，不含北交所 `bj.`、B 股与已退市股**。
- 回看窗口默认 3 年（`QUANTPILOT_LOOKBACK_YEARS`，0 = 从 2000-01-01 起），全市场首跑约 400 万行 / 20~40 分钟 / 约 300MB。
- 「拉全」≠「全市场选股」：`getScreeningPool` 取 `ORDER BY code LIMIT 硬顶`，每只只取最近 `SCREEN_BARS=320` 根；放开硬顶后单次选股从几十秒升到**数分钟**（Worker 线程内跑，UI 不卡）。回测池仍是 `BACKTEST_POOL_CAP=500`。
- **增量回填永远不新增标的**（目标 = `local_codes()`），新上市股票只能靠全量档进库；增量只做「把已有标的续到最新」。

### 7. 升级提示

- 产物：`release/QuantPilot-Setup-0.5.0.exe`（新包名，不覆盖 0.4.x）。
- 数据库路径不变（`%APPDATA%/quantpilot/`），**升级不丢数据**。
- ⚠️ 你的库当前是旧版全量回填留下的 201 只脏数据，装完 v0.5.0 / v0.5.1 后请在首页**再点一次「全量回填」**（选好范围），新的 `purge_non_targets` 会把 201 清成目标只数并真正重拉。

---

## 阶段六交付说明（模板插值修复 + 关于菜单 + 系统托盘，v0.5.2）

### 1. 修复：全量回填按钮把 `${universeLabel}` 直接印在界面上

**现象**（用户截图）：按钮/tooltip 上出现 `title="= store.universe == 0 ? 选股池 = 全市场约 5400 只…" : ''">重新选股` 这类裸字符串。

**根因（两条，同一处 Edit 造成）**：

1. 在 `<template>` 文本里写了 JS 模板字符串 `` `确认全量回填 ${universeLabel}？` `` —— Vue 模板里 `${}` 不会被插值，只能写 `{{ universeLabel }}` 或字符串拼接。
2. `:title="..."` 三元被错放到了「重新选股」按钮的元素外面，形成悬空属性 → 属性被浏览器"吃掉"成字面文本。

**修复**（`renderer/views/Dashboard.vue`）：

| 改动                                    | 说明                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 新增 `fullTitle` / `poolTitle` computed | `:title` 里塞不下三元 + 模板串，统一抽成 computed；脚本内访问 `universeLabel.value`（ref），模板内直接用 `universeLabel`（自动解包） |
| 按钮文案改字符串拼接                            | `{{ confirmFull ? '确认全量回填 ' + universeLabel + '？' : '全量回填' }}`                                    |
| 合并重复的「重新选股」按钮                         | 一个按钮同时带 `@click` / `:disabled` / `:class` / `:title`，不再有第二个只挂 `:title` 的空壳                        |

### 2. 新增「关于」菜单（版权所有 AI问道社）

| 文件                         | 作用                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `main/appInfo.ts`          | 应用元信息唯一出口：name / version / **copyright = AI问道社** / electron / node                                  |
| `main/menu.ts`             | 自定义应用菜单：`文件`（增量/全量/重新选股/退出）、`视图`（五个页面 + 显示隐藏 + 重载 + DevTools）、`帮助`（**关于 QuantPilot** F1 / 打开本地数据目录） |
| `main/about.ts`            | 关于窗口（620×520 单例，hash 路由 `#/about`，`ready-to-show` 再 show 防白闪）                                       |
| `renderer/views/About.vue` | 关于页：Logo、版本号、版权方块「AI问道社」、技术栈、数据来源、免责声明                                                              |
| `app:info` IPC             | 新增类型安全通道（`AppInfo`），菜单/关于窗/日志抬头同源                                                                   |


### 3. 新增系统托盘

| 文件 / 改动                | 作用                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `main/tray.ts`         | 托盘单例：图标（优先 `assets/icon/tray.png` → 打包态 `resources/icon/tray.png` → 兜底内置 base64）、提示语、点击/菜单还原主窗 |
| 托盘菜单                   | 显示 QuantPilot / 增量更新数据 / 全量回填 / 重新选股 / 五个页面直达 / 关于 / 退出                                        |
| 关窗行为                   | 主窗口 `close` 事件 `preventDefault()` **退回托盘**（`onWindowClose`），只有托盘「退出」（`quitApp()`）才真退进程         |
| `window-all-closed`    | 托盘存在时进程不跟着退出                                                                                   |
| 单实例锁                   | `requestSingleInstanceLock()` + `second-instance` 聚焦，杜绝「托盘一份 + 再开一份」两组抓取打架                     |
| `app:navigate` 事件      | 主进程 → 渲染进程路由跳转（托盘/菜单点页面时），渲染侧 `App.vue` 订阅后 `router.push`                                      |
| `assets/icon/tray.png` | 32×32 透明底橙柱 + 红点自绘图标（纯 Python zlib 写 PNG，无三方依赖）                                                |
| `electron-builder.yml` | `extraResources` 追加 `assets/icon → icon`，打包后托盘图标可找到                                            |

> ⚠️ 坑位：菜单「退出」**不能用 `role:'quit'`** —— 它绕过 `quitting` 标记，会被「关窗退回托盘」拦住导致退不掉；必须显式调 `quitApp()`。

### 4. 验证情况（如实说明）

- ✅ `typecheck:node` / `typecheck:web` 全绿；`npm run build` 通过（renderer 632 模块 + main/preload）。
- ✅ 产物自检：renderer 内 `版权所有` / `AI问道社` / `免责声明` / `全市场（沪深 A 股）` / `确认全量回填` 均在；`\${universeLabel}` 字面量 **0 处**；`dist-electron/main.js` 含「已有实例在运行 / 退回系统托盘 / 关于 QuantPilot / app:navigate / 重新选股」；preload 含 `getAppInfo` / `onNavigate`。
- ✅ **真起进程验证过一次**（`env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron .`）：日志依次出现 `[menu] 应用菜单已注入`、`[tray] 已创建（图标=…\assets\icon\tray.png）`、`[main] 启动完成 · quantpilot 0.5.2 · 版权所有 AI问道社`、`选股(Worker) 完成：20 只`，无运行时报错。
- ⚠️ **GUI 视觉仍未截图**：Electron 在沙箱里跑在**另一个会话**，本会话的窗口枚举/截屏（`EnumWindows` + `ImageGrab`）看不到它。修复后界面的视觉细节（按钮文案、关于页排版、托盘图标外观）仍请你在安装后点两下确认。

### 5. 升级提示

- 产物：`release/QuantPilot-Setup-0.5.2.exe`（新包名，不覆盖 0.5.1 及更早）。
- 数据库路径不变，**升级不丢数据**。
- 装完建议先在首页点一次「增量更新数据」，确认股票数与进度条正常；托盘图标会出现在任务栏右侧通知区，点它或图标即可还原窗口。

---

## 阶段七交付说明（关于窗改模态 + 去掉顶部导航条，v0.5.3）

### 1. 修复：关于窗里冒出主应用顶部导航条

**现象**（用户截图）：`帮助 → 关于 QuantPilot` 弹出的窗口顶部出现整排 `QuantPilot / 仪表盘 / A股行情 / 策略配置 / 回测 / 定时任务 / 个股`。

**根因**：关于窗与主页共用同一个 `index.html`，只靠 hash 路由 `#/about` 切页；而 `App.vue` 的 `<header>`（含 `<nav>`）是**无条件渲染**的，`About.vue` 只是被塞进 `<RouterView>` 的一个子组件，所以整条导航跟着一起渲染出来了。

**修法**（`renderer/routers/index.ts` + `renderer/App.vue`）：

| 改动                                 | 说明                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| `/about` 路由加 `meta.fullscreen`     | 语义标记：该页独占整窗                                                                  |
| `App.vue` 新增 `fullscreen` computed | `route.meta.fullscreen` 为真时不渲染 `<header>`（导航条），并去掉 `main` 的 `p-5` 内边距，让内容顶到边 |



> 只有关于窗是 `/about` 路由；主窗口永远不会进这个路由，所以主界面导航条不受影响。

### 2. 关于窗改为**模态对话框**

`main/about.ts`：

| 改动                               | 说明                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `openAboutWindow(parent?)` 接收主窗口 | 用 `{ parent: main, modal: true }` 创建 → **关于窗打开期间主窗被禁用，点不得到主界面**                                               |
| `close` / `closed` 双保险解锁父窗       | Electron 原生模态层关闭时通常会自动 `setEnabled(true)`，这里再补一刀防异常路径导致主界面永久点不动                                               |
| 模态时交给 Electron 自动居中              | 非模态才手工 `setPosition` 居中（模态时系统以父窗为中心，手动设会跑偏）                                                                   |
| `parent` 为 null / 已销毁时降级非模态      | 不崩，只做独立窗口                                                                                                     |
| 调用方传主窗                           | 菜单「帮助 → 关于 QuantPilot」/ macOS 分支传 `getWindow()`；托盘「关于」先 `showWindow()` 再传 `currentWindow()`（模态窗口需要可见的 parent） |
| 模态窗支持 ESC 关闭                     | `About.vue` 监听 `keydown` → `window.close()`，不额外开 IPC 通道                                                       |

### 3. 验证情况（含一次"假警报"复盘）

- ✅ `typecheck:node` / `typecheck:web` 全绿；`npm run build` 通过。
- ✅ 真起进程 + 临时自测开关验证模态闭环，关键日志：  
  `[about] 打开关于窗口（模态）` → `[smoke] 模拟用户关闭关于窗` → `[about] closed 触发 · main destroyed=false · main enabled=true` → `[about] 诊断 父窗解锁 before=true after=true`。  
  → **结论：模态创建/关闭/父窗解锁全链路正常**（自测开关与诊断代码验证后已清除，`dist-electron/main.js` 里 `closed 触发` / `QUANTPILOT_SMOKE_ABOUT` / `aboutWinRef` 均为 0 处）。
- ⚠️ **踩坑复盘（重要）**：第一轮自测曾报 "父窗 enabled=false（应为 true）"，看似模态关闭后主界面卡死，实际是**自测脚本自己的 bug**——用 `getWindow().getTitle() === '关于 QuantPilot'` 找窗口，而窗口标题会被 `index.html` 的 `<title>QuantPilot · 专业选股</title>` **覆盖**，导致 `find()` 拿不到句柄、`close()` 压根没执行（窗口没关，父窗当然还 disabled）。改用 `BrowserWindow.getAllWindows().find(w => w.isModal())` 后一切正常。
  > 铁律：Electron 里判断窗口身份**别用 `getTitle()`**（会被页面 `<title>` 覆盖），优先 `isModal()` / `getTitle()` 之外的方式。
- ⚠️ **GUI 视觉仍未截图**：Electron GUI 在沙箱里跑在另一个会话，本会话的窗口枚举/截屏够不着。所以「关于窗顶部是否真的没有导航条」这一条**只能靠代码与构建产物保证**，请装机后点 `F1` 或 `帮助 → 关于 QuantPilot` 亲眼确认。

### 4. 升级提示

- 产物：`release/QuantPilot-Setup-0.5.3.exe`（新包名，不覆盖 0.5.2 及更早）。
- 数据库路径不变，升级不丢数据。
- 打开方式不变：菜单 `帮助 → 关于 QuantPilot`（F1）或托盘菜单「关于 QuantPilot」。

---

## 阶段八交付说明（配置保存反馈修复 + 回测默认区间，v0.5.4）

### 1. 问题与根因（真机实测定位，不是猜的）

用户反馈「策略配置改完后点『保存配置』没反应、不能保存」。真起进程挂临时自检，抓到的链路证据：

- 主进程**确实收到了**保存请求：`[strategyService] 配置已保存 7 条 maBullish,trendFollower,...`
- 但页面反馈只有 2 秒的 `已保存 ✓` 就自动变回 `保存配置`，用户根本没看清 → 体感「点了没反应」。
- 更隐蔽的第二层：页面停在 `保存配置 加载中…` + `inputTotal: 0`（策略卡片没渲染出来）时，草稿 `draft` 是空的，此时 `setParam()` 里 `if (!draft[id]) return;` 会**静默丢弃用户输入**，最终 `save()` 把一份**空配置数组**写进持久化 store —— 已存的参数被清回默认，用户看到的就是「改了等于没改」。

> 铁律：任何"保存"类操作，**成功要留得住反馈、失败必须露出原因**；草稿必须以「策略清单」为准全量建条目，绝不能只依赖另一条 IPC 的返回。

### 2. 改动清单

| 文件                                          | 改动              | 说明                                                                                                      |
| ------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| `src/renderer/src/views/StrategyConfig.vue` | 草稿全量兜底          | `initDraft()` 先按 `configs` 建条目，再用 `strategies` 兜底补齐，草稿永不为空                                              |
| ↑                                           | 保存三态 + 可见错误     | `saveState: idle/saving/saved/error`，按钮文案 `保存配置 / 保存中… / 已保存 ✓ / 重新保存`；成功 4 秒内都显示绿色提示，失败显示红色原因；保存中禁用防连点 |
| ↑                                           | 加载失败显式暴露        | `loadError` 时页面显示「策略清单加载失败：…，请重启应用」，不再永远转圈「加载中…」                                                        |
| `src/renderer/src/views/Backtest.vue`       | 默认区间改最近 1 年     | 结束 = 今天 - 1 天（当天未收盘不能回测），开始 = 今天 - 1 年；手改过的区间存 `qp.backtest.range`，下次进入沿用                               |
| ↑                                           | 区间校验            | 起止顺序、结束不晚于今天，错误以红条显示，不静默跑                                                                               |
| `src/main/services/strategyService.ts`      | `saveConfig` 加固 | 校验 id/类型；**全量覆盖**写入（草稿缺失的策略回落默认，不留脏残留）；保存后立即把配置灌进内存实例，同一次请求内选股/回测/详情一致                                  |
| ↑                                           | 个股详情用带配置实例      | `getStockDetail` 由 `allStrategies()` 改为 `buildStrategies()` → 改了参数后个股 K 线上的信号标记同步生效                     |
| `src/main/ipc-router/index.ts`              | 统一错误出口          | 所有 handler 包 try/catch，失败 `log.error('[ipc:通道] handler 执行失败')` 并抛出 → 渲染层能拿到原因显示，而不是"点了没反应"              |

### 3. 验证情况

- ✅ `typecheck:node` / `typecheck:web` 全绿；`npm run build` 通过；`tsc -p tsconfig.worker.json` 通过。
- ✅ 真起进程 + 临时自检验证保存链路（改输入框 → 点保存 → 主进程落盘 → `configGet` 读回），关键日志：  
  `[strategyService] 配置已保存 7 条` → `[smoke] {"labelBefore":"保存配置","labelAfter":"已保存 ✓","configCount":7}`。
- ✅ 回测默认区间用 Node 单独跑公式核对：今天 `2026-10-01` → 默认起始 `2025-10-01`、默认结束 `2026-09-30`、跨度 364 天、结束不晚于今天。
- ⚠️ **GUI 点击仍是沙箱盲区**：「改值 → 点保存 → 按钮变红/绿」的完整交互需要装机肉眼确认。

### 4. 升级提示

- 产物：`release/QuantPilot-Setup-0.5.4.exe`（新包名，不覆盖 0.5.3 及更早）。
- 数据库路径不变，升级不丢数据。
- 装机后建议先做三步：① 进「策略配置」把某个阈值改成非默认值 → 点「保存配置」→ 应立刻看到 `已保存 ✓` 且 **4 秒内不消失**；② 切到「回测」页看默认日期是不是 `2025-10-01 ~ 2026-09-30`；③ 改一条参数后进个股页看 K 线信号标记是否跟着变。

---

## 阶段九交付说明（修复「保存失败：An object could not be cloned.」，v0.5.5）

### 1. 问题与根因

v0.5.4 把「保存配置」的失败原因显式显示到界面上，结果暴露了隐藏已久的真凶：

> 保存失败：An object could not be cloned.

根因（已用脚本实证，非推测）：`ipcRenderer.invoke` 底层走 **structuredClone 序列化**，而  
`reactive()` / Pinia state 返回的是 **Proxy 代理对象**——structuredClone 对代理对象直接抛  
`DataCloneError`。本项目「策略配置」的草稿 `draft` 是 `reactive(...)`，  
`save()` 组装出的 `configs` 里套着响应式的 `v.params`，送进 IPC 就炸。

> 为什么 v0.5.4 之前表现为「点了没反应」：这条异常被 `await store.saveConfig(...)` 静默吞掉，  
> 渲染层没有任何 catch，用户只看到按钮纹丝不动。v0.5.4 加了三态反馈后，异常才算现形。

**受影响的调用点（全项目排查）**：

| 通道                                                                                                                     | 入参来源                 | 是否踩坑             |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------------- |
| `strategy:configSave`                                                                                                  | `reactive` 草稿        | ✅ 本次报错点          |
| `scheduler:set`                                                                                                        | 设置页 `reactive` draft | ✅ 同款隐患（定时任务保存会炸） |
| 其余通道（`data:*` / `market:list` / `strategy:list` / `strategy:configGet` / `stock:detail` / `backtest:run` / `app:info`） | 字面量或标量               | ❌ 不受影响           |

### 2. 改法（中心化根治，一处堵住整类问题）

| 文件                                          | 改动                                                               |
| ------------------------------------------- | ---------------------------------------------------------------- |
| `src/renderer/src/utils/plain.ts`（新增）       | `plainify()`：IPC 入参一律先转可结构化克隆的纯数据                                |
| `src/renderer/src/api/quantApi.ts`          | `quantApi()` 包装原对象，**所有通道的入参统一 plainify** —— 以后任何调用点漏了也不会炸       |
| `src/renderer/src/stores/stockStore.ts`     | `saveConfig` / `saveScheduler` 落状态前先 `plainify`，避免把响应式代理塞进 Pinia |
| `src/renderer/src/views/StrategyConfig.vue` | `save()` 组装时 `params: { ...v.params }` 展开成纯对象，从源头断开代理引用          |


### 3. 验证情况

- ✅ `typecheck:node` / `typecheck:web` 全绿，`npm run build` 通过。
- ✅ 用真实 `plain.ts` + vue `reactive` 跑链路对照实验：
  - 对照组（未隔离代理）→ `DataCloneError: #<Object> could not be cloned.` —— 与用户截图报错一字不差，根因坐实；
  - 修复组（plainify 后送 structuredClone）→ 通过，且数据完整：`{"configs":[{"id":"maBullish","enabled":true,"params":{"maShort":9,"maLong":10}}]}`。
- ⚠️ **GUI 点击仍是沙箱盲区**：「改值 → 点保存 → 显示已保存 ✓」的完整交互需装机肉眼确认。

### 4. 升级提示

- 产物：`release/QuantPilot-Setup-0.5.5.exe`（新包名，不覆盖 0.5.4 及更早）。
- 数据库与配置路径不变，升级不丢数据。
- 装机后建议验收：进「策略配置」改一个阈值 → 点「保存配置」→ 应立即显示 `已保存 ✓`，  
  **且不再出现「An object could not be cloned」**；再进「设置」保存一次定时任务（修的是同款隐患）。

---

## 阶段十交付说明（A 批「缺陷清零」6 项，v0.6.0）

> 上一轮 A 批里的 **A2（个股详情用用户配置）** 与 **A9（回测区间校验）** 已在 v0.5.4 顺手修完，  
> 本轮落地剩余 6 项：A1 / A3 / A4 / A5 / A7 / A8。

### 1. 改动清单

| 项                       | 文件                                                                                                   | 改动                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **A1** 回测 holdDays 改交易日 | `strategy/backtest.ts`                                                                               | 建 `dateIdx` 映射，退出判断与 `holdingDays` 全部改成「日期序号差」。回测本来只在交易日有 bar，序号差就是真实持仓交易日数                                                               |
| **A3** SQLite 双写竞态      | `src/main/services/dataService.ts`、`python/baostock_fetcher.py`                                      | 两端统一加 `PRAGMA busy_timeout = 15000`；`setMeta` 写失败只 warn 不再炸链路；`seedMockData` 的事务遇锁明确报「请等回填完成后重试」，避免「删了一半没写完」的脏 K 线；Python 侧 meta 写入被抢锁时降级 |
| **A4** 拉取/选股并发锁         | `dataService.ts`（`pullTask`）、`strategyService.ts`（`screenTask`）、`tray.ts`                            | 重复进入复用同一个任务；新增 `dataService.isPulling()` / `strategyService.isScreening()`；托盘连点时 tooltip 提示「正在拉取数据…/正在选股…」                                |
| **A5** 同股多策略去重          | `strategy/aggregate.ts`（新增）、`strategyWorker.ts`、`strategyService.ts`、`StockCard.vue`、`Dashboard.vue` | 新增 `aggregateSignals()`：同股同日聚合成一条（保留最高分 + `hits`/`strategyIds`），Worker 与主进程兜底共用；Dashboard `:key` 改 `code+date`；卡片显示「+N 策略」角标              |
| **A7** 滑点口径             | `strategy/backtest.ts`（注释）、`Backtest.vue`（表头 title）                                                  | **结论：不改公式**（见下节实测），改为把口径写进注释与界面 title                                                                                                     |
| **A8** 图表去 deep 监听      | `KLineChart.vue` / `ScoreRadar.vue` / `EquityChart.vue`                                              | 三处 `watch(..., {deep:true})` 去掉 `deep`（引用变化已足够触发），省掉每次刷新遍历 240 根 K 线整棵对象树的开销                                                              |

### 2. 一条审计意见被实测推翻（诚实记录）

审计 PID-13 原建议「`pnlPct` 里也扣 `2*slippage`」。本轮用真实代码复算，**该改法会让误差放大约 60 倍**，因此不采纳：

```
entry=10.01 exit=10.989
  代码口径(=现网实现)  9.7202%  →  资金实际口径 9.7144%   （差 0.006%）
  「再扣 2*slippage」  9.3202%  →  偏离资金实际 0.394%
```

原因：`pos.entryPrice` 本身已经是 `open*(1+slippage)`、`exitPrice` 已经是 `*(1-slippage)`，  
双边滑点**已经天然体现在分子两端**；再扣一次就是重复扣。  
所以保留原公式，只在代码注释和表头 `title` 里把「已含双边滑点与双边佣金 / 按交易日计」标清楚。  
（PID-13 请以本版结论为准。）

### 3. A6 定时任务「补跑」口径（主子已拍板）

**结论：要补跑一次。** 启动 / 每分钟检查时，若「今天已过触发时刻且当天没跑过」→ 补跑一次并写 `lastRunDate`。  
收盘后回家开软件正好补上那次收盘选股。本轮未实施（本轮范围只含 A1/A3/A4/A5/A7/A8），留到下一版。

### 4. 验证情况

- ✅ `typecheck:node` / `typecheck:web` 双绿；`build:worker`（aggregate 已进产物）、`npm run build` 通过
- ✅ `py_compile` + `_smoke/test_fetcher.py` 全绿（含「meta dataSource/lastUpdate 已落库」「非目标旧行已清理」）
- ✅ **A1 实测**：mock 池回测 `holdDays=5`，`holdingDays` 全为 `5 交易日`（对应自然日 7，跨越周末）→ 口径已改正
- ✅ **A5 实测**：4 条信号（同股 3 策略 + 另一只 1 条）→ 聚合出 2 条，`hits=3`、保留最高分 `81`、策略 id 串完整
- ✅ **A7 实测**：见上节
- ⚠️ **GUI 仍是沙箱盲区**：托盘 tooltip、卡片角标、回测表头提示需装机目视确认

### 5. 升级提示

- 产物：`release/QuantPilot-Setup-0.6.0.exe`（新包名，不覆盖 0.5.x）。数据库与配置路径不变，升级不丢数据。
- 装机三步：① 回测页跑一次 → 成交明细「持有」列应是 **5/10/… 交易日**（不是 7/12/… 自然日）；② 仪表盘若同一只票被多策略命中 → 只出 **1 张卡**且带「+N 策略」角标；③ 托盘「全量回填」连点 3 次 → 只跑一次，tooltip 提示「正在拉取数据…」。

---

## 阶段十一交付说明（B 批「全市场性能」，v0.7.0）

> A 批只清零「已知缺陷」，但「全市场 5400 只」从未真机压测过。本批落地审计 PID-02 / PID-07 / PID-08，  
> 把选股/回测从「主进程读全池 → 结构化克隆整池传给 Worker」改为「**Worker 直连 SQLite 自己流式读算**」，  
> 顺带用单条批量 SQL 取池、详情页增量计算。

### 1. 改动清单

| 项                  | 文件                                                                                          | 改动                                                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PID-02** 去掉整池克隆  | `src/main/workers/protocol.ts`、`strategyWorker.ts`、`strategyService.ts`、`computeService.ts` | 主进程不再把 5400×320≈**173 万根** K 线结构化克隆给 Worker（峰值 0.5~1.5GB）。改为只传 `{dbPath, limit, recentBars, configs, asOf, topN}`，由 Worker **直连同一份 `quantpilot.db`** 读池算信号，回传仅 ~20 条信号。Worker 侧用 `createRequire` 加载 better-sqlite3（只读优先，避免与 Python 写锁竞争） |
| **PID-07** 批量取池    | `strategy/dbPool.ts`（新增）、`dataService.ts`                                                   | 选股/回测取池从「5400 次逐只 SELECT」改为**单条批量 SQL**（按 `code,date` 主键索引逆序取最近 N 根，无需窗口函数/排序）。`loadScreeningPool` / `loadBacktestPool` 同时服务主进程兜底路径与 Worker 直连路径，内存用 `streamSeries` 流式分组（每次只驻留「当前一只」K 线）                                                 |
| **PID-08** 详情页增量计算 | `strategyService.ts`（`getStockDetail`）                                                      | 去掉每根 K 线 `series.bars.slice(0, sliceTo)` 的 **O(n²) 数组拷贝**，改为维护一个只 `push` 一次的增长 `hist` 数组传给 `generateSignal`，内存与 GC 抖动大幅下降                                                                                                                |
| 协议扩展               | `src/main/workers/protocol.ts`                                                              | `ScreenerPayload` / `BacktestPayload` 新增 `dbPath`（Worker 无 `app` 模块，由主进程用 `app.getPath` 算好传入）；`pool` 改为可选，仅作 Worker 不可用/测试兜底                                                                                                             |

### 2. 关键设计点

- **并发语义不变**：Worker 仍为「每请求一个、算完 terminate」的隔离模型（未引入常驻 worker），选股/回测各自独立、互不阻塞；`screenTask` / `pullTask` 并发锁照旧。
- **常驻 worker 说明（本批未做）**：审计 9.3 把「常驻 worker」列为 B 批目标之一。鉴于沙箱内 Electron GUI 不可见、无法目视验证串行阻塞回归，本批**未引入常驻 worker**——其收益（DB 连接复用）相对「消除 1.73M 对象克隆」已不是主要矛盾。若后续真机压测显示「每请求重开 DB」成为瓶颈，再加。
- **只读打开**：Worker 取池全程只读（`readonly:true`），与 Python 抓取器的写入在 WAL 下完全兼容；库不存在时回退普通打开。

### 3. 验证情况

- ✅ `typecheck:node` / `typecheck:web` 双绿；`build:worker` + `npm run build` 通过
- ✅ **SQL 合法性 + 排序**（Python 跑真实 sqlite）：选股 SQL 返回 300×320=96000 行、`per-code` 逆序取最近 N；回测 SQL 升序——均符合预期
- ✅ **JS 分组逻辑**（编译后 `streamSeries` + 假 DB 喂真实 SQL 行）：300 只 ×320 根、升序、meta(name/market) 完整、选股已正确反转为升序
- ✅ **Worker 计算路径**（编译后 Worker + `pool` 兜底分支）：15 只标的 65ms 出 15 信号、降序、无原生模块依赖
- ⚠️ **`openPoolDb` 直连路径未在本沙箱真机跑**：本沙箱 better-sqlite3 原生模块 ABI 与可用 Node 不匹配（且重建会破坏 Electron 打包 ABI），故未强跑；该路径在真实 Electron 环境（v0.6.0 已验证可加载）下等价，SQL 与分组逻辑已分别验证
- ⚠️ **GUI 盲区**：全市场 5400 只真机选股耗时 / RSS 需主子装机实测（见下）

### 4. 升级提示

- 产物：`release/QuantPilot-Setup-0.7.0.exe`（新包名，不覆盖 0.6.x）。数据库与配置路径不变，升级不丢数据。
- 装机重点验证：① 全量回填到 5400 只后点「重新选股」→ 进度走 Worker、主界面不卡；② 看 `%APPDATA%/quantpilot/logs/main.log` 应选股(Worker) 完成行正常、无 `database is locked`；③ 打开个股详情页切换不卡顿（PID-08）。

---

## 阶段十二交付说明（策略参数 + 组合预设，v0.8.0）

> 主子要求：① 批量调整 7 个策略的默认参数并新增若干参数；② 新增 4 个**只控制 enabled** 的组合预设 A/B/C/D，出厂默认启用组合A。

### 1. 策略参数调整（写入各策略 `defaultParams` + `paramSchema`）

| 策略     | 关键改动                                                                                                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 均线多头   | `volMult 1.2→1.4`；`holdDays 5→15`；新增 `trailHalfMa=10` / `trailClearMa=20`（移动止盈占位）                                                                                                                       |
| 趋势选股   | `volMult 1.2→1.4`；`adxMin 25→30`；`holdDays 10→18`；新增 `trailHalfMa=10` / `trailClearMa=20`                                                                                                               |
| 断板反包   | `maxPullback 0.05→0.07`；`minOpenGuard 0.95→0.94`；`volMult 1.2→1.3`；新增 `firstBoardAmountMin=2e8` / `firstBoardSealMinutesMax=60` / `firstBoardTurnoverMin=0.05` / `firstBoardTurnoverMax=0.15`（首板质量增强占位） |
| N字反包   | `adjustMax 0.05→0.07`；新增 `activationAmountMin=1e8` / `shrinkRatio=0.5`（激活质量增强占位）                                                                                                                        |
| 海龟突破   | `bodyMin 0.01→0.03`；`holdDays 10→12`；新增 `adxFilter=25` / `trailClearMa=20`                                                                                                                              |
| 均线放量突破 | `volMult 1.5→1.6`；`holdDays 8→16`；新增 `trailHalfMa=10` / `trailClearMa=20`                                                                                                                               |
| 上升跌停反包 | `limitPct 0.095→0.093`；`holdDays 5→6`；新增 `volRatio=0.8` / `minAmount=5e7`                                                                                                                               |

> ⚠️ **移动止盈（trail*）与首板质量部分参数仅写入作为数据占位**：本次**未改 `backtest.ts` 出场逻辑**（避免破坏「持仓周期由 `holdDays` 权威控制」铁律）。`LimitUpReversal` 的「封板时间 / 换手率」因 `DailyBar` 仅日级、无流通股本，**当前无法计算**，需后续补数据才能接逻辑。

### 2. 组合预设（仅控制 enabled，不动参数）

新增 `strategy/presets.ts`：

| 组合        | 启用策略                                                              | 说明   |
| --------- | ----------------------------------------------------------------- | ---- |
| **A（默认）** | 量价共振 `maVolume` · N形反转 `nShapeReversal` · 上升跌停 `uptrendLimitDown` | 出厂默认 |
| B         | 涨停回撤 `limitUpReversal` · N形反转 `nShapeReversal`                    | —    |
| C         | 量价共振 `maVolume` · 海龟突破 `turtleBreakout` · 均线多头 `maBullish`        | —    |
| D         | 上升跌停 `uptrendLimitDown`                                           | —    |

- 出厂默认：当 `electron-store` 的 `configs` 为空（全新安装 / 已重置）时，`buildStrategies()` 按组合A 设 enabled；一旦保存过配置，用户覆盖优先。
- 新增 IPC：`strategy:applyPreset({presetId, configs?})` 一键套用预设（**只改 enabled，保留参数**；`configs` 可选，携带前端草稿以保住未保存的参数调整），`strategy:listPresets()` 列举预设供 UI 渲染。
- 前端：策略配置页顶部新增「组合预设」按钮条（组合A/B/C/D），点选即切换启用开关并立即落库；当前启用集合完全命中某组合时该按钮高亮，否则显示「当前为自定义启用组合」。

### 3. 验证

- ✅ `typecheck:node` / `typecheck:web` 双绿；`npm run build` 通过
- ✅ 编译后逻辑验证：7 策略 26 项新默认值逐项命中；4 组合 enabled 列表正确；出厂默认 enabled == 组合A 判定 YES
- ⚠️ `applyPreset` / `listPresets` 的 IPC 行为需真实 Electron 环境（套壳调用）确认

### 4. ⚠️ 升级必做：重置旧配置

由于旧版 `electron-store` 的 `configs` 可能残留「全部启用 + 旧参数」覆盖值，**升级到 v0.8.0 后必须重置**才能让新默认值与组合A 生效：

1. 关闭 QuantPilot；
2. 删除配置文件：`%APPDATA%\QuantPilot\config.json`（或清空其中 `configs` 字段为 `[]`）；
3. 重新打开 → 此时读取各策略 `defaultParams`（含本次新参数）并以组合A 为默认启用集。

> 若只想局部改：可在「策略配置」面板改完直接点保存（覆盖写入），不必删整个文件。

---

## 阶段十三 · v0.8.1 · 组合预设 UI（补齐 v0.8.0 漏做的前端）

**背景**：v0.8.0 只做了后端（`strategy/presets.ts` + `strategy:listPresets` / `strategy:applyPreset` 两个 IPC），**漏做前端**——策略配置页里没有任何「组合预设」控件，用户看不到也点不到。v0.8.1 补齐。


### 1. 改动

| 层 | 文件 | 改动 |
|---|---|---|
| 共享类型 | `src/shared/types/ipc.ts` | `strategy:applyPreset` 入参增加可选 `configs`（携带前端草稿参数） |
| 主进程 | `src/main/services/strategyService.ts` | `applyPreset` 语义修正为**只改 enabled、保留参数**（优先取草稿参数，否则取当前生效参数；不再回落 `defaultParams`） |
| 渲染 store | `src/renderer/src/stores/stockStore.ts` | 新增 `presets` 状态 + `loadPresets()` / `applyPreset(presetId, draftConfigs?)` |
| 渲染页面 | `src/renderer/src/views/StrategyConfig.vue` | 顶部新增「组合预设」按钮条：组合A/B/C/D，点选即切换启用开关并立即落库；命中组合高亮，未命中显示「当前为自定义启用组合」 |

### 2. 设计要点

- **预设只管开关、不动参数**（主子定）：点组合只重写 7 个策略的 `enabled`，用户已调参数原样保留（草稿参数一并落库，不丢未保存调整）。
- **一键即时生效**：点选即调用 `strategy:applyPreset` 落库，无需再点「保存配置」。
- **高亮判定**：当前草稿启用集合排序后与预设 `enabled` 集合完全一致才高亮；否则视为自定义组合。

### 3. 验证

- ✅ `typecheck:node` / `typecheck:web` 双绿；`npm run build` 通过
- ✅ 编译产物标记：renderer bundle 含 `组合预设` / `当前为自定义启用组合` / `strategy:applyPreset`；main bundle 含 `applyPreset` / `strategy:listPresets` / `组合A（默认）`
- ✅ 逻辑验证：4 组合高亮判定逐一点选全中、自定义组合判定为空、全禁用判定为空、预设 enabled 全部合法
- ⚠️ 按钮视觉与点击手感仍需真机确认（沙箱 GUI 不可见）

### 4. 升级提示

- 本次**不改参数默认值、不改组合定义**，无需重置 `configs`；旧配置照常生效。
- 若希望回到出厂（组合A + 新默认参数），仍按阶段十二第 4 节删除 `%APPDATA%\QuantPilot\config.json`。
- 产物：`release/QuantPilot-Setup-0.8.1.exe`（新包名，不覆盖 0.8.0）。

---

## 阶段十四 · 关于窗紧凑化（v0.8.2）

参考 Windows 原生「关于」对话框版式，把关于窗从「大卡片」改成**紧凑信息行**，免责声明全文保留。

### 1. 改动清单

| 层 | 文件 | 改动 |
|---|---|---|
| 类型定义 | `src/shared/types/ipc.ts` | `AppInfo` 新增 `chrome: string`（照参考图列「版本/Electron/Chrome/Node.js」） |
| 主进程 | `src/main/appInfo.ts` | 补 `chrome: process.versions.chrome` |
| 主进程 | `src/main/about.ts` | 窗口 **620×520 → 480×340**（min 440×320），禁最大化/最小化；保留模态与 `ready-to-show` 机制 |
| 渲染页面 | `src/renderer/src/views/About.vue` | 重写为紧凑对话框：40px 图标 + 应用名 + 5 行版本（版本/Electron/Chrome/Node.js/Vue）+ 免责声明块 + 底栏「确定」 |

### 2. 设计要点

- **版式照参考图**：小图标 + 应用名（accent 色）+ 定宽标签的版本行 + 底部横线 + 右下角「确定」。
- **配色仍走深色**（主子定）：全应用无浅色主题，关于窗独立变白会割裂，故沿用 `#0b0f17` 深色。
- **免责声明全文保留**（主子硬要求）：文案一字未删，含「不构成任何投资建议或买卖要约」。
- **版权不占额外高度**：`© 2026 AI问道社` 放在底栏左侧，与「确定」同一行 —— 既保住版权口径又不破坏极简。
- **尺寸按内容实测**：内容实需 ≈309px，取 340 留约 30px 余量，避免不同字体渲染下出滚动条。
- **关闭方式**：Esc / Enter / 点「确定」三种，均走渲染层 `window.close()`。

### 3. 验证（含真实渲染测量）

- ✅ `typecheck:node` / `typecheck:web` 双绿；`npm run build` 通过
- ✅ **Chrome 真实渲染测量**（playwright + 本机 Chrome，`about-preview.html` 内联构建产物 CSS 保证等价）：
  - 内容区 `clientHeight = scrollHeight = 340`，内部滚动容器 `293 / 293` → **零溢出**
  - 版本行 88px、免责声明块 78px、底栏 46px；`disclaimerText` 与原文逐字一致
- ✅ 编译产物标记：`width:480` / `height:340` / `minHeight:320` / `maximizable:!1` / `minimizable:!1` / `versions.chrome`；renderer 含 `确定` / `免责声明` / 免责全文
- 📷 版式预览：`docs/preview/about-preview.html`（可交互）+ `about-preview.png`

### 4. 打包变更（重要）

`electron-builder.yml` 的 `win` 段新增 **`signAndEditExecutable: false`**：

- 原因：本机杀软/管家实时扫描刚写出的 `QuantPilot.exe`，给 rcedit 一个瞬时文件锁，报 `Fatal error: Unable to commit changes`。0.8.0 那次是非致命（包照出），0.8.2 首次打包**致命中断**（重试 1 次仍失败，`rm -rf release/win-unpacked` 也无法规避）。
- 代价：EXE 属性页的版本元数据（File Description / Product Version / Copyright）不再写入；**应用内「关于」窗照常显示版本号**，功能无影响。
- 若要在意元数据：暂停杀软实时防护后，把该行改回 `true` 重跑 `npm run dist:win`。

### 5. 升级提示

- 本次只改关于窗外观与 `AppInfo` 字段，**不动策略参数、不动组合预设**，无需重置 `configs`。
- 产物：`release/QuantPilot-Setup-0.8.2.exe`（新包名，不覆盖 0.8.1）。

## 阶段十五 · 涨停池/连板统计 + K线MACD增强（v0.9.0）

对齐「犀利看盘」截屏功能的第一批（纯本地日K可实现，零新数据源风险）。

### 1. 新功能：涨停池页（/limitup）

- 全市场扫描当日（或指定历史日）收盘涨停标的：代码/名称/收盘价/涨幅/**连板数**/**N天M板标注**（如「5天4板」）/首板日/成交额/一字板·ST标记
- 连板高度分布概览：首板 / 2连板 / 3连板+ / 最高连板
- 点击行 → 个股详情 K 线
- 涨停判定（交易所口径，双规则）：
  - 规则A精确：`close >= round(preClose × (1+上限), 2)`（前复权基准日与交易所完全一致）
  - 规则B兜底：涨幅 ≥ 上限−0.0018 且 收盘=最高（覆盖历史前复权价整体缩放的 round 漂移）
  - 上限：沪深主板 10% / 创业板·科创板 20% / 名称含 ST 5%（时点近似，页面已披露）

### 2. 个股 K 线增强

- 新增 **MACD 副图**（国内口径：EMA SMA 种子，柱=(DIF−DEA)×2，柱色红=今≥昨），三副图联动缩放
- **涨停日三角标注**（最低价下方，连板 ≥2 标注「板n」，与信号 pin 上下错位防压字）

### 3. 实现要点（五层齐全）

- strategy/indicators.ts：`limitUpRatio` / `isLimitUpStrict` / `isOneWordLimitUpStrict` / `macd`
- strategy/limitup.ts（新）：`limitUpStreak`（连板+N天M板窗口，≤10交易日）/ `computeLimitUpPool`（复用 streamSeries 尾部 30 根，全市场约 16 万行流式扫，秒级）/ `finalizeLimitUpPool`
- Worker `kind:'limitup'` 直连 SQLite；主进程兜底同实现；`strategy:limitup:pool` IPC（IpcRequestMap/ResponseMap 类型安全，preload 零改动）
- renderer：`LimitUp.vue`（新）+ 路由/导航「涨停池」+ store `loadLimitUpPool`（同日期缓存）
- tsconfig.web/vite：`@strategy` alias（renderer 只引纯函数 indicators.ts，不引入 node 依赖）

### 4. 验证（如实）

- ✅ `npx tsx strategy/phase5-limitup-test.ts`：37/37（涨停判定边界/三连板/断板「5天4板」/20cm/ST/一字/asOf回看无未来函数/MACD 手算基准对拍）
- ✅ 真实库对拍（Python 复算同口径）：2026-09-30 规则A=57=稳健（基准日精确）；历史日稳健规则多捡回 10+ 只漂移漏判（2025-12-31: 45→57）
- ✅ typecheck:node / typecheck:web 双绿；`npm run build` 通过
- ⚠️ 已知局限：ST 按当前名称近似（历史摘帽/戴帽可能误判）；次新股（样本<6根）跳过；mock 演示数据无涨停形态

### 5. 升级提示

- 新增涨停池页不依赖配置变更，无需重置 `configs`。
- 产物：`release/QuantPilot-Setup-0.9.0.exe`（新包名，不覆盖 0.8.2）。
- 后续批次（已立项未实现）：腾讯实时行情涨速榜 / 分时图 / 题材 CSV 导入 / 跌停池。

## 阶段十六 · 涨停池实机验收修正（v0.9.1）

v0.9.0 实机验收截图（2026-09-30 真实行情）暴露两处问题，本版修正：

### 1. 涨停判定上界护栏（杀假阳性）

- **实证问题**：截图与库内复算共 7 只假阳性——名称现含 ST/*ST 按上限 5% 判定，但当日实际涨幅远超 5%（ST喜临门 +6.21%、*ST发展 +9.87%、*ST广糖 +9.98% 等）。根因：判定只有下界（close ≥ 涨停价），无上界——涨幅超上限的普通上涨也被误标。
- **修正**：`close > round(preClose×(1+上限),2) + 0.005`（半分钱 round 漂移裕量）直接拒判；跌停判定对称加下界护栏。
- **对拍**：2026-09-30 修后 49 只（7 假阳性全剔）；2026-06-30 的 26 只 ST 涨幅全落 5% 附近（4.89%~5.49%），真涨停零误伤。
- **口径说明**：*ST发展 +9.87% 这类「当日按 10% 涨停、现名带 ST」的股票修后会从池中消失（漏判）——这是 ST 名称时点近似的固有局限，宁漏勿错。

### 2. 涨停池固定全市场扫描

- **实证问题**：v0.9.0 误用 `poolLimit()`（选股池上限设置），主子设 500 时全市场 57 只被截成 11 只。
- **修正**：涨停池 `limit=0` 全市场扫描（约 5400 只尾部 30 根 ≈16 万行流式，秒级），不再受「选股池上限」约束。

### 验证

- ✅ phase5 算法测试 42/42（新增 6 条护栏用例：ST +6.21%/+9.87% 拒判、低价股 round 放行、round 向上 +10.04% 放行、跌停对称护栏）
- ✅ 真实库三日对拍（假阳性清零、ST 真涨停保留）；typecheck 双绿
- 产物：`release/QuantPilot-Setup-0.9.1.exe`（新包名不覆盖）

## 阶段十七 · 数据健康包（v0.9.2）

涨停池验收第二轮排查发现：**全市场标的缺 ~1100 只**（stocks 仅 4284，创业板 sz.3 重灾缺 ~850）——历史上某次全量回填时 baostock `query_stock_basic` 流中断返回半截名单，`purge_non_targets` 按残缺名单**永久删库**，而增量模式 `--local-only` 永不新增标的，名单就此冻结。本版三道防线 + 补拉能力：

### 1. Python 三道防线（baostock_fetcher.py）

- **universe 数量下限校验**：全市场口径（--limit 0）名单 < 4500（`--min-universe` 可调）→ 报错退出，绝不写库
- **purge 二次防护**：目标数 < 库内 80% → 拒绝清理（宁勿删）
- **`--fill-missing` 补拉模式**：目标 = universe 全集 − 库内已有，只拉缺的（3 年回看，与全量同窗口），不清理；完成后写 `meta.universeSize`

### 2. 数据健康可见化

- 新 IPC `data:dataHealth`（stocksCount / universeSize / lastUpdate）
- 仪表盘：覆盖 <95% 时黄条「本地 X / 全市场 Y 只（缺 Z）」+「补拉缺失标的」按钮（两段确认）
- 涨停池页：覆盖不全时顶部黄条提示可能漏股
- 涨停池完成日志输出完整命中名单（code:streak），与 `docs/limitup-ref-2026-09-30.txt` 基准 diff 可精确定性口径差异

### 3. 其他澄清（免修复）

- 2026-09-25 无数据 = **中秋休市**（9/25~9/27），连板/首板日逻辑经三天原始数据人肉验证全部正确
- v0.9.1 验收截图 UI 52 只 vs Python 复算 49 只差 3 只：streak≥2 的 11 只完全吻合，差异在 3 只首板，待新日志 diff 定性

### 验证

- ✅ `python/test_data_health.py`：14/14（下限校验/purge 防护/fill-missing 目标集合，mock 不联网）
- ✅ typecheck 双绿
- 产物：`release/QuantPilot-Setup-0.9.2.exe`
- **升级后操作**：仪表盘点「补拉缺失标的」（预计 5~15 分钟）→ 涨停池刷新（应 ~57 只+）→ 覆盖黄条消失

## 阶段十八 · 覆盖度「未知」状态可见化（v0.9.3）

v0.9.2 实机验收发现：全新安装后仪表盘**既没有黄条也没有「补拉缺失标的」按钮**。根因是设计缺陷（鸡生蛋）：`healthLow` 硬卡 `universeSize !== null`，而 `universeSize` 只有跑过一次补拉/全量回填才写入 meta——按钮的显示前提恰好是按钮要完成的事。

### 修正

- **「覆盖度未知」本身视为不健康**：`universeSize === null` 时同样亮黄条，文案分两态——
  - 未知：「数据覆盖度未知：本地 X 只，但从未对照过全市场名单校验——历史名单可能残缺（曾静默漏 ~1100 只）…建议补拉校验并补齐」
  - 已知不全：维持「本地 X / 全市场 Y 只（缺 Z）」
- 涨停池页覆盖提示同步分两态（未知时不再显示错误的全市场数字）。
- 补拉完成 → meta.universeSize 写入 → 黄条自动转为「已知」口径，覆盖合格后消失。

### 事故记录（如实）

- v0.9.3 期间 `npx asar extract-file <asar> package.json` 在项目根目录执行，把安装包内 package.json **解包覆盖**了项目根的 package.json，随后清理时误删。已从 `package-lock.json` 根条目 + 打包产物内 package.json 完整重建（依赖清单权威一致，scripts 按项目实际用法还原），typecheck 三配置全绿验证恢复成功。教训沉淀：asar 解包一律进临时目录。

### 验证

- ✅ typecheck（node+worker+web）全绿；产物 `release/QuantPilot-Setup-0.9.3.exe`
- **升级后预期**：仪表盘顶部直接出现黄色「覆盖度未知」提示条 + 补拉按钮（无需任何前置操作）→ 点两下补拉（5~15 分钟）→ 覆盖变为已知，涨停池刷新。

---

## 1.0 交付说明（v0.9.19 · M1–M6 四大工作台）

在数据层去 Python 迁移（P0–P6，见 `docs/DATA_LAYER_MIGRATION.md`）之后，1.0 补齐了**操盘日常四件套**与**数据韧性**。本节只讲「做了什么、为什么这么做、验证到哪」，实现细节见 `docs/PLAN_1_0.md`。

### M1 · 7 因子评分雷达「去伪存真」
- **核查纠正**：雷达本就接通（7 策略全调 `computeBreakdown`），真正问题是 `fund`（资金流）/`sector`（板块）两轴是**价格派生代理值**却标着「资金/板块」，对操盘手构成误导。
- **做法**：① 雷达下方加**数据驱动**注记（真值/代理分别如实标注）；② 聚合多策略命中同票时 `breakdown` 跟随最高分策略；③ **M2 完成后把板块轴接真值**（见下）。
- **诚实边界**：`fund` 无真实主力净流入数据源，**1.0 维持代理值并永久标注**，不假装是真资金流。

### M2 · 板块 / 行业模块
- **数据源（实测）**：新浪行业板块 `newSinaHy.php`（49 个行业，含涨幅/成交额/领涨股）+ 板块成分节点（与现有 universe 同结构）；成分股 code 与本地库匹配率 **97%**。
- **落库**：新增 `sectors` / `sector_members` 表（顺带补上原本全空的 `stocks.industry` 映射）。
- **页面**：板块涨幅榜（按涨幅/成交额排序）+ 成分股详情（叠加库内行情，库外成分标「库内无行情」）。**须手动点「刷新板块」才拉取**，不自动打新浪。

### M3 · 市场情绪看板
- **零新数据源**，全部从既有 `daily` 表实时算。**交易所严格涨跌停口径**（ST 5% / 主板 10% / 创业板·科创 20%），不用「涨跌幅≥9.5%」粗判。
- **情绪温度 0–100**（固定权重、可解释）：涨停占比 40（全市场约 3% 涨停即满分）+ 涨跌比 30 + 连板高度 20（8 板封顶）+ 昨日涨停今日表现 10（打板溢价）；五档：冰点/偏冷/中性/偏热/过热。附 30 日曲线 + 连板梯队分布。
- 实测（2026-09-30）：温度 51 中性 / 涨停 52 / 跌停 10 / 最高 7 板 / 打板溢价 +1.32%。

### M4 · 自选股工作台
- **新表** `watchlist(code, grp, note, cost_price, added_at)`；个股详情页「＋加自选 / ✓移出」（可录成本价）。
- **「我的自选」页**：分组筛选 + 搜索 + 浮动盈亏（**只给比例不给金额**——不连券商、无股数概念）+ 信号命中联查。
- **仅扫自选池**：仪表盘一键切范围（**范围开关只在仪表盘**，自选页专心做自选）。
- **关键**：选股**指纹含 scope + 自选内容摘要**，否则全市场/自选两份结果互相命中缓存显示错数据。

### M5 · 回测报告增强 + Excel 导出
- **报告维度**（纯聚合，主/渲染共用 `shared/reportCore.ts`）：分年/分月收益（复利口径）、持仓期分布（交易日分档 + 均收益）、**最大回撤区间**（峰值→谷底→收复/未收复）、离场原因构成、单笔盈亏极值。
- **导出 Excel(.xlsx)**：**零三方依赖手写 xlsx 生成器**（`strategy/xlsx.ts`，xlsx=ZIP+XML；本工程一贯「能自己写就不引三方」）。5 张表：回测摘要 / 分年 / 分月 / 交易明细（全量）/ 权益曲线。

### M6 · 数据韧性
- **日K host 级 failover**（v0.9.12）：腾讯 fqkline 主源 `proxy.finance.qq.com` + 备用 `web.ifzq.gtimg.cn`（实测老 host 已恢复可用、与主源 qfq **逐字节一致**），传输层失败自动切换——**同源同口径，不碰 LOCKED、不污染 qfq 库**。
- **明示数据源**：`DbStatus` 暴露 `dailySource/dailyBreaker/degraded`，仪表盘与设置页显示「日K源 腾讯财经·qfq 复权」，熔断时显式警示。
- **诚实边界（实测证伪，如实放弃）**：日K**没有第二个 qfq 源**（sina/tdx 均不复权，强行开 LOCKED 只会造空候选）；`amount` 源**结构性不提供**（腾讯/新浪日K都只有 6 字段，163/东财本机不可用）——故 amount 历史缺口当前网络下无源可补，非代码问题。

### ⚠️ 工程铁律修复：worker 静默打老产物
出包核对时发现 **worker 产物长期停留在旧版本**——`dist:win` 的构建流程**从不编译 worker**（worker 由 `tsconfig.worker.json` 产出），导致改 worker/strategy 的代码进不了安装包。**已修**：`build = vite build && tsc -p tsconfig.worker.json`。此后改 worker 后须核对 `dist-electron/src/main/workers/strategyWorker.js` 时间戳。

### 1.0 验证与诚实边界
- 三套 tsconfig（node/worker/web）typecheck 全绿；每个模块均以**真实数据实测**（真实行情库 / 真实新浪接口）而非仅编译通过为准。
- **未做/待后续**：参数敏感度网格扫描、多策略横向对比 UI（`report.ts` 有 HTML 对比报告但尚未接线到界面）；`fund` 资金流因子无数据源维持代理。

**升级提示**：安装 v0.9.19 后，先到「板块」页点一次「刷新板块」（板块评分轴依赖它），再到「回测」页跑一次回测即可体验 M5 报告与导出。
