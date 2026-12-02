import type { DailyBar, StockMeta, StockSeries } from '../../src/shared/types/stock';
import type { EngineMode, MarketData, OrderDraft } from './types';

/**
 * 模式适配层（实现 3）—— 全工程**唯一**允许处理 mode 差异的地方
 *
 * ★ 硬规矩：策略逻辑（signals.ts）与撮合判定里不得出现 `if (mode === 'backtest')`。
 *   所有字段名差异、下单量单位差异、时钟差异、价格口径差异、执行器差异，
 *   全部在本文件显式登记，并由 ADAPT_POINTS 清单可被静态核对。
 *
 * ★ 「差异仅在于数据源、时钟和订单执行适配器」的落地：
 *    generate_signals / signals_to_orders 两模式共用同一对纯函数；
 *    下面三个工厂分别产出 DataFeed / Clock / ExecutionAdapter，插入同一个引擎循环。
 *
 * ⚠️ 全程 paper / 仿真：SimBroker 不连券商、不动真实资金。
 */

/** ① 字段名 / 口径差异表：一眼看全两模式到底哪里不一样 */
export const FIELD_MAP = {
  backtest: {
    priceField: 'open' as keyof DailyBar,
    priceNote: 'T+1 开盘价成交（唯一实盘可复现口径）',
    volumeUnit: 'lots',
    clock: 'historical',
    execution: 'runBacktest',
    dataSource: '全量历史日 K（一次载入）',
  },
  simulation: {
    priceField: 'close' as keyof DailyBar,
    priceNote: 'T 日收盘价作限价基准，T+1 由 SimBroker 按真实 K 线判定是否成交',
    volumeUnit: 'shares',
    clock: 'replay',
    execution: 'SimBroker',
    dataSource: '同一份历史日 K，逐日释放（回放时钟，杜绝未来函数）',
  },
} as const;

/** ② 下单量单位差异：回测 K 线 volume 是「手」，实盘/仿真一律「股」 */
export const UNIT_MAP = {
  lotsToShares: 100,
  boardLot: 100,
  note: '回测日 K volume 单位为手；统一在 DataFeed.volumeOf 乘以 100 转成股，策略层只见股',
} as const;

/** ③ 全部适配点的静态清单（供冒烟测试断言「适配点都集中在这里」） */
export const ADAPT_POINTS = [
  'F1 价格字段：backtest=open(T+1) / simulation=close(T) → FieldMap.priceField',
  'F2 成交量单位：backtest=lots / simulation=shares → UNIT_MAP.lotsToShares，在 DataFeed.volumeOf 归一',
  'F3 下单量单位：两模式统一「股」，整手由 signals_to_orders / normalizeOrderQty 保证（无 mode 分支）→ UNIT_MAP.boardLot',
  'F4 名称字段：SignalDraft 只带 code，name 由 makeExecutionAdapter 按 StockMeta 补齐',
  'F5 时钟：backtest=historical / simulation=replay → makeClock',
  'F6 数据源：backtest=一次载入 / simulation=逐日释放 → makeDataFeed',
  'F7 订单执行：backtest=BacktestExecutionAdapter / simulation=SimBroker → makeExecutionAdapter',
  'F8 费用口径：两模式共用 paperFill.tradeFee，参数来自 strategy.yaml cost 段',
] as const;

/**
 * 把任意来源的一根 K 线归一成项目标准 DailyBar（字段名 + 单位差异在此消解）。
 * @adapt-point F2：内部日 K（backtest 源）volume 单位是「手」，归一后统一成「股」；
 *              外部行情源（simulation）通常已是股，不再重复换算。
 *              注意：本函数输出约定为「股」；而 makeDataFeed 读的是原始 StockSeries（手），
 *              由 volumeOf 单独换算 —— 两条接入路径各自只换算一次，绝不双重放大。
 */
export function normalizeBar(raw: Record<string, unknown>, mode: EngineMode): DailyBar {
  const pick = (camel: string, alt: string): number => Number(raw[camel] ?? raw[alt] ?? 0);
  const vol = Math.max(0, pick('volume', 'vol'));
  // @adapt-point F1：外部数据源常见 day/trade_date、openPrice、vol、turnover 等别名
  return {
    date: String(raw.date ?? raw.day ?? raw.trade_date ?? ''),
    open: pick('open', 'openPrice'),
    high: pick('high', 'highPrice'),
    low: pick('low', 'lowPrice'),
    close: pick('close', 'closePrice'),
    volume: vol * (mode === 'backtest' ? UNIT_MAP.lotsToShares : 1),
    amount: pick('amount', 'turnover'),
    preClose: pick('preClose', 'pre_close'),
  };
}

/**
 * 下单量单位归一（两模式统一为「股」）。
 * ★ 这里**故意没有 mode 参数**：F3 的单位差异已在 DataFeed.volumeOf / normalizeBar 消解，
 *   订单量在进策略层之前就是股，整手取整是全模式共用规则，不需要任何模式分支。
 */
