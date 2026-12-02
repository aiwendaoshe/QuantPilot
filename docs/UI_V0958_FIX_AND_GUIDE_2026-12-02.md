# v0.9.58 · 四个界面/诊断问题修复报告

> 日期：2026-12-02 · 版本：v0.9.58 · 类型：**UI + 诊断层修复**（不改撮合逻辑、不改策略判定、不改作弊检测基线）
>
> 本报告只做技术状态说明，不构成任何投资建议。全程离线回测 / 纸面模拟，不连接真实资金。

---

## 0. 一句话结论

| # | 用户报告 | 根因 | 状态 |
|---|---|---|---|
| 1 | 帮助 → 关于，页面自动跳到选股仪表盘 | `menu.ts` 的「关于」复用了 `revealWindow(win, '/')`，第二个参数是**路由** | ✅ 已修 |
| 2 | 上升跌停反包生成热力图，12 格全 0.0% / 0 笔 | 两层：①用户把 `limitPct` 设成 `0.093` 使跌停判定口径错位 → 0 信号；②**诊断层把「0 笔成交」判成「策略失效」** | ✅ 已修（②是产品缺陷） |
| 3 | 选股仪表盘每只股占空间太多 | 单卡含 148px 雷达图，一屏只能看 6~8 只 | ✅ 已改（默认紧凑表格，卡片可切换） |
| 4 | 界面太多，普通用户看不懂先做什么 | 缺一个「顺序」入口 | ✅ 新增「操作必读」 |

---

## 1. 问题 1：关于对话框跳转页面

### 1.1 根因（代码级）

`src/main/menu.ts` 原实现：

```ts
{
  label: '关于 QuantPilot',
  accelerator: 'F1',
  click: () => {
    revealWindow(getWindow(), '/');   // ← 第二个参数是路由，'/' = 选股仪表盘
    openAboutWindow(getWindow());
  },
}
```

`revealWindow(win, route = '/')` 的语义是「还原窗口 **+ 跳转路由**」（`src/main/tray.ts`）。
所以无论用户当时在哪个页面，点「关于」都会先被导航回 `/`。

**为什么 v0.9.52 没修掉**：那一轮修的是**渲染层**的「非投资建议」按钮（改成走 IPC 弹独立模态窗），
菜单这条路径没动；托盘的「关于」本来就是对的（`showWindow()` + `openAboutWindow()`，不导航）。
同一个功能三条入口，只修了一条 —— 典型的「修了报错的那条路径，其余路径没排查」。

### 1.2 修复

新增语义单一的函数，把「还原」与「导航」彻底拆开：

```ts
// src/main/tray.ts
/** 只还原并聚焦主窗，**不跳路由** */
export function revealWindowOnly(win?: BrowserWindow | null): void {
  const target = win && !win.isDestroyed() ? win : currentWindow();
  if (!target) return;
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
}
```

菜单与 macOS 菜单「关于」均改为 `revealWindowOnly(getWindow())` + `openAboutWindow(getWindow())`。

**显式传 `win`** 而不是让 `revealWindowOnly` 自己找 `currentWindow()`：关于窗存在时
`currentWindow()` 可能取到关于窗而非主窗，会把「关于」挂到自己身上。

### 1.3 回归防护

`_smoke/verify-v0958.mjs` C 组 6 条断言（源码锚点，**剥离注释后**判定）：

- 「关于」分支不得出现 `revealWindow(getWindow(), '/')`
- 必须改用 `revealWindowOnly(getWindow())`
- `revealWindowOnly` **函数体**内不得出现 `APP_NAVIGATE`（按函数边界截取，不用字符窗口）
- 托盘「关于」必须是 `showWindow()` + `openAboutWindow()`

---

## 2. 问题 2：热力图 12 格全 0.0% / 0 笔

### 2.1 先证明「不是渲染问题」

