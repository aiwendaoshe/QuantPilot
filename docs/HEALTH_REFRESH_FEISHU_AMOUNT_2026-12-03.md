# v0.9.65 · 策略健康度刷新 + 飞书推送 + 全市场成交额回填收口

> 日期：2026-12-03 · 基线：v0.9.64（`8e67973`）· 交付：`QuantPilot-Setup-0.9.65.exe`
> 定位：本版本只做**诊断链路与数据真实性的修复**，不新增策略、不改回测撮合口径、不接真实资金。
> 所有分析不构成投资建议。

---

## 0. 本轮主子反馈（三个实机问题）

| # | 反馈 | 结论 |
|---|---|---|
| 1 | 「策略健康度中的四项体检除数据体验外，其他三项好像不会刷新数据，即使运行了共振、回测以及参数稳健性后，刷新汇总也不会更新数据」 | 不是前端刷新失效，是**结论只存在进程内存 + 跑错页面**。已做持久化快照 + 来源明示。 |
| 2 | 「定时任务已经开启，但飞书不不推送消息」 | Webhook 本身可用；根因是**旧调度只在恰好 15:30 那一分钟触发、错过永不补跑**，且「立即选股一次」按钮压根不走推送链路。已做过点补跑 + 幂等 + 业务码解析 + 自检入口。 |
| 3 | 全市场成交额回填（上轮已确认「现在开始分批真实写库」） | **已全部跑完**：88 个真实写库批次 + 1 个 dry-run，覆盖率 `95.22% → 99.9014%`。 |

---

## 1. 策略健康度「三项不刷新」根因与修复

### 1.1 根因（四条，全部实证）

1. **数据体检是实时读的，另三项不是。**
   `strategyHealthService.get()` 里 `status: dataService.getStatus()` 每次实时读，所以只有数据维度会变；
   另外三项走 `resonanceService.peek()` / `walkForwardService.peek()` / `paramRobustnessService.peek()`，
   原来**只读进程内存 `cache`**，软件一重启就全丢。

2. **`buildStrategyHealth()` 对 `null` 是严格的。**
   `buildAlpha` / `buildRobustness` / `buildTechnical` 拿到 `null` 一律返回 `assessed:false` / `status:'unknown'`。
   所以不是「刷新汇总没刷新」，是「没数据可显示」——页面行为是对的，缺的是证据。

3. **`data:pullHistory` 会静默清缓存。**
   `ipc-router` 里拉完 K 线会调 `resonanceService.invalidate()` / `walkForwardService.clearCache()` /
   `paramRobustnessService.clearCache()`，内存结论当场作废。

4. **跑错页面**（最容易踩的一条）：
   - 「历史超额」只认**「样本外检验」页**（`walkforward:run`），**普通「回测」页不计入**；
   - 「当前技术状态」只认**「共振榜」页**（`ranking:resonance`），**仪表盘「多策略共振池」不计入**；
   - 「参数稳健性」只认**「参数稳健性」页**（`paramRobustness:run`）。
   日志实证：11:40 跑过共振扫描、11:42 软件重启，缓存随之丢失。

### 1.2 修复

**新增 `src/main/services/healthSnapshotStore.ts`** —— 独立 `health-snapshots.json`（不复用 `config.json`，
避免与 scheduler/display 互相写回覆盖）：

- 每条快照带 `savedAt` + `version` 数据指纹；
  `dataVersion()` = `barTo|barCount|dataSource|adjust|poolLimit`，与三个 service 的 `cacheKey` 同源。
  `amountCoverage` **刻意不入指纹**：成交额回填不改 OHLCV / 池口径。
- `saveSnapshot(kind, result)`：三个工具跑成功后落盘。
- `loadSnapshot(kind)`：内存优先 → 盘上恢复 → **版本不符返回 `stale`**，绝不拿旧结论给新数据背书。
- `snapshotMeta(kind, inMemory)`：`memory` / `disk` / `stale` / `none` 四态，纯展示、不参与判定。
- `clearSnapshot(kind)` / `clearAllSnapshots()`：显式作废。

**三个 service 改造**（`resonanceService` / `walkForwardService` / `paramRobustnessService`）：

- `get()` / `run()` 成功后 `saveSnapshot(...)`；
- `peek()` 内存优先、盘上恢复、`stale` 返回 `null`；
- 新增 `peekMeta()`；
- `invalidate()` / `clearCache()` **同步清盘上快照**（双保险，不依赖指纹恰好变化）。

