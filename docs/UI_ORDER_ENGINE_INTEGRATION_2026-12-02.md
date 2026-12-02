# v0.9.50 · UI 主下单路径接入 RMS/OMS 交付报告

> 承接 `docs/ENGINE_CAPABILITIES_2026-12-02.md` 第 7 节「有条件具备（CONDITIONAL GO）」的**第 ① 项集成边界**：
> 把 UI 主下单路径从旧 `gateBuy` + 旧 DB 台账，切到 v0.9.49 建好的 `RiskManager` / `OrderManager`。
> 执行日期：2026-12-02 ｜ 全程 paper / 仿真，不连券商、不报单、不动真实资金，**不构成投资建议**。

---

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| ① 闭合「UI 主下单未过新闸门」 | ✅ `orderService.create` 的买入单一律先经 `RiskManager.check`，拒绝不写库 |
| ② 闭合「主下单无 OMS 事件流水」 | ✅ `create` 经 `OrderManager.submit` 产生 `on_order`；`advance` 同步 `fill/partialFill/cancel/reject` |
| ③ 可审计查询 | ✅ 新增 `order:engineTrace` / `order:engineReconcile`，单笔轨迹与两本账对账可从 UI 侧调用 |
| ④ 不放宽既有风控 | ✅ YAML 30% ∩ UI 10% 取严；实测 effective 单票 10% / 总仓位 60% |
| 本轮专项冒烟 | ✅ **19/19**（含 9 条源码锚点，防「能力建好但入口没用上」） |
| 既有能力回归 | ✅ 引擎 36/36、历史六套 541 项 + 附加 19 项、typecheck / lint / build 全 0 |
| 回测诚实性 | ✅ 六项动态作弊检测数值与 v0.9.49 **逐字一致**，暂停判定维持解除 |
| **可审计封装判断** | **第 ① 项已闭合**；全应用仍是 CONDITIONAL GO（残余边界见第 5 节） |

---

## 1. 本轮任务与切面选择

v0.9.49 报告第 7 节点名四条边界，本轮按主子「按你的建议继续干」只做**第一条**：

> 现有 UI 主下单路径（`orderService.create` / `placeFromSignals`）仍走旧 `gateBuy` + 旧 DB 台账，未切到新 `RiskManager` / `OrderManager` 事件流水。

**为什么这是唯一合理的第一刀**：它不改变任何回测撮合代码、`strategy/` 目录一行未动，因此 541 项回归的净值口径天然可比；改动集中在主进程 `src/main/services/orderService.ts` 与两处 IPC 类型登记，可用「纯函数联动 + 源码锚点」双轨验证，不会把可回测的诚实性和新接入的可用性混在一轮里归因。

---

## 2. 变更文件清单与关键片段

### 2.1 新增桥接层 `strategy/engine/uiOrderBridge.ts`

纯函数，**不 import Electron、不查库、不写文件**，所以能在 Node 里直接断言。

```ts
export function portfolioStateFromAccount(acc: PaperAccountView, ctx: UiBridgeContext): PortfolioState {
  return {
    equity: Number(acc.equity) || 0, cash: Number(acc.cash) || 0,
    positionValue: Number(acc.positionValue) || 0,
    positionCount: acc.positions.length,
    dayStartEquity: Number(ctx.dayStartEquity) || 0,   // 0 = 无快照，不是「没触发」
    peakEquity: Number(ctx.peakEquity) || 0,
    priceByCode: ctx.priceByCode, volumeByCode: ctx.volumeByCode,
    maxVolumePct: Number(ctx.maxVolumePct) || 0,
    positionPct: ctx.limits.maxSinglePct, selectionMode: 'topN', lotSize: ctx.lotSize,
  };
}
```

```ts
// ★ 不放宽：YAML 30% ∩ UI 10% = 10%，避免「读了新的 YAML 就静默放大敞口」
maxSinglePct: Math.min(base.maxSinglePct, Number(limits.maxSinglePct) || base.maxSinglePct),
maxTotalPct: Math.min(base.maxTotalPct, Number(limits.maxTotalPct) || base.maxTotalPct),
maxPositions: Math.min(base.maxPositions, Number(limits.maxPositions) || base.maxPositions),
```

`omsActionOf(type)` 把 `fill / partialFill / cancel / reject` 映射到 OMS 动作；`submit / accept` 由 `OrderManager.submit()` 一次产生，不重复推进。

