# v0.9.49 · 四项工程能力补全报告

> 基于 `docs/AUDIT_STATIC_2026-12-01.md`（阶段一静态审计，结论「不具备进入动态测试条件」）
> 与 `docs/AUDIT_CHEAT_DYNAMIC_2026-12-02.md`（阶段二动态作弊检测，六项 PASS4/WARN2/FAIL0、`pause=false`）的发现。
> 执行日期：2026-12-02 ｜ 全程 paper / 仿真，不连券商、不报单、不动真实资金，**不构成投资建议**。

---

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 实现 1 · 前置风控闸门 RMS | ✅ 完成（4 条必配规则 + YAML 加载 + 独立审计日志），冒烟 9 项全过 |
| 实现 2 · OMS 最小闭环 | ✅ 完成（状态机 / 事件驱动 / 按订单 ID 对账 / 重启恢复），冒烟 8 项全过，产出完整轨迹样例 |
| 实现 3 · 回测-实盘一致性层 | ✅ 完成（2 个纯函数 + 8 个适配点集中 + 回测信号段接入），冒烟 6 项全过 |
| 实现 4 · 策略资产化 | ✅ 完成（一份 YAML + 带时间戳归档目录 + 文件系统实验追踪），冒烟 8 项全过 |
| 端到端双模式真跑 | ✅ 完成，两模式 `signalLog` 指纹逐字节一致 |
| **冒烟合计** | **36 项 PASS / 0 FAIL** |
| 质量门 | typecheck / lint 全 0；六套历史回归 **541 项 + 附加 19 项全过**；六项动态作弊检测数值与 v0.9.48 **一字不差** |

**「是否具备进入可审计封装阶段的条件」的明确判断见第 7 节：有条件具备（CONDITIONAL GO）。**

---

## 1. 阶段发现 → 能力映射

| 阶段一/二发现 | 对应能力 | 原有基础（复用，不重写） | 本轮补齐 |
|---|---|---|---|
| 维度 4「只有事后指标、没有前置闸门」 | 实现 1 RMS | `src/shared/riskGate.ts` 的 `gateBuy`（单票/总仓位/持仓数/单日熔断/容量） | 类化入口、最大回撤清仓阈值、YAML、独立审计日志 |
| 维度 4「无状态机、无对账」 | 实现 2 OMS | `strategy/orderMachine.ts` 的 `applyEvent` / `rebuildFromEvents` / `reconcileBook` | 事件驱动 on_order/on_trade、按订单 ID 与仿真接口对账、重启恢复 |
| 阶段二测试 3「能力建好但调用没传参」 | 实现 3 一致性层 | `StrategyBase.generateSignal`、`rankScoreOf`、`runBacktest` 信号段 | 抽纯函数、adapter 集中、回测与仿真共用 |
| 维度 5「配置没有版本、结果不绑快照」 | 实现 4 资产化 | `strategy/configSnapshot.ts` 的 `stableStringify`、`runLog.ts` | 一份完整 YAML、带时间戳目录、文件系统实验追踪 |

**依赖策略**：优先复用项目已有框架与依赖；`js-yaml@4.3.2` 已在依赖树，本轮正式声明为 production 依赖（见第 6 节）；**没有 MLflow** → 按用户要求走文件系统快照。

---

## 2. 实现 1 · 前置风控闸门（RMS）

### 2.1 变更文件清单

| 文件 | 动作 | 作用 |
|---|---|---|
| `strategy/engine/RiskManager.ts` | 新增 | 独立 `RiskManager` 类、`DEFAULT_RISK_CONFIG`、`fromYaml()` / `fromLegacyLimits()` |
| `strategy/engine/AuditLog.ts` | 新增 | 独立 JSONL 审计日志（append-only、重启续号、可按组件/订单查询） |
| `strategy/engine/yaml.ts` + `js-yaml.d.ts` | 新增 | YAML 加载器 + 本地最小类型声明（零联网安装） |
| `config/risk.yaml` | 新增 | 风控参数，**独立于策略代码** |
| `strategy/engine/types.ts` | 新增 | `RiskVerdict` / `RiskCheckInput` / `AuditEntry` 等契约 |

