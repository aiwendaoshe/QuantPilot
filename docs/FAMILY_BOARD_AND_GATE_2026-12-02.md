# 策略隔离榜单 + 家族评分 + 优先级门禁（v0.9.59）

日期：2026-12-02
范围：选股结果的**评分口径**与**展示结构**；不新增策略、不改撮合、不改回测净值基线。

---

## 一、问题复核：投诉成立，但成因比"评分有缺陷"更具体

原始判断：*"处于多头趋势的高位股（均线突破）评分碾压了处于超跌企稳的低位股（短期反转）。"*

逐条核对源码后，**结论成立，且能找到三处互相叠加的机制性原因**：

| # | 机制 | 事实（改造前） | 后果 |
|---|---|---|---|
| 1 | 单一评分尺子为趋势设计 | `weightedScore` 的 7 因子里 trend 0.25 + strength 0.15 + volume 0.15 = **0.55 权重奖励"已经涨上去"** | 反转票在 trend/strength 两轴天然低分，不是它差，是尺子只量一个方向 |
| 2 | 排序键含趋势轴 | `technicalScore` 只是剥掉板块轴，trend/strength 仍在 | 榜单名次直接由趋势强度主导 |
| 3 | **截断发生在跨族比较之后** | `aggregateSignals(all).slice(0, 20)` | 20 个名额被趋势票占满，反转票在**截断这一步**就被整族扔掉，前端想分视图也没料 |
| 4 | 前端又排了一次 | `stockStore` 里 `sort(by score).slice(0,20)` | 后端排好的顺序被前端按总分覆盖，反转票再被切一次 |

第 3、4 条是关键：**即使把评分改对，只要"跨族截断"还在，反转票照样看不见**。所以这次改造不能只改权重，必须把"先分族、再族内排序、再族内截断"这条链路打通。

> 另需如实说明：`短期反转(shortTermReversal)` 是 v0.9.53 的实验策略，**默认禁用**（`defaultEnabled=false`），
> 因此改造前视图B的实际内容来自 `断板反包 / N字反包 / 上升跌停反包`。
> 想让"短期反转"参与，请到「策略配置」里显式启用——它至今没有经过相关矩阵与成本验证，默认不开是刻意为之。

---

## 二、改造方案（三层，自下而上）

### 第 1 层：家族评分（`strategy/familyScore.ts`，纯函数）

族归属由 `SignalType` 单向映射，**注册表 meta.type 是唯一真源**：

```
trend / breakout        → trend     （视图A：趋势 / 突破）
reversal / limitdown    → reversal  （视图B：反转 / 反包）
```

**视图A · 趋势分**（沿用动量+量能口径，但把权重集中到这两项）：

| 因子 | 权重 | 说明 |
|---|---|---|
| 趋势排列/动量 | 0.30 | 均线多头 + 斜率 |
| 量能配合 | 0.25 | 量比归一 |
| 相对强度(20日) | 0.20 | 区间涨幅 |
| 资金流向(代理) | 0.10 | 无真实主力数据，价格派生 |
| 形态加成 | 0.10 | 策略命中给出的 patternBonus |
| 低波动 | 0.05 | 年化波动率倒数 |

板块轴**不参与排序**（回测拿不到历史板块真值，参与就等于"回测排的不是实盘那一榜"）。

**视图B · 反转分**（**刻意不含 trend / strength**，全部由决策日之前已发生的 K 线算出）：

| 因子 | 权重 | 计算口径 | 打满条件 |
|---|---|---|---|
| 超跌幅度 | 0.35 | 20 日累计跌幅 × 0.5 + 距 60 日最高收盘回撤 × 0.5 | 跌 30% / 回撤 40% |
| 企稳形态 | 0.30 | 收阳 35 + 收盘在日内区间位置 35 + 站上 MA5 20 + 近 3 日不创新低 10 | 四项全中 |
| 缩量程度 | 0.25 | 近 3 日均量 ÷ 前 20 日均量 | ≤0.5 倍打满，≥1.2 倍记 0 |
| 所处位置 | 0.10 | 60 日价格区间分位 | 越靠底部越高 |

设计取舍（写进代码注释，避免以后被"优化"掉）：
- 缩量分母用"回调期 vs 之前"，**放量下跌记 0 分**——那是恐慌抛售，不是缩量整理；
- 超跌用两个口径各占一半：短期反转看 20 日累计，反包类看距高点回撤，这样同一把尺子对两类策略都不失真；
- 权重是经验值，**没有做参数寻优**（做了就是过拟合到这段历史）。

