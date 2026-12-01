/**
 * 下单前风控闸门（v0.9.39，对应静态审计维度 4「只有事后指标、没有前置闸门」）
 *
 * ⚠️ 本模块**不替用户决定风险偏好**，也不产生买卖建议：
 *   它只回答一个可计算的问题 ——「按你设的上限，这一笔还能不能放行、最多几股」。
 *   放行 ≠ 该买；拦住 ≠ 会跌。全部判定都是机械的预算除法。
 *
 * 三条设计约束：
 *  ① 纯函数、零 IO：回测、候选清单、模拟台账三处共用同一份判定，不允许各写一套；
 *  ② 与策略解耦：RiskLimits 独立于 StrategyConfig，策略改参数不会悄悄改风控；
 *  ③ 缺失即保守：limits 非法一律 sanitize 到默认值，**不静默放大**风险敞口。
 */

export interface RiskLimits {
  /** 单票上限：占当前权益的比例（0.1 = 10%） */
  maxSinglePct: number;
  /** 总仓位上限：全部持仓市值 / 权益 */
  maxTotalPct: number;
  /** 持仓笔数上限 */
  maxPositions: number;
  /** 单日亏损熔断：当日权益回撤达到该比例后，当日不再开新仓（0 = 关闭） */
  maxDailyLossPct: number;
}

/** 默认闸门：单票 10% / 总仓位 60% / 最多 6 笔 / 单日 -3% 熔断 */
export const DEFAULT_RISK_LIMITS: RiskLimits = {
  maxSinglePct: 0.1,
  maxTotalPct: 0.6,
  maxPositions: 6,
  maxDailyLossPct: 0.03,
};

/** A 股最小交易单位 */
export const LOT_SIZE = 100;

function pct(v: unknown, fallback: number, max = 1): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, n);
}

/** 入参净化：界面上填 10 表示 10%，这里统一吃小数（调用方负责换算） */
export function sanitizeRiskLimits(v?: Partial<RiskLimits> | null): RiskLimits {
  const d = DEFAULT_RISK_LIMITS;
  if (!v) return { ...d };
  return {
    maxSinglePct: pct(v.maxSinglePct, d.maxSinglePct, 1),
    maxTotalPct: pct(v.maxTotalPct, d.maxTotalPct, 1),
    maxPositions: Number.isFinite(Number(v.maxPositions))
      ? Math.max(1, Math.min(50, Math.round(Number(v.maxPositions))))
      : d.maxPositions,
    maxDailyLossPct: pct(v.maxDailyLossPct, d.maxDailyLossPct, 0.5),
  };
}

/** 账户快照（由调用方按当日行情算出，闸门不自己查库） */
export interface RiskState {
  /** 当前总权益（现金 + 持仓市值） */
  equity: number;
  /** 当前持仓市值合计 */
  positionValue: number;
  /** 当前持仓笔数 */
  positionCount: number;
  /** 当日开盘权益（用于单日亏损熔断）；0 表示不可用、跳过熔断判定 */
  dayStartEquity: number;
}

export interface BuyVerdict {
  allowed: boolean;
  /** 放行时是「最多可买股数」（已是 100 的整数倍）；拦截时为 0 */
  maxQty: number;
  /** 拦截/缩量的具体原因；放行时为限额说明 */
  reason: string;
  /** 判定依据的额度（元），便于 UI 展示 */
  budget: number;
}

/**
 * 买入闸门。判定顺序固定（顺序本身也是口径，改动会导致回测不可比）：
 *   熔断 → 持仓笔数 → 总仓位 → 单票额度 → 成交量容量
 */
