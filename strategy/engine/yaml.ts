import { existsSync, readFileSync } from 'node:fs';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';

/**
 * 配置文件加载器（v0.9.49）
 *
 * ★ 设计约束：策略 / 风控参数**必须与代码分离**，且加载失败不能「静默用默认值假装成功」。
 *   loadYamlFile 返回 source 与 error，调用方必须把它写进审计日志 —— 这正是「可审计」的一环。
 *
 * ★ 打包边界：electron-builder 只打包 dist/dist-electron/package.json，
 *   所以 config/*.yaml 必须显式加进 files（已在 electron-builder.yml 补上）。
 *   即使打包漏了，RiskManager / StrategySpec 也会用内嵌默认值回退并如实记一条 WARN，
 *   绝不假装「从文件读到了配置」。
 */
export interface YamlLoadResult<T> {
  value: T;
  /** file = 真从文件读到；default = 回退内嵌默认值（会带 error/原因） */
  source: 'file' | 'default';
  path: string;
  error?: string;
}

export function parseYaml<T>(text: string): T {
  const v = yamlLoad(text);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error('YAML 根必须是映射（key: value），不能是标量或数组');
  }
  return v as T;
}

export function dumpYaml(value: unknown): string {
  return yamlDump(value, { sortKeys: true, noRefs: true, lineWidth: 120 });
}

export function loadYamlFile<T>(
  path: string,
  fallback: T,
  merge?: (raw: unknown, base: T) => T,
): YamlLoadResult<T> {
  if (!existsSync(path)) {
    return { value: fallback, source: 'default', path, error: `配置文件不存在：${path}` };
  }
  try {
    const raw = parseYaml<unknown>(readFileSync(path, 'utf8'));
    const value = merge ? merge(raw, fallback) : { ...fallback, ...(raw as Partial<T>) };
    return { value, source: 'file', path };
  } catch (e) {
    return {
      value: fallback,
      source: 'default',
      path,
      error: `解析失败，已回退默认值：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** 数值净化：非法 / 越界一律回退默认，绝不静默放大风险敞口（沿用 riskGate 的「缺失即保守」） */
export function safeNum(v: unknown, fallback: number, min = 0, max = 1): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function safeInt(v: unknown, fallback: number, min = 1, max = 1000): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
