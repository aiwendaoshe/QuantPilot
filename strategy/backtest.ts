import type { StockSeries, DailyBar, StockMeta } from '../src/shared/types/stock';
import type {
  Trade,
  BacktestResult,
  BacktestOptions,
  BacktestExitContext,
} from '../src/shared/types/backtest';
import type { StrategyId } from '../src/shared/types/signal';
import type { ConfigSnapshot, PoolInfo } from '../src/shared/types/audit';
import type {
  OrderRecord,
  OrderEvent,
  OrderEventType,
  BacktestOrderBook,
} from '../src/shared/types/order';
import type { StrategyBase } from './StrategyBase';
import { limitUpRatio, isLimitUpStrict, isOneWordLimitUpStrict } from './indicators';
import {
  DEFAULT_DELIST_TAIL_DAYS,
  isNoLimitDate,
  resolveDelistWindowOfBars,
} from './delistGuard';
import { impactOf, DEFAULT_IMPACT_COEF } from './paperFill';
import {
  DEFAULT_LIMIT_DOWN_DECAY,
  DEFAULT_VOL_REF,
  DEFAULT_VOL_WINDOW,
  liquidityFactorOf,
  sellableShares as computeSellableShares,
  streakSeriesOf,
  volMultiplierOf,
  volSeriesOf,
} from './liquidity';
import { gateBuy, sanitizeRiskLimits, LOT_SIZE, type RiskLimits, type RiskState } from '../src/shared/riskGate';
import { rankScoreOf } from './scoring';
import { annotateStrategyScore, strategyScoreOf } from './strategyScore';
import { applyEvent, rebuildFromEvents } from './orderMachine';
// v0.9.49（实现 3 · 回测-实盘一致性层）：信号生成统一到纯函数 generate_signals，
// 回测与仿真共用同一份判定。★ 排序键在此**显式声明**为 rankScoreOf（与实盘榜单同一真源），
// 不依赖 generate_signals 的缺省值 —— 本段行为与 v0.9.48 严格等价。
import { generate_signals } from './engine/signals';

export interface BacktestRange {
  startDate: string;
  endDate: string;
}

/** 回测附带的上游上下文（v0.9.39）：配置快照与池子口径，直接进结果，供事后审计 */
export interface BacktestContext {
  configSnapshot?: ConfigSnapshot;
  poolInfo?: PoolInfo;
}

// 持仓天数一律按「交易日」计（索引差），不按自然日。
// 审计修复 2026-11-29（详见 docs/AUDIT_2026-11-29.md）：
//  P0-1 T+1：原实现建仓当日即进入退出循环 → 当日买当日卖（holdingDays=0），制度性错误。
//  P0-2 涨跌停：原实现从不检查涨停买不进/跌停卖不出 → 僵尸成交，虚高收益。
//  P1   印花税缺失：A 股卖出千 1，是与佣金同量级的单边成本。
//  P1   最低佣金 5 元未实现；止损止盈理想价成交过乐观；区间结束未强平。
// 审计修复 2026-12-01（静态审计维度 3/4 的整改，v0.9.39）：
//  P0-3 回测口径 ≠ 实盘口径：实盘是「按综合评分排 Top-N」，回测却是「按池序先到先买、单票 95% 满仓」。
//       现新增 selectionMode='topN'：按评分排序、单票仓位 positionPct、持仓上限 maxPositions；
//       旧的 firstCome 保留但必须在结果 notes 里标明「不可实盘复现」。
//  P1   无容量约束：买入量只受现金约束，不看当日成交量 → 小盘股上的收益全是纸面幻觉。
//       现按 maxVolumePct 截断，并把被截断的次数如实计数。
//  P1   无前置风控：单票上限/总仓位/持仓数/单日熔断全部缺失 → 现在每笔买入前过 RiskGate。
// 审计修复 2026-12-01（第二轮，v0.9.40：把 B3「回测≠实盘」根治到底）：
//  P0-4 回测与实盘仍是两套账：回测直接改 cash/positions 变量，没有订单、没有事件流水。
//       现在每笔成交/拒绝都落成「订单 + append-only 事件」，状态由 orderMachine.applyEvent 推进，
//       收尾用 rebuildFromEvents 从零重放自校验 —— 回测＝一次快速重放的模拟台账，
//       与实盘台账共用同一套状态机（出问题用同一套办法复算）。
// 审计修复 2026-12-01（第三轮，v0.9.41：退市前成交建模 —— 历史收益仍偏乐观的主要来源）：
//  P0-5 「数据结束」被一律当成「可以按收盘价平仓」：真实世界里退市股最后那根 K 线
//       往往是一字跌停（收盘=最低），那天根本卖不掉，而原实现恰好在这一分支**跳过跌停检查**
//       直接用收盘价强平 —— 等于给了一个不可能成交的退出价。
//       现在：识别「数据结束于退市日附近」的已退市标的 → 退市前 N 个交易日视为退市整理期 →
//       ① 整理期内禁止建新仓（拦下并留痕，不制造假成交）；
//       ② 整理期内单日可卖量 ≤ 当日成交量 × 比例（流动性枯竭，卖不完就顺延）；
//       ③ 整理期末仍跌停封死 → 按最后可得收盘价**强制清算**，但必须计入 `delistForcedExits`
//          并在 notes 里写明「这是最乐观假设，真实退市后残值远低于此」。
//       另修一处台账隐患：末根建仓受 T+1 限制无法在循环内平仓时，收尾兜底结算，
//       否则「买入股数 ≠ 卖出股数」会让 verifyLedger 静默失败。

const DEFAULT_STAMP_TAX = 0.001;
const DEFAULT_MIN_COMMISSION = 5;
/** 止损额外滑点：日线无法还原日内路径，对理想止损价加一层惩罚，保守估计 */
const STOP_EXTRA_SLIP = 0.002;

/**
 * 退市整理期长度（交易日）。
 * 2020 年退市新规后，沪深主板 / 创业板 / 科创板的退市整理期均为 15 个交易日
 * （此前主板为 30 个）。常量与判定统一放在 strategy/delistGuard.ts，
 * 让回测、paper 结算、选股层共用同一份口径 —— 三处各写一套必然分叉，且分叉不报错。
 */
const DEFAULT_DELIST_VOLUME_FACTOR = 0.2;

/** 卖出原因 */
type ExitReason =
  | 'stopLoss'
  | 'takeProfit'
  | 'holdTimeout'
  | 'endOfData'
  | 'endOfRange'
  /** v0.9.41：退市整理期结束仍卖不掉，被迫按最后可得收盘价清算（最乐观假设） */
  | 'delistForced'
  /** v0.9.63：策略级 exitRule 触发的自定义卖出（默认不注入 = 永不出现） */
  | 'customExit';

interface Position {
  entryDate: string;
  entryPrice: number;
  qty: number;
  /** v0.9.46：该仓位由哪个信号日生成（T 日），成交在 T+1 开盘；逐笔写进 Trade.signalDate */
  signalDate: string;
  /** v0.9.40：建仓对应的买入订单号（成交可逐笔回溯到订单与事件） */
  buyOrderId?: number;
}

/**
 * 通用回测器：多标的、多头。
 *
 * 两种选择模式（v0.9.39）：
 *  - `topN`（默认，对齐实盘）：当日全部信号按评分降序排队，受「持仓上限 + 单票仓位 + 总仓位 + 容量」约束；
 *  - `firstCome`（历史口径，保留对比）：按池内顺序先到先买、单票吃掉 95% 现金 —— **不可实盘复现**。
 *
 * 严格杜绝未来函数：generateSignal 只收到 date<=当日 的 K 线；T+1 次日开盘成交。
 * 涨跌停日：涨停不可买入（记 unfillableBuys）、跌停不可卖出（挂入 pendingSell 顺延重试）。
 */
