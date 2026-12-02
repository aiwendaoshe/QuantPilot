import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import type { SectorHistoryContext } from '../src/shared/types/sector';
import { StrategyBase } from './StrategyBase';
import { maSeries, lastDefined } from './indicators';
import { computeBreakdown, weightedScore } from './scoring';
import { rankSectors } from './sectorHistory';

/**
 * v0.9.54 实验策略：行业轮动 / 板块相对强弱（SectorRotation）
 *
 * ★ 数据前提：必须显式注入 SectorHistoryContext 才产出信号。
 *   生产路径（Worker / 主进程 / UI）没有注入 → 本策略恒返回 null，绝不拿当日板块快照冒充历史。
 *
 * ★ 判定（无未来函数）：
 *   ① 用「date < 信号日」的板块历史算过去 lookback 日累计收益，取全市场前 topSectors 个板块；
 *   ② 个股须属于其中之一（当前成分快照映射）；
 *   ③ 个股站上 MA20 且当日非跌停，避免接盘跌停板。
 *
 * ⚠️ 已知偏差（必须随策略一起披露）：derived 来源的成分映射是 2026-12-01 单日快照，
 *    无法还原历史成分调整。因此本策略是「可复现的研究候选」，不是 point-in-time 真值回测，
 *    默认禁用、不进任何预设。source='live' 的逐日快照才是从今往后积累的真时序。
 *    不构成投资建议。
 */
export class SectorRotation extends StrategyBase {
  readonly id = 'sectorRotation' as const;
  protected readonly defaultEnabled: boolean = false;
  readonly meta: StrategyMeta = {
    id: 'sectorRotation',
    name: '行业轮动(实验)',
    type: 'trend',
    description: '实验策略（默认禁用）：板块历史强度排名TopN + 个股站上MA20。须注入带时间戳的板块历史，成分快照偏差已在报告披露。',
    defaultParams: {
      lookback: 20,
      topSectors: 8,
      maWindow: 20,
      limitDownGuard: 0.095,
    },
    paramSchema: [
      { key: 'lookback', label: '动量回看交易日', type: 'number', default: 20, min: 5, max: 60, step: 1, help: '板块累计强度窗口；严格只用信号日之前的数据。默认 20 日。' },
      { key: 'topSectors', label: '强势板块数', type: 'number', default: 8, min: 1, max: 49, step: 1, help: '取累计收益排名前 N 的板块。默认 8（49 个板块中约前 16%）。' },
      { key: 'maWindow', label: '个股确认均线', type: 'number', default: 20, min: 5, max: 60, step: 1, help: '个股收盘价须站上该均线。默认 20 日。' },
      { key: 'limitDownGuard', label: '跌停保护', type: 'number', default: 0.095, min: 0.01, max: 0.2, step: 0.005, help: '当日跌幅达该比例视为跌停附近，不建仓。默认 9.5%。' },
    ],
  };

  private ctx: SectorHistoryContext | null = null;
  /** 同一交易日的榜单缓存：回测按日推进，120 只票共用一次排名（v0.9.54 性能修正） */
  private rankCache: { key: string; ranked: ReturnType<typeof rankSectors> } | null = null;

  /** 注入板块历史上下文；传 null 即安全关断（不产任何信号） */
  setSectorContext(ctx: SectorHistoryContext | null): void {
    this.ctx = ctx;
    this.rankCache = null;
  }

  getSectorContext(): SectorHistoryContext | null {
    return this.ctx;
  }

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const ctx = this.ctx;
    if (!ctx) return null; // 生产路径未注入 → 绝不用当日快照替代
    const lookback = Math.round(this.getParam<number>('lookback', 20));
    const topN = Math.round(this.getParam<number>('topSectors', 8));
    const maWindow = Math.round(this.getParam<number>('maWindow', 20));
    if (bars.length < maWindow + 1) return null;

    const last = bars[bars.length - 1]!;
    const signalDate = last.date;
    const own = ctx.memberOf.get(meta.code) ?? [];
    if (own.length === 0) return null;

    // ★ 未来函数闸门在 rankSectors/strengthAt 内部：只取 date < signalDate
    const cacheKey = `${signalDate}|${lookback}`;
    let ranked: ReturnType<typeof rankSectors>;
    if (this.rankCache?.key === cacheKey) {
      ranked = this.rankCache.ranked;
    } else {
      ranked = rankSectors(ctx, signalDate, lookback);
      this.rankCache = { key: cacheKey, ranked };
    }
    if (ranked.length < topN) return null;
    const top = ranked.slice(0, topN);
    const hit = top.filter((r) => own.includes(r.sectorId));
    if (hit.length === 0) return null;
    const best = hit[0]!;
    const rank = top.findIndex((r) => r.sectorId === best.sectorId) + 1;

    // 个股过滤：站上均线 + 非跌停（承接 v0.9.44 流动性口径）
    const ma = lastDefined(maSeries(bars, maWindow));
    if (ma === null || !(last.close > ma)) return null;
    const downPct = last.preClose > 0 ? last.close / last.preClose - 1 : 0;
    if (downPct <= -Math.abs(this.getParam<number>('limitDownGuard', 0.095))) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 10, sectorChangePct: best.cumPct });
    // 板块动量只做有限加分，不让单一因子压过 7 因子雷达
    const score = Math.min(100, weightedScore(breakdown) + Math.max(0, Math.min(12, best.cumPct * 0.4)));
    return {
      code: meta.code,
      name: meta.name,
      date: signalDate,
      strategyId: this.id,
      type: 'trend',
      score: +score.toFixed(1),
      price: last.close,
      reason: `板块轮动·${best.sectorId} ${lookback}日${best.cumPct.toFixed(1)}%·排名${rank}/${ranked.length}·成分${ctx.asOf}`,
      extra: {
        sectorId: best.sectorId,
        sectorCumPct: +best.cumPct.toFixed(2),
        sectorRank: rank,
        sectorTotal: ranked.length,
        memberAsOf: ctx.asOf,
        source: ctx.source,
        lastSectorBar: best.lastDate,
      },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 10 }));
  }
}
