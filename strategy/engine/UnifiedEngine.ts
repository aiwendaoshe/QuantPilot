import { runBacktest, type BacktestRange } from '../backtest';
import type { StrategyBase } from '../StrategyBase';
import type { DailyBar, StockSeries } from '../../src/shared/types/stock';
import type { BacktestOptions, BacktestResult } from '../../src/shared/types/backtest';
import { stableStringify } from '../configSnapshot';
import { generate_signals, signals_to_orders } from './signals';
import {
  makeDataFeed, makeClock, makeExecutionAdapter, ADAPT_POINTS, type ExecutionAdapter,
} from './adapters';
import { RiskManager } from './RiskManager';
import { SimBroker } from './SimBroker';
import { OrderManager } from './OrderManager';
import { RunArchive, type RunResultLike, type ArchiveManifest } from './RunArchive';
import { factorScoreOf, type StrategySpec } from './config';
import { AuditLog } from './AuditLog';
import type {
  EngineMode, GenerateSignalsInput, GenerateSignalsResult,
  PortfolioState, OrderDraft, OmsReconcileReport,
} from './types';

/**
 * 统一引擎（实现 3 的编排层）
 *
 * ★ backtest 与 simulation 两条路径共用同一对纯函数：
 *     generate_signals(data) → signals_to_orders(signals, portfolio_state, risk_manager)
 *   差异只在三处，且全部经 adapters.ts 注入：数据源（DataFeed）、时钟（Clock）、
 *   订单执行适配器（ExecutionAdapter / SimBroker）。
 *
 * ★ 回测路径的完整净值仍由项目已有的 `runBacktest` 计算 —— 它内部第 814-838 行
 *   已改为调用 generate_signals（v0.9.49 接入，严格等价），信号口径与仿真一致；
 *   其精细撮合（涨跌停 / 退市 / 冲击成本 / T+1）保留，未被本层重写。
 *
 * ★ 冒烟测试可比较两模式 signalLog：同一份历史数据、同一组输入 → 输出逐字节一致。
 *   （两模式的**持仓**会随成交分叉，那是组合状态不同，不是纯函数输出不同；
 *    冒烟测试用固定的 heldCodes 隔离这一变量。）
 *
 * ⚠️ 全程 paper / 仿真，不连券商、不动真实资金。
 */

export interface UnifiedRunInput {
  mode: EngineMode;
  spec: StrategySpec;
  strategy: StrategyBase;
  pool: StockSeries[];
  audit: AuditLog;
  riskManager: RiskManager;
  appVersion: string;
  dataVersion: string;
  specYamlText?: string;
  specPath?: string;
  specSource?: 'file' | 'default';
  /** 冒烟测试用：固定 heldCodes，让两模式 generate_signals 输入完全一致 */
  fixedHeldCodes?: readonly string[];
  /** 注入执行适配器（默认按 mode 由 adapters 工厂构造） */
  executionAdapter?: ExecutionAdapter;
}

export interface SignalLogRow {
  date: string;
  result: GenerateSignalsResult;
}

export interface UnifiedRunResult {
  mode: EngineMode;
  signalLog: SignalLogRow[];
  orderLog: Array<{ date: string; orders: OrderDraft[]; rejected: number }>;
  equityCurve: Array<{ date: string; equity: number }>;
  runResult: RunResultLike;
  backtestResult?: BacktestResult;
  omsReconcile?: OmsReconcileReport;
  archive: ArchiveManifest;
  adaptPoints: readonly string[];
  note: string;
}

function optionsFromSpec(spec: StrategySpec): BacktestOptions {
  return {
    initialCapital: spec.cost.initialCapital,
    commissionRate: spec.cost.commissionRate,
    stampTaxRate: spec.cost.stampTaxRate,
    minCommission: spec.cost.minCommission,
    slippage: spec.cost.slippage,
    stopLossPct: spec.risk.stopLossPct,
    takeProfitPct: spec.cost.takeProfitPct,
    tPlusOne: true,
    holdDays: spec.cost.holdDays,
    selectionMode: spec.rebalance.selectionMode,
    positionPct: spec.rebalance.positionPct,
    maxPositions: spec.rebalance.maxPositions,
    impactCoef: spec.cost.impactCoef,
    fillPriceMode: spec.cost.fillPriceMode,
    riskLimits: {
      maxSinglePct: spec.risk.maxSinglePct,
      maxTotalPct: 0.9,
      maxPositions: spec.rebalance.maxPositions,
      maxDailyLossPct: 0.03,
    },
  };
}