只读探针（80 只池 / 2024-12-02 ~ 2026-12-01，与截图默认值一致）：

```
runBacktest 真跑：
  signalsGenerated = 8      ← 策略**有**信号
  totalTrades      = 0      ← 但一笔没成交
  unfillableBuys   = 2      ← 涨停买不进
  riskBlockedBuys  = 6
  finalCapital     = 100000（一分未动）
```

8 = 2 + 6，全部被拦。那 6 次的拒绝原因是 `gateBuy` 的「价格无效」——
这一版探针传了不完整的 `BacktestOptions`（缺 `slippage`，而它是必填项且**代码里没有默认兜底**，
`price = rawPx * (1 + options.slippage)` 会得到 `NaN`）。**这是探针写错，不是生产 bug**，
已按「先查根因」纠正为生产同口径 options 重跑。

### 2.2 用生产口径复跑 → 与截图完全不符

用 `ParamRobustness.vue` 的真实默认 `options`（`slippage: 0.001` 等全套）跑同一网格：

| 止损 \ 持仓 | 3 | 5 | 8 | 10 |
|---|---|---|---|---|
| 0.05 | -3.04% / 6 笔 | -3.82% / 6 笔 | -2.48% / 6 笔 | -3.22% / 6 笔 |
| 0.07 | -3.00% / 6 笔 | -3.86% / 6 笔 | -1.81% / 6 笔 | -2.15% / 6 笔 |
| 0.1  | -2.70% / 6 笔 | -4.19% / 6 笔 | -2.14% / 6 笔 | -2.33% / 6 笔 |

**每格都有 6 笔成交，不是 0 笔。** 所以用户看到的 0 笔另有原因 —— 差异只能在**策略参数**上。

### 2.3 真正根因：`limitPct = 0.093`

用户本地 `config.json` 里保存的策略参数：

```json
{ "id": "uptrendLimitDown", "enabled": true, "params": { "limitPct": 0.093 } }
```

策略 `UptrendLimitDown.generateSignal`：

```ts
const ratio = limitPctParam > 0 ? limitPctParam : limitDownRatio(meta.code, meta.name, bars[n-2].date);
```

`limitPct > 0` 就**不再按板块自动判定**，改用固定 9.3%。而跌停判定有个下界护栏：

```ts
// strategy/indicators.ts: isLimitDownStrict
if (bar.close / bar.preClose - 1 < -(ratio + 0.002) - 1e-9) return false;
```

护栏实证（`preClose = 10 元`）：

| ratio | close | 跌幅 | 判定 |
|---|---|---|---|
| 0.093 | 9.00 | -10.0% | **不算跌停** ← 被护栏挡掉 |
| 0.093 | 9.06 | -9.4% | 算跌停 |
| 0.095 | 9.00 | -10.0% | **不算跌停** ← 被护栏挡掉 |
| 0.100 | 9.00 | -10.0% | 算跌停 |

主板跌停幅度就是 -10%，而 -10% 恰好越过 -9.5% 的下界 → **真实跌停全部被判成「不是跌停」**。
于是整段区间 0 个信号、12 格 0 笔、0.00%。

逐闸统计（默认 `limitPct=0`，35,111 次「股票 × 日」评估）：

```
昨日严格跌停出现 164 次
  ↳ MA20 不向上           18,233（策略设计如此：只要上升趋势中的跌停）
  ↳ 昨日不是跌停          16,679
  ↳ 跌停前收盘不在 MA20 上     6
  ↳ 今日没有反包形态          54
  = 通过全部条件               8
```

### 2.4 产品缺陷（这才是关键）

即使参数设错，**软件也不该给出「策略在这段行情大概率失效」的结论**。

旧诊断逻辑只按收益判：

```ts
const positives = returns.filter((r) => r > 0).length;   // 0 笔 → totalReturn 恒 0 → 不算 positive
...
else if (stats.positiveRatio < 0.2) verdict = 'mostly-negative';
```

