# LightGBM LambdaRank 排序增强模块（v0.9.56）

> 版本：**v0.9.56** ｜ 日期：2026-12-02 ｜ 类型：信号链末端排序层（**不新增独立策略**）
> 数据口径：生产库 `quantpilot.db`，日 K 2023-10-09 ~ 2026-12-02（766 交易日）
> 全程 paper / 离线研究，**不接真实资金，不构成投资建议**

---

## 0. 一页结论（先说诚实边界）

| 项目 | 结果 |
|---|---|
| 排序层形态 | `generate_signals` 末端**可选注入**重排，成员集合严格不变，只改「先买哪些」 |
| 训练数据 | 666 个交易日 group / 86,823 行 / 300 只池 / 23 维特征（含 17 行业哑变量）|
| 切分 | **Purged Split**：train 2024-01-03~2025-11-28，embargo 10 交易日，valid 2025-12-15~2026-11-13；禁止随机切分 |
| 验证集 NDCG@10 | **0.366175** vs 随机排序 0.342289（+0.0239）|
| 显著性 | 配对单侧 t 检验 **p=0.01624**、整体置换检验 **p=0.00995**，两项均 < 0.05 → **显著** |
| 头部 10% 平均未来 5 日收益 | 排序 **+0.4494%** vs 基线（原始得分取头部）**-0.0579%**，差 **+0.5072pp** |
| 过拟合判定 | 按用户判据「不显著才移除」→ 本次**显著**，标记 **「排序层有增量信息」** |
| ⚠️ 经济性反证 | 平均头部换手率 **2.41% → 24.21%（约 10 倍）**；NDCG 增量极小、幅度未做多重检验校正 |
| 行业集中风险 | 排序前后最大单一行业占比均 **30.0%**，WARN 期数 **0 → 0**，**未引入新集中风险** |
| 生产状态 | **默认禁用**（不传 `rankScores` 即零行为影响）；六项作弊检测数值逐字不变 |
| 建议 | 保留模块与研究结论，但**不建议据此直接启用实盘**：换手成本很可能吃掉全部增量；需先做成本扣除的净值对照 |

---

## 1. 数据前提核查（先证伪，再落地）

只读探针 `_smoke/probe-rank-data.mjs` 实测生产库，用户假设与磁盘实况有 4 处偏差，全部如实纠偏、绝不造数：

| 用户假设 | 磁盘实况 | 处理 |
|---|---|---|
| 「阶段二 = 首板回调」策略 | **不存在**。项目「阶段二」是 `phase2Strategies()` 的 6 大策略；最接近的是 `LimitUpReversal`（断板反包：首板后 2–5 日回调反包） | 用 `strategy/limitup.ts` 同源涨停判定（`isLimitUpStrict` / `limitUpRatio`）构造**真实首板事件特征**：命中 = 1、**无事件填 0**（覆盖率 4.11%）|
| 输入特征「换手率」 | `daily` 表只有 `code,date,OHLCV,amount,preClose`，**没有换手率** | `turnover_proxy` = 当日成交量 / 过去 20 日均量（相对活跃度代理），显式命名 + 报告标注「非真实换手率」 |
| 输入特征「流通市值对数」 | `stock_mktcap` 表**只有 3 行**当日快照，无法覆盖 | `log_mktcap_proxy` = ln(当日成交额 amount)（流动性规模代理），显式标注「非流通市值对数」 |
| 行业分类（申万） | `stocks.industry` 覆盖 **0/5566**；`financial_factors.industry` 129 类、覆盖 65.8%（东财 BOARD_NAME） | 用 **PIT 严格 `< T`** 的 `financial_factors.industry`，缺失归「(未分类)」；如实标注**非申万** |
| 2019 起样本 | 日 K 最早 **2023-10-09**（上一轮已证伪） | 用可得全区间；标签需未来 5 日，故有效样本到 2026-11-13 |