function backtestRunResult(r: BacktestResult): RunResultLike {
  return {
    equityCurve: r.equityCurve,
    trades: r.trades.map((t) => ({
      code: t.code, name: t.name, signalDate: t.signalDate, entryDate: t.entryDate,
      entryPrice: t.entryPrice, qty: t.qty, exitDate: t.exitDate, exitPrice: t.exitPrice,
      pnlPct: t.pnlPct, netPnl: t.netPnl, reason: t.reason,
    })),
    metrics: {
      initialCapital: r.initialCapital,
      finalCapital: r.finalCapital,
      totalReturn: r.initialCapital > 0 ? r.finalCapital / r.initialCapital - 1 : null,
      totalTrades: r.totalTrades,
      signalsGenerated: r.signalsGenerated,
      winRate: r.winRate,
      profitFactor: r.profitFactor,
      maxDrawdown: r.maxDrawdown,
      sharpe: r.sharpe,
      riskBlockedBuys: r.riskBlockedBuys,
      unfillableBuys: r.unfillableBuys,
      selectionMode: r.selectionMode,
    },
    notes: r.notes,
  };
}

export class UnifiedEngine {
  /** 供冒烟测试直接调用：把两模式 adapter 归一后的数据喂给同一个纯函数 */
  static signalsForMode(
    mode: EngineMode,
    pool: StockSeries[],
    strategy: StrategyBase,
    heldCodes: readonly string[],
    input: Omit<GenerateSignalsInput, 'date' | 'universe' | 'strategy' | 'heldCodes'>,
    date: string,
    rankScore?: GenerateSignalsInput['rankScore'],
  ): GenerateSignalsResult {
    const feed = makeDataFeed(mode, { pool });
    return generate_signals({
      date,
      universe: feed.universe(),
      strategy,
      heldCodes,
      selectionMode: input.selectionMode,
      maxPositions: input.maxPositions,
      ...(rankScore ? { rankScore } : {}),
    });
  }