### 2.2 主下单服务 `src/main/services/orderService.ts`

| 函数 | 动作 | 关键点 |
|---|---|---|
| `engine()` | 新增引擎会话单例 | 审计日志 `engine-audit.jsonl` 与 `quantpilot.db` 同目录；开发/打包三候选路径探测 `config/risk.yaml`，找不到则回退并记 WARN |
| `create()` | **在写库前插入 `RiskManager.check`** | 参考价 = 成交价 > 限价 > 本地日 K 收盘价；缺少价格则闸门以「价格无效」拒绝，不猜价；超额度按 `verdict.maxQty` 缩量 |
| `create()` | 写库后 `OrderManager.submit` | 拒收则 `dataService.orderDelete(id)` 撤掉刚写的单，不留「本地有单、发送端没有」的孤儿 |
| `advance()` | DB 推进成功后同步 OMS | 复用同一套 `applyEvent`；同步失败写 `ui.oms.sync-failed` WARN，**不静默回滚 DB**，让差异可见 |
| `engineTrace()` / `engineReconcile()` | 新增只读查询 | 进程重启后 `dbOrderId → omsOrderId` 从审计流水反查，不依赖内存 Map |

```ts
verdict = e.risk.check({
  code, side, refPrice, requestedQty: qty, state,
  summary: { source, fillNow, path: 'UI_ORDER_CREATE' },
});
if (!verdict.allowed) {
  return { ok: false, id: 0, error: `风控闸门拒绝：${verdict.reason}` };
}
if (verdict.maxQty > 0 && verdict.maxQty < qty) qty = verdict.maxQty;
```

```ts
const sub = e.oms.submit(draft);
if (!sub.accepted) {
  dataService.orderDelete(id);                    // 不留孤儿
  return { ok: false, id: 0, error: `仿真接口拒收：${sub.reason}` };
}
e.byDbOrder.set(id, sub.orderId);
e.audit.append({
  component: 'ENGINE', kind: 'ui.order.bridged', decision: 'INFO',
  orderId: sub.orderId, mode: 'simulation',
  summary: { dbOrderId: id, code, side, qty, refPrice, riskRule: verdict.rule, source },
});
```

重启恢复顺序：**先** `broker.restore(engine-broker-snapshot.json)`（远端真相源），**再** `oms.restore()` 从审计流水重放本地态——这样重启后仍有两个真相源可比，不会「永远自洽」造假绿。

### 2.3 IPC 通道登记

| 文件 | 变更 |
|---|---|
| `src/shared/constants/channels.ts` | `ORDER_ENGINE_TRACE` / `ORDER_ENGINE_RECONCILE` |
| `src/shared/types/ipc.ts` | `IpcRequestMap` + `IpcResponseMap` 各登记两条（共享层不依赖 strategy 层，响应结构内联） |
| `src/main/ipc-router/index.ts` | 挂载到 `orderService.engineTrace / engineReconcile`，只读 |

`preload` 是通用 `invoke(channel, req)` 透传，无需改动。

### 2.4 验证脚本（随 `_smoke/` gitignore，不入库）

`_smoke/entry-ui-bridge.ts` + `_smoke/verify-ui-bridge.mjs`：A 组真联动 10 项，B 组源码锚点 9 项。报告中的 19 项数值可按脚本重建。

---

## 3. 五个关键设计决策

1. **取严不放宽**：v0.9.49 的 YAML 单票 30% 比 UI 默认 10% 宽。直接切等于静默放大敞口，所以按「YAML ∩ UI 上限」取 min，并把取严口径本身写进审计。
2. **不双重判定**：`placeFromSignals` 已过一次闸门，其 `reject()` 留痕单再调 `create()` 时传 `skipRisk: true`；正常路径传同一份 `limits / capital / maxVolumePct`，两处口径一致。
3. **缺失即保守**：手工建单没有日内 / 峰值权益快照 → `dayStartEquity = peakEquity = 0`，熔断与最大回撤清仓**不判定**，审计里如实留痕，不编一个权益出来假装算过。
4. **不留孤儿单**：仿真接口拒收就撤销刚写的 DB 单；OMS 同步失败只记 WARN 不回滚，让两本账的差异可见可查。
5. **一次只动一个变量**：`strategy/` 与回测撮合代码一行未改，所以 541 项回归与六项作弊检测数值可以直接与 v0.9.49 对比。

