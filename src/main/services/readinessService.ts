import log from 'electron-log';
import { dataService } from './dataService';
import { persistRunLog } from './runLog';
import { computeService } from './computeService';
import { pickPoolCodes, loadBacktestPoolWithInfo } from '../../../strategy/dbPool';
import { buildPaperAccount, reconcileBook } from '../../../strategy/orderMachine';
import { buildConfigSnapshot, dataVersionOf } from '../../../strategy/configSnapshot';
import { runBacktest } from '../../../strategy/backtest';
import { MaBullish } from '../../../strategy/MaBullish';
import { getAppInfo } from '../appInfo';
import type { BacktestResult } from '../../shared/types/backtest';
import type { ReadinessItem, ReadinessReport } from '../../shared/types/audit';

/**
 * 动态测试就绪自检（v0.9.40）
 *
 * ★ 为什么要有这个东西：
 *   上一轮审计的结论是「不具备进入动态测试条件」。整改完之后，如果只是「我说修好了」，
 *   那等于换了个说法的自说自话。所以把「具备条件」写成 8 条**能在真实库上现算**的判据，
 *   每一条都给数字证据 —— 不合格就是不合格，不靠语气修饰。
 *
 * ★ 三条设计原则：
 *  ① 只看可验证事实：库里的行数、台账的流水、留痕的摘要。不读源码、不做主观判断
 *     （源码级不变量交给 _smoke 断言脚本，那里才能真的 grep 到实现）。
 *  ② 宁严不宽：数据不新鲜、回测台账没复算过、候选单绕过了闸门 —— 一律判 fail 而不是 warn。
 *  ③ 报告本身也是证据：checkedAt + 每项的 evidence 数字，都可以被第三方复核。
 */

const FRESH_DAYS_OK = 7;
const FRESH_DAYS_WARN = 14;

/**
 * 最近一次现场探针跑在哪个线程（v0.9.41）。
 * 暴露进自检报告，是为了让「探针这次是 Worker 算的还是主进程兜底算的」成为一个可见事实 ——
 * 否则「已经不卡了」和「其实还在主进程卡着」从界面上看不出区别。
 */
let lastProbeVia: 'worker' | 'main' | null = null;