export function gateBuy(input: {
  state: RiskState;
  limits: RiskLimits;
  price: number;
  /** 单日成交量占比上限（对应 BacktestOptions.maxVolumePct）；0/undefined = 不限制 */
  maxVolumePct?: number;
  /** 当日可成交股数（通常是 volume；undefined = 无容量信息） */
  volumeShares?: number;
}): BuyVerdict {
  const { state, limits, price } = input;
  const none = (reason: string): BuyVerdict => ({ allowed: false, maxQty: 0, reason, budget: 0 });

  if (!(price > 0)) return none('价格无效，无法计算仓位');
  if (!(state.equity > 0)) return none('权益非正，无可分配资金');

  // ① 单日亏损熔断
  if (limits.maxDailyLossPct > 0 && state.dayStartEquity > 0) {
    const dd = state.equity / state.dayStartEquity - 1;
    if (dd <= -limits.maxDailyLossPct) {
      return none(`单日回撤 ${(dd * 100).toFixed(2)}% 已触及熔断线 -${(limits.maxDailyLossPct * 100).toFixed(2)}%，当日不再开新仓`);
    }
  }

  // ② 持仓笔数
  if (state.positionCount >= limits.maxPositions) {
    return none(`持仓已达 ${state.positionCount} 笔（上限 ${limits.maxPositions} 笔）`);
  }

  // ③ 总仓位
  const usedPct = state.positionValue / state.equity;
  if (usedPct >= limits.maxTotalPct) {
    return none(`总仓位 ${(usedPct * 100).toFixed(1)}% 已达上限 ${(limits.maxTotalPct * 100).toFixed(0)}%`);
  }

  // ④ 单票额度：受「单票上限」与「总仓位剩余额度」双重约束
  const singleBudget = state.equity * limits.maxSinglePct;
  const roomBudget = Math.max(0, state.equity * limits.maxTotalPct - state.positionValue);
  const budget = Math.min(singleBudget, roomBudget);
  let lots = Math.floor(budget / (price * LOT_SIZE));
  let reason = `单票额度 ${(limits.maxSinglePct * 100).toFixed(0)}% × 权益 ${state.equity.toFixed(0)} 元 = ${budget.toFixed(0)} 元`;

  // ⑤ 容量：不得超过当日成交量的给定占比
  const volPct = Number(input.maxVolumePct);
  const vol = Number(input.volumeShares);
  if (volPct > 0 && Number.isFinite(vol) && vol > 0) {
    const capLots = Math.floor((vol * volPct) / LOT_SIZE);
    if (capLots < lots) {
      lots = capLots;
      reason += `；受成交量容量约束缩至 ${capLots * LOT_SIZE} 股（${(volPct * 100).toFixed(1)}% × 当日成交量）`;
    }
  }

  if (lots <= 0) return none(`${reason}；不足 1 手（100 股），无法建仓`);
  return { allowed: true, maxQty: lots * LOT_SIZE, reason, budget };
}

/**
 * 组合级敞口检查（候选清单用）：把「按当前规则一次建满 Top-N」当成一个组合来算总仓位。
 * 这不是预测，只是把「N × 单票仓位」这个乘法摆到用户面前。
 */
export function gatePortfolioExposure(input: {
  count: number;
  positionPct: number;
  limits: RiskLimits;
}): { allowed: boolean; plannedExposure: number; reason: string } {
  const planned = Math.max(0, input.count) * Math.max(0, input.positionPct);
  if (planned <= input.limits.maxTotalPct + 1e-9) {
    return {
      allowed: true,
      plannedExposure: planned,
      reason: `按 ${input.count} 只 × 单票 ${(input.positionPct * 100).toFixed(1)}% = 总仓位 ${(planned * 100).toFixed(1)}%，未超总仓位上限 ${(input.limits.maxTotalPct * 100).toFixed(0)}%`,
    };
  }
  return {
    allowed: false,
    plannedExposure: planned,
    reason: `按 ${input.count} 只 × 单票 ${(input.positionPct * 100).toFixed(1)}% = 总仓位 ${(planned * 100).toFixed(1)}%，已超总仓位上限 ${(input.limits.maxTotalPct * 100).toFixed(0)}%（需减少只数或降低单票仓位）`,
  };
}
