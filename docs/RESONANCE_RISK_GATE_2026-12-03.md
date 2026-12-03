# v0.9.69 · 共振池风控优先重构（2026-12-03）

## 1. 主子反馈与根因

实机现象：系统已判定「市场偏空」且「N 字反包亮红灯」，但共振池前排仍是这类高危信号。

根因不是文案，而是**两条数据线从未交汇**：

- 健康度红灯在 `strategyHealthService` / `StrategyHealth.vue` 里算，只用于 Tab 打标；
- 共振池在 Worker 的 `aggregateByStrategy()` 里算，输入只有 signals，没有健康度；
- 前端 `resonanceVisible` 只在「所有命中策略都 blocked（红灯＋不适配）」时剔除，红灯单独存在时照样排在前面。

因此「警戒」和「排序」是两套互不相干的结论——典型的能力建好但没用上。

## 2. 四条硬规则（纯函数 `strategy/resonanceRisk.ts`）

| # | 规则 | 实现 | 作用范围 |
|---|---|---|---|
| 1 | 红灯策略一票否决 | 命中任一 `status==='red'` 的策略 → `priority=false`、`weight=0`，只进降级观察区 | 仅共振池展示排序 |
| 2 | 逆风趋势降权 | 市场「偏空/震荡」且命中 `family==='trend'`（meta.type=trend/breakout）→ `weight=0.5`、`priority=false`，禁止进前 5 | 仅共振池展示排序 |
| 3 | 紧急风险提示 | 有降级条目 → 顶部黄色警告；全部降级用主子原文，部分降级如实说「有 N 条」 | 仅 UI 提示 |
| 4 | 右侧高危标注 | `BIAS20 ≥ +15%` → 灰色【右侧高危】标签 + 具体数值 | 仅 UI 标注 |

补充：红灯 Tab 默认不再作为当前视图；切到红灯 Tab 时，榜单折叠为「高危观察区」（默认收起）。文案统一改为「已剥夺优先权，仅展示，禁止推荐交易」。

★ 规则 2 刻意不复用 `regimeSuitability()`（它只把「偏空」判为不适配）：震荡市里突破同样容易假信号。这是共振池自己的**展示口径**，不改 Tab 水印口径。

★ 所有权重只用于排序，**不进入任何收益、回测、资金路径计算**；纸面流水线/定时任务仍走 `familySplit:false` 单榜，完全不受影响。

## 3. 数据链路

```
strategyHealthService.get().strategies[id].status
  → strategyService.healthStatusesOf() / healthSignature()
    ├─ 选股指纹 v3 → v4，并纳入健康签名（红灯变化必须重算，不能命中旧缓存）
    ├─ Worker 载荷 healthStatuses → aggregateByStrategy({ healthOf })
    └─ 主进程兜底同一份 healthMap（Worker 挂掉也不让红灯票翻回前排）
  → ResonanceEntry.priority / weight / rankScore / redStrategyIds
      / headwindStrategyIds / riskReasons / rightSideHigh / rightSideText
  → ScreenResult.resonanceRisk（黄色警告与计数，后端算好）
  → dataService 磁盘缓存整条还原 → stockStore → Dashboard 分区渲染
```

右侧高危取数：评分注解 `annotateStrategyScore()` 把 MA20 正乖离以**小数**写进 `signal.extra.bias20`；读不到时退化解析策略因子 `bias20` 的展示值（如 `+18.02%`）。两者都读不到就不打标签，绝不拿「没数据」当「右侧高危」。

前端**只消费后端 `priority` 字段**，不重新判红灯/逆风——否则「后端否决、前端按老规则放回前排」会再次发生。

## 4. 验证结果

- `_smoke/verify-v0969-resonance-risk.mjs`：**44 PASS / 0 FAIL**（红灯一票否决、偏空/震荡各降权 50%、多头不降、左侧策略不被误列、BIAS 两条取数路径、黄色警告两种措辞、无注入时旧行为逐字不变、全链路源码锚点）。
- 回归：v0968 归因 25/25、v0966 共振 15/15、v0961 103/103、短期反转 19/19、首板回调 35/35、行业/指数门禁 36/36、质量成长 24/24、年度数据闸门 34/34。
- `typecheck` / `lint` / `build` 全绿。

★ 测试夹具踩坑（按「断言失败先纠正假设、绝不放宽标准」处理）：
1. 用 `maBullish + maVolume` 造右侧高危样本 → 同属 A 组被伪共振去重，必须换跨组策略；
2. `qualityGrowth` 的 `meta.type` 是 `trend`（注册表真源），偏空下确实属于逆风，不能把断言改成「基本面不降」；
3. BIAS 文案原先没带 `+`，按 7 因子口径统一改为显式正号，而不是把断言改成 `18.02%`。

## 5. 边界与诚实声明

- 门禁是**展示优先级**规则，不是买卖建议；红灯 ≠ 预测会跌，绿灯 ≠ 能赚钱。
- 「趋势/突破类」按注册表 `meta.type` 映射的 family 判定；质量成长虽然属基本面因子组，但 meta.type=trend，偏空下同样降级，此处如实披露。
- 右侧高危只用 BIAS20 单一口径，未叠加筹码分布/换手率等维度。
- 前 5 名是硬上限：只有 `priority=true` 的条目会进入前端「优先展示区」；若全部降级，优先区为空、观察区照常展示，绝不为了填满前 5 而放回高危票。
- 未做 GUI 实机截图；全程 paper/离线，不接真实资金，**不构成投资建议**。
