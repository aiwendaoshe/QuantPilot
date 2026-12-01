import type { DailyBar, StockMeta } from '../src/shared/types/stock';
import type {
  EntryCheckResult,
  EntryPlan,
  RiskFlag,
  CompletenessLevel,
} from '../src/shared/types/entryCheck';
import { DEFAULT_ENTRY_PLAN } from '../src/shared/types/entryCheck';
import {
  annualizedVolatility,
  limitUpRatio,
  isOneWordLimitUpStrict,
  lastDefined,
  maSeries,
  volumeRatio,
} from './indicators';
import { computeBreakdown, weightedScore } from './scoring';

/** 与项目其他诊断页一致的免责声明口径 */
export const ENTRY_CHECK_DISCLAIMER =
  '本页为截至所选交易日的形态完备度与风险事实体检，不预测未来走势，不输出买入/卖出建议，不构成投资建议。' +
  '形态完备度高不等于会上涨；成交还需自行核对流动性、涨跌停可成交性与个人风险承受能力。';

const levelOf = (score: number): { level: CompletenessLevel; label: string } => {
  if (score >= 70) return { level: 'high', label: '形态完备度较高（不代表会涨）' };
  if (score >= 45) return { level: 'medium', label: '形态完备度一般' };
  return { level: 'low', label: '形态完备度偏低' };
};

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * 入场前体检：纯函数、零 IO、只用截至最后一根 bar 的数据，禁止未来函数。
 *
 * ★ 产品边界：输出的是「形态完备度 + 可验证的风险事实 + 按用户自设计划的亏损比例」，
 *   绝不输出「适合入场 / 建议买入 / 目标价 / 胜率预测」。用户要的「能不能进」由用户自己决定。
 */
export function checkEntry(
  bars: DailyBar[],
  meta: StockMeta,
  plan: EntryPlan = DEFAULT_ENTRY_PLAN,
  now = new Date(),
): EntryCheckResult | null {
  if (!bars.length) return null;
  const last = bars[bars.length - 1];
  const n = bars.length;

  const breakdown = computeBreakdown(bars, { patternBonus: 20, sectorChangePct: meta.sectorChangePct });
  const completeness = weightedScore(breakdown);
  const { level, label } = levelOf(completeness);

  const flags: RiskFlag[] = [];
  const add = (code: string, labelText: string, risk: RiskFlag['level'], detail: string) =>
    flags.push({ code, label: labelText, level: risk, detail });

  // 1) ST / 退市风险：名称含 ST（含 *ST）是本地可验证事实
  if (/\bST\b|\*ST|ST/.test(meta.name.toUpperCase())) {
    add('st', 'ST / 风险警示', 'block', `名称「${meta.name}」含 ST 标识，涨跌幅限制与退市风险与普通股票不同。`);
  }

  // 2) 流动性：近 20 日平均成交额
  const amt20 = mean(bars.slice(-20).map((b) => b.amount));
  if (amt20 !== null && amt20 < 5e7) {
    add('illiquidity', '流动性偏弱', 'warn', `近 20 日日均成交额 ${(amt20 / 1e8).toFixed(2)} 亿元，低于 0.5 亿元参考线，可能出现滑点与成交困难。`);
  }

  // 3) 波动率：年化 20 日
  const vol = annualizedVolatility(bars, 20);
  if (Number.isFinite(vol) && vol > 0.8) {
    add('highVolatility', '波动率偏高', 'warn', `年化波动率 ${(vol * 100).toFixed(1)}%，高于 80% 参考线；同样的止损比例更容易被正常波动触发。`);
  }

  // 4) 乖离：收盘价相对 MA20 的偏离
  const ma20 = lastDefined(maSeries(bars, 20));
  if (ma20 && ma20 > 0) {
    const bias = (last.close - ma20) / ma20;
    if (bias > 0.2) {
      add('extension', '短期乖离偏大', 'warn', `收盘价高于 MA20 约 ${(bias * 100).toFixed(1)}%，超过 20% 参考线；此处只陈述位置事实，不推断是否回落。`);
    } else if (bias < -0.1) {
      add('belowMa20', '收盘价低于 MA20', 'info', `收盘价低于 MA20 约 ${(-bias * 100).toFixed(1)}%，多数趋势类形态要求站上 MA20。`);
    }
  }

  // 5) 一字板 / 涨停：当日能否按收盘价成交是事实约束，不是涨跌预测
  const ratio = limitUpRatio(meta.code, meta.name, last.date);
  if (isOneWordLimitUpStrict(last, ratio)) {
    add('oneWordLimitUp', '一字涨停不可成交', 'block', '当日开盘即涨停且全天未打开，按收盘价买入在现实中不可成交。');
  } else if (last.close >= Math.round(last.preClose * (1 + ratio) * 100) / 100) {
    add('limitUpClose', '收盘涨停', 'warn', '当日收于涨停价，次一交易日能否成交取决于实际盘口，软件不保证。');
  }

  // 6) 量能：与选股同一口径（前 5 日均量不含当日）
  const vr = volumeRatio(bars, 5);
  if (Number.isFinite(vr) && vr < 0.8) {
    add('lowVolume', '当日量能偏低', 'info', `成交量 / 前 5 日均量 = ${vr.toFixed(2)}，低于 0.8；形态信号普遍要求放量确认。`);
  }

  // 7) 数据充分性
  if (n < 61) {
    add('insufficientHistory', '历史数据不足', 'warn', `仅 ${n} 根日 K，MA60 与部分长周期形态无法可靠计算，7 因子评分可能失真。`);
  }

  const stop = Number.isFinite(plan.stopLossPct) ? Math.max(0, plan.stopLossPct) : 0;
  const pos = Number.isFinite(plan.positionPct) ? Math.max(0, plan.positionPct) : 0;

  return {
    asOf: last.date,
    code: meta.code,
    name: meta.name,
    completeness,
    completenessLevel: level,
    completenessLabel: label,
    breakdown,
    riskFlags: flags,
    plan: { stopLossPct: stop, holdDays: plan.holdDays, positionPct: pos },
    maxLossOfCapital: Math.round(stop * pos * 1e4) / 1e4,
    notes: [
      '形态完备度与选股页评分同口径（7 因子加权，0-100），仅描述技术形态，不是收益率或胜率。',
      '风险红线只使用本地日级 K 线与股票名称可验证的事实；无分时、无逐笔、无资金流真值。',
      '止损 / 仓位 / 持有天数由您自设；软件不替您决定风险偏好，也不保证止损一定能成交。',
      '体检只截至所选交易日，不对之后的价格做任何推断。',
    ],
    disclaimer: ENTRY_CHECK_DISCLAIMER,
    generatedAt: now.toISOString(),
  };
}
