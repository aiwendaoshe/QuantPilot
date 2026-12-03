import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import {
  AMOUNT_GUARD_WINDOW,
  isAmountReliable,
  recordAmountGuardRejection,
} from './amountGuard';
import { maSeries, lastDefined, slopeUp, volumeRatio } from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * 策略 E：均线放量突破（MaVolume）
 * 均线多头排列且全部向上 + 成交量突破 5 日均量 1.5 倍 + 收盘价站上 MA20。
 * （策略 A 的简化动量版，去掉 DMI/多周期，强调量能爆发）
 */
export class MaVolume extends StrategyBase {
  readonly id = 'maVolume' as const;
  readonly meta: StrategyMeta = {
    id: 'maVolume',
    name: '均线放量突破',
    type: 'trend',
    description: '与「均线多头」同源（判定逐字等价，阶段零审计 r=1.0000，delta 仅为文案/无效占位参数）。本条目保留仅为兼容既有配置与 UI 下拉，统计口径已按 1 个独立策略计入。原始描述：均线多头排列且全部向上，成交量突破 5 日均量 1.5 倍，收盘价站上 MA20。',
    // v0.9.53 阶段一去重：仅声明同源，不改判定 —— 改判定会动历史回测数值与六项作弊检测锚点
    aliasOf: 'maBullish',
    defaultParams: {
      maShort: 5,
      maMid: 10,
      maLong: 20,
      maXL: 60,
      volMult: 1.5,
      holdDays: 16,
      // 移动止盈（数据占位，出场逻辑后续实现）：收盘跌破 trailHalfMa 减半仓，跌破 trailClearMa 清仓
      trailHalfMa: 10,
      trailClearMa: 20,
    },
    paramSchema: [
      { key: 'maShort', label: '短期均线', type: 'number', default: 5, min: 3, max: 20, step: 1, help: 'SMA 交易日数，默认 5＝一周；须严格小于中期均线，否则多头排列不成立。' },
      { key: 'maMid', label: '中期均线', type: 'number', default: 10, min: 5, max: 30, step: 1, help: 'SMA 交易日数，默认 10≈两周，位于短期与长期均线之间。' },
      { key: 'maLong', label: '长期均线', type: 'number', default: 20, min: 10, max: 60, step: 1, help: 'SMA 交易日数，默认 20≈一月；同时要求收盘价站上该线。' },
      { key: 'maXL', label: '超长均线', type: 'number', default: 60, min: 30, max: 120, step: 1, help: 'SMA 交易日数，默认 60≈一季；K 线不足 maXL+1 根不出信号。' },
      { key: 'volMult', label: '量能倍数(倍)', type: 'number', default: 1.5, min: 1, max: 3, step: 0.1, help: '今日成交量 ÷ 前 5 日均量（不含当日），≥ 该值才算放量突破。全策略统一口径 1.5，经验阈值而非最优解。' },
      { key: 'holdDays', label: '最长持仓(日)', type: 'number', default: 16, min: 1, max: 30, step: 1, effective: false, help: '数据占位：持仓天数由回测页控制，本项不参与选股。' },
      { key: 'trailHalfMa', label: '止盈减半仓MA', type: 'number', default: 10, min: 5, max: 60, step: 1, effective: false, help: '数据占位：卖出逻辑未实现，本项不参与选股。' },
      { key: 'trailClearMa', label: '清仓MA', type: 'number', default: 20, min: 10, max: 120, step: 1, effective: false, help: '数据占位：卖出逻辑未实现，本项不参与选股。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const n = bars.length;
    if (n < p('maXL', 60) + 1) return null;
    const last = bars[n - 1];

    // 数据管道改造 2 · 策略强制风控：本策略的放量轴用的是 volume（见下方 volumeRatio），
    // 并不直接读 amount；但按风控要求，amount 仍必须可信才允许出信号 ——
    // amount 缺失（库里写 0）往往意味着整段日 K 来自不返回成交额的源，
    // 此时量比再漂亮也不能当作可靠的流动性证据。任一窗口内 amount 非正/非有限即剔除。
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
    const up =
      Number(slopeUp(maS)) +
      Number(slopeUp(maM)) +
      Number(slopeUp(maL)) +
      Number(slopeUp(maX));
    // v0.9.35 口径统一：分母为前 5 日均量（不含当日），与 TrendFollower / 7因子评分一致
    const volRatio = volumeRatio(bars, 5);
    if (!(bull && volRatio >= p('volMult', 1.5) && last.close > l)) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 15, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'trend',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `均线放量突破·MA多头${up}/4·量比${volRatio.toFixed(2)}`,
      extra: { ma20: l, volRatio, up },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 15 }));
  }
}