后果链条：
1. 全 0 笔 → 每格 `totalReturn = 0`；
2. `positiveRatio = 0%` → 判 `mostly-negative`；
3. 文案输出「仅 0% 的参数组合盈利——不是调参问题，策略在这段行情大概率失效」；
4. 同时 `median = 0` → 所有格 `>= median` → **「好格覆盖率 100%」**（与上一条自相矛盾）；
5. 用户据此去调参或直接弃用策略 —— 而真实原因是**参数口径把条件判掉了**。

更糟的是这个结论会传导到「策略健康度总览」，把该策略标红。

### 2.5 修复：新增 `no-signal` 判定，且**优先级最高**

`strategy/paramRobustness.ts`：

```ts
const zeroTradeCells = valid.filter((c) => c.totalTrades === 0).length;
const allNoTrade = valid.length > 0 && zeroTradeCells === valid.length;

if (allNoTrade) {
  verdict = 'no-signal';
  verdictLabel = `全部 ${valid.length} 格 0 笔成交——这不是「亏损」也不是「打平」，` +
    '是策略条件在本区间一次都没触发。请先查参数口径与数据区间，再谈策略好坏';
}
```

配套改动：

| 位置 | 改动 |
|---|---|
| `src/shared/types/paramRobustness.ts` | `RobustnessVerdict` 增加 `'no-signal'`；`RobustnessStats` 增加 `zeroTradeCells` |
| `strategy/paramRobustness.ts` | `conclusion` 增加 0 笔的三步排查指引（参数口径 → 池/区间 → 数据覆盖） |
| 同上 | `notes`：0 笔时**不再输出**「最优格落差 / 好格连通率」（那两项此时无意义，会自相矛盾） |
| 同上 | 部分格 0 笔时，`notes` 明示「X/Y 格未触发，其 0% 不参与最差比较」 |
| `strategy/health.ts` | `switch` 增加 `no-signal` → `healthStatus = 'yellow'`（**不是 red**：策略未必失效） |
| 同上 | `evidence` 增加「其中 N 格 0 笔成交（未触发，不是打平）」 |
| `src/renderer/.../ParamRobustness.vue` | 0 笔格子显示 **「未触发」**，配色改中性灰蓝（不再挤进绿/红） |
| 同上 | 图例增加「■ 未触发（0 笔）」；表格下方补说明 |
| 同上 | `verdict === 'no-signal'` 时，在四张指标卡上方插一条说明：这些指标衡量交易结果，本次无交易 |
| `strategy/UptrendLimitDown.ts` | `limitPct` 的 `help` 写明「填非 0 会把真实涨跌停判掉 → 0 信号」 |

**为什么判 `yellow` 而不是 `red`**：0 笔成交可能是参数问题、区间问题或数据问题，
直接标红等于替用户下「策略不可用」的结论，与事实不符。

### 2.6 ⚠️ 没做的事（如实说明）

- **没有改动 `isLimitDownStrict` 的护栏容差**。它是六项作弊检测「成交价真实性」的基础，
  动一个常数就会改变全部历史数值基线。参数层的坑，用参数层的提示与诊断来兜。
- 没有阻止用户把 `limitPct` 设成 0.093（只加强了 `help` 文案）。是否加硬校验涉及
  「用户是否有权覆盖自动判定」的产品取舍，留待确认。

---

## 3. 问题 3：选股仪表盘信息密度

### 3.1 原布局的问题

`StockCard.vue` 单卡结构：排名/代码/名称 + 34px 评分 + 形态标签 + 价格 + 2 行理由 + **148px 评分雷达** + 脚注。
实测卡片高约 330px，`2xl` 断点四列 → 1440×900 一屏约 8 只；选股结果常 20~30 只，
需要滚 3~4 屏才能扫完 —— 「看着专业」，但「扫不过来」。

### 3.2 新布局：默认紧凑表格

