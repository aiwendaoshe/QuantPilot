import type { StrategyFamily, StrategyId } from './signal';

/** 单族健康度（v0.9.59）：只汇总**同族**策略的检验证据，不跨族借用 */
export interface FamilyHealth {
  family: StrategyFamily;
  label: string;
  status: HealthStatus;
  /** 一句话结论（点明证据来自哪个策略，不冒充全族） */
  headline: string;
  /** 支撑该结论的具体数字 */
  evidence: string[];
  /** 本族包含的策略 id（来自注册表 meta.type 映射） */
  strategyIds: StrategyId[];
  /** 证据来源策略名（用于 UI 点名） */
  evidenceFrom: string[];
}

/** 家族健康度 + 门禁结论（前端直接照此渲染，不自己再推一遍规则） */
export interface FamilyHealthView extends FamilyHealth {
  /** 本族亮红灯 → 全部候选打「高风险」标并后置 */
  highRisk: boolean;
  /** 另一族红灯时本族置顶（相对降级的结果，不是买入建议） */
  pinnedFirst: boolean;
  /** 门禁是否真的生效（只有出现红灯才生效；证据不足不生效） */
  gateApplied: boolean;
  /** 门禁为什么生效 / 为什么没生效（原样展示给用户） */
  gateReason: string;
}

/**
 * 单策略健康度（v0.9.61）：每个策略自己的检验结论，供「按策略分 Tab」的榜单做门禁。
 *
 * ★ 与 FamilyHealthView 并存而非替代：家族视图回答「这一类逻辑整体亮没亮红灯」，
 *   策略视图回答「这个 Tab 该不该打标」。一个策略没有自己的证据时是 `unknown`，
 *   绝不借用同族另一个策略的结论 —— 那正是「用 A 的红灯降级 B」的错配。
 */
export interface StrategyHealthView {
  strategyId: StrategyId;
  name: string;
  family: StrategyFamily;
  status: HealthStatus;
  /** 亮红灯 → 该 Tab 顶部红色警告 + 候选打高风险标 */
  highRisk: boolean;
  /** 是否有该策略自己的检验证据 */
  assessed: boolean;
  evidence: string[];
  evidenceFrom: string[];
  /** 一句话依据（UI 原样展示） */
  reason: string;
}

/**
 * 策略健康度总览（v0.9.27）
 *
 * ⚠️ 定位：把三个已有诊断工具（共振榜 / 样本外检验 / 参数稳健性）的**已算结论**
 * 汇成一页，回答「这个策略现在到底能不能用」。它本身不产生任何新预测、不跑新回测、
 * 只读内存缓存（三个工具都是分钟级计算，总览页打开时静默重跑会卡界面且没必要）。
 *
 * 三条诚实铁律：
 *   ① 关键检验没跑过 → 结论是「证据不足，不能判断」，绝不因为「没报错」就当合格；
 *   ② 采用保守一票否决：历史 alpha 或参数稳健性任一亮红灯 → 整体「不建议依赖」；
 *   ③ **永不输出「可以用 / 能赚钱 / 建议买入」**。最乐观档只叫 no-red-flags（未见红线），
 *      并明确「历史检验通过 ≠ 未来能复制 ≠ 买入依据」。技术横截面维度只作参考、不参与绿灯。
 */

/** 单维度状态：green=未见问题 / yellow=存疑或未证实 / red=明确有问题 / unknown=未评估 */
export type HealthStatus = 'green' | 'yellow' | 'red' | 'unknown';

/**
 * 整体结论等级（刻意不设 'ready' / 'recommended' 这类可当买入信号的档位）：
 *  - no-red-flags  历史检验未见明显红线（仍不等于可以用）
 *  - caution       存在存疑项，需要谨慎
 *  - insufficient  关键检验缺失，证据不足以下结论
 *  - not-recommended 明确不建议依赖此策略实盘
 */
export type HealthVerdict = 'no-red-flags' | 'caution' | 'insufficient' | 'not-recommended';