### 2.2 关键代码片段

```ts
// strategy/engine/RiskManager.ts —— 订单发送前唯一闸门
check(input: RiskCheckInput): RiskVerdict {
  const dd = this.assessDrawdown(input.state);           // ④ 最大回撤清仓阈值
  if (dd.liquidate) { /* LIQUIDATE 决策 → 写审计 → return */ }

  const gate = gateBuy({                                 // 复用项目已有纯函数
    state: { equity, positionValue, positionCount, dayStartEquity },
    limits: this.limits,                                // ① ② ③ + 持仓数
    price: input.refPrice,
    maxVolumePct: state.maxVolumePct,
    volumeShares: state.volumeByCode[input.code],
  });
  const maxQty = gate.allowed ? Math.min(input.requestedQty, gate.maxQty) : 0;
  const verdict = { allowed: gate.allowed && maxQty > 0, maxQty, rule: ..., reason: ... };
  this.writeDecision(input, verdict);                     // 每条决策写独立审计日志
  return verdict;
}
```

```yaml
# config/risk.yaml（参考默认值 [reference:26]）
maxSinglePct: 0.30             # 单票最大仓位占比
maxTotalPct: 0.90              # 总仓位上限
maxDailyLossPct: 0.03           # 单日最大亏损熔断（触发后当日禁止新开仓）
maxDrawdownLiquidatePct: 0.15   # 最大回撤清仓阈值
stopLossPct: 0.05               # 单笔止损 5%
```

审计日志一行一条，`decision` 为 `PASS / REJECT / LIQUIDATE`，附原因与订单摘要：

```json
{"seq":3,"at":"...","component":"RMS","kind":"risk.decision","decision":"REJECT",
 "reason":"单日回撤 -4.00% 已触及熔断线 -3.00%，当日不再开新仓",
 "summary":{"code":"sh.600000","side":"buy","refPrice":10,"requestedQty":10000,"maxQty":0,"rule":"maxDailyLossPct", ...}}
```

### 2.3 验证（冒烟 1.1~1.9 全过）

四条规则**逐条隔离验证**（1.2 首跑因 `peakEquity` 没同步缩小误命中回撤清仓，按铁律纠正测试构造后重跑通过）；审计日志磁盘 7 行 = 内存 7 条，可按组件/事件查询。

---

## 3. 实现 2 · 订单生命周期管理（OMS 最小闭环）

### 3.1 变更文件清单

| 文件 | 动作 | 作用 |
|---|---|---|
| `strategy/engine/OrderManager.ts` | 新增 | 事件驱动 OMS；复用 `applyEvent` / `rebuildFromEvents`；`reconcile()` / `restore()` / `trace()` |
| `strategy/engine/SimBroker.ts` | 新增 | **仿真/纸面经纪接口**（用户要求：未接 AKQuant/掘金/QMT 时先接仿真，不碰真实资金）；复用 `paperFill.evaluateFill` |
| `docs/examples/oms-order-trace.jsonl` | 新增 | 一笔订单从提交到终态的完整状态日志样例（冒烟真实产出） |

### 3.2 关键代码片段

```ts
// 状态机不重写，直接复用项目已有唯一真源
import { applyEvent, rebuildFromEvents, isTerminal } from '../orderMachine';

private transition(orderId, type, qty, price, reason, source) {
  const r = applyEvent(lo.core, { type, qty, price });       // 非法迁移一律拒绝
  lo.core = r.core;
  this.emit(isTrade(type) ? 'on_trade' : 'on_order', ...);   // 事件驱动 → 订阅者 + 审计日志
  if (this.broker.isConnected) this.broker.advance(...);     // 远端同步
  else /* 断连：本地继续推进，远端没收到 → 真实漂移，留 WARN */;
}

reconcile(): OmsReconcileReport {                            // 按订单 ID 逐笔比对
  if (localFilled && !remoteFilled) push('local-filled-remote-open');       // 本地已成交、远端未成交
  else if (!localFilled && remoteFilled) push('local-open-remote-filled');  // 相反
  ...
}
```

### 3.3 OMS 状态日志样例（真实跑出来的完整轨迹）