| 项 | 旧（卡片） | 新（表格，默认） |
|---|---|---|
| 单条高度 | ~330px | **~30px** |
| 同屏条数（1440×900） | 6~8 | **15+** |
| 扫读字段 | 需滚动 | 序号/代码/名称/评分条/形态/价格/理由/日期 **一屏对齐** |
| 评分表达 | 大号数字 | 数字 + 相对评分条（以本批最高分为基准） |
| 深入看形态 | 直接可见 | 切「卡片详情」视图 |

- 视图选择持久化到 `localStorage['qp.dashView']`，默认 `table`。
- 卡片（含雷达）**不删**，作第二视图。
- 表格首列序号、代码等宽字体、`num` 数字字体、涨用 `text-bull`，保持既有视觉语言。
- 表头固定列宽，理由列 `truncate + title` 悬浮看全文。

---

## 4. 问题 4：操作必读

### 4.1 落点

- 新页面 `src/renderer/src/views/Guide.vue`（路由 `/guide`，`fullscreen`）
- 新窗口 `src/main/guide.ts`（`openGuideWindow`，模态挂主窗，880×760，可缩放）
- 入口三处：应用菜单「帮助 → 操作必读（新手引导）」、托盘右键「操作必读」、主窗顶栏「? 操作必读」
- IPC：`app:guide`（`channels.ts` / `ipc.ts` 请求+响应 / `preload.ts` / `quant-api.d.ts` / `ipc-router`）

**与关于窗的差异（有意为之）**：关于窗是短内容，高度由渲染层实测后自适应去滚动条；
操作必读是长文档，固定尺寸 + 可缩放 + 内部滚动才合理，强行自适应会得到一扇比屏幕还高的窗。

**与关于窗的共性（关键）**：都**不发送 `APP_NAVIGATE`**，主窗当前页面原样保留。

### 4.2 内容结构

1. **三条边界前置**：不预测走势 / 不接真实资金 / 不构成投资建议
2. **顺序总览**：6 步流程图（拉数据 → 配策略 → 选股 → 体检 → 回测 → 模拟）
3. **分步详解**（每步四要素）：
   - 在哪（精确到页面与按钮名，如「点『增量更新数据』」）
   - 做什么（分条，含「不要做什么」）
   - **怎么算做对了**（成功标志）
   - 常见坑（如「体检放行 ≠ 该买」「0 笔成交先查参数口径」）
4. **页面地图**：14 个页面各回答什么问题、什么时候进去
5. **实验性功能清单**：质量成长 / 行业轮动 / 短期反转 / 排序增强 / 首板回调，逐条写明「默认禁用 + 实测不支持启用」
6. **术语表**：PIT、T+1、标的池、夏普/回撤、势力图、换手率

所有按钮名均从对应 `.vue` 源码核对，不是虚构的文案。

---

## 5. 质量门

| 项 | 结果 |
|---|---|
| 专项验证 `_smoke/verify-v0958.mjs` | **41 PASS / 0 FAIL**（A 诊断分流 9 · B 端到端 5 · C 关于不跳页 6 · D 操作必读 13 · E 仪表盘 6 · F 健康度穷尽 2） |
| typecheck（node + worker + web） | 0 error |
| lint | 0 warning |
| build | 通过 |
| 全量回归 | **39 套 · 35 PASS / 4 FAIL**；4 个失败项与 v0.9.57 逐字一致（`verify-journal-v0931` / `verify-journal-v0932` / `verify-journal` / `verify-ui-v0937`，均历史遗留）；本轮新增 `verify-v0958.mjs` **PASS** |

### 5.0 回归里的一次假红与纠正

首轮回归出现 **5 FAIL**，多出一个 `verify-rank-economics.mjs`（53 PASS / 1 FAIL）——
原因是它断言 `pkg.version === '0.9.57'`，而本轮已 bump 到 0.9.58。

