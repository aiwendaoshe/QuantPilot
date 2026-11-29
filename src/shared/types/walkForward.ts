import type { StrategyId } from './signal';
import type { BacktestOptions } from './backtest';

/**
 * Walk-forward 样本外检验（v0.9.25）
 *
 * ⚠️ 口径诚实声明：QuantPilot 的策略参数是固定的，没有「训练段拟合参数」这一步，
 * 因此这里不是教科书意义上「训练→测试」的 walk-forward，而是：
 *   ① 滚动窗口逐段回测、段末清仓，拼出一条样本外净值曲线（检验稳定性）；
 *   ② 与「等权买入持有」「seeded 随机选股」两个基准对比（检验是否真有选股能力）。
 * 窗口数少时 t 统计量功效很低，结论只作参考，不构成投资建议。
 */

export interface WalkForwardConfig {
  /** 检验起始日（缺省 = 库内首个交易日） */
  startDate?: string;
  /** 检验结束日（缺省 = 库内最后交易日） */
  endDate?: string;
  /** 每个滚动窗口的月数（1 / 3 / 6 / 12，缺省 6） */
  windowMonths: number;
  /** 随机选股基准重复次数（0~12，缺省 6；0 = 不跑随机基准） */
  benchmarkRuns: number;
  /** 是否计算等权买入持有基准（缺省 true） */
  includeEqualWeight: boolean;
  /** 回测参数（T+1 / 成本 / 止损止盈等，与回测页同源） */
  options: BacktestOptions;
  /** 取池上限（0 = 回测池硬顶 500） */
  poolLimit?: number;
}

/** 单个滚动窗口的检验结果 */
export interface WalkForwardWindow {
  index: number;
  testStart: string;
  testEnd: string;
  tradingDays: number;
  /** 策略段内收益率（0-1，已含全部成本） */
  strategyReturn: number;
  /** 等权买入持有段内收益率（0-1）；未启用时为 null */
  equalWeightReturn: number | null;
  /** 随机选股基准重复后的平均收益率（0-1）；未启用时为 null */
  randomReturn: number | null;
  /** 随机基准收益率的标准差（衡量运气波动） */
  randomStd: number | null;
  excessVsEqual: number | null;
  excessVsRandom: number | null;
  trades: number;
  winRate: number;
  maxDrawdown: number;
}

/** 一条净值曲线的汇总指标 */
export interface CurveSummary {
  totalReturn: number;
  /** 年化收益（按 252 交易日复利，窗口不足一年时外推，仅作参考） */
  annualizedReturn: number;
  sharpe: number;
  maxDrawdown: number;
}

/** 某基准的 alpha 统计 */
export interface AlphaStat {
  /** 年化超额收益（策略年化 - 基准年化） */
  annualizedExcess: number;
  /** 逐窗超额均值 */
  meanWindowExcess: number;
  /** t 统计量（逐窗超额均值 / 标准误） */
  tStat: number;
  /** 跑赢基准的窗口数 */
  winWindows: number;
  totalWindows: number;
  verdict: 'positive' | 'none' | 'negative' | 'insufficient';
  verdictLabel: string;
}

export interface WalkForwardResult {
  strategyId: StrategyId;
  strategyName: string;
  /** 检验时的初始资金（图表归一化基准，避免用户事后改参数导致曲线错位） */
  initialCapital: number;
  startDate: string;
  endDate: string;
  windowMonths: number;
  benchmarkRuns: number;
  totalTradingDays: number;
  windows: WalkForwardWindow[];
  /** 逐窗拼接的样本外净值曲线（起点 = 初始资金） */
  strategyCurve: { date: string; equity: number }[];
  /** 等权买入持有基准曲线；未启用时为空数组 */
  equalWeightCurve: { date: string; equity: number }[];
  /** 随机选股基准曲线（多次重复取均值）；未启用时为空数组 */
  randomCurve: { date: string; equity: number }[];
  summary: {
    strategy: CurveSummary & { winRate: number; profitFactor: number; totalTrades: number };
    equalWeight: CurveSummary | null;
    random: CurveSummary | null;
  };
  alpha: {
    vsEqualWeight: AlphaStat | null;
    vsRandom: AlphaStat | null;
    /** 给小白看的一句话结论（明确说明局限） */
    conclusion: string;
  };
  notes: string[];
  disclaimer: string;
}
