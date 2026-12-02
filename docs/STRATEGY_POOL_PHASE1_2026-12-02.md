# 策略池阶段一 · 去重 / 路由 / 首个低相关候选（2026-12-02）

> **版本**：v0.9.53
> **硬约束遵守**：阶段零「不写新策略代码」的约束在本轮随进入阶段一解除；本轮写了一个**默认禁用**的实验策略，不进任何预设、不改任何既有策略判定逻辑。
> **不构成投资建议**。本报告是技术状态评估，不预测走势、不承诺收益，全程 paper / 仿真口径，不连券商、不动真实资金。

---

## 0. 开场先纠错：优先级 1「行业轮动」的数据前提不成立

阶段零报告 §4 把「行业轮动 / 板块相对强弱」列为优先级 1，理由写的是「数据已在库，无新增数据源」。**本轮用只读探针实测，这个假设是错的**：

| 探针项 | 实测结果 | 含义 |
|---|---|---|
| `sectors` 表 | 49 行，`updated_at` **只有 1 个值**（`2026-12-01T15:32:51.697Z`） | 当日快照，无历史时序 |
| `sectors.change_pct` | 49 个板块各自的当日涨幅 | 拿它回测历史交易日 = **未来函数** |
| `stocks.industry` | 覆盖 **0 / 5566 只** | 无行业分类可用 |
| `sector_members` | 2835 行，当前成分 | 无历史成分版本 = **幸存者偏差** |
| `daily` | 3,929,394 行，2023-10-09 ~ 2026-12-02 | 唯一可用于历史回测的数据 |

**结论**：行业轮动若用现有板块表回测，就是 v0.9.46~48 花三个版本修掉的那类错误（未来函数 / 幸存者偏差）。因此按报告 §4 的优先级顺序顺延到**优先级 2「横截面短期反转」**（只需日 K，数据齐全）。本轮**没有编造任何板块历史数据**。

探针脚本：`_smoke/probe-sector-history.mjs`（只读）。

---

## 1. 变更 1 · 去重（不改判定，历史数值零变化）

阶段零审计 1.3 实证 `MaBullish` 与 `MaVolume` 判定逐字等价（766 日日收益 r=1.0000），是同一策略的马甲。

**为什么不改判定逻辑**：改判定（比如把只写进文案的 `slopeUp` 真正纳入 if）会改变 `maVolume` 的历史回测数值，进而破坏阶段二六项作弊检测的逐字可比基线与阶段零报告的可复现性。本轮选择**元数据层去重**：

| 改动 | 文件 | 内容 |
|---|---|---|
| 元信息加 `aliasOf` | `src/shared/types/strategy.ts` | `StrategyMeta.aliasOf?: StrategyId`，缺省 = 独立策略 |
| 声明同源 | `strategy/MaVolume.ts` | `aliasOf: 'maBullish'`，描述里写明「判定逐字等价、r=1.0000、仅为兼容配置保留」 |
| 去重工具 | `strategy/routing.ts` | `independentStrategies()` 按 aliasOf 归一（带循环别名防护）；`dedupSummary()` 输出名义/独立/别名清单 |
| 注册表导出 | `strategy/registry.ts` | 导出上述工具 |

**验证**：生产策略名义 7 条 → 独立 **6** 个；`maBullish` / `maVolume` 回测数值（收益 -78.93%、夏普 -3.481、成交 642）与阶段零**逐字一致**。

> 诚实说明：这是「口径去重」，不是「删掉一个策略」。两个条目仍保留，以兼容已保存的用户配置和 UI 下拉；统计与汇报时按 6 个独立策略计。

---

## 2. 变更 2 · 配置驱动路由层（接口预留，默认无副作用）

阶段零审计 3 的结论：路由层「缺失 + 硬编码」——`strategyService.ts:114` 唯一启停依据是 `config.enabled`，`resonance.ts` 的 `TrendState` 不决定策略启停，新增策略要改四处。

本轮把规则外置，**默认关闭，不改变现有行为**：