这是**断言设计过窄**（每次升版必然假红），不是代码回归。按「纠正假设、不放宽标准」处理：
改为「三段号 **且不低于 0.9.57**」（逐段比较），既保留「发版必须 bump」的约束，又不阻碍后续版本。
改后该套 54 PASS / 0 FAIL，全量回归回到 35/4。

### 5.1 本轮自己犯的两个错（如实记录）

1. **探针传了不完整的 `BacktestOptions`**（缺必填的 `slippage`），`price` 得到 `NaN`，
   于是 `gateBuy` 以「价格无效」拒掉 6 次，探针输出 0 笔 —— 与生产不符。
   **纠正**：改读 `ParamRobustness.vue` 的真实默认值重跑，得到每格 6 笔。教训：必填项但没有
   运行时兜底的数值参数，缺省即 `NaN`，探针必须与生产构造同源。
2. **专项 C5 断言假红**：用「起点 + 600 字符」截取 `revealWindowOnly` 函数体，
   窗口越界到下一个函数（`revealWindow`，里面确实有 `APP_NAVIGATE`）。
   **纠正**：改成按 `export function` 边界截取函数体，不放宽判据。

---

## 6. 改动清单

**新增**
- `src/main/guide.ts`
- `src/renderer/src/views/Guide.vue`
- `_smoke/entry-v0958.ts`、`_smoke/verify-v0958.mjs`

**修改**
- `src/main/menu.ts`（关于不跳页 + 操作必读入口 + macOS 分支同修）
- `src/main/tray.ts`（新增 `revealWindowOnly`；托盘加「操作必读」）
- `src/main/ipc-router/index.ts`（`app:guide` handler）
- `src/preload/preload.ts`、`src/renderer/src/quant-api.d.ts`（`openGuide`）
- `src/shared/constants/channels.ts`、`src/shared/types/ipc.ts`（`app:guide`）
- `src/renderer/src/routers/index.ts`（`/guide`）
- `src/renderer/src/config/navigation.ts`（`groupOf` 兼容 `/guide`；注释更正为 +2）
- `src/renderer/src/App.vue`（顶栏「? 操作必读」）
- `src/renderer/src/views/Dashboard.vue`（紧凑表格 + 视图切换 + 评分条）
- `src/renderer/src/views/ParamRobustness.vue`（未触发格 / 图例 / 说明条）
- `strategy/paramRobustness.ts`（`no-signal` 判定 + notes 分流）
- `strategy/health.ts`（`no-signal` → yellow + evidence）
- `src/shared/types/paramRobustness.ts`（`no-signal` + `zeroTradeCells`）
- `strategy/UptrendLimitDown.ts`（`limitPct` help 文案）
- `package.json`（0.9.57 → 0.9.58）

**未改动**
- `strategy/backtest.ts`、`strategy/engine/signals.ts`、`strategy/indicators.ts`（撮合与判定零改动）
- 六项作弊检测基线数值

---

## 7. 残余与边界

- **未做 GUI 实机截图验证**：本轮为构建级验证（typecheck / lint / build / 专项 / 回归），
  布局与窗口行为的最终确认需在主子上机点一遍。紧凑表格在极窄窗口（<900px）下
  理由列会被 `truncate` 截断，属预期行为（悬浮可看全文）。
- **`limitPct` 仍允许被设成任意值**，只加强了提示；是否加保存前校验待定。
- 热力图的「部分格 0 笔」场景：界面已标「未触发」，但 `positiveRatio` 的分母仍是全部有效格，
  会把 0 笔算作「不盈利」。诊断结论不受影响（0 笔不会是正收益），但百分比读起来偏悲观 —— 已知，未改分母口径。
- 本次不涉及回测诚实性、策略能力与数据来源，四份历史遗留回归 FAIL 与数据缺口（2019 无日 K、
  dataset 2026-10 缺口、代理字段、东财行业）均未触碰。