已有能力复用：`qualityGrowthData.pitFactorAt`（严格 `announce_time < T`）、`delistGuard.isRiskName`、`indicators` 涨停判定、`dbPool.loadBacktestPoolAt`（唯一取池入口）。

---

## 2. 数据准备（`scripts/export-rank-dataset.ts`）

```
npm run rank:dataset        # 只读生产库 → _smoke/out-rank/dataset.jsonl
```

- **每行 = 一个「交易日 × 候选股票」样本**，字段：`date, code, qg_score, first_board, mom20, vol60, turnover_proxy, log_mktcap_proxy, industry, fwd5, label`
- 按**交易日分组**：同一日的股票在同一 group（LightGBMRanker 的 `group` 参数），666 组全部 ≥5 只
- **标签**：未来 5 个交易日横截面收益率（`close[T+5]/close[T]-1`）按当日排名分 **5 档**（0 最差、4 最好），分布 17,664 / 17,347 / 17,361 / 17,347 / 17,104，接近均匀
- **质量成长得分**：行业内四因子（ROE / 毛利率 / 营收同比 / 净利同比）百分位 → 质量·成长等权，与阶段一 `qualityGrowthPortfolio` 同口径
- **防未来函数**：每个 bar 索引 i 的特征只用 `bars[0..i]`；PIT 严格 `< T`；`fwd5` **只作标签不进特征**；行业哑变量列集合只在**训练样本**上拟合（不借用验证期行业集合）
- 剔除计数如实记录：ST 19 只、上市不足 90 交易日 938 次、历史不足 61 根 25,431 次、PIT 未知 426 次、无未来标签 1,385 次

---

## 3. 训练与验证（`scripts/train_lambdarank.py`）

```
py -3 -m pip install lightgbm     # 环境原缺，已装 4.7.0
npm run rank:train                # → rank_report.json / rank_scores.jsonl / lambdarank_model.txt
```

### 3.1 Purged Split（禁止随机切分）

| 段 | 区间 | 交易日组 | 样本行 |
|---|---|---|---|
| 训练 | 2024-01-03 ~ 2025-11-28 | 461 | 59,780 |
| **purge** | 训练尾部剔除 5 日（标签窗口会跨过切分点）| — | — |
| **embargo / gap** | 2025-12-01 ~ 2025-12-12（**10 交易日**）| — | 0 |
| 验证 | 2025-12-15 ~ 2026-11-13 | 195 | 25,730 |

用户要求「两者之间至少 5 交易日 gap」，实际取 **purge(5) + gap(5) = 10 个交易日 embargo**，更严：既留出 gap，又把标签窗口 `T+5` 完整关在训练期内。断言 `trainTo < validFrom`、`embargoDays ≥ gap`、训练/验证集合无交集、`group` 样本数守恒，全部为真（见 `rank_report.json.assertions`）。

### 3.2 模型

`LGBMRanker(objective='lambdarank')`，300 trees / lr 0.05 / 31 leaves / min_child_samples 30 / seed 42；23 维特征 = 6 数值 + 17 行业哑变量。特征重要度（gain）前 5：`vol60` 3462、`qg_score` 2422、`log_mktcap_proxy` 2361、`mom20` 2288、`turnover_proxy` 1124 —— 排序主要由**波动率与规模代理**驱动，质量成长得分只排第 2，这点应与「排序层服务于质量成长」的初衷一并如实看待。

### 3.3 验证集结果

| 指标 | 模型 | 基线 | 差 |
|---|---|---|---|
| NDCG@10（逐日均值） | **0.366175** | 0.342289（随机排序） | **+0.023886** |
| 头部 10% 平均未来 5 日收益 | **+0.4494%** | -0.0579%（按 `qg_score` 取头部） | **+0.5072pp** |

显著性检验（200 次置换，两项取严、都需 p<0.05）：
- 逐日配对单侧 t 检验：`t=2.1538`，**p=0.016245**
- 整体置换检验：**p=0.009950**