`docs/examples/oms-order-trace.jsonl`：

```
# orderId=SIM-000001 code=sh.600000 qty=1000 mode=simulation (paper)
on_order  null             → submitted         订单已提交（paper）
on_order  submitted        → accepted          仿真接口受理委托
on_trade  accepted        → partiallyFilled   部分成交 400 股 @10.01
on_trade  partiallyFilled → filled            剩余 600 股全部成交 @10.02
```

（每行是一条完整 JSON，含 `seq/at/decision/reason/summary`，可按订单 ID 查询。）

### 3.4 验证（冒烟 2.1~2.8 全过）

- 正常对账：本地 1 / 远端 1 / 差异 0；
- **断连漂移**：本地判定成交、远端未同步 → 识别 `local-filled-remote-open`；
- **反向漂移**：远端已成交、本地未记账 → 识别 `local-open-remote-filled`；
- **进程重启**：新建 `OrderManager` 从审计流水重放 4 条事件，重建 1 笔订单、终态 `filled`、错误 0。

---

## 4. 实现 3 · 回测-实盘一致性层

### 4.1 变更文件清单

| 文件 | 动作 | 作用 |
|---|---|---|
| `strategy/engine/signals.ts` | 新增 | **两个纯函数** `generate_signals(data)` / `signals_to_orders(signals, portfolio_state, risk_manager)` |
| `strategy/engine/adapters.ts` | 新增 | 8 个适配点集中（字段名 / 单位 / 时钟 / 价格 / 执行器），`FIELD_MAP` / `UNIT_MAP` / `ADAPT_POINTS` |
| `strategy/engine/UnifiedEngine.ts` | 新增 | 统一 runner：两模式共用两个纯函数，差异只在 DataFeed / Clock / ExecutionAdapter |
| `strategy/engine/types.ts` | 新增 | `GenerateSignalsInput` / `PortfolioState` / `OrderDraft` 等契约 |
| `strategy/backtest.ts` | **修改** | 信号生成段（原 814-838 行）改为调用 `generate_signals`，显式传 `rankScoreOf` |

### 4.2 关键代码片段

```ts
// strategy/engine/signals.ts —— 零 IO、零时钟、零 mode 分支
export function generate_signals(data: GenerateSignalsInput): GenerateSignalsResult {
  for (const s of data.universe) {
    if (held.has(s.meta.code)) continue;
    const barsUpTo = s.bars.filter((b) => b.date <= data.date);   // 杜绝未来函数
    const sig = data.strategy.generateSignal(barsUpTo, s.meta);
    if (!sig) continue;
    hitCount += 1;
    hits.push({ code: s.meta.code, score: scoreOf(sig) });         // 默认 rankScoreOf
  }
  // topN：评分降序 + 代码升序截断；firstCome：原序不截断
  return { signals, hits: hitCount, rule };
}

export function signals_to_orders(signals, portfolio_state, risk_manager): OrdersResult {
  const budgetCap = selectionMode === 'firstCome' ? cash * 0.95 : equity * positionPct;
  const requestedQty = Math.floor(budgetCap / (price * lot)) * lot;
  const verdict = risk_manager.check({ ... });                       // ★ 订单发送前过 RMS
  return verdict.allowed ? [{ qty: verdict.maxQty, ... }] : { rejected: [...] };
}
```

```ts
// strategy/backtest.ts —— 回测引擎也只调用同一个纯函数（严格等价）
const gen = generate_signals({
  date, universe: pool, strategy, heldCodes: [...positions.keys()],
  selectionMode, maxPositions, rankScore: rankScoreOf,   // 显式声明排序键单一真源
});
signalsGenerated += gen.hits;
for (const h of gen.signals) pendingBuy.push({ code: h.code, signalDate: h.signalDate, score: h.score });
```

```ts
// strategy/engine/adapters.ts —— 全部模式差异集中登记，可被静态核对
export const ADAPT_POINTS = [
  'F1 价格字段：backtest=open(T+1) / simulation=close(T)',
  'F2 成交量单位：lots → shares（×100）',
  'F3 下单量单位：两模式统一「股」，整手取整无 mode 分支',
  'F4 名称字段：由执行适配器按 StockMeta 补齐',
  'F5 时钟：historical / replay', 'F6 数据源：一次载入 / 逐日释放',
  'F7 订单执行：BacktestExecutionAdapter / SimBroker',
  'F8 费用口径：共用 paperFill.tradeFee',
] as const;
```