---

## 4. 验收证据

| 门 | 结果 | 证据 |
|---|---|---|
| 本轮专项冒烟 | **19/19 PASS** | `_smoke/out-ui/report.txt`：真联动 10 项 + 源码锚点 9 项；U.5 曾因「把缩量误当成拒绝」FAIL，按铁律**纠正测试错误假设并加严**（补持仓触顶真拒绝场景），不放宽判据 |
| 引擎能力冒烟 | **36/36 PASS** | `_smoke/out-engine/report.txt` 重跑，生产库 12 只 / 177 日 |
| 历史回归 | **77+49+82+69+115+149 = 541 项全过** + 附加 19 项 | `_smoke/out-ui/reg-*.log`，各脚本自行重编译当前源码，无旧产物假绿 |
| 静态质量门 | `typecheck` / `lint` / `build` 均 exit 0 | 隔会话重跑 |
| 回测诚实性 | 六项 **PASS4 / WARN2 / FAIL0**，暂停判定维持解除 | `_smoke/out-ui/cheat.log` 的「测试项 / 结果 / 关键数值」与 `_smoke/out-cheat/run-v0949.txt` **逐字一致**（diff 为空） |
| 打包 | `npm run dist:win` exit 0 | 产物 `release/QuantPilot-Setup-0.9.50.exe`（三段号，不覆盖旧版） |

---

## 5. 更新后的判断

**v0.9.49**：四项能力本身可交付，但「UI 主下单未接新闸门」→ CONDITIONAL GO。

**v0.9.50**：第 ① 项**已闭合** —— 主下单路径的每一笔买入都经过前置风控、都产生 OMS 事件流水、都能按订单 ID 查完整轨迹、都能与仿真接口对账。

**但全应用还不能宣布「全链路可审计」**，以下是本轮刻意没碰的残余边界：

| # | 边界 | 为什么本轮不做 |
|---|---|---|
| 1 | 每日自动建单 `paperDailyService` 仍走旧 `gateBuy` + 旧 DB 台账 | 它有闸门但无新 RMS/OMS 审计。属另一条写入路径，会动定时任务与日频净值口径，需单独一轮回归 |
| 2 | v0.9.50 之前的历史 DB 订单无 OMS 映射 | `engineReconcile().dbUnmapped` 会如实列出，不伪造历史轨迹 |
| 3 | 无日内 / 峰值权益快照 | 熔断与最大回撤清仓在 UI 手工建单路径**不判定**，不是「已判定通过」 |
| 4 | 卖单不经买入预算闸门 | `gateBuy` 只判买入预算，审计记 `ui.risk.sell-bypass` |
| 5 | `SimBroker` 未接 AKQuant / 掘金 / QMT | 按主子「先接仿真、不碰真实资金」的要求刻意为之 |
| 6 | 回测撮合段仍是 v0.9.48 精细撮合器；`financial` 表缺；测试 5/6 仍 WARN | 沿用阶段二既有诚实边界，未伪装成 PASS |

一句话：**主下单路径已可审计**；把整个应用宣布为「全链路可审计、可接实盘」仍需先闭合第 1 项。

---

## 6. 诚实边界

- 全程 paper / 仿真：不连券商、不发真实委托、不动真实资金，**不构成投资建议**；
- 本轮改的是主进程行为，冒烟用「纯函数联动 + 源码锚点」验证，不等于「已在 GUI 上逐按钮点过」；
- `_smoke/` 整体 gitignore、从未入库，19 项判据与数值写在 `verify-ui-bridge.mjs` 中可重建；
- 风控放行只表示「按设定上限这笔钱算得出来」，**不代表该买、更不预测涨跌**。

---

## 7. 下一轮建议（未做）

1. 把 `paperDailyService` 每日建单也接入新 RMS/OMS（闭合 CONDITIONAL GO 的最后一条写入路径，须单独一轮回归）；
2. 在订单页加「引擎轨迹 / 两本账对账」的只读展示（IPC 已就绪，纯 UI 工作）；
3. 灌真实 `financial` 数据重跑测试 2；
4. 换真实策略重跑测试 5；
5. 退市保底配额按池规模自适应。
