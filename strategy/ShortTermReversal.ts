import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type { Signal } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { StrategyBase } from './StrategyBase';
import { maSeries, lastDefined, volumeRatio } from './indicators';
import { isAmountReliable, recordAmountGuardRejection } from './amountGuard';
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
 *   ⑤ 放量阳线（修复2）：买入当日成交量 > 前 5 日均量（不含当日）× volMult（默认 1.5），
 *      用 indicators.volumeRatio(bars,5) 判定 —— 无量反抽最容易接飞刀，必须放量确认。
 *   ⑥ 成交额可信 + 流动性达标（修复2）：先 isAmountReliable(bars, amountWindow) 确认窗口内
 *      每根 amount 都是真值（>0 且有限），再要求 last.amount ≥ minAmount（默认 1 亿元）。
 *   ⑦ 底分型确认（v0.9.68）：今日最高价 > 昨日最高价 且 今日收盘价 > 昨日开盘价。
 *      ★ 只解决「接飞刀」的形态确认，不放宽 ①⑤⑥ 任何阈值；超跌基准按主子指定的 -20%。
 *
 * ★ 成交额来源口径（修复2）：amount 由 AKShare 真实补全（python/akshare_amount_backfill.py），
 *   生产库里 amount=0 表示「源未提供」，禁止用 volume×close 估算（估算值会污染门槛与回测，
 *   且事后无法与真值区分）。宁可剔除，也不造假。
 *
 * ⚠️ 本策略**默认禁用**（不在任何预设里，registry 注册后由 config.enabled=false 关断）。
 *    它是「低相关收益来源候选」，不是已验证可盈利策略。是否启用必须先看阶段一
 *    相关矩阵与逐年回测实测，不得凭因子直觉上线。本策略不接真实资金，不构成投资建议。
 */

/** 剔除审计：generateSignal 返回 null 时无 Signal.reason/extra 可携带原因，显式落此供审计读取 */
export interface ReversalRejection {
  strategyId: string;
  code: string;
  date: string;
  reason: 'amountUnreliable' | 'belowMinAmount';
  extra: Record<string, number | string>;
}
const rejections: ReversalRejection[] = [];
export function recordReversalRejection(entry: ReversalRejection): void {
  rejections.push(entry);
  if (rejections.length > 500) rejections.shift();
}
export function getReversalRejections(): readonly ReversalRejection[] {
  return rejections;
}
export function clearReversalRejections(): void {
  rejections.length = 0;
}

export class ShortTermReversal extends StrategyBase {
  readonly id = 'shortTermReversal' as const;
  // 老用户升级后本策略不在 store.configs 里，必须默认关断，绝不未经实测就启用
  protected readonly defaultEnabled: boolean = false;
  readonly meta: StrategyMeta = {
    id: 'shortTermReversal',
    name: '短期反转',
    type: 'reversal',
    description: '实验策略（默认禁用）：20日超跌 + 底分型 + 当日收阳企稳 + 非跌停 + 站上 MA5 + 放量阳线(量比>1.5) + 成交额可信且≥1亿元的短期反转候选。方向与趋势簇相反，须经相关矩阵实测后才可启用。不接真实资金，不构成投资建议。',
    defaultParams: {
      lookback: 20,
      // v0.9.68：超跌基准按主子给定口径 -20%（原 -15% 不是为了让回测好看而改，
      // 而是对齐任务书明示的「超跌20%」基准；不放宽到 -15%）。
      maxDropPct: -0.20,
      maShort: 5,
      limitDownGuard: 0.095,
      volMult: 1.5,
      minAmount: 1e8,
      amountWindow: 20,
    },
    paramSchema: [
      { key: 'lookback', label: '回看交易日', type: 'number', default: 20, min: 5, max: 60, step: 1, help: '累计跌幅的计算窗口（交易日）。默认 20≈一月；过小噪声大，过大反转信号稀疏。' },
      { key: 'maxDropPct', label: '最小累计跌幅', type: 'number', default: -0.20, min: -0.6, max: -0.02, step: 0.01, help: '过去 lookback 日累计跌幅需 ≤ 该负值才视为超跌。默认 -0.20（-20%，任务书基准），经验阈值非最优解。' },
      { key: 'maShort', label: '企稳确认均线', type: 'number', default: 5, min: 3, max: 20, step: 1, help: '收盘价须站上该均线才确认短线转强。默认 5 日。' },
      { key: 'limitDownGuard', label: '跌停保护', type: 'number', default: 0.095, min: 0.01, max: 0.2, step: 0.005, help: '今日收盘较昨收跌幅达该比例视为仍在跌停板附近，不建仓（买不到/流动性枯竭）。默认 0.095（9.5%）。' },
      { key: 'volMult', label: '放量倍数(倍)', type: 'number', default: 1.5, min: 1, max: 3, step: 0.1, help: '买入当日成交量须 > 前 5 日均量（不含当日）× 该倍数，默认 1.5；用 volumeRatio(bars,5) 判定，防止无量反抽接飞刀。' },
      { key: 'minAmount', label: '最小成交额(亿元)', type: 'number', default: 1e8, min: 5e7, max: 5e8, step: 1e7, display: 'yi', help: '买入当日成交额门槛，默认 1 亿元；先用 isAmountReliable 确认 amount 为真值，再要求 last.amount ≥ 该值，过滤流动性枯竭标的。单位是亿元，存储仍为元。' },
      { key: 'amountWindow', label: '成交额质检窗口(日)', type: 'number', default: 20, min: 5, max: 60, step: 1, help: 'isAmountReliable 检查最近 N 根 K 线的 amount 是否均 > 0 且有限；默认 20。库中 amount=0 表示源未提供，禁止用 volume×close 估算。' },
    ],
  };

