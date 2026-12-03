/**
 * v0.9.63 显示缩放服务（护眼字号）。
 *
 * ★ 关键：用 `app.on('browser-window-created')` 给**每个**新建窗口自动应用缩放，
 *   因此主窗口、操作必读独立窗口、关于窗、以及未来新增的任何窗口都被覆盖，
 *   不需要逐个改窗口创建函数。缩放用 webContents.setZoomFactor，等比放大文字、
 *   表格、ECharts canvas 与 SVG，不触碰任何一处视图源码。
 *
 * ★ 与 Electron 内建 Ctrl+= / Ctrl+- 的关系：内建缩放只作用于当前 webContents 且
 *   不持久化；本服务是「设置页显式档位 + 落盘 + 全窗口一致」。二者可能叠加，
 *   在设置页读取时用 getZoomFactor() 展示真实生效值，不做静默覆盖。
 *
 * 全程只影响显示，不接真实资金、不改任何交易/回测数值，不构成投资建议。
 */
import { app, BrowserWindow, type WebContents } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import {
  DEFAULT_ZOOM,
  ZOOM_PRESETS,
  normalizeZoom,
  type DisplayZoomState,
  type DisplayZoomSetResult,
} from '../../../src/shared/types/display';

interface StoreSchema {
  displayZoom: number;
}

const store = new Store<StoreSchema>({ defaults: { displayZoom: DEFAULT_ZOOM } });

let current: number = normalizeZoom(store.get('displayZoom'));
let initialized = false;

/** 把当前档位应用到单个 webContents（幂等） */
function applyTo(wc: WebContents | null | undefined): void {
  if (!wc || wc.isDestroyed()) return;
  try {
    // setZoomFactor 会持久化到该 webContents 的缩放级别；重复设置同一值无害
    if (Math.abs(wc.getZoomFactor() - current) > 1e-6) wc.setZoomFactor(current);
  } catch (e) {
    // 窗口正在销毁等竞态：不阻断启动，只记录
    log.warn('[display] 应用缩放失败', e instanceof Error ? e.message : String(e));
  }
}

/** 应用缩放到一个窗口，并在页面加载完成后再补一次（loadURL 会重置缩放级别） */
function applyToWindow(win: BrowserWindow): void {
  applyTo(win.webContents);
  win.webContents.once('did-finish-load', () => applyTo(win.webContents));
}

export const displayService = {
  /** 应用启动时调用一次：注册全局「新窗口自动缩放」钩子 + 应用到已存在窗口 */
  init(): void {
    if (initialized) return;
    initialized = true;
    app.on('browser-window-created', (_e, win) => applyToWindow(win));
    for (const win of BrowserWindow.getAllWindows()) applyToWindow(win);
    log.info(`[display] 缩放服务已启动，当前档位 ${Math.round(current * 100)}%`);
  },

  getZoomFactor(): number {
    return current;
  },

  getState(): DisplayZoomState {
    return { factor: current, presets: ZOOM_PRESETS, defaultFactor: DEFAULT_ZOOM };
  },

  /** 设置页选档：落盘 + 应用到所有当前窗口（立即生效，无需重启） */
  setZoom(value: unknown): DisplayZoomSetResult {
    const next = normalizeZoom(value);
    current = next;
    try {
      store.set('displayZoom', next);
    } catch (e) {
      return { ok: false, factor: next, error: e instanceof Error ? e.message : String(e) };
    }
    for (const win of BrowserWindow.getAllWindows()) applyTo(win.webContents);
    log.info(`[display] 缩放档位已设为 ${Math.round(next * 100)}%`);
    return { ok: true, factor: next };
  },
};
