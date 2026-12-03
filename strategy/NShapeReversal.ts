import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import {
  maSeries,
  lastDefined,
  isLimitUpStrict,
  isOneWordLimitUpStrict,
  isLimitDownStrict,
  countLimitUpStrict,
  limitUpRatio,
} from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 策略 C：N 字反包（v0.9.70 底层重写）
 *
 * ★ 为什么要重写：旧实现是「近 12 日任意涨停 + 均线多头 + 回踩 MA5 / 再涨停」，
 *   它把**连板中途、已大涨 30%+ 的右侧接力票**也当成反包选出 —— 主子实机看到的就是
 *   「清一色高位海龟突破股」。真正的 N 字反包是**左/中侧**形态，不是右侧追涨。
 *
 * ★ 新形态闭环（全部为已发生 K 线的判定，无未来函数）：
 *   ① 硬限制：过去 20 日累计涨幅 > 30% → 直接拒绝（右侧接力，不是反包）。
 *   ② 首板：近期涨停且它**之前 5 日内无涨停**（=首板，排除二板/三板中途）。
 *   ③ 首板后 1~maxAdjustDays+1 日缩量回调：回调窗口均量 < 首板当日量 × shrinkRatio
 *      （旧版 shrinkRatio 标着 effective:false 根本没生效，这是「能力建好≠用上」）。
 *   ④ 回调最低价曾触及 MA10 / MA20 附近（±容差，且不破首板开盘价太多）。
 *   ⑤ 今日收阳反包：阳线（close>open）+ 收盘 > 昨日收盘（吃掉昨日跌幅）。
 *
 * ★ 全部阈值都是经验值、未做寻优；本策略只产出 paper 信号，不接真实资金、不构成投资建议。
 */
