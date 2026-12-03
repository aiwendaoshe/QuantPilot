# v0.9.64 · 启动崩溃修复（`__ELECTRON_LOG__` 重复注册）

> 全程 paper / 离线工程修复，不改任何回测口径、不动真实资金，**不构成投资建议**。

## 0. 现象（主子截图）

安装 v0.9.63 后启动弹出 `A JavaScript error occurred in the main process`：

```
Uncaught Exception:
Error: Attempted to register a second handler for '__ELECTRON_LOG__'
  at IpcMainImpl.handle (node:electron/js2c/browser_init:2:10132)
  at n.onIpclnvoke (C:\Program Files\QuantPilot\resources\app.asar\dist-electron\main.js:1:17784)
  at yw  (C:\Program Files\QuantPilot\resources\app.asar\dist-electron\main.js:7:21287)
  at Object.<anonymous> (...main.js:7:...)
  at Module._compile (node:internal/modules/cjs/loader:1484:14)
  ...
```

★ 这是**主进程 JS 异常**，不是 NSIS 安装失败；安装动作本身成功，崩在启动加载阶段。

## 1. 根因（实证，不靠推测）

版本事实：`electron-log` 实际安装 **5.4.4**（`package.json` 写 `^5.1.7`）、Electron **31.7.7**。

`node_modules/electron-log/src/index.js` 用**运行时**条件分派：

```js
const isRenderer = typeof process === 'undefined' || process.type === 'renderer' || ...;
const isMain = typeof process === 'object' && process.type === 'browser';
if (isRenderer)      { require('./renderer/electron-log-preload'); module.exports = require('./renderer'); }
else if (isMain)     { module.exports = require('./main'); }
else                 { module.exports = require('./node'); }
```

Rollup 编译期无法确定 `process.type`，于是把 **main / renderer / node 三套实现全部内联**；
而 `src/main/index.js` 的**模块顶层**会执行：

```js
externalApi.onIpcInvoke('__ELECTRON_LOG__', (_, { cmd = '', logId }) => { ... })
```

即 `ipcMain.handle('__ELECTRON_LOG__', ...)`。内联出几份就注册几次，
Electron 拒绝第二次注册 → 启动即崩。

### 1.1 打包产物实测（`_smoke/diagnose-electron-log.mjs`）

| 项 | 旧 v0.9.63 bundle | 修复后 v0.9.64 bundle |
|---|---|---|
| 文件 | 919,581 B（与已安装 asar 内 `main.js` MD5 逐字一致） | 841,931 字符 / 924,969 B |
| `__ELECTRON_LOG__` 出现 | **10 处** | **0 处** |
| `initialize` 出现 | 24 处 | 0 处 |
| `require("electron-log")` | 0 处 | **1 处** |
| main 实例注册点 | `L7:19002` 赋 `Vl=s`、**`L7:21146` 赋 `Hl=s`**（即堆栈里的 `yw()`：`if(wm)return Hl;wm=1;...`） | 无 |

两份实例各自有独立的 `wm` 幂等守卫，互不相通，所以两次都真的注册了。
`vite.config.ts` 原 main/preload 构建**未配置 external**，dependencies 被整体打进 bundle，是这次内联的入口。

### 1.2 为什么现在才炸

v0.9.63 新增 `displayService.ts`（第 25 处 `import log from 'electron-log'`）等模块图变化，
让第二份实例的顶层初始化函数实际被执行到。此前版本是否同样埋有该隐患未单独回溯验证，
**本报告只对 v0.9.63 实测产物下结论**。

## 2. 修复（`vite.config.ts`）

main 与 preload 两个嵌套 vite 构建都加 external，让 electron-log 保持**运行时 require**：

```ts
rollupOptions: {
  external: [
    /^electron-log(?:\/.*)?$/,
    /[\\/]node_modules[\\/]electron-log[\\/]/,
  ],
  output: { entryFileNames: 'main.js' },
}
```

Node 模块缓存保证全主进程只有一个实例、只注册一次 IPC handler。
第二个正则兜底「已被解析成绝对路径」的情形。