export function runBacktest(
  strategy: StrategyBase,
  pool: StockSeries[],
  options: BacktestOptions,
  range?: BacktestRange,
  ctx?: BacktestContext,
): BacktestResult {
  const allDates = Array.from(
    new Set(pool.flatMap((s) => s.bars.map((b) => b.date))),
  ).sort();
  const dateIdx = new Map<string, number>(allDates.map((d, i) => [d, i]));
  const idxOf = (d: string): number => dateIdx.get(d) ?? -1;
  const barByDate = new Map<string, Map<string, DailyBar>>();
  /** v0.9.63：仅在注入 exitRule 时保存原序列，供自定义出场按「截至当日」截断读取 */
  const barsByCode = new Map<string, readonly DailyBar[]>();
  const lastBarDate = new Map<string, string>();
  const nameByCode = new Map<string, string>();

  // v0.9.41 退市建模：先算出「哪些标的的数据确实结束在退市日附近」，只有它们才有整理期
  const delistTailDays = Math.max(1, Math.floor(Number(options.delistTailDays ?? DEFAULT_DELIST_TAIL_DAYS)));
  const delistVolumeFactor = Math.max(
    0,
    Math.min(1, Number(options.delistVolumeFactor ?? DEFAULT_DELIST_VOLUME_FACTOR)),
  );
  /**
   * 被迫清算时的残值回收率（默认 1 = 不折价）。
   * 日 K 里没有退市后的实际回收金额，任何折价都是我编的数字 —— 所以默认不乱猜，
   * 只把「还剩几成」这个假设暴露给调用方显式声明（0 = 一文不值，1 = 只做披露）。
   */
  const delistRecoveryRate = Math.max(0, Math.min(1, Number(options.delistRecoveryRate ?? 1)));
  /** code → 退市整理期的日期集合（仅「数据末根 ≈ 退市日」的标的会被收录） */
  const delistTail = new Map<string, Set<string>>();
  const delistOutDate = new Map<string, string>();
  /** v0.9.44：code → 整理期**首日**（该日无涨跌幅限制） */
  const delistFirstDay = new Map<string, string>();
  /**
   * v0.9.45：恐慌流动性与波动率的**逐日序列**（与 bars 等长，按索引取）。
   * ★ 只在启用时才算（默认启用）；关闭时保持旧口径做对照实验。
   */
  const limitDownDecay = Math.max(
    0.01,
    Math.min(1, Number(options.limitDownDecayPct ?? DEFAULT_LIMIT_DOWN_DECAY)),
  );
  const limitDownLiquidity = options.limitDownLiquidity !== false;
  const impactVolRef = Math.max(0.001, Number(options.impactVolRef ?? DEFAULT_VOL_REF));
  const impactVolWindow = Math.max(5, Math.floor(Number(options.impactVolWindow ?? DEFAULT_VOL_WINDOW)));
  /** code → date → bars 下标（取「上一交易日」的 streak/σ 用） */
  const barIdxOf = new Map<string, Map<string, number>>();
  /** code → 每日连续跌停天数（含当日） */
  const streakSeries = new Map<string, number[]>();
  /** code → 每日滚动 σ */
  const volSeries = new Map<string, (number | null)[]>();

  for (const s of pool) {
    if (options.exitRule) barsByCode.set(s.meta.code, s.bars);
    const m = new Map<string, DailyBar>();
    const idx = new Map<string, number>();
    for (let i = 0; i < s.bars.length; i += 1) {
      const b = s.bars[i]!;
      m.set(b.date, b);
      idx.set(b.date, i);
    }
    barByDate.set(s.meta.code, m);
    barIdxOf.set(s.meta.code, idx);
    nameByCode.set(s.meta.code, s.meta.name);
    if (s.bars.length) lastBarDate.set(s.meta.code, s.bars[s.bars.length - 1].date);

    // v0.9.44：窗口判定统一走 delistGuard（与 paper 结算、选股层同一份口径）
    const win = resolveDelistWindowOfBars(s.bars, s.meta.outDate, delistTailDays);
    if (win) {
      delistTail.set(s.meta.code, new Set(win.dates));
      delistOutDate.set(s.meta.code, win.outDate);
      delistFirstDay.set(s.meta.code, win.firstDay);
    }

    /**
     * v0.9.45：连续跌停序列 + 滚动波动率序列（全池一次性正序算好，O(N)）。
     * ★ 无涨跌幅限制日（整理期首日）必须把跌停数链断开 —— 那天没有「跌停」概念，
     *   否则整理期首日的大跌会被当成跌停第一天，凭空给出一个缩量惩罚。
     * ★ 两条序列无条件算：只在真正用到时才起作用的判断（impactCoef/开关）放在使用点上，
     *   免得「先算哪条」依赖于参数声明顺序 —— 那个顺序错误编译器不一定报得出来。
     */
    const firstDay = delistFirstDay.get(s.meta.code);
    streakSeries.set(
      s.meta.code,
      streakSeriesOf(s.bars, s.meta.code, s.meta.name, (d) => isNoLimitDate(firstDay, d)),
    );
    volSeries.set(s.meta.code, volSeriesOf(s.bars, impactVolWindow));
  }

  /** 该股是否为「已退市且数据结束于退市日附近」的标的 */
  const isDelisting = (code: string): boolean => delistTail.has(code);
  /** 该日是否落在该股的退市整理期内 */
  const inDelistTail = (code: string, date: string): boolean => delistTail.get(code)?.has(date) ?? false;

  const holdDays = Math.max(1, Math.floor(options.holdDays || 5));
  /** v0.9.63：最小持仓周期（下限），0 = 关闭；必须 ≤ holdDays 才有意义，否则恒被 holdTimeout 覆盖 */
  const minHoldDays = Math.max(0, Math.floor(Number(options.minHoldDays ?? 0)));
  const tradingDates = range
    ? allDates.filter((d) => d >= range.startDate && d <= range.endDate)
    : allDates;
  const lastRangeDate = tradingDates[tradingDates.length - 1] ?? '';
  // 默认既有行为（respectLimitUpDown 未显式关闭）即启用涨跌停约束
  const respectLimit = options.respectLimitUpDown !== false;
  const stampTax = options.stampTaxRate ?? DEFAULT_STAMP_TAX;
  const minCommission = options.minCommission ?? DEFAULT_MIN_COMMISSION;

  // v0.9.39：选择模式与风控/容量参数（缺省即「对齐实盘」的保守口径）
  const selectionMode: 'firstCome' | 'topN' = options.selectionMode === 'firstCome' ? 'firstCome' : 'topN';
  const riskLimits: RiskLimits = sanitizeRiskLimits(options.riskLimits);
  const positionPct = Math.max(0, Math.min(1, Number(options.positionPct ?? riskLimits.maxSinglePct)));
  const maxPositions = Math.max(1, Math.floor(Number(options.maxPositions ?? riskLimits.maxPositions)));
  const maxVolumePct = Math.max(0, Math.min(1, Number(options.maxVolumePct ?? 0.05)));
  /** v0.9.44：冲击成本系数（0 = 关闭） */
  const impactCoef = Math.max(0, Number(options.impactCoef ?? DEFAULT_IMPACT_COEF));

  let cash = options.initialCapital;
  const positions = new Map<string, Position>();
  const pendingBuy: { code: string; signalDate: string; score: number }[] = [];
  /** 跌停卖不出去的仓位：{code, reason}，逐日重试直到打开跌停/数据结束 */
  const pendingSell: { code: string; reason: ExitReason }[] = [];
  const equityCurve: { date: string; equity: number }[] = [];
  const trades: Trade[] = [];
  let unfillableBuys = 0;
  let blockedSells = 0;
  let signalsGenerated = 0;
  let riskBlockedBuys = 0;
  let capacityCapped = 0;
  let capacityUnknown = 0;
  /* v0.9.41 退市建模计数器（全部如实回报，不静默吞掉） */
  /** 整理期内被禁止建仓的信号数 */
  let delistBuyBlocked = 0;
  /** 整理期内因跌停封死 / 流动性不足而卖不掉的次数 */
  let delistBlockedSells = 0;
  /** 整理期内因流动性不足只能部分卖出的次数 */
  let delistPartialSells = 0;
  /** v0.9.45：非整理期因**连续跌停缩量**而一股都卖不掉的次数 */
  let liquidityBlockedSells = 0;
  /** v0.9.45：非整理期因连续跌停缩量只能部分卖出的次数 */
  let liquidityPartialSells = 0;
  /** 被迫按最后可得收盘价清算的笔数（⚠️ 这是最乐观假设，不是真实可成交价） */
  let delistForcedExits = 0;
  /** 被迫清算的股数合计 */
  let delistTrappedQty = 0;
  /**
   * v0.9.48：开盘价缺失/非正时退化用收盘价结算的笔数。
   * 这是**数据异常边界**，必须如实计数并写进 notes，不静默把「退化」当正常开放价成交。
   */
  let exitOpenFallbacks = 0;

  /* ---------- v0.9.40 回测内部订单台账 ---------- */
  const emitOrders = options.emitOrders !== false;
  const orders: OrderRecord[] = [];
  const events: OrderEvent[] = [];
  // 台账只在本函数内存里，id 用递增序号即可（不落库，故不依赖数据库自增）
  let orderSeq = 0;
  let eventSeq = 0;
  const ledgerIssues: string[] = [];
  const namesOf = (code: string): string => nameByCode.get(code) ?? code;

  /** 建单：submitted + 一条 submit 事件（submit 不参与状态迁移，只留痕） */
  const openOrder = (
    code: string,
    side: 'buy' | 'sell',
    qty: number,
    at: string,
    note: string,
  ): OrderRecord => {
    orderSeq += 1;
    eventSeq += 1;
    const rec: OrderRecord = {
      id: orderSeq,
      code,
      name: namesOf(code),
      side,
      status: 'submitted',
      orderQty: qty,
      filledQty: 0,
      avgFillPrice: null,
      limitPrice: null,
      source: 'signal',
      note,
      mode: 'paper',
      createdAt: at,
      updatedAt: at,
    };
    orders.push(rec);
    events.push({ id: eventSeq, orderId: rec.id, type: 'submit', at, qty: 0, price: null, reason: note });
    return rec;
  };

  /**
   * 推进订单：唯一入口。状态只由 orderMachine 决定，绝不在这里手写 status。
   * 被状态机拒绝时记入 ledgerIssues（收尾会汇总成 replayConsistent=false）。
   */
  const advanceOrder = (
    rec: OrderRecord,
    type: OrderEventType,
    qty: number,
    price: number | null,
    at: string,
    reason = '',
  ): boolean => {
    const r = applyEvent(
      { status: rec.status, orderQty: rec.orderQty, filledQty: rec.filledQty, avgFillPrice: rec.avgFillPrice },
      { type, qty, price },
    );
    if (!r.ok) {
      ledgerIssues.push(`订单 #${rec.id} ${rec.code} 事件 ${type} 被状态机拒绝：${r.error}`);
      return false;
    }
    rec.status = r.core.status;
    rec.filledQty = r.core.filledQty;
    rec.avgFillPrice = r.core.avgFillPrice;
    rec.updatedAt = at;
    eventSeq += 1;
    const isFill = type === 'fill' || type === 'partialFill';
    events.push({
      id: eventSeq,
      orderId: rec.id,
      type,
      at,
      qty: isFill ? qty : 0,
      price: isFill ? price : null,
      reason,
    });
    return true;
  };

  const commission = (amount: number): number =>
    Math.max(amount * options.commissionRate, minCommission);

  /**
   * 该 bar 是否涨停封板（买不进）/ 跌停封死（卖不出）。
   * v0.9.44：退市整理期**首日无涨跌幅限制**，不存在「板」这回事 ——
   * 那天的一字形态是极端涨跌（常常 -50% 以上），但盘口是活的，不能判成「卖不掉」。
   */
  const noLimitAt = (code: string, date: string): boolean => isNoLimitDate(delistFirstDay.get(code), date);
  const isBuyBlocked = (code: string, bar: DailyBar): boolean =>
    respectLimit &&
    !noLimitAt(code, bar.date) &&
    isLimitUpStrict(bar, limitUpRatio(code, nameByCode.get(code) ?? ''));
  const isSellBlocked = (code: string, bar: DailyBar): boolean => {
    if (!respectLimit || noLimitAt(code, bar.date)) return false;
    const ratio = limitUpRatio(code, nameByCode.get(code) ?? '');
    // 跌停封死：收盘=最低 且 跌幅到位（用 isLimitUpStrict 的对称式判断跌停）
    const limitPrice = Math.round(bar.preClose * (1 - ratio) * 100) / 100;
    const atLimit = bar.close <= limitPrice + 1e-9 || bar.close / bar.preClose - 1 <= -(ratio - 0.0018);
    return atLimit && bar.close <= bar.low + 1e-6;
  };

  /** 按当日收盘估值的权益（含现金） */
  const equityAt = (date: string): number => {
    let eq = cash;
    for (const [code, pos] of positions) {
      const bm = barByDate.get(code)?.get(date);
      if (bm) eq += pos.qty * bm.close;
    }
    return eq;
  };
  const positionValueAt = (date: string): number => {
    let v = 0;
    for (const [code, pos] of positions) {
      const bm = barByDate.get(code)?.get(date);
      if (bm) v += pos.qty * bm.close;
    }
    return v;
  };

  /**
   * v0.9.45：某交易日**开盘前就已经知道**的连续跌停天数与波动率。
   * ★ 一律取「上一交易日」的值：今天能卖多少、冲击多大，取决于开盘前掌握的信息。
   *   拿当日收盘去判「今天是不是跌停」再决定今天卖不卖得掉，是标准的未来函数。
   */
  const priorIdxOf = (code: string, date: string): number => {
    const i = barIdxOf.get(code)?.get(date);
    return i === undefined ? -1 : i - 1;
  };
  const priorStreakOf = (code: string, date: string): number => {
    if (!limitDownLiquidity) return 0;
    const i = priorIdxOf(code, date);
    if (i < 0) return 0;
    return streakSeries.get(code)?.[i] ?? 0;
  };
  const priorSigmaOf = (code: string, date: string): number | null => {
    const i = priorIdxOf(code, date);
    if (i < 0) return null;
    return volSeries.get(code)?.[i] ?? null;
  };
  /** 当日该股的流动性折减 —— 同一个 factor 同时喂「可卖多少股」与「冲击的参与率分母」 */
  const liquidityAt = (code: string, date: string, volume: number): { factor: number; effectiveVolume: number } => {
    const f = liquidityFactorOf({
      limitDownStreak: priorStreakOf(code, date),
      inDelistWindow: inDelistTail(code, date),
      delistVolumeFactor,
      decay: limitDownDecay,
      limitDownLiquidity,
    });
    const v = Number(volume);
    return { factor: f.factor, effectiveVolume: Number.isFinite(v) && v > 0 ? v * f.factor : 0 };
  };

  /**
   * 整理期 + 连续跌停缩量后单日可卖出的股数上限。
   * v0.9.45：折减口径统一走 strategy/liquidity（与 paper 日常结算是同一份函数），
   * 本函数只负责把回测侧的几个上下文（整理期、上一交易日的跌停数）喂进去。
   * 卖出不要求整手（A 股允许零股卖出），故不取整到 100。
   */
  const sellableShares = (code: string, date: string, want: number, volume: number): number =>
    computeSellableShares({
      want,
      volume,
      limitDownStreak: priorStreakOf(code, date),
      inDelistWindow: inDelistTail(code, date),
      delistVolumeFactor,
      decay: limitDownDecay,
      limitDownLiquidity,
    }).qty;

  /**
   * 被迫清算价 = 最后可得收盘价 ×(1-滑点) × 残值回收率。
   * 回收率默认 1（只做披露、不折价）；调小即按「退市后只剩几成」的假设重算，
   * 这是本版唯一允许「让收益变难看」的旋钮，且由调用方显式声明，不由我替他决定。
   *
   * 下限取 A 股最小价格单位 0.01 元：回收率设 0 时「0 元成交」在账务上不成立
   * （状态机会以「成交价必须为正数」拒单，台账随即自校验失败），
   * 而 0.01 元实质上已等于一文不值，不会把保守假设变乐观。
   */
  const forcedExitPrice = (bm: DailyBar): number =>
    Math.max(0.01, bm.close * (1 - options.slippage) * delistRecoveryRate);

  /**
   * v0.9.48（阶段二测试 4 WARN 的诚实性修复）：可实盘复现的**收盘后决策退出价**。
   *
   * 原实现 holdTimeout / endOfRange / endOfData 一律按 `bm.close`（T 日收盘价）成交：
   * 「持有到期 / 区间末日 / 数据末根」都是**收盘后**才判定、却按那个收盘价记账 ——
   * 收盘前根本不知道收盘价，属不可实盘复现的理想假设（阶段一 B3、阶段二测试 4 点名）。
   *
   * 改为 `bm.open`（T 日开盘价）的依据：
   *  · 三者的触发条件分别是「持有天数到期」「回测区间末日」「个股数据末根」，
   *    全部由交易日历 / 数据边界决定，在 T 日**开盘前即已知**，不依赖任何 T 日盘中或收盘信息；
   *  · 开盘价在开盘瞬间可知，按它挂单成交做得到，与买入腿「T+1 开盘」、
   *    止损「min(open, 止损价)」、跌停顺延重试「open」同属一类可复现口径；
   *  · 相比「延迟到 T+1 开盘」方案，不需要新增延迟队列、不改持仓跨日状态、
   *    不与次日止损/止盈优先级冲突；且**末根也有开盘价**，「无次日 bar」的退化边界不存在。
   *
   * ⚠️ 残余边界（如实披露，不伪装成真实策略卖出）：endOfData / endOfRange 的末根平仓是
   *    回测数据边界的**记账动作**，隐含「提前知道这是最后一根 K 线」这一无法消除的回测近似；
   *    delistForced 仍按 forcedExitPrice（最后收盘价 × 残值率）记账，口径不同、不动。
   *
   * qfq 极端价 / 开盘价缺失时退化为收盘价并计数（没有开盘价就不编数字）。
   */
  const exitOpenPrice = (bm: DailyBar): number => {
    const usable = Number.isFinite(bm.open) && bm.open > 0;
    if (!usable) exitOpenFallbacks += 1;
    return (usable ? bm.open : bm.close) * (1 - options.slippage);
  };

  /**
   * 平仓结算（含印花税 + 最低佣金 + netPnl 口径），支持**部分成交**。
   *
   * v0.9.41：从「一次性整仓平掉」改成按 qty 结算，是因为退市整理期一天卖不完
   * （流动性枯竭），必须允许「今天卖掉一部分、剩下的顺延」。
   * 部分成交时买入成本按股数比例分摊，Trade 的 pnlPct 口径与整仓时保持一致。
   */
  /** v0.9.63：customExit 的明细原因，由退出判定点写入、settleExit 读取；每个持仓判定前重置 */
  let pendingExitDetail: string | undefined;

  const settleExit = (
    code: string,
    pos: Position,
    date: string,
    exitPrice: number,
    qty: number,
    reason: ExitReason,
  ): void => {
    const sellQty = Math.min(Math.max(0, Math.floor(qty)), pos.qty);
    if (sellQty <= 0) return;
    // ★ v0.9.44 冲击成本：卖出参与率越高，成交价越差（只向不利方向）。
    //   成交量缺失时不施加 —— 没有分母就不编数字。
    // ★ v0.9.45：分母换成**有效成交量**（跌停缩量后真正能成交的量），并乘波动率乘数。
    //   用原始成交量做分母会系统性低估冲击：缩量之后同样是 1000 股，占「能成交的量」的比例更高。
    // ★ v0.9.45 口径修正：被迫清算（delistForced）是「一字跌停封死、全天无卖出机会」之后的
    //   **虚拟记账**，代码已经判定当天卖不掉，就不存在「我成交了多少股、占盘口多少比例」。
    //   若再按被缩量打到近乎为零的有效成交量算参与率，会得出接近 100% 的参与率并扣掉
    //   两成价格 —— 那等于把「卖不掉」和「砸盘吃光枯竭盘口」两个互斥假设同时用上。
    //   它的价格由 forcedExitPrice（收盘价 × 滑点 × 残值回收率）给定，残值折价本就应由
    //   delistRecoveryRate 显式表达，不在这里重复扣一次。
    const isVirtualLiquidation = reason === 'delistForced';
    const rawVol = Number(barByDate.get(code)?.get(date)?.volume ?? 0);
    const liq = liquidityAt(code, date, rawVol);
    const sellImpact = isVirtualLiquidation
      ? 0
      : impactOf(
        sellQty,
        liq.effectiveVolume > 0 ? liq.effectiveVolume : null,
        impactCoef,
        volMultiplierOf(priorSigmaOf(code, date), impactVolRef),
      );
    const px = Math.max(1e-6, exitPrice * (1 - sellImpact));
    const gross = sellQty * px;
    const fee = commission(gross);
    const stamp = gross * stampTax; // 印花税仅卖出收取
    const net = gross - fee - stamp;
    cash += net;
    const buyGross = sellQty * pos.entryPrice;
    const buyFee = commission(buyGross);
    const buyCost = buyGross + buyFee;
    const netPnl = net - buyCost;
    // v0.9.40：卖出同样走订单（submit → accept → fill），订单号回填到 Trade 便于回溯
    let sellOrderId: number | undefined;
    if (emitOrders) {
      const so = openOrder(code, 'sell', sellQty, date, `卖出委托：${reason}`);
      if (advanceOrder(so, 'accept', 0, null, date, '撮合受理')) {
        advanceOrder(so, 'fill', sellQty, px, date, reason);
      }
      sellOrderId = so.id;
    }
    trades.push({
      code,
      name: nameByCode.get(code) ?? code,
      entryDate: pos.entryDate,
      entryPrice: pos.entryPrice,
      qty: sellQty,
      exitDate: date,
      exitPrice: px,
      // 收益率与资金结算同一口径：净收益 / 含佣金买入成本
      pnlPct: buyCost > 0 ? netPnl / buyCost : 0,
      netPnl,
      holdingDays: Math.max(0, idxOf(date) - idxOf(pos.entryDate)),
      reason,
      buyOrderId: pos.buyOrderId,
      sellOrderId,
      signalDate: pos.signalDate,
      exitDetail: reason === 'customExit' ? pendingExitDetail : undefined,
    });
    if (sellQty >= pos.qty) positions.delete(code);
    else pos.qty -= sellQty;
  };

  /** 整仓平掉（常规路径的便捷包装，行为与原 closePosition 一致） */
  const closePosition = (
    code: string,
    pos: Position,
    date: string,
    exitPrice: number,
    reason: ExitReason,
  ): void => {
    settleExit(code, pos, date, exitPrice, pos.qty, reason);
  };

  let prevEquity: number | null = null;

  // 性能修复（v0.9.25）：range 指定时只遍历区间内交易日。
  // 原实现遍历全库日期再靠 inRange 跳过，walk-forward 多窗口会把全区间重复扫 N 倍。
  // 区间外日期原本只执行空挂单/空退出，跳过完全等价；idxOf 仍用全局索引，T+1/持有天数口径不变。
  for (const date of range ? tradingDates : allDates) {
    const inRange = !range || (date >= range.startDate && date <= range.endDate);
    // 当日开盘权益基准（用于单日亏损熔断）：取上一交易日收盘权益，首日退化为初始资金
    const dayStartEquity = prevEquity ?? options.initialCapital;

    // 1) 执行 T+1 挂单（次日开盘成交）；涨停封板/风控拦截都落成「被拒订单」，不再静默丢弃
    if (pendingBuy.length) {
      for (const pb of pendingBuy) {
        const bm = barByDate.get(pb.code)?.get(date);
        if (!bm) continue;
        if (positions.has(pb.code) || cash <= 0) continue;
        if (!Number.isFinite(bm.open) || bm.open <= 0) continue; // qfq 极端价保护
        // 阶段二·动态作弊检测对照口径：signalClose 用「信号当日收盘价」成交（乐观、不可实盘复现），
        // 其余一切条件（封板判定/容量/风控/退出）都仍按当日 bar 走，保持与 nextOpen 唯一变量差异。
        // 缺省 nextOpen = 次日开盘，生产行为不变。
        const signalBar = options.fillPriceMode === 'signalClose'
          ? barByDate.get(pb.code)?.get(pb.signalDate)
          : null;
        const rawPx = signalBar && Number.isFinite(signalBar.close) && signalBar.close > 0
          ? signalBar.close
          : bm.open;
        const price = rawPx * (1 + options.slippage);
        const equity = equityAt(date);
        const state: RiskState = {
          equity,
          positionValue: positionValueAt(date),
          positionCount: positions.size,
          dayStartEquity,
        };
        // firstCome 口径：单票吃 95% 现金（历史口径，保留对比用）
        // topN 口径：单票按 positionPct × 权益，与入场体检默认仓位一致
        const budgetCap =
          selectionMode === 'firstCome' ? cash * 0.95 : equity * positionPct;
        const qtyByBudget = Math.floor(budgetCap / (price * LOT_SIZE)) * LOT_SIZE;
        // 委托量 = 预算内可买的整手数：「下单意图」先落单，后续被削减时如实记部分成交
        const orderRec =
          emitOrders && qtyByBudget >= LOT_SIZE
            ? openOrder(pb.code, 'buy', qtyByBudget, date, `信号日 ${pb.signalDate}，评分 ${pb.score.toFixed(1)}`)
            : null;

        // v0.9.41：退市整理期禁止建新仓 —— 整理期连续跌停、流动性枯竭、退市后残值不确定，
        // 让策略在这里买进来再「按收盘价卖掉」是自欺。拦下并留痕，不制造假成交。
        if (inDelistTail(pb.code, date)) {
          delistBuyBlocked++;
          if (orderRec) {
            advanceOrder(orderRec, 'reject', 0, null, date, '处于退市整理期，禁止建新仓（流动性枯竭 + 退市后残值不确定）');
          }
          continue;
        }
        if (isBuyBlocked(pb.code, bm) || isOneWordLimitUpStrict(bm, limitUpRatio(pb.code, namesOf(pb.code)))) {
          unfillableBuys++;
          if (orderRec) advanceOrder(orderRec, 'reject', 0, null, date, '涨停/一字板封死，买不进（信号作废）');
          continue; // 涨停买不进，信号作废（如实计数，不静默丢弃）
        }
        const gate = gateBuy({
          state,
          limits: { ...riskLimits, maxSinglePct: selectionMode === 'firstCome' ? 1 : positionPct, maxPositions },
          price,
          maxVolumePct,
          volumeShares: bm.volume,
        });
        if (!gate.allowed) {
          riskBlockedBuys++;
          if (orderRec) advanceOrder(orderRec, 'reject', 0, null, date, gate.reason);
          continue;
        }
        // 容量信息缺失（volume=0）时如实计数，不假装有约束也没假装没有
        if (!(bm.volume > 0)) capacityUnknown++;
        let qty = Math.min(qtyByBudget, gate.maxQty);
        if (qty > 0 && qty < qtyByBudget && qtyByBudget > 0) capacityCapped++;
        // ★ v0.9.44 冲击成本：成交价按参与率平方根劣化（买方更贵）。
        //   注意「部分成交的价格劣化」是自动成立的：参与率按**实际成交股数**算，
        //   被容量截断到一半时只承担一半的冲击，不是一刀切。
        let buyPx = price;
        // v0.9.45：波动率乘数按「上一交易日」的 σ 算好（当日开盘前已知），循环内不变
        const buyVolMult = volMultiplierOf(priorSigmaOf(pb.code, date), impactVolRef);
        const recalc = (): void => {
          buyPx = price * (1 + impactOf(qty, bm.volume, impactCoef, buyVolMult));
        };
        recalc();
        // 价格被自己推高后可能超出可用现金（预算原本按未劣化价算）→ 逐手回退并重算参与率
        while (qty >= LOT_SIZE && qty * buyPx + commission(qty * buyPx) > cash + 1e-6) {
          qty -= LOT_SIZE;
          recalc();
        }
        if (qty >= LOT_SIZE) {
          cash -= qty * buyPx + commission(qty * buyPx); // 佣金（买入无印花税）
          positions.set(pb.code, { entryDate: date, entryPrice: buyPx, qty, signalDate: pb.signalDate, buyOrderId: orderRec?.id });
          if (orderRec) {
            advanceOrder(orderRec, 'accept', 0, null, date, '撮合受理');
            if (qty < qtyByBudget) {
              advanceOrder(orderRec, 'partialFill', qty, buyPx, date, gate.reason);
              advanceOrder(
                orderRec,
                'cancel',
                0,
                null,
                date,
                `剩余 ${qtyByBudget - qty} 股未成交（容量/额度约束，如实撤单而非假装全成）`,
              );
            } else {
              advanceOrder(orderRec, 'fill', qty, buyPx, date, '全部成交');
            }
          }
        } else if (orderRec) {
          advanceOrder(orderRec, 'reject', 0, null, date, `可成交股数 ${qty} 不足 1 手`);
        }
      }
      pendingBuy.length = 0;
    }

    // 2) 持仓退出（止损 / 止盈 / 超时 / 末根强平 / 区间结束强平）
    //    ★ P0-1 守卫：买入当日（含同日挂单成交的仓位）不可卖出，T+1 制度
    for (const [code, pos] of [...positions]) {
      if (idxOf(date) <= idxOf(pos.entryDate)) continue;
      const bm = barByDate.get(code)?.get(date);
      if (!bm) continue;

      const stopPrice = pos.entryPrice * (1 - options.stopLossPct);
      const tpPrice =
        options.takeProfitPct > 0 ? pos.entryPrice * (1 + options.takeProfitPct) : Infinity;
      let exitPrice: number | null = null;
      let reason: ExitReason | '' = '';
      pendingExitDetail = undefined;
      const heldDays = idxOf(date) - idxOf(pos.entryDate);

      if (date === lastBarDate.get(code)) {
        // v0.9.48：末根平仓改 T 日开盘价（数据末根是开盘前已知的日历/数据事实，不是收盘后才知道的收盘价）
        exitPrice = exitOpenPrice(bm);
        reason = 'endOfData';
      } else if (date === lastRangeDate && range) {
        exitPrice = exitOpenPrice(bm);
        reason = 'endOfRange';
      } else if (bm.low <= stopPrice) {
        // 止损额外滑点：跳空低开取 open（保守），否则理想止损价再打折
        exitPrice =
          Math.min(bm.open, stopPrice) * (1 - options.slippage - STOP_EXTRA_SLIP);
        reason = 'stopLoss';
      } else if (heldDays < minHoldDays) {
        // v0.9.63 最小持仓周期：止损/强平之外一律不卖（包括止盈与策略自定义卖出）。
        // ★ 这是「下限」，与 holdDays 的「上限」语义相反；两者都未启用时本分支恒 false。
        exitPrice = null;
        reason = '';
      } else {
        // v0.9.63 策略级出场：只在最小周期满足后询问。
        // ★ 时间口径：ctx.bars 严格截断到 T-1（不含当日 bar）—— T-1 收盘后决策、
        //   T 日开盘价成交。若把当日 high/close 传进去再按当日 open 成交就是未来函数。
        // ★ 缺省不注入 exitRule 时 custom 恒 null，下面两分支与改造前逐字等价。
        let custom: ReturnType<NonNullable<BacktestOptions['exitRule']>> = null;
        if (options.exitRule) {
          const bars = barsByCode.get(code) ?? [];
          const i = barIdxOf.get(code)?.get(date);
          const ctx: BacktestExitContext = {
            code,
            name: nameByCode.get(code) ?? code,
            date,
            entryDate: pos.entryDate,
            heldDays,
            entryPrice: pos.entryPrice,
            qty: pos.qty,
            // i 是「当日」在 bars 里的下标；slice(0, i) 排除当日，最后一根 = T-1
            bars: i === undefined ? bars : bars.slice(0, i),
          };
          custom = options.exitRule(ctx);
        }
        if (custom?.exit) {
          // open 口径 = 开盘前即可判定；close 口径仅供研究，不可实盘复现
          exitPrice = custom.priceMode === 'close'
            ? bm.close
            : exitOpenPrice(bm);
          reason = 'customExit';
          pendingExitDetail = custom.detail;
        } else if (bm.high >= tpPrice) {
          // 止盈：跳空高开取 open，否则理想止盈价（不加额外惩罚，避免过于保守）
          exitPrice = Math.max(bm.open, tpPrice) * (1 + options.slippage);
          reason = 'takeProfit';
        } else if (heldDays >= holdDays) {
          exitPrice = exitOpenPrice(bm);
          reason = 'holdTimeout';
        }
      }

      if (exitPrice !== null && exitPrice > 0) {
        const delisting = isDelisting(code);
        const isLastBar = date === lastBarDate.get(code);

        // ★ v0.9.41 退市末根：这是最后一次能卖的机会，也恰恰是最可能卖不掉的时刻。
        //   原实现走 endOfData 分支时**跳过跌停检查**，等于白送一个不可能的退出价。
        if (isLastBar && delisting) {
          if (isSellBlocked(code, bm)) {
            // 一字跌停封死：真实世界卖不掉；数据到此为止无法顺延 →
            // 按最后可得收盘价强制清算，并如实计入「被迫按乐观价清算」。
            delistForcedExits++;
            delistTrappedQty += pos.qty;
            settleExit(code, pos, date, forcedExitPrice(bm), pos.qty, 'delistForced');
            continue;
          }
          const cap = sellableShares(code, date, pos.qty, bm.volume);
          if (cap < pos.qty) {
            if (cap > 0) {
              settleExit(code, pos, date, exitPrice, cap, 'endOfData');
              delistPartialSells++;
            }
            // 卖不完的部分同样只能按最后收盘价清算（数据结束，无处顺延）
            const rest = pos.qty;
            if (rest > 0) {
              delistForcedExits++;
              delistTrappedQty += rest;
              settleExit(code, pos, date, forcedExitPrice(bm), rest, 'delistForced');
            }
          } else {
            settleExit(code, pos, date, exitPrice, pos.qty, 'endOfData');
          }
          continue;
        }

        // 跌停封死无法卖出 → 挂入顺延队列，下一个交易日重试
        if (isSellBlocked(code, bm) && reason !== 'endOfData' && reason !== 'endOfRange') {
          pendingSell.push({ code, reason: reason as ExitReason });
          blockedSells++;
          if (inDelistTail(code, date)) delistBlockedSells++;
          continue;
        }
        // 流动性不足 → 只能卖掉一部分，剩余顺延（真实整理期一天卖不完；
        // v0.9.45 起连续跌停缩量也走这条分支，不再只认「整理期」）
        const capQty = sellableShares(code, date, pos.qty, bm.volume);
        if (capQty <= 0) {
          // ★ v0.9.45 修复：原实现只在整理期内才把「卖不出去」记入顺延队列，
          //   非整理期 capQty=0 时会掉到下面的 `settleExit(0)`（内部直接 return），
          //   结果是「仓位留着、既没卖出也没计数」—— 典型的静默失败。现在一律顺延并计数。
          pendingSell.push({ code, reason: reason as ExitReason });
          blockedSells++;
          if (inDelistTail(code, date)) delistBlockedSells++;
          else liquidityBlockedSells++;
          continue;
        }
        if (capQty < pos.qty) {
          settleExit(code, pos, date, exitPrice, capQty, reason as ExitReason);
          if (inDelistTail(code, date)) delistPartialSells++;
          else liquidityPartialSells++;
          pendingSell.push({ code, reason: reason as ExitReason });
          continue;
        }
        closePosition(code, pos, date, exitPrice, reason as ExitReason);
      }
    }

    // 2b) 跌停顺延卖出重试：当日打开跌停即按开盘价卖出
    if (pendingSell.length) {
      const retry = [...pendingSell];
      pendingSell.length = 0;
      for (const ps of retry) {
        const pos = positions.get(ps.code);
        if (!pos) continue; // 已被其他分支平掉
        const bm = barByDate.get(ps.code)?.get(date);
        if (!bm) continue;
        if (isSellBlocked(ps.code, bm)) {
          pendingSell.push(ps); // 继续封死，再顺延
          blockedSells++;
          if (inDelistTail(ps.code, date)) delistBlockedSells++;
          continue;
        }
        // v0.9.41 流动性不足 → 先卖能卖的部分，剩余继续顺延
        // v0.9.45：与 2a) 同一口径（整理期折价 × 连续跌停缩量），计数也按是否整理期分开
        const capQty = sellableShares(ps.code, date, pos.qty, bm.volume);
        if (capQty <= 0) {
          pendingSell.push(ps);
          blockedSells++;
          if (inDelistTail(ps.code, date)) delistBlockedSells++;
          else liquidityBlockedSells++;
          continue;
        }
        if (capQty < pos.qty) {
          settleExit(ps.code, pos, date, bm.open * (1 - options.slippage), capQty, ps.reason);
          if (inDelistTail(ps.code, date)) delistPartialSells++;
          else liquidityPartialSells++;
          pendingSell.push(ps);
          continue;
        }
        closePosition(ps.code, pos, date, bm.open * (1 - options.slippage), ps.reason);
      }
    }

    // 3) 生成信号（仅区间内交易日；末日不开新仓——无法按 T+1 结算）
    //    ★ v0.9.49：统一调用纯函数 generate_signals（回测 / 实盘仿真共用）。
    //      显式传 rankScoreOf，遍历顺序、barsUpTo 切片、hits 计数、
    //      topN 排序（评分降序 + 代码升序）、firstCome 原序，全部与原实现逐句一致。
    //      调用条件（inRange / cash>0 / 非末日）属「时钟与资金」职责，仍由本循环判定。
    if (inRange && cash > 0 && date !== lastRangeDate) {
      // v0.9.62 口径对照：仅当调用方显式要求 strategy 口径时才补策略专属分。
      // ★ annotateStrategyScore 必须吃 generate_signals 传进来的 barsUpTo（已截到决策日），
      //   绝不传全量 bars —— 那等于把决策日之后的 K 线喂给评分，是未来函数。
      // ★ 只包一层 generateSignal，不改命中判定、不改 hits 计数、不改 firstCome 顺序；
      //   唯一变化是 topN 的排序键，便于做「除排序键外完全相同」的对照。
      const strategyRank = options.rankScoreMode === 'strategy';
      const signalSource = strategyRank
        ? {
            generateSignal: (bars: DailyBar[], meta: StockMeta) => {
              const sig = strategy.generateSignal(bars, meta);
              return sig ? annotateStrategyScore(sig, bars) : null;
            },
          }
        : strategy;
      const gen = generate_signals({
        date,
        universe: pool,
        strategy: signalSource,
        heldCodes: [...positions.keys()],
        selectionMode,
        maxPositions,
        rankScore: strategyRank ? strategyScoreOf : rankScoreOf,
        // v0.9.56 排序层：仅按**当前决策日**取打分，缺省 undefined = 零行为影响
        rankScores: options.rankScores?.get(date),
      });
      signalsGenerated += gen.hits;
      for (const h of gen.signals) {
        pendingBuy.push({ code: h.code, signalDate: h.signalDate, score: h.score });
      }
    }

    // 4) 记录权益（仅区间日）
    if (inRange) {
      equityCurve.push({ date, equity: equityAt(date) });
      prevEquity = equityCurve[equityCurve.length - 1]!.equity;
    }
  }

  // 区间结束时若仍有持仓（range 的末根与个股末根不一致的边界），按**开盘价**强平并写 Trade
  // v0.9.48：与 2a 的 endOfRange 同口径，不再用收盘后才知道的收盘价。
  if (range && lastRangeDate) {
    for (const [code, pos] of [...positions]) {
      const bm = barByDate.get(code)?.get(lastRangeDate);
      if (bm && bm.close > 0) {
        closePosition(code, pos, lastRangeDate, exitOpenPrice(bm), 'endOfRange');
      }
    }
  }

  // v0.9.41 收尾兜底：任何仍未平掉的持仓都必须结算，否则「买入股数 ≠ 卖出股数」，
  // 台账自校验会静默失败（末根建仓受 T+1 限制、退市整理期一直卖不掉，都会走到这里）。
  for (const [code, pos] of [...positions]) {
    const last = lastBarDate.get(code) ?? '';
    const bm = last ? barByDate.get(code)?.get(last) : undefined;
    if (bm && bm.close > 0) {
      const forced = isDelisting(code);
      if (forced) {
        delistForcedExits++;
        delistTrappedQty += pos.qty;
      }
      settleExit(code, pos, last, forced ? forcedExitPrice(bm) : exitOpenPrice(bm), pos.qty, forced ? 'delistForced' : 'endOfData');
    } else {
      // 连一根可用收盘价都没有 → 无法结算。如实记入台账问题，不让账悄悄不平。
      ledgerIssues.push(`持仓 ${code} 无可用收盘价，未能结算 ${pos.qty} 股（账实不符，需检查数据完整性）`);
    }
  }

  const startDate = tradingDates[0] ?? '';
  const endDate = tradingDates[tradingDates.length - 1] ?? '';
  // v0.9.40：台账自校验 —— 用事件流水从零重放，逐单比对「重放态 == 当前态」
  const orderBook = emitOrders ? verifyLedger(orders, events, trades, ledgerIssues) : undefined;
  return buildResult(
    strategy.id, startDate, endDate, options, equityCurve, trades,
    {
      unfillableBuys, blockedSells, signalsGenerated, riskBlockedBuys, capacityCapped, capacityUnknown,
      delistBuyBlocked, delistBlockedSells, delistPartialSells, delistForcedExits, delistTrappedQty,
      liquidityBlockedSells, liquidityPartialSells, exitOpenFallbacks,
    },
    {
      selectionMode, riskLimits, positionPct, maxPositions, maxVolumePct,
      delistCount: delistTail.size, delistTailDays, delistVolumeFactor, delistRecoveryRate,
      limitDownDecay, limitDownLiquidity, impactVolRef, impactVolWindow,
    },
    ctx,
    orderBook,
  );
}

