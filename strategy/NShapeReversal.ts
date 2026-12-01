import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import { maSeries, lastDefined, isLimitUpStrict, isOneWordLimitUpStrict, limitUpRatio } from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 策略 C：N 字反包（NShapeReversal）
 * 前提有涨停激活股性；调整≤3 天、幅度小、重心上移；均线多头排列；
 * 买点一：回踩 MA5 附近低吸；买点二：反包涨停打板确认。
 */
export class NShapeReversal extends StrategyBase {
  readonly id = 'nShapeReversal' as const;
  readonly meta: StrategyMeta = {
    id: 'nShapeReversal',
    name: 'N字反包',
    type: 'reversal',
    description: '涨停激活股性后小步调整，均线多头，回踩 MA5 低吸或反包涨停打板。',
    defaultParams: {
      limitPct: 0, // 0=自动按板块
      activationWindow: 12,
      maxAdjustDays: 3,
      adjustMax: 0.07,
      maShort: 5,
      maMid: 10,
      maLong: 20,
      holdDays: 5,
      // 激活质量增强（数据占位：缩量/成交额逻辑后续接）
      activationAmountMin: 1e8,
      shrinkRatio: 0.5,
    },
    paramSchema: [
      { key: 'limitPct', label: '涨停幅度阈值(%)', type: 'number', default: 0, min: 0, max: 0.30, step: 0.005, display: 'percent', help: '0＝按板块自动判定（ST 5% / 主板 10% / 创业科创 20% / 北交所 30%），推荐保持 0。' },
      { key: 'activationWindow', label: '激活窗口(日)', type: 'number', default: 12, min: 5, max: 30, step: 1, help: '向前回溯多少交易日寻找「涨停激活板」，默认 12≈两周半；窗口越大越容易找到旧信号。' },
      { key: 'maxAdjustDays', label: '最大调整(日)', type: 'number', default: 3, min: 1, max: 8, step: 1, help: '激活板之后的调整天数上限。实现用 daysSinceAct > maxAdjustDays+1 拒绝，默认 3 实际允许到第 4 日；调大放宽形态。' },
      { key: 'adjustMax', label: '最大调整幅度(%)', type: 'number', default: 0.07, min: 0.02, max: 0.12, step: 0.01, display: 'percent', help: '调整期最低收盘价不得低于 激活板收盘×(1-该比例)，默认 7%；超过说明重心下移、形态破坏。' },
      { key: 'maShort', label: '短期均线', type: 'number', default: 5, min: 3, max: 20, step: 1, help: 'SMA 交易日数，默认 5；与中/长期均线构成多头排列 s>m>l。' },
      { key: 'maMid', label: '中期均线', type: 'number', default: 10, min: 5, max: 30, step: 1, help: 'SMA 交易日数，默认 10；须严格大于短期均线。' },
      { key: 'maLong', label: '长期均线', type: 'number', default: 20, min: 10, max: 60, step: 1, help: 'SMA 交易日数，默认 20；须严格大于中期均线。' },
      { key: 'holdDays', label: '最长持仓(日)', type: 'number', default: 5, min: 1, max: 30, step: 1, effective: false, help: '数据占位：持仓天数由回测页控制，本项不参与选股。' },
      { key: 'activationAmountMin', label: '激活最小成交额(元)', type: 'number', default: 1e8, min: 5e7, max: 5e8, step: 1e7, effective: false, help: '数据占位：成交额过滤尚未接入，本项不参与选股。' },
      { key: 'shrinkRatio', label: '缩量比例阈值', type: 'number', default: 0.5, min: 0.2, max: 0.9, step: 0.05, effective: false, help: '数据占位：缩量判定尚未接入，本项不参与选股。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const limitPctParam = p('limitPct', 0);
    const ratioOf = (b: DailyBar) =>
      limitPctParam > 0 ? limitPctParam : limitUpRatio(meta.code, meta.name, b.date);
    const actWin = p('activationWindow', 12);
    const maxAdj = p('maxAdjustDays', 3);
    const adjustMax = p('adjustMax', 0.05);
    const n = bars.length;
    if (n < 60) return null;
    const last = bars[n - 1];

    // 1) 前提：近 activationWindow 日内有涨停激活股性（非一字）
    let actIdx = -1;
    for (let i = n - 1; i >= Math.max(1, n - actWin); i--) {
      if (isLimitUpStrict(bars[i], ratioOf(bars[i])) && !isOneWordLimitUpStrict(bars[i], ratioOf(bars[i]))) {
        actIdx = i;
        break;
      }
    }
    if (actIdx < 0) return null;
    const act = bars[actIdx];

    // 2) 调整天数：激活后到今日（含）不超过 maxAdjustDays+1
    const daysSinceAct = n - 1 - actIdx;
    if (daysSinceAct > maxAdj + 1) return null;

    // 3) 调整幅度小、重心上移：今日收盘≥激活收盘*(1-adjustMax)
    if (last.close < act.close * (1 - adjustMax)) return null;

    // 4) 均线多头排列
    const maS = maSeries(bars, p('maShort', 5));
    const maM = maSeries(bars, p('maMid', 10));
    const maL = maSeries(bars, p('maLong', 20));
    const s = lastDefined(maS);
    const m = lastDefined(maM);
    const l = lastDefined(maL);
    if (s === null || m === null || l === null) return null;
    if (!(s > m && m > l)) return null;

    // 5) 买点判定
    let buyPoint = '';
    const ma5 = lastDefined(maSeries(bars, 5));
    const nearMa5 = ma5 !== null && Math.abs(last.close - ma5) / ma5 <= 0.02;
    const isLimit = isLimitUpStrict(last, ratioOf(last));
    if (nearMa5) buyPoint = '回踩MA5低吸';
    else if (isLimit) buyPoint = '反包涨停打板';
    if (!buyPoint) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 25, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'reversal',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `N字反包·激活@${act.date}·调整${daysSinceAct}日·${buyPoint}`,
      extra: { actDate: act.date, actClose: act.close, daysSinceAct, buyPoint, ma5: ma5 ?? 0 },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 25 }));
  }
}