| 改动 | 文件 | 内容 |
|---|---|---|
| 纯函数路由 | `strategy/routing.ts`（新增） | `resolveRoute(config, state)`：`enabled=false` → 恒返回 `null`（调用方沿用 config.enabled）；命中规则 → 去重后的策略集；未知态按 `unknownState: keep/none` 兜底 |
| 配置段 | `config/strategy.yaml` | 新增 `routing: { enabled: false, unknownState: keep, rules: [] }`，附格式示例 |
| 配置解析 | `strategy/engine/config.ts` | `StrategySpec.routing` 类型 + `mergeSpec` 白名单解析（非法规则丢弃、不静默放大） |

**关键纪律**：
- 路由层**不自己判定市场状态**，只消费外部传入的标签（状态判定是 resonance/信号侧职责，不在这轮凭空发明）
- 默认 `enabled=false`，对现有选股/回测行为**零影响**（冒烟验证 6 项断言）
- 不把「切状态」包装成能救回旧策略——阶段零实证旧策略逐年全负、整体无 alpha

---

## 3. 变更 3 · 首个低相关候选：短期反转（实验策略，默认禁用）

### 3.1 实现

`strategy/ShortTermReversal.ts`（新增），只用单只股票截至决策日的日 K，零外部依赖：

1. 过去 `lookback`（默认 20）日累计跌幅 ≤ `maxDropPct`（默认 -15%）——超跌
2. 今日收阳（close > open）——日内止跌企稳
3. 今日非跌停（close > preClose × (1-9.5%)）——排除买不到的跌停板
4. 收盘价站上 MA5——短线转强确认

评分走 `computeBreakdown` + `weightedScore`，与其余策略同一量纲。

### 3.2 默认禁用的两道保险

- `StrategyBase` 新增 `defaultEnabled: boolean = true`，`ShortTermReversal` 覆盖为 `false`
- **为什么必须这么做**：老用户升级后 `store.configs` 里没有新策略 id，`buildStrategies` 会走基类默认。若基类默认 true，实验策略会被**悄悄启用**——等于未经实测就上线。冒烟专门验证了「既有 7 个策略默认仍启用、实验策略默认 false」

### 3.3 接入点（验证路由层预留）

新增策略只改了：类型联合 `StrategyId`、常量映射（中文名/短名）、`registry.ts` 注册——**没有改任何调度分支代码**（Worker 选股、主进程兜底、回测、个股详情都走 `allStrategies()` 自动包含）。这正是阶段零审计 3 要的「新增策略不必改四处硬编码」的落点验证。

### 3.4 相关矩阵实测（生产 runBacktest 真跑）

数据：766 对齐交易日、120 只区间全景池、85,118 根 bar，成本假设与阶段零一致。

| 策略 | 总收益 | 夏普 | 成交笔数 |
|---|---:|---:|---:|
| 均线多头 | -78.93% | -3.481 | 642 |
| 趋势延续 | -52.29% | -2.401 | 310 |
| 断板反包 | -15.32% | -1.568 | 96 |
| N字反包 | -83.80% | -5.209 | 515 |
| 海龟突破 | -84.85% | -4.729 | 744 |
| 均线放量突破 | -78.93% | -3.481 | 642 |
| 上升跌停反包 | +0.99% | -1.073 | 8 |
| **短期反转（实验）** | **-17.91%** | **-0.725** | **382** |

**短期反转 vs 七策略 Pearson**：

| 对比策略 | r |
|---|---:|
| 均线多头 | 0.1159 |
| 趋势延续 | 0.0852 |
| 断板反包 | 0.0803 |
| N字反包 | 0.1784 |
| 海龟突破 | 0.1270 |
| 均线放量突破 | 0.1159 |
| 上升跌停反包 | 0.0253 |

**最大 |r| = 0.1784**，远低于 0.7 高同质阈值 → **低相关假设成立**（与阶段零趋势簇的低~中相关 0.12~0.54 形成对比）。

> ⚠️ **必须同时说清楚**：低相关 ≠ 能赚钱。短期反转本身在本区间也是亏的（-17.91%，夏普 -0.725），只是亏损幅度显著小于趋势簇。它可能只是一个「亏得不一样」的收益来源，而不是 alpha。是否启用必须再做样本外/参数稳健性检验，本轮**不启用、不推荐**。

---

## 4. 验证清单（端到端）