  generateSignal(bars: DailyBar[], meta: StockMeta): Signal | null {
    const p = (k: string, f: number) => this.getParam<number>(k, f);
    const lookback = Math.round(p('lookback', 20));
    const maShort = Math.round(p('maShort', 5));
    const amountWindow = Math.round(p('amountWindow', 20));
    const volMult = p('volMult', 1.5);
    const minAmount = p('minAmount', 1e8);
    // v0.9.68：底分型要读昨日 K 线，样本下限多留 1 根
    if (bars.length < Math.max(lookback, maShort) + 2) return null;

    const last = bars[bars.length - 1]!;
    const prev = bars[bars.length - 2]!;
    const base = bars[bars.length - 1 - lookback]!;
    // ① 过去 lookback 日累计跌幅（基于已发生的收盘价，无未来函数）
    const cumRet = base.close > 0 ? last.close / base.close - 1 : 0;
    const maxDrop = p('maxDropPct', -0.20);
    // 浮点数：80/100-1 = -0.19999999999999996，严格比较会把「恰好 -20%」误判为没到门槛。
    if (!(cumRet <= maxDrop + 1e-9)) return null;

    // ② 今日收阳：日内止跌企稳（同时也是 ⑤ 放量阳线所需的阳线前提）
    if (!(last.close > last.open)) return null;

    // ③ 跌停保护：仍在跌停板附近不建仓（承接 v0.9.44 退市/流动性口径）
    const downPct = last.preClose > 0 ? last.close / last.preClose - 1 : 0;
    if (downPct <= -Math.abs(p('limitDownGuard', 0.095))) return null;

    // ④ 站上 MA5：短线转强确认
    const ma5 = lastDefined(maSeries(bars, maShort));
    if (ma5 === null || !(last.close > ma5)) return null;

    // ⑦ 底分型（v0.9.68）：今日最高 > 昨日最高 且 今日收盘 > 昨日开盘。
    // ★ 只否决、不放宽其它门槛；形态成立代表下跌中继的「低点未抬高」结构被排除。
    const bottomFractal = last.high > prev.high && last.close > prev.open;
    if (!bottomFractal) return null;

    // ⑥ 流动性过滤（修复2）：先质检 amount 真值，再过成交额门槛。
    // 顺序不可颠倒：amount=0（源未提供）若直接 < minAmount，会把「无数据」误判成「流动性不足」，
    // 两种剔除在审计上必须可区分，故分别标记 amountUnreliable / belowMinAmount。
    if (!isAmountReliable(bars, amountWindow)) {
      recordAmountGuardRejection({
        strategyId: this.id,
        code: meta.code,
        date: last.date,
        reason: 'amountUnreliable',
        extra: { window: amountWindow, checkedBars: Math.min(amountWindow, bars.length) },
      });
      recordReversalRejection({
        strategyId: this.id,
        code: meta.code,
        date: last.date,
        reason: 'amountUnreliable',
        extra: { window: amountWindow, checkedBars: Math.min(amountWindow, bars.length) },
      });
      return null;
    }
    if (!(last.amount >= minAmount)) {
      recordReversalRejection({
        strategyId: this.id,
        code: meta.code,
        date: last.date,
        reason: 'belowMinAmount',
        extra: { amount: last.amount, minAmount },
      });
      return null;
    }

    // ⑤ 放量确认（修复2）：量比 = 当日量 / 前 5 日均量（不含当日），须 > volMult。
    // volumeRatio 分母不含当日，避免放量被自身稀释（见 indicators.ts 审计修复注释）。
    const volRatio = volumeRatio(bars, 5);
    if (!(volRatio > volMult)) return null;

    const breakdown = computeBreakdown(bars, { patternBonus: 15, sectorChangePct: meta.sectorChangePct });
    return {
      code: meta.code,
      name: meta.name,
      date: last.date,
      strategyId: this.id,
      type: 'reversal',
      score: weightedScore(breakdown),
      price: last.close,
      reason: `超跌反转·${lookback}日${(cumRet * 100).toFixed(1)}%·底分型·收阳站上MA${maShort}·量比${volRatio.toFixed(2)}·额${(last.amount / 1e8).toFixed(2)}亿`,
      extra: {
        cumRet, maShort: ma5, downPct, volRatio, amount: last.amount, amountWindow,
        bottomFractal: 1, prevHigh: prev.high, prevOpen: prev.open, todayHigh: last.high,
      },
      breakdown,
    };
  }

  score(bars: DailyBar[]): number {
    return weightedScore(computeBreakdown(bars, { patternBonus: 15 }));
  }
}
