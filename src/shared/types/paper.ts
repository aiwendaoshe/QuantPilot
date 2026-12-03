import type { OrderSide, PlaceFromSignalsResult, PlacedOrderResult, PaperAccountView } from './order';
import type { StrategyId } from './signal';
import { STRATEGY_IDS } from '../constants/strategies';
import type { FillBlock } from '../../../strategy/paperFill';

/**
 * 动态测试日常化（v0.9.42）
 *
 * 一句话：**每天收盘后自动做一遍「结算昨天的单 → 评估持仓退出 → 按当日数据选股建单 → 记当日净值」**，
 * 连续跑下去就有了一条可审计的纸面净值曲线。这是「动态测试」最不容易被幸存者偏差污染的形态 ——
 * 因为每一天的选股结果、挂单、成交、被拒，都是当天用当天以前的真实数据落下来的，事后改不了。
 *
 * ★ 诚实边界（界面上必须原样出现，不许美化）：
 *   ① 全部是 paper：不连券商、不报单、不动资金，`mode` 恒为 paper；
 *   ② 成交由**日频限价单规则**判定（见 strategy/paperFill.ts），不是真实成交回报；
 *   ③ 净值曲线是这个规则的产物，与真实账户必然不同 —— 它证明的是「流程闭环了」，
 *      不是「策略能赚钱」。任何把纸面净值当业绩的说法都不成立。
 */

/** 每日流水线参数（可被 UI 与定时任务覆盖，落 electron-store） */
export interface PaperParams {
  /** paper 账户初始资金（元），只用于风控预算，与真实资金无关 */
  initialCapital: number;
  /** 每日从选股结果里取前 N 只作为建单候选 */
  topN: number;
  /**
   * v0.9.73：只跑指定策略的纸面信号（策略隔离对照用）。
   * 不设 = 全策略单榜（历史口径逐字不变）；设置后候选只取该策略，绝不混进别的策略。
   */
  strategyId?: StrategyId;
  /** 单票目标仓位（占权益比例），同时作为风控的单票上限 */
  positionPct: number;
  /** 持仓笔数上限 */
  maxPositions: number;
  /** 容量约束：单笔不超过当日成交量的该比例（0 = 不限制） */
  maxVolumePct: number;
  /** 止损：收盘价较成本跌幅达到该比例即挂卖单 */
  stopLossPct: number;
  /** 止盈：收盘价较成本涨幅达到该比例即挂卖单（0 = 关闭） */
  takeProfitPct: number;
  /** 持有天数上限（按交易日计），到期挂卖单 */
  holdDays: number;
  /** 挂单容忍度：买价上浮/卖价下压的比例，模拟「确保成交」的真实挂单习惯 */
  limitBufferPct: number;
  /** 是否遵守涨跌停（日常化必须为 true；关掉只用于对照） */
  respectLimit: boolean;
  /**
   * 冲击成本系数（v0.9.44，默认 0.10）。
   * 成交价按参与率（本单股数 / 当日成交量）平方根劣化：5% 参与率约 2.2%、1% 约 1%。
   * 0 = 关闭（对照实验用）——关掉会让纸面净值变好，**那不是策略变强了，是成本被拿掉了**。
   */
  impactCoef: number;
  /**
   * 选股层排除风险警示股（ST / *ST，v0.9.44，默认 true）。
   * 口径理由：ST 涨跌幅 5%、退市风险高、流动性差，与本策略「按动量追强势」的假设冲突。
   */
  excludeSt: boolean;
  /**
   * 选股层排除退市整理期标的（v0.9.44，默认 true）。
   * 整理期连续跌停概率高、15 个交易日后强制摘牌，任何「持有 N 天等回归」的策略都不适用。
   */
  excludeDelist: boolean;
  /**
   * 整理期内单日可卖量 = 当日成交量 × 该比例（v0.9.45，默认 0.2）。
   * ★ 补这一项是为了消掉一个**静默的口径分叉**：回测从 v0.9.41 起就按 20% 限制整理期卖出，
   *   而 paper 日常结算此前完全没有容量约束 —— 同一个策略在两边跑出不同结果，且不报错。
   */
  delistVolumeFactor: number;
  /**
   * 连续跌停时每日可卖量的衰减基数（v0.9.45，默认 0.5）。
   * `可卖量 = 当日成交量 × 衰减^(上一交易日的连续跌停天数)`：0.5 / 0.25 / 0.125 …
   */
  limitDownDecay: number;
  /**
   * 是否启用连续跌停缩量（v0.9.45，默认 true）。
   * 关掉 = 跌停日照成交量全额可卖（乐观对照口径，纸面净值会变好，那不是策略变强）。
   */
  limitDownLiquidity: boolean;
  /** 冲击成本的波动率参考值（v0.9.45，默认 0.02 = 日波动 2%，乘数夹在 [0.5, 3]） */
  impactVolRef: number;
  /**
   * 选股层排除「连亏两年」（v0.9.45，默认 true）。
   * 判据：最近两个**已公告**年报的归母净利润均为负（按公告日取，不按报告期 —— 见 financialGuard）。
   * 无财报数据的标的不排除但会计数，绝不当作「没问题」。
   */
  excludeTwoYearLoss: boolean;
  /** 选股层排除「净资产为负」（v0.9.45，默认 true）：最新已公告一期归母股东权益 < 0 */
  excludeNegativeEquity: boolean;
}

