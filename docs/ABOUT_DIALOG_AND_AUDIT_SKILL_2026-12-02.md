# v0.9.52 交付报告 · 关于对话框原生化 + 审计加固 Skill

日期：2026-12-02

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 关于对话框原生化 | ✅ 完成：顶部按钮改为弹独立模态窗，仿 Windows 原生风格，保留二维码 + 免责声明全文，专项冒烟 18/18 |
| 审计加固 Skill | ✅ 完成：`quant-audit-and-guard` v1.0.0，四阶段 A/B/C/D + 三条硬约束 + 四区块输出模板 |
| 质量门 | typecheck / lint / build 全 0；回测与引擎代码一行未动 |

---

## 1. 问题定位：为什么「点确定窗口就隐藏了」

主子反馈的截图：顶栏「ⓘ 非投资建议」小按钮，点后出现一个页面，点「确定」窗口就没了。

根因（读源码实证，非猜测）：

- `src/renderer/src/App.vue` 中该按钮是 `<RouterLink to="/about">`，它在**主窗口内做路由跳转**，把整个主界面换成关于页（`About.vue` 由 `route.meta.fullscreen` 独占整窗）。
- `About.vue` 的 `close()` 是 `window.close()`。当关于页跑在**主窗口**里时，这句关的就是主窗口本身 → 表现为主子看到的「窗口隐藏」。
- 项目里其实另有一条正确路径：菜单「关于 QuantPilot」(F1) 和托盘菜单走 `openAboutWindow(main)`，弹的是**独立 BrowserWindow**。两条入口行为不一致，顶栏按钮走了错的那条。

关键约束：**Electron 原生 `dialog.showMessageBox` 无法内嵌二维码图片**。主子要求「在此基础上加二维码图片」，所以采用「仿 Windows 原生关于对话框外观的**独立模态 BrowserWindow**」——外观对齐图2（白底、蓝色圆形 i 图标、蓝色标题、版本行、右下确定），但能放二维码 + 免责声明，且是真正独立的窗口。

## 2. 变更文件清单与关键片段

| 文件 | 动作 | 关键点 |
|---|---|---|
| `src/renderer/src/App.vue` | 改造 | `<RouterLink to="/about">` → `<button @click="openAbout">`；新增 `openAbout()` 调主进程 API，不再跳路由 |
| `src/shared/constants/channels.ts` | 新增 | `APP_ABOUT: 'app:about'` 通道 |
| `src/shared/types/ipc.ts` | 新增 | `IpcRequestMap` / `IpcResponseMap` 各登记 `'app:about': void` |
| `src/main/ipc-router/index.ts` | 新增 | `[IPC.APP_ABOUT]: (e) => openAboutWindow(BrowserWindow.fromWebContents(e.sender))` |
| `src/preload/preload.ts` | 新增 | `openAbout(): Promise<void>` 暴露给渲染层 |
| `src/renderer/src/quant-api.d.ts` | 新增 | `openAbout()` 类型声明 |
| `src/renderer/src/views/About.vue` | 重写 | 白底 + 蓝色 i 图标 + 蓝色标题 + 版本行 + 右下确定按钮（仿图2），保留公众号二维码与免责声明全文；`window.close()` 注释明示只关关于窗 |
| `src/main/about.ts` | 改造 | `backgroundColor: '#ffffff'`（加载首帧不闪深色） |

```ts
// App.vue：老 bug 的修复点
function openAbout(): void {
  void window.quantApi.openAbout();   // 不再 router.push('/about')
}
// ipc-router：用 sender 反查主窗作 parent
[IPC.APP_ABOUT]: (e) => {
  openAboutWindow(BrowserWindow.fromWebContents(e.sender));
}
```

复用既有 `openAboutWindow()`：它已是单例 + 模态（`parent: main, modal: true`）+ 关闭时 `releaseParent(main)` 解锁父窗，菜单 F1 / 托盘 / 顶栏按钮现在共用同一窗，不会出现两扇关于窗。

## 3. 验收清单（逐项实证）

