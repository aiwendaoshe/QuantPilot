import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * v0.9.55 实验策略：质量成长多因子（四层组合）。
 *
 * ★ 组合层（strategy/qualityGrowthPortfolio.ts）已完成四层筛选与 PIT 对齐，
 *   本类只负责把「调仓日 TopN 名单」注入同一套 runBacktest 撮合框架：
 *   非调仓日 / 不在名单内恒返回 null，绝不自行放宽或补票。
 *
 * ★ 默认禁用；不进 allStrategies()，由 experimentalStrategies() 暴露。
 *   四层的可审计输出（排除计数/换手率/行业集中度 WARN/逐票因子）在组合层报告中，
 *   不塞进单股信号里。不构成投资建议。
 */
export class QualityGrowth extends StrategyBase {
  readonly id = 'qualityGrowth' as const;
  protected readonly defaultEnabled: boolean = false;
  readonly meta: StrategyMeta = {
    id: 'qualityGrowth',
    name: '质量成长(实验)',
    type: 'trend',
    description: '实验策略（默认禁用）：四层组合——PIT基础过滤/行业中性化/低波高动量剔除/TopN等权。须注入调仓名单。',
    defaultParams: {
      topN: 30,
      rebalanceDays: 20,
      volCutPct: 0.30,
      momCutPct: 0.20,
    },
    paramSchema: [
      { key: 'topN', label: '持仓只数', type: 'number', default: 30, min: 5, max: 100, step: 1, help: '每个调仓期等权持有的股票数。默认 30。' },
      { key: 'rebalanceDays', label: '调仓间隔(交易日)', type: 'number', default: 20, min: 5, max: 60, step: 1, help: '每隔 N 个交易日再平衡一次。默认 20。' },
      { key: 'volCutPct', label: '高波剔除比例', type: 'number', default: 0.30, min: 0.05, max: 0.6, step: 0.05, help: '剔除 60 日波动率处于全市场前该比例的股票。默认 30%。' },
      { key: 'momCutPct', label: '高动量剔除比例', type: 'number', default: 0.20, min: 0.05, max: 0.6, step: 0.05, help: '剔除 20 日收益处于全市场前该比例的股票。默认 20%。' },
    ],
  };

  private schedule: Map<string, Map<string, number>> = new Map();

  /** 注入组合层算好的调仓名单（date -> code -> 合成得分） */
  setSchedule(s: Map<string, Map<string, number>>): void {
    this.schedule = s;
  }

  getSchedule(): Map<string, Map<string, number>> {
    return this.schedule;
  }

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    if (bars.length < 2) return null;
    const last = bars[bars.length - 1]!;
    const dayMap = this.schedule.get(last.date);
    const composite = dayMap?.get(meta.code);
    if (composite === undefined) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 5 });
    const score = Math.min(100, weightedScore(breakdown) * 0.5 + composite * 100 * 0.5);
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'trend',
      score: +score.toFixed(1),
      price: last.close,
      reason: `质量成长·四层筛选通过·合成${(composite * 100).toFixed(1)}`,
      extra: { composite: +composite.toFixed(4), pitAligned: 1 },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 5 }));
  }
}