> ★ 首跑曾出现 NDCG 全 0 / tStat=NaN，定位为**计算 bug**：理想 DCG 误用 `argsort(-arange)` 取到了最小标签（每天前 10 恰全是 label 0 → gain 全 0）。已改为直接按标签降序取前 k 计算 ideal，**未放宽任何判定**。按铁律：测试失败先查根因，绝不把故障当「策略无效」上报。

---

## 4. 排序层介入方式（信号链末端）

**不新增 `StrategyBase` 子类**，只在 `generate_signals` 产出 `signals` 之后插入稳定重排：

- `strategy/rankLayer.ts`：`applyRankLayer()` 纯函数 —— 有打分者按分数降序（同分保持原序），无打分者整体后置且保持原序；**成员集合严格不变**（内部多重集自检，不一致则退回原序）
- `strategy/engine/signals.ts`：`GenerateSignalsInput` 新增可选 `rankScores`；不传 = 与 v0.9.55 **逐字一致**
- `src/shared/types/backtest.ts` / `strategy/backtest.ts`：`BacktestOptions.rankScores?: Map<date, Map<code, score>>`，按**当前决策日**注入，禁止用未来日期的打分
- `strategy/rankScoreStore.ts` + `npm run rank:import`：打分落 `rank_scores` 表，带 `as_of`（训练右界 2025-11-28）、`model_hash`（`dbd8f87c83e145d3`）、`source`、`created_at`；主键含哈希 → 换模型留旧分数可回溯，重复导入幂等（25,730 行两次一致）

**「买什么」不变、「先买哪些」变**：`selected`（topN 截断后）先定集合，排序层只排列；`signals_to_orders` 按 signals 顺序分配预算，因此顺序即仓位优先级。专项验证断言 `unchangedSet` 195 期全真。

---

## 5. 可审计归因输出（`_smoke/out-rank/rank-attribution.json`）

真跑 195 个验证交易日，每日按原始质量成长得分取 Top30 作为「已决定买什么」的候选，注入当日 LambdaRank 打分：

| 指标 | 排序前 | 排序后 |
|---|---|---|
| 头部组合平均自身换手率 | **2.41%** | **24.21%**（+21.80pp）|
| 最大单一行业占比 | 30.0%（半导体/电池）| 30.0% |
| 行业集中 WARN（>40%）期数 | 0 | 0 |
| **是否引入新行业集中风险** | — | **否**（`newConcentrationRisk=false`）|
| 头部 Top10 组合平均重合度 | — | 34.31%（即换掉了约 2/3 的「先买名单」）|

**行业分布对比（聚合头部 Top10 计数，delta 最大的 5 个）**

| 行业 | 排序前 | 排序后 | delta |
|---|---|---|---|
| 半导体 | 296 | 95 | **-201** |
| 电池 | 354 | 176 | **-178** |
| 通信设备 | 30 | 173 | **+143** |
| 专业工程 | 2 | 124 | **+122** |
| 电力 | 87 | 202 | **+115** |

排序层把头部从「半导体+电池」显著搬向「通信设备+专业工程+电力」，但**最大占比仍是 30%**，没有把组合压到单一行业 >40%，因此未引入新的行业集中风险。不过这也是一次明显的行业风格漂移，须与主子的配置意图一并审视。

---

## 6. 过拟合防护判定

按用户规则：**NDCG 是否显著优于随机排序（p<0.05），不显著则标记「排序层无增量信息，建议移除」、不强行保留**。

本次两项检验均显著 → verdict = **「排序层有增量信息」**，`recommendEnable` 仅在「显著 且 头部收益优于基线」时为真，逻辑由专项断言守护（不允许造绿）。

**但必须如实补充三条限制**（统计显著 ≠ 经济可用）：

