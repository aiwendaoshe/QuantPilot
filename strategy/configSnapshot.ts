import { createHash } from 'node:crypto';
import type { ParamValue, StrategyConfig } from '../src/shared/types/strategy';
import type { ConfigSnapshot, StrategyParamSnapshot } from '../src/shared/types/audit';

/**
 * 配置快照与稳定指纹（v0.9.39）
 *
 * 解决的审计缺口：静态审计维度 5「配置没有版本、回测结果不绑快照」。
 * 以前的配置是 electron-store 里一次覆盖写，改完参数就再也说不清「上次那份结果是按什么算的」。
 *
 * 三条硬规矩：
 *  ① **稳定序列化**：键按字典序、跳过 undefined、数字用固定格式 → 同输入必同字符串；
 *  ② **指纹含数据版本**：只比参数不比数据是自欺（同样的参数 + 不同的 K 线 = 不同结果）；
 *  ③ **不做安全用途**：sha1 截 16 位只做「同/不同」判定与对账，防碰撞不是目标。
 *
 * ⚠️ 指纹变了不代表「新配置更好」——只代表「和上次不是同一组输入」。
 */

/** JSON 稳定序列化：对象键排序、数组保持顺序、undefined 跳过 */
export function stableStringify(value: unknown): string {
  const walk = (v: unknown): string => {
    if (v === null) return 'null';
    if (typeof v === 'number') {
      // NaN / Infinity 不是合法 JSON；统一成 null 并保持确定性
      return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    }
    if (typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : walk(x))).join(',')}]`;
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${walk(obj[k])}`).join(',')}}`;
    }
    return 'null';
  };
  return walk(value);
}

/** 参数快照：只保留三种基本类型，避免把函数/类实例塞进指纹 */
function normalizeParams(params: Record<string, ParamValue> | undefined): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  if (!params) return out;
  for (const k of Object.keys(params).sort()) {
    const v = params[k];
    if (v === undefined || v === null) continue;
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') out[k] = v;
  }
  return out;
}

/** 策略列表 → 快照数组（按 id 排序，保证与配置页的排列顺序无关） */
export function snapshotStrategies(configs: StrategyConfig[]): StrategyParamSnapshot[] {
  return configs
    .map((c) => ({ id: String(c.id), enabled: c.enabled === true, params: normalizeParams(c.params) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** 指纹：strategies + dataVersion + selectionMode 三项进入摘要 */
export function configHashOf(input: {
  strategies: StrategyParamSnapshot[];
  dataVersion: string;
  selectionMode: 'firstCome' | 'topN' | null;
}): string {
  const payload = stableStringify({
    v: 1,
    strategies: input.strategies,
    dataVersion: input.dataVersion,
    selectionMode: input.selectionMode,
  });
  return createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

/** 组装完整快照 */
export function buildConfigSnapshot(input: {
  configs: StrategyConfig[];
  strategyId?: string | null;
  dataVersion: string;
  appVersion: string;
  selectionMode?: 'firstCome' | 'topN' | null;
  builtAt?: string;
}): ConfigSnapshot {
  const strategies = snapshotStrategies(input.configs);
  const selectionMode = input.selectionMode ?? null;
  return {
    hash: configHashOf({ strategies, dataVersion: input.dataVersion, selectionMode }),
    strategies,
    strategyId: input.strategyId ?? null,
    dataVersion: input.dataVersion,
    appVersion: input.appVersion,
    selectionMode,
    builtAt: input.builtAt ?? new Date().toISOString(),
  };
}

/** 数据版本串：最新交易日 + 根数 + 池上限（任一变化都意味着「换了数据」） */
export function dataVersionOf(st: {
  barTo: string | null;
  barCount: number | null;
  poolLimit: number;
}): string {
  return `bars:${st.barTo ?? '-'}/${st.barCount ?? 0}|pool:${st.poolLimit}`;
}

/**
 * 两份快照的差异（供 UI 显示「本次结果与上次不是同一组输入」）。
 * 只比参数与数据版本，不比时间戳。
 */
export function diffSnapshots(
  a: ConfigSnapshot | null,
  b: ConfigSnapshot | null,
): { same: boolean; reasons: string[] } {
  if (!a || !b) return { same: false, reasons: ['缺少快照（该结果早于 v0.9.39，未留痕）'] };
  const reasons: string[] = [];
  if (a.dataVersion !== b.dataVersion) reasons.push(`数据版本不同（${a.dataVersion} → ${b.dataVersion}）`);
  if (a.selectionMode !== b.selectionMode) reasons.push(`选择模式不同（${a.selectionMode ?? '-'} → ${b.selectionMode ?? '-'}）`);
  const ka = new Map(a.strategies.map((s) => [s.id, s]));
  for (const s of b.strategies) {
    const prev = ka.get(s.id);
    if (!prev) {
      reasons.push(`策略 ${s.id}：本次出现、上次没有`);
      continue;
    }
    if (prev.enabled !== s.enabled) reasons.push(`策略 ${s.id}：启用状态变化`);
    const pk = Object.keys(prev.params);
    const nk = Object.keys(s.params);
    const changed = [...new Set([...pk, ...nk])].filter((k) => prev.params[k] !== s.params[k]);
    if (changed.length) reasons.push(`策略 ${s.id}：参数变化 ${changed.join('/')}`);
  }
  for (const s of a.strategies) if (!b.strategies.some((x) => x.id === s.id)) reasons.push(`策略 ${s.id}：本次缺失`);
  return { same: reasons.length === 0, reasons };
}
