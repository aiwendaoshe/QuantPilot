# v0.9.62 · 底层数据管道加固（2026-12-03）

> 四项改造：① 前复权未来函数风险 ② 成交额缺失 ③ 容灾与数据校验 ④ Python 通道。
> 全程 paper / 离线研究，不接真实资金，**不构成投资建议**。

---

## 0. 先说结论：两条需求前提被实证推翻

| 主子的前提 | 实证结果 | 处置 |
|---|---|---|
| 「每天拉最新前复权数据覆盖本地」 | **Node 生产路径不成立**。`pullRunner.ts` 对 `date < 锚点` 的历史行直接 `skipped`，只 UPSERT 锚点日、INSERT 新日期；mock 全量重灌被 `mockGuard` 拦住（生产库 393 万行 → `allowed:false`）。`meta.pullEngine='node'`, `meta.adjust='qfq'` | 不做 393 万行的 raw 重写（那才会引入真实风险）；改为**锁定并证明** sticky-as-observed 口径 |
| 「海龟突破、均线放量突破都依赖成交额」 | 海龟确实用 `amount` 且只看最近一根；**均线放量突破用的是 `volumeRatio`（成交量），全文无 `amount`** | 两处都加成交额可靠性质控；如实注明 MaVolume 的放量轴并非 amount |

另外两个真实缺口被确认：
- `amount>0` 仅 **95.22%**（188,163 / 3,934,114 行为 0）；其中 **184,283 行 volume>0、amount=0** 是真缺口，其余多为停牌/退市零成交。2026 年覆盖率断崖到 **83.84%**。
- 跨源一致性校验**完全不存在**；新浪 provider 的 `getDailyBars()` 返回 `unsupported`，所以「腾讯 vs 新浪同日收盘价」以前根本没有实现条件。

---

## 1. 改造 1：前复权未来函数风险

### 1.1 真实现状

- `tencentProvider.ts:139-147` 请求带复权段，`adjust` 默认 `qfq`；`dataService.ts:2332` 硬编码 `adjust:'qfq'`。
- `pullRunner.ts:159-162`：`if (anchor && b.date < anchor.date) { out.skipped += 1; continue; }`
- `pullRunner.ts:149-150`：UPSERT 时 `amount=CASE WHEN daily.amount > 0 THEN daily.amount ELSE excluded.amount END` —— 真值不被 0 覆盖。
- `registry.ts:52`：`LOCKED.dailyBars = 'tencent'`；`registry.ts:239-243` 拒绝切换。
- 库内**无复权因子表、无分红派息表**（表清单实证）；`knownAdjustBias` 是 3 条 `preClose-unadjusted` 的文本留档，不是因子。

因此库里的日 K 是 **sticky as-observed** 序列：每根保留拉取当时所见的复权口径。在 T 日回测时，`date <= T` 的价格不会被 T 日之后的分红改写——主子担心的那条未来函数链在 Node 路径上并不存在。

### 1.2 落地措施

1. 新建 `strategy/pointInTimeGuard.ts`：
   - `pointInTimeBars(bars, T)` / `assertNoFutureBars(bars, T)`：硬截断与硬断言，杜绝把 T 之后的 K 线喂给因子。
   - `assertNoHistoryRewrite(incoming, anchorDate?)`：任何试图写入锚点日之前（或全库重灌）的行为直接抛错。
   - `auditPointInTime(bars, T, strict?)`：统计未来 K 线、拉取日晚于 T 的行、无法自证的 legacy 行；`strict=true` 时不把 legacy 当通过。
2. 新建 `scripts/migrate-point-in-time.mjs`：给 `daily` 加 `fetched_date` 列 + 两个触发器（新行写拉取日；价格/成交量被 UPDATE 时重新打标）。默认 dry-run，`--apply` 前**强制整库备份**。
3. 已对生产库执行迁移：备份 `C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db.bak-20261203010558`（697,794,560 B）；迁移后 10 列、两个触发器；**legacy 行 `fetched_date` 全为空——不伪造历史，如实标为不可自证**。
4. 新建 `_smoke/verify-point-in-time.mjs`：16/16 PASS（纯函数、写库源码锚点、meta 口径、迁移状态）。

### 1.3 诚实边界

- legacy 行的真实拉取日已不可考，不能声称「已证明 393 万行全无未来函数」；只能说**写库规则从今往后可审计、价格改写会留痕**。
- 未迁移为 raw + 复权因子表：库里没有因子/分红数据，硬做要用最新因子去反推历史，反而会引入主子最担心的那种未来函数。

