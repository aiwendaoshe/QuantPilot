import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import { maSeries, lastDefined, slopeUp, volumeRatio } from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 阶段一验证策略：均线多头 + 量能确认（Strategy A 的简化版）。
 * 条件：MA5>MA10>MA20>MA60 且全部向上，量能 ≥ volMult×MA5量，收盘价站上 MA20。
 */
export class MaBullish extends StrategyBase {
  readonly id = 'maBullish' as const;
  readonly meta: StrategyMeta = {
    id: 'maBullish',
    name: '均线多头',
    type: 'trend',
    description: 'MA5>MA10>MA20>MA60 多头排列且均线向上，量能确认，收盘价站上 MA20。',
    defaultParams: {
      maShort: 5,
      maMid: 10,
      maLong: 20,
      maXL: 60,
      volMult: 1.5,
      holdDays: 15,
      // 移动止盈（数据占位，出场逻辑后续实现）：收盘跌破 trailHalfMa 减半仓，跌破 trailClearMa 清仓
      trailHalfMa: 10,
      trailClearMa: 20,
    },
    paramSchema: [
      { key: 'maShort', label: '短期均线', type: 'number', default: 5, min: 3, max: 20, step: 1, help: 'SMA 交易日数，多头排列最快线。默认 5＝一周，短线常用口径；调大信号更迟钝但假信号更少。' },
      { key: 'maMid', label: '中期均线', type: 'number', default: 10, min: 5, max: 30, step: 1, help: 'SMA 交易日数，默认 10≈两周。须严格大于短期均线，否则多头排列无法成立。' },
      { key: 'maLong', label: '长期均线', type: 'number', default: 20, min: 10, max: 60, step: 1, help: 'SMA 交易日数，默认 20≈一月；同时用作「收盘价站上 MA20」的确认线与样本门槛。' },
      { key: 'maXL', label: '超长均线', type: 'number', default: 60, min: 30, max: 120, step: 1, help: 'SMA 交易日数，默认 60≈一季；K 线不足 maXL+1 根直接不出信号，防均线未成形误判。' },
      { key: 'volMult', label: '量能倍数(倍)', type: 'number', default: 1.5, min: 1, max: 3, step: 0.1, help: '今日成交量 ÷ 前 5 日均量（不含当日），≥ 该值才确认放量。全策略统一口径 1.5，来自常见放量经验值，非最优解。' },
      { key: 'holdDays', label: '最长持仓(日)', type: 'number', default: 15, min: 1, max: 30, step: 1, effective: false, help: '数据占位：持仓天数实际由回测页参数控制，本项不参与选股，调整无效。' },
      { key: 'trailHalfMa', label: '止盈减半仓MA', type: 'number', default: 10, min: 5, max: 60, step: 1, effective: false, help: '数据占位：卖出/移动止盈逻辑尚未实现，本项不参与选股，调整无效。' },
      { key: 'trailClearMa', label: '清仓MA', type: 'number', default: 20, min: 10, max: 120, step: 1, effective: false, help: '数据占位：卖出/移动止盈逻辑尚未实现，本项不参与选股，调整无效。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    if (bars.length < this.getParam<number>('maXL', 60) + 1) return null;
    const p = (k: string, f: number) => this.getParam<number>(k, f);

    const maS = maSeries(bars, p('maShort', 5));
    const maM = maSeries(bars, p('maMid', 10));
    const maL = maSeries(bars, p('maLong', 20));
    const maX = maSeries(bars, p('maXL', 60));
    const s = lastDefined(maS);
    const m = lastDefined(maM);
    const l = lastDefined(maL);
    const x = lastDefined(maX);
    if (s === null || m === null || l === null || x === null) return null;

    const bull = s > m && m > l && l > x;
    const upCount =
      Number(slopeUp(maS)) + Number(slopeUp(maM)) + Number(slopeUp(maL)) + Number(slopeUp(maX));

    // v0.9.35 口径统一：与 TrendFollower / MaVolume / 7因子评分一致，分母为前 5 日均量（不含当日）
    const last = bars[bars.length - 1];
    const volRatio = volumeRatio(bars, 5);
    const volOk = volRatio >= p('volMult', 1.5);
    const priceOk = last.close > l;

    if (!(bull && volOk && priceOk)) return null;

    // v0.9.35 评分量纲统一：与其余 6 个策略一致走 7 因子加权，消除手写加分造成的量纲混用
    // breakdown 只算一次，score 与雷达图共用同一份，避免两处口径漂移
    const breakdown = computeBreakdown(bars, { patternBonus: 15, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'trend',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `均线多头(${upCount}/4向上)·量比${volRatio.toFixed(2)}·站上MA${p('maLong', 20)}`,
      extra: { ma5: s, ma20: l, ma60: x, volRatio, upCount },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    // v0.9.35：评分是「技术形态完备度」而非收益预测，七个策略统一为同一个 7 因子量纲
    return weightedScore(computeBreakdown(bars, { patternBonus: 15 }));
  }
}
