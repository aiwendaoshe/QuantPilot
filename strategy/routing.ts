import type { StrategyId } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';

/**
 * 市场状态 → 启用策略集 的配置驱动路由（v0.9.53 阶段一，接口预留）
 *
 * ★ 阶段零审计 3 的结论：路由层「缺失 + 硬编码」——strategyService 唯一依据是
 *   config.enabled 布尔值；resonance.ts 有 TrendState 但只用于共振榜方向权重，
 *   不决定任何策略启停；新增策略要改 STRATEGY_IDS / registry / 中文名 / 预设四处。
 *
 * ★ 本模块只做「接口预留 + 去重口径」，**默认不改变任何现有行为**：
 *   · 未配置路由（或状态无匹配项）时 resolveRoute() 返回 null，调用方继续用 config.enabled；
 *   · 不自己判定市场状态（那是 resonance/信号侧职责），只消费外部传入的 state 标签；
 *   · 不写 IO、不读 YAML —— 配置由调用方注入，保持纯函数可断言。
 *
 * ⚠️ 绝不把「市场状态标签 → 策略」当成收益承诺。阶段零实证七个策略逐年全负、
 *    整体无 alpha；路由层只是让「将来若新增低相关策略」不必改四处硬编码，
 *    不表示切到某个状态就能救回旧策略。
 */

/** 市场状态标签：预留扩展点，不绑定任何具体实现 */
export type MarketState = string;

/** 路由规则：某状态下启用哪些策略；null 表示「该状态不启用任何策略」 */
export interface RouteRule {
  state: MarketState;
  enabled: StrategyId[];
  /** 人类可读备注，写入审计快照，避免「为什么这个状态只开这两只」说不清 */
  note?: string;
}

export interface RoutingConfig {
  /** 总开关：false（默认）= 路由不生效，完全沿用 config.enabled */
  enabled: boolean;
  /** 未知状态时的兜底：'keep' = 沿用当前 enabled（安全默认）；'none' = 全部停用 */
  unknownState: 'keep' | 'none';
  rules: RouteRule[];
}

export const DEFAULT_ROUTING: RoutingConfig = {
  enabled: false,
  unknownState: 'keep',
  rules: [],
};

/**
 * 解析某市场状态下应启用的策略集。
 * @returns null = 路由未生效（调用方必须沿用 config.enabled），数组 = 显式启用集
 */
export function resolveRoute(
  config: RoutingConfig | undefined | null,
  state: MarketState | undefined | null,
): StrategyId[] | null {
  if (!config?.enabled) return null;
  if (!state) return config.unknownState === 'none' ? [] : null;
  const hit = config.rules.find((r) => r.state === state);
  if (!hit) return config.unknownState === 'none' ? [] : null;
  return [...new Set(hit.enabled)];
}

/**
 * 独立策略集合（统计口径去重）。
 * 按 meta.aliasOf 指向归一：MaVolume → MaBullish，七条目收敛为 6 个独立策略。
 * ★ 不修改任何策略实例，只做元信息层的去重视图，故历史回测数值一字不变。
 */
export function independentStrategies(metas: readonly StrategyMeta[]): StrategyMeta[] {
  const byId = new Map(metas.map((m) => [m.id, m]));
  const rootOf = (m: StrategyMeta): StrategyId => {
    const seen = new Set<StrategyId>();
    let cur = m;
    // 防循环别名：一旦回到已访问节点就停在当前节点
    while (cur.aliasOf && !seen.has(cur.id)) {
      seen.add(cur.id);
      const next = byId.get(cur.aliasOf);
      if (!next) break;
      cur = next;
    }
    return cur.id;
  };
  const roots = new Set<StrategyId>();
  const out: StrategyMeta[] = [];
  for (const m of metas) {
    const root = rootOf(m);
    if (roots.has(root)) continue;
    roots.add(root);
    out.push(m);
  }
  return out;
}

/** 去重审计摘要：供报告/UI 展示「名义 N 条、实际 M 个独立策略」 */
export function dedupSummary(metas: readonly StrategyMeta[]): {
  nominal: number;
  independent: number;
  aliases: Array<{ id: StrategyId; aliasOf: StrategyId }>;
} {
  const aliases = metas
    .filter((m): m is StrategyMeta & { aliasOf: StrategyId } => Boolean(m.aliasOf))
    .map((m) => ({ id: m.id, aliasOf: m.aliasOf }));
  return { nominal: metas.length, independent: independentStrategies(metas).length, aliases };
}