export const DEFAULT_PAPER_PARAMS: PaperParams = {
  initialCapital: 100000,
  topN: 5,
  positionPct: 0.1,
  maxPositions: 6,
  maxVolumePct: 0.05,
  stopLossPct: 0.07,
  takeProfitPct: 0.15,
  holdDays: 8,
  limitBufferPct: 0.02,
  respectLimit: true,
  impactCoef: 0.1,
  excludeSt: true,
  excludeDelist: true,
  delistVolumeFactor: 0.2,
  limitDownDecay: 0.5,
  limitDownLiquidity: true,
  impactVolRef: 0.02,
  excludeTwoYearLoss: true,
  excludeNegativeEquity: true,
};

function num(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  // 低于下限或非有限数视为**非法输入**，回落到默认值，而不是钳成下限 ——
  // 否则用户填 -1 会被悄悄变成「1 万本金」，账面上的口径就骗人了。
  // 超过上限则钳到上限（手滑多打一个 0 属于可理解的范围）。
  if (!Number.isFinite(n) || n < min) return Math.min(max, Math.max(min, fallback));
  return Math.min(max, n);
}

/** 参数净化：任何非法值一律回落到默认，**不静默放大风险敞口** */
export function normalizePaperParams(input?: Partial<PaperParams> | null): PaperParams {
  const d = DEFAULT_PAPER_PARAMS;
  const x = input ?? {};
  return {
    initialCapital: num(x.initialCapital, d.initialCapital, 10000, 100_000_000),
    topN: Math.round(num(x.topN, d.topN, 1, 50)),
    // 未知策略 id 一律回落「全策略」而不是静默跑出 0 候选（那会被误读成「今天没机会」）
    strategyId: typeof x.strategyId === 'string' && STRATEGY_IDS.includes(x.strategyId as StrategyId)
      ? (x.strategyId as StrategyId)
      : undefined,
    positionPct: num(x.positionPct, d.positionPct, 0.01, 0.25),
    maxPositions: Math.round(num(x.maxPositions, d.maxPositions, 1, 20)),
    maxVolumePct: num(x.maxVolumePct, d.maxVolumePct, 0, 0.5),
    stopLossPct: num(x.stopLossPct, d.stopLossPct, 0, 0.5),
    takeProfitPct: num(x.takeProfitPct, d.takeProfitPct, 0, 2),
    holdDays: Math.round(num(x.holdDays, d.holdDays, 1, 120)),
    limitBufferPct: num(x.limitBufferPct, d.limitBufferPct, 0, 0.2),
    respectLimit: typeof x.respectLimit === 'boolean' ? x.respectLimit : d.respectLimit,
    impactCoef: num(x.impactCoef, d.impactCoef, 0, 0.5),
    // 布尔项只认真正的 boolean：传 'false' 字符串不能悄悄变成 true
    excludeSt: typeof x.excludeSt === 'boolean' ? x.excludeSt : d.excludeSt,
    excludeDelist: typeof x.excludeDelist === 'boolean' ? x.excludeDelist : d.excludeDelist,
    delistVolumeFactor: num(x.delistVolumeFactor, d.delistVolumeFactor, 0, 1),
    limitDownDecay: num(x.limitDownDecay, d.limitDownDecay, 0.01, 1),
    limitDownLiquidity: typeof x.limitDownLiquidity === 'boolean' ? x.limitDownLiquidity : d.limitDownLiquidity,
    impactVolRef: num(x.impactVolRef, d.impactVolRef, 0.001, 0.2),
    excludeTwoYearLoss: typeof x.excludeTwoYearLoss === 'boolean' ? x.excludeTwoYearLoss : d.excludeTwoYearLoss,
    excludeNegativeEquity:
      typeof x.excludeNegativeEquity === 'boolean' ? x.excludeNegativeEquity : d.excludeNegativeEquity,
  };
}

