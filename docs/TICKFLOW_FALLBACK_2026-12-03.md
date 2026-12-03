# v0.9.72 · 日 K 同口径兜底源（TickFlow）交付说明

## 1. 为什么要做

2026-12-03 仪表盘反复出现：

> 日 K 数据源已断链：腾讯前复权 qfq 当前不可用……（日 K 源单一且主源——暂无自动降级方案）

本机复测证据：

| 端点 | 结果 |
|---|---|
| `proxy.finance.qq.com/ifzqgtimg/.../fqkline/get?...qfq` | HTTP 501 + WAF 挑战页 |
| `web.ifzq.gtimg.cn/.../fqkline/get?...qfq` | HTTP 501 + WAF 挑战页 |
| 浏览器 UA / Referer 绕过 | 仍 501 |
| 腾讯 `kline/kline`（不复权）与 `qt.gtimg.cn` 快照 | HTTP 200 |

即：**WAF 只封复权路径**，且只在主源+老 host 两个同源入口上，所以 v0.9.12 的 host 级 failover 一起失效，全市场增量更新新增 0 根。

## 2. 为什么选 TickFlow（而不是清单里的其他源）

全部为 2026-12-03 本机实测，不引用宣传文案：

| 源 | 实测 | 判断 |
|---|---|---|
| **TickFlow 免费层** | `adjust=forward` 前复权；单只≈1s、批量 10 只≈1s；30 只×20 根=591 根对拍生产库，收盘 579 一致（98.0%）、OHLC 577 一致，**最新根 30/30 一致**；偏差全部集中在 sh.600882（14 根，约 1% 复权因子差） | ✅ 选为兜底 |
| BaoStock | 免费、登录成功、80~160ms/只，`adjustflag=2` 前复权并额外给换手率；但历史与腾讯 qfq 算法不同源 | ⏸ 留作换手率回填（本版不进 K 线主链） |
| AshareAPI | `/v1/kline` 前复权、带 amount/turnover，样本 OHLCV 全对；匿名限流 **5 次/分**，偶发 degraded | ⏸ 仅适合小批量校验 |
| EFinance / Qstock（东财系） | `push2his` HTTP 000，服务端 abrupt close | ❌ 本机出口不可用 |
| Mootdx | 3 个常用服务器 TCP 7709 全 CLOSED；TDX 日 K 不复权 | ❌ 双重不可行 |
| Qlib / Yahoo | Yahoo HTTP 429 | ❌ |

**结论更正**：README 与 `docs/DATA_LAYER_MIGRATION.md` 里「日 K 没有第二个 qfq 源」是 2026-10 的实测结论，现已过期；两处已加更正声明，历史段落保留留档。

## 3. 实现口径（A 方案，资金路径零改动）

1. **新增 `TickFlowProvider`**：`dataAdjust='qfq'`、仅 `dailyBars` 能力，端点 `https://free-api.tickflow.org/v1/klines?adjust=forward`；volume 手→股 ×100，amount 元直接落库，时间戳按 UTC+8 转日期。**免费层盘中不更新，只用于收盘后补根。**
2. **仅故障切换**：注册顺序固定在腾讯之后；`LOCKED={dailyBars:'tencent'}` 不变，`setPreferred('dailyBars','tickflow')` 仍直接抛错。腾讯两个 host 都传输失败才轮到兜底。
3. **重叠根对拍闸门**（`checkFallbackOverlap`，纯函数）：只有与库内最近最多 3 个共同交易日的 O/H/L/C 全部一致（绝对容差 **0.05 元**）才允许追加；无重叠日或任一根超差 → **整只跳过**，不写锚点日、不覆盖历史、不算成功。`sh.600882` 这类 ~1% 复权因子漂移会被拦下。
4. **状态明示**：`DbStatus.fallbackProvider/fallbackUsed/fallbackRejected/fallbackAt` 由每次拉取覆盖写入（主源恢复即归零）；仪表盘横幅区分「兜底已供数 N 只 / 对拍拒绝 M 只 / 未取得兜底」三种情况，设置页显示最近一次统计。主源熔断不再被翻译成「完全停摆」，也不把兜底说成无风险。
5. **未做**：不改历史 K 线、不重灌 995 万根、不接资金路径、不引入 Python 依赖（Node 直连 HTTP）、不把 TickFlow 放进用户可选项。

## 4. 验证

- 专项 `verify-v0972-tickflow-fallback` **14/14**：注册顺序/LOCKED、纯函数四类对拍、端到端临时库（强制腾讯失败 → TickFlow 补回 12-03 新根、历史 amount 保真；人为改坏锚点 → 整只拒绝 0 写入）。
- 回归：v0971 27、v0970 39、v0969 44、v0968 25、v0966 15、v0961 103、v0965 飞书端到端（又向群里发了一条测试消息）、cross-source、daily-bridge 22、ui-bridge 19、amount-guard 25、amount-apply 4，全绿。
- `test_providers.ts` 两条断言按事实更正：腾讯 WAF 故障时 provider 可为 tickflow，且该源提供真实 amount（旧断言写死 tencent / amount=0）；重跑全通过。
- typecheck / lint / build 全绿；安装包 asar 核验见打包记录。

## 5. 边界与风险

- 免费层**盘中不更新**，当日实时 K 仍依赖腾讯快照；兜底只在收盘后补根。
- 两个 qfq 源不是同一份数据：对拍是最低门槛，不能证明所有历史行等价；所以只追加、不覆盖。
- 若 TickFlow 也被限流，仍然如实报失败；本版没有第三条自动兜底链。
- 数据仅为技术状态评估，paper/离线，不接真实资金，**不构成投资建议**。
