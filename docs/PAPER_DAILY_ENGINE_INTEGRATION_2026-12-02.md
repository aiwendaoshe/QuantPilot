# paper 每日自动建单接入 RMS / OMS —— v0.9.51 交付报告

> 日期：2026-12-02　｜　承接：`docs/UI_ORDER_ENGINE_INTEGRATION_2026-12-02.md` 第 7 节第 1 项
> 范围：**只动主进程行为**，`strategy/` 下回测撮合与信号代码一行未改，所以六项动态作弊检测数值可直接与上轮逐字比对。
> 全程 paper / 仿真：不连券商、不报单、不动真实资金，**不构成投资建议**。

---

## 1. 本轮目标

上一轮闭合了「UI 手工下单」这条写入路径，但每日收盘自动选股建单的 `paperDailyService` 仍走旧 `gateBuy` + 裸 `dataService.orderCreate`：有闸门、没有 RMS 决策审计，也没有 OMS 事件轨迹。它是**最后一条 DB 写入路径**，不接上就不能说「所有建单都可追溯」。

本轮把它接到 v0.9.50 已建好的**同一套** RMS / OMS / SimBroker 会话上。

---

## 2. 变更文件清单与关键片段

| 文件 | 动作 | 关键点 |
|---|---|---|
| `strategy/engine/AuditLog.ts` | 改造 | 新增短窗口时间戳覆盖 `setAtOverride` / `clearAtOverride`；历史补跑时 OMS 事件时刻写业务日收盘，窗口结束立刻清空，不污染 UI 路径 |
| `strategy/engine/uiOrderBridge.ts` | 改造 | `riskManagerForUi(..., path)` 增加来源标记，审计 `ui.risk.effective-limits.summary.path` 区分 `UI_ORDER_CREATE` / `PAPER_DAILY_BUY` |
| `src/main/services/orderService.ts` | 改造 | 会话保留原始 `yamlRisk`；新增三个薄适配导出：`dailyRiskCheck` / `dailyOrderSubmitted` / `dailyOrderEvent`，复用 `engine()` 单例 |
| `src/main/services/paperDailyService.ts` | 改造 | 结算事件、退出卖单、买入建单三处接入；旧 `gateBuy` 保留为第一道，RMS 为第二道 |
| `_smoke/verify-daily-bridge.mjs` | 新增 | 22 项专项冒烟（14 项真联动 + 8 项源码锚点）；`_smoke/` 整体 gitignore，判据可重建 |
| `README.md` / 本报告 | 更新/新增 | 当前版本与边界说明 |

### 2.1 复用同一会话（本轮最关键的架构决策）

```ts
// orderService.ts —— 三个 daily 函数都走 engine()，不另建 AuditLog / SimBroker
export function dailyRiskCheck(input: DailyRiskCheckInput): RiskVerdict {
  const e = engine();
  const risk = riskManagerForUi(e.yamlRisk, e.audit, sanitizeRiskLimits(input.limits), 'PAPER_DAILY_BUY');
  return risk.check({ code, side: 'buy', refPrice, requestedQty, state, summary: { path: 'PAPER_DAILY_BUY', tradeDate } });
}
```

若另建一套实例，审计与仿真快照会分裂成两本互不相干的账，`engineReconcile()` 永远显示「没有漂移」—— 那正是静态审计点名的假绿。

### 2.2 不放宽：paper 参数 ∩ YAML

```ts
// paperDailyService.limitsOf() → positionPct=0.10, maxPositions=6, maxDailyLossPct=0.03
// YAML 单票 0.30 / 持仓 8 / 回撤清仓 0.15 → 取严后 effective 单票 0.10 / 持仓 6
const verdict = dailyRiskCheck({
  code, refPrice: limit, requestedQty: gate.maxQty, state, limits,
  signalDate: tradeDate, tradeDate, at: atCloseOf(tradeDate),
});
if (!verdict.allowed) { push(false, 0, 0, limit, `RMS 拒绝建仓：${verdict.reason}`); continue; }
const qty = Math.min(gate.maxQty, maxByCash, verdict.maxQty > 0 ? verdict.maxQty : Infinity);
```

RMS 的 `state` 与 `gateBuy` 同口径：把当日在途挂单的 `reservedValue` / `reservedCount` 加进去，否则两道闸门会互相打架。峰值权益来自 `paperEquitySeries()` 截至前一交易日的最大值；**无快照就是 0 = 不判定**，不是「已判定通过」。

### 2.3 DB 台账是主账，OMS 是第二本账（旁路同步）

paper 日常写入带 `fee` 与历史业务时刻 `atCloseOf(tradeDate)`，改走 `orderService.advance()` 会丢字段、破坏日频净值口径。因此保留原有 DB 写入，只在成功后旁路同步 OMS：