### 4.3 最小冒烟测试（同一组真实历史数据）

- 数据源：生产库 `quantpilot.db` 的 **12 只真实股票 / 177 个交易日**；
- 桩策略：两模式 `generate_signals` 输出 `stableStringify` 完全一致，命中 8 次；
- 真实 `MaBullish`：**逐日 60 个交易日两两一致**，累计命中 22 次（非空跑）；
- 静态断言：`signals.ts` **剥离注释后**代码中 `mode ===` 0 处、无 `EngineMode` / 模式字面量；
- 端到端：`UnifiedEngine.run('backtest')` 与 `run('simulation')` 的 `signalLog` 指纹逐字节一致（16947 字符）；
- **回测净值不变**：六项动态作弊检测 492 笔成交、硬判据 7/7、WARN 数值与 v0.9.48 完全一致；541 项历史回归全过。

> ★ 首跑 3.4 因把注释里的示例 `if (mode === 'backtest')` 当成代码而误报 FAIL —— 按铁律**纠正判据**（剥离注释后再断言，并追加「代码里不得出现模式字面量」的更严约束），不放宽标准。
> ★ 首跑 v0940 回归 76/1：源码锚点检查 `backtest.ts` 是否含 `rankScoreOf`。按铁律**不改断言**，改为在回测调用处显式传 `rankScore: rankScoreOf`，语义更强、断言恢复 77/0。

---

## 5. 实现 4 · 策略资产化最小方案

### 5.1 变更文件清单

| 文件 | 动作 | 作用 |
|---|---|---|
| `config/strategy.yaml` | 新增 | 一份 YAML 覆盖股票池 / 因子权重 / 调仓频率 / 风控阈值 / 成本假设 |
| `strategy/engine/config.ts` | 新增 | `StrategySpec` 加载与净化、`factorScoreOf()` |
| `strategy/engine/RunArchive.ts` | 新增 | 带时间戳目录归档 + `FilesystemExperimentTracker`（MLflow 等价最小实现） |

### 5.2 关键代码片段

```ts
// strategy/engine/RunArchive.ts
const name = `${spec.strategy.name}-v${spec.strategy.version}-${stamp(at)}`;
const dir = uniqueRunDir(outRoot, name);   // ★ 同秒两次运行不互相覆盖（本轮修的真 bug）
// 目录内：config.snapshot.yaml / config.snapshot.json / equity_curve.csv /
//         metrics.json / trades.csv / audit.jsonl / notes.txt / manifest.json
const configHash = sha1(stableStringify({ spec, dataVersion, appVersion })).slice(0, 16);
// outRoot/experiments.jsonl：一行一次 run（run_id / params / metrics / artifacts）
```

```
data/engine-runs/MaBullish-v0.9.49-20261202-130000/
    ├── config.snapshot.yaml   ← 与 config/strategy.yaml 逐字节一致
    ├── config.snapshot.json
    ├── equity_curve.csv
    ├── metrics.json
    ├── trades.csv
    ├── audit.jsonl            ← RMS 决策 + OMS 事件，离线可复算
    ├── notes.txt
    └── manifest.json          ← configHash / appVersion / dataVersion / 文件清单
```

**MLflow 检查结论**：项目依赖树无 MLflow、无 tracking server；已有的 `runLog.ts` + `configSnapshot.ts` 是「配置指纹 → DB run_log」雏形，但绑定 Electron 主进程与 SQLite，纯 Node 引擎跑不了。故按用户要求用文件系统快照实现可复现性，并保留 `ExperimentTracker` 接口，将来接 MLflow 只换实现、目录结构不变。

### 5.3 验证（冒烟 4.1~4.8 + E.4 全过）

含**同秒两次运行 + 不同结果**的覆盖测试：`...-130000` 保留 `totalReturn=0.0025`、`...-130000-2` 保留 `0.999`，第一次结果未被覆盖。