可行性已验证：已安装 asar 内 `node_modules/electron-log` **47 个文件**随 `dependencies` 分发，
`require('electron-log')` 运行时可解析，不会出现 `Cannot find module`。

版本号按铁律三段递增 `0.9.63 → 0.9.64`（`app.getVersion()` 唯一来源是 `package.json`），
`artifactName: QuantPilot-Setup-${version}.${ext}` 自动产出**不覆盖旧包**的新文件名；
`productName` 保持 `QuantPilot` 不变，避免改安装目录。

## 3. 验证（含对照组，防「碰巧没崩」）

`_smoke/verify-electron-log-startup.mjs`：真实拉起 Electron，加载指定 bundle，
隔离 `app.setPath('userData', 临时目录)`（DB 落临时库，不碰生产库、不与后台成交额回填抢写锁），
6 秒后写标记并主动退出；捕获 `uncaughtException` / 崩溃关键字。

★ 本会话环境注入 `ELECTRON_RUN_AS_NODE=1`，会把 `electron.exe` 退化成纯 Node
（`--version` 返回 Node `v20.18.0`、Chromium 开关报 `bad option`）。
spawn 前显式 `delete env.ELECTRON_RUN_AS_NODE`，这是工作区记忆里的老坑。

| 组 | 加载的 bundle | 结果 |
|---|---|---|
| 对照组 | 从**主子已安装 v0.9.63 asar** 提取的 `main.js` | **FAIL · 完全复现**：`App threw an error during load` / `Attempted to register a second handler for '__ELECTRON_LOG__'`，堆栈 `main.js:1:17784` → `main.js:7:21287`，与截图逐字一致 |
| 修复组 A | 从 v0.9.64 asar 提取的 bundle | **PASS** |
| 修复组 B | **直接 require asar 内虚拟路径** `release/win-unpacked/resources/app.asar/dist-electron/main.js` | **PASS** |

修复组 `main.log` 完整链路（证明不是「没崩但也没起来」）：

```
[dataService] SQLite 已初始化(临时库)
[display] 缩放服务已启动，当前档位 125%
[menu] 应用菜单已注入   [tray] 已创建   [readiness] 后台预跑已排期
[main] 启动完成 · Electron 31.7.7 · 版权所有 AI问道社
[strategyService] 选股(Worker) 完成
```

产物一致性：`dist-electron/main.js` 与 asar 内 `main.js` **MD5 同为 `eeca28f7…`**，
旧版为 `123e1787…`，确认交付的就是验证过的那份。

其它工程核验：`npm run typecheck`（node + web）全 0；`eslint` 0 errors；`npm run build` 全 0。
asar 内 `package.json` 版本实读 **0.9.64**。

## 4. 交付与安装

- `release/QuantPilot-Setup-0.9.64.exe` · **88,069,142 B**
- 安装前请**先卸载 v0.9.63 再装 0.9.64**（沿用主子的「先卸载旧版再装新包」流程）；
  两个 EXE 文件名不同，0.9.63 不会被覆盖。
- 新装后首次启动应直接进主界面；设置页第 4 个 Tab「显示与字号」默认 125%。

## 5. 诚实边界

1. 修复组 A 的 `Unable to load preload script` 是把 bundle 抽到临时目录后 `__dirname` 变化造成的**探针伪影**；
   修复组 B 走 asar 原始路径无此提示，产品不受影响。
2. 验证用的是 `win-unpacked` 的 asar + Electron 启动探针，**未做 NSIS 安装向导的 GUI 实机截图**
   （主子实例在运行，不打扰）；安装器配置未改动，仅产物内容变化。
3. 未回溯验证 v0.9.62 及更早版本是否埋有同一隐患，结论只覆盖实测的 v0.9.63 / v0.9.64 产物。
4. 全市场成交额回填仍在后台分批进行，最终覆盖率与不可补清单另行披露；本次修复不触碰数据管道。
5. 只改打包口径与版本号，**未改任何策略、回测、撮合或资金路径**；全程 paper / 离线，不构成投资建议。
