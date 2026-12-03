import type { MarketRegime } from '../src/shared/types/ipc';
import type { HealthStatus } from '../src/shared/types/strategyHealth';
import type { SignalType, StrategyFamily } from '../src/shared/types/signal';
import type { DailyBar } from '../src/shared/types/stock';
import { familyOfType } from './familyScore';

/**
 * 市场宽度状态 + 策略适配性门禁（v0.9.61）—— 纯函数，只用已发生的横截面数据。
 *
 * ## 它回答什么、不回答什么
 * 回答：「当前这个池子里，多数股票是在 MA20 上方还是下方、20 日中位数是涨是跌」
 *   —— 由此把环境粗分成 多头 / 震荡 / 偏空 三档，用来提示「某类逻辑现在适不适合出手」。
 * 不回答：「明天涨还是跌」「这只票能不能买」。**不预测，不择时，不产生买入信号**。
 *
 * ## 为什么门禁要「红灯 + 环境不适配」两个条件同时成立
 * 只有红灯：策略本身历史检验不合格 → v0.9.69 起**直接剥夺优先权**（共振池前 5 名排除、
 *   默认榜单折叠成高危观察区），不再只是打标。
 * 只有环境不适配：不是策略的错，市场换了脾气 → Tab 上仍只提示、不改水印口径；
 *   但 v0.9.69 起共振池有自己的逆风降权规则（偏空/震荡 + 趋势突破 → 权重 0.5、不进前 5）。
 * 两个都占：策略历史不行 + 现在这个环境也不是它的场 → 打「高风险 / 不建议实盘」水印。
 *
 * ★ 这张表只描述**展示优先级**，不产生买卖信号；红灯 ≠ 预测会跌，绿灯 ≠ 能赚钱。
 *
 * ★ 适配规则是**经验规则**，没有做寻优，也没有做过「按状态切换策略」的回测验证；
 *   它的作用是提醒，不是自动交易开关。
 */

export interface MarketBreadthSample {
  /** 20 日收益（小数） */
  ret20: number;
  /** 收盘是否在 MA20 上方 */
  aboveMa20: boolean;
  /** 收盘是否在 MA60 上方 */
  aboveMa60: boolean;
}

/**
 * 从单只股票的日线取一条宽度样本（收盘、20 日收益、是否站上 MA20/MA60）。
 * 样本不足 61 根返回 null（宁可不统计，也不用残缺数据凑数）。
 */
export function breadthSampleOf(bars: DailyBar[]): MarketBreadthSample | null {
  const n = bars.length;
  if (n < 61) return null;
  const close = bars[n - 1].close;
  const prev20 = bars[n - 21];
  if (!prev20 || prev20.close <= 0) return null;
  const meanClose = (period: number): number => {
    let sum = 0;
    for (let i = n - period; i < n; i++) sum += bars[i].close;
    return sum / period;
  };
  const ma20 = meanClose(20);
  const ma60 = meanClose(60);
  return {
    ret20: close / prev20.close - 1,
    aboveMa20: close >= ma20,
    aboveMa60: close >= ma60,
  };
}

/** 样本少于此数一律判「样本不足」，不硬给状态 */
export const REGIME_MIN_SAMPLE = 30;

const ratio = (hit: number, total: number): number => (total > 0 ? hit / total : 0);

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

/**
 * 由选股池的等权宽度判市场状态。
 * 多头：≥60% 站上 MA20 且 20 日中位数为正；偏空：≤40% 且中位数为负；其余震荡。
 * ★ 阈值（0.6 / 0.4 / ±0.5%）是经验值，不是最优划分。
 */