/**
 * 台账自校验（纯函数）：回答两个问题
 *  ① 每个订单的事件流水重放，能不能还原它当前的 status / filledQty？
 *  ② 所有买单的成交股数合计，与 trades 的股数合计对不对得上？
 * 任一不成立即 replayConsistent=false，此时结果里的收益数字**不可信**（必须先修状态机再谈策略）。
 */
function verifyLedger(
  orders: OrderRecord[],
  events: OrderEvent[],
  trades: Trade[],
  preIssues: string[],
): BacktestOrderBook {
  const list = [...preIssues];
  const byOrder = new Map<number, OrderEvent[]>();
  for (const e of events) {
    const arr = byOrder.get(e.orderId);
    if (arr) arr.push(e);
    else byOrder.set(e.orderId, [e]);
  }
  let filledQtyTotal = 0;
  for (const o of orders) {
    const evs = byOrder.get(o.id) ?? [];
    if (evs.length === 0) {
      list.push(`订单 #${o.id} ${o.code} 没有任何事件流水`);
      continue;
    }
    const fillSum = evs
      .filter((e) => e.type === 'fill' || e.type === 'partialFill')
      .reduce((s, e) => s + e.qty, 0);
    if (Math.abs(fillSum - o.filledQty) > 1e-9) {
      list.push(`订单 #${o.id} ${o.code} 当前成交 ${o.filledQty} ≠ 流水合计 ${fillSum}`);
    }
    if (o.side === 'buy') filledQtyTotal += fillSum;
    const rp = rebuildFromEvents(
      { orderQty: o.orderQty },
      evs.map((e) => ({ type: e.type, qty: e.qty, price: e.price })),
    );
    if (!rp.ok) {
      list.push(`订单 #${o.id} ${o.code} 重放失败：${rp.error}`);
      continue;
    }
    if (rp.core.status !== o.status) {
      list.push(`订单 #${o.id} ${o.code} 重放状态 ${rp.core.status} ≠ 当前 ${o.status}`);
    }
    if (Math.abs(rp.core.filledQty - o.filledQty) > 1e-9) {
      list.push(`订单 #${o.id} ${o.code} 重放成交 ${rp.core.filledQty} ≠ 当前 ${o.filledQty}`);
    }
  }
  const tradesQty = trades.reduce((s, t) => s + t.qty, 0);
  if (Math.abs(tradesQty - filledQtyTotal) > 1e-9) {
    list.push(`成交股数不一致：trades 合计 ${tradesQty} 股 ≠ 买单成交合计 ${filledQtyTotal} 股`);
  }
  return {
    orders,
    events,
    replayConsistent: list.length === 0,
    issues: list,
    filledQtyTotal,
    note:
      '回测内部 paper 台账：每笔成交与每次拒绝都有订单 + append-only 事件流水，状态由 orderMachine 推进；'
      + 'replayConsistent=true 表示「事件重放能还原每一张订单的当前态」且「成交股数与 trades 完全对上」。'
      + (orders.length === 0 ? '本次区间内未产生任何成交或拒绝订单。' : '')
      + '这不是券商回报，不含真实废单/部分成交推送。',
  };
}