---

## 2. 改造 2：成交额缺失

### 2.1 数据源实测（本节为新增证据）

- 本机 `py -3` 有 pandas 2.2.3 / baostock，**无 akshare**；已创建隔离环境 `python/.venv-akshare`，安装 `akshare 1.20.73`（未污染系统 Python）。
- ★ AKShare 1.20.46+ **接口改名**：`stock_zh_a_hist` → `stock_zh_a_hist_em`，`stock_zh_a_daily` → `stock_zh_a_hist_sina`。主子给的老接口名在新版会直接抛 `AttributeError`。
- ★ 东方财富 `push2` 对本机出口 IP **仍然限流/拒绝**（`Push2RateLimitError`：临时限流约 5 分钟，反复触发 40 分钟以上），与既有网络基线一致 → AKShare 的东财路径在本机不可用。
- ★ 新浪路径可用且**直接返回真实成交额**：
  ```
  ak.stock_zh_a_hist_sina(symbol='sh601091', start_date='20261125', end_date='20261202', adjust='')
  → 2026-12-01: close 17.73, volume 41,452,226, amount 746,703,723.0（元）
  ```
  而库中该日 `close=17.69, volume=41,452,200, amount=0` —— 真实成交额可取，不需要估算。
- 单位校验：`amount / volume ≈ 当日均价`（746,703,723 / 41,452,226 ≈ 18.01，与当日 17.73 收盘同量级），确认单位为元。

> 结论：主子推荐 AKShare 的方向正确，但**在本机必须走新浪通道**，且要用新版接口名；东财通道保留为容灾轮换但不作为首选。

### 2.2 落地措施

1. `strategy/amountGuard.ts`：
   - `isAmountReliable(bars, window=20)`：最近 20 根（不足取全部）**每一根** `amount` 必须是有限正数；任一为 0 / NaN / Infinity / undefined 即判不可信。
   - `recordAmountGuardRejection()` 有界记录最近 500 条剔除审计，只用于审计，不参与选股评分。
2. `TurtleBreakout.ts` / `MaVolume.ts`：在原有判定之前先过 `isAmountReliable`，不满足直接 `return null`，并记 `amountUnreliable`。海龟原先只看最近一根 `amount < 1e8`，现在升级为整段窗口可信；MaVolume 的放量轴仍用 `volume`，但按风控要求同样要求 amount 可信。
   - ★ 明确代价：2026 年 `amount=0` 占 16.16%，这两个策略在该区间会显著少出信号——这是**有意收紧**，不是数据变好。
3. `python/akshare_amount_backfill.py`（默认 `--dry-run`）：
   - 新浪优先（`stock_zh_a_hist_sina`，兼容旧名 `stock_zh_a_daily`），失败轮换东财（`stock_zh_a_hist_em`，兼容旧名 `stock_zh_a_hist`）；串行 + 0.35s 间隔 + 2^n 退避（上限 8s），禁止并发。
   - **只更新 `amount IS NULL OR amount<=0` 的行**，参数化 SQL，只写 amount 一列；真值永不被覆盖；绝不写 `volume × close`。
   - 单位校验：用同股同期库内已有真值算 `fetched/db` 中位比，落在 [0.5, 2.0] 才认作「元」；[500, 2000] 认作疑似千元直接跳过；锚点不足也跳过——**不做换算猜测**。为避免锚点不足，取数窗口前后各扩 45 天，但写入范围仍只限真正的缺失日期。
   - 支持 `--source auto|sina|eastmoney`、`--codes`、`--limit`、`--start/--end`、`--no-dry-run`。
4. 隔离环境：`python/.venv-akshare`（akshare 1.20.73 + pandas 3.1.2），未污染系统 Python。
5. **小样本 dry-run 实测**（`--codes sh.601091,sz.301688 --start 2026-11-01 --end 2026-12-02`）：
   ```
   目标 2 只，覆盖率 31/109 = 28.44%
   sh.601091 源=sina 单位=元(中位比1.000) 命中=22
   sz.301688 源=sina 单位=元(中位比1.000) 命中=22
   → 预计可补 44 行；dry-run 实际写入 0 行
   ```
   ★ 未执行全市场回填：5566 只 × 串行限速 ≈ 半小时以上，且会持续打新浪；主子确认后可分批跑。

### 验证

