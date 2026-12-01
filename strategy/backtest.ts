import type { StockSeries, DailyBar } from '../src/shared/types/stock';
import type {
  Trade,
  BacktestResult,
  BacktestOptions,
} from '../src/shared/types/backtest';
import type { StrategyId } from '../src/shared/types/signal';
import type { ConfigSnapshot, PoolInfo } from '../src/shared/types/audit';
import type { StrategyBase } from './StrategyBase';
import { limitUpRatio, isLimitUpStrict, isOneWordLimitUpStrict } from './indicators';
import { gateBuy, sanitizeRiskLimits, LOT_SIZE, type RiskLimits, type RiskState } from '../src/shared/riskGate';
import { rankScoreOf } from './scoring';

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

const DEFAULT_STAMP_TAX = 0.001;
const DEFAULT_MIN_COMMISSION = 5;
/** 止损额外滑点：日线无法还原日内路径，对理想止损价加一层惩罚，保守估计 */
const STOP_EXTRA_SLIP = 0.002;

/** 卖出原因 */
type ExitReason = 'stopLoss' | 'takeProfit' | 'holdTimeout' | 'endOfData' | 'endOfRange';

interface Position {
  entryDate: string;
  entryPrice: number;
  qty: number;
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
  const lastBarDate = new Map<string, string>();
  const nameByCode = new Map<string, string>();
  for (const s of pool) {
    const m = new Map<string, DailyBar>();
    for (const b of s.bars) m.set(b.date, b);
    barByDate.set(s.meta.code, m);
    nameByCode.set(s.meta.code, s.meta.name);
    if (s.bars.length) lastBarDate.set(s.meta.code, s.bars[s.bars.length - 1].date);
  }

  const holdDays = Math.max(1, Math.floor(options.holdDays || 5));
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

  const commission = (amount: number): number =>
    Math.max(amount * options.commissionRate, minCommission);