function daysBetween(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.NaN;
  return Math.round((tb - ta) / 86400000);
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

interface StockStats {
  total: number;
  withPit: number;
  delisted: number;
  windowDelisted: number;
  windowDelistedWithBars: number;
  latestDate: string;
  windowStart: string;
}

function readStockStats(): StockStats {
  const db = dataService.limitUpScanDb();
  const one = (sql: string): number => {
    try {
      const row = db.prepare(sql).get() as { c?: number } | undefined;
      return Number(row?.c) || 0;
    } catch {
      return -1; // 列不存在 = -1，调用方据此判定「迁移没跑」
    }
  };
  const get = (sql: string): string => {
    try {
      const row = db.prepare(sql).get() as { v?: string } | undefined;
      return String(row?.v ?? '');
    } catch {
      return '';
    }
  };
  const latestDate = get('SELECT MAX(date) AS v FROM daily');
  const windowStart = get('SELECT MIN(date) AS v FROM daily');
  const total = one('SELECT COUNT(*) AS c FROM stocks');
  const withPit = one("SELECT COUNT(*) AS c FROM stocks WHERE ipo_date <> '' OR out_date <> ''");
  const delisted = one('SELECT COUNT(*) AS c FROM stocks WHERE list_status = 0');
  const windowDelisted =
    windowStart === ''
      ? 0
      : one(`SELECT COUNT(*) AS c FROM stocks WHERE list_status = 0 AND out_date >= '${windowStart}'`);
  const windowDelistedWithBars =
    windowStart === ''
      ? 0
      : one(
          `SELECT COUNT(DISTINCT s.code) AS c FROM stocks s JOIN daily d ON d.code = s.code
            WHERE s.list_status = 0 AND s.out_date >= '${windowStart}'`,
        );
  return { total, withPit, delisted, windowDelisted, windowDelistedWithBars, latestDate, windowStart };
}

/** 跑一次真实取池，验证「时点存活 + 分层抽样」在真实库上确实生效 */
function probePool(): { ok: boolean; detail: string; pointInTime: boolean; buckets: number; poolSize: number } {
  try {
    const stats = readStockStats();
    const asOf = stats.latestDate || undefined;
    const { codes, info } = pickPoolCodes(dataService.limitUpScanDb(), { cap: 500, asOf });
    const buckets = (info.strata ?? []).filter((s) => s.picked > 0).length;
    const detail =
      `时点 ${asOf ?? '未指定'} 下取池 ${codes.length} 只（全池 ${info.universeSize ?? 0} 只），` +
      `分层：${(info.strata ?? []).map((s) => `${s.key} ${s.picked}/${s.universe}`).join('、') || '无'}`;
    return { ok: true, detail, pointInTime: info.pointInTime, buckets, poolSize: codes.length };
  } catch (e) {
    return {
      ok: false,
      detail: `取池失败：${e instanceof Error ? e.message : String(e)}`,
      pointInTime: false,
      buckets: 0,
      poolSize: 0,
    };
  }
}

function check(): ReadinessReport {
  const items: ReadinessItem[] = [];
  const add = (it: ReadinessItem): void => {
    items.push(it);
  };

  const stats = readStockStats();
  const pool = probePool();

  /* R1 上市事实完整（含退市股，时点存活才可能生效） */
  const pitRatio = stats.total > 0 ? stats.withPit / stats.total : 0;
  const gap = stats.windowDelisted - stats.windowDelistedWithBars;
  {
    const ok = stats.total > 0 && pitRatio >= 0.99 && gap === 0;
    add({
      id: 'R1',
      title: '上市/退市事实完整（含窗口内退市股日 K）',
      status: stats.withPit < 0 ? 'fail' : ok ? 'pass' : 'fail',
      detail: stats.withPit < 0
        ? 'stocks 表尚无 ipo_date/out_date/list_status 列（迁移未执行）'
        : `库内 ${stats.total} 只，带时点事实 ${stats.withPit} 只（${(pitRatio * 100).toFixed(1)}%），已退市 ${stats.delisted} 只；`
          + `回测窗口（${stats.windowStart} 起）内退市 ${stats.windowDelisted} 只，其中已补日 K ${stats.windowDelistedWithBars} 只，缺口 ${gap} 只`,
      evidence: `python/backfill_listing.py 回填后应有的数字：缺口 0；当前缺口 ${gap}`,
    });
  }

  /* R2 时点存活过滤 + 分层抽样在真实库上生效 */
  {
    const ok = pool.ok && pool.pointInTime && pool.buckets >= 4 && pool.poolSize > 0;
    add({
      id: 'R2',
      title: '时点存活过滤生效 + 抽样覆盖各板块',
      status: ok ? 'pass' : 'fail',
      detail: pool.detail + `；生效分层 ${pool.buckets} 个（沪主板/沪科创/深主板/创业板至少 4 个）`,
      evidence: 'PoolInfo.pointInTime=true 且 strata 中 picked>0 的层数 ≥ 4',
    });
  }

  /* R3 数据新鲜度（动态测试每天要看前一天的数据） */
  {
    const gapDays = daysBetween(stats.latestDate, todayStr());
    const status: ReadinessItem['status'] =
      !Number.isFinite(gapDays) || gapDays > FRESH_DAYS_WARN
        ? 'fail'
        : gapDays > FRESH_DAYS_OK
          ? 'warn'
          : 'pass';
    add({
      id: 'R3',
      title: '数据新鲜度',
      status,
      detail: `库内最新交易日 ${stats.latestDate || '无'}，距今 ${Number.isFinite(gapDays) ? gapDays : '?'} 天`
        + `（≤${FRESH_DAYS_OK} 天为合格；>${FRESH_DAYS_WARN} 天不合格）`,
      evidence: 'MAX(daily.date) 与今天的自然日差',
    });
  }

  /* R4 最近一次回测的订单台账可复算（事件重放能还原每张订单） */
  {
    const logs = dataService.runLogs(20, 'backtest');
    const latest = logs[0];
    let summary: Record<string, unknown> = {};
    try {
      summary = latest ? (JSON.parse(latest.summaryJson) as Record<string, unknown>) : {};
    } catch {
      summary = {};
    }
    const rc = summary['replayConsistent'];
    const ok = Boolean(latest) && rc === true;
    add({
      id: 'R4',
      title: '回测内部台账可复算（事件重放自校验）',
      status: ok ? 'pass' : 'fail',
      detail: latest
        ? `最近一次回测留痕：${latest.createdAt}，订单 ${String(summary['orders'] ?? '?')} 张 / 事件 ${String(summary['orderEvents'] ?? '?')} 条，replayConsistent=${String(rc)}`
        : '库里还没有任何回测留痕（请先跑一次回测，让台账自校验结果落库）',
      evidence: 'run_log 中 kind=backtest 的最新一条 summary.replayConsistent 必须为 true',
    });
  }

  /* R5 风控无旁路：来自信号/候选的买单必须都带闸门口径说明 */
  {
    const orders = dataService.orders();
    const auto = orders.filter((o) => o.side === 'buy' && (o.source === 'candidate' || o.source === 'signal'));
    const bypass = auto.filter((o) => !o.note.includes('闸门'));
    add({
      id: 'R5',
      title: '风控无旁路（信号/候选建单全部过闸门）',
      status: bypass.length === 0 ? 'pass' : 'fail',
      detail: auto.length === 0
        ? '尚无来自信号/候选的买单（未验证过，但也没有旁路记录）；改从候选清单建一次单即可确认'
        : `来自信号/候选的买单 ${auto.length} 张，其中 ${bypass.length} 张没有闸门口径说明`,
      evidence: `orders 表 source∈{candidate,signal} 的买单，note 必须含「闸门」；例外：${bypass.map((o) => `#${o.id}`).join('、') || '无'}`,
    });
  }

  /* R6 台账自洽（订单当前态 vs 事件流水重放） */
  {
    const orders = dataService.orders();
    const events = dataService.orderEvents();
    const issues = reconcileBook(orders, events);
    add({
      id: 'R6',
      title: '台账自洽（对账无异常）',
      status: issues.length === 0 ? 'pass' : 'fail',
      detail: issues.length === 0
        ? `订单 ${orders.length} 张 / 事件 ${events.length} 条，无对账异常`
        : `${issues.length} 项异常：${issues.slice(0, 3).map((i) => i.detail).join('；')}${issues.length > 3 ? '…' : ''}`,
      evidence: 'reconcileBook(orders, events) 返回空数组',
    });
  }

  /* R7 留痕可绑定（每次计算都能追回参数与数据版本） */
  {
    const logs = dataService.runLogs(200);
    const bound = logs.filter((l) => l.configHash && l.configHash.length >= 8);
    add({
      id: 'R7',
      title: '计算留痕可绑定配置与数据版本',
      status: logs.length > 0 && bound.length === logs.length ? 'pass' : logs.length === 0 ? 'fail' : 'warn',
      detail: `留痕 ${logs.length} 条，其中带配置指纹 ${bound.length} 条（旧版本写入的记录可能没有指纹）`,
      evidence: 'run_log.config_hash 非空',
    });
  }

  /* R8 paper 账户可算且自洽（现金不为负、权益为正） */
  {
    const orders = dataService.orders();
    const acc = buildPaperAccount(orders, 100000, (code) => {
      try {
        const s = dataService.getSeries(code);
        const b = s?.bars[s.bars.length - 1];
        return b && b.close > 0 ? b.close : 0;
      } catch {
        return 0;
      }
    });
    const issues = acc.issues ?? [];
    const ok = acc.equity > 0 && acc.cash >= -1e-6 && issues.length === 0;
    add({
      id: 'R8',
      title: 'paper 账户可由台账推导且自洽',
      status: ok ? 'pass' : 'fail',
      detail: `现金 ${acc.cash.toFixed(0)} 元、持仓 ${acc.positions.length} 只 / 市值 ${acc.positionValue.toFixed(0)} 元、`
        + `在途冻结 ${acc.pendingBuyValue.toFixed(0)} 元（${acc.pendingCount} 笔）、权益 ${acc.equity.toFixed(0)} 元`
        + (issues.length ? `；台账矛盾 ${issues.length} 项：${issues.slice(0, 2).join('；')}` : ''),
      evidence: 'cash ≥ 0 且 equity > 0 且「卖超持仓」类矛盾为 0（现金为负说明卖了不存在的量）',
    });
  }

  /* R9 日常化流水线已产生可复算的日频记录（v0.9.42） */
  {
    const runs = dataService.paperRuns(60);
    const okRuns = runs.filter((r) => r.status === 'ok');
    const mismatched: string[] = [];
    for (const r of okRuns) {
      const eq = dataService.paperEquityGet(r.tradeDate);
      if (!eq) mismatched.push(`${r.tradeDate} 缺净值快照`);
      else if (Math.abs((Number(r.equity) || 0) - eq.equity) > 0.01) {
        mismatched.push(`${r.tradeDate} 运行记录 ${Number(r.equity).toFixed(2)} ≠ 快照 ${eq.equity.toFixed(2)}`);
      }
    }
    const orders = dataService.orders();
    const pipelined = orders.filter((o) => (o.clientId ?? '').startsWith('paper:')).length;
    const status: ReadinessItem['status'] =
      okRuns.length === 0 ? 'warn' : mismatched.length === 0 ? 'pass' : 'fail';
    add({
      id: 'R9',
      title: '动态测试日常化已跑通且记录自洽',
      status,
      detail: okRuns.length === 0
        ? '还没有任何一天的日常化成功记录。条件具备 ≠ 已经开始 —— 去「日常化流水线」页跑一天或回补 N 天即可。'
        : `成功运行 ${okRuns.length} 天（最近 ${okRuns[0]?.tradeDate ?? '—'}），`
          + `流水线建单 ${pipelined} 张（均带幂等键 paper:…），`
          + `运行记录与净值快照对不上的 ${mismatched.length} 天${mismatched.length ? `：${mismatched.slice(0, 3).join('；')}` : ''}`,
      evidence: 'paper_run.status=ok 的记录数 ≥1，且每条的 equity 与该日 paper_equity.equity 一致（差 ≤0.01 元）',
    });
  }

  const blockers = items.filter((i) => i.status === 'fail').map((i) => `${i.id} ${i.title}`);
  const warns = items.filter((i) => i.status === 'warn').map((i) => `${i.id} ${i.title}`);
  const report: ReadinessReport = {
    checkedAt: new Date().toISOString(),
    ready: blockers.length === 0,
    items,
    blockers,
    warns,
    probeVia: lastProbeVia,
    note:
      '判定规则：任一项 fail 即「不具备动态测试条件」，warn 不阻断但需知情。'
      + '本自检只读本机库，不联网、不下单、不产生买卖建议。'
      + '源码级不变量（回测与实盘共用同一排序键、每笔买入前必过闸门）由 _smoke/verify-readiness-v0940.mjs 断言，'
      + '不在本页重复「自证」。',
  };
  log.info(`[readiness] ready=${report.ready} blockers=${blockers.join('|') || '无'}`);
  return report;
}

export const readinessService = { check, probe };

/** 探针固定口径（主进程兜底与 Worker 两条路径共用，杜绝「换线程就换算法」） */
const PROBE_POOL_LIMIT = 120;
const PROBE_WINDOW_DAYS = 120;

interface ProbeMeta {
  appVersion: string;
  dataVersion: string;
}

/** 主进程兜底路径：与 Worker 内 handleReadinessProbe 同一口径，仅在 Worker 不可用/超时/报错时使用 */
function runProbeInMain(meta: ProbeMeta): BacktestResult | null {
  const db = dataService.limitUpScanDb();
  const loaded = loadBacktestPoolWithInfo(db as never, PROBE_POOL_LIMIT);
  const dates = [...new Set(loaded.pool.flatMap((s) => s.bars.map((b) => b.date)))].sort();
  const startDate = dates[Math.max(0, dates.length - PROBE_WINDOW_DAYS)] ?? '';
  const endDate = dates[dates.length - 1] ?? '';
  if (!startDate || !endDate) {
    log.warn('[readiness] probe 中止：本地没有可用日 K');
    return null;
  }
  const strat = new MaBullish();
  const options = {
    initialCapital: 100000,
    commissionRate: 0.00025,
    slippage: 0.001,
    stopLossPct: 0.07,
    takeProfitPct: 0,
    tPlusOne: true,
    holdDays: 8,
    selectionMode: 'topN' as const,
    positionPct: 0.1,
    maxPositions: 6,
    maxVolumePct: 0.05,
  };
  const configSnapshot = buildConfigSnapshot({
    configs: [{ id: 'maBullish', enabled: true, params: strat.getConfig().params }],
    strategyId: 'maBullish',
    dataVersion: meta.dataVersion,
    appVersion: meta.appVersion,
    selectionMode: 'topN',
  });
  return runBacktest(strat, loaded.pool, options, { startDate, endDate }, {
    configSnapshot,
    poolInfo: loaded.info,
  });
}

/**
 * 现场探针（v0.9.40 起，v0.9.41 下放 Worker）：在真实池上跑**一次小而完整的回测**，
 * 用它的订单台账自校验结果去满足 R4，然后重新自检。
 *
 * 为什么要有这一步：R4 的判据是「事件重放能还原每张订单」。如果只让用户「自己去跑一次回测」，
 * 自检就会长期停在 fail，等于把举证责任推回去。这里主动跑一次，跑完把**真实留痕**写进 run_log，
 * R4 才有资格转 pass。**跑失败就如实失败，绝不为了让自检变绿写假留痕。**
 *
 * v0.9.41 的改进：优先交给 Worker 计算线程（不再阻塞主进程 30~60 秒）；
 * Worker 不可用 / 超时 / 报错时回退主进程同步计算，功能不因线程失联而不可用 ——
 * 但回退这件事会写进留痕（`probeVia`），不让「偷偷在主进程跑了」变成不可见事实。
 */
async function probe(): Promise<ReadinessReport> {
  try {
    const st = dataService.getStatus();
    const meta: ProbeMeta = {
      dataVersion: dataVersionOf({ barTo: st.barTo, barCount: st.barCount, poolLimit: st.poolLimit }),
      appVersion: getAppInfo().version,
    };

    let out: BacktestResult | null = null;
    lastProbeVia = null;

    const res = await computeService.call({
      kind: 'readinessProbe',
      dbPath: dataService.dbPath(),
      limit: PROBE_POOL_LIMIT,
      recentDays: PROBE_WINDOW_DAYS,
      appVersion: meta.appVersion,
      dataVersion: meta.dataVersion,
    });
    if (res && res.ok === true && res.kind === 'readinessProbe') {
      out = res.result;
      lastProbeVia = 'worker';
    }

    if (!out) {
      log.warn('[readiness] probe 在 Worker 侧未取到结果，回退主进程同步计算（会短暂阻塞窗口事件）');
      out = runProbeInMain(meta);
      lastProbeVia = 'main';
    }
    if (!out) return check();

    persistRunLog('backtest', out.configSnapshot, 'maBullish', {
      startDate: out.startDate,
      endDate: out.endDate,
      totalTrades: out.totalTrades,
      winRate: out.winRate,
      maxDrawdown: out.maxDrawdown,
      finalCapital: out.finalCapital,
      selectionMode: out.selectionMode,
      poolSize: out.poolInfo?.poolSize ?? null,
      riskBlockedBuys: out.riskBlockedBuys,
      capacityCapped: out.capacityCapped,
      delistCount: out.delistCount ?? null,
      delistForcedExits: out.delistForcedExits ?? null,
      delistTrappedQty: out.delistTrappedQty ?? null,
      orders: out.orderBook?.orders.length ?? 0,
      orderEvents: out.orderBook?.events.length ?? 0,
      replayConsistent: out.orderBook?.replayConsistent ?? null,
      filledQtyTotal: out.orderBook?.filledQtyTotal ?? null,
      poolPointInTime: out.poolInfo?.pointInTime ?? null,
      poolStrata: out.poolInfo?.strata ?? null,
      probe: true,
      /** v0.9.41：本次探针跑在哪个线程（worker = 不阻塞主进程；main = 兜底路径） */
      probeVia: lastProbeVia,
    });
    log.info(
      `[readiness] probe 完成（${lastProbeVia}）：区间 ${out.startDate}~${out.endDate} / `
      + `订单 ${out.orderBook?.orders.length ?? 0} 张 / 自校验 ${out.orderBook?.replayConsistent ? '通过' : '未通过'}`,
    );
  } catch (e) {
    log.warn('[readiness] probe 失败（如实记录，不伪造通过）:', e instanceof Error ? e.message : String(e));
  }
  return check();
}