### 第 2 层：分族聚合（`strategy/aggregate.ts` → `aggregateByFamily`）

```
按 family 分桶 → 桶内合并同股多策略 → 桶内按 familyScore 排序 → 每桶各自 slice(topN) → 拼回
```

关键点：
- **各族独立名额**，不再跨族抢 20 个位置；
- `totals` 记录**截断前**候选数，UI 如实显示"另有 N 只未展示"，不让用户把"只有 3 只"误读成"市场没机会"；
- 输出信号必带 `family`（缺失时由 type 反推兜底），否则 UI 分不出视图；
- 同股合并时主信号取**家族分更高**那条，保证"排第一的票，卡片上展示的就是它自己的雷达/理由"。

### 第 3 层：家族健康度 + 优先级门禁（`strategy/familyHealth.ts`）

原健康度只给"某一个策略"的结论（取决于上次样本外检验跑的是谁）。改造后按家族归集证据：

| 输入 | 归集规则 |
|---|---|
| 样本外检验（walkForward） | 仅当 `strategyId` 属于本族才计入 |
| 参数稳健性（paramRobustness） | 同上 |
| 合并 | 任一红灯 → red；两项都绿 → green；有证据未全绿 → yellow；无证据 → **unknown** |

门禁规则（只有 red 才生效）：

| 情形 | 门槛 | 结果 |
|---|---|---|
| 仅趋势族红 | 趋势族 `highRisk=true` + 后置；反转族 `pinnedFirst=true` + 置顶 | 展示顺序反转，趋势行带「高风险」 |
| 仅反转族红 | 对称处理 | 同上 |
| 两族都红 | 都标高风险，**都不置顶** | 没有"更安全的一边"可指，就不指 |
| 某族 unknown / yellow | **不生效** | 不拿"没证据"当"有问题"，宁可不降级 |

头部分别点名证据来源（如"样本外检验 · 均线放量突破"），不冒充全族结论。

### 前端：两个独立视图（`Dashboard.vue` + `StockCard.vue`）

- 顶部两个 tab（视图A / 视图B），顺序由门禁决定（置顶族排第一）；
- 表格列**按族变化**：视图B 只有 超跌 / 企稳 / 缩量 / 位置 四列，不出现"趋势/强度"；
- 反转族卡片**不画 7 因子雷达**（那套雷达含趋势 0.25 + 强度 0.15），改画四因子横条 + 原始值；
- 分数显示家族分，7 因子总分保留在 `title` 里可追溯；
- 门禁未生效时显式写"为什么没生效"，不静默。

### 资金路径隔离（本次最容易出事的地方）

`runScreener(req, topN, { familySplit })`：

| 调用方 | 口径 | 理由 |
|---|---|---|
| 仪表盘（IPC `screener:run`） | `familySplit: true`（默认） | 分族、每族 topN |
| 纸面日流水线 `paperDailyService` | `familySplit: false` | **资金路径**，保持 v0.9.58 逐字行为 |
| 定时通知 `schedulerService` | `familySplit: false` | 同上 |
| 信号冻结 `signalJournalService` | `familySplit: false` | 同上 |

分族后候选最多 2×topN，若让模拟盘也吃这份结果，"每天买什么"会跟着变——那是资金路径的行为变更，必须显式 opt-in。并发锁也记住了口径，避免两种口径互相复用结果；指纹 key 同样含口径标记，否则会互相命中缓存。

---

## 三、验证

专项 `_smoke/verify-v0959.mjs`：**68 PASS / 0 FAIL**。

| 组 | 断言要点 |
|---|---|
| A | trend/breakout→trend、reversal/limitdown→reversal |
| B | 动量/量能高者分更高；全 100→100（权重和为 1）；不含板块轴 |
| C | 反转四因子无 trend/strength；跌深→超跌分升；缩量→缩量分升；收阳→企稳分升；同输入可复现 |
| D | 注解后在信号上落 family / familyScore / familyFactors；缺省退回总分 |
| E | **30 趋势 + 30 反转、topN=20 → 两族各 20**；旧单榜前 20 **全是趋势票**（复现投诉）；同股合并 hits=2 且主信号取家族分高者 |
| F | 同族证据才计入；趋势红不污染反转；无证据→unknown |
| G | 单族红→高风险+另一族置顶；两族 unknown→不生效；两族红→都不置顶 |
| H | 真实注册表族归属（8 个策略逐个核对） |
| I | 源码锚点 17 条（双视图文案、反转列、前端不再二次截断、三条链路都注解、资金路径走单榜…） |
| J | 健康度端到端带 families + 门禁字段 |

