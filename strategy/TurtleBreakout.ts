import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import {
  AMOUNT_GUARD_WINDOW,
  isAmountReliable,
  recordAmountGuardRejection,
} from './amountGuard';
import { highest, pctChange } from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 策略 D：海龟突破（TurtleBreakout）
 * 20 日新高 + 成交额过亿 + 阳线防诱多；评分用统一 7 因子形态完备度（v0.9.35，不再直接映射涨幅）。
 * 参考 Sequoia-X 的突破思路。
 */
export class TurtleBreakout extends StrategyBase {
  readonly id = 'turtleBreakout' as const;
  readonly meta: StrategyMeta = {
    id: 'turtleBreakout',
    name: '海龟突破',
    type: 'breakout',
    description: '20 日新高 + 成交额过亿 + 阳线防诱多，按统一形态完备度评分排序（非收益预测）。',
    defaultParams: {
      breakoutDays: 20,
      minAmount: 1e8,
      bodyMin: 0.03,
      holdDays: 12,
      adxFilter: 25,
      // 移动止盈（数据占位）：跌破 trailClearMa 清仓
      trailClearMa: 20,
    },
    paramSchema: [
      { key: 'breakoutDays', label: '突破周期(日)', type: 'number', default: 20, min: 10, max: 60, step: 1, help: '今日最高价须 ≥ 前 breakoutDays 日最高价，默认 20≈一月新高；周期越长突破越稀有。' },
      { key: 'minAmount', label: '最小成交额(亿元)', type: 'number', default: 1e8, min: 5e7, max: 5e8, step: 1e7, display: 'yi', help: '今日成交额门槛，默认 1 亿元；用于过滤流动性不足的小票。单位是亿元，存储仍为元。' },
      { key: 'bodyMin', label: '阳线实体最小(%)', type: 'number', default: 0.03, min: 0.003, max: 0.05, step: 0.001, display: 'percent', help: '(收盘-开盘)/开盘 须大于该值且为阳线，默认 3%；防「高开低走但收新高」的诱多形态。' },
      { key: 'holdDays', label: '最长持仓(日)', type: 'number', default: 12, min: 1, max: 30, step: 1, effective: false, help: '数据占位：持仓天数由回测页控制，本项不参与选股。' },
      { key: 'adxFilter', label: 'ADX 过滤阈值', type: 'number', default: 25, min: 15, max: 50, step: 1, effective: false, help: '数据占位：本策略没有实现 ADX 过滤，调整无效。' },
      { key: 'trailClearMa', label: '清仓MA', type: 'number', default: 20, min: 10, max: 120, step: 1, effective: false, help: '数据占位：卖出逻辑未实现，本项不参与选股。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const bd = p('breakoutDays', 20);
    const minAmt = p('minAmount', 1e8);
    const bodyMin = p('bodyMin', 0.01);
    const n = bars.length;
    if (n < bd + 1) return null;
    const last = bars[n - 1];

    // 数据管道改造 2 · 策略强制风控：成交额门槛必须建立在真实 amount 之上。
    // 库里 amount=0 = 源未提供；窗口内任一根 0/NaN/Infinity 都不可信，直接剔除。
    // 注意：这里先于 minAmount 判定 —— 否则缺少真值时「< 1 亿」会把「无数据」
    // 误当成「流动性不足」，两者在审计上必须可区分。
    if (!isAmountReliable(bars, AMOUNT_GUARD_WINDOW)) {
      recordAmountGuardRejection({
        strategyId: this.id,
        code: meta.code,
        date: last.date,
        reason: 'amountUnreliable',
        extra: { window: AMOUNT_GUARD_WINDOW, checkedBars: Math.min(AMOUNT_GUARD_WINDOW, n) },
      });
      return null;
    }

    // 20 日新高：今日最高 ≥ 前 bd 日最高（不含今日）
    const highs = bars.map((b) => b.high);
    const hh = highest(highs, bd);
    const priorHigh = hh[n - 2];
    if (priorHigh === null || last.high < priorHigh) return null;

    if (last.amount < minAmt) return null;
    const body = (last.close - last.open) / last.open;
    if (!(last.close > last.open && body > bodyMin)) return null; // 阳线防诱多

    const pct = pctChange(last.close, last.preClose);
    // v0.9.35 评分量纲统一：7 因子形态完备度，不再用涨幅×200（涨幅大≠形态好，且量纲与他策略不一致）
    const breakdown = computeBreakdown(bars, { patternBonus: 20, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'breakout',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `海龟突破·${bd}日新高·成交额${(last.amount / 1e8).toFixed(2)}亿·涨幅${(pct * 100).toFixed(1)}%`,
      extra: { priorHigh, amount: last.amount, pct },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    // v0.9.35：形态完备度，非涨幅映射、非收益预测
    return weightedScore(computeBreakdown(bars, { patternBonus: 20 }));
  }
}
