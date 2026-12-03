import log from 'electron-log';
import Store from 'electron-store';
import { Notification } from 'electron';
import { dataService } from './dataService';
import { strategyService } from './strategyService';
// v0.9.51：最后一条 DB 写入路径接入 v0.9.50 已建好的同一套 RMS/OMS 会话（不另建第二本账）
import {
  dailyOrderEvent,
  dailyOrderSubmitted,
  dailyRiskCheck,
} from './orderService';
import { portfolioStateFromAccount } from '../../../strategy/engine/uiOrderBridge';
import { persistRunLog } from './runLog';
import { buildPaperAccount, applyEvent } from '../../../strategy/orderMachine';
import { evaluateFill, limitPriceOf } from '../../../strategy/paperFill';
// v0.9.45 恐慌缩量与波动率：与回测共用 strategy/liquidity，不另写一套折减
import {
  dailyVolOf,
  sellableShares,
  streakSeriesOf,
} from '../../../strategy/liquidity';
// v0.9.45 财报口径：与选股层共用同一个纯函数
import { indexFinancial, verdictOfIndexed } from '../../../strategy/financialGuard';
import { gateBuy, sanitizeRiskLimits, LOT_SIZE, type RiskLimits } from '../../shared/riskGate';
import { buildConfigSnapshot, dataVersionOf } from '../../../strategy/configSnapshot';
import { getAppInfo } from '../appInfo';
import {
  DEFAULT_PAPER_PARAMS,
  normalizePaperParams,
  type PaperParams,
  type PaperDailyResult,
  type PaperDailyStatus,
  type PaperEquityRow,
  type PaperRunRequest,
  type PaperBackfillRequest,
  type PaperBackfillResult,
  type PaperSettlement,
} from '../../shared/types/paper';
import type { DailyBar } from '../../shared/types/stock';
import type { OrderRecord, PaperAccountView, PlacedOrderResult } from '../../shared/types/order';

/**
 * 动态测试日常化（v0.9.42）
 *
 * ★ 要解决的问题：审计里「不具备动态测试条件」的根本不是缺功能，而是**没有时间维度的证据**。
 *   回测再漂亮也只是「在历史上跑过」。真正能削弱幸存者偏差的，是每天收盘后
 *   **用当天及以前的数据**做一次决定，然后把结果钉死在库里，第二天不许改。
 *
 * ★ 每天的固定节拍（顺序即口径，改动会让历史不可比）：
 *   ① 闸门：交易日真实存在 + 数据新鲜 + 当日 K 线覆盖够
 *   ② 结算：把昨天挂出去的单，用**今天的真实 K 线**判定成交/撤单（含涨跌停封板、停牌）
 *   ③ 退出：按今日收盘价判断止损/止盈/到期 → 挂卖单（**今天不成交，明天结算**）
 *   ④ 选股：以 today 为 asOf 跑一次选股 → 过风控闸门 → 挂买单（**今天不成交，明天结算**）
 *   ⑤ 记账：按今日收盘价估值 → 落当日权益快照
 *
 * ★ 为什么「挂单」和「成交」必须拆到两天：
 *   收盘后你才知道今天的数据，此时已经不能成交了。若当天下单当天用当天收盘价成交，
 *   就是标准的未来函数 —— 回测里最容易被忽略、实盘里绝无可能的那一步。
 *
 * ★ 幂等：每个交易日只跑成功一次（UNIQUE trade_date+phase）；每张单有 client_id，
 *   重复触发不会重复建单。宁可 skipped，也不允许「多跑一次多买一遍」。
 */

interface StoreSchema {
  paperParams: PaperParams;
}

const store = new Store<StoreSchema>({ defaults: { paperParams: DEFAULT_PAPER_PARAMS } });

/** 数据新鲜度红线：超过这个天数就不许在「最新交易日」上跑日常化（宁可不跑，也不拿旧数据假装今天） */
const FRESH_DAYS_WARN = 14;
/** 当日 K 线覆盖下限：低于这个数说明数据没拉全，跑出来的池子是残缺的 */
const MIN_BARS_PER_DAY = 1000;
/** 僵尸运行判定：running 状态超过这么久还没收尾，允许接管 */
const ZOMBIE_RUN_MS = 10 * 60 * 1000;

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.NaN;
  return Math.round((tb - ta) / 86400000);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 收盘后挂单的时刻（历史补跑也用这一天，保证事件时序与实际日期一致） */
function atCloseOf(tradeDate: string, minutesAfter = 5): string {
  const mm = String(minutesAfter).padStart(2, '0');
  return `${tradeDate}T15:${mm}:00.000Z`;
}