export function buildMarketRegime(samples: readonly MarketBreadthSample[]): MarketRegime | null {
  const sample = samples.length;
  if (sample < REGIME_MIN_SAMPLE) return null;
  let above20 = 0;
  let above60 = 0;
  const rets: number[] = [];
  for (const s of samples) {
    if (s.aboveMa20) above20 += 1;
    if (s.aboveMa60) above60 += 1;
    if (Number.isFinite(s.ret20)) rets.push(s.ret20);
  }
  const r20 = ratio(above20, sample);
  const r60 = ratio(above60, sample);
  const med = median(rets);

  let state: MarketRegime['state'] = '震荡';
  if (r20 >= 0.6 && med > 0.005) state = '多头';
  else if (r20 <= 0.4 && med < -0.005) state = '偏空';

  return {
    state,
    aboveMa20Ratio: +r20.toFixed(4),
    aboveMa60Ratio: +r60.toFixed(4),
    medianRet20: +med.toFixed(4),
    sample,
    basis:
      `选股池 ${sample} 只等权统计：站上 MA20 ${(r20 * 100).toFixed(1)}%、`
      + `站上 MA60 ${(r60 * 100).toFixed(1)}%、20 日收益中位数 ${(med * 100).toFixed(2)}%`
      + ` → 判定「${state}」（阈值：≥60% 且中位数为正＝多头；≤40% 且为负＝偏空）`,
    disclaimer:
      '这是横截面宽度，不是指数预测：它描述「多数股票现在站在哪」，不回答「明天涨还是跌」。'
      + '判定阈值是经验值，未做寻优。',
  };
}

export interface Suitability {
  suitable: boolean;
  reason: string;
}

/**
 * 某家族在当前市场状态下的适配性（经验规则）。
 * 趋势/突破类在「偏空」不适配：宽度收缩时突破的失败率显著上升。
 * 反转/反包类在「多头」不适配：普涨时资金往强势股走，逆势抄底容易被趋势甩开。
 */
export function regimeSuitability(family: StrategyFamily, state: MarketRegime['state']): Suitability {
  if (family === 'trend') {
    if (state === '偏空') {
      return { suitable: false, reason: '趋势/突破类在「偏空」宽度下失败率上升（多数股票在 MA20 下方）' };
    }
    return { suitable: true, reason: `趋势/突破类与「${state}」环境不冲突` };
  }
  if (state === '多头') {
    return { suitable: false, reason: '反转/反包类在「多头」普涨环境里容易逆势（资金优先给强势股）' };
  }
  return { suitable: true, reason: `反转/反包类与「${state}」环境不冲突` };
}

export interface StrategyGate {
  status: HealthStatus;
  /** 历史检验亮红灯 */
  highRisk: boolean;
  /** 当前市场状态与该策略逻辑不适配（仅在拿到 regime 时才可能为 true） */
  unsuitable: boolean;
  /** 红灯 + 不适配 → 剥夺交易优先级，打强制水印 */
  blocked: boolean;
  /** 强制水印文案；null = 不打 */
  watermark: string | null;
  /** 一句话依据（UI 原样展示） */
  reason: string;
}

/**
 * 单策略门禁：把「健康度状态 + 市场状态 + 策略类型」翻译成 UI 该怎么标。
 * ★ 没有 regime（样本不足）时**不判不适配** —— 不拿「没数据」当「有问题」。
 */
export function describeStrategyGate(input: {
  status: HealthStatus;
  type: SignalType;
  regime: MarketRegime | null | undefined;
}): StrategyGate {
  const status = input.status ?? 'unknown';
  const highRisk = status === 'red';
  const family = familyOfType(input.type);
  const suit = input.regime ? regimeSuitability(family, input.regime.state) : null;
  const unsuitable = suit ? !suit.suitable : false;
  const blocked = highRisk && unsuitable;

  let reason: string;
  if (blocked) {
    reason = `历史检验亮红灯，且当前市场为「${input.regime!.state}」—— ${suit!.reason}。`
      + '已剥夺交易优先级：本策略候选打「高风险 / 不建议实盘」水印，并从共振池剔除。';
  } else if (highRisk) {
    reason = '历史检验亮红灯：已剥夺优先权，仅展示，禁止推荐交易（共振池不进前 5，默认榜单折叠为高危观察区）。';
  } else if (unsuitable) {
    reason = `当前市场为「${input.regime!.state}」，与这类逻辑不完全适配（${suit!.reason}）——`
      + '策略本身未见红灯，仅作提示，不降级。';
  } else if (status === 'unknown') {
    reason = '该策略没有样本外/参数稳健性证据：不冒充合格，也不降级（先跑检验）。';
  } else {
    reason = '未见红灯证据，且市场状态未判为不适配：正常展示（绿灯 ≠ 能赚钱）。';
  }

  return {
    status,
    highRisk,
    unsuitable,
    blocked,
    watermark: blocked ? '高风险 / 不建议实盘' : null,
    reason,
  };
}