- ✅ 专项冒烟 **18/18**（`_smoke/verify-about-dialog.mjs`）：
  - A 入口 2 项：`@click=openAbout` 生效、`to="/about"` 残留 0
  - B IPC 链路 5 项：channels / 请求响应映射 / ipc-router / preload / renderer 类型四处登记齐全
  - C 关于窗 7 项：独立 BrowserWindow + 模态、父窗释放、白底、`window.close()` 只关本窗、二维码保留、免责声明全文保留、原生风格元素齐全
  - D 构建产物 4 项：`dist/index.html` 存在、`app:about` 进主进程产物、`openAbout` 进 preload 产物、二维码资源随包分发
- ✅ `npm run typecheck`（node + web）全 0
- ✅ `npm run lint` 全 0；`npm run build` 全 0
- ✅ **回测 / 引擎 / 风控 / OMS 代码一行未动** → 六项动态作弊检测数值与 v0.9.51 完全一致（本轮无 `strategy/` 改动，无需重跑亦不产生差异）

## 4. 审计加固 Skill 交付

**落盘位置**：`C:\Users\Administrator\.workbuddy\skills\quant-audit-and-guard\SKILL.md`（用户级，跨项目可用，不进 QuantPilot 仓库）。

**frontmatter**（严格按主子给的 4 字段）：

```yaml
---
name: quant-audit-and-guard
description: 对量化选股软件进行数据真实性、回测诚实性、风控前置性和回测-实盘一致性的审计与补全
triggers: 当用户提到“审计量化系统”“检测未来函数”“检查幸存者偏差”“回测作弊检测”“前置风控”“回测实盘一致性”时加载
version: 1.0.0
---
```

**正文结构**（164 行）：

- **角色定义**：量化系统审计员 + 加固工程师；职责是判断策略是否值得信任，不是调策略；四条铁律（审计先于优化 / 纠正错误假设不放宽标准 / 证据优先 / 只做事后与技术状态评估）。
- **四阶段工作流（不可跳步）**：
  - 阶段 A：六维度静态审计清单（数据层 / 回测引擎 / 一致性 / 风控 / 可审计性 / 资产化，共 18 个必查项，每项带通过判据），只读不跑回测；
  - 阶段 B：六项作弊检测（未来函数信号-成交时序 / 财务前视 / 幸存者偏差 / 成交价真实性 / 成本敏感性 / 双口径对比），嵌入 esbuild + verify 的调用方式模板与逐项硬判据；未来函数或幸存者偏差 FAIL 即 `pause=true`；
  - 阶段 C：按 P0/P1 补全 RMS / OMS / 一致性层 / 资产化，含「取严规则」「两本账对账」「源码锚点防回流」等本项目实证过的实现要求；
  - 阶段 D：归档到 `audit_output/{timestamp}/`，含目录结构与同秒唯一化要求。
- **三条硬性约束**：① 阶段 B 未 PASS 不得进阶段 C 收益优化；② 无六项 PASS 记录的收益数字标 `UNVERIFIED`；③ 用户要「直接上实盘」时先查 RMS/OMS，不满足则强制仿真建议、不生成真实下单代码。
- **四区块输出模板**：数据可信度摘要 / 回测诚实性测试结果 / 工程缺口清单 / 可审计性判断（可信 / 有条件可信 / 不可信），全部表格 + 证据引用。

Skill 内容与前三阶段真实交付（`docs/AUDIT_STATIC_2026-12-01.md`、`docs/AUDIT_CHEAT_DYNAMIC_2026-12-02.md`、`docs/ENGINE_CAPABILITIES_2026-12-02.md` 及 v0.9.50/51 集成报告）逐项对齐，非凭空编写。

## 5. 诚实边界

- 关于窗是「仿原生外观的 BrowserWindow」，不是 `dialog.showMessageBox` 本身——原因如上（原生对话框无法内嵌二维码）。外观与交互（模态、确定/Esc/Enter 关闭、父窗解锁）对齐图2。
- Skill 是方法论与检查清单封装，不含可执行脚本本体；检测脚本仍随 QuantPilot 项目 `_smoke/` 提供（该目录整体 gitignore，报告中的调用方式可据以重建）。
- 全程 paper / 仿真：不连券商、不报单、不动真实资金，**不构成投资建议**。
