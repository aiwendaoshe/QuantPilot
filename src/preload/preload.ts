import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRequestMap, IpcResponseMap, IpcChannel } from '@shared/types/ipc';
import type {
  PullProgress,
  AppInfo,
  PythonDetectResult,
  PythonPathSetResult,
} from '@shared/types/ipc';
import type { DisplayZoomState, DisplayZoomSetResult } from '@shared/types/display';
import type { WindowProgress } from '@shared/types/signalJournal';
import { IPC, IPC_EVENT } from '@shared/constants/channels';

// 暴露给渲染进程的类型安全 API（仅 invoke + 白名单事件订阅，
// 禁止直接暴露 Node/electron 对象，禁止让渲染进程自定义通道名）
const api = {
  invoke<C extends IpcChannel>(channel: C, req?: IpcRequestMap[C]): Promise<IpcResponseMap[C]> {
    return ipcRenderer.invoke(channel, req);
  },
  /** 真实执行 -c 探测 Python 环境；传 path 时先持久化再探测 */
  detectPython(path?: string): Promise<PythonDetectResult> {
    return ipcRenderer.invoke(IPC.DETECT_PYTHON, path === undefined ? undefined : { path });
  },
  /** 保存 Python 解释器路径（空串=清空，回退环境变量/自动探测） */
  setPythonPath(path: string): Promise<PythonPathSetResult> {
    return ipcRenderer.invoke(IPC.SET_PYTHON_PATH, { path });
  },
  /** v0.9.63 读取当前显示缩放档位（护眼字号） */
  getDisplayZoom(): Promise<DisplayZoomState> {
    return ipcRenderer.invoke(IPC.DISPLAY_GET_ZOOM);
  },
  /** v0.9.63 设置显示缩放档位，全窗口即时生效并持久化 */
  setDisplayZoom(factor: number): Promise<DisplayZoomSetResult> {
    return ipcRenderer.invoke(IPC.DISPLAY_SET_ZOOM, { factor });
  },
  /** 订阅数据抓取进度，返回取消订阅函数 */
  onPullProgress(cb: (p: PullProgress) => void): () => void {
    const handler = (_e: unknown, p: PullProgress): void => cb(p);
    ipcRenderer.on(IPC_EVENT.PULL_PROGRESS, handler);
    return () => ipcRenderer.removeListener(IPC_EVENT.PULL_PROGRESS, handler);
  },
  /** 应用版本 / 版权信息（关于页） */
  getAppInfo(): Promise<AppInfo> {
    return ipcRenderer.invoke(IPC.APP_INFO);
  },
  /** v0.9.52：弹出原生风格「关于」模态对话框（不跳路由） */
  openAbout(): Promise<void> {
    return ipcRenderer.invoke(IPC.APP_ABOUT);
  },
  /** v0.9.58：弹出「操作必读」独立窗口（不跳主窗路由，当前页面保持不变） */
  openGuide(): Promise<void> {
    return ipcRenderer.invoke(IPC.APP_GUIDE);
  },
  /**
   * 上报「内容实测高度」，主进程据此把窗口调到刚好放下（去滚动条）。
   * 仅关于窗生效：主进程会校验 sender，主窗口调用一律忽略。
   */
  fitWindowHeight(height: number): Promise<void> {
    return ipcRenderer.invoke(IPC.FIT_WINDOW, { height });
  },
  /** 订阅主进程路由跳转（托盘菜单 / 应用菜单），返回取消订阅函数 */
  onNavigate(cb: (p: { path: string }) => void): () => void {
    const handler = (_e: unknown, p: { path: string }): void => cb(p);
    ipcRenderer.on(IPC_EVENT.APP_NAVIGATE, handler);
    return () => ipcRenderer.removeListener(IPC_EVENT.APP_NAVIGATE, handler);
  },
  /**
   * v0.9.33 订阅窗口敏感度逐窗口计算进度，返回取消订阅函数。
   * 事件只带「已完成 N/total 个窗口」，绝不带任何中间收益 / 结论。
   */
  onWindowProgress(cb: (p: WindowProgress) => void): () => void {
    const handler = (_e: unknown, p: WindowProgress): void => cb(p);
    ipcRenderer.on(IPC_EVENT.JOURNAL_WINDOW_PROGRESS, handler);
    return () => ipcRenderer.removeListener(IPC_EVENT.JOURNAL_WINDOW_PROGRESS, handler);
  },
};

contextBridge.exposeInMainWorld('quantApi', api);
