import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import log from 'electron-log';

/**
 * v0.9.58：「操作必读」独立窗口。
 *
 * 与 about.ts 的区别（有意为之，不是复制粘贴）：
 *  · 关于窗是**短内容**，高度由渲染层实测后自适应（去滚动条）；
 *  · 操作必读是**长文档**，固定尺寸 + 可缩放 + 内部滚动才合理。
 *    强行自适应高度只会得到一扇比屏幕还高的窗（或内部滚动条 + 外部空白）。
 *
 * ★ 绝对不碰主窗路由：帮助菜单里点它，用户当前在哪个页面就还在哪个页面。
 *   （v0.9.52 修过「关于」跳仪表盘，根因就是菜单复用了带 route 的 revealWindow）
 */

let guideWin: BrowserWindow | null = null;

const GUIDE_WIDTH = 880;
const GUIDE_HEIGHT = 760;

function guideUrl(): string {
  const dev = process.env.VITE_DEV_SERVER_URL;
  return dev
    ? `${dev}#/guide`
    : `file://${path.join(__dirname, '../dist/index.html')}#/guide`;
}

/** 释放父窗：模态期间父窗被 setEnabled(false)，关闭时必须还原，否则主界面永久点不动 */
function releaseParent(main: BrowserWindow | null): void {
  if (!main || main.isDestroyed()) return;
  main.setEnabled(true);
  main.focus();
}

/**
 * 打开「操作必读」。
 * @param parent 主窗口；传入则渲染为模态（父窗在关闭前不可交互）。
 */
export function openGuideWindow(parent?: BrowserWindow | null): void {
  const main = parent && !parent.isDestroyed() ? parent : null;

  if (guideWin && !guideWin.isDestroyed()) {
    if (guideWin.isMinimized()) guideWin.restore();
    guideWin.focus();
    return;
  }

  // 尺寸夹回工作区：1366×768 这类小屏 + 系统缩放时不能顶出屏幕
  const work = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(GUIDE_WIDTH, Math.max(560, Math.round(work.width * 0.86)));
  const height = Math.min(GUIDE_HEIGHT, Math.max(420, Math.round(work.height * 0.88)));

  guideWin = new BrowserWindow({
    width,
    height,
    minWidth: 560,
    minHeight: 420,
    backgroundColor: '#0f1116',
    title: '操作必读 · QuantPilot',
    show: false,
    autoHideMenuBar: true,
    maximizable: true,
    minimizable: false,
    resizable: true,
    ...(main ? { parent: main, modal: true } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  guideWin.setMenu(null);
  guideWin.on('close', () => {
    if (main && !main.isDestroyed()) main.setEnabled(true);
  });
  void guideWin.loadURL(guideUrl());

  // modal 窗口必须 ready-to-show 再 show，否则父窗会闪一下
  guideWin.once('ready-to-show', () => {
    guideWin?.show();
    guideWin?.focus();
  });
  guideWin.on('closed', () => {
    guideWin = null;
    releaseParent(main);
  });

  log.info(`[guide] 打开操作必读窗口（${width}×${height}，${main ? '模态' : '独立'}）`);
}