export class NShapeReversal extends StrategyBase {
  readonly id = 'nShapeReversal' as const;
  readonly meta: StrategyMeta = {
    id: 'nShapeReversal',
    name: 'N字反包',
    type: 'reversal',
    description: '首板涨停后缩量回调至 MA10/MA20 附近再收阳反包；剔除连续大涨超 30% 的右侧接力。',
    defaultParams: {
      limitPct: 0, // 0=自动按板块
      activationWindow: 12,
      maxAdjustDays: 3,
      adjustMax: 0.07,
      maShort: 5,
      maMid: 10,
      maLong: 20,
      holdDays: 5,
      // v0.9.70：以下三项从「数据占位」变为**生效门禁**
      shrinkRatio: 0.5,
      maTouchTol: 0.03,
      chaseMaxRet: 30, // 单位 %：20 日累计涨幅上限，超过即右侧接力、直接拒绝
    },
    paramSchema: [
      { key: 'limitPct', label: '涨停幅度阈值(%)', type: 'number', default: 0, min: 0, max: 0.30, step: 0.005, display: 'percent', help: '0＝按板块自动判定（ST 5% / 主板 10% / 创业科创 20% / 北交所 30%），推荐保持 0。' },
      { key: 'activationWindow', label: '首板回溯窗口(日)', type: 'number', default: 12, min: 5, max: 30, step: 1, help: '向前回溯多少交易日寻找「首板」，默认 12≈两周半。' },
      { key: 'maxAdjustDays', label: '最大回调(日)', type: 'number', default: 3, min: 1, max: 8, step: 1, help: '首板之后到反包日的调整天数上限。实现用 daysSinceAct > maxAdjustDays+1 拒绝。' },
      { key: 'adjustMax', label: '最大回调幅度(%)', type: 'number', default: 0.07, min: 0.02, max: 0.12, step: 0.01, display: 'percent', help: '回调最低价不得低于首板开盘×(1-该比例)，默认 7%；超说明形态破坏。' },
      { key: 'maShort', label: '短期均线', type: 'number', default: 5, min: 3, max: 20, step: 1, help: 'SMA 交易日数，默认 5；只作结构参考，不再强制多头排列。' },
      { key: 'maMid', label: '回踩均线(短)', type: 'number', default: 10, min: 5, max: 30, step: 1, help: '回调触及的均线之一，默认 MA10。' },
      { key: 'maLong', label: '回踩均线(长)', type: 'number', default: 20, min: 10, max: 60, step: 1, help: '回调触及的均线之一，默认 MA20。' },
      { key: 'holdDays', label: '最长持仓(日)', type: 'number', default: 5, min: 1, max: 30, step: 1, effective: false, help: '数据占位：持仓天数由回测页控制，本项不参与选股。' },
      { key: 'shrinkRatio', label: '缩量比例上限', type: 'number', default: 0.5, min: 0.2, max: 0.9, step: 0.05, help: '回调窗口均量须 < 首板当日量 × 该比例，默认 0.5（缩量一半）。v0.9.70 起生效。' },
      { key: 'maTouchTol', label: '均线触及容差(%)', type: 'number', default: 0.03, min: 0.01, max: 0.08, step: 0.01, display: 'percent', help: '回调最低价距 MA10/MA20 的允许偏离，默认 3%。' },
      { key: 'chaseMaxRet', label: '20日涨幅上限(%)', type: 'number', default: 30, min: 10, max: 60, step: 5, help: '过去 20 日累计涨幅 > 该值即判为右侧接力、直接拒绝，默认 30（主子硬限制，不为好看调大）。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const limitPctParam = p('limitPct', 0);
    const ratioOf = (b: DailyBar) =>
      limitPctParam > 0 ? limitPctParam : limitUpRatio(meta.code, meta.name, b.date);
    const actWin = p('activationWindow', 12);
    const maxAdj = p('maxAdjustDays', 3);
    const adjustMax = p('adjustMax', 0.07);
    const shrink = p('shrinkRatio', 0.5);
    const maTouchTol = p('maTouchTol', 0.03);
    const chaseMaxRet = p('chaseMaxRet', 30) / 100; // 参数以 % 存，内部用小数
    const n = bars.length;
    if (n < 60) return null;
    const last = bars[n - 1]!;
    const prev = bars[n - 2]!;

    // ① 硬限制（v0.9.70）：剔除「连续大涨 > 30% 后的中途反包」——那是右侧接力，不是左/中侧反包。
    // 20 日累计涨幅与共振池「高位追涨」同一口径（收盘 / 20 日前收盘 - 1）。
    const baseIdx = Math.max(0, n - 1 - 20);
    const base = bars[baseIdx]!;
    if (!base || base.close <= 0) return null;
    const ret20 = last.close / base.close - 1;
    if (ret20 > chaseMaxRet) return null;

    // ② 首板：近 actWin 日内找涨停，且其**之前 5 日无涨停**（=首板，排除连板中途）。
    // 旧版放任任意涨停 + 均线多头，是「高位海龟突破股霸榜」的根因。
    let actIdx = -1;
    for (let i = n - 1; i >= Math.max(1, n - actWin); i--) {
      const b = bars[i]!;
      if (!isLimitUpStrict(b, ratioOf(b)) || isOneWordLimitUpStrict(b, ratioOf(b))) continue;
      if (countLimitUpStrict(bars, i - 5, i - 1, ratioOf) > 0) continue; // 前面还有涨停 → 不是首板
      actIdx = i;
      break;
    }
    if (actIdx < 0) return null;
    const act = bars[actIdx]!;

    // ③ 首板后必须有回调窗口（1 ~ maxAdjustDays+1 根，不含今日）
    const daysSinceAct = n - 1 - actIdx;
    if (daysSinceAct < 1 || daysSinceAct > maxAdj + 1) return null;
    const pullback = bars.slice(actIdx + 1, n - 1);
    if (!pullback.length) return null;

    // ④ 缩量回调：回调窗口均量 < 首板当日量 × shrinkRatio（v0.9.70 生效，旧版是占位）
    const avgVol = pullback.reduce((s, b) => s + b.volume, 0) / pullback.length;
    if (!(act.volume > 0 && avgVol < act.volume * shrink)) return null;

    // ⑤ 回调至 MA10/MA20 附近：窗口最低价曾触及两均线之一（±容差），且不破首板开盘太多。
    const maMid = lastDefined(maSeries(bars, p('maMid', 10)));
    const maLong = lastDefined(maSeries(bars, p('maLong', 20)));
    if (maMid === null || maLong === null) return null;
    const minLow = pullback.reduce((m, b) => Math.min(m, b.low), Infinity);
    const touchMid = maMid > 0 && minLow <= maMid * (1 + maTouchTol) && minLow >= maMid * (1 - adjustMax);
    const touchLong = maLong > 0 && minLow <= maLong * (1 + maTouchTol) && minLow >= maLong * (1 - adjustMax);
    if (!touchMid && !touchLong) return null;
    if (act.open > 0 && minLow < act.open * (1 - adjustMax)) return null;

    // ⑥ 收阳反包：今日阳线 + 收盘吃掉昨日跌幅（close > yesterday close）。
    // 顺带排除今日跌停（反包日不该是跌停）。
    if (!(last.close > last.open) || !(last.close > prev.close)) return null;
    if (isLimitDownStrict(last, ratioOf(last))) return null;
    // 均线结构：中期趋势未破坏（MA10 ≥ MA20）即可，不再强制多头排列（回调后短期均线走平属正常）
    if (!(maMid >= maLong)) return null;
    // 今日收盘须重新站上至少一条触及均线附近（否则只是弱反弹，不构成反包确认）
    if (!(last.close >= maMid * (1 - maTouchTol) || last.close >= maLong * (1 - maTouchTol))) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 25, sectorChangePct: meta.sectorChangePct });
    const touchLabel = touchMid && touchLong ? 'MA10/MA20' : touchMid ? `MA${p('maMid', 10)}` : `MA${p('maLong', 20)}`;
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'reversal',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `N字反包·首板@${act.date}·缩量回调${daysSinceAct}日至${touchLabel}·收阳反包·20日${(ret20 * 100).toFixed(1)}%`,
      extra: {
        actDate: act.date,
        actClose: act.close,
        daysSinceAct,
        buyPoint: `缩量回调${touchLabel}收阳反包`,
        ma5: lastDefined(maSeries(bars, p('maShort', 5))) ?? 0,
        shrinkVol: +avgVol.toFixed(2),
        actVol: act.volume,
        minLow,
        ret20: +ret20.toFixed(6),
      },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 25 }));
  }
}
