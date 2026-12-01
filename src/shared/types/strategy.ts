import type { StrategyId, SignalType } from './signal';

export type ParamValue = number | boolean | string;

export interface ParamField {
  key: string;
  label: string;
  type: 'number' | 'boolean' | 'select';
  default: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  options?: { label: string; value: string }[];
  /**
   * 参数口径说明：单位、算法用途、经验依据与边界。
   * 配置页以帮助图标 title 展示；没有说明的参数不允许出现在配置页。
   */
  help?: string;
  /**
   * false = 数据占位 / 当前版本不生效（配置页不渲染，旧配置仍兼容保留）。
   * 缺省视为 true。
   */
  effective?: boolean;
  /**
   * 显示值转换：percent = 值×100 显示、输入÷100 存储；yi = 值÷1e8 显示、输入×1e8 存储。
   * 只影响配置页的显示与输入，存储与算法始终用原始小数 / 元。
   */
  display?: 'percent' | 'yi';
}

/** 策略运行时配置（用户可调、可持久化） */
export interface StrategyConfig {
  id: StrategyId;
  enabled: boolean;
  params: Record<string, ParamValue>;
}

/** 策略静态元信息（前端配置面板渲染依据） */
export interface StrategyMeta {
  id: StrategyId;
  name: string;
  type: SignalType;
  description: string;
  defaultParams: Record<string, ParamValue>;
  paramSchema: ParamField[];
}