  static run(input: UnifiedRunInput): UnifiedRunResult {
    const { mode, spec, strategy, pool, audit, riskManager } = input;
    const feed = makeDataFeed(mode, { pool });
    const adapter = input.executionAdapter ?? makeExecutionAdapter(mode);
    const allDates = [...new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))].sort();
    const clock = makeClock(mode, allDates, spec.rebalance.frequency);
    const range: BacktestRange | undefined = spec.backtest.range.startDate && spec.backtest.range.endDate
      ? { startDate: spec.backtest.range.startDate, endDate: spec.backtest.range.endDate }
      : undefined;
    const rankScore = factorScoreOf(spec.factors.weights);

    audit.append({
      component: 'ENGINE', kind: 'engine.start', decision: 'INFO', mode,
      reason: `统一引擎启动：${mode}｜${adapter.label}｜${clock.note}`,
      summary: { adaptPoints: [...ADAPT_POINTS], clockDates: clock.dates.length, poolSize: pool.length },
    });

    /* ---------- ① 两模式共用：逐决策日 generate_signals ---------- */
    const signalLog: SignalLogRow[] = [];
    for (const date of clock.dates) {
      signalLog.push({
        date,
        result: generate_signals({
          date,
          universe: feed.universe().map((u) => ({ meta: u.meta, bars: u.bars.filter((b) => b.date <= date) })),
          strategy,
          heldCodes: input.fixedHeldCodes ?? [],
          selectionMode: spec.rebalance.selectionMode,
          maxPositions: spec.rebalance.maxPositions,
          rankScore,
        }),
      });
    }

    /* ---------- ② backtest 路径：完整净值交给 runBacktest（信号口径已统一） ----------
     * 两模式在这里同样调用 signals_to_orders 产出标准订单意图；
     * 回测的「执行适配器」就是 runBacktest（精细撮合器：涨跌停/退市/冲击成本/T+1），
     * 它不吃这些意图、只负责算净值 —— 差异被严格限制在适配层，策略逻辑零分叉。
     */
    if (mode === 'backtest') {
      const bt = runBacktest(strategy, pool, optionsFromSpec(spec), range);
      const orderLog: UnifiedRunResult['orderLog'] = [];
      for (const row of signalLog) {
        const priceByCode: Record<string, number> = {};
        const volumeByCode: Record<string, number> = {};
        for (const u of feed.universe()) {
          priceByCode[u.meta.code] = feed.priceOf(u.meta.code, row.date);
          volumeByCode[u.meta.code] = feed.volumeOf(u.meta.code, row.date);
        }
        const state: PortfolioState = {
          equity: spec.cost.initialCapital, cash: spec.cost.initialCapital,
          positionValue: 0, positionCount: 0, dayStartEquity: 0,
          peakEquity: spec.cost.initialCapital, initialCapital: spec.cost.initialCapital,
          priceByCode, volumeByCode, maxVolumePct: 0.05,
          positionPct: spec.rebalance.positionPct,
          selectionMode: spec.rebalance.selectionMode, lotSize: 100,
        };
        const { orders, rejected } = signals_to_orders(row.result.signals, state, riskManager);
        orderLog.push({ date: row.date, orders, rejected: rejected.length });
      }
      const runResult = backtestRunResult(bt);
      const archive = RunArchive.write({
        spec, specSource: input.specSource ?? 'file', specPath: input.specPath ?? 'config/strategy.yaml',
        specYamlText: input.specYamlText, appVersion: input.appVersion, mode,
        dataVersion: input.dataVersion, result: runResult, outRoot: spec.experiment.outRoot, audit,
      });
      return {
        mode, signalLog, orderLog, equityCurve: bt.equityCurve, runResult,
        backtestResult: bt, archive, adaptPoints: ADAPT_POINTS,
        note: '回测路径：generate_signals + signals_to_orders 统一信号/订单口径；'
          + '完整净值由执行适配器 runBacktest 精细撮合器计算（未被重写）。'
          + `共 ${signalLog.length} 个决策日，${bt.totalTrades} 笔成交。`,
      };
    }

    /* ---------- ③ simulation 路径：signals_to_orders → OMS → SimBroker ---------- */
    const broker = new SimBroker();
    const oms = new OrderManager(broker, audit, { mode });
    const orderLog: UnifiedRunResult['orderLog'] = [];
    const equityCurve: Array<{ date: string; equity: number }> = [];
    let cash = spec.cost.initialCapital;
    let positionValue = 0;
    let peakEquity = cash;
    let positionCount = 0;
    const openIds: string[] = [];

    for (const date of clock.dates) {
      // 组合状态按各自时钟算出（这是唯一随模式变化的东西，不是策略逻辑）
      const priceByCode: Record<string, number> = {};
      const volumeByCode: Record<string, number> = {};
      for (const u of feed.universe()) {
        priceByCode[u.meta.code] = feed.priceOf(u.meta.code, date);
        volumeByCode[u.meta.code] = feed.volumeOf(u.meta.code, date);
      }
      const equity = cash + positionValue;
      peakEquity = Math.max(peakEquity, equity);
      const state: PortfolioState = {
        equity, cash, positionValue, positionCount,
        dayStartEquity: 0, peakEquity, initialCapital: spec.cost.initialCapital,
        priceByCode, volumeByCode,
        maxVolumePct: 0.05,
        positionPct: spec.rebalance.positionPct,
        selectionMode: spec.rebalance.selectionMode,
        lotSize: 100,
      };

      const sig = generate_signals({
        date,
        universe: feed.universe().map((u) => ({ meta: u.meta, bars: u.bars.filter((b) => b.date <= date) })),
        strategy,
        heldCodes: [],
        selectionMode: spec.rebalance.selectionMode,
        maxPositions: spec.rebalance.maxPositions,
        rankScore,
      });
      const { orders, rejected } = signals_to_orders(sig.signals, state, riskManager);
      orderLog.push({ date, orders, rejected: rejected.length });

      if (clock.canOpenOn(date)) {
        for (const intent of orders) {
          const normalized = adapter.normalize(intent, feed);
          const r = oms.submit(normalized);
          if (r.accepted) openIds.push(r.orderId);
        }
      }

      // T+1 结算：用次一交易日 K 线判定挂单（复用 evaluateFill），不假设当日成交
      const nextDate = clock.dates[clock.dates.indexOf(date) + 1];
      const stillOpen: string[] = [];
      for (const id of openIds) {
        if (oms.isTerminal(id)) continue;
        // 用订单 code 取次日 K 线（SimBroker 内部已按 id 限价）
        const code = broker.query(id)?.code ?? '';
        const nextBar: DailyBar | null = nextDate
          ? (pool.find((s) => s.meta.code === code)?.bars.find((b) => b.date === nextDate) ?? null)
          : null;
        const decision = broker.evaluateSettle(id, nextBar);
        if (!decision) { stillOpen.push(id); continue; }
        if (decision.action === 'fill' && decision.qty > 0) {
          const partial = decision.partial === true;
          const res = partial
            ? oms.partialFill(id, decision.qty, decision.price, decision.reason)
            : oms.fill(id, decision.qty, decision.price, decision.reason);
          if (res.ok && !partial) {
            cash -= decision.amount + decision.fee;
            positionValue += decision.amount;
            positionCount += 1;
          }
          if (partial) stillOpen.push(id);
        } else {
          oms.cancel(id, decision.reason);
        }
      }
      openIds.length = 0;
      openIds.push(...stillOpen);

      equityCurve.push({ date, equity: cash + positionValue });
    }

    const omsReconcile = oms.reconcile();
    const finalEquity = equityCurve[equityCurve.length - 1]?.equity ?? spec.cost.initialCapital;
    const runResult: RunResultLike = {
      equityCurve,
      trades: [],
      metrics: {
        initialCapital: spec.cost.initialCapital,
        finalEquity,
        totalReturn: finalEquity / spec.cost.initialCapital - 1,
        decisionDays: clock.dates.length,
        ordersSubmitted: orderLog.reduce((s, r) => s + r.orders.length, 0),
        ordersRejected: orderLog.reduce((s, r) => s + r.rejected, 0),
        omsLocalOrders: omsReconcile.localOrders,
        omsRemoteOrders: omsReconcile.remoteOrders,
        reconcileIssues: omsReconcile.issues.length,
      },
      notes: [
        '仿真路径（paper）：信号与回测共用 generate_signals，订单共用 signals_to_orders。',
        '★ 本路径不建模持仓退出与完整净值曲线，仅验证「同一套信号/订单函数 + 事件驱动 OMS + 对账」闭环；'
          + '完整净值请走 backtest 路径的 runBacktest。',
        adapter.note,
      ],
    };
    const archive = RunArchive.write({
      spec, specSource: input.specSource ?? 'file', specPath: 'config/strategy.yaml',
      specYamlText: input.specYamlText, appVersion: input.appVersion, mode,
      dataVersion: input.dataVersion, result: runResult, outRoot: spec.experiment.outRoot, audit,
    });

    return {
      mode, signalLog, orderLog, equityCurve, runResult, omsReconcile, archive,
      adaptPoints: ADAPT_POINTS,
      note: `仿真路径：${clock.dates.length} 个决策日、${orderLog.reduce((s, r) => s + r.orders.length, 0)} 笔订单意图、`
        + `OMS 对账差异 ${omsReconcile.issues.length} 条。`,
    };
  }
}

/** 供冒烟测试：比较两模式信号日志（stableStringify 保证逐字节一致） */
export function signalLogFingerprint(rows: SignalLogRow[]): string {
  return stableStringify(rows.map((r) => ({ date: r.date, ...r.result })));
}
