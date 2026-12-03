import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { BacktestExitDecision, BacktestExitRule } from '../src/shared/types/backtest';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import {
  countLimitUpStrict,
  isLimitUpStrict,
  isOneWordLimitUpStrict,
  limitUpRatio,
} from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * B 组 · 首板回调（FirstBoardPullback）—— v0.9.68 按任务书重构买卖闭环。
 *
 * ## 买入（信号日 T 收盘后判定，T+1 开盘成交）
 *  1. 首板后 1~5 个交易日内（gap∈[1,5]）；首板＝真涨停、非一字、前 5 日仅此一板；
 *  2. 当日成交量 < 首板当日成交量 × 60%（★ 主子指定口径，不再用「前 5 日均量」）；
 *  3. 首板次日至信号日全程最低价不破首板开盘价；
 *  4. 当日收阳线（close > open）。
 *
 * ## 卖出（策略级 exitRule，全部以 T-1 收盘信息决策、T 开盘成交）
 *  1. 收盘跌破首板开盘价 → 无条件止损（优先级最高）；
 *  2. 浮盈达到 5%（最高价 ≥ 买入价 × 1.05）→ 走；
 *  3. 买入后每一交易日若未能继续涨停 → 走。
 *
 * ★ 时间诚实：ctx.bars 已被回测引擎严格截断到成交日前一日，绝不读当日 K 线做当日开盘决策。
 *
 * ## v0.9.73 顶层择时门禁（A 阶段）
 *   沪深300 收盘站上 MA20 才允许开仓；数据不足/拿不到指数一律 null = 不放行（fail-closed）。
 *   判定只用截至信号日 T 收盘的指数点位，不读未来 K 线；门禁只做否决，不产生买入信号。
 *   `indexGateEnabled=0` 仅供**开关对照**使用，不能作为默认实盘口径。
 *
 * ★ 不接真实资金；默认关断，只有样本外回测达标才由配置显式启用；不构成投资建议。
 */

/** 顶层择时门禁类型：null = 不知道 = 不放行 */
export type FirstBoardIndexGate = (date: string) => boolean | null;

/** 浮盈止盈阈值（相对买入价） */
export const FIRST_BOARD_TAKE_PROFIT = 0.05;
/** 兼容旧导入名；v0.9.68 起语义 = 浮盈止盈阈值 */
export const NEXT_HIGH_GAIN_MIN = FIRST_BOARD_TAKE_PROFIT;
/** 兼容旧导入名：旧 MA5 止损容差已移除，恒 0，任何新代码不应再使用 */
export const BELOW_MA5_TOL = 0;

/**
 * 从已截断的 bars 里反查「买入日之前最近的首板开盘价」。
 * 只在 exitRule 里使用：ctx.bars 已排除当日，所以这里的一切都是 T-1 及以前的事实。
 */
function boardOpenBefore(
  bars: readonly DailyBar[],
  code: string,
  name: string,
  entryDate: string,
): number | null {
  let end = -1;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i]!.date < entryDate) { end = i; break; }
  }
  if (end < 0) return null;
  const ratioOf = (b: DailyBar) => limitUpRatio(code, name, b.date);
  for (let i = end; i >= Math.max(0, end - 12); i--) {
    const b = bars[i]!;
    if (!isLimitUpStrict(b, ratioOf(b))) continue;
    if (isOneWordLimitUpStrict(b, ratioOf(b))) continue;
    if (countLimitUpStrict(bars as DailyBar[], i - 4, i, ratioOf) !== 1) continue;
    return b.open;
  }
  return null;
}

/**
 * 策略级卖出规则（v0.9.68 重写）。
 * 返回 priceMode='open'：T-1 收盘后判定、T 开盘成交，实盘可复现。
 */
export const firstBoardExitRule: BacktestExitRule = (
  ctx: Parameters<BacktestExitRule>[0],
): BacktestExitDecision | null => {
  const bars = ctx.bars;
  if (bars.length === 0) return null;
  const last = bars[bars.length - 1]!;

  // ① 无条件止损：收盘跌破首板开盘价。
  const boardOpen = boardOpenBefore(bars, ctx.code, ctx.name, ctx.entryDate);
  if (boardOpen !== null && last.close < boardOpen) {
    return { exit: true, priceMode: 'open', detail: 'belowBoardOpenStop' };
  }

  // ② 浮盈 5% 即走：以 T-1 最高价是否触及成本 × 1.05 判定。
  if (last.high >= ctx.entryPrice * (1 + FIRST_BOARD_TAKE_PROFIT)) {
    return { exit: true, priceMode: 'open', detail: 'takeProfit5' };
  }

  // ③ 未能继续涨停：T-1 不是涨停 → T 开盘走。涨停则继续持有。
  const limitUp = isLimitUpStrict(last, limitUpRatio(ctx.code, ctx.name, last.date));
  if (!limitUp) return { exit: true, priceMode: 'open', detail: 'noFollowThroughLimitUp' };
  return null;
};

export class FirstBoardPullback extends StrategyBase {
  readonly id = 'firstBoardPullback' as const;
  protected readonly defaultEnabled = false;