/**
 * 退市口径上下文（v0.9.44）—— 结算与建单时按订单涉及的少数标的现算，不做全市场扫描。
 *
 * ★ 为什么要在结算时算：退市整理期**首日无涨跌幅限制**，那天不存在「一字跌停封死卖不掉」；
 *   若仍按 ±10% 判封板，就会凭空造出一条卖不出去的假失败，而偏差方向恰好是「少亏」。
 */
export interface PaperDelistContext {
  name: string;
  /** 退市日（`''` = 在市或未知） */
  outDate: string;
  /** 该交易日是否落在退市整理期内 */
  inWindow: boolean;
  /** 该交易日是否**无涨跌幅限制**（整理期首日） */
  noPriceLimit: boolean;
  /**
   * v0.9.45：整理期首日日期（`''` = 不在整理期）。
   * 用途：算「连续跌停天数」时必须把首日排除在跌停链之外 —— 那天没有涨跌幅概念。
   */
  firstDay: string;
  /** 名称是否为 ST / 退市整理标的 */
  riskName: boolean;
  /** 判定依据（写进留痕，事后能回答「凭什么这么判」） */
  basis: string;
}

/** 单笔结算结果（把「昨天挂的这张单今天到底成没成」写成一条可读记录） */export interface PaperSettlement {
  orderId: number;
  code: string;
  name: string;
  side: OrderSide;
  action: 'fill' | 'cancel';
  qty: number;
  price: number;
  fee: number;
  blocked: FillBlock | null;
  reason: string;
}

/** paper_run 一行 */
export interface PaperRunRow {
  id: number;
  tradeDate: string;
  phase: string;
  startedAt: string;
  finishedAt: string;
  status: 'running' | 'ok' | 'partial' | 'blocked' | 'error';
  settled: number;
  filled: number;
  cancelled: number;
  exits: number;
  placed: number;
  rejected: number;
  equity: number | null;
  cash: number | null;
  positionValue: number | null;
  dayPnl: number | null;
  blockers: string[];
  detail: Record<string, unknown>;
}

/** paper_equity 一行（每日收盘快照） */
export interface PaperEquityRow {
  tradeDate: string;
  cash: number;
  positionValue: number;
  equity: number;
  dayPnl: number;
  cumPnl: number;
  positionsCount: number;
  note: string;
  createdAt: string;
}

/** 一次 runOnce 的完整结果 */
export interface PaperDailyResult {
  ok: boolean;
  /** true = 该交易日已经跑过，本次直接返回既有记录，不重复下单 */
  skipped: boolean;
  tradeDate: string;
  /** true = 补跑历史日期（当日数据不是库内最新） */
  backfill: boolean;
  /** v0.9.73：本次运行的策略口径（undefined = 全策略单榜） */
  strategyId?: StrategyId;
  /** 前置闸门未通过的原因；非空时整次不跑（绝不拿旧数据假装今天） */
  blockers: string[];
  settlements: PaperSettlement[];
  exitOrders: PlacedOrderResult[];
  entryOrders: PlacedOrderResult[];
  account: PaperAccountView;
  equity: PaperEquityRow | null;
  notes: string[];
  startedAt: string;
  finishedAt: string;
}

/** runOnce 入参 */
export interface PaperRunRequest {
  /** 指定交易日（YYYY-MM-DD）；省略 = 库内最新交易日 */
  tradeDate?: string;
  /** 参数覆盖（不传则用落盘配置） */
  params?: Partial<PaperParams>;
  /** 运行来源：定时任务 / 手动 / 回补 */
  trigger?: 'scheduler' | 'manual' | 'backfill';
}

/** 回补最近 N 个交易日 */
export interface PaperBackfillRequest {
  days?: number;
  params?: Partial<PaperParams>;
}

export interface PaperBackfillResult {
  ok: boolean;
  requested: number;
  ran: number;
  skipped: number;
  blocked: number;
  results: PaperDailyResult[];
  note: string;
}

/** 页面状态（一次拉齐） */
export interface PaperDailyStatus {
  params: PaperParams;
  runs: PaperRunRow[];
  equitySeries: PaperEquityRow[];
  latestRun: PaperRunRow | null;
  latestEquity: PaperEquityRow | null;
  /** 库内可用交易日数与最新交易日 */
  tradeDayCount: number;
  latestTradeDate: string;
  account: PaperAccountView;
  openOrders: number;
  /** 台账总单数，用来判断「有没有跑过」 */
  totalOrders: number;
  note: string;
}

/** 与 placeFromSignals 的返回保持同构，UI 可复用同一套渲染 */
export type PaperPlaceResult = PlaceFromSignalsResult;