/** 把任意日期钉到「≤ 该日的最大真实交易日」 */
function resolveTradeDate(want: string | undefined, days: string[]): { tradeDate: string; pinned: boolean } {
  if (!days.length) return { tradeDate: '', pinned: false };
  const w = String(want ?? '').trim();
  if (!w) return { tradeDate: days[days.length - 1] ?? '', pinned: false };
  let lo = 0;
  let hi = days.length - 1;
  let ans = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = days[mid] ?? '';
    if (v <= w) {
      ans = v;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return { tradeDate: ans, pinned: ans !== w };
}

function prevTradeDateOf(tradeDate: string, days: string[]): string {
  const i = days.indexOf(tradeDate);
  if (i > 0) return days[i - 1] ?? '';
  return '';
}

function holdDaysOf(lastBuyDate: string | undefined, tradeDate: string, days: string[]): number {
  if (!lastBuyDate) return 0;
  const i = days.indexOf(lastBuyDate);
  const j = days.indexOf(tradeDate);
  if (i < 0 || j < 0 || j < i) return 0;
  return j - i;
}

/** 每个订单累计已发生的费用（从事件流水汇总，不另存一份口径） */
function feeMapOf(): Map<number, number> {
  const m = new Map<number, number>();
  for (const e of dataService.orderEvents()) {
    const f = Number(e.fee) || 0;
    if (f > 0) m.set(e.orderId, (m.get(e.orderId) ?? 0) + f);
  }
  return m;
}

/**
 * 某只标的在指定交易日的收盘价；当日停牌则回退到「≤ 该日的最后一根」。
 * 停牌按最后已知价估值是交易所与券商对账单的标准做法，**不是猜**。
 */
function closeOn(code: string, tradeDate: string): number {
  try {
    const s = dataService.getSeries(code);
    if (!s) return 0;
    for (let i = s.bars.length - 1; i >= 0; i -= 1) {
      const b = s.bars[i];
      if (!b) continue;
      if (tradeDate && b.date > tradeDate) continue;
      if (b.close > 0) return b.close;
    }
    return 0;
  } catch {
    return 0;
  }
}

/** 由台账推导账户（费用从 order_events.fee 进现金，估值按 tradeDate 的收盘价） */
function accountOf(
  params: PaperParams,
  bars: Map<string, DailyBar> | null,
  tradeDate: string,
): PaperAccountView {
  const orders = dataService.orders();
  const feeMap = feeMapOf();
  const px = (code: string): number => {
    const b = bars?.get(code);
    if (b && b.close > 0) return b.close;
    return closeOn(code, tradeDate);
  };
  return buildPaperAccount(orders, params.initialCapital, px, (id) => feeMap.get(id) ?? 0);
}

/** 风控额度：单票仓位 × 只数即总仓位上限，两处不可能各说一套 */
function limitsOf(params: PaperParams): RiskLimits {
  return sanitizeRiskLimits({
    maxSinglePct: params.positionPct,
    maxTotalPct: Math.min(1, params.positionPct * params.maxPositions),
    maxPositions: params.maxPositions,
    maxDailyLossPct: 0.03,
  });
}

const OPEN_STATUS = new Set(['submitted', 'accepted', 'partiallyFilled']);

/* ===================== v0.9.51：RMS / OMS 旁路同步辅助 ===================== */

/** 权益快照一次读入并缓存；同一轮 backfill 多日复用，避免每天扫库 */
let peakRowsCache: PaperEquityRow[] | null = null;

/**
 * 截至 tradeDate **之前**的纸面权益峰值。
 * ★ 0 = 没有可用快照 → 最大回撤清仓规则「不判定」，不是「已判定通过」；
 *   初始资金作为峰值起点，避免第一天就把初始入金当成回撤。
 */
function peakEquityBefore(tradeDate: string, capital: number): number {
  try {
    if (!peakRowsCache) peakRowsCache = dataService.paperEquitySeries(2000);
    let peak = Number(capital) > 0 ? Number(capital) : 0;
    for (const r of peakRowsCache) {
      if (r.tradeDate >= tradeDate) break; // paperEquitySeries 升序
      const eq = Number(r.equity);
      if (Number.isFinite(eq) && eq > peak) peak = eq;
    }
    return Number.isFinite(peak) ? peak : 0;
  } catch {
    return 0;
  }
}

/** 本轮没有 OMS 映射的 DB 事件数（接入前创建的历史单），如实汇总进 notes */
let omsUnmappedCount = 0;

/** DB 结算成功后旁路同步 OMS；DB 台账是主账（带 fee / 历史业务时刻），OMS 是第二本账 */
function syncOmsEvent(
  o: OrderRecord,
  type: 'accept' | 'partialFill' | 'fill' | 'cancel' | 'reject',
  qty: number,
  price: number | null,
  reason: string,
  tradeDate: string,
  at: string,
): void {
  const r = dailyOrderEvent({
    dbOrderId: o.id, type, qty, price, reason, tradeDate, at,
  });
  if (!r.ok) omsUnmappedCount += 1;
}

/** 构建「每个持仓的最近买入日」映射（本项目不做加仓，所以它同时是持有起点） */
function buildHoldDates(): Map<string, string> {
  const orders = dataService.orders();
  const byId = new Map<number, OrderRecord>(orders.map((o) => [o.id, o]));
  const out = new Map<string, string>();
  for (const e of dataService.orderEvents()) {
    if (e.type !== 'fill') continue;
    const o = byId.get(e.orderId);
    if (!o) continue;
    const d = String(e.at).slice(0, 10);
    if (o.side === 'buy') out.set(o.code, d);
    else out.delete(o.code);
  }
  return out;
}

/** 名称映射（涨跌停幅度判 ST 需要名称；订单里已有则优先用订单的） */
function namesOf(codes: string[]): Map<string, string> {
  try {
    return dataService.namesOf(codes);
  } catch {
    return new Map<string, string>();
  }
}

/* ================================ 主流程 ================================ */

/**
 * 跑一个交易日的流水线。
 * 不抛异常：任何失败都落成 status=blocked/error 的运行记录 + 可读 blockers，
 * 因为「今天没跑成」本身就是要被如实记录下来的一件事。
 */
async function runOnce(req?: PaperRunRequest): Promise<PaperDailyResult> {
  const params = normalizePaperParams(req?.params ?? store.get('paperParams'));
  const trigger = req?.trigger ?? 'manual';
  const startedAt = new Date().toISOString();

  const notes: string[] = [];
  const blockers: string[] = [];
  const settlements: PaperSettlement[] = [];
  const exitOrders: PlacedOrderResult[] = [];
  const entryOrders: PlacedOrderResult[] = [];

  const days = dataService.tradingDays();
  const latest = days.length ? (days[days.length - 1] ?? '') : '';
  const { tradeDate, pinned } = resolveTradeDate(req?.tradeDate, days);
  const backfill = Boolean(tradeDate) && tradeDate !== latest;

  const base = (): PaperDailyResult => ({
    ok: false,
    skipped: false,
    tradeDate,
    backfill,
    // v0.9.73：本次运行的策略口径，便于净值曲线与开关对照逐日审计
    strategyId: params.strategyId,
    blockers,
    settlements,
    exitOrders,
    entryOrders,
    account: accountOf(params, null, tradeDate),
    equity: null,
    notes,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  /* ---- 闸门 1：交易日必须真实存在 ---- */
  if (!tradeDate) {
    blockers.push('库内没有任何交易日数据，请先在数据页拉取历史行情');
    return base();
  }
  if (pinned) notes.push(`指定的 ${String(req?.tradeDate)} 不是交易日，已钉到最近的交易日 ${tradeDate}`);

  /* ---- 闸门 2：新鲜度（只在跑「库内最新交易日」时生效，补跑历史不查） ---- */
  if (!backfill) {
    const gap = daysBetween(tradeDate, todayStr());
    if (Number.isFinite(gap) && gap > FRESH_DAYS_WARN) {
      blockers.push(
        `库内最新交易日 ${tradeDate} 距今 ${gap} 天（红线 ${FRESH_DAYS_WARN} 天），`
        + '数据已陈旧，拒绝在旧数据上跑「今天」的日常流水线（请先更新行情，或明确指定历史日期补跑）',
      );
    }
  }

  /* ---- 闸门 3：当日 K 线覆盖 ---- */
  const bars = dataService.barsAtDate(tradeDate);
  if (bars.size === 0) {
    blockers.push(`${tradeDate} 在库内没有任何 K 线，无法结算与估值`);
  } else if (!backfill && bars.size < MIN_BARS_PER_DAY) {
    blockers.push(
      `${tradeDate} 仅 ${bars.size} 只标的有 K 线（低于 ${MIN_BARS_PER_DAY}），数据不完整，`
      + '跑出来的选股池是残缺的 —— 宁可不跑',
    );
  }

  if (blockers.length) {
    const at = new Date().toISOString();
    try {
      dataService.paperRunBegin({ tradeDate, startedAt });
      dataService.paperRunFinish({
        tradeDate,
        finishedAt: at,
        status: 'blocked',
        settled: 0,
        filled: 0,
        cancelled: 0,
        exits: 0,
        placed: 0,
        rejected: 0,
        equity: null,
        cash: null,
        positionValue: null,
        dayPnl: null,
        blockers,
        // v0.9.44：notes 必须落库 —— 「这天为什么只买了 0 只」要在**重启之后**还能从
        // 运行记录里读回来，而不是只在当次返回的对象里活一次。
        detail: { trigger, params, notes },
      });
    } catch {
      /* 记录失败不影响「如实返回 blocked」 */
    }
    log.warn(`[paperDaily] ${tradeDate} 前置闸门未通过：${blockers.join('；')}`);
    return base();
  }

  /* ---- 幂等：同一交易日只跑一次 ---- */
  if (!dataService.paperRunBegin({ tradeDate, startedAt })) {
    const existing = dataService.paperRunGet(tradeDate);
    const age = existing ? Date.now() - Date.parse(existing.startedAt) : 0;
    if (existing && existing.status === 'running' && age > ZOMBIE_RUN_MS) {
      dataService.paperRunDelete(tradeDate);
      if (dataService.paperRunBegin({ tradeDate, startedAt })) {
        notes.push('检测到上一次运行未正常收尾（僵尸运行），已接管重跑');
      }
    }
    if (!dataService.paperRunGet(tradeDate) || dataService.paperRunGet(tradeDate)?.startedAt !== startedAt) {
      const run = dataService.paperRunGet(tradeDate);
      return {
        ...base(),
        ok: run?.status === 'ok',
        skipped: true,
        equity: dataService.paperEquityGet(tradeDate),
        notes: [
          ...notes,
          `${tradeDate} 已经跑过一次（${run?.startedAt ?? '?'}，状态 ${run?.status ?? '?'}），本次跳过。`
          + '重复跑会重复下单，所以宁可 skipped —— 要重来请先「重置模拟盘」。',
        ],
      };
    }
  }

  peakRowsCache = null;
  omsUnmappedCount = 0;
  log.info(`[paperDaily] ${tradeDate} 开始（${trigger}${backfill ? '·补跑' : ''}）`);

  let filledBuysToday = new Set<string>();
  let filledCount = 0;
  let cancelledCount = 0;

  try {
    /* ================= Step 1：结算昨天及以前挂出的单 ================= */
    const pendingOrders = dataService.orderOpenBefore(tradeDate);
    /**
     * v0.9.44 退市口径上下文：只对本次真正结算的订单标的一次性算好。
     * 用它回答两件事 —— ① 该日是否「无涨跌幅限制」（整理期首日，不能判一字跌停封死）；
     * ② 该标的是不是 ST / 整理期（建仓前的第二道拦截，第一道在选股层）。
     */
    const delistCtx = (() => {
      try {
        return dataService.delistContextOf(pendingOrders.map((o) => o.code), tradeDate);
      } catch (e) {
        notes.push(`退市口径查询失败（本轮不做无涨跌幅/ST 判定）：${e instanceof Error ? e.message : String(e)}`);
        return new Map<string, import('@shared/types/paper').PaperDelistContext>();
      }
    })();
    /**
     * v0.9.45：结算涉及标的的「上一交易日前」K 线。
     * ★ 只对本次真正要结算的少数几只查（每只一条索引查询）；全市场扫描另有流式入口。
     */
    const hist = (() => {
      try {
        return dataService.barsBefore(pendingOrders.map((o) => o.code), tradeDate, 30);
      } catch (e) {
        notes.push(`历史 K 线读取失败（本轮不施加跌停缩量与波动率）：${e instanceof Error ? e.message : String(e)}`);
        return new Map<string, import('@shared/types/stock').DailyBar[]>();
      }
    })();
    /** 取该标的「上一交易日为止」的连续跌停天数与 σ */
    const histOf = (code: string, name: string, firstDay?: string): { streak: number; sigma: number | null } => {
      const h = hist.get(code) ?? [];
      if (!h.length) return { streak: 0, sigma: null };
      const series = streakSeriesOf(h, code, name, (dt) => Boolean(firstDay) && dt === firstDay);
      const streak = series.length ? (series[series.length - 1] ?? 0) : 0;
      return { streak, sigma: dailyVolOf(h, null, 20) };
    };
    for (const o of pendingOrders) {
      const remaining = Math.max(0, Number(o.orderQty) - Number(o.filledQty));
      const limit = Number(o.limitPrice) || 0;
      if (remaining <= 0) continue;
      if (!(limit > 0)) {
        notes.push(`订单 #${o.id} ${o.code} 没有限价，无法按限价单规则结算，留给人工推进`);
        continue;
      }

      const bar = bars.get(o.code) ?? null;
      const dctx = delistCtx.get(o.code);
      /**
       * v0.9.45：上一交易日为止的连续跌停天数与 σ。
       * ★ 只用 tradeDate **之前**的 K 线：今天能卖多少、冲击多大，取决于开盘前就知道的事；
       *   拿当日收盘判「今天是跌停」再决定今天卖不卖得掉，是未来函数。
       */
      const prior = histOf(o.code, o.name, dctx?.firstDay);
      /**
       * v0.9.45：卖出容量 —— 市场约束（整理期折价 × 连续跌停缩量），不是自律约束。
       * 买入不施加（跌停时买盘充裕，买不进的真实原因是封板，已由一字涨停判定挡住）。
       */
      const liq = o.side === 'sell' && bar
        ? sellableShares({
          want: remaining,
          volume: bar.volume,
          limitDownStreak: prior.streak,
          inDelistWindow: dctx?.inWindow === true,
          delistVolumeFactor: params.delistVolumeFactor,
          decay: params.limitDownDecay,
          limitDownLiquidity: params.limitDownLiquidity,
        })
        : null;
      const d = evaluateFill({
        side: o.side,
        code: o.code,
        name: o.name,
        limitPrice: limit,
        qty: remaining,
        bar,
        respectLimit: params.respectLimit,
        // v0.9.44：整理期首日无涨跌幅限制 → 不判封板；成交量用于算参与率 → 冲击成本
        noPriceLimit: dctx?.noPriceLimit === true,
        volume: bar ? bar.volume : null,
        impactCoef: params.impactCoef,
        // v0.9.45：波动率乘数（上一交易日 σ）+ 有效可成交量（部分成交）
        sigma: prior.sigma,
        volRef: params.impactVolRef,
        capacityShares: liq ? liq.qty : null,
        liquidityNote: liq && liq.parts.length ? liq.note : undefined,
      });
      if (liq && liq.qty < remaining && d.action === 'fill') {
        notes.push(
          `${o.name}(${o.code}) ${tradeDate} 卖出受流动性限制：委托 ${remaining} 股，`
          + `当日只能成交 ${liq.qty} 股（${liq.parts.join(' × ')}），剩余顺延到下一交易日`,
        );
      }
      if (dctx?.noPriceLimit) {
        notes.push(
          `${o.name}(${o.code}) ${tradeDate} 为退市整理期首日（无涨跌幅限制），`
          + '不按封板判定；该日盘中临时停牌未建模',
        );
      }

      const at = atCloseOf(tradeDate);
      const core = {
        status: o.status,
        orderQty: o.orderQty,
        filledQty: o.filledQty,
        avgFillPrice: o.avgFillPrice,
      };

      // 成交前做「真实世界会拒单」的检查：钱不够 / 股票不够
      if (d.action === 'fill') {
        const acc = accountOf(params, bars, tradeDate);
        if (o.side === 'buy') {
          const need = d.amount + d.fee;
          if (need > acc.cash + 1e-6) {
            const r = applyEvent(core, { type: 'reject' });
            if (r.ok) {
              dataService.orderAdvanceTx({
                orderId: o.id,
                type: 'reject',
                at,
                qty: 0,
                price: null,
                reason: `可用现金 ${acc.cash.toFixed(2)} 元不足支付 ${need.toFixed(2)} 元，拒单`,
                status: r.core.status,
                filledQty: r.core.filledQty,
                avgFillPrice: r.core.avgFillPrice,
              });
              syncOmsEvent(o, 'reject', 0, null, '现金不足被拒单', tradeDate, at);
            }
            settlements.push({
              orderId: o.id, code: o.code, name: o.name, side: o.side,
              action: 'cancel', qty: 0, price: 0, fee: 0, blocked: 'badBar',
              reason: '现金不足被拒单',
            });
            continue;
          }
        } else {
          const held = acc.positions.find((p) => p.code === o.code);
          if (!held || held.qty < d.qty) {
            const r = applyEvent(core, { type: 'reject' });
            if (r.ok) {
              dataService.orderAdvanceTx({
                orderId: o.id,
                type: 'reject',
                at,
                qty: 0,
                price: null,
                reason: `持仓 ${held?.qty ?? 0} 股不足卖出 ${d.qty} 股（不应发生，可能是台账被外部改过）`,
                status: r.core.status,
                filledQty: r.core.filledQty,
                avgFillPrice: r.core.avgFillPrice,
              });
              syncOmsEvent(o, 'reject', 0, null, '持仓不足被拒单', tradeDate, at);
            }
            settlements.push({
              orderId: o.id, code: o.code, name: o.name, side: o.side,
              action: 'cancel', qty: 0, price: 0, fee: 0, blocked: 'badBar',
              reason: '持仓不足被拒单',
            });
            continue;
          }
        }
      }

      /**
       * v0.9.45：部分成交必须发 `partialFill` 事件，而不是 `fill`。
       * `partialFill` 会把订单留在 `partiallyFilled` 状态，下一天自然流程继续处理剩余量；
       * 若仍发 `fill`，状态机会把「只成交了一半」记成「全部成交」，右侧账立刻失真，
       * 而且这种错误**不会报错** —— 只会在净值上表现成「神奇地躲过了跌停」。
       */
      const type = d.action === 'fill' ? (d.partial ? 'partialFill' : 'fill') : 'cancel';
      // ★ 状态机要求 submitted → accepted → filled：真实券商也是「受理后才谈成交」。
      //   v0.9.42 开发时踩过这个坑 —— 直接从 submitted 发 fill 会被状态机拒绝，
      //   结果是「每天都有挂单、从来没有成交」，纸面净值永远一条直线。这里先补一条受理事件。
      let coreNow = { ...core };
      if (d.action === 'fill' && coreNow.status === 'submitted') {
        const ra = applyEvent(coreNow, { type: 'accept' });
        if (ra.ok) {
          dataService.orderAdvanceTx({
            orderId: o.id,
            type: 'accept',
            at,
            qty: 0,
            price: null,
            reason: '券商受理（paper 模拟）',
            fee: 0,
            status: ra.core.status,
            filledQty: ra.core.filledQty,
            avgFillPrice: ra.core.avgFillPrice,
          });
          coreNow = ra.core;
        }
      }
      const r = applyEvent(coreNow, {
        type,
        qty: d.action === 'fill' ? d.qty : 0,
        price: d.action === 'fill' ? d.price : null,
      });
      if (!r.ok) {
        notes.push(`订单 #${o.id}（${o.code} ${o.side}）结算被状态机拒绝：${r.error}`);
        continue;
      }
      dataService.orderAdvanceTx({
        orderId: o.id,
        type,
        at,
        qty: d.action === 'fill' ? d.qty : 0,
        price: d.action === 'fill' ? d.price : null,
        reason: d.reason,
        fee: d.action === 'fill' ? d.fee : 0,
        status: r.core.status,
        filledQty: r.core.filledQty,
        avgFillPrice: r.core.avgFillPrice,
      });
      syncOmsEvent(o, type, d.action === 'fill' ? d.qty : 0, d.action === 'fill' ? d.price : null, d.reason, tradeDate, at);

      settlements.push({
        orderId: o.id,
        code: o.code,
        name: o.name,
        side: o.side,
        action: d.action,
        qty: d.qty,
        price: d.price,
        fee: d.fee,
        blocked: d.blocked,
        reason: d.reason,
      });

      if (d.action === 'fill') {
        filledCount += 1;
        if (o.side === 'buy') filledBuysToday.add(o.code);
      } else {
        cancelledCount += 1;
      }
    }
    if (filledBuysToday.size) filledBuysToday = new Set(filledBuysToday);

    /* ================= Step 2：评估持仓退出，挂卖单 ================= */
    const acc1 = accountOf(params, bars, tradeDate);
    const holdDates = buildHoldDates();
    const nameMap = namesOf(acc1.positions.map((p) => p.code));
    const openSellCodes = new Set(
      dataService
        .orders()
        .filter((o) => o.side === 'sell' && OPEN_STATUS.has(o.status))
        .map((o) => o.code),
    );

    for (const p of acc1.positions) {
      const name = nameMap.get(p.code) ?? p.code;
      if (filledBuysToday.has(p.code)) {
        notes.push(`${name}(${p.code}) 今日刚买入成交，受 T+1 限制不能卖出`);
        continue;
      }
      if (openSellCodes.has(p.code)) {
        notes.push(`${name}(${p.code}) 已有在途卖单，不重复挂`);
        continue;
      }

      const bar = bars.get(p.code);
      const closePx = bar && bar.close > 0 ? bar.close : closeOn(p.code, tradeDate);
      if (!(closePx > 0) || !(p.avgCost > 0)) continue;
      const pnlPct = closePx / p.avgCost - 1;
      const heldDays = holdDaysOf(holdDates.get(p.code), tradeDate, days);

      let reason = '';
      if (params.stopLossPct > 0 && pnlPct <= -params.stopLossPct) {
        reason = `止损：收盘 ${closePx} 较成本 ${p.avgCost.toFixed(3)} 跌 ${(pnlPct * 100).toFixed(2)}%（阈值 -${(params.stopLossPct * 100).toFixed(1)}%）`;
      } else if (params.takeProfitPct > 0 && pnlPct >= params.takeProfitPct) {
        reason = `止盈：收盘 ${closePx} 较成本 ${p.avgCost.toFixed(3)} 涨 ${(pnlPct * 100).toFixed(2)}%（阈值 +${(params.takeProfitPct * 100).toFixed(1)}%）`;
      } else if (params.holdDays > 0 && heldDays >= params.holdDays) {
        reason = `持有到期：已持有 ${heldDays} 个交易日（上限 ${params.holdDays}）`;
      }
      if (!reason) continue;

      const limit = limitPriceOf(closePx, 'sell', params.limitBufferPct);
      const clientId = `paper:${tradeDate}:${p.code}:sell`;
      if (dataService.orderByClientId(clientId)) {
        notes.push(`${p.code} 当日已挂过卖单（幂等跳过）`);
        continue;
      }
      const id = dataService.orderCreate({
        code: p.code,
        name,
        side: 'sell',
        status: 'submitted',
        orderQty: p.qty,
        filledQty: 0,
        avgFillPrice: null,
        limitPrice: limit,
        source: 'signal',
        note: `paper 日常 ${tradeDate}｜${reason}`,
        at: atCloseOf(tradeDate),
        clientId,
      });
      let sellOk = id > 0;
      if (id > 0) {
        // v0.9.51：退出卖单不经过买入预算闸门，但要留下 OMS 事件轨迹（与 UI 卖单同一口径）
        const bridge = dailyOrderSubmitted({
          dbOrderId: id, code: p.code, name, side: 'sell', qty: p.qty, refPrice: limit,
          signalDate: tradeDate, tradeDate,
          verdict: {
            allowed: true, maxQty: p.qty, budget: limit * p.qty,
            rule: 'sell-not-buy-gate',
            reason: '卖单不经过买入预算闸门（gateBuy 只判买入），如实留痕',
          },
          at: atCloseOf(tradeDate),
        });
        if (!bridge.ok) {
          dataService.orderDelete(id);
          sellOk = false;
          notes.push(`${p.code} 退出卖单 OMS 同步失败，已撤销 DB 单：${bridge.error}`);
        }
      }
      exitOrders.push({
        code: p.code,
        name,
        ok: sellOk,
        orderId: sellOk ? id : 0,
        qty: p.qty,
        price: limit,
        reason,
      });
    }

    /* ================= Step 3：按当日数据选股 → 过闸门 → 挂买单 ================= */
    // ★ asOf=tradeDate：选股只看到 tradeDate 及以前的数据（无未来函数）
    // ★ v0.9.44：把 ST / 退市整理标的的排除口径**显式传下去**，而不是靠选股层默认值 ——
    //   默认值会随版本变，而「这一天的纸面净值是按什么口径选出来的」必须钉死在参数里。
    /**
     * v0.9.73 策略隔离：单榜结果按 strategyId 过滤后再取 TopN。
     * 必须向选股层多要候选（单榜本身按分数截前 topN，不放大就会把目标策略的票提前截掉），
     * 放大只发生在筛选之前，不改变任何评分/排序；未设 strategyId 时 topN 逐字不变。
     */
    const isolated = params.strategyId;
    const screenTopN = isolated ? Math.max(100, params.topN * 10) : params.topN;
    const screen = await strategyService.runScreener(
      {
        date: tradeDate,
        filter: {
          excludeSt: params.excludeSt,
          excludeDelisting: params.excludeDelist,
          // v0.9.45：财报两条同样显式传，理由同上
          excludeTwoYearLoss: params.excludeTwoYearLoss,
          excludeNegativeEquity: params.excludeNegativeEquity,
        },
      },
      screenTopN,
      // v0.9.59：纸面流水线保持单榜口径（与 v0.9.58 逐字一致），不吃分族后的 2 倍候选
      { familySplit: false },
    );
    // ★ 选股缓存只存一份，跑完历史日期后必须作废，否则仪表盘会把历史日的结果当成最新结果展示
    strategyService.invalidateScreenCache('paperDaily');
    const rawSignals = screen.signals ?? [];
    const signals = isolated
      ? rawSignals.filter((s) => s.strategyId === isolated).slice(0, params.topN)
      : rawSignals;
    if (isolated) {
      notes.push(
        `策略隔离：本轮只采用「${isolated}」信号（单榜放大取样 ${screenTopN} 只 → 命中 ${signals.length} 只），`
        + '其它策略的候选一律不建单；口径与全策略账户不可直接比较',
      );
    }
    if (typeof screen.filteredCount === 'number' && screen.filteredCount > 0) {
      notes.push(
        `选股层已排除 ${screen.filteredCount} 只风险标的（`
        + `${params.excludeSt ? 'ST/风险警示' : '未排除 ST'}、`
        + `${params.excludeDelist ? '退市整理期' : '未排除退市整理'}）`,
      );
    }
    if (typeof screen.financialExcluded === 'number' && screen.financialExcluded > 0) {
      notes.push(
        `选股层按财报口径排除 ${screen.financialExcluded} 只（连亏两年 / 净资产为负，按公告日做时点判定）`,
      );
    }
    if (typeof screen.financialUnknown === 'number' && screen.financialUnknown > 0) {
      notes.push(
        `选股池内 ${screen.financialUnknown} 只无可用财报数据 → 财报口径判不了（未排除，`
        + '如需覆盖请到「设置 · 财报数据」拉取）',
      );
    }

    const acc2 = accountOf(params, bars, tradeDate);
    const limits = limitsOf(params);
    const heldCodes = new Set(acc2.positions.map((p) => p.code));
    const openBuyCodes = new Set(
      dataService
        .orders()
        .filter((o) => o.side === 'buy' && OPEN_STATUS.has(o.status))
        .map((o) => o.code),
    );
    const prevDate = prevTradeDateOf(tradeDate, days);
    const prevEqRow = prevDate ? dataService.paperEquityGet(prevDate) : null;
    const dayStartEquity = prevEqRow?.equity ?? params.initialCapital;

    let reservedValue = acc2.pendingBuyValue;
    let reservedCount = acc2.pendingCount;
    let cashLeft = acc2.cash;
    const topSignals = signals.slice(0, params.topN);
    const candidateNames = namesOf(topSignals.map((s) => s.code));
    /** v0.9.44：候选标的的退市口径（建仓前的第二道拦截，与选股层同一份判定） */
    const candCtx = (() => {
      try {
        return dataService.delistContextOf(topSignals.map((s) => s.code), tradeDate);
      } catch {
        return new Map<string, import('@shared/types/paper').PaperDelistContext>();
      }
    })();
    let riskBlockedCandidates = 0;
    /**
     * v0.9.45：候选标的的财报事实（只查这几只，几毫秒）。
     * ★ 与选股层同一个纯函数判定；这一层存在的理由是「signals 可能来自旧口径的缓存」。
     */
    const finIndex = (params.excludeTwoYearLoss || params.excludeNegativeEquity)
      ? (() => {
        try {
          return indexFinancial(dataService.financialRows(topSignals.map((s) => s.code)));
        } catch {
          return new Map<string, import('@shared/types/financial').FinancialRow[]>();
        }
      })()
      : new Map<string, import('@shared/types/financial').FinancialRow[]>();
    const finUnknown: string[] = [];

    for (const sig of topSignals) {
      const code = sig.code;
      const name = sig.name || candidateNames.get(code) || code;
      const push = (ok: boolean, orderId: number, qty: number, price: number, reason: string): void => {
        entryOrders.push({ code, name, ok, orderId, qty, price, reason });
      };

      if (heldCodes.has(code)) {
        push(false, 0, 0, 0, '已持有该标的（不加仓，同一标的只留一笔）');
        continue;
      }
      if (openBuyCodes.has(code)) {
        push(false, 0, 0, 0, '已有在途买单未完成');
        continue;
      }
      const bar = bars.get(code);
      if (!bar || !(bar.close > 0)) {
        push(false, 0, 0, 0, '当日无 K 线（停牌/未上市），不建单也不猜价');
        continue;
      }

      /* v0.9.44 第二道拦截：选股层已排除 ST / 退市整理，这里再判一次。
         为什么要有第二道：signals 可能来自缓存（旧口径算的），也可能参数被中途改动；
         而「买进一只 15 天后强制摘牌的票」这种错误的代价，比多一次判断大得多。 */
      const dc = candCtx.get(code);
      if (dc) {
        if (params.excludeSt && dc.riskName) {
          riskBlockedCandidates += 1;
          push(false, 0, 0, 0, `${name} 属风险警示股（名称含 ST/退），按当前口径排除建仓`);
          continue;
        }
        if (params.excludeDelist && (dc.inWindow || (dc.outDate && dc.outDate <= tradeDate))) {
          riskBlockedCandidates += 1;
          push(false, 0, 0, 0, `${name} 处于退市整理期或已退市（${dc.basis}），按当前口径排除建仓`);
          continue;
        }
      }

      /* v0.9.45 财报口径第二道拦截：连亏两年 / 净资产为负（按公告日做时点判定）。
         「不知道」不算「没问题」：无财报数据的标的只记 note，不拦。 */
      if (params.excludeTwoYearLoss || params.excludeNegativeEquity) {
        const v = verdictOfIndexed(finIndex, code, tradeDate, {
          excludeTwoYearLoss: params.excludeTwoYearLoss,
          excludeNegativeEquity: params.excludeNegativeEquity,
        });
        if (v.excluded) {
          riskBlockedCandidates += 1;
          push(false, 0, 0, 0, `${name} 财报口径排除建仓：${v.reason}`);
          continue;
        }
        if (!v.known) finUnknown.push(`${name}(${code})`);
      }

      const limit = limitPriceOf(bar.close, 'buy', params.limitBufferPct);
      const gate = gateBuy({
        state: {
          equity: acc2.equity,
          positionValue: acc2.positionValue + reservedValue,
          positionCount: acc2.positions.length + reservedCount,
          dayStartEquity,
        },
        limits,
        price: limit,
        maxVolumePct: params.maxVolumePct,
        volumeShares: bar.volume,
      });
      if (!gate.allowed) {
        push(false, 0, 0, limit, gate.reason);
        continue;
      }

      /* v0.9.51 第二道闸门（新引擎 RMS）：与 UI 主下单同口径 —— YAML 参数 ∩ paper 上限取严。
         旧 gateBuy 保留为第一道，DB 行为与历史净值口径不变；这里只做前置拒绝 / 缩量。 */
      const state = portfolioStateFromAccount(acc2, {
        limits,
        capital: params.initialCapital,
        maxVolumePct: params.maxVolumePct,
        priceByCode: { [code]: limit },
        volumeByCode: { [code]: Number(bar.volume) || 0 },
        dayStartEquity,
        peakEquity: peakEquityBefore(tradeDate, params.initialCapital),
        lotSize: LOT_SIZE,
      });
      // gateBuy 已把在途挂单算进 reserved*，RMS 必须同口径，否则两道闸门互相打架
      state.positionValue += reservedValue;
      state.positionCount += reservedCount;
      const verdict = dailyRiskCheck({
        code, refPrice: limit, requestedQty: gate.maxQty, state, limits,
        signalDate: tradeDate, tradeDate, at: atCloseOf(tradeDate),
      });
      if (!verdict.allowed) {
        push(false, 0, 0, limit, `RMS 拒绝建仓：${verdict.reason}`);
        continue;
      }

      const maxByCash = Math.floor(cashLeft / (limit * LOT_SIZE)) * LOT_SIZE;
      const qty = Math.min(gate.maxQty, maxByCash, verdict.maxQty > 0 ? verdict.maxQty : Number.POSITIVE_INFINITY);
      if (qty < LOT_SIZE) {
        push(false, 0, 0, limit, `可用现金 ${cashLeft.toFixed(0)} 元买不起 1 手（限价 ${limit} × ${LOT_SIZE} 股）`);
        continue;
      }

      const clientId = `paper:${tradeDate}:${code}:buy`;
      if (dataService.orderByClientId(clientId)) {
        push(false, 0, 0, limit, '当日已建过该标的买单（幂等跳过）');
        continue;
      }
      const id = dataService.orderCreate({
        code,
        name,
        side: 'buy',
        status: 'submitted',
        orderQty: qty,
        filledQty: 0,
        avgFillPrice: null,
        limitPrice: limit,
        source: 'signal',
        note: `paper 日常 ${tradeDate}｜评分 ${sig.score}｜闸门口径：${gate.reason}`,
        at: atCloseOf(tradeDate),
        clientId,
      });
      if (id <= 0) {
        push(false, 0, 0, limit, '写入订单失败（数据库被占用？）');
        continue;
      }
      const bridge = dailyOrderSubmitted({
        dbOrderId: id, code, name, side: 'buy', qty, refPrice: limit,
        signalDate: tradeDate, tradeDate, verdict,
        stopLossPct: params.stopLossPct, at: atCloseOf(tradeDate),
      });
      if (!bridge.ok) {
        // 与 UI 主下单同一口径：仿真接口拒收就撤掉刚写的 DB 单，绝不留「本地有单、发送端没有」的孤儿
        dataService.orderDelete(id);
        push(false, 0, 0, limit, `OMS 同步失败，已撤销 DB 单：${bridge.error}`);
        continue;
      }
      reservedValue += qty * limit;
      reservedCount += 1;
      cashLeft -= qty * limit;
      openBuyCodes.add(code);
      push(true, id, qty, limit, `放行 ${qty} 股 @ ${limit}（次日结算）｜gate.maxQty=${gate.maxQty}｜RMS=${verdict.rule}`);
    }

    /* ================= Step 4：记账（当日收盘快照） ================= */
    if (riskBlockedCandidates > 0) {
      notes.push(
        `建单前第二道拦截：${riskBlockedCandidates} 只候选因 ST/退市整理/财报口径被拒（选股层已拦一次，`
        + '这里是防「缓存里的旧口径结果」和「参数中途被改」的兜底）',
      );
    }
    if (omsUnmappedCount > 0) {
      notes.push(
        `本轮有 ${omsUnmappedCount} 笔结算事件来自引擎接入前创建的历史订单：DB 台账照常记账，`
        + 'OMS 无映射（未伪造轨迹），可在「引擎对账」的 dbUnmapped 中查到。',
      );
    }
    // ★ v0.9.45：财报未知必须如实写出来。「没排除」有两种完全不同的含义，
    //   一是「查了，没问题」，二是「没数据，判不了」—— 混为一谈就是自欺。
    if (finUnknown.length > 0) {
      notes.push(
        `财报口径未知 ${finUnknown.length} 只（库内无截至 ${tradeDate} 已公告的财报，`
        + `未排除但也不代表没问题）：${finUnknown.slice(0, 5).join('、')}${finUnknown.length > 5 ? ' 等' : ''}`,
      );
    }
    const finalAcc = accountOf(params, bars, tradeDate);
    const baseline = prevEqRow ? prevEqRow.equity : params.initialCapital;
    const dayPnl = round2(finalAcc.equity - baseline);
    const cumPnl = round2(finalAcc.equity - params.initialCapital);
    const equityRow: PaperEquityRow = {
      tradeDate,
      cash: round2(finalAcc.cash),
      positionValue: round2(finalAcc.positionValue),
      equity: round2(finalAcc.equity),
      dayPnl,
      cumPnl,
      positionsCount: finalAcc.positions.length,
      note:
        `结算 ${settlements.length} 笔（成交 ${filledCount} / 撤单 ${cancelledCount}）；`
        + `挂卖 ${exitOrders.filter((o) => o.ok).length} 张、挂买 ${entryOrders.filter((o) => o.ok).length} 张。`
        + '估值按当日收盘价，已扣费用。',
      createdAt: new Date().toISOString(),
    };
    dataService.paperEquityWrite(equityRow);

    const finishedAt = new Date().toISOString();
    dataService.paperRunFinish({
      tradeDate,
      finishedAt,
      status: 'ok',
      settled: settlements.length,
      filled: filledCount,
      cancelled: cancelledCount,
      exits: exitOrders.filter((o) => o.ok).length,
      placed: entryOrders.filter((o) => o.ok).length,
      rejected: entryOrders.filter((o) => !o.ok).length,
      equity: equityRow.equity,
      cash: equityRow.cash,
      positionValue: equityRow.positionValue,
      dayPnl,
      blockers: [],
      detail: {
        trigger,
        backfill,
        params,
        // v0.9.44：把 notes 一并留痕（选股层排除了几只、有没有整理期首日、第二道拦截拒了几只）
        notes,
        settlements,
        exitOrders,
        entryOrders,
        topSignals: signals.slice(0, params.topN).map((s) => ({ code: s.code, name: s.name, score: s.score })),
      },
    });

    /* ---- 留痕：这次日常化的输入是什么（配置指纹 + 数据版本） ---- */
    try {
      const st = dataService.getStatus();
      const snap = buildConfigSnapshot({
        configs: strategyService.getConfig(),
        strategyId: 'paperDaily',
        dataVersion: dataVersionOf({ barTo: st.barTo, barCount: st.barCount, poolLimit: st.poolLimit }),
        appVersion: getAppInfo().version,
        selectionMode: 'topN',
      });
      persistRunLog('paperDaily', snap, 'paperDaily', {
        tradeDate,
        trigger,
        backfill,
        settled: settlements.length,
        filled: filledCount,
        cancelled: cancelledCount,
        exits: exitOrders.filter((o) => o.ok).length,
        placed: entryOrders.filter((o) => o.ok).length,
        equity: equityRow.equity,
        dayPnl,
        cumPnl,
        positions: finalAcc.positions.length,
        totalFee: finalAcc.totalFee ?? 0,
      });
    } catch (e) {
      notes.push(`留痕写入失败（不影响本次结果）：${e instanceof Error ? e.message : String(e)}`);
    }

    log.info(
      `[paperDaily] ${tradeDate} 完成：结算 ${settlements.length}（成交 ${filledCount}/撤 ${cancelledCount}）、`
      + `挂卖 ${exitOrders.filter((o) => o.ok).length}、挂买 ${entryOrders.filter((o) => o.ok).length}、`
      + `权益 ${equityRow.equity.toFixed(0)} 元（当日 ${dayPnl >= 0 ? '+' : ''}${dayPnl.toFixed(0)}）`,
    );

    return {
      ok: true,
      skipped: false,
      tradeDate,
      backfill,
      blockers: [],
      settlements,
      exitOrders,
      entryOrders,
      account: finalAcc,
      equity: equityRow,
      notes,
      startedAt,
      finishedAt,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.error(`[paperDaily] ${tradeDate} 执行失败：${msg}`);
    try {
      dataService.paperRunFinish({
        tradeDate,
        finishedAt: new Date().toISOString(),
        status: 'error',
        settled: settlements.length,
        filled: filledCount,
        cancelled: cancelledCount,
        exits: exitOrders.filter((o) => o.ok).length,
        placed: entryOrders.filter((o) => o.ok).length,
        rejected: entryOrders.filter((o) => !o.ok).length,
        equity: null,
        cash: null,
        positionValue: null,
        dayPnl: null,
        blockers: [msg],
        detail: { trigger, params, notes },
      });
    } catch {
      /* 记录失败就不再折腾 */
    }
    return { ...base(), notes: [...notes, `执行失败：${msg}`] };
  }
}

/* ============================== 回补与状态 ============================== */

/**
 * 回补最近 N 个交易日。
 * ★ 用途：刚装软件时库里已有历史数据，可以一次性把过去 N 天的日常化补出来，
 *   得到一条足够长的纸面净值曲线，而不是「从今天开始等 20 天」。
 * ★ 代价必须说清楚：补跑用的是**今天库里的历史数据**，若这段历史后来被数据源修正过，
 *   补出来的曲线与「当时真跑」会有差异。所以 UI 上要把补跑与实跑分开标注。
 */
async function backfill(req?: PaperBackfillRequest): Promise<PaperBackfillResult> {
  const days = dataService.tradingDays();
  const n = Math.max(1, Math.min(250, Math.round(Number(req?.days) || 20)));
  const params = normalizePaperParams(req?.params ?? store.get('paperParams'));
  if (days.length === 0) {
    return { ok: false, requested: n, ran: 0, skipped: 0, blocked: 0, results: [], note: '库内没有交易日数据' };
  }
  const target = days.slice(-n);
  const results: PaperDailyResult[] = [];
  let ran = 0;
  let skipped = 0;
  let blocked = 0;
  for (const d of target) {
    const r = await runOnce({ tradeDate: d, params, trigger: 'backfill' });
    results.push(r);
    if (r.skipped) skipped += 1;
    else if (r.blockers.length) blocked += 1;
    else if (r.ok) ran += 1;
  }
  log.info(`[paperDaily] 回补 ${target.length} 个交易日：实跑 ${ran} / 跳过 ${skipped} / 被拦 ${blocked}`);
  return {
    ok: ran > 0,
    requested: target.length,
    ran,
    skipped,
    blocked,
    results,
    note:
      `已处理最近 ${target.length} 个交易日：实跑 ${ran}、已存在跳过 ${skipped}、前置闸门拦下 ${blocked}。`
      + '补跑使用当前库内的历史数据，若历史数据后来被修正，与原「当天真跑」会有差异 —— 不要把这批当成当时的事实。',
  };
}

function status(): PaperDailyStatus {
  const params = normalizePaperParams(store.get('paperParams'));
  const days = dataService.tradingDays();
  const latestTradeDate = days.length ? (days[days.length - 1] ?? '') : '';
  const runs = dataService.paperRuns(60);
  const equitySeries = dataService.paperEquitySeries(250);
  const orders = dataService.orders();
  const account = accountOf(params, null, latestTradeDate);
  return {
    params,
    runs,
    equitySeries,
    latestRun: runs[0] ?? null,
    latestEquity: equitySeries.length ? (equitySeries[equitySeries.length - 1] ?? null) : null,
    tradeDayCount: days.length,
    latestTradeDate,
    account,
    openOrders: orders.filter((o) => OPEN_STATUS.has(o.status)).length,
    totalOrders: orders.length,
    note:
      '全部为 paper 模拟：不连券商、不报单、不动真实资金。成交由日频限价单规则判定，'
      + '净值曲线是该规则的产物，与真实账户必然不同 —— 它证明流程闭环，不证明策略能赚钱。',
  };
}

function getParams(): PaperParams {
  return normalizePaperParams(store.get('paperParams'));
}

function setParams(input: Partial<PaperParams> | undefined): { ok: boolean; params: PaperParams } {
  const params = normalizePaperParams({ ...getParams(), ...(input ?? {}) });
  store.set('paperParams', params);
  log.info('[paperDaily] 参数已保存', params);
  return { ok: true, params };
}

/**
 * 重置模拟盘（破坏性）：清空台账、运行记录与净值曲线。
 * 服务层要求显式口令，不只靠 UI 拦 —— 一次误点会抹掉全部纸面记录。
 */
function reset(confirm: string): { ok: boolean; deletedOrders: number; error: string | null } {
  const r = dataService.paperReset(confirm);
  if (r.ok) log.warn(`[paperDaily] 模拟盘已重置，清空 ${r.deletedOrders} 张订单`);
  return r;
}

/** 跑完后给一条桌面通知（定时任务用；失败不影响结果） */
function notify(result: PaperDailyResult): void {
  try {
    if (typeof Notification === 'undefined') return;
    if (!result.ok) {
      new Notification({
        title: 'QuantPilot 日常化未跑成',
        body: result.blockers[0] ?? result.notes[0] ?? '原因见运行记录',
      }).show();
      return;
    }
    const eq = result.equity?.equity ?? 0;
    const pnl = result.equity?.dayPnl ?? 0;
    new Notification({
      title: `QuantPilot 日常化完成 · ${result.tradeDate}`,
      body: `结算 ${result.settlements.length} 笔、挂单 ${result.entryOrders.filter((o) => o.ok).length + result.exitOrders.filter((o) => o.ok).length} 张；权益 ${eq.toFixed(0)} 元（${pnl >= 0 ? '+' : ''}${pnl.toFixed(0)}）`,
    }).show();
  } catch {
    /* 通知失败不追究 */
  }
}

export const paperDailyService = {
  runOnce,
  backfill,
  status,
  getParams,
  setParams,
  reset,
  notify,
};
