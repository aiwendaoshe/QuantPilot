import type { ScoreBreakdown } from './signal';

/**
 * 入场前体检（v0.9.35）——**事前风险诊断，不是买卖建议**。
 *
 * 命名铁律：本文件所有类型都不得出现 signal / recommend / shouldBuy / suitable / verdict /
 * rank / best / targetPrice 等暗示「可以买」的字段。结论只描述形态完备度与风险提示。
 */

/** 用户自设的交易计划（软件不代替用户决定风险偏好） */
export interface EntryPlan {
  /** 止损比例，小数：0.05 = 5% */
  stopLossPct: number;
  /** 计划持有交易日数 */
  holdDays: number;
  /** 单票仓位占总资金比例，小数：0.1 = 10% */
  positionPct: number;
}

export const DEFAULT_ENTRY_PLAN: EntryPlan = {
  stopLossPct: 0.05,
  holdDays: 5,
  positionPct: 0.1,
};

export type RiskLevel = 'info' | 'warn' | 'block';

/** 单条风险红线：只陈述可验证事实，不给行动指令 */
export interface RiskFlag {
  code: string;
  label: string;
  level: RiskLevel;
  detail: string;
  /**
   * v0.9.36：true = 数据覆盖声明，不是体检出的风险。
   * 用于诚实告知「本地无此数据、无法核验，请自行到交易所/行情软件核对」，
   * 与真正由本地 K 线算出的风险事实分开呈现，绝不能把「没数据」伪装成「没风险」。
   */
  coverage?: boolean;
}

/** 形态完备度分档，措辞刻意避开「适合/推荐/可以买」 */
export type CompletenessLevel = 'high' | 'medium' | 'low';

/** 入场前体检结果 */
export interface EntryCheckResult {
  asOf: string;
  code: string;
  name: string;
  /** 7 因子形态完备度 0-100，与选股评分同一量纲 */
  completeness: number;
  /** 仅描述形态完备程度，不等于「适合入场」 */
  completenessLevel: CompletenessLevel;
  completenessLabel: string;
  breakdown: ScoreBreakdown;
  riskFlags: RiskFlag[];
  plan: EntryPlan;
  /** 按用户自设计划：最大单笔亏损占总资金比例 = 仓位 × 止损 */
  maxLossOfCapital: number;
  /** 数据质量与口径说明 */
  notes: string[];
  disclaimer: string;
  generatedAt: string;
}

/** 历史同类样本对照（样本内/外分开，绝不合并成单一胜率） */
export interface HistoryCohort {
  label: string;
  split: 'in-sample' | 'out-of-sample' | 'monthly' | 'unknown';
  /** v0.9.36：仅 monthly 分段填 'YYYY-MM'，其余为 null */
  month: string | null;
  sampleCount: number;
  /** 平均超额收益（小数），仅历史统计，不代表本次 */
  avgExcess: number | null;
  /** 历史正超额占比，仅历史统计 */
  positiveShare: number | null;
  /** 超额分位数（小数），供看分布而非只看均值 */
  excessP25: number | null;
  excessP50: number | null;
  excessP75: number | null;
  bucketBy: string;
}

export interface HistoryComparison {
  strategyId: string;
  cohorts: HistoryCohort[];
  /** v0.9.36：按 asOf 自然月分组的分布观察（恒为 replay 历史统计，不是择时） */
  monthlyCohorts: HistoryCohort[];
  totalSamples: number;
  caveats: string[];
  disclaimer: string;
  generatedAt: string;
}

/** v0.9.36 本地 CSV 导出结果（与 JournalExportResult 同构，语义独立） */
export interface EntryExportResult {
  ok: boolean;
  canceled: boolean;
  path: string | null;
  bytes: number;
  rows: number;
  error: string | null;
}
