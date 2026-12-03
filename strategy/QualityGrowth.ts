import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import { computeBreakdown, weightedScore } from './scoring';
import { maSeries, lastDefined } from './indicators';
import type { TrendGuard } from './sectorTrendGuard';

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
 *
 * ★ v0.9.62 修复4（实验）：可注入 setTrendGuard() 叠加「个股 MA60 + 行业等权净值 MA20」择时门禁。
 *   未注入时行为与旧版逐字一致；注入后不通过只 return null（留在备选池，不删名单）。
 *
 * ★ v0.9.68 顶层择时门禁（任务书）：沪深300 收盘站上 MA20 才允许买入。
 *   ★ 默认 **fail-closed**（未注入指数数据 = 不知道 = 不放行，输出空仓），
 *     绝不因为「拿不到指数」就静默退回旧行为。注入 setIndexGate() 才生效。
 */
export type QualityIndexGate = (date: string) => boolean | null;

export class QualityGrowth extends StrategyBase {
  readonly id = 'qualityGrowth' as const;
  protected readonly defaultEnabled: boolean = false;
  readonly meta: StrategyMeta = {
    id: 'qualityGrowth',
    name: '质量成长(实验)',
    type: 'trend',
    description: '实验策略（默认禁用）：顶层沪深300站上MA20门禁 + 个股MA60 + 四层组合（PIT过滤/行业中性/低波高动量剔除/TopN等权）。须注入调仓名单与指数门禁，缺数据即空仓。',
    defaultParams: {
      topN: 30,
      rebalanceDays: 20,
      volCutPct: 0.30,
      momCutPct: 0.20,
      maWindow: 60,
    },
    paramSchema: [
      { key: 'topN', label: '持仓只数', type: 'number', default: 30, min: 5, max: 100, step: 1, help: '每个调仓期等权持有的股票数。默认 30。' },
      { key: 'rebalanceDays', label: '调仓间隔(交易日)', type: 'number', default: 20, min: 5, max: 60, step: 1, help: '每隔 N 个交易日再平衡一次。默认 20。' },
      { key: 'volCutPct', label: '高波剔除比例', type: 'number', default: 0.30, min: 0.05, max: 0.6, step: 0.05, help: '剔除 60 日波动率处于全市场前该比例的股票。默认 30%。' },
      { key: 'momCutPct', label: '高动量剔除比例', type: 'number', default: 0.20, min: 0.05, max: 0.6, step: 0.05, help: '剔除 20 日收益处于全市场前该比例的股票。默认 20%。' },
      { key: 'maWindow', label: '个股均线窗口(交易日)', type: 'number', default: 60, min: 5, max: 250, step: 1, help: '实验性量价门禁：个股收盘价须站在该周期均线之上，样本不足不放行。仅在注入趋势门禁后生效。默认 60。' },
    ],
  };

  private schedule: Map<string, Map<string, number>> = new Map();

  /**
   * v0.9.62 修复4：可注入的量价门禁。
   * ★ 未注入时（null）完全不启用门禁，旧行为逐字不变，便于与叠加择时后对照。
   *   门禁只做「否决」：不通过 return null，留在备选池，不删除调仓名单。
   */
  private guard: TrendGuard | null = null;

  /**
   * v0.9.68 顶层宽基门禁：默认 () => null（数据未知 = 空仓）。
   * 只有调用方显式注入真实沪深300序列绑定的门禁，策略才可能出信号。
   */
  private indexGate: QualityIndexGate = () => null;

  /** 注入宽基指数门禁；传 null 恢复 fail-closed（永不放行） */
  setIndexGate(gate: QualityIndexGate | null): void {
    this.indexGate = gate ?? (() => null);
  }

  /** 注入组合层算好的调仓名单（date -> code -> 合成得分） */
  setSchedule(s: Map<string, Map<string, number>>): void {
    this.schedule = s;
  }

  getSchedule(): Map<string, Map<string, number>> {
    return this.schedule;
  }

  /** 注入行业趋势门禁；传 null 关闭门禁恢复旧行为 */
  setTrendGuard(guard: TrendGuard | null): void {
    this.guard = guard;
  }

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    if (bars.length < 2) return null;
    const last = bars[bars.length - 1]!;
    const dayMap = this.schedule.get(last.date);
    const composite = dayMap?.get(meta.code);
    if (composite === undefined) return null;

    // ★ 顶层宽基门禁（v0.9.68）：null / false 一律空仓，且优先于个股门禁。
    //   判定只用截至 last.date 的沪深300收盘，不含未来数据。
    const indexOk = this.indexGate(last.date);
    if (indexOk !== true) return null;

    // ★ 量价门禁：仅注入 guard 后生效，未注入时这段完全跳过（旧行为逐字不变）
    const guard = this.guard;
    if (guard) {
      // ① 个股收盘价站上 MA(maWindow，默认60)：样本不足 lastDefined 返回 null → 不放行
      const maWindow = this.getParam<number>('maWindow', 60);
      const ma = lastDefined(maSeries(bars, maWindow));
      if (ma === null || last.close < ma) return null;
      // ② 所属行业站在 MA20 之上：guard 返回 null/false 一律不放行（宁可漏不可错）
      if (guard.industryAboveMa20(meta.code, last.date) !== true) return null;
    }

    const breakdown = computeBreakdown(bars, { patternBonus: 5 });
    const score = Math.min(100, weightedScore(breakdown) * 0.5 + composite * 100 * 0.5);
    const extra: Record<string, number | string> = {
      composite: +composite.toFixed(4), pitAligned: 1, indexGate: 1,
    };
    if (guard) {
      extra.priceGate = 1; // 两道门禁都通过才走到这里，1 = 放行（审计用）
      extra.industryGate = 1;
    }
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'trend',
      score: +score.toFixed(1),
      price: last.close,
      reason: `质量成长·四层筛选通过·合成${(composite * 100).toFixed(1)}`,
      extra,
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 5 }));
  }
}