  readonly meta: StrategyMeta = {
    id: 'firstBoardPullback',
    name: '首板回调',
    type: 'reversal',
    description:
      '首板后 1-5 日内成交量缩至首板当日 60% 以下、全程不破首板开盘价且当日收阳时买入；'
      + '跌破首板开盘价 / 浮盈 5% / 次日未续涨停卖出。默认禁用，不构成投资建议。',
    defaultParams: {
      limitPct: 0, // 0=按板块/日期自动判定涨停幅度（ST/主板/创业科创/北交所）
      lookback: 5, // 首板前 N 日仅此一板
      minGap: 1, // v0.9.68：首板后最早 1 个交易日（任务书 1-5 日）
      maxGap: 5, // 最晚 5 个交易日
      boardVolRatio: 0.60, // v0.9.68：缩量 = 当日量 < 首板当日量 × 0.60
      indexGateEnabled: 1, // v0.9.73：沪深300 MA20 顶层门禁；0 仅供开关对照
    },
    paramSchema: [
      { key: 'limitPct', label: '涨停幅度阈值(%)', type: 'number', default: 0, min: 0, max: 0.3, step: 0.005, display: 'percent', help: '0＝按板块与日期自动判定（ST 5%/10%、主板 10%、创业科创 20%、北交所 30%），推荐保持 0。' },
      { key: 'lookback', label: '首板观察窗口(日)', type: 'number', default: 5, min: 3, max: 10, step: 1, help: '首板当日往前数 lookback 根 K 线内必须恰好只有 1 个涨停，排除连板后的高位回调。' },
      { key: 'minGap', label: '最早回调日(日)', type: 'number', default: 1, min: 1, max: 5, step: 1, help: '首板后至少间隔多少个交易日才允许买入。任务书口径 1-5 日。' },
      { key: 'maxGap', label: '最晚回调日(日)', type: 'number', default: 5, min: 2, max: 10, step: 1, help: '首板后超过该交易日数不再视为回调机会。任务书口径 1-5 日。' },
      { key: 'boardVolRatio', label: '缩量上限(相对首板量)', type: 'number', default: 0.60, min: 0.2, max: 0.9, step: 0.05, help: '当日成交量须 < 首板当日成交量 × 该比例；主子指定 0.60（60%），不得为回测好看放宽。' },
      { key: 'indexGateEnabled', label: '沪深300择时门禁', type: 'number', default: 1, min: 0, max: 1, step: 1, help: '1＝沪深300收盘站上MA20才允许开仓（数据不足即空仓）；0＝关闭门禁，仅用于开关对照，不作为实盘口径。' },
    ],
  };

  /**
   * v0.9.73：默认 fail-closed —— 未注入真实指数序列时永远不放行。
   * 注入点必须同时覆盖主进程兜底、Worker 与回测脚本，否则会出现「同一策略两条链路两套结果」。
   */
  private indexGate: FirstBoardIndexGate = () => null;

  setIndexGate(gate: FirstBoardIndexGate | null): void {
    this.indexGate = gate ?? (() => null);
  }

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const limitPctParam = p('limitPct', 0);
    const ratioOf = (b: DailyBar) =>
      limitPctParam > 0 ? limitPctParam : limitUpRatio(meta.code, meta.name, b.date);
    const lookback = Math.max(2, Math.floor(p('lookback', 5)));
    const minGap = Math.max(1, Math.floor(p('minGap', 1)));
    const maxGap = Math.floor(p('maxGap', 5));
    const boardVolRatio = p('boardVolRatio', 0.60);

    const n = bars.length;
    if (n < 60) return null;
    const last = bars[n - 1]!;

    // 0) v0.9.73 顶层择时门禁：null/false 一律不开仓，优先于所有个股形态判定。
    //    只传 last.date（T 收盘），makeIndexGate 内部严格 date<=asOf，无未来函数。
    if (p('indexGateEnabled', 1) === 1 && this.indexGate(last.date) !== true) return null;

    // 1) 找窗口内最近的首板：真涨停、非一字、前 lookback 日仅此一板。
    //    循环从 n-1-minGap 起，gap<minGap 或 gap>maxGap 的首板天然被排除。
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

    // 3) 缩量：相对「首板当日量」，不是前 5 日均量（v0.9.68 任务书口径）。
    if (!(board.volume > 0)) return null;
    const volRatio = last.volume / board.volume;
    if (!(volRatio < boardVolRatio)) return null;

    // 4) 当日收阳线（v0.9.68 新增：确认回调结束而不是继续下跌）。
    if (!(last.close > last.open)) return null;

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
      reason: `首板回调·首板@${board.date}·量比(对首板)${volRatio.toFixed(2)}·守首板开盘¥${board.open.toFixed(2)}·收阳`,
      extra: {
        boardDate: board.date,
        boardOpen: board.open,
        boardClose: board.close,
        boardVolume: board.volume,
        gap,
        volRatio,
        boardVolRatio,
        bullishCandle: 1,
      },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 25 }));
  }
}