| 项 | 结果 | 证据 |
|---|---|---|
| 阶段一专项冒烟 | **23/23 PASS** | `_smoke/verify-phase1.mjs` → `out-phase1/phase1-result.json` |
| 六项动态作弊检测 | **PASS4 / WARN2 / FAIL0、pause=false**，数值逐字不变 | `_smoke/verify-cheat.mjs` → `out-cheat/run-p1.log`（492 笔、9.48pp、-29.76% 等与 v0.9.48 基线一致） |
| 七策略历史回测数值 | **逐字不变** | 阶段一冒烟 E 段 vs 阶段零报告 §1.1 |
| typecheck | exit 0 | `out-phase1/typecheck-final.log` |
| lint | exit 0 | `out-phase1/lint.log` |
| build | exit 0 | `out-phase1/build-app.log` |
| 全量回归（33 套 verify） | **29 PASS / 4 FAIL** | `out-phase1/regression-summary.json` |

### 4.1 四个回归 FAIL 的对照结论（不假绿、不放宽）

4 个失败：`verify-ui-v0937`、`verify-journal-v0931`、`verify-journal-v0932`、`verify-journal`。

用 `git stash` 撤掉本轮全部 tracked 改动后**同样跑这 4 个**，结果：

| 脚本 | 撤掉改动后 | 本轮改动后 | 结论 |
|---|---|---|---|
| verify-ui-v0937 | exit=1（6 处 FAIL：导航分组数、关于页角标） | exit=1（5 处 FAIL） | 历史遗留（导航结构在 v0.9.52 关于页改动后已变，旧断言未更新） |
| verify-journal-v0931 | exit=1（4 处 FAIL：源码锚点） | exit=1（3 处 FAIL） | 历史遗留 |
| verify-journal-v0932 | exit=1（2 处 FAIL） | exit=1（1 处 FAIL） | 历史遗留 |
| verify-journal | exit=1（`screeningSql is not a function`） | 同 | 历史遗留（脚本调用的 API 已不存在） |

**证据**：`_smoke/out-phase1/contrast-*.log`。四者在无本轮改动时同样红，故不是本轮引入的回归。本轮不改这些历史脚本的断言（按铁律「不放宽标准」），如实记录为遗留项。

> ⚠️ 注意：这 4 个脚本此前版本报告里写「全过」，但本轮实测（含无改动对照）显示它们已红。说明此前「全过」的结论有有效期、已过期——以本轮对照实测为准。

---

## 5. 产物清单

| 类型 | 文件 |
|---|---|
| 新增策略 | `strategy/ShortTermReversal.ts` |
| 新增路由 | `strategy/routing.ts` |
| 修改 | `src/shared/types/strategy.ts`（aliasOf）、`src/shared/types/signal.ts`（StrategyId）、`src/shared/constants/strategies.ts`（名称/短名）、`strategy/MaVolume.ts`（aliasOf 声明）、`strategy/StrategyBase.ts`（defaultEnabled）、`strategy/registry.ts`（注册+导出）、`strategy/engine/config.ts`（routing 解析）、`config/strategy.yaml`（routing 段） |
| 验证脚手架 | `_smoke/entry-phase1.ts`、`_smoke/verify-phase1.mjs`、`_smoke/probe-sector-history.mjs`、`_smoke/run-regression-phase1.mjs` |
| 验证产物 | `_smoke/out-phase1/{phase1-result.json,regression-summary.json,run.log,run-final.log,contrast-*.log}` |

---

## 6. 诚实边界与残余

- **行业轮动未实现**：数据不支持历史回测，未编造板块历史；若真要做，需先补「带时间戳的板块成分 + 板块日收益」数据集，属独立数据工程。
- **短期反转默认禁用、不推荐**：低相关已实测，但全区间仍亏、夏普负；未做样本外与参数稳健性检验。
- **路由层是接口预留**：默认关闭，未接任何市场状态判定；不构成「按状态切换就能提高收益」的暗示。
- **去重是口径去重**：两个马甲条目仍保留以兼容配置，统计按 6 个独立策略。
- 生产库 `financial` 表仍不存在（`financial 0 行`），财报事件策略（优先级 3）未启动。
- 4 个历史遗留回归 FAIL 未修（与本轮无关），不隐藏、不放宽断言。
- 全程 paper / 仿真；不预测走势、不承诺收益、不构成投资建议。
