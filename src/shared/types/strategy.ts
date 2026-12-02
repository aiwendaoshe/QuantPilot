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
  /**
   * v0.9.53 阶段一去重：指向同源策略的 id。
   *
   * 阶段零审计实证 `MaBullish.generateSignal` 与 `MaVolume.generateSignal` 判定逐字等价
   * （766 日日收益 r=1.0000）：差异只在 reason 文案与无效 holdDays 占位，
   * 二者是同一策略的马甲。为**不改动任何判定逻辑/历史回测数值**，
   * 这里用元数据显式声明同源关系，统计口径按「独立策略」去重为 6 个，
   * 实体仍保留以兼容已保存的用户配置与 UI 下拉。
   *
   * 缺省（undefined）= 独立策略；aliasOf 只能是**已存在**的其它策略 id。
   */
  aliasOf?: StrategyId;
}