interface Counters {
  unfillableBuys: number;
  blockedSells: number;
  signalsGenerated: number;
  riskBlockedBuys: number;
  capacityCapped: number;
  capacityUnknown: number;
  /* v0.9.41 退市建模 */
  delistBuyBlocked: number;
  delistBlockedSells: number;
  delistPartialSells: number;
  delistForcedExits: number;
  delistTrappedQty: number;
  /* v0.9.45 恐慌缩量（非整理期的连续跌停） */
  liquidityBlockedSells: number;
  liquidityPartialSells: number;
  /** v0.9.48：开盘价缺失/非正，退化用收盘价结算的笔数（数据异常边界，如实计数） */
  exitOpenFallbacks: number;
}

interface ModeInfo {
  selectionMode: 'firstCome' | 'topN';
  riskLimits: RiskLimits;
  positionPct: number;
  maxPositions: number;
  maxVolumePct: number;
  /** 池内「数据结束于退市日附近」的已退市标的数（0 = 本次没碰到退市股，或库内未回填 out_date） */
  delistCount: number;
  delistTailDays: number;
  delistVolumeFactor: number;
  /** 被迫清算时的残值回收率（1 = 只做披露不折价） */
  delistRecoveryRate: number;
  /* v0.9.45 恐慌缩量 + 波动率冲击 */
  /** 连续跌停每日可卖量的衰减基数 */
  limitDownDecay: number;
  /** 是否启用跌停缩量 */
  limitDownLiquidity: boolean;
  /** 冲击成本的波动率参考值 */
  impactVolRef: number;
  /** 估 σ 的窗口（交易日） */
  impactVolWindow: number;
}

