import type { StrategyId } from '../src/shared/types/signal';

/**
 * 策略组合预设：仅控制各策略的 enabled 开关，不触碰参数（参数以各策略 defaultParams 为准）。
 * 默认生效组合 = DEFAULT_PRESET_ID（保守模式，仅均线放量突破 + N字反包）。
 * 已保存过配置（electron-store configs 非空）时用户覆盖优先，预设不再强制；
 * 仅当 configs 为空（全新安装 / 已重置）时由 strategyService 应用默认组合。
 *
 * 注意：实验性策略一律不进任何预设；清单里有条目但 configs 缺条目时也必须默认关闭。
 */
export interface StrategyPreset {
  id: string;
  name: string;
  description: string;
  /** 启用的策略 id 列表，其余策略默认禁用 */
  enabled: StrategyId[];
}

/**
 * 实验性策略：默认禁用、实测不支持启用、不接真实资金。
 * firstBoardPullback 可能尚未进入 StrategyId 联合类型（注册流程独立进行中），
 * 因此这里用 string 而非 StrategyId，避免跨模块类型耦合。
 */
export const EXPERIMENTAL_STRATEGY_IDS: readonly string[] = [
  'shortTermReversal',
  'sectorRotation',
  'qualityGrowth',
  'firstBoardPullback',
];

/** 清单里有条目、但 configs 缺条目时，开关是否默认为「启用」——实验策略必须 false */
export function defaultEnabledFor(id: string): boolean {
  return !EXPERIMENTAL_STRATEGY_IDS.includes(id);
}

export const STRATEGY_PRESETS: StrategyPreset[] = [
  {
    id: 'conservative',
    name: '保守模式（只留均线放量突破 + N字反包）',
    description: '只启用均线放量突破（maVolume）与 N形反转（nShapeReversal），其余策略全部关闭',
    enabled: ['maVolume', 'nShapeReversal'],
  },
  {
    id: 'A',
    name: '组合A',
    description: '量价共振 + N形反转 + 上升跌停反包',
    enabled: ['maVolume', 'nShapeReversal', 'uptrendLimitDown'],
  },
  {
    id: 'B',
    name: '组合B',
    description: '涨停回撤 + N形反转',
    enabled: ['limitUpReversal', 'nShapeReversal'],
  },
  {
    id: 'C',
    name: '组合C',
    description: '量价共振 + 海龟突破 + 均线多头',
    enabled: ['maVolume', 'turtleBreakout', 'maBullish'],
  },
  {
    id: 'D',
    name: '组合D',
    description: '上升跌停反包',
    enabled: ['uptrendLimitDown'],
  },
];

/** 出厂默认组合（configs 为空时启用）：保守模式，只留两个可用策略 */
export const DEFAULT_PRESET_ID = 'conservative';

export function presetById(id: string): StrategyPreset | undefined {
  return STRATEGY_PRESETS.find((p) => p.id === id);
}