**★ 补上一处诚实性漏洞（本轮新发现）**：
`dataVersion()` 只覆盖行情数据，**不覆盖策略配置**。用户改了止损/权重/启用开关后，指纹一个字没变，
旧快照就会在重启后被当成有效证据恢复 —— 等于拿旧参数的结论给新参数背书。
修复：`ipc-router` 的 `strategy:configSave` / `strategy:applyPreset` 显式调 `clearAllSnapshots()`，
与 `dataVersion` 的 stale 判定构成「一个管配置、一个管数据」的双保险。

**UI（`StrategyHealth.vue` / `strategy/health.ts` / `strategyHealth.types`）**：

- 每个工具卡片显示来源：
  `本次运行（内存）` / `上次运行（重启后恢复）· 时刻` / `上次结论已因数据更新作废，需重跑` / `尚未运行过对应工具`。
- 四项体检顶部新增说明框，明写三个「跑错页面」歧义 + 重启恢复 + 数据更新作废 + 本页只读不重算。
- `buildAlpha` 未评估的 `actionHint` 改为「去「样本外检验」页…（普通「回测」页不计入本项）」。
- 修掉一个样式笔误 `border-red-500-40` → `border-red-500/40`。

---

## 2. 飞书「开了却不推送」根因与修复

### 2.1 根因（先排除 Webhook 本体）

- 本机 `config.json`：`enabled=true`、`hour/minute=15:30`、Webhook 已落盘（81 字符）、`notifyDesktop=true`。
- `main.log` 从 12-01 到 12-03 只有「定时选股已启动：每日 15:30」和「配置已保存」，
  **没有 `[scheduler] 选股完成`**，也没有任何推送记录。
- 直接 `curl` 对 Webhook POST 测试消息 →
  `{"StatusCode":0,"StatusMessage":"success","code":0,"data":{},"msg":"success"}`、HTTP 200。
  **Webhook 完全正常**，主子群里当时应已收到诊断消息。

真实根因三条：

1. `schedulerService.tick()` 原来只在 `now.getHours()===cfg.hour && now.getMinutes()===cfg.minute` 触发，
   **要求恰好 15:30 那一分钟软件正在运行**；错过不补跑，当天就永远不触发。
2. 设置页「立即选股一次」调 `store.runScreener()`，**不经过 `schedulerService.runAndNotify()`**，所以不推送。
3. 旧飞书推送只判 `resp.ok`。飞书自定义机器人**关键词/签名/IP 白名单失败也返回 HTTP 200**，
   只是 `body.code != 0` —— 这类失败被静默吞掉，日志里什么都看不到。

### 2.2 修复

**`src/main/services/schedulerService.ts` 整体改造**：

- 独立 `scheduler-state.json` 状态文件：`lastRunDate`（当日幂等）、`lastPush`（结构化结果）。
- `postFeishu()` 解析 `body.code` / `body.msg` / `StatusMessage`：
  `ok = resp.ok && (code === null || code === 0)`；成功/失败/异常全部留痕并返回结构化结果。
- `start()` 启动后立刻 `void this.tick()`；`setConfig()` 保存后也立刻 `tick()`（启用当场生效，不必等下一分钟）。
- `tick()` 改为「**准点 或 当天已过点且当日尚未跑过**」触发，先落 `lastRunDate` 再跑，当日幂等。
- **异常撤销幂等位**：选股/流水线抛异常时清空 `lastRunDate`，允许下一分钟重试；
  飞书业务失败不抛（返回结构化失败），不会因此反复刷屏。
- `testPush()`：只发一条测试消息，不跑选股、不写台账。
- `runNow()`：完整跑一次（选股 + 桌面通知 + 飞书），验证定时链路而不必等到 15:30。

**IPC 链路**（项目用通用类型安全 `invoke<C extends IpcChannel>`，preload / `quant-api.d.ts` 是泛型封装，
**无需逐通道加方法**，故只补四层）：