  /** 该 bar 是否涨停封板（买不进）/ 跌停封死（卖不出） */
  const isBuyBlocked = (code: string, bar: DailyBar): boolean =>
    respectLimit &&
    isLimitUpStrict(bar, limitUpRatio(code, nameByCode.get(code) ?? ''));
  const isSellBlocked = (code: string, bar: DailyBar): boolean => {
    if (!respectLimit) return false;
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

  /** 统一平仓结算（含印花税 + 最低佣金 + netPnl 口径） */
  const closePosition = (
    code: string,
    pos: Position,
    date: string,
    exitPrice: number,
    reason: ExitReason,
  ): void => {
    const gross = pos.qty * exitPrice;
    const fee = commission(gross);
    const stamp = gross * stampTax; // 印花税仅卖出收取
    const net = gross - fee - stamp;
    cash += net;
    const buyGross = pos.qty * pos.entryPrice;
    const buyFee = commission(buyGross);
    const buyCost = buyGross + buyFee;
    const netPnl = net - buyCost;
    trades.push({
      code,
      name: nameByCode.get(code) ?? code,
      entryDate: pos.entryDate,
      entryPrice: pos.entryPrice,
      qty: pos.qty,
      exitDate: date,
      exitPrice,
      // 收益率与资金结算同一口径：净收益 / 含佣金买入成本
      pnlPct: buyCost > 0 ? netPnl / buyCost : 0,
      netPnl,
      holdingDays: Math.max(0, idxOf(date) - idxOf(pos.entryDate)),
      reason,
    });
    positions.delete(code);
  };

  let prevEquity: number | null = null;

  // 性能修复（v0.9.25）：range 指定时只遍历区间内交易日。
  // 原实现遍历全库日期再靠 inRange 跳过，walk-forward 多窗口会把全区间重复扫 N 倍。
  // 区间外日期原本只执行空挂单/空退出，跳过完全等价；idxOf 仍用全局索引，T+1/持有天数口径不变。
  for (const date of range ? tradingDates : allDates) {
    const inRange = !range || (date >= range.startDate && date <= range.endDate);
    // 当日开盘权益基准（用于单日亏损熔断）：取上一交易日收盘权益，首日退化为初始资金
    const dayStartEquity = prevEquity ?? options.initialCapital;

    // 1) 执行 T+1 挂单（次日开盘成交）；涨停封板则放弃本次信号并计数
    if (pendingBuy.length) {
      for (const pb of pendingBuy) {
        const bm = barByDate.get(pb.code)?.get(date);
        if (!bm) continue;
        if (positions.has(pb.code) || cash <= 0) continue;
        if (!Number.isFinite(bm.open) || bm.open <= 0) continue; // qfq 极端价保护
        if (isBuyBlocked(pb.code, bm) || isOneWordLimitUpStrict(bm, limitUpRatio(pb.code, nameByCode.get(pb.code) ?? ''))) {
          unfillableBuys++;
          continue; // 涨停买不进，信号作废（如实计数，不静默丢弃）
        }
        const price = bm.open * (1 + options.slippage);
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
        const gate = gateBuy({
          state,
          limits: { ...riskLimits, maxSinglePct: selectionMode === 'firstCome' ? 1 : positionPct, maxPositions },
          price,
          maxVolumePct,
          volumeShares: bm.volume,
        });
        if (!gate.allowed) {
          riskBlockedBuys++;
          continue;
        }
        // 容量信息缺失（volume=0）时如实计数，不假装有约束也没假装没有
        if (!(bm.volume > 0)) capacityUnknown++;
        const qtyByBudget = Math.floor(budgetCap / (price * LOT_SIZE)) * LOT_SIZE;
        const qty = Math.min(qtyByBudget, gate.maxQty);
        if (qty > 0 && qty < qtyByBudget && qtyByBudget > 0) capacityCapped++;
        if (qty >= LOT_SIZE) {
          cash -= qty * price + commission(qty * price); // 佣金（买入无印花税）
          positions.set(pb.code, { entryDate: date, entryPrice: price, qty });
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

      if (date === lastBarDate.get(code)) {
        exitPrice = bm.close * (1 - options.slippage);
        reason = 'endOfData';
      } else if (date === lastRangeDate && range) {
        exitPrice = bm.close * (1 - options.slippage);
        reason = 'endOfRange';
      } else if (bm.low <= stopPrice) {
        // 止损额外滑点：跳空低开取 open（保守），否则理想止损价再打折
        exitPrice =
          Math.min(bm.open, stopPrice) * (1 - options.slippage - STOP_EXTRA_SLIP);
        reason = 'stopLoss';
      } else if (bm.high >= tpPrice) {
        // 止盈：跳空高开取 open，否则理想止盈价（不加额外惩罚，避免过于保守）
        exitPrice = Math.max(bm.open, tpPrice) * (1 + options.slippage);
        reason = 'takeProfit';
      } else if (idxOf(date) - idxOf(pos.entryDate) >= holdDays) {
        exitPrice = bm.close * (1 - options.slippage);
        reason = 'holdTimeout';
      }

      if (exitPrice !== null && exitPrice > 0) {
        // 跌停封死无法卖出 → 挂入顺延队列，下一个交易日重试
        if (isSellBlocked(code, bm) && reason !== 'endOfData' && reason !== 'endOfRange') {
          pendingSell.push({ code, reason: reason as ExitReason });
          blockedSells++;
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
          continue;
        }
        closePosition(ps.code, pos, date, bm.open * (1 - options.slippage), ps.reason);
      }
    }

    // 3) 生成信号（仅区间内交易日；末日不开新仓——无法按 T+1 结算）
    if (inRange && cash > 0 && date !== lastRangeDate) {
      const hits: { code: string; score: number }[] = [];
      for (const s of pool) {
        if (positions.has(s.meta.code)) continue;
        const barsUpTo = s.bars.filter((b) => b.date <= date);
        if (barsUpTo.length === 0) continue;
        const sig = strategy.generateSignal(barsUpTo, s.meta);
        if (!sig) continue;
        signalsGenerated++;
        // 排序键用「技术分」（与实盘榜单同口径，不回测拿不到的板块轴）
        hits.push({ code: s.meta.code, score: rankScoreOf(sig) });
      }
      if (hits.length) {
        if (selectionMode === 'topN') {
          // 对齐实盘：当日信号按评分降序排队（实盘榜单就是这个顺序），只排前 maxPositions 个
          hits.sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
          for (const h of hits.slice(0, maxPositions)) {
            pendingBuy.push({ code: h.code, signalDate: date, score: h.score });
          }
        } else {
          for (const h of hits) pendingBuy.push({ code: h.code, signalDate: date, score: h.score });
        }
      }
    }

    // 4) 记录权益（仅区间日）
    if (inRange) {
      equityCurve.push({ date, equity: equityAt(date) });
      prevEquity = equityCurve[equityCurve.length - 1]!.equity;
    }
  }

  // 区间结束时若仍有持仓（range 的末根与个股末根不一致的边界），按收盘强平并写 Trade
  if (range && lastRangeDate) {
    for (const [code, pos] of [...positions]) {
      const bm = barByDate.get(code)?.get(lastRangeDate);
      if (bm && bm.close > 0) {
        closePosition(code, pos, lastRangeDate, bm.close * (1 - options.slippage), 'endOfRange');
      }
    }
  }

  const startDate = tradingDates[0] ?? '';
  const endDate = tradingDates[tradingDates.length - 1] ?? '';
  return buildResult(
    strategy.id, startDate, endDate, options, equityCurve, trades,
    { unfillableBuys, blockedSells, signalsGenerated, riskBlockedBuys, capacityCapped, capacityUnknown },
    { selectionMode, riskLimits, positionPct, maxPositions, maxVolumePct },
    ctx,
  );
}

interface Counters {
  unfillableBuys: number;
  blockedSells: number;
  signalsGenerated: number;
  riskBlockedBuys: number;
  capacityCapped: number;
  capacityUnknown: number;
}

interface ModeInfo {
  selectionMode: 'firstCome' | 'topN';
  riskLimits: RiskLimits;
  positionPct: number;
  maxPositions: number;
  maxVolumePct: number;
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

  const notes: string[] = [
    options.tPlusOne ? 'T+1：信号次日开盘成交，买入当日不可卖出' : '⚠️ 非 T+1 模式：当日收盘信号当日成交，属乐观假设、不可实盘复现',
    options.respectLimitUpDown !== false
      ? '涨跌停建模：涨停封板不可买入、跌停封死顺延卖出（按 ST5%/主板10%/创业科创20%/北交所30% 区分）'
      : '⚠️ 未建模涨跌停（可能出现无法成交的僵尸成交）',
    `交易成本：佣金万 ${(options.commissionRate * 10000).toFixed(1)}（最低 ${options.minCommission ?? DEFAULT_MIN_COMMISSION} 元）+ 卖出印花税千 ${((options.stampTaxRate ?? DEFAULT_STAMP_TAX) * 1000).toFixed(0)} + 双边滑点`,
    '止损价为日线理想成交假设（已加额外滑点惩罚）；qfq 前复权序列随除权重绘，历史绝对价位非当时实盘价',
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
    selectionMode: m.selectionMode,
    riskLimits: m.riskLimits,
    configSnapshot: ctx?.configSnapshot,
    poolInfo: ctx?.poolInfo,
    notes,
  };
}