function buildResult(
  strategyId: StrategyId,
  startDate: string,
  endDate: string,
  options: BacktestOptions,
  equityCurve: { date: string; equity: number }[],
  trades: Trade[],
  c: Counters,
  m: ModeInfo,
  ctx?: BacktestContext,
  orderBook?: BacktestOrderBook,
): BacktestResult {
  const finalCapital = equityCurve.length
    ? equityCurve[equityCurve.length - 1].equity
    : options.initialCapital;
  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl < 0);
  // 审计修复：盈亏比用净盈亏金额而非收益率百分比加总（每笔仓位金额不同）
  const grossProfit = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const winRate = trades.length ? wins.length / trades.length : 0;
  // 无亏损样本时封顶 99（而非 Infinity，无法横向比较）
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;

  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of equityCurve) {
    if (p.equity > peak) peak = p.equity;
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - p.equity) / peak);
  }

  const rets: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    if (prev > 0) rets.push(equityCurve[i].equity / prev - 1);
  }
  const mean = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
  const variance = rets.length ? rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length : 0;
  const std = Math.sqrt(variance);
  // 审计修复：夏普减无风险利率（默认 2%/年）
  const rfDaily = (options.riskFreeRate ?? 0.02) / 252;
  const sharpe = std > 0 ? ((mean - rfDaily) / std) * Math.sqrt(252) : 0;
  /** v0.9.44：冲击成本系数（notes 里要如实写明「开没开、开多少」） */
  const impactCoef = Math.max(0, Number(options.impactCoef ?? DEFAULT_IMPACT_COEF));

  const notes: string[] = [
    // v0.9.46（阶段二动态作弊检测 P1）：options.tPlusOne 在本撮合器里**不参与撮合**，
    // T+1 是 A 股制度硬约束、恒定生效。原 notes 写「非 T+1 模式：当日收盘信号当日成交」
    // 会让人以为关掉开关就能当日成交 —— 与实现不符，属诚实性瑕疵，这里如实更正。
    'T+1 为硬约束：信号 T 日收盘后生成、T+1 开盘成交，买入当日不可卖出；'
      + 'options.tPlusOne 仅为兼容旧接口的标记，不参与撮合、不可关闭（填 false 也不会当日成交）',
    options.fillPriceMode === 'signalClose'
      ? '⚠️ 成交价口径 = 信号当日收盘价（审计对照口径）：收盘前无法知道收盘价，不可实盘复现，仅用于双口径敏感度测试'
      : '成交价口径 = 信号次日开盘价（默认，T+1 可复现）',
    options.respectLimitUpDown !== false
      ? '涨跌停建模：涨停封板不可买入、跌停封死顺延卖出（按 ST5%/主板10%/创业科创20%/北交所30% 区分；'
        + '退市整理期首日无涨跌幅限制，该日不判封板）'
      : '⚠️ 未建模涨跌停（可能出现无法成交的僵尸成交）',
    `交易成本：佣金万 ${(options.commissionRate * 10000).toFixed(1)}（最低 ${options.minCommission ?? DEFAULT_MIN_COMMISSION} 元）+ 卖出印花税千 ${((options.stampTaxRate ?? DEFAULT_STAMP_TAX) * 1000).toFixed(0)} + 双边滑点`,
    impactCoef > 0
      ? `冲击成本（v0.9.44）：成交价按参与率平方根劣化，系数 ${impactCoef}（参与率 5% → 约 2.2%、1% → 约 1%）；`
        + '成交量缺失的交易日不施加冲击（没有分母就不编数字）'
      : '⚠️ 未建模冲击成本：按此口径成交价一分不差，等于假设自己的单子对市场没有影响',
    impactCoef > 0
      ? `冲击成本的波动率项（v0.9.45）：乘数 = σ(近 ${m.impactVolWindow} 日收益率标准差) / ${(m.impactVolRef * 100).toFixed(1)}%，`
        + '夹在 [0.5, 3] 之间；σ 按「上一交易日」取（开盘前已知，不用当日收盘），样本不足按 1.0 不施加'
      : '（冲击成本已关闭，波动率项随之不生效）',
    '止损价为日线理想成交假设（已加额外滑点惩罚）；qfq 前复权序列随除权重绘，历史绝对价位非当时实盘价',
    // v0.9.48（阶段二动态作弊检测测试 4 WARN→PASS 的诚实性修复）：收盘后决策的强平不再用收盘价成交。
    '退出价口径（v0.9.48）：holdTimeout / endOfData / endOfRange 由 T 日**收盘价**改为 T 日**开盘价**成交 —— '
      + '「持有到期 / 区间末日 / 数据末根」均为开盘前已知的日历与数据边界事实，开盘价在开盘瞬间可知，'
      + '不依赖任何 T 日盘中/收盘信息；与买入腿「T+1 开盘」、止损 min(open, 止损价)、跌停顺延「open」'
      + '同属可实盘复现口径。收盘价成交（收盘前不可知）已从常规退出中消除。'
      + '止损/止盈仍按 T 日开盘与触发价的组合成交，属盘中条件单假设（日线无法验证盘中触及与滑点）。',
    '⚠️ 退出价残余边界（v0.9.48）：endOfData / endOfRange 的末根平仓是**回测数据边界的记账动作**，'
      + '不是策略在实盘中会发出的卖出信号，隐含「提前知道这是最后一根 K 线」这一无法消除的回测近似；'
      + '末根平仓仍不判跌停封板（数据结束无处顺延），属既有边界；'
      + 'delistForced 被迫清算仍按「最后收盘价 × 残值回收率」虚拟记账（一字跌停卖不掉之后，口径不同、已有专门披露）。'
      + `开盘价缺失/非正退化收盘价 ${c.exitOpenFallbacks} 笔（如实计数，不静默编数字）。`,
  ];
  if (m.selectionMode === 'topN') {
    notes.push(
      `选择模式 topN（与实盘一致）：按策略评分降序取前 ${m.maxPositions} 个信号，单票 ${(m.positionPct * 100).toFixed(1)}% 权益，` +
        `总仓位上限 ${(m.riskLimits.maxTotalPct * 100).toFixed(0)}%、单日回撤熔断 -${(m.riskLimits.maxDailyLossPct * 100).toFixed(1)}%`,
    );
  } else {
    notes.push(
      '⚠️ 选择模式 firstCome（历史口径）：按池内顺序先到先买、单票吃掉 95% 现金 —— ' +
        '这是「信号出现后 5 天涨没涨」的观察，**不是**照 Top-N 榜单买入的结果，不可实盘复现',
    );
  }
  notes.push(
    `容量约束：单笔不超过当日成交量的 ${(m.maxVolumePct * 100).toFixed(1)}%（成交量单位＝股）；` +
      `被容量截断 ${c.capacityCapped} 笔、成交量缺失跳过约束 ${c.capacityUnknown} 笔`,
  );
  notes.push(
    `前置风控：拦截买入 ${c.riskBlockedBuys} 笔（单票/总仓位/持仓数/单日熔断）；` +
      '风控只保证「不越过你设的上限」，不代表被放行的标的会涨',
  );
  // v0.9.45：恐慌缩量如实披露（不管有没有触发都要说清楚口径）
  notes.push(
    m.limitDownLiquidity
      ? `恐慌缩量（v0.9.45）：卖出可成交量 = 当日成交量 × 衰减^(上一交易日的连续跌停天数)，衰减基数 ${m.limitDownDecay}；`
        + '第 1 天 ×0.5、第 2 天 ×0.25、第 3 天 ×0.125 —— 越跌越卖不动。'
        + '跌停封板另计（一字跌停直接视为卖不掉）。'
        + (c.liquidityBlockedSells > 0 || c.liquidityPartialSells > 0
          ? `本次因此顺延 ${c.liquidityBlockedSells} 次、只能部分卖出 ${c.liquidityPartialSells} 次。`
          : '本次未触发（持仓期间没有遇到连续跌停）。')
        + '未建模：封单大小、盘中打开跌停后重新封上。'
      : '⚠️ 已关闭恐慌缩量（limitDownLiquidity=false）：跌停日照当日成交量全额可卖，属乐观对照口径',
  );
  if (m.delistCount > 0) {
    notes.push(
      `退市建模：本池识别 ${m.delistCount} 只「数据结束于退市日附近」的已退市标的，`
        + `退市前 ${m.delistTailDays} 个交易日视为退市整理期 —— 期间禁止建新仓（拦下 ${c.delistBuyBlocked} 笔）、`
        + `单日可卖量 ≤ 当日成交量的 ${(m.delistVolumeFactor * 100).toFixed(0)}%`
        + `（流动性不足顺延 ${c.delistBlockedSells} 次、只能部分卖出 ${c.delistPartialSells} 次）、跌停封死即视为卖不掉；`
        + `整理期末仍卖不掉的持仓按最后可得收盘价强制清算 ${c.delistForcedExits} 笔 / ${c.delistTrappedQty} 股`
        + `（残值回收率假设 ${(m.delistRecoveryRate * 100).toFixed(0)}%：`
        + (m.delistRecoveryRate >= 1
          ? '100% = 只做披露、不折价；真实退市后转老三板残值通常远低于此，'
            + '想看保守情形请把 delistRecoveryRate 调到 0~0.3'
          : '已按此比例折价计算，这是你显式声明的假设，不是日 K 里的真实数字')
        + '）；'
        + '整理期首日无涨跌幅限制（该日不适用「跌停封死卖不掉」，盘中临时停牌未建模）',
    );
  } else {
    notes.push(
      '退市建模：本次池内没有「数据结束于退市日附近」的已退市标的（或 stocks.out_date 未回填），'
        + '退市整理期约束未生效 —— 这不代表样本无幸存者偏差，只代表这批样本里没检测到退市股',
    );
  }
  // v0.9.46 起：样本口径随结果一起披露 —— 时点存活过滤是否生效、池内有多少「之后退市」的样本。
  // v0.9.47：区间全景 + 退市保底配额，必须把「有意过采样」讲清楚，防止净值被误读成「策略变差」。
  // ⚠️ 与上面 m.delistCount 区分：那个是「数据末根≈退市日、能建模整理期」的只数；
  //    这个是池子构造时按 asOf 判定「当日仍在市、之后退市」的只数，口径不同，不能互相顶替。
  if (ctx?.poolInfo) {
    const pi = ctx.poolInfo;
    const interval = pi.universeMode === 'interval';
    notes.push(
      `样本口径（v0.9.47）：池 ${pi.poolSize} 只 / 库内 ${pi.universeSize ?? '未知'} 只；`
        + (pi.pointInTime
          ? `已按 ${pi.asOf || '回测起点'} 做时点存活过滤，池内含「该日仍在市、之后退市」的标的 ${pi.delistSampleCount ?? 0} 只`
          : '⚠️ 未做时点存活过滤（按当前在市取池）：历史胜率只在「活到今天的样本」上统计，'
            + '存在幸存者偏差、不可外推到全市场')
        + (interval
          ? `；区间全景池已纳入「回测区间内才 IPO」新股 ${pi.ipoSampleCount ?? 0} 只`
            + '（IPO 前无 K 线即无信号，不构成未来函数）；'
            + `退市样本保底配额 ${pi.delistQuota ?? 0} 只、实补 ${pi.delistQuotaHit ?? 0} 只 —— `
            + '⚠️ 属**有意过采样**（池内退市占比高于全市场约 2%），会系统性拉低净值，'
            + '不可与关闭配额/修复前的净值直接比较并据此判断策略变好或变差'
          : '；按起点时点过滤会排除「回测区间内才 IPO」的新股，属残余样本覆盖不足，如实披露不静默吞掉。'),
    );
  }
  if (orderBook) {
    const filled = orderBook.orders.filter((o) => o.status === 'filled').length;
    const partial = orderBook.orders.filter((o) => o.status === 'partiallyFilled' || (o.filledQty > 0 && o.status === 'cancelled')).length;
    const rejected = orderBook.orders.filter((o) => o.status === 'rejected').length;
    notes.push(
      `订单台账：${orderBook.orders.length} 张订单 / ${orderBook.events.length} 条事件（全部成交 ${filled}、部分成交 ${partial}、被拒 ${rejected}）；` +
        `事件重放自校验 ${orderBook.replayConsistent ? '通过（重放能还原每张订单，成交股数与 trades 一致）' : '未通过（结果不可信，见 issues）'}`,
    );
  }

  return {
    strategyId,
    startDate,
    endDate,
    initialCapital: options.initialCapital,
    finalCapital,
    equityCurve,
    trades,
    winRate,
    profitFactor,
    maxDrawdown,
    sharpe,
    totalTrades: trades.length,
    signalsGenerated: c.signalsGenerated,
    unfillableBuys: c.unfillableBuys,
    blockedSells: c.blockedSells,
    riskBlockedBuys: c.riskBlockedBuys,
    capacityCapped: c.capacityCapped,
    delistForcedExits: c.delistForcedExits,
    delistTrappedQty: c.delistTrappedQty,
    delistBuyBlocked: c.delistBuyBlocked,
    delistCount: m.delistCount,
    liquidityBlockedSells: c.liquidityBlockedSells,
    liquidityPartialSells: c.liquidityPartialSells,
    /** v0.9.48：开盘价缺失退化为收盘价的笔数（0 = 全部按可复现开盘价成交） */
    exitOpenFallbacks: c.exitOpenFallbacks,
    selectionMode: m.selectionMode,
    riskLimits: m.riskLimits,
    configSnapshot: ctx?.configSnapshot,
    poolInfo: ctx?.poolInfo,
    orderBook,
    notes,
  };
}