1. **增量幅度极小**：NDCG 只比随机高 0.0239（约 7% 相对），头部 10% 未来 5 日收益只多 0.507pp；未做多重检验校正，也未做多 seed / 多切分点的稳健性检验。
2. **换手代价约 10 倍**：头部自身换手率 2.41% → 24.21%。按项目既有成本口径（佣金+印花+滑点），这个增量很可能被交易成本吃光，甚至转负。本报告**未做成本扣除的净值对照**，因此不能宣称净收益改善。
3. **特征驱动与初衷不符**：重要度前 2 是 `vol60` 与 `log_mktcap_proxy`（代理字段），`qg_score` 只排第 2；模型学到的更像是「低波 + 大规模」的排序，而非质量成长增强。

**落地建议**：模块保留（显著、可审计、默认禁用），但**不建议据此启用实盘**。下一步应先做「成本扣除后带/不带排序层的净值对照」与多 seed 稳健性检验，再决定是否切换生产开关。

---

## 7. 验证清单

| 项 | 结果 |
|---|---|
| 排序层专项 `verify-rank.mjs` | **40 PASS / 0 FAIL**（A 数据/group、B Purged、C 显著性、D 归因、E 注入对照、F 重合度、G 落表回读）|
| 六项动态作弊检测 | **PASS 4 / WARN 2 / FAIL 0**、`pause=false`；492 笔、9.48pp、-29.76% 与 v0.9.48 基线**逐字不变** |
| typecheck / lint / build | 见交付说明 |
| 全量回归 | **37 套 · 33 PASS / 4 FAIL**；4 个用 `git stash` 撤改动对照证明：撤掉本轮改动后同样 FAIL 且失败项一致（journal-v0931 82/3、v0932 80/1、`screeningSql is not a function`、ui-v0937 45/5）→ **历史遗留，非本轮引入** |
| 本轮引入的问题 | ① NDCG ideal DCG 计算 bug（已修，未放宽判定）；② 行业哑变量借用全量行业集合（已收紧为只在训练样本拟合）；③ 专项 E 段断言假设错误（topN 原口径应是 score 降序+代码升序，已纠正假设而非放宽标准）；④ 换手率口径（改为各自链自身换手）|

---

## 8. 交付物与复现

```
npm run rank:dataset    # 导出训练数据（只读生产库）
npm run rank:train      # Purged Split + LGBMRanker + 显著性检验
npm run rank:import     # 打分落 rank_scores 表（幂等、带 as_of / model_hash）
```

- 代码：`strategy/rankLayer.ts`、`strategy/rankScoreStore.ts`、`strategy/engine/signals.ts`（末端注入）、`strategy/engine/types.ts`、`strategy/backtest.ts`、`src/shared/types/backtest.ts`
- 脚本：`scripts/export-rank-dataset.ts`、`scripts/train_lambdarank.py`、`scripts/import-rank-scores.ts`
- 产物：`_smoke/out-rank/dataset.jsonl`、`rank_report.json`、`rank_scores.jsonl`、`rank-attribution.json`、`lambdarank_model.txt`
- 验证：`_smoke/verify-rank.mjs`、`_smoke/entry-rank.ts`

---

## 9. 残余（如实留着）

- 换手率 / 流通市值仍是**代理**，非原始字段；若将来接入真实流通股本应重训并重跑全部结论
- 行业分类为东财 BOARD_NAME（PIT 对齐），非申万一级/二级
- 「首板回调」无同名策略，首板事件为 `limitup.ts` 同源判定的近似（覆盖率仅 4.11%）
- 验证集尾段 2026-11-14 ~ 2026-12-02 因无完整未来 5 日标签未纳入
- 未做成本扣除净值对照、未做多 seed / 多重检验校正；4 个历史回归 FAIL 未修（不与本轮混淆）
- 排序层**默认禁用**，生产回测不传 `rankScores` 时与 v0.9.55 完全一致