工程检查：`typecheck` / `lint` / `build` 全 0；全量回归 **40 套 · 36 PASS / 4 FAIL**。

4 个 FAIL 全部是历史遗留，与本次改动无关（可用 `git diff` 证明这些文件未被本次触碰）：

| 套件 | 失败内容 | 性质 |
|---|---|---|
| `verify-journal-v0931` | 3 条源码锚点（`computeFacts`/`FactCaches` 仍在旧文件里找，实际已迁到 `journalFacts.ts`） | v0.9.33 起就过期 |
| `verify-journal-v0932` | 1 条锚点（`computeWindowSensitivity` 已改 Worker 路径） | 同上 |
| `verify-journal` | 运行到第 5 节崩溃 `screeningSql is not a function` | v0.9.52 已记录 |
| `verify-ui-v0937` | 6 条导航分组断言（当前 7 组 / 19 项，测试写死 6 组 / 16 项；`/guide` 是 v0.9.58 新增） | 规格已变 |

回归中只改了两处**测试自身**，均在报告中留痕，不是放宽标准：

1. `verify-v0958` 的 `E4「表格视图包含评分条」`：评分条基准从全局 `maxScore` 改为族内 `maxFamilyScore`（两族分数不可比，共用一个刻度会让条长失真）。断言意图不变——表格里必须有评分条，且必须是新刻度。
2. `verify-v0958` 的 `D5「无残留 Markdown 粗体」`：本轮在操作必读里新增的一句说明误用了 `**`，已改成纯文本（是修文案，不是改断言）。

---

## 四、已知边界与未做的事（不粉饰）

1. **回测撮合仍用 7 因子技术分**（`rankScoreOf`），榜单已切家族分——两者当前不同口径。
   不改的理由：`generate_signals` 的排序键被六项作弊检测与全部历史净值锚定，动它会一次性改写所有基线数字，
   必须单独开一个验证轮（含新旧净值对照、作弊检测逐字复核），不能混在展示改造里偷偷改。
   `familyScore` 本身**可复算**（只用已发生 K 线、不含板块），具备未来接入条件。
2. **权重是经验值**，未做参数寻优；分族后各族样本更少，统计功效低于全集。
3. **家族健康度依赖已有检验缓存**：没跑过样本外 / 参数稳健性时两族都是 `unknown`，门禁不生效。
   "没生效"会显示在页面上，不会假装成"已评估且安全"。
4. **反转四因子对反包类是近似口径**：断板/N字/上升跌停本质是强势股回调后的二次启动，
   其"超跌"实际是"距 60 日高点回撤"，与短期反转的"20 日累计跌幅"共用同一轴但含义略有差异，
   已在因子 `value` 里同时显示两个原始值。
5. 分族榜单**不构成买入建议**，门禁只是排序与提示，不产生"该买/该卖"结论。

---

## 五、涉及文件

新增：
- `strategy/familyScore.ts`（家族归属 + 两套评分 + 注解）
- `strategy/familyHealth.ts`（按族归集证据 + 门禁）
- `_smoke/entry-v0959.ts`、`_smoke/verify-v0959.mjs`

修改：
- `strategy/aggregate.ts`（`aggregateByFamily`，`aggregateSignals` 行为不变）
- `strategy/health.ts`（`families` 字段，与 overall 并列）
- `src/shared/types/signal.ts`（`StrategyFamily` / `FamilyFactor` / Signal 三字段）
- `src/shared/types/strategyHealth.ts`（`FamilyHealth` / `FamilyHealthView`）
- `src/shared/types/ipc.ts`（`ScreenResult.familyTotals` / `activeFamilies`）
- `src/main/workers/strategyWorker.ts`（三条链路注解 + 分族聚合 + 口径分支）
- `src/main/workers/protocol.ts`（`familySplit`）
- `src/main/services/strategyService.ts`（口径开关、并发锁、指纹、兜底路径）
- `src/main/services/strategyHealthService.ts`（注入注册表）
- `src/main/services/paperDailyService.ts` / `schedulerService.ts` / `signalJournalService.ts`（显式单榜）
- `src/renderer/src/views/Dashboard.vue`（双视图 + 门禁横幅）
- `src/renderer/src/components/StockCard.vue`（反转族改画因子条）
- `src/renderer/src/stores/stockStore.ts`（不再二次排序/截断）
- `src/renderer/src/views/Guide.vue`（操作必读同步）