```ts
// 结算（4 处事件）：DB orderAdvanceTx 成功后
syncOmsEvent(o, type, qty, price, reason, tradeDate, at);
// 建单：DB orderCreate 成功后
const bridge = dailyOrderSubmitted({ dbOrderId: id, code, name, side, qty, refPrice, signalDate, tradeDate, verdict, at });
if (!bridge.ok) { dataService.orderDelete(id); /* 不留孤儿 */ }
```

`dailyOrderEvent` 对 `accept` 不重复同步（OMS 的 `submit()` 已自动产生 `submitted → accepted`）。无映射的历史 DB 单写 `daily.oms.unmapped` WARN 并汇总进 `notes`，**不伪造轨迹**。

### 2.4 历史补跑的时间证据

```ts
if (input.at) e.audit.setAtOverride(input.at);
try { /* OMS emit 内部 append 默认取当前时刻，这里被覆盖为业务日 */ }
finally { if (input.at) e.audit.clearAtOverride(); }
```

实测：覆盖内 `2024-06-28T15:05:00.000Z`，清空后恢复正常时钟。窗口内同步调用、无 `await`，单线程下不会串到手工下单路径。

---

## 3. 验收清单（逐项实证）

- ✅ **专项冒烟 22/22**：14 项真联动 + 8 项源码锚点（剥离注释后匹配，防「最后一条写入路径没接上」）
  - 真联动覆盖：YAML 加载、取严、来源标记、15% 回撤清仓、3% 单日熔断、单票缩量 2000→1000、持仓触顶真拒绝、RMS 审计 REJECT/LIQUIDATE、OMS `null→submitted→accepted→partiallyFilled→filled`、对账 0 差异、时间戳窗口、重启按 `dbOrderId` 反查
- ✅ 原引擎 **36/36**；v0.9.50 UI 桥接 **19/19**（旧锚点未破坏）
- ✅ 六套历史回归 `77+49+82+69+115+149 = 541` 项 + 附加 19 项全过
- ✅ `typecheck` / `lint` / `build` 全 0
- ✅ 六项动态作弊检测「测试项 / 结果 / 关键数值」与 v0.9.50 `diff` 为空；暂停判定维持解除
- ✅ 打包 `dist:win` exit 0；EXE `QuantPilot-Setup-0.9.51.exe`，三段号、未覆盖旧版
- ✅ 提交与双推见文末；三端 HEAD 一致

---

## 4. 更新后的判断

**v0.9.49**：四项能力已建好，但主下单没接 → CONDITIONAL GO。
**v0.9.50**：UI 主下单路径闭合。
**v0.9.51**：每日自动建单路径闭合 —— 现在**两条 DB 写入路径**（手工 / 定时）都过前置风控、都产生 OMS 事件流水、都能按订单 ID 查完整轨迹、都能与仿真接口对账。

但全应用仍**不能**宣布「全链路可审计、可接实盘」。残余边界：

| # | 边界 | 说明 |
|---|---|---|
| 1 | v0.9.51 之前的历史 DB 订单无 OMS 映射 | `engineReconcile().dbUnmapped` 如实列出；本轮结算遇到这类单写 WARN，不补造轨迹 |
| 2 | SimBroker 仍是仿真接口 | 按主子要求刻意未接 AKQuant / 掘金 / QMT，不碰真实资金 |
| 3 | 回测撮合段仍是 v0.9.48 精细撮合器 | 本轮未动 `strategy/`，作弊检测数值逐字不变 |
| 4 | `financial` 表仍缺；阶段二测试 5/6 仍 WARN | 沿用既有诚实边界，未伪装成 PASS |
| 5 | 新引擎尚无 UI 展示 | `order:engineTrace` / `order:engineReconcile` IPC 已就绪，订单页只读展示是纯 UI 工作 |
| 6 | 风控放行 ≠ 投资建议 | 只表示「按设定上限算得出来」，不预测涨跌 |

---

## 5. 诚实边界与下一轮建议

- 本轮改的是主进程行为，冒烟用「纯函数联动 + 源码锚点」验证，**不等于已在 GUI 上逐按钮点过**；
- `_smoke/` 整体 gitignore、从未入库，22 项判据写在 `verify-daily-bridge.mjs` 中可重建；
- 风控接入会改变纸面建单结果（RMS 拒绝 / 缩量时少买或不买），这是接入风控的必然结果，属于**新口径**，不可与接入前净值直接比较优劣。

下一轮建议（未做）：
1. 订单页加「引擎轨迹 / 两本账对账」只读展示（IPC 就绪，纯 UI 工作）；
2. 灌真实 `financial` 数据重跑阶段二测试 2；
3. 换真实策略重跑测试 5；
4. 退市保底配额按池规模自适应。
