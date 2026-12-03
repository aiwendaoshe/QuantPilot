/**
 * v0.9.63 显示缩放（护眼字号）。
 *
 * ★ 为什么不逐行改 492 处 `text-[10px]/[11px]/[12px]`：
 *   项目字号是「固定 px 硬编码为主 + 少量 Tailwind rem 字阶」的混合体系，另有 ECharts
 *   内联 fontSize 与 SVG font-size 完全不吃 CSS font-size。逐个替换既改不全又必然漏，
 *   还会把 24 个视图全部动一遍。唯一能等比放大「全部文字（含 canvas/SVG/表格）」的
 *   手段是 Electron 的 webContents.setZoomFactor —— 一处生效、零视图改动。
 *
 * ★ 这是「显示缩放」不是「重新排版」：放大后逻辑视口变窄，高层级布局可能触发
 *   响应式断点重排，属于预期代价；用户可随时调回 100%。
 */

/** 允许的四档缩放（倍数） */
export const ZOOM_PRESETS: readonly number[] = [1, 1.1, 1.25, 1.5];

/** 出厂默认：主子反馈「整个软件文字太小，影响视力」，默认放大到 125% */
export const DEFAULT_ZOOM = 1.25;

/** 夹取到合法范围，并落到最近的预设档（不信任渲染层传来的任意数值） */
export function normalizeZoom(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_ZOOM;
  const clamped = Math.min(1.5, Math.max(1, n));
  return ZOOM_PRESETS.reduce(
    (best, p) => (Math.abs(p - clamped) < Math.abs(best - clamped) ? p : best),
    ZOOM_PRESETS[0],
  );
}

export interface DisplayZoomState {
  /** 当前生效的缩放倍数 */
  factor: number;
  /** 可选档位 */
  presets: readonly number[];
  /** 出厂默认档 */
  defaultFactor: number;
}

export interface DisplayZoomSetResult {
  ok: boolean;
  factor: number;
  error?: string;
}