| 层 | 文件 | 改动 |
|---|---|---|
| 常量 | `src/shared/constants/channels.ts` | `SCHEDULER_TEST_PUSH` / `SCHEDULER_RUN_NOW` |
| 类型 | `src/shared/types/ipc.ts` | `IpcRequestMap` / `IpcResponseMap` 各加两项；`FeishuPushResult` / `SchedulerRunNowResult` |
| handler | `src/main/ipc-router/index.ts` | 两个新 handler + `clearAllSnapshots()` 接入配置变更 |
| store | `src/renderer/src/stores/stockStore.ts` | `testFeishuPush()` / `runSchedulerNow()` |
| UI | `src/renderer/src/views/Settings.vue` | 三个入口 + 结构化结果卡 + 口径说明 |

**设置页三个入口刻意分开**（避免再误判）：
- 「测试飞书推送」→ 只测 Webhook，展示 `HTTP 状态 / 飞书业务码 / 返回消息 / 错误`；
- 「立即运行一次并推送」→ 完整链路，展示推送结果与选股摘要；
- 「仅选股（不推送）」→ 保留旧按钮但改名 + tooltip，明确它不发通知、不推飞书。

口径说明明写：**当前时间若早于触发时刻不会立刻推送**；过点补跑只在「当天已过点且当日尚未跑过」时触发；
飞书业务失败也返回 HTTP 200，本版已解析业务码不再静默吞。

---

## 3. 全市场成交额回填（上轮「现在开始分批真实写库」的收口）

### 3.1 最终结果

| 指标 | 数值 |
|---|---|
| 批次 | 89（首批 dry-run 1 + 真实写库 88） |
| 标的覆盖 | 5,231 / 5,231 |
| 补入行数 | **184,283** |
| 失败批次 / 失败标的 | **0 / 0** |
| 数据源 | 新浪 5,231 次（东财 push2 仍被本机出口 IP 封锁，自动轮换生效） |
| 覆盖率 | `95.22%` → **`99.9014%`**（缺失 3,880 / 3,934,114） |
| 剩余缺口 | **3,880 行全部为停牌零成交**（`volume=0`），`missingWithVolume=0`，**不应补、也不允许估算** |
| 影响标的 | 107 只；按年 2023:37 / 2024:2057 / 2025:1029 / 2026:757 |

### 3.2 库级完整性闸门（`_smoke/verify-amount-apply-integrity.mjs`，4 PASS / 0 FAIL）

ATTACH 回填前备份库，按 `(code,date)` 逐行比对：

- `真值零覆盖`：备份 `amount>0` 的行现值逐字未变，`truthChanged=0`；
- `补入行数与脚本自报一致`：库内新补 `184,283` ≡ 88 个 apply 批次自报合计；
- `缺口守恒`：`3,880 + 184,283 = 188,163` ≡ 备份缺失数；
- `补入值全部为正且有限`：`min=1,203,048` 元、`max=34,993,989,963` 元。

单位佐证：`amount/(volume×close)` 样例 `0.992 ~ 1.012`（≈1，单位为元）；
恰好等于 `volume×close` 的行 `91 / 184,283`（0.05%），属真实成交巧合而非估算填充。

> 口径：只补 `amount IS NULL OR amount<=0` 的行，**不覆盖真值、不用 `volume×close` 估算**、
> 单位中位比校验通过才写。不接真实资金、不下单。

---

## 4. 验证清单

| 项 | 结果 |
|---|---|
| `npm run typecheck` | **PASS**（node + worker + vue-tsc 全 0） |
| `npm run lint` | **PASS**（0） |
| `npm run build` | 见打包任务 |
| `_smoke/verify-v0965.mjs` | **28 PASS / 0 FAIL** |
| 真实 Electron 启动探针（0.9.65 asar） | **PASS**（`whenReady` 走通、无重复注册崩溃、缩放/菜单/托盘/启动完成齐全） |
| **端到端启动补跑探针** | **PASS**：真实 asar + 预置「已过点/启用/真实 Webhook」→ 日志实证 `触发每日选股（过点补跑）` → `选股完成` → `飞书推送成功 http=200 code=0` → 幂等位落盘 |
| 成交额完整性闸门 | **4 PASS / 0 FAIL** |
| 成交额 `--stats` | 99.9014%，3,880 行均为停牌零成交 |

专项验证用 **esbuild 打包真实 TS 源码 + 隔离 mock**（不是复制逻辑造绿），覆盖：

