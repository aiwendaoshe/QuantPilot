// window.quantApi 全局类型声明（与 preload.ts 的 contextBridge 暴露严格对应）
import type {
  IpcRequestMap,
  IpcResponseMap,
  IpcChannel,
  PullProgress,
  AppInfo,
  PythonDetectResult,
  PythonPathSetResult,
} from '@shared/types/ipc';
import type { DisplayZoomState, DisplayZoomSetResult } from '@shared/types/display';
import type { WindowProgress } from '@shared/types/signalJournal';

declare global {
  interface Window {
    quantApi: QuantApi;
  }
}

export interface QuantApi {
  invoke<C extends IpcChannel>(channel: C, req?: IpcRequestMap[C]): Promise<IpcResponseMap[C]>;
  /** 真实执行 -c 探测 Python 环境；传 path 时先持久化再探测 */
  detectPython(path?: string): Promise<PythonDetectResult>;
  /** 保存 Python 解释器路径（空串=清空，回退环境变量/自动探测） */
  setPythonPath(path: string): Promise<PythonPathSetResult>;
  /** v0.9.63 读取当前显示缩放档位（护眼字号） */
  getDisplayZoom(): Promise<DisplayZoomState>;
  /** v0.9.63 设置显示缩放档位，全窗口即时生效并持久化 */
  setDisplayZoom(factor: number): Promise<DisplayZoomSetResult>;
  /** 订阅数据抓取进度，返回取消订阅函数 */
  onPullProgress(cb: (p: PullProgress) => void): () => void;
  /** 应用版本 / 版权信息（关于页） */
  getAppInfo(): Promise<AppInfo>;
  /** v0.9.52：弹出原生风格「关于」模态对话框（不跳路由） */
  openAbout(): Promise<void>;
  /** v0.9.58：弹出「操作必读」独立窗口（不跳主窗路由） */
  openGuide(): Promise<void>;
  /** 关于窗上报内容实测高度，主进程据此把窗口调到刚好放下（仅关于窗生效） */
  fitWindowHeight(height: number): Promise<void>;
  /** 订阅主进程路由跳转（托盘菜单 / 应用菜单），返回取消订阅函数 */
  onNavigate(cb: (p: { path: string }) => void): () => void;
  /**
   * v0.9.33 订阅窗口敏感度逐窗口计算进度，返回取消订阅函数。
   * 事件只带「已完成 N/total 个窗口」，绝不带任何中间收益 / 结论。
   */
  onWindowProgress(cb: (p: WindowProgress) => void): () => void;
}

export {};
