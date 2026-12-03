import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import { registerIpcHandlers } from './ipc-router';
import { dataService } from './services/dataService';
import { schedulerService } from './services/schedulerService';
import { readinessService } from './services/readinessService';
import { displayService } from './services/displayService';
import { initMenu } from './menu';
import { initTray, onWindowClose, trayActive } from './tray';
import { getAppInfo } from './appInfo';
import log from 'electron-log';

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1680,
    height: 1050,
    minWidth: 1280,
    minHeight: 800,
    backgroundColor: '#0b0f17',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    // main.js 位于 dist-electron/：dev=项目根/dist-electron，打包=app.asar/dist-electron
    // ../dist 两种场景都正确指向 renderer 产物目录
    void mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // 点叉号默认退回托盘，而不是退出进程；只有托盘菜单「退出」才真退（quitting 标记）
  mainWindow.on('close', (e) => onWindowClose(e));
  mainWindow.on('closed', () => (mainWindow = null));
}

// 单实例锁：杜绝「托盘里一份 + 再点一次 exe 又起一份」导致两组抓取打架
if (!app.requestSingleInstanceLock()) {
  log.warn('[main] 已有实例在运行，本次退出');
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = mainWindow;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    dataService.init();
    // 首次启动若无数据则拉取（baostock 或 mock 兜底），异步进行不阻塞窗口
    const st = dataService.getStatus();
    if (st.barCount === 0) {
      log.info('[main] 首次启动，开始拉取历史数据...');
      void dataService.pullHistory({ force: false });
    }
    registerIpcHandlers();
    schedulerService.start();
    // v0.9.63 护眼字号：注册「新窗口自动缩放」钩子，必须在 createWindow 之前
    displayService.init();
    createWindow();
    // 菜单/托盘都要操作主窗口，必须先建窗再注入
    initMenu(() => mainWindow);
    initTray(() => mainWindow);

    /**
     * v0.9.43 探针后台预跑：窗口亮起来约 20 秒后，静默把「动态测试就绪探针」跑掉。
     *
     * ★ 为什么值得这么干：探针是一次 120 只 × 120 日的完整小回测，代价 30~60 秒。
     *   以前只有「用户点一下」才跑，于是每次点都要干等；而它跑完之后写进库的那条留痕，
     *   在输入不变的前提下对下次点击是完全可复用的 —— 那就没道理让用户每次重等一遍。
     * ★ 为什么延迟 20 秒：首屏要加载、数据状态要查、可能还在拉历史数据，
     *   这时候插一个吃 CPU 的计算只会让软件「一打开就卡」。
     * ★ 失败不弹窗、不阻断：预热失败的唯一后果是「用户点的时候要等 30~60 秒」，与没有这个功能时一样。
     */
    readinessService.warm();

    const info = getAppInfo();
    log.info(`[main] 启动完成 · ${info.name} ${info.version} · 版权所有 ${info.copyright}`);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    // 托盘还在 = 主窗只是被隐藏，进程不能跟着退
    if (process.platform !== 'darwin' && !trayActive()) app.quit();
  });
}