`_smoke/verify-amount-guard.mjs` **25/25 PASS**（含窗口内 0 → false、全正 → true、空数组 → false、两策略源码真调用、双源轮换、无估算、单位判定）。

---

## 3. 改造 3：容灾与数据校验

1. `src/main/services/providers/crossSourceCheck.ts`：
   - `fetchTencentDailyClose(code, date, adjust='none')` / `fetchSinaDailyClose(code, date)`：两边都取**不复权**收盘价（新浪无复权参数，不能拿 qfq 去比 raw），HTTP 直连不读代理环境变量。
   - `compareDailyClose()` 默认阈值 **0.5%**，严格 `>` 才拦截；任一侧 unavailable 时 `degraded=true` **放行**并记账——数据源抖动不能把库写空。
2. `pullRunner.ts`：写库前新增 `filterBarsByCrossSource()`，只校验本次真要写的锚点日/新日期；差异超阈值则剔除该 `code+date` 不写。每只最多查最近 5 个待写日期，避免 fill-missing 场景打出上千次 HTTP。默认开启，`checkCrossSource:false` 可关闭做 A/B。统计新增 `crossSourceChecked / Blocked / Degraded / blocked[]` 并进入进度消息。
3. `strategy/universeHealth.ts` + `dbPool.ts`：`scanUniverseHealth()` 识别 stale（在市但近 N 个交易日无日 K，默认 30）与 delisted（`out_date` 非空 / `list_status=0`）；`loadScreeningPool()` 默认剔除两者，`checkUniverseHealth:false` 可关闭。
   - ★ 刻意**不**全局接到 `scanPool`：回测路径依赖「区间全景 + 退市样本保底配额」，全局剔除会抹掉有意保留的退市样本，破坏幸存者偏差检验。
4. 实测边界：0.49% 放行 / 0.51% 阻止 / 恰好 0.5% 放行；生产库识别 stale **100** 只、delisted **343** 只，活跃清单 5123/5566。

### 验证

`_smoke/verify-cross-source.mjs` **ALL PASS**（阈值边界 6 项 + 生产库健康度 8 项）。

---

## 4. 改造 4：Python 通道

1. 设置页「数据源」新增 Python 通道配置区：可编辑解释器路径 + 「检测环境」按钮 + 结构化结果展示（版本 / pandas / baostock / akshare / 错误明细 / 安装命令）。
2. 新增 IPC `data:setPythonPath`（`SET_PYTHON_PATH`），路径落 `meta.pythonPath`；优先级 **用户配置 → `QUANTPILOT_PYTHON` → `py -3`/`python3` 自动探测**。探测真实执行 `<interpreter> -c ...`，缺失模块给出可执行 `pip install` 命令，不静默吞错。
3. 界面文案明确：打包版默认禁用 Python 引擎、需 Python 3.10+ 与 pandas/baostock、成交额补全推荐 AKShare 并给出安装命令、实验通道不接真实资金。
4. **未做自动下载 Python 独立环境**：桌面端静默下载/解压解释器属于高风险的供应链与体积决策，且用户机器上已有可用 `py -3`；改为提供隔离环境创建与显式配置引导，如实说明而非假装已具备无缝 ML 能力。

### 验证

`_smoke/verify-python-channel.mjs` **27/27 PASS**（常量/类型/router/preload/renderer 四处齐全、真实 `-c` 探测、安装命令、设置页引导文案、pythonPath 持久化）。

---

## 5. 交付与边界

- 安装包：`release/QuantPilot-Setup-0.9.62.exe`（含 v0.9.62 回测研究开关与本次四项改造）。
- 专项：时点 16/16、成交额 25/25、跨源与清单 ALL PASS、Python 通道 27/27；`typecheck` / `lint` / `build` 全 0。
- 全量回归 **47 套 43 PASS / 4 FAIL**：新增 5 套专项全过；4 个失败与 v0.9.61 基线逐字一致（`verify-journal-v0931`、`verify-journal-v0932`、`verify-journal`、`verify-ui-v0937`）。
- 口径对照用最终代码复跑两轮，结论不变：2025 `0/3/1`、2024 `2/1/1`（改善/变差/不变）。
- 生产库迁移备份：`quantpilot.db.bak-20261203010558`（697,794,560 B）。
- **边界**：跨源校验每只最多 2×5 次 HTTP，全市场拉取耗时明显上升；全市场成交额回填未执行（限速考虑）；legacy 行 `fetched_date` 为空，不声称全库 393 万行已自证；Python 自动下载未实现；所有分析不构成投资建议。
