import log from 'electron-log';
import { dataService } from './dataService';
import { persistRunLog } from './runLog';
import { computeService } from './computeService';
import { pickPoolCodes, loadBacktestPoolAt } from '../../../strategy/dbPool';
import { buildPaperAccount, reconcileBook } from '../../../strategy/orderMachine';
import { buildConfigSnapshot, dataVersionOf } from '../../../strategy/configSnapshot';
import { runBacktest } from '../../../strategy/backtest';
import { MaBullish } from '../../../strategy/MaBullish';
import { getAppInfo } from '../appInfo';
import type { BacktestResult } from '../../shared/types/backtest';
import type {
  ConfigSnapshot,
  ProbeCacheInfo,
  ProbeWarmState,
  ReadinessItem,
  ReadinessReport,
} from '../../shared/types/audit';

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

/**
 * v0.9.43 探针缓存与后台预跑的三个模块级状态。
 *
 * ★ 为什么要放在模块级而不是随报告走：
 *   一次探针可能是「用户在界面上点出来的」，也可能是「启动 20 秒后后台自己跑的」。
 *   后者的进度必须能被前者的渲染进程读到 —— 于是它只能是进程级的共享状态。
 */
/** 本次探针结果从哪来：cache=命中旧留痕（秒出）/ fresh=现场重算 */
let lastProbeHit: 'cache' | 'fresh' | null = null;
/** 后台预跑进度；`done` 表示「同一组输入的留痕已在库里」 */
let probeWarm: ProbeWarmState = 'idle';
/** 排期中的预跑定时器（同一时刻只允许一个排期） */
let warmTimer: ReturnType<typeof setTimeout> | null = null;
/** 在途探针：后台预跑与用户点击撞车时复用同一个 Promise，绝不并起两个 Worker */
let inflight: Promise<ReadinessReport> | null = null;

