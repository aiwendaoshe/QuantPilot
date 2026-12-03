import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { BacktestExitDecision, BacktestExitRule } from '../src/shared/types/backtest';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import {
  countLimitUpStrict,
  isLimitUpStrict,
  isOneWordLimitUpStrict,
  lastDefined,
  limitUpRatio,
  maSeries,
} from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 实验策略 C：首板回调（FirstBoardPullback）
 *
 * 与「断板反包」的区别：本策略不等反包阳线，而是在首板后 2-5 个交易日里等
 * **缩量回踩 MA5** 且 **守住首板开盘价** 的企稳 K 线；它是对 export-rank-dataset
 * 里 `first_board` 特征列的策略化升级（从打分列升级为独立可开关的策略）。
 *
 * ★ 三条硬边界：
 *  1. 本策略**不接真实资金**，只做离线/纸面研究与信号生成；
 *  2. `defaultEnabled = false`，老用户升级不会被静默启用，也不进入任何预设；
 *  3. 所有规则均为经验参数、未经样本外检验，**不构成投资建议**。
 *
 * 最小持仓周期由回测引擎（BacktestOptions.minHoldDays）统一约束，本模块只实现
 * 出场规则本身，不重复实现 T+1 / 涨跌停 / 最小周期的撮合约束。
 */

/** 冲高止盈：当日最高价相对买入成本的涨幅下限（4%） */
export const NEXT_HIGH_GAIN_MIN = 0.04;
/** MA5 止损：收盘价低于 MA5×(1-该容差) 即止损 */
export const BELOW_MA5_TOL = 0;

/**
 * 策略级卖出规则（v0.9.63 钩子）。
 *
 * ★ 时间口径（回测诚实性）：ctx.bars 已由回测引擎严格截断到 **T-1**（不含当日 bar），
 *   因此 `last` 是「上一交易日」的 K 线。语义是：T-1 收盘后依据已发生的数据做决策，
 *   T 日开盘价成交 —— 零未来函数、可实盘复现。
 *   ★ 绝不读取当日 high/close 再按当日 open 成交（那是拿收盘后信息决定开盘卖出）。
 * 返回 priceMode='open'；不返回 close 口径，避免不可实盘复现的成交价。
 * ① 上一交易日冲高但未封涨停 → 次日开盘即走：detail='nextHighNoLimit'；
 * ② 上一交易日收盘跌破 MA5 → 次日开盘止损：detail='belowMa5'。
 */
export const firstBoardExitRule: BacktestExitRule = (
  ctx: Parameters<BacktestExitRule>[0],
): BacktestExitDecision | null => {
  const bars = ctx.bars;
  if (bars.length === 0) return null;
  const last = bars[bars.length - 1]!;

  // ① T-1 冲高：最高价明显高于成本，且 T-1 并未封住涨停（封板则继续持有）。
  const limitUp = isLimitUpStrict(last, limitUpRatio(ctx.code, ctx.name, last.date));
  if (!limitUp && last.high >= ctx.entryPrice * (1 + NEXT_HIGH_GAIN_MIN)) {
    return { exit: true, priceMode: 'open', detail: 'nextHighNoLimit' };
  }

  // ② T-1 收盘跌破 MA5 即止损（成交价仍为 T 日开盘价，由回测引擎撮合）。
  const ma5 = lastDefined(maSeries([...bars], 5));
  if (ma5 === null || !(ma5 > 0)) return null;
  if (last.close < ma5 * (1 - BELOW_MA5_TOL)) {
    return { exit: true, priceMode: 'open', detail: 'belowMa5' };
  }
  return null;
};

export class FirstBoardPullback extends StrategyBase {
  readonly id = 'firstBoardPullback' as const;
  protected readonly defaultEnabled = false;

