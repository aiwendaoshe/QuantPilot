import { rankScoreOf } from '../scoring';
// v0.9.56 排序层：仅当调用方显式注入 rankScores 时生效；不传时输出逐字不变。
import { applyRankLayer } from '../rankLayer';
import type {
  GenerateSignalsInput,
  GenerateSignalsResult,
  SignalDraft,
  OrdersResult,
  OrderDraft,
  PortfolioState,
  RiskManagerLike,
  RiskVerdict,
} from './types';

/**
 * 回测-实盘一致性层（实现 3）—— 两个纯函数
 *
 * ★ 全工程只有这里定义「信号长什么样」「订单意图怎么生成」。
 *   回测引擎（runBacktest）与仿真引擎（UnifiedEngine）都只调用这两个函数，
 *   差异只在数据源 / 时钟 / 订单执行适配器，全部集中在 adapters.ts。
 *
 * ★ 本文件**零 `if (mode === 'backtest')` 分支**、零 IO、零时钟、零数据库。
 *   generate_signals 的输出只由入参决定，因此「同一组历史数据在两模式下输出完全一致」
 *   不是靠约定，而是可断言的结构性事实。
 */

/**
 * 纯函数 ①：generate_signals(data)
 *
 * 与 runBacktest 原第 814-838 行逐句等价（这是「统一」而非另起炉灶的证据）：
 *   · 按 universe 顺序遍历（firstCome 口径依赖顺序，不可重排）；
 *   · 跳过 heldCodes；
 *   · barsUpTo = bars.filter(date <= 决策日)，空则跳过（防未来函数）；
 *   · strategy.generateSignal(barsUpTo, meta)；命中才计数；
 *   · 排序键默认 rankScoreOf（与实盘榜单唯一口径）；topN 按评分降序 + 代码升序截断。
 *
 * @adapt-point 评分函数：默认 rankScoreOf；strategy.yaml 的因子权重由调用方经
 *              data.rankScore 注入。runBacktest 不传 → 与 v0.9.48 净值/计数一字不差。
 * @adapt-point 调用条件（inRange / cash>0 / 非末日）属于「时钟与资金」职责，
 *              由调用方（回测循环 / 仿真时钟）判断，不写进纯函数。
 */
export function generate_signals(data: GenerateSignalsInput): GenerateSignalsResult {
  const held = new Set<string>(data.heldCodes);
  const scoreOf = data.rankScore ?? rankScoreOf;
  const hits: Array<{ code: string; score: number }> = [];
  let hitCount = 0;

  for (const s of data.universe) {
    const code = s.meta.code;
    if (held.has(code)) continue;
    const barsUpTo = s.bars.filter((b) => b.date <= data.date);
    if (barsUpTo.length === 0) continue;
    const sig = data.strategy.generateSignal(barsUpTo, s.meta);
    if (!sig) continue;
    hitCount += 1;
    hits.push({ code, score: scoreOf(sig) });
  }

  let selected = hits;
  if (data.selectionMode === 'topN') {
    selected = hits
      .slice()
      .sort((a, b) => b.score - a.score || a.code.localeCompare(b.code))
      .slice(0, Math.max(0, data.maxPositions));
  }

  // ★ v0.9.56 排序层末端注入：只对「已经决定买什么」的 selected 做稳定重排，
  //   成员集合严格不变（applyRankLayer 只排列，不增删），改变的是「先买哪些」。
  //   rankScores 缺省 = 原序，与 v0.9.48 逐字一致（六项作弊检测基线不受影响）。
  const ordered = applyRankLayer(selected, data.rankScores);
  const signals: SignalDraft[] = ordered.map((h) => ({ code: h.code, signalDate: data.date, score: h.score }));
  return {
    signals,
    hits: hitCount,
    rule: data.selectionMode === 'topN'
      ? `topN：按评分降序 + 代码升序取前 ${Math.max(0, data.maxPositions)}；命中 ${hitCount} → 入选 ${signals.length}`
      : `firstCome：按池序先到先得，不截断；命中 ${hitCount}`,
  };
}

/**
 * 纯函数 ②：signals_to_orders(signals, portfolio_state, risk_manager)
 *
 * ★ 订单发送前的必经之路：每个信号先按预算算「原始委托量」，再交给 risk_manager 闸门，
 *   放行才生成 OrderDraft；被拒的意图也随结果返回（便于审计「为什么这只没买」）。
 * ★ 本函数返回值对相同输入完全一致。RMS 写审计日志是**注入协作者**的副作用，
 *   不进入返回值、不影响判定 —— 需要完全无副作用时可注入 NullRiskManager。
 *
 * @adapt-point 预算口径：firstCome = 现金 × 0.95（历史口径），topN = 权益 × positionPct；
 *              这与 runBacktest 原第 599-601 行一致，不改回测净值。
 * @adapt-point 下单量单位：统一为「股」，日 K volume 的「手 → 股」换算在 adapters.ts 完成。
 * @adapt-point 名称字段：SignalDraft 只带 code，name 由执行适配器按 StockMeta 补齐
 *              （ST 涨跌幅判定需要名称，属模式相关的字段差异，不散落在策略逻辑里）。
 */
export function signals_to_orders(
  signals: readonly SignalDraft[],
  portfolio_state: PortfolioState,
  risk_manager: RiskManagerLike,
): OrdersResult {
  const orders: OrderDraft[] = [];
  const rejected: OrdersResult['rejected'] = [];
  const lot = portfolio_state.lotSize > 0 ? portfolio_state.lotSize : 100;

  for (const sig of signals) {
    const price = Number(portfolio_state.priceByCode[sig.code]);
    const badPrice: RiskVerdict = {
      allowed: false, maxQty: 0, budget: 0,
      rule: 'dataInvalid', reason: `无有效参考价（${sig.code}），不建单、不猜价`,
    };
    if (!Number.isFinite(price) || price <= 0) {
      rejected.push({ code: sig.code, requestedQty: 0, verdict: badPrice });
      continue;
    }

    const budgetCap = portfolio_state.selectionMode === 'firstCome'
      ? portfolio_state.cash * 0.95
      : portfolio_state.equity * portfolio_state.positionPct;
    const requestedQty = Math.floor(budgetCap / (price * lot)) * lot;

    const verdict = risk_manager.check({
      code: sig.code,
      side: 'buy',
      refPrice: price,
      requestedQty,
      state: portfolio_state,
      summary: { signalDate: sig.signalDate, score: sig.score },
    });

    if (!verdict.allowed) {
      rejected.push({ code: sig.code, requestedQty, verdict });
      continue;
    }
    orders.push({
      code: sig.code,
      name: sig.code,
      side: 'buy',
      qty: verdict.maxQty,
      requestedQty,
      refPrice: price,
      signalDate: sig.signalDate,
      score: sig.score,
      verdict,
      stopLossPct: risk_manager.stopLossPct,
    });
  }
  return { orders, rejected };
}

/** 无副作用的空闸门（冒烟测试 / 纯函数单元验证用），永远放行但上限为请求量 */
export const NULL_RISK_MANAGER: RiskManagerLike = {
  stopLossPct: 0.05,
  check: (input) => ({
    allowed: input.requestedQty > 0,
    maxQty: Math.max(0, input.requestedQty),
    budget: 0,
    rule: 'none',
    reason: '空闸门（仅用于纯函数单元验证，不做任何风控）',
  }),
};