/** 留痕摘要解析（库里存的是 stableStringify 过的 JSON，坏数据按空对象处理，不抛） */
function parseSummary(json: string): Record<string, unknown> {
  try {
    const o = JSON.parse(json) as unknown;
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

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

/**
 * 九条判据现算一次。
 *
 * `precomputedKey`：probe 路径已经算过的三键，传进来避免 getStatus() 被重复执行
 * （那个 COUNT(*) 在本机是 744ms 级别的开销，见 probeCacheInfo 的注释）。
 * 从 IPC 直接调 check() 时不需要传，函数自己算。
 */
function check(precomputedKey?: ProbeKey): ReadinessReport {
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

  /* R4 最近一次回测/探针的订单台账可复算（事件重放能还原每张订单） */
  {
    /**
     * v0.9.43：探针已拆出独立 kind='readinessProbe'，R4 必须两类都看。
     * 否则出现荒唐情形：探针刚跑通、留痕清清楚楚，R4 却因「只读 backtest」而判 fail。
     * 取两类里**最新**的那一条 —— R4 问的是「最近一次台账自校验过没过」，不是「谁跑的」。
     */
    const bt = dataService.runLogs(20, 'backtest');
    const pb = dataService.runLogs(20, 'readinessProbe');
    const latest = [...bt, ...pb].sort((a, b) => b.id - a.id)[0];
    const summary = latest ? parseSummary(latest.summaryJson) : {};
    const rc = summary['replayConsistent'];
    const ok = Boolean(latest) && rc === true;
    const source = latest?.kind === 'readinessProbe' ? '就绪探针' : '回测';
    add({
      id: 'R4',
      title: '回测内部台账可复算（事件重放自校验）',
      status: ok ? 'pass' : 'fail',
      detail: latest
        ? `最近一次台账自校验来自${source}：${latest.createdAt}，订单 ${String(summary['orders'] ?? '?')} 张 / 事件 ${String(summary['orderEvents'] ?? '?')} 条，replayConsistent=${String(rc)}`
        : '库里还没有任何回测或探针留痕（请先跑一次回测，或点「现场跑一次回测验证台账」）',
      evidence: 'run_log 中 kind∈{backtest,readinessProbe} 的最新一条 summary.replayConsistent 必须为 true',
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
    probeHit: lastProbeHit,
    probeCache: probeCacheInfo(precomputedKey),
    probeWarm,
    note:
      '判定规则：任一项 fail 即「不具备动态测试条件」，warn 不阻断但需知情。'
      + '本自检只读本机库，不联网、不下单、不产生买卖建议。'
      + '探针结果按「配置指纹 + 数据版本 + 软件版本」三键缓存：三键任一变化都会自动重算，'
      + '缓存里存的是「当时真的跑过」的留痕，跑失败不留痕所以不会误命中。'
      + '源码级不变量（回测与实盘共用同一排序键、每笔买入前必过闸门）由 _smoke/verify-readiness-v0940.mjs 断言，'
      + '不在本页重复「自证」。',
  };
  log.info(`[readiness] ready=${report.ready} blockers=${blockers.join('|') || '无'}`);
  return report;
}

/** 探针固定口径（主进程兜底与 Worker 两条路径共用，杜绝「换线程就换算法」） */
const PROBE_POOL_LIMIT = 120;
const PROBE_WINDOW_DAYS = 120;
/** 后台预跑默认延迟：先让窗口亮起来、首屏加载完，再吃 CPU（用户此刻多半在看别的页） */
const WARM_DELAY_MS = 20_000;

interface ProbeKey {
  configHash: string;
  dataVersion: string;
  appVersion: string;
}

/**
 * 探针的完整输入快照（v0.9.43）。
 *
 * ★ 这个函数是「缓存键」与「实际计算」的**唯一共同来源**。
 *   以前 hash 在主进程兜底路径里现算一遍、在 Worker 里又按 payload 重建一遍，
 *   两处只要有一处参数漂移，算出的 hash 就和留痕对不上 —— 表现是缓存永远不命中，
 *   而「永远不命中」不会报错，只会让人觉得「缓存没生效」于是被忽略掉。
 *   抽成一个函数后，这条漂移路径从设计上就不存在了。
 */
function buildProbeSnapshot(): { snapshot: ConfigSnapshot; snapshotKey: ProbeKey } {
  const st = dataService.getStatus();
  const strat = new MaBullish();
  const appVersion = getAppInfo().version;
  const dataVersion = dataVersionOf({ barTo: st.barTo, barCount: st.barCount, poolLimit: st.poolLimit });
  const snapshot = buildConfigSnapshot({
    configs: [{ id: 'maBullish', enabled: true, params: strat.getConfig().params }],
    strategyId: 'maBullish',
    dataVersion,
    appVersion,
    selectionMode: 'topN',
  });
  return { snapshot, snapshotKey: { configHash: snapshot.hash, dataVersion, appVersion } };
}

interface CachedProbe {
  row: { id: number; createdAt: string; summaryJson: string };
  summary: Record<string, unknown>;
}

/** 查缓存（纯查询，不计算） */
function lookupCache(key: ProbeKey): CachedProbe | null {
  try {
    const row = dataService.probeCacheFind(key);
    if (!row) return null;
    return { row: { id: row.id, createdAt: row.createdAt, summaryJson: row.summaryJson }, summary: parseSummary(row.summaryJson) };
  } catch (e) {
    log.warn(`[readiness] 探针缓存查询异常（按未命中处理）：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * 三键的现状（供界面在用户点下去之前就告诉他「这次会快/会慢」）。
 *
 * ★ `precomputedKey` 不是可选的性能小技巧，是**必须**的：
 *   buildProbeSnapshot() 内部要调 dataService.getStatus()，而 getStatus 会对 daily 表做
 *   `COUNT(*)`（本机 390 万行实测 744ms）。一次探针若把它算三遍，光算键就烧掉 2.2 秒 ——
 *   缓存省下的时间会被自己吃掉，变成「加了缓存但还是慢」这种最难查的假优化。
 *   所以 probe 路径把算好的 key 传进来，只算一次。
 */
function probeCacheInfo(precomputedKey?: ProbeKey): ProbeCacheInfo | null {
  try {
    const snapshotKey = precomputedKey ?? buildProbeSnapshot().snapshotKey;
    const hit = lookupCache(snapshotKey);
    if (!hit) {
      return {
        available: false,
        verifiedAt: null,
        ageHours: null,
        ...snapshotKey,
        via: null,
        orders: 0,
        replayConsistent: null,
      };
    }
    const t = Date.parse(hit.row.createdAt);
    const ageHours = Number.isFinite(t)
      ? Math.round(((Date.now() - t) / 3600000) * 10) / 10
      : null;
    const via = hit.summary['probeVia'];
    const rc = hit.summary['replayConsistent'];
    return {
      available: true,
      verifiedAt: hit.row.createdAt,
      ageHours,
      ...snapshotKey,
      via: via === 'worker' || via === 'main' ? via : null,
      orders: Number(hit.summary['orders']) || 0,
      replayConsistent: typeof rc === 'boolean' ? rc : null,
    };
  } catch (e) {
    log.warn(`[readiness] 探针缓存状态读取失败：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** 主进程兜底路径：与 Worker 内 handleReadinessProbe 同一口径，仅在 Worker 不可用/超时/报错时使用 */
function runProbeInMain(snapshot: ConfigSnapshot): BacktestResult | null {
  const db = dataService.limitUpScanDb();
  // v0.9.46：与 Worker handleReadinessProbe 一字不差 —— 时点池（库内首日判定上市状态），
  // K 线右界取库内末日；探针区间仍由池内 dates 推，口径不变。
  const loaded = loadBacktestPoolAt(db as never, PROBE_POOL_LIMIT, {});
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
  return runBacktest(strat, loaded.pool, options, { startDate, endDate }, {
    configSnapshot: snapshot,
    poolInfo: loaded.info,
  });
}

/**
 * 现场探针（v0.9.40 起，v0.9.41 下放 Worker，v0.9.43 加缓存）：在真实池上跑**一次小而完整的回测**，
 * 用它的订单台账自校验结果去满足 R4，然后重新自检。
 *
 * 为什么要有这一步：R4 的判据是「事件重放能还原每张订单」。如果只让用户「自己去跑一次回测」，
 * 自检就会长期停在 fail，等于把举证责任推回去。这里主动跑一次，跑完把**真实留痕**写进 run_log，
 * R4 才有资格转 pass。**跑失败就如实失败，绝不为了让自检变绿写假留痕。**
 *
 * v0.9.41：优先交给 Worker 计算线程（不再阻塞主进程 30~60 秒）；
 * Worker 不可用 / 超时 / 报错时回退主进程同步计算 —— 但回退会写进留痕（`probeVia`），
 * 不让「偷偷在主进程跑了」成为不可见事实。
 *
 * v0.9.43：探针的输入只有三样（策略参数 / 数据版本 / 软件版本），三样都没变时重跑，
 * 结果必然与上次相同 —— 那 30~60 秒纯属白等。于是把三样做成缓存键，命中直接复用库里
 * 那条**真的跑过**的留痕。`force:true` 可强制重算（想复核缓存是否还成立时用）。
 *
 * ★ 缓存的诚实边界：
 *   ① 跑失败不写留痕 → 失败永远命中不了 → 不存在「缓存说通过、其实从没跑过」；
 *   ② 留痕里 replayConsistent 若为 false，那也是**真的跑出来 false**，缓存它只是更快的诚实失败；
 *   ③ appVersion 进缓存键：引擎行为随版本变，旧版本的结论不给新版本背书。
 */
async function probe(opts?: { force?: boolean }): Promise<ReadinessReport> {
  // 在途复用：后台预跑与用户点击撞车时共用同一份结果，绝不并起两个 Worker 抢 CPU
  if (inflight) {
    log.info('[readiness] 探针已有计算在途，复用同一份在途结果（不重复起 Worker）');
    return inflight;
  }
  const p = probeInner(opts).finally(() => {
    inflight = null;
  });
  inflight = p;
  return p;
}

async function probeInner(opts?: { force?: boolean }): Promise<ReadinessReport> {
  lastProbeHit = null;
  /**
   * 三键只算一次，后续所有 check() 复用它。
   * 放在 try 外面是为了让 catch 之后的兜底 check() 也能用上 —— 否则异常路径又要多算一次 getStatus()。
   */
  let key: ProbeKey | undefined;
  try {
    const { snapshot, snapshotKey } = buildProbeSnapshot();
    key = snapshotKey;

    if (opts?.force !== true) {
      const hit = lookupCache(snapshotKey);
      if (hit) {
        lastProbeHit = 'cache';
        const via = hit.summary['probeVia'];
        lastProbeVia = via === 'worker' || via === 'main' ? via : null;
        log.info(
          `[readiness] probe 命中缓存（留痕 #${hit.row.id} @ ${hit.row.createdAt}），跳过重算 —— `
          + `同一组「参数 + 数据版本 ${snapshotKey.dataVersion} + 软件版本 ${snapshotKey.appVersion}」已验过`,
        );
        return check(snapshotKey);
      }
      log.info('[readiness] probe 未命中缓存（该输入组合首次验证，或软件版本/数据已变），开始现算');
    } else {
      log.info('[readiness] probe 强制重算（忽略缓存）');
    }

    let out: BacktestResult | null = null;
    lastProbeVia = null;

    const res = await computeService.call({
      kind: 'readinessProbe',
      dbPath: dataService.dbPath(),
      limit: PROBE_POOL_LIMIT,
      recentDays: PROBE_WINDOW_DAYS,
      appVersion: snapshotKey.appVersion,
      dataVersion: snapshotKey.dataVersion,
    });
    if (res && res.ok === true && res.kind === 'readinessProbe') {
      out = res.result;
      lastProbeVia = 'worker';
    }

    if (!out) {
      log.warn('[readiness] probe 在 Worker 侧未取到结果，回退主进程同步计算（会短暂阻塞窗口事件）');
      out = runProbeInMain(snapshot);
      lastProbeVia = 'main';
    }
    if (!out) return check(key);

    /**
     * ★ 留痕一律用**本地算出的 snapshot** 写，不用 out.configSnapshot。
     *   原因：缓存键是我这边算出来的 hash，如果留痕里存的是另一份 hash（Worker 侧重建的），
     *   下次查缓存永远对不上 → 缓存静默失效。这里宁可保证「键自洽」，
     *   同时把「Worker 侧算出了一份不同的 hash」当作异常大声报出来（这才是真问题）。
     */
    if (out.configSnapshot && out.configSnapshot.hash !== snapshot.hash) {
      log.warn(
        `[readiness] ⚠ Worker 侧配置指纹与本进程不一致（worker=${out.configSnapshot.hash} / main=${snapshot.hash}），`
        + '留痕按本进程口径写入；出现此日志说明两侧参数来源已漂移，需排查。',
      );
    }

    persistRunLog('readinessProbe', snapshot, 'maBullish', {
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
      /** 本次探针跑在哪个线程（worker = 不阻塞主进程；main = 兜底路径） */
      probeVia: lastProbeVia,
      /** v0.9.43：缓存键三元组，方便事后核对「这条留痕对应哪组输入」 */
      cacheKey: snapshotKey,
    });
    lastProbeHit = 'fresh';
    log.info(
      `[readiness] probe 完成（${lastProbeVia}）：区间 ${out.startDate}~${out.endDate} / `
      + `订单 ${out.orderBook?.orders.length ?? 0} 张 / 自校验 ${out.orderBook?.replayConsistent ? '通过' : '未通过'}`,
    );
  } catch (e) {
    log.warn('[readiness] probe 失败（如实记录，不伪造通过）:', e instanceof Error ? e.message : String(e));
  }
  return check(key);
}

/**
 * 后台预跑（v0.9.43）：在用户还没点「现场验证」之前，就把探针跑掉。
 *
 * 三条设计约束：
 *  ① **不抢首屏**：默认延迟 20 秒，等窗口亮、首屏请求都发完了才开始；
 *  ② **不重复劳动**：同一组输入的留痕已在库里就直接跳过，连 Worker 都不起；
 *  ③ **不钉住进程**：定时器 unref，托盘退出时不该被一个预热任务拖住。
 *
 * 触发时机：应用启动后（main.ts）、定时选股跑完（数据可能刚更新，键变了自然会重算）。
 * 失败只记日志 —— 预热失败的唯一后果是「用户点的时候要等 30~60 秒」，与没有这个功能时一样。
 */
function warm(opts?: { delayMs?: number; recheck?: boolean }): { scheduled: boolean; state: ProbeWarmState } {
  if (!opts?.recheck && (probeWarm === 'running' || probeWarm === 'done')) {
    return { scheduled: false, state: probeWarm };
  }
  if (warmTimer) return { scheduled: false, state: probeWarm };
  if (inflight && !opts?.recheck) return { scheduled: false, state: probeWarm };

  const delay = Math.max(0, opts?.delayMs ?? WARM_DELAY_MS);
  log.info(`[readiness] 后台预跑已排期：${delay}ms 后开始（若缓存已可用则直接跳过）`);
  warmTimer = setTimeout(() => {
    warmTimer = null;
    void (async () => {
      probeWarm = 'running';
      try {
        /**
         * ★ 这里**不**自己做缓存预检，直接交给 probe()。
         *   理由：probe() 本来就要查缓存，预检等于把同一件事做两遍 ——
         *   而「查缓存」需要先算三键，三键要调 getStatus()（本机 744ms）。
         *   多一次预检就是白烧 744ms。命中与否由 probe 自己判定，这里只读结论。
         */
        await probe({ force: false });
        probeWarm = 'done';
        const hit = lastProbeHit;
        log.info(
          hit === 'cache'
            ? '[readiness] 后台预跑结束：缓存已可用（本次未真跑，只做了一次键查询）'
            : '[readiness] 后台预跑完成（结果已留痕，用户点「现场验证」将秒出）',
        );
      } catch (e) {
        probeWarm = 'failed';
        log.warn('[readiness] 后台预跑失败（不影响使用，点击时仍会现算）:', e instanceof Error ? e.message : String(e));
      }
    })();
  }, delay);
  // 让定时器不阻止进程退出：托盘场景下窗口全关但进程可能还在，预热任务不该成为退出阻碍
  const t = warmTimer as unknown as { unref?: () => void };
  t.unref?.();
  return { scheduled: true, state: probeWarm };
}

/** 预热与在途状态（IPC 只读查询，供界面显示「后台正在算」而不是干等） */
function state(): { warm: ProbeWarmState; inflight: boolean; pendingWarm: boolean; via: 'worker' | 'main' | null; hit: 'cache' | 'fresh' | null } {
  return {
    warm: probeWarm,
    inflight: inflight !== null,
    pendingWarm: warmTimer !== null,
    via: lastProbeVia,
    hit: lastProbeHit,
  };
}

export const readinessService = { check, probe, warm, state };
