/**
 * 本项目已在依赖树里的 js-yaml@4.3.2 的最小类型声明。
 *
 * ★ 为什么不装 @types/js-yaml：它需要联网安装；这里只用 load/dump 两个函数，
 *   给一份精确的最小声明即可，零新增依赖、零联网、且保持 TS strict。
 * ★ 本文件顶层无 import/export —— 保证是 ambient module declaration（而不是模块增强），
 *   否则 `declare module 'js-yaml'` 会失效。
 */
declare module 'js-yaml' {
  /** 解析 YAML 文本；本项目所有配置都是映射，返回值由调用方做运行时校验 */
  export function load(input: string): unknown;
  /** 序列化为 YAML 文本（配置快照落盘用） */
  export function dump(value: unknown, opts?: Record<string, unknown>): string;
}