/** 一个体检维度 */
export interface HealthDimension {
  key: 'data' | 'alpha' | 'robustness' | 'technical';
  label: string;
  status: HealthStatus;
  /** true = 仅供参考、不参与绿灯判定的维度（今日技术横截面） */
  advisoryOnly: boolean;
  /** 是否已评估（缓存命中）；false 时 status 必为 unknown */
  assessed: boolean;
  /** 一句话结论 */
  summary: string;
  /** 支撑结论的具体数字/事实，原样展示，不粉饰 */
  evidence: string[];
  /** 建议的下一步动作 */
  actionHint: string;
  /** 对应工具页路由 */
  link: string;
  linkLabel: string;
}

/** 数据体检明细（来自 dataService.getStatus，实时读取） */
export interface DataCheck {
  stockCount: number;
  poolCount: number;
  barCount: number;
  barFrom: string | null;
  barTo: string | null;
  lastUpdate: string | null;
  dataSource: string | null;
  provider: string | null;
  adjust: string | null;
  amountCoverage: number | null;
  poolLimit: number;
  /** K 线截止日距生成时刻的自然日数；无数据时 null */
  stalenessDays: number | null;
  isMock: boolean;
  isEmpty: boolean;
}

/** 某个工具的「最近一次结论」快照（未评估时 assessed=false，其余字段为占位） */
export interface ToolSnapshot {
  assessed: boolean;
  /** 该检验针对的策略（共振榜无策略概念，为 null） */
  strategyId: StrategyId | null;
  strategyName: string | null;
  startDate: string | null;
  endDate: string | null;
  /** 工具页给出的一句话结论 */
  headline: string;
  verdictLabel: string | null;
  /** 关键指标，原样展示 */
  metrics: { label: string; value: string }[];
  link: string;
  linkLabel: string;
}

/**
 * v0.9.65：工具结论的来源与新鲜度（**纯展示，不参与任何判定**）。
 * memory=本次运行内存命中 / disk=重启后从盘恢复 / none=无有效结论 / stale=数据已变、结论作废
 */
export interface ToolResultMeta {
  source: 'memory' | 'disk' | 'none' | 'stale';
  savedAt: string | null;
  stale: boolean;
}

export interface StrategyHealthResult {
  /** 汇总生成时刻（ISO） */
  generatedAt: string;
  dataCheck: DataCheck;
  dimensions: HealthDimension[];
  tools: {
    resonance: ToolSnapshot;
    walkForward: ToolSnapshot;
    paramRobustness: ToolSnapshot;
  };
  /** v0.9.65：三个工具结论的来源/时刻/过期状态，供 UI 明示「为什么是未评估」 */
  toolMeta?: Partial<Record<'resonance' | 'walkForward' | 'paramRobustness', ToolResultMeta>>;
  overall: {
    verdict: HealthVerdict;
    verdictLabel: string;
    /** 给小白看的一句话结论：能不能用 */
    headline: string;
    /** 判定依据（逐条，敢把负面数字摆出来） */
    reasons: string[];
    /** 具体下一步该做什么 */
    whatToDo: string[];
    /** 尚未跑过的关键检验名 */
    missingChecks: string[];
    assessedCount: number;
    totalChecks: number;
  };
  /** 聚合口径说明（UI 原样展示） */
  method: string;
  /** 免责声明（UI 原样展示） */
  disclaimer: string;
  /**
   * v0.9.59：按策略家族拆分的健康度 + 门禁结论。
   * 缺省（老调用/离线测试未注入策略表）= 两族都 unknown，前端据此不启用门禁。
   */
  families?: Record<StrategyFamily, FamilyHealthView>;
  /**
   * v0.9.61：逐策略健康度（按 strategyId 归集**自己的**样本外/参数稳健性证据）。
   * 缺省 = 没有策略表或没跑过检验，前端据此不降级、不冒充合格。
   */
  strategies?: Partial<Record<StrategyId, StrategyHealthView>>;
}