export function normalizeOrderQty(qty: number): number {
  const n = Math.floor(Number(qty) || 0);
  if (n <= 0) return 0;
  return Math.floor(n / UNIT_MAP.boardLot) * UNIT_MAP.boardLot;
}

export interface DataFeed {
  mode: EngineMode;
  universe(): MarketData['universe'];
  /** 截至 date（含）的升序 K 线；回放模式不会给未来数据 */
  barsUpTo(code: string, date: string): DailyBar[];
  /** 参考价（按 F1 口径） */
  priceOf(code: string, date: string): number;
  /** 成交量，统一「股」（按 F2 换算） */
  volumeOf(code: string, date: string): number;
  metaOf(code: string): StockMeta | null;
}

export interface DataFeedInput {
  pool: StockSeries[];
  /** 覆盖 F1：仿真允许显式指定「用收盘价作限价基准」 */
  priceField?: keyof DailyBar;
}

/** ④ 数据源适配器工厂 */
export function makeDataFeed(mode: EngineMode, input: DataFeedInput): DataFeed {
  const byCode = new Map<string, StockSeries>(input.pool.map((s) => [s.meta.code, s]));
  const priceField = input.priceField ?? FIELD_MAP[mode].priceField;
  const unitMult = FIELD_MAP[mode].volumeUnit === 'lots' ? UNIT_MAP.lotsToShares : 1;
  return {
    mode,
    universe: () => input.pool.map((s) => ({ meta: s.meta, bars: s.bars })),
    barsUpTo: (code, date) => (byCode.get(code)?.bars ?? []).filter((b) => b.date <= date),
    priceOf: (code, date) => {
      // @adapt-point F1：回测取 T+1 开盘由调用方传入 date=次日；这里只取该根 K 线的 priceField
      const bar = (byCode.get(code)?.bars ?? []).find((b) => b.date === date);
      return bar ? Number(bar[priceField]) || 0 : 0;
    },
    volumeOf: (code, date) => {
      const bar = (byCode.get(code)?.bars ?? []).find((b) => b.date === date);
      return bar ? Math.max(0, Number(bar.volume) || 0) * unitMult : 0;
    },
    metaOf: (code) => byCode.get(code)?.meta ?? null,
  };
}

export interface Clock {
  mode: EngineMode;
  dates: string[];
  /** 是否允许在该日开新仓（末日不开仓 —— T+1 无法结算，两模式同口径） */
  canOpenOn(date: string): boolean;
  note: string;
}

/** ⑤ 时钟适配器工厂：按调仓频率过滤交易日 */
export function makeClock(
  mode: EngineMode,
  dates: string[],
  frequency: 'daily' | 'weekly' | 'monthly' = 'daily',
): Clock {
  const sorted = [...dates].sort();
  let picked = sorted;
  if (frequency === 'weekly') {
    picked = sorted.filter((d, i) => i === 0 || isoWeek(d) !== isoWeek(sorted[i - 1] as string));
  } else if (frequency === 'monthly') {
    picked = sorted.filter((d, i) => i === 0 || d.slice(0, 7) !== (sorted[i - 1] as string).slice(0, 7));
  }
  const last = picked[picked.length - 1] ?? '';
  return {
    mode,
    dates: picked,
    canOpenOn: (date) => date !== last,
    note: `${FIELD_MAP[mode].clock} 时钟，频率 ${frequency}，共 ${picked.length} 个决策日；末日 ${last || '-'} 不开新仓（T+1 无法结算）`,
  };
}

function isoWeek(d: string): string {
  const t = Date.parse(`${d}T00:00:00Z`);
  if (!Number.isFinite(t)) return d;
  const day = new Date(t);
  const dayNum = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(day.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((day.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${day.getUTCFullYear()}-W${week}`;
}

export interface ExecutionAdapter {
  mode: EngineMode;
  label: string;
  /** 提交前补齐模式相关字段（F4 名称等），返回一个可落 OMS 的意图 */
  normalize(intent: OrderDraft, feed: DataFeed): OrderDraft;
  note: string;
}

/** ⑥ 订单执行适配器工厂（只负责「字段/口径归一」，真正成交由 SimBroker / runBacktest 承担） */
export function makeExecutionAdapter(mode: EngineMode): ExecutionAdapter {
  return {
    mode,
    label: FIELD_MAP[mode].execution,
    normalize: (intent, feed) => {
      const meta = feed.metaOf(intent.code);
      // @adapt-point F4：name 只在适配器补齐，策略逻辑永远不碰模式字段
      return { ...intent, name: meta?.name ?? intent.code, qty: normalizeOrderQty(intent.qty) };
    },
    note: `${FIELD_MAP[mode].execution}｜${FIELD_MAP[mode].priceNote}；${FIELD_MAP[mode].dataSource}`,
  };
}