- 真实 Webhook `testPush` → `ok=true / http=200 / code=0`（主子群里已收到 1 条测试消息）；
- `HTTP 200 + code=19021` → 判失败且 `error` 含「关键词」，**不再静默吞**；
- 未配置 Webhook → 明确提示先保存设置；
- `runNow` → 选股 + 桌面通知 + 飞书全链路，且不占用当日定时额度；
- 过点补跑触发 / 当日幂等不重复推送 / 业务失败保留幂等位不刷屏；
- 健康度快照 save→恢复、数据版本变更判 stale、单项/全量清理、来源四态；
- 源码链路静态核验（防「只改 UI 没接后端」）：handler、常量、类型映射、清快照调用点、业务码解析、页面文案。

---

## 5. 交付清单

- `release/QuantPilot-Setup-0.9.65.exe` —— 新安装包（三段版本号，不覆盖 0.9.63 / 0.9.64）。
- `docs/HEALTH_REFRESH_FEISHU_AMOUNT_2026-12-03.md` —— 本报告。
- `_smoke/out-v0965/verify-v0965.json` —— 专项验证报告（本地，不入 Git）。
- `_smoke/verify-v0965.mjs` / `_smoke/verify-v0965-feishu-boot.mjs` —— 专项与端到端启动探针（本地 smoke，被 `.gitignore` 忽略）。
- `_smoke/out-amount-backfill/integrity-check.json`、`gap-stats.json` —— 回填完整性与缺口统计（本地）。

**安装建议**：先卸载已装的 0.9.63 / 0.9.64，再装 0.9.65。

**验证动作（装完可直接做）**：
1. 设置 → 定时任务 → 点「测试飞书推送」→ 应看到 `HTTP 200 / code 0`，群里收到一条测试消息；
2. 点「立即运行一次并推送」→ 应看到选股摘要 + 推送成功；
3. 分别去「样本外检验」「共振榜」「参数稳健性」页各跑一次 → 回「策略健康度」点「刷新汇总」→
   三项应显示「本次运行（内存）」；重启软件后再刷新 → 应显示「上次运行（重启后恢复）」；
4. 拉一次新 K 线或改一次策略参数 → 再刷新 → 应显示「已因数据更新作废 / 尚未运行过」，需重跑。

---

## 6. 诚实边界

1. **未做 GUI 实机截图**：主子实例在运行，避免打扰；本轮结论来自源码、日志、打包产物、启动探针、
   类型检查、专项 smoke 与真实 Webhook 请求。上面的「验证动作」请主子装完亲自过一遍。
2. **飞书群本轮共收到 2 条真实测试消息**：① `testPush` 的「推送测试」；② 端到端启动探针的
   「每日选股」摘要（隔离库无标的，故为「今日无信号」类内容）。均为验证用途，非策略信号、非投资建议。
   `runNow` 的实机效果请主子点设置页按钮确认。
3. **剩余 3,880 行不补**：全部是停牌零成交，补 `amount=0` 之外的任何值都是编造；不追求账面 100%。
4. **东财 push2 仍被封**：本轮回填全部走新浪，未做「强行解封东财」的尝试。
5. **健康度快照只认数据 + 配置变更**：工具自身参数（如 walkForward 的窗口数）改变目前不单独入指纹，
   依赖用户重跑；未做「工具参数指纹」，避免引入跨模块循环依赖。
6. **定时任务仍需软件运行**：过点补跑要求「当天软件曾启动过且已过点」，不是云端定时；早于触发时刻不会自动推。
7. **未推进**短期反转调优到正收益、行业轮动 10 年指数数据重喂模型（脚本已 dry-run 就绪，未写库）；
   两者仍是开放项。
8. ★**一次已修复的工程踩坑（如实留痕）**：核验 asar 时用了
   `asar extract-file <archive> package.json`，该命令按 basename 把文件落到当前目录，
   把项目根目录 `package.json` 覆盖成 asar 内的**精简版**（丢了 16 个 `scripts` 与 18 个 `devDependencies`），
   且一度误提交进 `8834e13`。发现后立即从 `git show HEAD~1:package.json` 恢复完整内容、仅保留版本号
   `0.9.65`，补提交 `a6f01fe` 并双推；复核 diff 只剩版本号一行、JSON 可解析、typecheck 复核通过。
   **EXE 是覆盖前打好的，asar 内版本 0.9.65 未受影响**；三端 HEAD 均为 `a6f01fe`。
9. 全部为技术状态评估与数据真实性修复，**不预测走势、不保证赚钱、不连真实资金**，不构成投资建议。
