import type { ParamValue, StrategyConfig, StrategyMeta } from './types/strategy';

/**
 * 策略参数规则（v0.9.35）——纯函数，零 IO，前后端共用。
 *
 * 设计目标不是「帮用户调出最优参数」，而是**防止配置页出现无效参数与自相矛盾的参数组合**：
 *   1. 死参数（数据占位 / 未实现）不允许再误导用户去调；
 *   2. 参数必须落在 paramSchema 声明的范围内，数字框清空不能静默变成 0；
 *   3. 交叉约束（如短期均线必须小于长期均线）必须在落库前拦下；
 *   4. 通过校验只代表「定义自洽」，绝不代表「能选出会涨的股票」。
 *
 * 铁律：本文件不产出任何收益、胜率、最优、推荐、排名结论。
 */

export interface ParamIssue {
  strategyId: string;
  key: string;
  message: string;
}

/** 明确禁止取 0 的字段：0 会让 sma 静默返回全 null 或让门槛失效 */
const NONZERO_KEYS = new Set([
  'maShort',
  'maMid',
  'maLong',
  'maXL',
  'breakoutDays',
  'lookback',
  'activationWindow',
  'maxAdjustDays',
  'minAmount',
  'firstBoardAmountMin',
  'activationAmountMin',
  'bodyMin',
  'volMult',
  'adxMin',
  'maxPullback',
  'minOpenGuard',
  'adjustMax',
]);

/** 由 schema 生成生效参数白名单；没有 schema 的策略不清理（避免误删） */
function effectiveKeys(meta: StrategyMeta): Set<string> | null {
  if (!meta.paramSchema || meta.paramSchema.length === 0) return null;
  return new Set(meta.paramSchema.filter((f) => f.effective !== false).map((f) => f.key));
}

/**
 * 清理配置：剔除不生效的死参数与未知键，补齐缺失的默认值。
 * 旧配置里残留的 trail* / adxFilter 等字段会在下一次保存时被清掉，
 * 但策略算法因 getParam 以 defaultParams 为真源，早已不读它们，故行为不变。
 */
export function sanitizeConfig(config: StrategyConfig, meta: StrategyMeta): StrategyConfig {
  const allowed = effectiveKeys(meta);
  const src = config.params && typeof config.params === 'object' ? config.params : {};
  const params: Record<string, ParamValue> = {};

  for (const f of meta.paramSchema ?? []) {
    if (f.effective === false) continue;
    const v = src[f.key];
    params[f.key] = v === undefined || v === null ? (f.default as ParamValue) : v;
  }
  // 没有 schema 的策略：保留原参数，仅剔除 unknown 之外的部分不动
  if (!allowed) {
    for (const [k, v] of Object.entries(src)) params[k] = v;
  }
  return { id: config.id, enabled: config.enabled, params };
}

/**
 * 校验单策略参数：范围、类型、0 值、交叉约束。
 * 只检查生效参数；死参数即使传入旧值也不报错（会在 sanitize 时被清掉）。
 */
export function validateParamValues(meta: StrategyMeta, params: Record<string, ParamValue>): ParamIssue[] {
  const issues: ParamIssue[] = [];
  const push = (key: string, message: string) => issues.push({ strategyId: meta.id, key, message });

  for (const f of meta.paramSchema ?? []) {
    if (f.effective === false) continue;
    const raw = params[f.key];
    if (raw === undefined || raw === null) {
      push(f.key, `缺少参数「${f.label}」`);
      continue;
    }
    if (f.type === 'number') {
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n)) {
        push(f.key, `「${f.label}」必须是有限数字（数字框清空会被判为非法，不接受静默 0）`);
        continue;
      }
      if (f.min !== undefined && n < f.min) push(f.key, `「${f.label}」不得小于 ${f.min}`);
      if (f.max !== undefined && n > f.max) push(f.key, `「${f.label}」不得大于 ${f.max}`);
      if (NONZERO_KEYS.has(f.key) && n === 0) push(f.key, `「${f.label}」不得为 0`);
    }
  }

  if (issues.length) return issues; // 基础项不过，交叉约束比较无意义

  const num = (k: string): number | undefined => {
    const v = params[k];
    return typeof v === 'number' ? v : undefined;
  };
  const has = (k: string) => meta.paramSchema?.some((f) => f.key === k && f.effective !== false);

  // 均线必须严格递增，否则多头排列 s>m>l>x 永不成立，配置页会看似在调实际不出信号
  const maKeys = ['maShort', 'maMid', 'maLong', 'maXL'] as const;
  if (maKeys.every(has)) {
    const [a, b, c, d] = maKeys.map(num);
    if (a !== undefined && b !== undefined && !(a < b)) push('maShort', '短期均线必须严格小于中期均线');
    if (b !== undefined && c !== undefined && !(b < c)) push('maMid', '中期均线必须严格小于长期均线');
    if (c !== undefined && d !== undefined && !(c < d)) push('maLong', '长期均线必须严格小于超长均线');
  }

  // N 字反包：激活窗口太短会容不下调整天数
  if (has('activationWindow') && has('maxAdjustDays')) {
    const w = num('activationWindow');
    const d = num('maxAdjustDays');
    if (w !== undefined && d !== undefined && w < d + 1) {
      push('activationWindow', '激活窗口必须大于最大调整天数+1，否则形态无法成立');
    }
  }

  return issues;
}

/** 批量校验：把多个策略的问题汇总，供保存前一次性提示 */
export function validateAllConfigs(configs: StrategyConfig[], metas: StrategyMeta[]): ParamIssue[] {
  const issues: ParamIssue[] = [];
  for (const c of configs) {
    const meta = metas.find((m) => m.id === c.id);
    if (!meta) {
      issues.push({ strategyId: c.id, key: 'id', message: `未知策略 id：${String(c.id)}` });
      continue;
    }
    issues.push(...validateParamValues(meta, c.params ?? {}));
  }
  return issues;
}

/** 把校验问题格式化为一句可读错误（主进程抛错 / 渲染层提示共用） */
export function formatParamIssues(issues: ParamIssue[]): string {
  return issues
    .slice(0, 6)
    .map((i) => `${i.strategyId}·${i.key}：${i.message}`)
    .join('；');
}
