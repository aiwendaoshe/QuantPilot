import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import { maSeries, lastDefined } from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/**
 * v0.9.53 阶段一 · 实验策略：横截面短期反转（ShortTermReversal）
 *
 * ★ 为什么选它：阶段零审计报告优先级 2 —— 现有七策略全是「价格形态/均线/涨跌停事件」
 *   驱动的趋势/反包簇，横截面短期反转方向与趋势簇相反，预期低相关甚至负相关。
 *   （优先级 1「行业轮动/板块相对强弱」因生产库数据不支持被排除：sectors.change_pct
 *   只有一个时间戳=当日快照，stocks.industry 覆盖为 0，sector_members 是当前成分快照。
 *    拿它们回测历史=未来函数/幸存者偏差，正是 v0.9.46~48 修掉的问题。）
 *
 * ★ 数据口径：只用单只股票截至决策日的日 K（barsUpTo），零外部板块/财报依赖，
 *   与所有生产路径（Worker 选股 / 主进程兜底 / 回测 / 个股详情）接口完全一致，
 *   不需要任何调度分支改动 —— 这正是路由层「新增策略只注册元信息」的验证点。
 *
 * ★ 判定（全部为已发生数据，无未来函数）：
 *   ① 过去 lookback 个交易日累计跌幅 ≥ maxDropPct（如 ≤ -15%）——超跌；
 *   ② 今日收阳（close > open）——日内止跌企稳；
 *   ③ 今日非跌停（close > preClose×(1-9.5%)）——排除仍在跌停板上买不到的情形；
 *   ④ 收盘价站上 MA5——短线转强确认。
 *
 * ⚠️ 本策略**默认禁用**（不在任何预设里，registry 注册后由 config.enabled=false 关断）。
 *    它是「低相关收益来源候选」，不是已验证可盈利策略。是否启用必须先看阶段一
 *    相关矩阵与逐年回测实测，不得凭因子直觉上线。不构成投资建议。
 */
export class ShortTermReversal extends StrategyBase {
  readonly id = 'shortTermReversal' as const;
  // 老用户升级后本策略不在 store.configs 里，必须默认关断，绝不未经实测就启用
  protected readonly defaultEnabled: boolean = false;
  readonly meta: StrategyMeta = {
    id: 'shortTermReversal',
    name: '短期反转',
    type: 'reversal',
    description: '实验策略（默认禁用）：过去 N 日超跌 + 当日收阳企稳 + 站上 MA5 的短期反转候选。方向与趋势簇相反，须经相关矩阵实测后才可启用。',
    defaultParams: {
      lookback: 20,
      maxDropPct: -0.15,
      maShort: 5,
      limitDownGuard: 0.095,
    },
    paramSchema: [
      { key: 'lookback', label: '回看交易日', type: 'number', default: 20, min: 5, max: 60, step: 1, help: '累计跌幅的计算窗口（交易日）。默认 20≈一月；过小噪声大，过大反转信号稀疏。' },
      { key: 'maxDropPct', label: '最小累计跌幅', type: 'number', default: -0.15, min: -0.6, max: -0.02, step: 0.01, help: '过去 lookback 日累计跌幅需 ≤ 该负值才视为超跌。默认 -0.15（-15%），经验阈值非最优解。' },
      { key: 'maShort', label: '企稳确认均线', type: 'number', default: 5, min: 3, max: 20, step: 1, help: '收盘价须站上该均线才确认短线转强。默认 5 日。' },
      { key: 'limitDownGuard', label: '跌停保护', type: 'number', default: 0.095, min: 0.01, max: 0.2, step: 0.005, help: '今日收盘较昨收跌幅达该比例视为仍在跌停板附近，不建仓（买不到/流动性枯竭）。默认 0.095（9.5%）。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const lookback = Math.round(p('lookback', 20));
    const maShort = Math.round(p('maShort', 5));
    if (bars.length < Math.max(lookback, maShort) + 1) return null;

    const last = bars[bars.length - 1]!;
    const base = bars[bars.length - 1 - lookback]!;
    // ① 过去 lookback 日累计跌幅（基于已发生的收盘价，无未来函数）
    const cumRet = base.close > 0 ? last.close / base.close - 1 : 0;
    const maxDrop = p('maxDropPct', -0.15);
    if (!(cumRet <= maxDrop)) return null;

    // ② 今日收阳：日内止跌企稳
    if (!(last.close > last.open)) return null;

    // ③ 跌停保护：仍在跌停板附近不建仓（承接 v0.9.44 退市/流动性口径）
    const downPct = last.preClose > 0 ? last.close / last.preClose - 1 : 0;
    if (downPct <= -Math.abs(p('limitDownGuard', 0.095))) return null;

    // ④ 站上 MA5：短线转强确认
    const ma5 = lastDefined(maSeries(bars, maShort));
    if (ma5 === null || !(last.close > ma5)) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 15, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'reversal',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `超跌反转·${lookback}日${(cumRet * 100).toFixed(1)}%·收阳站上MA${maShort}`,
      extra: { cumRet, maShort: ma5, downPct },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 15 }));
  }
}