  readonly meta: StrategyMeta = {
    id: 'firstBoardPullback',
    name: '首板回调(实验)',
    type: 'reversal',
    description:
      '首板后 2-5 日内缩量回踩 MA5、守住首板开盘价时企稳买入；默认禁用，不构成投资建议。',
    defaultParams: {
      limitPct: 0, // 0=按板块/日期自动判定涨停幅度（ST/主板/创业科创/北交所）
      lookback: 5, // 首板前 N 日仅此一板
      minGap: 2, // 首板后最少间隔交易日
      maxGap: 5, // 首板后最多间隔交易日
      maPeriod: 5, // 回踩均线周期（MA5）
      volWindow: 5, // 「前 N 日均量」的窗口（不含当日）
      volShrinkRatio: 1, // 当日量 ÷ 前 N 日均量 < 该值才算缩量
      touchTol: 0.015, // 最低价距 MA5 的容忍偏差
      closeTol: 0.02, // 收盘价距 MA5 的容忍偏差（企稳）
    },
    paramSchema: [
      { key: 'limitPct', label: '涨停幅度阈值(%)', type: 'number', default: 0, min: 0, max: 0.3, step: 0.005, display: 'percent', help: '0＝按板块与日期自动判定（ST 5%/10%、主板 10%、创业科创 20%、北交所 30%），推荐保持 0。' },
      { key: 'lookback', label: '首板观察窗口(日)', type: 'number', default: 5, min: 3, max: 10, step: 1, help: '首板当日往前数 lookback 根 K 线内必须恰好只有 1 个涨停，排除连板后的高位回调。' },
      { key: 'minGap', label: '最早回调日(日)', type: 'number', default: 2, min: 1, max: 5, step: 1, help: '首板后至少间隔多少个交易日才允许买入。' },
      { key: 'maxGap', label: '最晚回调日(日)', type: 'number', default: 5, min: 2, max: 10, step: 1, help: '首板后超过该交易日数不再视为回调机会。' },
      { key: 'maPeriod', label: '回踩均线周期(日)', type: 'number', default: 5, min: 3, max: 10, step: 1, help: '回踩目标均线，默认 MA5。' },
      { key: 'volWindow', label: '均量窗口(日)', type: 'number', default: 5, min: 3, max: 10, step: 1, help: '缩量判定基准为「当日之前的 N 日均量」，不含当日。' },
      { key: 'volShrinkRatio', label: '缩量上限(倍)', type: 'number', default: 1, min: 0.3, max: 1.5, step: 0.05, help: '当日成交量 ÷ 前 N 日均量 必须小于该值；1＝严格缩量。' },
      { key: 'touchTol', label: '触线容忍(%)', type: 'number', default: 0.015, min: 0, max: 0.05, step: 0.005, display: 'percent', help: '最低价与均线的相对偏差容忍度，触及或接近即算回踩。' },
      { key: 'closeTol', label: '企稳容忍(%)', type: 'number', default: 0.02, min: 0, max: 0.06, step: 0.005, display: 'percent', help: '收盘价与均线的相对偏差容忍度；超出说明跌破或远离均线，不算企稳。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const limitPctParam = p('limitPct', 0);
    const ratioOf = (b: DailyBar) =>
      limitPctParam > 0 ? limitPctParam : limitUpRatio(meta.code, meta.name, b.date);
    const lookback = Math.max(2, Math.floor(p('lookback', 5)));
    const minGap = Math.max(1, Math.floor(p('minGap', 2)));
    const maxGap = Math.floor(p('maxGap', 5));
    const maPeriod = Math.max(2, Math.floor(p('maPeriod', 5)));
    const volWindow = Math.max(2, Math.floor(p('volWindow', 5)));
    const volShrinkRatio = p('volShrinkRatio', 1);
    const touchTol = p('touchTol', 0.015);
    const closeTol = p('closeTol', 0.02);

    const n = bars.length;
    if (n < 60) return null;
    const last = bars[n - 1]!;

    // 1) 找窗口内最近的首板：真涨停、非一字、前 lookback 日仅此一板。
    //    循环从 n-1-minGap 起，gap=1 或 gap>maxGap 的首板天然被排除。
    let boardIdx = -1;
    for (let i = n - 1 - minGap; i >= Math.max(1, n - 1 - maxGap); i--) {
      const b = bars[i]!;
      if (!isLimitUpStrict(b, ratioOf(b))) continue;
      if (isOneWordLimitUpStrict(b, ratioOf(b))) continue;
      if (countLimitUpStrict(bars, i - (lookback - 1), i, ratioOf) !== 1) continue;
      boardIdx = i;
      break;
    }
    if (boardIdx < 0) return null;
    const gap = n - 1 - boardIdx;
    const board = bars[boardIdx]!;

    // 2) 回调全程不破首板开盘价（不是只看信号日）。
    for (let i = boardIdx + 1; i < n; i++) {
      if (bars[i]!.low < board.open) return null;
    }

    // 3) 缩量：当日量 < 前 volWindow 日均量（不含当日）。
    if (n - 1 - volWindow < 0) return null;
    let volSum = 0;
    for (let i = n - 1 - volWindow; i < n - 1; i++) volSum += bars[i]!.volume;
    const avgVol = volSum / volWindow;
    if (!(avgVol > 0)) return null;
    const volRatio = last.volume / avgVol;
    if (!(volRatio < volShrinkRatio)) return null;

    // 4) 回踩 MA5：最低价触及/接近均线，收盘企稳在均线附近（不过度深跌/远离）。
    const maArr = maSeries([...bars], maPeriod);
    const maAt = maArr[n - 1];
    if (maAt === null || !(maAt > 0)) return null;
    const lowDev = Math.abs(last.low - maAt) / maAt;
    const closeDev = Math.abs(last.close - maAt) / maAt;
    if (!(last.low <= maAt * (1 + touchTol)) || lowDev > touchTol) return null;
    if (closeDev > closeTol) return null;

    const breakdown = computeBreakdown(bars, {
      patternBonus: 25,
      sectorChangePct: meta.sectorChangePct,
    });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'reversal',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `首板回调·首板@${board.date}·缩量回踩MA${maPeriod}·守首板开盘价`,
      extra: {
        boardDate: board.date,
        boardOpen: board.open,
        boardClose: board.close,
        gap,
        ma5: maAt,
        volRatio,
        lowDev,
        closeDev,
      },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 25 }));
  }
}
