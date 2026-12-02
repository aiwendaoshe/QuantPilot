# 阶段 A · 静态审计（六维度，只读）· 改造验收 20261202-204208

> 依据 `quant-audit-and-guard` 阶段 A；本轮只读复验，未运行新回测、未修改生产代码。

| 维度 | 结论 | 证据 |
|---|---|---|
| 1 数据层 · 复权口径 | 通过（沿用既有） | `strategy/backtest.ts` 全链路同一口径；作弊检测第 4 项逐笔 492 笔 PASS |
| 1 数据层 · 时点股票池（幸存者偏差） | **通过** | `loadBacktestPoolAt(db, limit, {asOf, endDate})`；`asOf` 与 `barsAsOf` 解耦；退市样本 9 只、IPO 4 只上市前无成交；入口 8/8 |
| 1 数据层 · 停牌/流动性 | 通过（有披露） | 取池含新鲜度/成交量约束；退市样本保底配额 8/120 属**有意过采样**，已在 PoolInfo.note 明示 |
| 1 数据层 · 财务公告日 PIT | **部分** | 质量成长 `pitFactorAt` 严格 `announce_time < T`；作弊检测第 2 项 `snapshotAt` 用 `noticeDate <= asOf`（同日公告视为已知）→ **两套口径不完全一致，须显式披露** |
| 2 回测引擎 · 单一撮合真源 | 通过 | 全部复验走同一 `runBacktest`；`rank:economics` 4 次真跑未另建引擎会话，`ledgerGap` 全 0 |
| 2 回测引擎 · 信号时间戳 | 通过 | `Trade.signalDate` 覆盖 492/492，违规 0；`barsUpTo` 强制 `date <= 当日` |
| 2 回测引擎 · 成本完整性 | 通过 | `commissionRate/minCommission/stampTaxRate/slippage/impactCoef/fillPriceMode` 六项齐备（`config/strategy.yaml:70-78`） |
| 2 回测引擎 · A 股规则 / 容量 | 通过 | T+1、涨跌停、100 股整手、`maxVolumePct=0.05`，作弊检测第 1/4 项 PASS |
| 3 一致性 · 信号单一真源 | 通过 | `strategy/engine/signals.ts` 的 `generate_signals` / `signals_to_orders`；零 `mode` 分支（剥离注释后断言） |
| 3 一致性 · 回测/仿真口径 | 通过 | 排序层按决策日注入 `rankScores`，默认零影响；六项作弊数值与基线 `identical=True` |
| 4 风控 RMS / OMS | **沿用既有交付，本轮未重跑冒烟** | v0.9.49~51 已补 `RiskManager.check` / `OrderManager` 并接入 UI 手工下单与 `paperDailyService` 两条写入路径 |
| 5 可审计性 | 通过 | `config.snapshot.yaml` + `configHash`；`rank_scores(date, code, score, as_of, model_hash)` 落表 25,730 行幂等 |
| 6 资产化 | **部分** | `registry.ts` + `config/strategy.yaml` + `experiments.jsonl` 齐备；但 `routing.enabled=false`、`rules=[]` 仅接口预留 |

**判断是否具备进入动态测试条件**：具备（第 1/3 项诚实性已 PASS，无标红项）。