---

## 6. 打包级修复（不是可选项）

| 问题 | 修复 |
|---|---|
| `js-yaml` 在 `package-lock.json` 标为 `dev`（electron-builder 的间接依赖）→ **打包版找不到模块** | `package.json` 正式声明 production 依赖 `"js-yaml": "^4.3.2"`，`npm install --package-lock-only --offline` 同步 lock |
| `electron-builder.yml` 的 `files` 只有 dist/dist-electron/package.json → `config/*.yaml` 不会随包分发 | 加入 `config/**`；即使漏打，`RiskManager.fromYaml` 也会回退默认值并写 `WARN` 审计，绝不假装读到了文件 |
| 运行归档产物污染仓库 | `.gitignore` 加 `data/engine-runs/` |

---

## 7. 「是否具备进入可审计封装阶段的条件」判断

### 判断：**有条件具备（CONDITIONAL GO）**

**支持「具备」的证据（四项能力本身已闭环）**：

1. **可复现**：一份 YAML → 带时间戳目录 → 配置快照 + 净值 + 绩效 + 成交明细 + 审计流水，`configHash` 由 `stableStringify` 稳定计算，同输入必同哈希；
2. **可追溯**：RMS 每条决策、OMS 每次状态变更都是 append-only JSONL，可按订单 ID / 组件 / 事件查询，重启续号不重号；
3. **可核对**：OMS 按订单 ID 与仿真接口逐笔对账，能识别用户点名的两类不一致；回测与仿真的信号函数输出逐字节一致；
4. **不破坏既有诚实性**：`typecheck`/`lint` 全 0、541 项历史回归 + 19 项附加全过、六项动态作弊检测数值与 v0.9.48 一字不差（`pause=false`，PASS4/WARN2/FAIL0）。

### 但**不能宣布「全应用已可审计封装」**，以下 4 项必须在封装阶段显式处理/披露（不是本次能力缺失，是集成边界）：

| # | 边界 | 影响 |
|---|---|---|
| 1 | **现有 UI 主下单路径**（`orderService.create` / `placeFromSignals`）仍走旧 `gateBuy` + 旧 DB 台账，未切到新 `RiskManager` / `OrderManager` 事件流水 | 新引擎层是**独立闭环**；要让「整个应用」宣称全链路可审计，需把 UI 下单入口切到新闸门，属下一阶段集成（会动主进程行为，需单独一轮回归验收） |
| 2 | `SimBroker` 是仿真接口，**未接** AKQuant / 掘金 / QMT | 按用户「不要直接对接真实资金」的要求刻意为之；接真实柜台只需替换 `BrokerPort` 实现 |
| 3 | `runBacktest` 的**撮合段**仍是 v0.9.48 遗留精细撮合器（涨跌停/退市/冲击成本/T+1）；`signals_to_orders` 产出的订单意图在回测模式只做留痕、不驱动撮合 | 为保护 541 项回归的净值口径刻意不改；信号生成已统一，订单意图已统一，执行适配器差异合规 |
| 4 | 无 MLflow（文件系统快照）；`financial` 表仍缺；阶段二测试 5 / 6 仍 WARN | 沿用阶段二既有诚实边界，未伪装成 PASS |

**一句话**：把本次四项能力封装成「可交付、可复现、可外部审计的组件」——**具备**；把整个应用宣布为「全链路可审计、可接实盘」——**尚不具备**，先完成第 1 项集成并单独验收。

---

## 8. 诚实边界（不报喜不报忧的反面）

- 全程 paper / 仿真：不连券商、不发真实委托、不动真实资金，**不构成投资建议**；
- 冒烟测试 `_smoke/` 整体被 `.gitignore` 忽略、从未入库（项目既有约定），报告中的 36 项数值可按 `_smoke/verify-engine.mjs` 重建；
- 归档 `data/engine-runs/` 是运行时产物、不入库；`docs/examples/oms-order-trace.jsonl` 是真实跑出的样例，随仓库分发；
- 新引擎层未接 UI / IPC，当前通过纯 Node 入口与冒烟测试驱动 —— 这是「最小工程能力」，不是「已上线的产品功能」。
