import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import {
  maSeries,
  lastDefined,
  slopeUp,
  isLimitUpStrict,
  isOneWordLimitUpStrict,
  countLimitUpStrict,
  limitUpRatio,
} from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 策略 B：断板反包（LimitUpReversal）
 * 首板质量过滤（真涨停非一字、5 日内仅此一板、量能>前日 1.2 倍、振幅>3%）；
 * 回调守住关键位（最低价≥首板开盘价 95%、最大回撤≤5%）；趋势保护（站上 MA20 且向上）；
 * 时间窗口：首板后 2-5 个交易日；信号：反包日收盘>前一日阴线开盘价 且 >首板收盘价。
 */
export class LimitUpReversal extends StrategyBase {
  readonly id = 'limitUpReversal' as const;
  readonly meta: StrategyMeta = {
    id: 'limitUpReversal',
    name: '断板反包',
    type: 'reversal',
    description:
      '首板质量过滤 + 回调守住关键位 + 趋势保护，首板后 2-5 日反包时触发。',
    defaultParams: {
      limitPct: 0, // 0=自动按板块（ST5%/主板10%/创业科创20%/北交所30%）
      lookback: 5,
      maxPullback: 0.07,
      minOpenGuard: 0.94,
      volMult: 1.3,
      holdDays: 5,
      // 首板质量增强（数据占位：封板时间/换手率当前日级 K 线数据缺失，逻辑后续接）
      firstBoardAmountMin: 2e8,
      firstBoardSealMinutesMax: 60,
      firstBoardTurnoverMin: 0.05,
      firstBoardTurnoverMax: 0.15,
    },
    paramSchema: [
      { key: 'limitPct', label: '涨停幅度阈值(%)', type: 'number', default: 0, min: 0, max: 0.30, step: 0.005, display: 'percent', help: '0＝按板块自动判定（ST 5% / 主板 10% / 创业科创 20% / 北交所 30%），推荐保持 0；手动覆盖请填百分数，如 10 表示 10%。手动设太小会把普通阳线误判成涨停。' },
      { key: 'lookback', label: '首板观察窗口(日)', type: 'number', default: 5, min: 3, max: 10, step: 1, help: '在首板前 lookback 根 K 线内必须恰好只有 1 个涨停，用于排除连续涨停后的高位反包。' },
      { key: 'maxPullback', label: '最大回撤(%)', type: 'number', default: 0.07, min: 0.02, max: 0.1, step: 0.01, display: 'percent', help: '首板后最低价相对首板收盘的最大允许跌幅，默认 7%；超过说明回调过深，股性转弱。' },
      { key: 'minOpenGuard', label: '开盘价守护(%)', type: 'number', default: 0.94, min: 0.9, max: 0.99, step: 0.01, display: 'percent', help: '回调最低价不得低于 首板开盘价×(1-该比例)，默认 6%；用于守住首板成本区。' },
      { key: 'volMult', label: '首板量能倍数(倍)', type: 'number', default: 1.3, min: 1, max: 3, step: 0.1, help: '首板成交量 ÷ 前一日成交量，≥ 该值才算有效放量。注意与趋势策略的「前 5 日均量」口径不同，这是首板质量的专门口径。' },
      { key: 'holdDays', label: '最长持仓(日)', type: 'number', default: 5, min: 1, max: 30, step: 1, effective: false, help: '数据占位：持仓天数由回测页控制，本项不参与选股。' },
      { key: 'firstBoardAmountMin', label: '首板最小成交额(元)', type: 'number', default: 2e8, min: 5e7, max: 1e9, step: 1e7, effective: false, help: '数据占位：日级 K 线质量过滤尚未接入，本项不参与选股。' },
      { key: 'firstBoardSealMinutesMax', label: '首板封板最晚(分钟)', type: 'number', default: 60, min: 0, max: 120, step: 5, effective: false, help: '数据占位：无分时数据，无法计算封板时间，本项不参与选股。' },
      { key: 'firstBoardTurnoverMin', label: '首板最小换手率(%)', type: 'number', default: 0.05, min: 0.01, max: 0.2, step: 0.01, display: 'percent', effective: false, help: '数据占位：换手率过滤尚未接入，本项不参与选股。' },
      { key: 'firstBoardTurnoverMax', label: '首板最大换手率(%)', type: 'number', default: 0.15, min: 0.05, max: 0.3, step: 0.01, display: 'percent', effective: false, help: '数据占位：换手率过滤尚未接入，本项不参与选股。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    // 审计修复：默认 0 = 按每根 bar 的板块/日期自动算真实阈值；>0 为用户显式覆盖
    const limitPctParam = p('limitPct', 0);
    const ratioOf = (b: DailyBar) =>
      limitPctParam > 0 ? limitPctParam : limitUpRatio(meta.code, meta.name, b.date);
    const lookback = p('lookback', 5);
    const maxPullback = p('maxPullback', 0.05);
    const minOpenGuard = p('minOpenGuard', 0.95);
    const volMult = p('volMult', 1.2);
    const n = bars.length;
    if (n < 60) return null;
    const last = bars[n - 1];

    // 1) 找最近首板（非一字、5 日仅此一板、振幅>3%、量能>前日 1.2 倍）
    let boardIdx = -1;
    for (let i = n - 1; i >= 1; i--) {
      const b = bars[i];
      if (!isLimitUpStrict(b, ratioOf(b))) continue;
      if (isOneWordLimitUpStrict(b, ratioOf(b))) continue;
      if (countLimitUpStrict(bars, i - (lookback - 1), i, ratioOf) !== 1) continue;
      const amp = (b.high - b.low) / b.low;
      if (amp <= 0.03) continue;
      if (b.volume < bars[i - 1].volume * volMult) continue;
      boardIdx = i;
      break;
    }
    if (boardIdx < 0) return null;

    // 2) 时间窗口：首板后 2-5 个交易日
    const gap = n - 1 - boardIdx;
    if (gap < 2 || gap > 5) return null;
    const board = bars[boardIdx];

    // 3) 回调守住关键位：区间最低价≥首板开盘价*95%，最大回撤≤5%
    let minLow = Infinity;
    let minCloseAfter = Infinity;
    for (let i = boardIdx + 1; i < n; i++) {
      minLow = Math.min(minLow, bars[i].low);
      minCloseAfter = Math.min(minCloseAfter, bars[i].close);
    }
    if (minLow < board.open * minOpenGuard) return null;
    const drawdown = (board.close - minCloseAfter) / board.close;
    if (drawdown > maxPullback) return null;

    // 4) 趋势保护：站上 MA20 且 MA20 向上
    const ma20Arr = maSeries(bars, 20);
    const ma20 = lastDefined(ma20Arr);
    if (ma20 === null) return null;
    if (!(last.close > ma20 && slopeUp(ma20Arr))) return null;

    // 5) 反包：当日收盘>前一日阴线开盘价 且 >首板收盘价
    const prev = bars[n - 2];
    const prevYin = prev.close < prev.open;
    if (!prevYin) return null;
    if (!(last.close > prev.open && last.close > board.close)) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 25, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'reversal',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `断板反包·首板@${board.date}·回撤${(drawdown * 100).toFixed(1)}%·站MA20`,
      extra: {
        boardDate: board.date,
        boardClose: board.close,
        boardOpen: board.open,
        gap,
        drawdown,
        ma20,
      },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 25 }));
  }
}
