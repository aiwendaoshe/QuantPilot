# v0.9.75 · 拉取任务标的级断点续拉（2026-12-03）

## 一、主子反馈与根因

> 「增量回填时，每次都是从 0 开始拉取，明明看着进度条已经拉取了 1800 条，一旦中断，又从 0 开始，我觉得应该断点续拉才对」
> 「全量回填也有这个毛病」

两条反馈是同一根因，且全量更严重：

| 文件 | 位置 | 问题 |
|---|---|---|
| `src/main/services/pullRunner.ts` | `let done = 0` | 进度计数每次调用从 0 开始 |
| 同上 | `let cursor = 0; const i = cursor++` | 标的游标纯内存，进程退出/中断即丢 |
| 同上 | `resolveCodes()` | 每次重新生成完整清单；full/fill-missing 直接吃新浪名单顺序，不落盘 → 连「第 1800 只是谁」都无法复现 |
| `dataService.ts` | `emitProgress()` | 只广播不落盘 |
| `stockStore.ts` | `pullProgress = null` | 前端每次发起主动清零 |
| `pullTask` Promise 锁 | `finally { pullTask = null }` | 中断后锁释放，下次全新开始 |

`docs/DATA_LAYER_MIGRATION.md` 架构图写了「断点续传」，但实现里**从未落地**，也没有任何测试覆盖。

## 二、实现（三种模式全覆盖）

新增 `src/main/services/pullCheckpoint.ts`，两张表：

- `pull_job`：任务快照（fingerprint / 完整 codes JSON / done / bars / status / 时间戳）
- `pull_job_done`：每个已处理 code 一行，**逐只 INSERT 不攒批**（中断时最后一只也算数）

三条硬约束：

1. **清单稳定可复现**：`runNodePull` 把 codes 排序后再交给 checkpoint。full/fill-missing 的名单顺序本就无业务含义，排序让指纹稳定；names 映射不受影响。
2. **指纹一致才恢复**：`mode + universe + barsPerCode + adjust + 排序 codes 的 FNV-1a 哈希` 全同才认同一任务。改范围/回溯根数/复权口径 → 开新任务，绝不复用旧断点。
3. **只记「已尝试」，数据正确性仍由 writeOne 的 date 锚点负责**：恢复时跳过已处理标的，历史行不重灌、不擦除。

行为：

- 中断（看门狗 / 异常）→ `status=aborted`，保留 done 明细；UI 提示「上次在 1800/5400 只处中断，再点同一按钮从断点续拉」。
- 完成 → `status=completed`；下次同类点击开新任务，进度从 0 正常开始。
- 进度首条事件即带断点值：`断点续拉：已完成 1800/5400 只，本次继续剩余 3600 只…`，进度条不再闪回 0。
- 提供「从头开始」按钮（`resume=false`），用户主动选择才忽略断点，不默认。
- **显式 codes（自选股更新 / 离线测试）不建 checkpoint**：否则一次「更新自选」会清掉正在进行的全量回填快照。

一句话链路：
`Dashboard.doPull → stockStore.pullHistory(resume) → data:pullHistory → runNodePath → runNodePull → beginCheckpoint / markCodeDone / finishCheckpoint`。

## 三、验证

- 专项 `_smoke/verify-v0975-checkpoint.mjs`：**16 PASS / 0 FAIL**。mock 卡死第 3 只触发看门狗 → checkpoint aborted/done=2 → 同参重跑从第 3 只开始、前 2 只零重复请求、进度首条 done=2 → 完成落 completed；另覆盖 resume=false 从头、指纹随参数变化、名单乱序排序后稳定恢复、历史行逐字段零改写。
- 回归：v0974 11 PASS/1 SKIP（真网络仍被风控）、v0973 25、v0972 15、v0971 27、v0970 39、v0969 44，全绿。
- `npm run typecheck` / `npm run lint` / `npm run build` 全过。
- ⚠️ `_smoke/p3/test_pull.ts` 真网络路径被数据源风控打断（看门狗 30s 无响应，与 v0974 探活超时同因），**非本次改动引入**；P3 核心写入语义（历史零改写、只补新根）已用 mock 纳入 v0975 专项覆盖。

## 四、边界

- 断点只对 Node 路径生效；用户显式切到 Python/baostock 旧引擎时不建 checkpoint（实验项，非默认）。
- 「已处理」含服务端波动失败的标的：断点续拉的目标是跳过重复劳动，失败票不会自动重试；需从头重跑时可点「从头开始」。
- 免费源风控会随时变化；断点续拉提升的是**中断恢复能力**，不保证任意时刻都能拉到数据。
- 本版本不涉及任何策略、评分、资金路径改动；不构成投资建议。
