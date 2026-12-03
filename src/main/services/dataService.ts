import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import { createRequire } from 'node:module';
import { exec, execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import log from 'electron-log';
import type { DailyBar, StockMeta, StockSeries } from '@shared/types/stock';
import type { Signal } from '@shared/types/signal';
import type { JournalEntry, JournalInsertRow } from '@shared/types/signalJournal';
import type { RunLogInput, RunLogRow, RunKind } from '@shared/types/audit';
import type { PaperRunRow, PaperEquityRow, PaperDelistContext } from '@shared/types/paper';
import type { FinancialRow } from '@shared/types/financial';
import type {
  BrokerFillRow,
  OrderRecord,
  OrderEvent,
  OrderSide,
  OrderStatus,
  OrderSource,
  OrderEventType,
} from '@shared/types/order';
import type {
  AdjustBiasEntry,
  Capability,
  DataSourceId,
  MarketRow,
  PullEngine,
  PullProgress,
  ProviderId,
  PythonDetectResult,
  PythonModuleName,
  PythonModuleStatus,
  PythonPathSetResult,
  SourceConfig,
  SectorRow,
  SectorMemberRow,
  WatchlistRow,
  WatchUpsert,
  ScreenResult,
} from '@shared/types/ipc';
import { IPC_EVENT } from '@shared/constants/channels';
import { ADJUST_BIAS_KEY, resolveAdjustBias } from './adjustBias';
import { generateMockPool } from '../../../strategy/mockData';
import {
  loadScreeningPool,
  loadBacktestPool,
  POOL_HARD_CAP,
  SCREEN_BARS,
} from '../../../strategy/dbPool';
// v0.9.32 复盘查库 SQL 单一真源：主进程与 Worker 共用同一份，杜绝口径漂移
import {
  SQL_TRADING_DAYS,
  SQL_JOURNALS,
  SQL_BASE_PRICE,
  SQL_END_PRICE,
  SQL_BENCHMARK,
} from '../../../strategy/journalSql';
import { asJournalQuery, type JournalQuery } from '../../../strategy/journalFacts';
// v0.9.44 退市口径：窗口判定与回测/选股层共用同一份（三处各写一套必然分叉且不报错）
import { isRiskName, resolveDelistWindow } from '../../../strategy/delistGuard';
import { canSeedMock, seedRefusalMessage, realSourceLabel } from './mockGuard';
import { runNodePull, amountCoverage } from './pullRunner';
import { getCheckpointInfo } from './pullCheckpoint';
// v0.9.54 板块历史时序：DDL / upsert SQL 与回填脚本共用同一真源
import { SQL_UPSERT_SECTOR_DAILY, beijingTradingDay } from '../../../strategy/sectorHistory';
import {
  bootstrapDefaultProviders,
  dailySourceHealth,
  describeLayers,
  describeProviders,
  setPreferred,
} from './providers/registry';

// better-sqlite3 是原生模块（.node）：必须运行时 require，禁止被 vite bundle 内联。
// createRequire 的调用在构建期是黑盒，rollup 不会尝试解析/打包它；
// 打包后从 asar 内 node_modules 加载（.node 由 asarUnpack 释放到 app.asar.unpacked）。
const nodeRequire = createRequire(__filename);
const Database = nodeRequire('better-sqlite3') as typeof import('better-sqlite3');

/** v0.9.54 板块历史查询结果（sector_daily 的读模型） */
interface SectorDailyView {
  date: string;
  sectorId: string;
  source: 'derived' | 'live';
  changePct: number;
  amount: number;
  memberCount: number;
  asOf: string;
  createdAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS stocks (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  industry TEXT NOT NULL DEFAULT '',
  market TEXT NOT NULL DEFAULT '',
  -- v0.9.39 时点存活字段（静态审计维度 1 幸存者偏差的整改）：
  -- ipo_date/out_date 为空串表示「数据源未提供」，判定时按保守放行，绝不凭猜测删样本
  ipo_date TEXT NOT NULL DEFAULT '',
  out_date TEXT NOT NULL DEFAULT '',
  list_status INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS daily (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  open REAL, high REAL, low REAL, close REAL,
  volume REAL, amount REAL, preClose REAL,
  PRIMARY KEY (code, date)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS watchlist (
  code TEXT PRIMARY KEY,
  grp TEXT NOT NULL DEFAULT '观察',
  note TEXT NOT NULL DEFAULT '',
  cost_price REAL,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sectors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stock_count INTEGER NOT NULL DEFAULT 0,
  change_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  leader_code TEXT NOT NULL DEFAULT '',
  leader_name TEXT NOT NULL DEFAULT '',
  leader_change_pct REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sector_members (
  sector_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (sector_id, code)
);
CREATE INDEX IF NOT EXISTS idx_daily_code ON daily(code);
CREATE INDEX IF NOT EXISTS idx_daily_date ON daily(date);
CREATE INDEX IF NOT EXISTS idx_watchlist_grp ON watchlist(grp);
CREATE INDEX IF NOT EXISTS idx_sector_members_code ON sector_members(code);
-- v0.9.67 题材/概念板块（gn_*）：与行业 sectors 完全隔离，避免行业列表混入 221 个板块。
CREATE TABLE IF NOT EXISTS themes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stock_count INTEGER NOT NULL DEFAULT 0,
  change_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  leader_code TEXT NOT NULL DEFAULT '',
  leader_name TEXT NOT NULL DEFAULT '',
  leader_change_pct REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
-- 题材逐日快照（live）：外部无题材历史 K 线，只能从今往后逐日真累积。
CREATE TABLE IF NOT EXISTS theme_daily (
  date TEXT NOT NULL,
  theme_id TEXT NOT NULL,
  change_pct REAL NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  as_of TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (date, theme_id)
);
CREATE INDEX IF NOT EXISTS idx_theme_daily_date ON theme_daily(date);
-- v0.9.28 信号日志：asOf 时点冻结存档，写入后永不回写。
-- UNIQUE 保证「同一天 / 同一来源 / 同一股 / 同一策略」只记一条 —— 重复点冻结按钮不会灌水放大样本。
CREATE TABLE IF NOT EXISTS signal_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at TEXT NOT NULL,
  as_of TEXT NOT NULL,
  source TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  signal_type TEXT NOT NULL,
  score REAL NOT NULL,
  price REAL NOT NULL,
  reason TEXT NOT NULL,
  extra_json TEXT NOT NULL DEFAULT '{}',
  -- v0.9.39：冻结时所用配置快照的指纹（→ run_log.config_hash），让每条信号都能追到当时的参数与数据版本
  config_hash TEXT NOT NULL DEFAULT '',
  UNIQUE (as_of, source, code, strategy_id)
);
CREATE INDEX IF NOT EXISTS idx_journal_asof ON signal_journal(as_of);
CREATE INDEX IF NOT EXISTS idx_journal_code ON signal_journal(code);
-- v0.9.38 真实扩展数据（东财 datacenter / push2）。
-- ★ 抓取失败一律留空并如实回传，绝不伪造解禁日、指数点位或市值。
--   解禁 FREE_DATE 是事前公开日程，只作临近风险提示；指数严格 asOf 截断；
--   市值 stock_mktcap 是抓取时当前快照，存在时点错配，绝不用于历史分组收益。
CREATE TABLE IF NOT EXISTS unlock_calendar (
  code TEXT NOT NULL,
  free_date TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  lift_market_cap_wan REAL,
  free_ratio REAL,
  free_shares_type TEXT NOT NULL DEFAULT '',
  eutime TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL,
  PRIMARY KEY (code, free_date, free_shares_type)
);
CREATE INDEX IF NOT EXISTS idx_unlock_date ON unlock_calendar(free_date);
CREATE TABLE IF NOT EXISTS index_daily (
  index_code TEXT NOT NULL,
  date TEXT NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume REAL, amount REAL,
  PRIMARY KEY (index_code, date)
);
CREATE TABLE IF NOT EXISTS stock_mktcap (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  total_cap REAL,
  float_cap REAL,
  snapped_at TEXT NOT NULL
);
-- v0.9.39 计算留痕（静态审计维度 5/6 的整改）：每次回测 / 样本外 / 敏感度 / 信号冻结都写一行。
-- config_json 是完整策略参数快照，config_hash 是它的稳定指纹；
-- 有了这张表，「这次结果按什么参数、哪批数据算的」不必靠回忆，也不必改代码重算。
CREATE TABLE IF NOT EXISTS run_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  config_json TEXT NOT NULL,
  data_version TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  strategy_id TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_runlog_kind ON run_log(kind, created_at DESC);
-- v0.9.39 模拟台账（paper，不连券商）：orders 是当前态投影，order_events 是 append-only 真源。
-- 任何状态都能用事件流水重放得到（strategy/orderMachine.rebuildFromEvents），这就是断线恢复。
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  side TEXT NOT NULL,
  status TEXT NOT NULL,
  order_qty REAL NOT NULL,
  filled_qty REAL NOT NULL DEFAULT 0,
  avg_fill_price REAL,
  limit_price REAL,
  source TEXT NOT NULL DEFAULT 'manual',
  note TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'paper',
  -- v0.9.42 幂等键：每日流水线用 paper:{tradeDate}:{code}:{side} 保证同一天同一标的同方向只建一张单，
  -- 重复跑（补跑/定时重复触发）会被唯一索引挡住，不会灌水放大样本
  client_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_code ON orders(code, created_at DESC);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0,
  price REAL,
  reason TEXT NOT NULL DEFAULT '',
  -- v0.9.42 本笔费用（佣金+过户费+卖出印花税）。回测内部台账不落库故恒为 0；
  -- paper 日常流水线按 paperFill.tradeFee 实算，费用从这里进现金，避免纸面收益虚高
  fee REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id);
-- v0.9.42 动态测试日常化：每天收盘后的流水线运行记录（UNIQUE 保证同一天只跑一次）。
-- 这张表是「日常化」的审计凭证：某天到底跑没跑、挂了几张单、成了几笔、当时权益多少。
CREATE TABLE IF NOT EXISTS paper_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'close',
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  settled INTEGER NOT NULL DEFAULT 0,
  filled INTEGER NOT NULL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0,
  exits INTEGER NOT NULL DEFAULT 0,
  placed INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  equity REAL,
  cash REAL,
  position_value REAL,
  day_pnl REAL,
  blockers_json TEXT NOT NULL DEFAULT '[]',
  detail_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (trade_date, phase)
);
CREATE INDEX IF NOT EXISTS idx_paper_run_date ON paper_run(trade_date DESC);
-- v0.9.42 每日收盘权益快照：日常化的产出物是一条纸面净值曲线。
-- ★ 它不是业绩宣传：口径＝paper 台账按当日收盘价估值，不含未建模的冲击成本，实盘结果必然不同。
CREATE TABLE IF NOT EXISTS paper_equity (
  trade_date TEXT PRIMARY KEY,
  cash REAL NOT NULL DEFAULT 0,
  position_value REAL NOT NULL DEFAULT 0,
  equity REAL NOT NULL DEFAULT 0,
  day_pnl REAL NOT NULL DEFAULT 0,
  cum_pnl REAL NOT NULL DEFAULT 0,
  positions_count INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- v0.9.44 数据规模计数（单行表）：解决 getStatus() 每次都要对 daily 做
-- COUNT(*) + COUNT(DISTINCT code) 的问题 —— 本机 390 万行实测 744ms/次，
-- 而探针一次运行要问三次。★ 口径不变：这里存的就是**精确行数**，
-- 只是把「每次都数一遍」换成「写入时维护 + 读时校验」。
CREATE TABLE IF NOT EXISTS data_stat (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bar_count INTEGER NOT NULL DEFAULT 0,
  code_count INTEGER NOT NULL DEFAULT 0,
  bar_from TEXT NOT NULL DEFAULT '',
  bar_to TEXT NOT NULL DEFAULT '',
  max_rowid INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);
-- v0.9.45 财报事实（时点口径）：一行 = 一只股票的一个报告期。
-- ★ notice_date（公告日）才是「什么时候能知道」的唯一依据，report_date 只是报告期期末。
--   任何按 report_date 提前使用财报的写法都是未来函数 —— 2025 年报在 2026-04 才公告，
--   2026-03 那天你手上只有 2024 年报。
CREATE TABLE IF NOT EXISTS financial (
  code TEXT NOT NULL,
  report_date TEXT NOT NULL,
  notice_date TEXT NOT NULL DEFAULT '',
  report_type TEXT NOT NULL DEFAULT '',
  net_profit REAL,
  parent_equity REAL,
  revenue REAL,
  eps REAL,
  source TEXT NOT NULL DEFAULT 'eastmoney',
  fetched_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (code, report_date)
);
CREATE INDEX IF NOT EXISTS idx_financial_notice ON financial(code, notice_date);
-- v0.9.45 实盘成交流水（券商导出的成交明细，用户粘贴导入）。
-- ★ 它是**外部快照**，不是本机的 paper 成交；对账就是把这张表与本机台账逐笔比对。
CREATE TABLE IF NOT EXISTS broker_fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  side TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0,
  price REAL NOT NULL DEFAULT 0,
  fee REAL NOT NULL DEFAULT 0,
  broker_order_id TEXT NOT NULL DEFAULT '',
  raw TEXT NOT NULL DEFAULT '',
  imported_at TEXT NOT NULL,
  UNIQUE (trade_date, code, side, qty, price, broker_order_id)
);
CREATE INDEX IF NOT EXISTS idx_broker_fills_date ON broker_fills(trade_date, code);
-- v0.9.54 板块历史时序（字面量内联，不用模板插值：旧版回归脚本直接抽取 SCHEMA 文本执行）
-- ★ 与 strategy/sectorHistory.ts 的 SECTOR_DAILY_DDL 必须逐字一致，一致性由 verify-sector-live 断言守护。
CREATE TABLE IF NOT EXISTS sector_daily (
  date TEXT NOT NULL,
  sector_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('derived','live')),
  change_pct REAL NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  as_of TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (date, sector_id, source)
);
CREATE INDEX IF NOT EXISTS idx_sector_daily_date ON sector_daily(date);
CREATE INDEX IF NOT EXISTS idx_sector_daily_sector_date ON sector_daily(sector_id, date);
-- v0.9.55 质量成长财务因子（字面量内联，与 strategy/qualityGrowthData.ts 的 DDL 逐字一致；
-- 一致性由 verify-quality 断言守护，避免旧版回归脚本抽取 SCHEMA 文本时遇到模板插值）
CREATE TABLE IF NOT EXISTS financial_factors (
  code TEXT NOT NULL,
  report_date TEXT NOT NULL,
  notice_date TEXT NOT NULL DEFAULT '',
  roe REAL,
  gross_margin REAL,
  revenue_yoy REAL,
  net_profit_yoy REAL,
  industry TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'eastmoney',
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (code, report_date)
);
CREATE INDEX IF NOT EXISTS idx_ff_notice ON financial_factors(notice_date);
CREATE INDEX IF NOT EXISTS idx_ff_code_notice ON financial_factors(code, notice_date);
-- v0.9.75 标的级断点续拉（字面量内联，回归脚本同样直接抽取 SCHEMA 文本执行）
-- 与 pullCheckpoint.ts 的 ensureCheckpointTables() 逐字一致，双侧都要能建表。
CREATE TABLE IF NOT EXISTS pull_job (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL,
  mode TEXT NOT NULL,
  universe INTEGER NOT NULL,
  total INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  bars INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  codes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pull_job_done (
  job_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY (job_id, code)
);
CREATE INDEX IF NOT EXISTS idx_pull_job_fp ON pull_job(fingerprint, status);
`;

/**
 * 老库迁移（v0.9.39）：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，
 * 而 `stocks` / `signal_journal` 是用户机器上早就存在的表 → 必须显式 ALTER。
 * 幂等：先读 PRAGMA table_info，缺才加。
 */
function migrate(d: SqliteDatabase): void {
  const addColumn = (table: string, column: string, ddl: string): void => {
    try {
      const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.length) return; // 表不存在（理论上 SCHEMA 已建），交给下次
      if (cols.some((c) => c.name === column)) return;
      d.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      log.info(`[dataService] 迁移：${table}.${column} 已补齐`);
    } catch (e) {
      // 迁移失败不能把整个应用打死：读取侧对缺列已做降级，这里只如实留痕
      log.warn(`[dataService] 迁移 ${table}.${column} 失败：${String(e)}`);
    }
  };
  addColumn('stocks', 'ipo_date', "ipo_date TEXT NOT NULL DEFAULT ''");
  addColumn('stocks', 'out_date', "out_date TEXT NOT NULL DEFAULT ''");
  addColumn('stocks', 'list_status', 'list_status INTEGER NOT NULL DEFAULT 1');
  addColumn('signal_journal', 'config_hash', "config_hash TEXT NOT NULL DEFAULT ''");
  // v0.9.42 动态测试日常化：老库的 orders / order_events 建于 v0.9.39，没有这两列
  addColumn('orders', 'client_id', "client_id TEXT NOT NULL DEFAULT ''");
  addColumn('order_events', 'fee', 'fee REAL NOT NULL DEFAULT 0');
  // v0.9.45 实盘对账：事件来源。paper = 本机模拟流水；broker = 券商流水导入后回填；
  // manual = 用户手工推进。★ 只有 'paper' 的行可以被日常流水线改写，broker 行一律只读。
  addColumn('order_events', 'source', "source TEXT NOT NULL DEFAULT 'paper'");

  /**
   * 幂等键唯一索引（部分索引：只约束非空 client_id）。
   * ★ 必须放在 migrate 里而不是 SCHEMA 里：老库的 orders 表在 SCHEMA exec 时还没有 client_id 列，
   *   写进 SCHEMA 会让整段 exec 直接报「no such column」，连累其它建表语句。
   */
  try {
    d.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_client ON orders(client_id) WHERE client_id <> ''",
    );
  } catch (e) {
    log.warn(`[dataService] 建 orders.client_id 唯一索引失败（幂等性只能靠服务层保证）：${String(e)}`);
  }
}

// ---- v0.9.42 paper_run 读写的公共片段（一处定义，避免两条 SQL 漂移） ----
const PAPER_RUN_SELECT = `SELECT id AS id, trade_date AS tradeDate, phase AS phase,
       started_at AS startedAt, finished_at AS finishedAt, status AS status,
       settled AS settled, filled AS filled, cancelled AS cancelled, exits AS exits,
       placed AS placed, rejected AS rejected,
       equity AS equity, cash AS cash, position_value AS positionValue, day_pnl AS dayPnl,
       blockers_json AS blockersJson, detail_json AS detailJson
  FROM paper_run`;

interface PaperRunRaw {
  id: number;
  tradeDate: string;
  phase: string;
  startedAt: string;
  finishedAt: string;
  status: string;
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
  blockersJson: string;
  detailJson: string;
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    const v = JSON.parse(raw) as T;
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

/** v0.9.45 财报行（库内原始列名别名后的形状，与 shared/types/financial.FinancialRow 一一对应） */
interface FinRaw {
  code: string;
  reportDate: string;
  noticeDate: string;
  reportType: string;
  netProfit: number | null;
  parentEquity: number | null;
  revenue: number | null;
  eps: number | null;
  source: string;
  fetchedAt: string;
}

/** v0.9.45 券商成交流水（导入用） */
export interface BrokerFillInput {
  tradeDate: string;
  code: string;
  name?: string;
  side: OrderSide;
  qty: number;
  price: number;
  fee?: number;
  brokerOrderId?: string;
  /** 原始行文本，留着以便「这条对不上」时能回看用户到底粘了什么 */
  raw?: string;
}

/** v0.9.45 券商成交流水（库内一行）—— 类型定义在 shared/types/order，避免两处形状漂移 */
export type { BrokerFillRow } from '@shared/types/order';

function mapPaperRun(r: PaperRunRaw): PaperRunRow {
  return {
    id: Number(r.id) || 0,
    tradeDate: String(r.tradeDate ?? ''),
    phase: String(r.phase ?? 'close'),
    startedAt: String(r.startedAt ?? ''),
    finishedAt: String(r.finishedAt ?? ''),
    status: (r.status ?? 'running') as PaperRunRow['status'],
    settled: Number(r.settled) || 0,
    filled: Number(r.filled) || 0,
    cancelled: Number(r.cancelled) || 0,
    exits: Number(r.exits) || 0,
    placed: Number(r.placed) || 0,
    rejected: Number(r.rejected) || 0,
    equity: r.equity === null ? null : Number(r.equity),
    cash: r.cash === null ? null : Number(r.cash),
    positionValue: r.positionValue === null ? null : Number(r.positionValue),
    dayPnl: r.dayPnl === null ? null : Number(r.dayPnl),
    blockers: safeJson<string[]>(r.blockersJson, []),
    detail: safeJson<Record<string, unknown>>(r.detailJson, {}),
  };
}

/**
 * Python 脚本路径：dev 取项目根（app.getAppPath()）；
 * 打包版起 extraResources 不再发布 python/，所以 resources/python 下会**不存在**这个脚本——
 * UI 的「Python / baostock（实验）」因此要置灰，setEngine 也要当场拒绝，不能让用户点了才发现空跑。
 */
const PY_SCRIPT = app.isPackaged
  ? path.join(process.resourcesPath, 'python', 'baostock_fetcher.py')
  : path.join(app.getAppPath(), 'python', 'baostock_fetcher.py');

/** Python 桥脚本是否真的在位（打包版未发布 python/ → false） */
function pythonScriptReady(): boolean {
  try {
    return statSync(PY_SCRIPT).isFile();
  } catch {
    return false;
  }
}

/**
 * 用户在设置页指定的解释器路径（meta.pythonPath，与 pullEngine 同一套 settings 存储）。
 * 空串视为「未配置」：探测时依次回退 QUANTPILOT_PYTHON、py -3 / python3。
 */
const PYTHON_PATH_META_KEY = 'pythonPath';

function getPythonPath(): string | null {
  const raw = getMeta(PYTHON_PATH_META_KEY);
  const value = raw?.trim() ?? '';
  return value || null;
}

/** 保存/清空解释器路径；只做规范化与持久化，路径是否可用由 detectPython 真实 -c 探测后回答 */
function persistPythonPath(input: string): PythonPathSetResult {
  const value = input.trim();
  try {
    setMeta(PYTHON_PATH_META_KEY, value);
    // 路径变了（含清空回退自动探测）：旧探测缓存必须整体作废
    cachedPython = undefined;
    cachedPythonPath = null;
    log.info(`[dataService] Python 解释器路径已${value ? `设为 ${value}` : '清空'}`);
    return { ok: true, error: null, path: value || null };
  } catch (e) {
    const msg = `Python 解释器路径保存失败：${String(e)}`;
    log.warn('[dataService]', msg);
    return { ok: false, error: msg, path: null };
  }
}

const DB_PATH = () => path.join(app.getPath('userData'), 'quantpilot.db');

/** meta 里存放「上次选股结果」的键（v0.9.7 指纹缓存落盘用） */
const SCREEN_CACHE_META_KEY = 'screenCache';

/**
 * 选股池上限硬顶：对齐沪深 A 股全市场（约 5400 只）。
 * 单只取最近 SCREEN_BARS=320 根 → 5400×320 ≈ 173 万根，Worker 线程可扛，
 * 但选股耗时会从「几十秒」升到「数分钟」，故 computeService 超时同步放宽到 600s。
 * 想缩回小池子：meta.poolLimit 或环境变量 QUANTPILOT_POOL_LIMIT（0 = 用本硬顶）。
 */
const DEFAULT_UNIVERSE = 500;

type SqliteDatabase = import('better-sqlite3').Database;

let db: SqliteDatabase | null = null;

/**
 * 拉取任务并发锁：托盘连点多次、或「增量更新」和「全量回填」同时点，
 * 会 spawn 出两个 python 抢同一个 sqlite 写锁 —— 重复进入一律复用同一个任务。
 */
let pullTask: Promise<PullResult> | null = null;

/** 与 Python 抓取器争写锁时，最多再等这么久（ms）。两边都会设，WAL 下冲突不该超过这个量级 */
const BUSY_TIMEOUT_MS = 15_000;

function getDb(): SqliteDatabase {
  if (db) return db;
  db = new Database(DB_PATH());
  db.pragma('journal_mode = WAL');
  // 关键：Node 与 python/baostock_fetcher.py 会同时写同一个 quantpilot.db。
  // 没有 busy_timeout 时，抓取进行中做任何写操作会直接抛 `database is locked` 崩掉 UI。
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function isBusyError(e: unknown): boolean {
  return /sqlite.*(busy|locked)|database is (busy|locked)/i.test(String(e));
}

/**
 * meta 表是「显示用状态」，写失败不该炸掉调用链路。
 * 与 Python 抢写锁时记一条 warn 就降级，等抓取结束它会自己把 lastUpdate 写准。
 */
function setMeta(key: string, value: string): void {
  try {
    getDb().prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key, value);
  } catch (e) {
    log.warn(`[dataService] meta.${key} 写入失败（多半是抓取器正持有写锁）：${String(e)}`);
  }
}

function getMeta(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM meta WHERE key=?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export interface PullResult {
  inserted: number;
  updated: number;
  error: string | null;
  /** 数据来源；判演示数据一律用 === 'mock'（换源后 'baostock' 不再是唯一真值） */
  source?: DataSourceId;
  /** 本次目标标的数 */
  codes?: number;
  /** 本次未取到数据的标的数 */
  failed?: number;
  /** 本次全市场名单总数（fill-missing/全量时 Python 返回，写 meta.universeSize） */
  universeSize?: number;
  /** v0.9.75：断点续拉时的断点值（已完成只数），0 = 从头开始 */
  resumedFrom?: number;
}

/** 当前选股池上限（0 = 不限制）；环境变量优先，其次 meta，最后默认值 */
function poolLimit(): number {
  const env = process.env.QUANTPILOT_POOL_LIMIT;
  if (env !== undefined && env !== '') return Math.max(0, Number(env) || 0);
  const m = getMeta('poolLimit');
  if (m !== null) return Math.max(0, Number(m) || 0);
  return DEFAULT_UNIVERSE;
}

/**
 * 已知口径偏差名单（meta.knownAdjustBias）。
 *
 * 名单是「事实记录」而不是「实时检测」：P4 靠 5% 阈值扫出 3 行、修完复验就归零了，
 * 之后再扫一个都扫不出来 —— 「过去踩过什么坑、坑长什么样」这件事只能靠名单留档。
 */
function readAdjustBias(): AdjustBiasEntry[] {
  const r = resolveAdjustBias(getMeta(ADJUST_BIAS_KEY), getMeta('dataSource'));
  if (r.error !== null) log.warn(`[dataService] ${r.error}，按空名单处理`);
  if (r.source === 'baseline') {
    log.info('[dataService] 已知口径偏差走内置基线（meta 未落档，且这是 baostock 存量库）');
  }
  return r.entries;
}

export const dataService = {
  /** 是否有拉取任务在跑（托盘菜单据此给「正在拉取…」提示，避免连点无反馈） */
  isPulling(): boolean {
    return pullTask !== null;
  },

  /** v0.9.75：上次中断的拉取任务进度（UI 用它提示「从断点续拉」） */
  pullCheckpoint(): ReturnType<typeof getCheckpointInfo> {
    return getCheckpointInfo(getDb());
  },

  /** 数据库文件路径（供 Worker 直连 SQLite 用，Worker 不能 import electron 的 app） */
  dbPath(): string {
    return DB_PATH();
  },

  /** 当前生效的选股池上限（0 = 不限制，受硬顶约束）；供 Worker 选股时对齐范围 */
  poolLimit(): number {
    return poolLimit();
  },

  /** 涨停池扫描用只读句柄（strategy/limitup.ts 只需 prepare，不暴露完整 db） */
  limitUpScanDb(): Pick<SqliteDatabase, 'prepare'> {
    return getDb();
  },

  init(): void {
    getDb();
    log.info('[dataService] SQLite 已初始化:', DB_PATH());
    log.info(`[dataService] 选股池上限 ${poolLimit()}（0=不限，受硬顶 ${POOL_HARD_CAP} 约束）`);
    // 用户在设置页选过的源要跨重启生效：偏好存在 meta 里，这里回灌进 registry
    applyProviderPreference();
  },

  // ---- 选股结果缓存（v0.9.7）------------------------------------------------
  // 落 meta 而不是只放内存：主子要「重启软件也秒开上次结果」。
  // 代价是要防止「旧结果冒充新结果」——所以每条缓存都带 key / computedAt / dataDate，
  // 指纹对不上直接作废，UI 上也如实显示「结果基于 X 日数据」。
  saveScreenCache(entry: {
    key: string;
    signals: Signal[];
    computedAt: string;
    dataDate: string | null;
  }): void {
    setMeta(SCREEN_CACHE_META_KEY, JSON.stringify(entry));
  },

  /**
   * v0.9.68：整条还原缓存，不再只返回 4 个基础字段。
   * ★ 旧实现把 buckets/resonance/marketRegime 全部丢掉 —— 冷启动命中磁盘缓存后
   *   仪表盘 8 个 Tab 会退化成空榜、共振池变空白。这是「能力建好≠用上」的典型静默事故。
   */
  readScreenCache(): ScreenResult | null {
    try {
      const raw = getMeta(SCREEN_CACHE_META_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw) as Record<string, unknown>;
      if (
        typeof o?.key !== 'string' ||
        !Array.isArray(o.signals) ||
        typeof o?.computedAt !== 'string'
      ) {
        log.warn('[dataService] meta.screenCache 结构异常，按无缓存处理');
        return null;
      }
      // v0.9.68：整条回填，缺字段一律按「老缓存」处理为空，不伪造 board 数据。
      const cached = o as unknown as ScreenResult;
      return {
        ...cached,
        key: o.key,
        signals: o.signals as Signal[],
        computedAt: o.computedAt,
        dataDate: typeof o.dataDate === 'string' ? o.dataDate : null,
        cached: false,
      };
    } catch (e) {
      log.warn(`[dataService] meta.screenCache 读取失败：${String(e)}`);
      return null;
    }
  },

  clearScreenCache(): void {
    try {
      getDb().prepare('DELETE FROM meta WHERE key=?').run(SCREEN_CACHE_META_KEY);
    } catch (e) {
      log.warn(`[dataService] meta.${SCREEN_CACHE_META_KEY} 清除失败：${String(e)}`);
    }
  },

  /**
   * 数据源配置（设置页「数据源」区块的全部输入）：三层各自的候选/首选/可用性 + 熔断状态灯。
   * 日 K 层是**锁死**的（库里 369 万根是腾讯 qfq，换源会改写 37.54% 的行，见 §0.5），
   * 所以这里刻意不返回它的可选项，UI 侧按只读说明渲染。
   */
  async getSourceConfig(): Promise<SourceConfig> {
    bootstrapDefaultProviders();
    const coverage = getMeta('amountCoverage');
    const n = coverage === null ? NaN : Number(coverage);
    return {
      providers: describeProviders(),
      layers: describeLayers(),
      engine: pullEngine(),
      // v0.9.74：日 K 主源从腾讯改成 BaoStock（Node 原生 TCP，qfq 100% 对拍）；
      // 与 registry 的 LOCKED.dailyBars 必须一致，否则设置页显示错源。
      dailyLock: { provider: dailySourceHealth().provider, adjust: 'qfq' },
      /** 本机有没有 Python 解释器（用带缓存的 findPython，避免每次进设置页全量探测） */
      pythonAvailable: (await findPython()) !== null,
      /** 设置页保存的解释器路径；null=走环境变量/自动探测 */
      pythonPath: getPythonPath(),
      /** Python 桥脚本是否随包在位（dev=true；v0.9.5 起的打包版=false，故 python 引擎不可用） */
      pythonScriptReady: pythonScriptReady(),
      amountCoverage: Number.isFinite(n) ? n : null,
      adjustBias: readAdjustBias(),
    };
  },

  /** 设置某一能力层的首选源；非法（源不支持该层）时返回 error，不静默吞掉 */
  setSourcePreference(cap: Capability, id: ProviderId): { ok: boolean; error: string | null } {
    try {
      setPreferred(cap, id);
      setMeta(`providerPref.${cap}`, id);
      log.info(`[dataService] ${cap} 层数据源切换为 ${id}（下次拉取生效；首选源熔断时自动回退次源）`);
      return { ok: true, error: null };
    } catch (e) {
      const msg = `该数据源不支持「${cap}」这一层：${String(e)}`;
      log.warn('[dataService]', msg);
      return { ok: false, error: msg };
    }
  },

  /** 当前拉取引擎（'node' 默认 / 'python' 实验） */
  getEngine(): 'node' | 'python' {
    return pullEngine();
  },

  /** 设置页保存 Python 解释器路径（空串=清空回退自动探测） */
  setPythonPath(path: string): PythonPathSetResult {
    return persistPythonPath(path);
  },

  /**
   * 切换拉取引擎；写 meta.pullEngine，立即对下一次拉取生效。
   * 'python' 是旧 baostock 双轨路径，仅在「解释器可用 **且** 桥脚本在位」时才放行——
   * 打包版没有随包发布 python/，这里必须拒，否则用户点了只会得到一个空跑的抓取。
   */
  async setEngine(engine: 'node' | 'python'): Promise<{ ok: boolean; error?: string }> {
    if (engine === 'python') {
      if (!pythonScriptReady()) {
        const msg = '本机没有可用的 Python 数据桥（脚本不存在）：打包版默认禁用 Python 引擎，请切回 Node 内置源';
        log.warn('[dataService]', msg);
        return { ok: false, error: msg };
      }
      if ((await findPython()) === null) {
        const msg = '本机未检测到带 pandas/baostock 的 Python 解释器：请在「设置 → 数据源 → Python 通道」指定解释器路径并点「检测环境」';
        log.warn('[dataService]', msg);
        return { ok: false, error: msg };
      }
    }
    setPullEngine(engine);
    return { ok: true };
  },

  /**
   * 拉取历史数据。
   * - force=false 增量：只续拉库内已有标的（快），不会新增标的；
   * - force=true 全量：以 universe 为目标集合重建（清掉非目标旧行）。
   */
  async pullHistory(req: {
    force?: boolean;
    universe?: number;
    lookbackYears?: number;
    /** v0.9.2：显式模式；缺省按 force 语义（true=full / false=incremental） */
    mode?: 'full' | 'incremental' | 'fill-missing';
    /** v0.9.75：false = 忽略已有断点、从清单第 0 只重跑（默认 true） */
    resume?: boolean;
  }): Promise<PullResult> {
    if (pullTask) {
      log.warn('[dataService] 已有数据拉取任务在进行中，本次点击复用它（不再 spawn 第二个抓取器）');
      return pullTask;
    }
    const task = (async (): Promise<PullResult> => {
      // universe=0 是合法值（= 全市场），不能靠 `||` 兜底，否则 0 会被换成默认值
      const universe = req.universe ?? (poolLimit() > 0 ? poolLimit() : DEFAULT_UNIVERSE);
      const mode = req.mode ?? (req.force ? 'full' : 'incremental');
      const lookbackYears = req.lookbackYears ?? Number(process.env.QUANTPILOT_LOOKBACK_YEARS ?? 3);

      // 【双轨开关】默认 Node 路径（零依赖，用户不需要装 Python / baostock）。
      // 只有 meta.pullEngine === 'python' 才走旧路径 —— baostock.com:10030 实测 TCP 5s 超时不可达
      // （docs/DATA_LAYER_MIGRATION.md §0.2），Python 路径已降级为「用户显式选择的实验项」，
      // 不再自动兜底，也不再是默认。
      if (pullEngine() === 'python') return runPythonPath(mode, universe, lookbackYears);
      return runNodePath(mode, universe, lookbackYears, req.resume);
    })();
    pullTask = task;
    try {
      return await task;
    } finally {
      pullTask = null;
    }
  },

  getStatus(): {
    stockCount: number;
    poolCount: number;
    barCount: number;
    lastUpdate: string | null;
    dataSource: DataSourceId | null;
    barFrom: string | null;
    barTo: string | null;
    poolLimit: number;
    provider: ProviderId | null;
    adjust: 'qfq' | 'hfq' | 'none' | null;
    amountCoverage: number | null;
    engine: PullEngine;
    dailySource: ProviderId;
    dailyBreaker: 'closed' | 'open' | 'half-open';
    degraded: boolean;
    fallbackProvider: ProviderId | null;
    fallbackUsed: number;
    fallbackRejected: number;
    fallbackAt: string | null;
  } {
    const d = getDb();
    const stockCount = (d.prepare('SELECT COUNT(*) c FROM stocks').get() as { c: number }).c;
    // v0.9.44：barCount / poolCount / 日期区间改读 data_stat（精确计数 + max_rowid 自愈校验），
    // 不再每次对 390 万行做 COUNT(*) —— 实测把 getStatus 从 744ms 压到 <5ms。
    // ★ 语义不变：存的仍是精确行数，dataVersion 的构成也没有任何改动。
    const stat = currentDataStat();
    const poolCount = stat.codeCount;
    const barCount = stat.barCount;
    const lastUpdate = getMeta('lastUpdate');
    // 审计修复 2026-11-29：空库（尚未拉过任何数据）原先被误报为 'mock'，
    // 导致 UI 亮「演示数据」红标。现改为：有 K 线但无标记才是异常→'mock'；真正空库→null（UI 三态）
    const rawSource = getMeta('dataSource') as DataSourceId | null;
    const dataSource: DataSourceId | null =
      rawSource ?? (barCount > 0 ? 'mock' : null);
    const range = { f: stat.barFrom || null, t: stat.barTo || null };
    const cov = getMeta('amountCoverage');
    const covN = cov === null ? NaN : Number(cov);
    // M6/v0.9.72：主源健康快照 + 最近一次兜底统计（两者必须同时展示，不能互相替代）
    const daily = dailySourceHealth();
    const fallbackProviderRaw = getMeta('dailyFallback.provider');
    const fallbackUsedRaw = Number(getMeta('dailyFallback.used'));
    const fallbackRejectedRaw = Number(getMeta('dailyFallback.rejected'));
    const fallbackAtRaw = getMeta('dailyFallback.at');
    return {
      stockCount,
      poolCount,
      barCount,
      lastUpdate,
      dataSource,
      barFrom: range?.f ?? null,
      barTo: range?.t ?? null,
      poolLimit: poolLimit(),
      provider: (getMeta('provider') as ProviderId | null) ?? null,
      adjust: (getMeta('adjust') as 'qfq' | 'hfq' | 'none' | null) ?? null,
      amountCoverage: Number.isFinite(covN) ? covN : null,
      engine: pullEngine(),
      dailySource: daily.provider,
      dailyBreaker: daily.breaker,
      degraded: daily.breaker !== 'closed',
      fallbackProvider:
        fallbackProviderRaw === 'tickflow' ? ('tickflow' as ProviderId) : null,
      fallbackUsed: Number.isFinite(fallbackUsedRaw) && fallbackUsedRaw > 0 ? fallbackUsedRaw : 0,
      fallbackRejected:
        Number.isFinite(fallbackRejectedRaw) && fallbackRejectedRaw > 0 ? fallbackRejectedRaw : 0,
      fallbackAt: fallbackAtRaw && fallbackAtRaw.length > 0 ? fallbackAtRaw : null,
    };
  },

  /** 数据健康（v0.9.2）：本地标的覆盖度——universeSize 为 null 表示尚未跑过全市场口径回填 */
  getHealth(): { stocksCount: number; universeSize: number | null; lastUpdate: string | null } {
    const d = getDb();
    const stocksCount = (d.prepare('SELECT COUNT(*) c FROM stocks').get() as { c: number }).c;
    const raw = getMeta('universeSize');
    const n = raw === null ? NaN : Number(raw);
    return {
      stocksCount,
      universeSize: Number.isFinite(n) && n > 0 ? n : null,
      lastUpdate: getMeta('lastUpdate'),
    };
  },

  /**
   * A 股行情：库内已有标的的最新一根 K 线（单次 JOIN 查询，不逐只回捞）
   */
  getMarketList(): MarketRow[] {
    const d = getDb();
    const rows = d
      .prepare(
        `SELECT s.code AS code, s.name AS name, s.industry AS industry, s.market AS market,
                d.date AS date, d.close AS close, d.preClose AS preClose,
                d.volume AS volume, d.amount AS amount,
                t.bars AS bars, t.barFrom AS barFrom, t.barTo AS barTo
           FROM stocks s
           JOIN (SELECT code, COUNT(*) AS bars, MIN(date) AS barFrom, MAX(date) AS barTo
                   FROM daily GROUP BY code) t ON t.code = s.code
           JOIN daily d ON d.code = s.code AND d.date = t.barTo
          ORDER BY s.code`,
      )
      .all() as (Omit<MarketRow, 'change' | 'changePct'> & {
      close: number;
      preClose: number;
    })[];
    return rows.map((r) => {
      const pre = Number(r.preClose) || 0;
      const close = Number(r.close) || 0;
      return {
        ...r,
        close,
        preClose: pre,
        change: +(close - pre).toFixed(2),
        changePct: pre > 0 ? +(((close - pre) / pre) * 100).toFixed(2) : 0,
      };
    });
  },

  /**
   * 选股池：只取每只最近 SCREEN_BARS 根 K 线。改用单条批量 SQL（窗口式流式取），
   * 不再 5400 次逐只 SELECT（审计 PID-07）。Worker 直连 SQLite 时主进程根本不调用它，
   * 仅作 Worker 不可用时的兜底计算路径。
   */
  getScreeningPool(opts?: { limit?: number; recentBars?: number }): StockSeries[] {
    return loadScreeningPool(getDb(), opts?.limit ?? poolLimit(), opts?.recentBars ?? SCREEN_BARS);
  },

  /**
   * 全量历史池（通用 API，不专供回测）：每只返回完整 K 线。同样走批量 SQL（PID-07）。
   * ⚠️ v0.9.46：本方法**不做时点存活过滤**（按当前在市取池），因此不得用于任何回测。
   *    回测一律走 `loadBacktestPoolAt(db, limit, { asOf, endDate })`；
   *    目前本方法无内部调用点，保留只为兼容外部/调试用途。
   */
  getPool(limit?: number): StockSeries[] {
    return loadBacktestPool(getDb(), limit ?? poolLimit());
  },

  // -------------------------------------------------------------------------
  // 自选股（M4）
  // -------------------------------------------------------------------------

  /**
   * 自选股列表：JOIN 库内最新一根 K 线，带浮动盈亏。
   *
   * 盈亏只给**比例**（pnlPct）不给金额：成本 × 数量 = 本金，股数是用户的持仓信息，
   * 本软件不连券商、也没有股数概念，编个金额出来只会是假精确。
   */
  listWatchlist(): WatchlistRow[] {
    const d = getDb();
    const rows = d
      .prepare(
        `SELECT w.code AS code, s.name AS name, s.industry AS industry,
                w.grp AS grp, w.note AS note, w.cost_price AS costPrice, w.added_at AS addedAt,
                d.date AS date, d.close AS close, d.preClose AS preClose
           FROM watchlist w
           LEFT JOIN stocks s ON s.code = w.code
           LEFT JOIN (SELECT code, MAX(date) AS barTo FROM daily GROUP BY code) t ON t.code = w.code
           LEFT JOIN daily d ON d.code = w.code AND d.date = t.barTo
          ORDER BY w.grp, w.code`,
      )
      .all() as {
      code: string;
      name: string | null;
      industry: string | null;
      grp: string;
      note: string;
      costPrice: number | null;
      addedAt: string;
      date: string | null;
      close: number | null;
      preClose: number | null;
    }[];
    return rows.map((r) => {
      const close = r.close === null ? null : Number(r.close);
      const pre = r.preClose === null ? null : Number(r.preClose);
      const cost = r.costPrice === null ? null : Number(r.costPrice);
      return {
        code: r.code,
        name: r.name ?? '',
        industry: r.industry ?? '',
        group: r.grp,
        note: r.note ?? '',
        addedAt: r.addedAt,
        costPrice: cost,
        date: r.date,
        close,
        preClose: pre,
        changePct: close !== null && pre !== null && pre > 0 ? +(((close - pre) / pre) * 100).toFixed(2) : null,
        pnlPct: close !== null && cost !== null && cost > 0 ? +(((close - cost) / cost) * 100).toFixed(2) : null,
        hit: null, // 信号命中断言由渲染层用当前选股结果联查（主进程不持有选股态）
      };
    });
  },

  /** 按 code upsert 自选股（新增或更新分组/备注/成本价） */
  upsertWatch(input: WatchUpsert): { ok: boolean; error?: string | null } {
    const code = (input.code ?? '').trim();
    if (code === '') return { ok: false, error: 'code 不能为空' };
    const d = getDb();
    const grp = (input.group ?? '观察').trim() || '观察';
    const note = (input.note ?? '').trim();
    const cost =
      input.costPrice === null || input.costPrice === undefined
        ? null
        : Number.isFinite(Number(input.costPrice)) && Number(input.costPrice) > 0
          ? Number(input.costPrice)
          : null;
    d.prepare(
      `INSERT INTO watchlist(code, grp, note, cost_price, added_at)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET grp=excluded.grp, note=excluded.note, cost_price=excluded.cost_price`,
    ).run(code, grp, note, cost, new Date().toISOString());
    return { ok: true };
  },

  removeWatch(code: string): { ok: boolean } {
    getDb().prepare('DELETE FROM watchlist WHERE code = ?').run(code);
    return { ok: true };
  },

  hasWatch(code: string): boolean {
    const row = getDb().prepare('SELECT 1 AS x FROM watchlist WHERE code = ?').get(code) as
      | { x: number }
      | undefined;
    return row !== undefined;
  },

  /** 自选股 code 列表（供「仅扫自选池」把范围传给 Worker） */
  watchlistCodes(): string[] {
    return (getDb().prepare('SELECT code FROM watchlist ORDER BY code').all() as { code: string }[]).map(
      (r) => r.code,
    );
  },

  /**
   * 自选池取 K 线：给「仅对自选池选股」用。
   * 只对自选 code 取（每只最近 recentBars 根，升序），空表返回空数组。
   */
  getWatchlistPool(recentBars: number): StockSeries[] {
    const codes = this.watchlistCodes();
    if (codes.length === 0) return [];
    const d = getDb();
    const out: StockSeries[] = [];
    const barStmt = d.prepare(
      `SELECT date,open,high,low,close,volume,amount,preClose
         FROM daily WHERE code=? ORDER BY date DESC LIMIT ?`,
    );
    const metaStmt = d.prepare('SELECT code,name,industry,market FROM stocks WHERE code=?');
    for (const code of codes) {
      const meta = metaStmt.get(code) as StockMeta | undefined;
      if (!meta) continue; // 自选里有库里没行情的票（没回填到）→ 跳过，不塞空 meta 污染信号
      const bars = barStmt.all(code, recentBars) as DailyBar[];
      if (bars.length === 0) continue;
      // DESC 查出来 → 反转成升序（策略要求 bars 升序）
      out.push({ meta, bars: bars.slice().reverse() });
    }
    return out;
  },

  // -------------------------------------------------------------------------
  // 板块 / 行业（M2）
  // -------------------------------------------------------------------------

  /** 全量替换板块列表（刷新时 upsert，删除源里已消失的板块） */
  replaceSectors(sectors: import('./providers/types').SectorItem[]): void {
    const d = getDb();
    const now = new Date().toISOString();
    const up = d.prepare(
      `INSERT INTO sectors(id,name,stock_count,change_pct,amount,leader_code,leader_name,leader_change_pct,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, stock_count=excluded.stock_count,
         change_pct=excluded.change_pct, amount=excluded.amount, leader_code=excluded.leader_code,
         leader_name=excluded.leader_name, leader_change_pct=excluded.leader_change_pct, updated_at=excluded.updated_at`,
    );
    const del = d.prepare('DELETE FROM sectors WHERE id = ?');
    const keep: string[] = [];
    for (const s of sectors) {
      up.run(s.id, s.name, s.stockCount, s.changePct, s.amount, s.leaderCode, s.leaderName, s.leaderChangePct, now);
      keep.push(s.id);
    }
    // 清理源里已消失的板块（否则板块页会一直显示幽灵板块）
    const all = d.prepare('SELECT id FROM sectors').all() as { id: string }[];
    for (const row of all) if (!keep.includes(row.id)) del.run(row.id);
  },

  /** 全量替换某板块成分股；返回写入条数 */
  replaceSectorMembers(sectorId: string, members: import('./providers/types').UniverseItem[]): number {
    const d = getDb();
    d.prepare('DELETE FROM sector_members WHERE sector_id = ?').run(sectorId);
    const ins = d.prepare(
      'INSERT OR REPLACE INTO sector_members(sector_id,code,name) VALUES(?,?,?)',
    );
    let n = 0;
    for (const m of members) {
      ins.run(sectorId, m.code, m.name);
      n++;
    }
    return n;
  },

  /**
   * v0.9.54 真时序落库：每次板块刷新把当日快照按北京交易日写入 sector_daily(source='live')。
   * ★ 这是从今往后积累的真快照，与 derived 回填并存、互不覆盖（主键含 source）。
   *   重复刷新同一天幂等 upsert，不放大样本。
   */
  captureSectorDaily(sectors: import('./providers/types').SectorItem[]): {
    tradeDate: string; rows: number;
  } {
    const d = getDb();
    const snap = d.prepare('SELECT MAX(updated_at) AS t FROM sectors').get() as { t: string };
    const tradeDate = beijingTradingDay(snap.t);
    const createdAt = new Date().toISOString();
    const ins = d.prepare(SQL_UPSERT_SECTOR_DAILY);
    d.transaction(() => {
      for (const s of sectors) {
        ins.run(tradeDate, s.id, 'live', s.changePct, s.amount, s.stockCount, tradeDate, createdAt);
      }
    })();
    return { tradeDate, rows: sectors.length };
  },

  /** v0.9.67 题材列表落库（整表替换，与行业 sectors 隔离） */
  replaceThemes(themes: import('./providers/types').SectorItem[]): void {
    const d = getDb();
    const upsert = d.prepare(
      `INSERT INTO themes(id,name,stock_count,change_pct,amount,leader_code,leader_name,leader_change_pct,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, stock_count=excluded.stock_count,
         change_pct=excluded.change_pct, amount=excluded.amount, leader_code=excluded.leader_code,
         leader_name=excluded.leader_name, leader_change_pct=excluded.leader_change_pct, updated_at=excluded.updated_at`,
    );
    const updatedAt = new Date().toISOString();
    d.transaction(() => {
      for (const t of themes) {
        upsert.run(t.id, t.name, t.stockCount, t.changePct, t.amount, t.leaderCode, t.leaderName, t.leaderChangePct, updatedAt);
      }
    })();
  },

  /** v0.9.67 题材逐日真快照（幂等 upsert，重复刷新同日不灌水） */
  captureThemeDaily(themes: import('./providers/types').SectorItem[]): { tradeDate: string; rows: number } {
    const d = getDb();
    const snap = d.prepare('SELECT MAX(updated_at) AS t FROM themes').get() as { t: string };
    const tradeDate = beijingTradingDay(snap.t);
    const createdAt = new Date().toISOString();
    const ins = d.prepare(
      `INSERT INTO theme_daily(date,theme_id,change_pct,amount,member_count,as_of,created_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(date,theme_id) DO UPDATE SET change_pct=excluded.change_pct, amount=excluded.amount,
         member_count=excluded.member_count, as_of=excluded.as_of`,
    );
    d.transaction(() => {
      for (const t of themes) {
        ins.run(tradeDate, t.id, t.changePct, t.amount, t.stockCount, tradeDate, createdAt);
      }
    })();
    return { tradeDate, rows: themes.length };
  },

  /** v0.9.67 题材历史查询（读模型，字段与 SectorDailyView 对齐，供轮动纯函数复用） */
  listThemeDaily(): SectorDailyView[] {
    return getDb().prepare(
      `SELECT date, theme_id AS sectorId, 'live' AS source, change_pct AS changePct, amount,
              member_count AS memberCount, as_of AS asOf, created_at AS createdAt
         FROM theme_daily ORDER BY date ASC, theme_id ASC`,
    ).all() as SectorDailyView[];
  },

  /** 板块历史查询（供回测上下文与 UI 审计展示） */
  listSectorDaily(opts: { source?: 'derived' | 'live'; from?: string; to?: string; sectorId?: string } = {}): SectorDailyView[] {
    const cond: string[] = [];
    const args: unknown[] = [];
    if (opts.source) { cond.push('source = ?'); args.push(opts.source); }
    if (opts.from) { cond.push('date >= ?'); args.push(opts.from); }
    if (opts.to) { cond.push('date <= ?'); args.push(opts.to); }
    if (opts.sectorId) { cond.push('sector_id = ?'); args.push(opts.sectorId); }
    const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
    return getDb().prepare(
      `SELECT date, sector_id AS sectorId, source, change_pct AS changePct, amount,
              member_count AS memberCount, as_of AS asOf, created_at AS createdAt
         FROM sector_daily ${where} ORDER BY date ASC, sector_id ASC, source ASC`,
    ).all(...args) as SectorDailyView[];
  },

  /** 板块列表（memberCount = 库内有行情的成分数，LEFT JOIN daily 统计） */
  listSectors(sort: 'changePct' | 'amount' = 'changePct'): SectorRow[] {
    const d = getDb();
    const orderBy = sort === 'amount' ? 's.amount DESC' : 's.change_pct DESC';
    const rows = d
      .prepare(
        `SELECT s.id AS id, s.name AS name, s.stock_count AS stockCount, s.change_pct AS changePct,
                s.amount AS amount, s.leader_code AS leaderCode, s.leader_name AS leaderName,
                s.leader_change_pct AS leaderChangePct, s.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM sector_members m
                   WHERE m.sector_id = s.id
                     AND m.code IN (SELECT DISTINCT code FROM daily)) AS memberCount
           FROM sectors s ORDER BY ${orderBy}`,
      )
      .all() as SectorRow[];
    return rows;
  },

  /** 某板块成分股 + 库内最新行情（库外成分 inLibrary=false） */
  listSectorMembers(sectorId: string): (SectorMemberRow & { hit?: boolean | null })[] {
    const d = getDb();
    const rows = d
      .prepare(
        `SELECT m.code AS code, m.name AS name,
                d.close AS close, d.preClose AS preClose,
                (d.code IS NOT NULL) AS inLibrary
           FROM sector_members m
           LEFT JOIN (SELECT code, MAX(date) AS barTo FROM daily GROUP BY code) t ON t.code = m.code
           LEFT JOIN daily d ON d.code = m.code AND d.date = t.barTo
          WHERE m.sector_id = ?
          ORDER BY inLibrary DESC, (d.close / d.preClose - 1) DESC NULLS LAST, m.code`,
      )
      .all(sectorId) as {
      code: string; name: string; close: number | null; preClose: number | null; inLibrary: number;
    }[];
    return rows.map((r) => {
      const close = r.close === null ? null : Number(r.close);
      const pre = r.preClose === null ? null : Number(r.preClose);
      return {
        code: r.code,
        name: r.name,
        inLibrary: Number(r.inLibrary) === 1,
        close,
        changePct: close !== null && pre !== null && pre > 0 ? +(((close - pre) / pre) * 100).toFixed(2) : null,
        hit: null,
      };
    });
  },

  /** 个股所属板块 id（给评分 sector 因子用；一只票可能属多板块，取第一个） */
  sectorIdOfStock(code: string): string | null {
    const row = getDb().prepare('SELECT sector_id FROM sector_members WHERE code = ? LIMIT 1').get(code) as
      | { sector_id: string }
      | undefined;
    return row?.sector_id ?? null;
  },

  getSeries(code: string): StockSeries | null {
    const d = getDb();
    const meta = d
      .prepare('SELECT code,name,industry,market FROM stocks WHERE code=?')
      .get(code) as StockMeta | undefined;
    if (!meta) return null;
    const bars = d
      .prepare('SELECT date,open,high,low,close,volume,amount,preClose FROM daily WHERE code=? ORDER BY date ASC')
      .all(code) as DailyBar[];
    return { meta, bars };
  },

  /**
   * v0.9.42 某交易日的日 K（可限定代码集合），一次查完。
   * 日常流水线每天要对「在途单 + 持仓 + 候选」几十只做判定，逐只 getSeries 会把
   * 5000 行的日表查几十遍；这里一次 IN 查完（分块避开 SQLite 变量上限 999）。
   */
  barsAtDate(date: string, codes?: string[]): Map<string, DailyBar> {
    const d = getDb();
    const out = new Map<string, DailyBar>();
    const cols = 'code,date,open,high,low,close,volume,amount,preClose';
    type Row = DailyBar & { code: string };
    const put = (rows: Row[]): void => {
      for (const r of rows) out.set(r.code, { ...r });
    };
    if (!codes || codes.length === 0) {
      put(d.prepare(`SELECT ${cols} FROM daily WHERE date=?`).all(date) as Row[]);
      return out;
    }
    for (let i = 0; i < codes.length; i += 800) {
      const chunk = codes.slice(i, i + 800);
      const ph = chunk.map(() => '?').join(',');
      put(
        d.prepare(`SELECT ${cols} FROM daily WHERE date=? AND code IN (${ph})`).all(date, ...chunk) as Row[],
      );
    }
    return out;
  },

  /** 活跃标的名称映射（涨跌停幅度判 ST 用，避免逐只查 stocks） */
  namesOf(codes: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!codes.length) return out;
    const d = getDb();
    for (let i = 0; i < codes.length; i += 800) {
      const chunk = codes.slice(i, i + 800);
      const ph = chunk.map(() => '?').join(',');
      const rows = d.prepare(`SELECT code,name FROM stocks WHERE code IN (${ph})`).all(...chunk) as {
        code: string;
        name: string;
      }[];
      for (const r of rows) out.set(r.code, r.name);
    }
    return out;
  },

  // ---- v0.9.28 信号日志（冻结存档 + 事后复盘取数）--------------------------

  /**
   * 幂等冻结：UNIQUE(as_of,source,code,strategy_id) 让重复点按钮只被忽略，不灌水。
   * 逐条累加 run().changes，如实回传 written/skipped，便于 UI 说明「这次没新增」。
   */
  journalInsert(rows: JournalInsertRow[]): { written: number; skipped: number } {
    if (rows.length === 0) return { written: 0, skipped: 0 };
    const d = getDb();
    const stmt = d.prepare(
      `INSERT OR IGNORE INTO signal_journal
         (captured_at, as_of, source, code, name, strategy_id, signal_type, score, price, reason, extra_json, config_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    let written = 0;
    let skipped = 0;
    d.transaction((items: JournalInsertRow[]) => {
      for (const r of items) {
        const res = stmt.run(
          r.capturedAt,
          r.asOf,
          r.source,
          r.code,
          r.name,
          r.strategyId,
          r.signalType,
          r.score,
          r.price,
          r.reason,
          r.extraJson,
          r.configHash ?? '',
        );
        if (res.changes > 0) written += 1;
        else skipped += 1;
      }
    })(rows);
    return { written, skipped };
  },

  /** 全部冻结记录（as_of 降序 → 评分降序）。SQL 别名直接对齐 JournalEntry 字段名 */
  journals(): JournalEntry[] {
    return getDb().prepare(SQL_JOURNALS).all() as JournalEntry[];
  },

  /**
   * v0.9.32 把主进程 db 句柄暴露成 JournalQuery，供「窗口敏感度 Worker 不可用时的
   * 主进程退化路径」复用 strategy/journalFacts.ts 的共享查库编排 —— 与 Worker 同一份 SQL、同一份算法。
   */
  journalQuery(): JournalQuery {
    return asJournalQuery(getDb());
  },

  journalCount(): number {
    const r = getDb().prepare('SELECT COUNT(*) AS n FROM signal_journal').get() as { n: number };
    return r.n;
  },

  /** 清空日志（用户显式二次确认后调用）；返回实际删除条数 */
  journalClear(): number {
    return getDb().prepare('DELETE FROM signal_journal').run().changes;
  },

  // ---- v0.9.39 计算留痕（run_log）-------------------------------------------

  /**
   * 写一条计算留痕。失败只记 warn 不抛：留痕是「可审计」的加分项，
   * 不能因为写日志失败就把一次已经算完的回测整体打死。
   */
  runLogWrite(entry: RunLogInput): number {
    try {
      const r = getDb()
        .prepare(
          `INSERT INTO run_log(kind,created_at,config_hash,config_json,data_version,app_version,strategy_id,summary_json)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          entry.kind,
          entry.createdAt,
          entry.configHash,
          entry.configJson,
          entry.dataVersion,
          entry.appVersion,
          entry.strategyId,
          entry.summaryJson,
        );
      return Number(r.lastInsertRowid) || 0;
    } catch (e) {
      log.warn(`[dataService] run_log 写入失败（不影响本次计算）：${String(e)}`);
      return 0;
    }
  },

  /** 最近的留痕（kind 可选过滤），按时间倒序 */
  runLogs(limit = 50, kind?: RunKind): RunLogRow[] {
    const n = Math.max(1, Math.min(500, Math.floor(limit) || 50));
    const sql = `SELECT id AS id, kind AS kind, created_at AS createdAt, config_hash AS configHash,
                        config_json AS configJson, data_version AS dataVersion, app_version AS appVersion,
                        strategy_id AS strategyId, summary_json AS summaryJson
                   FROM run_log ${kind ? 'WHERE kind=?' : ''}
                  ORDER BY id DESC LIMIT ?`;
    const stmt = getDb().prepare(sql);
    return (kind ? stmt.all(kind, n) : stmt.all(n)) as RunLogRow[];
  },

  /**
   * v0.9.44：一批标的在某交易日的退市口径上下文（无涨跌幅限制 / 是否整理期 / 是否风险名称）。
   *
   * ★ 只对「本次结算与建单涉及的少数几只」调用（每只两条索引查询），不做全市场扫描 ——
   *   全市场扫 5400 只 × 15 根 K 线会让一次日常化多花十几秒，而收益为零。
   * ★ 判定口径与回测、选股层完全一致（都走 strategy/delistGuard）。
   */
  delistContextOf(
    codes: string[],
    tradeDate: string,
    tailDays = 15,
  ): Map<string, PaperDelistContext> {
    const out = new Map<string, PaperDelistContext>();
    const uniq = [...new Set(codes.filter(Boolean))];
    if (!uniq.length) return out;
    const d = getDb();
    // ★ v0.9.45 修复：这里原来是 Math.max(2, …)，会把用户显式传的 tailDays=1 静默改成 2。
    //   与 delistGuard 里同类问题同源（那边已修），本处漏网 —— 「安静地改参数」比报错更危险。
    const tail = Math.max(1, Math.floor(Number(tailDays) || 15));
    const datesStmt = d.prepare('SELECT date FROM daily WHERE code=? ORDER BY date DESC LIMIT ?');
    for (let i = 0; i < uniq.length; i += 500) {
      const chunk = uniq.slice(i, i + 500);
      const ph = chunk.map(() => '?').join(',');
      let rows: { code: string; name: string; outDate: string }[] = [];
      try {
        rows = d
          .prepare(`SELECT code AS code, name AS name, out_date AS outDate FROM stocks WHERE code IN (${ph})`)
          .all(...chunk) as { code: string; name: string; outDate: string }[];
      } catch {
        // 老库没迁移出 out_date → 退回只取名称（不知道就不假设整理期）
        rows = d
          .prepare(`SELECT code AS code, name AS name, '' AS outDate FROM stocks WHERE code IN (${ph})`)
          .all(...chunk) as { code: string; name: string; outDate: string }[];
      }
      for (const r of rows) {
        const ds = (datesStmt.all(r.code, tail + 1) as { date: string }[])
          .map((x) => x.date)
          .reverse();
        const win = resolveDelistWindow(ds, r.outDate, tail);
        out.set(r.code, {
          name: r.name,
          outDate: String(r.outDate ?? ''),
          inWindow: win ? win.dates.includes(tradeDate) : false,
          noPriceLimit: win ? win.firstDay === tradeDate : false,
          firstDay: win?.firstDay ?? '',
          riskName: isRiskName(r.name),
          basis: win?.basis ?? '数据不足或退市日未知 → 不宣称整理期',
        });
      }
    }
    return out;
  },

  /**
   * v0.9.45：一批标的在**某交易日之前**（不含当日）的最近 N 根 K 线。
   *
   * 用途：算「上一交易日的连续跌停天数」与「上一交易日的 σ」—— 这两样都必须在
   * 开盘前就已知道，用当日收盘去算再回头决定当日能不能卖，是未来函数。
   *
   * ★ 只给结算涉及的少数几只调用（每只一条索引查询）；全市场扫描另有流式入口。
   */
  barsBefore(codes: string[], beforeDate: string, n = 25): Map<string, DailyBar[]> {
    const out = new Map<string, DailyBar[]>();
    const uniq = [...new Set(codes.filter(Boolean))];
    const d = getDb();
    const want = Math.max(2, Math.floor(Number(n) || 25));
    const stmt = d.prepare(
      `SELECT date,open,high,low,close,volume,amount,preClose
         FROM daily WHERE code=? AND date < ? ORDER BY date DESC LIMIT ?`,
    );
    for (const code of uniq) {
      const rows = stmt.all(code, beforeDate, want) as DailyBar[];
      if (rows.length) out.set(code, rows.reverse());
    }
    return out;
  },

  // ---- v0.9.45 财报事实（时点口径，见 shared/types/financial.ts）------------

  /** 批量写入/更新财报行（同 code+report_date 覆盖）。返回受影响行数 */
  financialUpsert(rows: FinancialRow[]): number {
    if (!rows.length) return 0;
    const d = getDb();
    const stmt = d.prepare(
      `INSERT INTO financial(code,report_date,notice_date,report_type,net_profit,parent_equity,revenue,eps,source,fetched_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(code,report_date) DO UPDATE SET
         notice_date=excluded.notice_date,
         report_type=excluded.report_type,
         -- 只补不覆盖空值：某次拉取缺利润但另一次有，不能把已有的好数据冲成 NULL
         net_profit=COALESCE(excluded.net_profit, financial.net_profit),
         parent_equity=COALESCE(excluded.parent_equity, financial.parent_equity),
         revenue=COALESCE(excluded.revenue, financial.revenue),
         eps=COALESCE(excluded.eps, financial.eps),
         source=excluded.source,
         fetched_at=excluded.fetched_at`,
    );
    let n = 0;
    d.transaction((): void => {
      for (const r of rows) {
        const change = stmt.run(
          r.code,
          r.reportDate,
          r.noticeDate ?? '',
          r.reportType ?? 'UNKNOWN',
          r.netProfit,
          r.parentEquity,
          r.revenue,
          r.eps,
          r.source ?? 'eastmoney',
          r.fetchedAt ?? new Date().toISOString(),
        );
        n += Number(change.changes) || 0;
      }
    })();
    return n;
  },

  /**
   * 取财报行。`codes` 为空 = 全量（选股层要一次性载入内存做时点判定）。
   * ★ 按 code, notice_date 升序返回，调用方可以顺序扫描而不必再排序。
   */
  financialRows(codes?: string[] | null): FinancialRow[] {
    const d = getDb();
    const map = (rows: FinRaw[]): FinancialRow[] =>
      rows.map((r) => ({
        code: r.code,
        reportDate: r.reportDate,
        noticeDate: r.noticeDate ?? '',
        reportType: (r.reportType ?? 'UNKNOWN') as FinancialRow['reportType'],
        netProfit: r.netProfit,
        parentEquity: r.parentEquity,
        revenue: r.revenue,
        eps: r.eps,
        source: r.source ?? '',
        fetchedAt: r.fetchedAt ?? '',
      }));
    const sql = `SELECT code AS code, report_date AS reportDate, notice_date AS noticeDate,
                        report_type AS reportType, net_profit AS netProfit, parent_equity AS parentEquity,
                        revenue AS revenue, eps AS eps, source AS source, fetched_at AS fetchedAt
                   FROM financial`;
    if (!codes || codes.length === 0) {
      return map(d.prepare(`${sql} ORDER BY code ASC, notice_date ASC`).all() as FinRaw[]);
    }
    const out: FinancialRow[] = [];
    const uniq = [...new Set(codes.filter(Boolean))];
    for (let i = 0; i < uniq.length; i += 800) {
      const chunk = uniq.slice(i, i + 800);
      const ph = chunk.map(() => '?').join(',');
      out.push(
        ...map(
          d.prepare(`${sql} WHERE code IN (${ph}) ORDER BY code ASC, notice_date ASC`).all(...chunk) as FinRaw[],
        ),
      );
    }
    return out;
  },

  /**
   * 宽基指数收盘序列（v0.9.68，顶层择时门禁用）。
   * 严格 date <= asOf；缺数据返回空数组，由消费侧 fail-closed，不猜点位。
   */
  indexCloses(indexCode: string, asOf?: string): Array<{ date: string; close: number }> {
    const d = getDb();
    const rows = asOf
      ? d.prepare(
        'SELECT date, close FROM index_daily WHERE index_code=? AND date<=? ORDER BY date ASC',
      ).all(indexCode, asOf)
      : d.prepare(
        'SELECT date, close FROM index_daily WHERE index_code=? ORDER BY date ASC',
      ).all(indexCode);
    return (rows as Array<{ date: string; close: number }>)
      .filter((r) => r && typeof r.date === 'string' && Number.isFinite(r.close));
  },

  /** 财报覆盖度（UI 如实展示「够不够判」，避免把「没数据」读成「没问题」） */
  financialCoverage(): {
    rows: number;
    codes: number;
    latestNotice: string;
    earliestReport: string;
    universe: number;
    coverage: number;
    note: string;
  } {
    const d = getDb();
    const agg = d
      .prepare(
        `SELECT COUNT(*) AS rows, COUNT(DISTINCT code) AS codes,
                COALESCE(MAX(notice_date),'') AS latestNotice,
                COALESCE(MIN(report_date),'') AS earliestReport
           FROM financial`,
      )
      .get() as { rows: number; codes: number; latestNotice: string; earliestReport: string };
    let universe = 0;
    let inPool = 0;
    try {
      universe = Number((d.prepare('SELECT COUNT(*) AS c FROM stocks').get() as { c: number }).c) || 0;
      // ★ 东财「全市场」报表含 B 股（sz.900xxx）、老三板（bj.400xxx）等**不在选股池**的代码：
      //   实测 14002 个 code 里只有 5437 个能对上 stocks。直接用「财报表 distinct code / stocks 数」
      //   会算出 251% 的荒谬覆盖度。这里分子只数「池内且有财报」的代码，非池代码另行如实披露。
      inPool = Number((d.prepare(
        `SELECT COUNT(DISTINCT f.code) AS c FROM financial f
          WHERE EXISTS (SELECT 1 FROM stocks s WHERE s.code = f.code)`,
      ).get() as { c: number }).c) || 0;
    } catch {
      universe = 0;
    }
    const rows = Number(agg?.rows) || 0;
    const allCodes = Number(agg?.codes) || 0;
    const codes = universe > 0 ? inPool : allCodes;
    const coverage = universe > 0 ? codes / universe : 0;
    const offPool = Math.max(0, allCodes - inPool);
    return {
      rows,
      codes,
      latestNotice: agg?.latestNotice ?? '',
      earliestReport: agg?.earliestReport ?? '',
      universe,
      coverage,
      note: rows === 0
        ? '库内没有财报数据 —— 连亏两年 / 净资产为负两条口径**无法判定**，选股不会因此排除任何标的（这不等于它们没有问题）'
        : `选股池覆盖 ${codes}/${universe} 只（${(coverage * 100).toFixed(1)}%），最新公告日 ${agg?.latestNotice || '—'}；`
          + `另有 ${offPool} 个非池代码（B 股 / 老三板等，不计入覆盖度）。`
          + '未覆盖的标的判为「不知道」，不排除但会计数',
    };
  },

  /** 清空财报（重新拉取前用） */
  financialClear(): void {
    getDb().exec('DELETE FROM financial');
  },

  // ---- v0.9.45 实盘对账（broker_fills）--------------------------------------

  /** 批量写入券商成交流水（唯一键去重，重复导入不会灌水）。返回新增行数 */
  brokerFillUpsertMany(rows: BrokerFillInput[]): number {
    if (!rows.length) return 0;
    const d = getDb();
    const stmt = d.prepare(
      `INSERT INTO broker_fills(trade_date,code,name,side,qty,price,fee,broker_order_id,raw,imported_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(trade_date,code,side,qty,price,broker_order_id) DO NOTHING`,
    );
    const at = new Date().toISOString();
    let n = 0;
    d.transaction((): void => {
      for (const r of rows) {
        const c = stmt.run(
          r.tradeDate,
          r.code,
          r.name ?? '',
          r.side,
          r.qty,
          r.price,
          Number(r.fee) || 0,
          r.brokerOrderId ?? '',
          r.raw ?? '',
          at,
        );
        n += Number(c.changes) || 0;
      }
    })();
    return n;
  },

  brokerFills(): BrokerFillRow[] {
    return getDb()
      .prepare(
        `SELECT id AS id, trade_date AS tradeDate, code AS code, name AS name, side AS side,
                qty AS qty, price AS price, fee AS fee, broker_order_id AS brokerOrderId, imported_at AS importedAt
           FROM broker_fills ORDER BY trade_date ASC, code ASC, id ASC`,
      )
      .all() as BrokerFillRow[];
  },

  brokerFillClear(): void {
    getDb().exec('DELETE FROM broker_fills');
  },

  /** 按指纹取一条快照原文（回放某次结果时用） */
  runLogByHash(hash: string): RunLogRow | null {
    const row = getDb()
      .prepare(
        `SELECT id AS id, kind AS kind, created_at AS createdAt, config_hash AS configHash,
                config_json AS configJson, data_version AS dataVersion, app_version AS appVersion,
                strategy_id AS strategyId, summary_json AS summaryJson
           FROM run_log WHERE config_hash=? ORDER BY id DESC LIMIT 1`,
      )
      .get(hash) as RunLogRow | undefined;
    return row ?? null;
  },

  /**
   * 探针缓存查询（v0.9.43）：按「配置指纹 + 数据版本 + 软件版本」三键，
   * 取同一组输入下最近一条**成功**的就绪探针留痕。
   *
   * ★ 为什么三键都要比：
   *   config_hash 已含「策略参数 + 数据版本 + 选择模式」，但它**不含 appVersion** ——
   *   回测引擎的行为会随版本变（成交建模、费用口径、排序键都改过），
   *   拿旧版本的探针结论给新版本背书，等于用上个月的体检报告证明今天健康。
   * ★ 为什么查 kind='readinessProbe' 而不是 LIKE '%probe%'：
   *   字符串匹配会把 summary 里任何含 probe 字样的记录误当命中，且索引失效。
   * ★ 失败不留痕 → 查不到 → 不会误命中。这条链是「缓存不说谎」的根基。
   */
  probeCacheFind(input: { configHash: string; dataVersion: string; appVersion: string }): RunLogRow | null {
    if (!input.configHash) return null;
    try {
      const row = getDb()
        .prepare(
          `SELECT id AS id, kind AS kind, created_at AS createdAt, config_hash AS configHash,
                  config_json AS configJson, data_version AS dataVersion, app_version AS appVersion,
                  strategy_id AS strategyId, summary_json AS summaryJson
             FROM run_log
            WHERE kind='readinessProbe' AND config_hash=? AND data_version=? AND app_version=?
            ORDER BY id DESC LIMIT 1`,
        )
        .get(input.configHash, input.dataVersion, input.appVersion) as RunLogRow | undefined;
      return row ?? null;
    } catch (e) {
      log.warn(`[dataService] 探针缓存查询失败（按未命中处理）：${String(e)}`);
      return null;
    }
  },

  // ---- v0.9.39 模拟台账（paper，不连券商）----------------------------------

  /** 建单：订单行 + submit 事件同一事务写入（保证「有单必有流水」） */
  orderCreate(input: {
    code: string;
    name: string;
    side: OrderSide;
    status: OrderStatus;
    orderQty: number;
    filledQty: number;
    avgFillPrice: number | null;
    limitPrice: number | null;
    source: OrderSource;
    note: string;
    at: string;
    /** v0.9.42 幂等键；为空表示不参与去重（手工建单） */
    clientId?: string;
  }): number {
    const d = getDb();
    const tx = d.transaction((): number => {
      const r = d
        .prepare(
          `INSERT INTO orders(code,name,side,status,order_qty,filled_qty,avg_fill_price,limit_price,source,note,mode,client_id,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,'paper',?,?,?)`,
        )
        .run(
          input.code,
          input.name,
          input.side,
          input.status,
          input.orderQty,
          input.filledQty,
          input.avgFillPrice,
          input.limitPrice,
          input.source,
          input.note,
          input.clientId ?? '',
          input.at,
          input.at,
        );
      const id = Number(r.lastInsertRowid) || 0;
      d.prepare('INSERT INTO order_events(order_id,type,at,qty,price,reason) VALUES (?,?,?,?,?,?)').run(
        id,
        'submit',
        input.at,
        input.filledQty > 0 ? input.filledQty : 0,
        input.filledQty > 0 ? input.avgFillPrice : null,
        '建单',
      );
      if (input.filledQty > 0) {
        d.prepare('INSERT INTO order_events(order_id,type,at,qty,price,reason) VALUES (?,?,?,?,?,?)').run(
          id,
          input.filledQty >= input.orderQty ? 'fill' : 'partialFill',
          input.at,
          input.filledQty,
          input.avgFillPrice,
          '建单即成交（事后补录）',
        );
      }
      return id;
    });
    return tx();
  },

  /** 订单当前态（新→旧） */
  orders(): OrderRecord[] {
    const rows = getDb()
      .prepare(
        `SELECT id AS id, code AS code, name AS name, side AS side, status AS status,
                order_qty AS orderQty, filled_qty AS filledQty, avg_fill_price AS avgFillPrice,
                limit_price AS limitPrice, source AS source, note AS note, mode AS mode,
                client_id AS clientId,
                created_at AS createdAt, updated_at AS updatedAt
           FROM orders ORDER BY id DESC`,
      )
      .all() as OrderRecord[];
    return rows;
  },

  orderById(id: number): OrderRecord | null {
    const row = getDb()
      .prepare(
        `SELECT id AS id, code AS code, name AS name, side AS side, status AS status,
                order_qty AS orderQty, filled_qty AS filledQty, avg_fill_price AS avgFillPrice,
                limit_price AS limitPrice, source AS source, note AS note, mode AS mode,
                client_id AS clientId,
                created_at AS createdAt, updated_at AS updatedAt
           FROM orders WHERE id=?`,
      )
      .get(id) as OrderRecord | undefined;
    return row ?? null;
  },

  /** 事件流水（可按订单过滤），按 id 升序 = 发生顺序 */
  orderEvents(orderId?: number): OrderEvent[] {
    const sql = `SELECT id AS id, order_id AS orderId, type AS type, at AS at,
                        qty AS qty, price AS price, reason AS reason, fee AS fee,
                        COALESCE(source,'paper') AS source
                   FROM order_events ${orderId === undefined ? '' : 'WHERE order_id=?'} ORDER BY id ASC`;
    const stmt = getDb().prepare(sql);
    return (orderId === undefined ? stmt.all() : stmt.all(orderId)) as OrderEvent[];
  },

  /** 按幂等键查订单（v0.9.42）：同一 clientId 已存在时流水线直接复用，不重复建单 */
  orderByClientId(clientId: string): OrderRecord | null {
    const key = String(clientId ?? '');
    if (!key) return null;
    const row = getDb()
      .prepare(
        `SELECT id AS id, code AS code, name AS name, side AS side, status AS status,
                order_qty AS orderQty, filled_qty AS filledQty, avg_fill_price AS avgFillPrice,
                limit_price AS limitPrice, source AS source, note AS note, mode AS mode,
                client_id AS clientId, created_at AS createdAt, updated_at AS updatedAt
           FROM orders WHERE client_id=? LIMIT 1`,
      )
      .get(key) as OrderRecord | undefined;
    return row ?? null;
  },

  /** 某交易日之前（含当日）仍处于在途状态的订单 —— 每日流水线第一件事就是把它们结算掉 */
  orderOpenBefore(tradeDate: string): OrderRecord[] {
    const rows = getDb()
      .prepare(
        `SELECT id AS id, code AS code, name AS name, side AS side, status AS status,
                order_qty AS orderQty, filled_qty AS filledQty, avg_fill_price AS avgFillPrice,
                limit_price AS limitPrice, source AS source, note AS note, mode AS mode,
                client_id AS clientId, created_at AS createdAt, updated_at AS updatedAt
           FROM orders
          WHERE status IN ('submitted','accepted','partiallyFilled')
            AND substr(created_at,1,10) < ?
          ORDER BY id ASC`,
      )
      .all(tradeDate) as OrderRecord[];
    return rows;
  },

  /**
   * 推进订单：事件 + 状态投影同一事务。
   * 状态机判定在服务层做（orderMachine.applyEvent），这里只负责原子落库。
   */
  orderAdvanceTx(input: {
    orderId: number;
    type: OrderEventType;
    at: string;
    qty: number;
    price: number | null;
    reason: string;
    status: OrderStatus;
    filledQty: number;
    avgFillPrice: number | null;
    /** v0.9.42 本笔费用（仅成交事件非 0），进现金用 */
    fee?: number;
    /**
     * v0.9.45 事件来源：`paper`（本机模拟）/ `broker`（券商流水映射回来）/ `manual`（手工推进）。
     * 只为留痕可溯，不影响状态机。
     */
    source?: 'paper' | 'broker' | 'manual';
  }): void {
    const d = getDb();
    d.transaction((): void => {
      d.prepare(
        'INSERT INTO order_events(order_id,type,at,qty,price,reason,fee,source) VALUES (?,?,?,?,?,?,?,?)',
      ).run(
        input.orderId,
        input.type,
        input.at,
        input.qty,
        input.price,
        input.reason,
        Number(input.fee) || 0,
        input.source ?? 'paper',
      );
      d.prepare('UPDATE orders SET status=?, filled_qty=?, avg_fill_price=?, updated_at=? WHERE id=?').run(
        input.status,
        input.filledQty,
        input.avgFillPrice,
        input.at,
        input.orderId,
      );
    })();
  },

  orderDelete(id: number): boolean {
    const d = getDb();
    return d.transaction((): boolean => {
      d.prepare('DELETE FROM order_events WHERE order_id=?').run(id);
      return d.prepare('DELETE FROM orders WHERE id=?').run(id).changes > 0;
    })();
  },

  // ---- v0.9.42 动态测试日常化（paper_run / paper_equity）--------------------

  /**
   * 该交易日是否已经跑过流水线（幂等第一道闸）。
   * 返回既有记录；不存在返回 null。
   */
  paperRunGet(tradeDate: string, phase = 'close'): PaperRunRow | null {
    const row = getDb()
      .prepare(`${PAPER_RUN_SELECT} WHERE trade_date=? AND phase=?`)
      .get(tradeDate, phase) as PaperRunRaw | undefined;
    return row ? mapPaperRun(row) : null;
  },

  /**
   * 抢占该交易日的运行权（幂等第二道闸，靠 UNIQUE(trade_date,phase)）。
   * 返回 true = 抢到了；false = 已存在（并发/重复触发），调用方应直接返回既有结果。
   * ★ 先插一条 running 记录再干活，是为了让「跑到一半崩了」也留下痕迹，
   *   而不是等到最后才写一行 —— 那样崩溃就等于什么都没发生，事后无法判断那天跑没跑。
   */
  paperRunBegin(input: { tradeDate: string; phase?: string; startedAt: string }): boolean {
    try {
      getDb()
        .prepare(
          `INSERT INTO paper_run(trade_date,phase,started_at,status) VALUES (?,?,?,'running')`,
        )
        .run(input.tradeDate, input.phase ?? 'close', input.startedAt);
      return true;
    } catch {
      // UNIQUE 冲突 = 已经有人在跑（或已跑完）
      return false;
    }
  },

  /** 收尾：把这次运行的统计与 blockers 写回 */
  paperRunFinish(input: {
    tradeDate: string;
    phase?: string;
    finishedAt: string;
    status: PaperRunRow['status'];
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
  }): void {
    getDb()
      .prepare(
        `UPDATE paper_run SET finished_at=?, status=?, settled=?, filled=?, cancelled=?, exits=?,
                placed=?, rejected=?, equity=?, cash=?, position_value=?, day_pnl=?,
                blockers_json=?, detail_json=?
          WHERE trade_date=? AND phase=?`,
      )
      .run(
        input.finishedAt,
        input.status,
        input.settled,
        input.filled,
        input.cancelled,
        input.exits,
        input.placed,
        input.rejected,
        input.equity,
        input.cash,
        input.positionValue,
        input.dayPnl,
        JSON.stringify(input.blockers ?? []),
        JSON.stringify(input.detail ?? {}),
        input.tradeDate,
        input.phase ?? 'close',
      );
  },

  /** 删掉某日的运行记录（仅用于「僵尸运行」接管：上次跑到一半进程没了） */
  paperRunDelete(tradeDate: string, phase = 'close'): boolean {
    return getDb().prepare('DELETE FROM paper_run WHERE trade_date=? AND phase=?').run(tradeDate, phase).changes > 0;
  },

  /** 最近若干次运行（新→旧） */
  paperRuns(limit = 60): PaperRunRow[] {
    const n = Math.max(1, Math.min(500, Math.floor(limit) || 60));
    const rows = getDb()
      .prepare(`${PAPER_RUN_SELECT} ORDER BY trade_date DESC, id DESC LIMIT ?`)
      .all(n) as PaperRunRaw[];
    return rows.map(mapPaperRun);
  },

  /** 写当日收盘权益快照（同一交易日覆盖写：重跑补数据后净值应以最新为准） */
  paperEquityWrite(row: {
    tradeDate: string;
    cash: number;
    positionValue: number;
    equity: number;
    dayPnl: number;
    cumPnl: number;
    positionsCount: number;
    note: string;
    createdAt: string;
  }): void {
    getDb()
      .prepare(
        `INSERT INTO paper_equity(trade_date,cash,position_value,equity,day_pnl,cum_pnl,positions_count,note,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(trade_date) DO UPDATE SET
           cash=excluded.cash, position_value=excluded.position_value, equity=excluded.equity,
           day_pnl=excluded.day_pnl, cum_pnl=excluded.cum_pnl,
           positions_count=excluded.positions_count, note=excluded.note, created_at=excluded.created_at`,
      )
      .run(
        row.tradeDate,
        row.cash,
        row.positionValue,
        row.equity,
        row.dayPnl,
        row.cumPnl,
        row.positionsCount,
        row.note,
        row.createdAt,
      );
  },

  /** 权益曲线（升序，便于直接画图）；limit 取最近 N 条 */
  paperEquitySeries(limit = 250): PaperEquityRow[] {
    const n = Math.max(1, Math.min(2000, Math.floor(limit) || 250));
    const rows = getDb()
      .prepare(
        `SELECT trade_date AS tradeDate, cash, position_value AS positionValue, equity,
                day_pnl AS dayPnl, cum_pnl AS cumPnl, positions_count AS positionsCount,
                note, created_at AS createdAt
           FROM paper_equity ORDER BY trade_date DESC LIMIT ?`,
      )
      .all(n) as PaperEquityRow[];
    return rows.reverse();
  },

  paperEquityGet(tradeDate: string): PaperEquityRow | null {
    const row = getDb()
      .prepare(
        `SELECT trade_date AS tradeDate, cash, position_value AS positionValue, equity,
                day_pnl AS dayPnl, cum_pnl AS cumPnl, positions_count AS positionsCount,
                note, created_at AS createdAt
           FROM paper_equity WHERE trade_date=?`,
      )
      .get(tradeDate) as PaperEquityRow | undefined;
    return row ?? null;
  },

  /**
   * 重置整个模拟盘：清空 orders / order_events / paper_run / paper_equity。
   * ★ 这是破坏性操作，服务层要求显式 confirm 字符串（不只靠 UI 拦）。
   * 清空后账户回到初始资金，净值曲线从零开始 —— 半清不清才会让人误判。
   */
  paperReset(confirm: string): { ok: boolean; deletedOrders: number; error: string | null } {
    if (confirm !== 'RESET') return { ok: false, deletedOrders: 0, error: '未提供确认口令，拒绝清空' };
    const d = getDb();
    return d.transaction((): { ok: boolean; deletedOrders: number; error: string | null } => {
      const n = d.prepare('DELETE FROM orders').run().changes;
      d.prepare('DELETE FROM order_events').run();
      d.prepare('DELETE FROM paper_run').run();
      d.prepare('DELETE FROM paper_equity').run();
      return { ok: true, deletedOrders: n, error: null };
    })();
  },

  /** 全市场交易日历（升序、去重）。GROUP BY date 走 idx_daily_date，服务层缓存复用 */
  tradingDays(): string[] {
    const rows = getDb().prepare(SQL_TRADING_DAYS).all() as { date: string }[];
    return rows.map((r) => r.date);
  },
  /** 把用户填的任意日期钉到「≤该日的最大真实交易日」；空库返回 null */
  tradingDayAtOrBefore(date: string): string | null {
    const r = getDb()
      .prepare('SELECT date FROM daily WHERE date<=? ORDER BY date DESC LIMIT 1')
      .get(date) as { date: string } | undefined;
    return r?.date ?? null;
  },

  /** 收益起点：库内 ≤asOf 的最后一根收盘（停牌/非交易日自动容错） */
  journalBasePrice(code: string, asOf: string): number | null {
    const r = getDb().prepare(SQL_BASE_PRICE).get(code, asOf) as { close: number } | undefined;
    return r && Number.isFinite(r.close) && r.close > 0 ? r.close : null;
  },

  /** 收益终点：窗口 (asOf, endDate] 内该股最后一根收盘（停牌取窗口内最后一根） */
  journalEndPrice(code: string, asOf: string, endDate: string): number | null {
    const r = getDb().prepare(SQL_END_PRICE).get(code, asOf, endDate) as
      | { close: number }
      | undefined;
    return r && Number.isFinite(r.close) && r.close > 0 ? r.close : null;
  },

  /**
   * 同期全市场等权收益：逐只取 asOf 收盘 → 窗口内最后一根收盘，等权平均。
   * 用 CTE 先算每只的终点日，再用 PK(code,date) 精确 join 起止两根，
   * 避免「JOIN daily b ON code」把 388 万行全展开；与个股口径完全对齐（同一终点交易日）。
   */
  journalBenchmark(asOf: string, endDate: string): number | null {
    const r = getDb().prepare(SQL_BENCHMARK).get(asOf, endDate, asOf) as
      | { r: number | null }
      | undefined;
    return r && r.r !== null && Number.isFinite(r.r) ? r.r : null;
  },
};

// ---------------------------------------------------------------------------
// Python 桥接：baostock 仅在 Python 可用时启用
//
// ⚠️ 两条血泪教训（2026-10-01 实测）：
// 1) **不能用裸命令 `python` 判断是否装了 baostock**。本机 PATH 里第一个 python
//    往往是没装 baostock 的解释器（WorkBuddy 受管 Python / msys64），
//    而用户 `pip install baostock` 装的是另一个（如 D:\python310）。
//    只测裸命令 → 误判「未安装」→ 静默回退 mock，用户以为全量回填失败。
// 2) **必须用异步 exec，不能用 spawnSync**。同步版本在受限环境会直接
//    `spawnSync cmd.exe EBUSY`，导致所有探测静默失败。异步 exec 稳定可用。
// ---------------------------------------------------------------------------

/** 执行命令，返回 { ok, stdout }。
 * ⚠️ ok 必须依据**退出码**判定，不能用「输出是否为空」——
 * 解释器不存在/import 失败时 stdout 同样为空，会被误判为成功（曾导致
 * 明明没装 baostock 的 anaconda 被当成可用解释器）。
 */
function execCapture(
  cmd: string,
  timeoutMs = 6000,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    try {
      exec(
        cmd,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            stdout: `${stdout ?? ''}${stderr ?? ''}`,
          });
        },
      );
    } catch {
      resolve({ ok: false, stdout: '' });
    }
  });
}

/**
 * 一次 -c 同时拿 sys.executable / 版本 / 三个依赖的有无与版本。
 * 不用 `import baostock` 的退出码猜：异常、编码、路径带空格都能被结构化结果如实带回。
 */
const PY_PROBE_SCRIPT = [
  'import sys, json',
  'mods = {}',
  'for n in ("pandas", "baostock", "akshare"):',
  '    try:',
  '        m = __import__(n)',
  '        mods[n] = {"installed": True, "version": getattr(m, "__version__", None)}',
  '    except Exception:',
  '        mods[n] = {"installed": False, "version": None}',
  'print("QUANTPILOT_PYPROBE=" + json.dumps({',
  '    "executable": sys.executable,',
  '    "version": ".".join(str(x) for x in sys.version_info[:3]),',
  '    "modules": mods,',
  '}))',
].join('\n');

const PY_PROBE_MARKER = 'QUANTPILOT_PYPROBE=';
const PY_MODULES: PythonModuleName[] = ['pandas', 'baostock', 'akshare'];

/** 一个候选解释器：command + prefix 支持 `py -3` 这种带参数的启动方式 */
interface PythonCandidate {
  command: string;
  /** 命令前缀，如 `py -3` 的 ['-3'] */
  prefix: string[];
  source: 'configured' | 'env' | 'auto';
  /** 展示/诊断用的完整命令 */
  label: string;
}

interface PythonProbe {
  executable: string;
  version: string | null;
  modules: Record<PythonModuleName, { installed: boolean; version: string | null }>;
}

type ProbeOutcome = { ok: true; result: PythonProbe } | { ok: false; error: string };

/**
 * 生成候选解释器（按优先级）：
 * 设置页保存的路径 → QUANTPILOT_PYTHON → 注册表/where/常见安装位置 → py -3 / python3 最后兜底。
 */
async function pythonCandidates(): Promise<PythonCandidate[]> {
  const out: PythonCandidate[] = [];
  const seen = new Set<string>();
  const push = (command: string, source: PythonCandidate['source'], prefix: string[] = []): void => {
    const trimmed = command.trim();
    const label = [trimmed, ...prefix].join(' ');
    if (!trimmed || seen.has(label.toLowerCase())) return;
    seen.add(label.toLowerCase());
    out.push({ command: trimmed, prefix, source, label });
  };

  // 1) 用户在设置页保存的解释器路径（最高优先级）
  push(getPythonPath() ?? '', 'configured');

  // 2) 环境变量兜底
  push(process.env.QUANTPILOT_PYTHON ?? '', 'env');

  // 3) py launcher 注册表：列出所有已注册版本（绕开 PATH 顺序）
  const pyList = await execCapture('py -0p');
  for (const line of pyList.stdout.split(/\r?\n/)) {
    const m = line.match(/([A-Za-z]:\\[^\s]+python\.exe)/i);
    if (m) push(m[1], 'auto');
  }

  // 4) where 枚举 PATH 中全部 python（含被遮蔽的）
  for (const name of ['python.exe', 'python3.exe']) {
    const w = await execCapture(`where ${name}`);
    for (const line of w.stdout.split(/\r?\n/)) {
      const t = line.trim();
      if (t && /python[\d.]*\.exe$/i.test(t)) push(t, 'auto');
    }
  }

  // 5) 常见安装位置兜底
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  const localApp = process.env.LOCALAPPDATA ?? '';
  const progFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  for (const base of [
    'C:\\python313', 'C:\\python312', 'C:\\python311', 'C:\\python310',
    'D:\\python313', 'D:\\python312', 'D:\\python311', 'D:\\python310',
    'E:\\python313', 'E:\\python312', 'E:\\python311', 'E:\\python310',
    'C:\\Python313', 'C:\\Python312', 'C:\\Python311', 'C:\\Python310',
    'D:\\anaconda3', 'C:\\anaconda3', 'D:\\miniconda3', 'C:\\miniconda3',
    path.join(progFiles, 'Python313'), path.join(progFiles, 'Python312'),
    path.join(progFiles, 'Python311'), path.join(progFiles, 'Python310'),
    path.join(home, 'anaconda3'), path.join(home, 'miniconda3'),
    path.join(localApp, 'Programs', 'Python', 'Python313'),
    path.join(localApp, 'Programs', 'Python', 'Python312'),
    path.join(localApp, 'Programs', 'Python', 'Python311'),
    path.join(localApp, 'Programs', 'Python', 'Python310'),
  ].filter(Boolean)) {
    push(path.join(base, 'python.exe'), 'auto');
  }

  // 6) 最后兜底：py -3 / python3 / python（命令名，由 -c 回报真实 sys.executable）
  push('py', 'auto', ['-3']);
  push('python3', 'auto');
  push('python', 'auto');

  return out;
}

/** 真实执行 `<interpreter> -c <PY_PROBE_SCRIPT>`；失败原因原样回传，不静默吞掉 */
function runPythonProbe(candidate: PythonCandidate): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    execFile(
      candidate.command,
      [...candidate.prefix, '-c', PY_PROBE_SCRIPT],
      { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const text = String(stdout ?? '');
        const at = text.indexOf(PY_PROBE_MARKER);
        if (at < 0) {
          const detail = String(stderr ?? '').trim() || err?.message?.trim() || '无输出';
          resolve({ ok: false, error: `未返回结构化探测结果（${detail.slice(0, 200)}）` });
          return;
        }
        try {
          const raw = JSON.parse(text.slice(at + PY_PROBE_MARKER.length).split(/\r?\n/)[0]) as {
            executable?: unknown;
            version?: unknown;
            modules?: unknown;
          };
          const parsed = raw.modules as
            | Record<string, { installed?: unknown; version?: unknown }>
            | undefined;
          const modules = {} as PythonProbe['modules'];
          for (const name of PY_MODULES) {
            const entry = parsed?.[name];
            modules[name] = {
              installed: entry?.installed === true,
              version: typeof entry?.version === 'string' ? entry.version : null,
            };
          }
          resolve({
            ok: true,
            result: {
              executable: typeof raw.executable === 'string' && raw.executable
                ? raw.executable
                : candidate.command,
              version: typeof raw.version === 'string' ? raw.version : null,
              modules,
            },
          });
        } catch (e) {
          resolve({ ok: false, error: `探测结果解析失败：${String(e)}` });
        }
      },
    );
  });
}

/** 命令带空格时加引号，供 UI 直接复制安装命令 */
function pythonCommandFor(displayPath: string | null): string {
  if (!displayPath) return 'python';
  return /\s/.test(displayPath) ? `"${displayPath}"` : displayPath;
}

/** 构造三个依赖的状态；缺失项都带可执行安装命令（akshare 用于成交额补全） */
function moduleStatuses(probe: PythonProbe | null, displayPath: string | null): PythonModuleStatus[] {
  return PY_MODULES.map((name) => {
    const installed = probe?.modules[name]?.installed === true;
    return {
      name,
      installed,
      version: probe?.modules[name]?.version ?? null,
      installCommand: installed ? null : `${pythonCommandFor(displayPath)} -m pip install ${name}`,
    };
  });
}

/** 对所有候选真实执行 -c 探测，返回完整结构化结果（设置页「检测环境」用） */
async function probeAll(): Promise<PythonDetectResult> {
  const candidates = await pythonCandidates();
  const tried: string[] = [];
  const errors: string[] = [];
  let firstOk: { candidate: PythonCandidate; result: PythonProbe } | null = null;
  let configuredOk: { candidate: PythonCandidate; result: PythonProbe } | null = null;
  let baostockExe: string | null = null;

  log.info(`[dataService] 真实执行 -c 探测 ${candidates.length} 个 Python 候选解释器…`);
  for (const candidate of candidates) {
    tried.push(candidate.label);
    const outcome = await runPythonProbe(candidate);
    if (!outcome.ok) {
      errors.push(`${candidate.label}：${outcome.error}`);
      continue;
    }
    const hit = { candidate, result: outcome.result };
    if (!firstOk) firstOk = hit;
    if (candidate.source === 'configured' && !configuredOk) configuredOk = hit;
    if (!baostockExe && outcome.result.modules.baostock.installed) {
      baostockExe = outcome.result.executable;
    }
    // 用户指定的解释器本身可用且已装 baostock：无需再试后面十几个候选
    if (configuredOk && baostockExe) break;
  }

  /** 展示优先用户配置路径；它即使缺依赖也要如实展示，方便照安装命令修补 */
  const best = configuredOk ?? firstOk;
  const displayPath =
    best?.result.executable ??
    baostockExe ??
    getPythonPath() ??
    process.env.QUANTPILOT_PYTHON?.trim() ??
    null;
  const modules = moduleStatuses(best?.result ?? null, displayPath);
  if (best?.result.version) {
    const [major, minor] = best.result.version.split('.').map(Number);
    if (!(major > 3 || (major === 3 && minor >= 10))) {
      errors.push(`Python ${best.result.version} 版本过低：Python 通道需要 3.10+`);
    }
  }
  if (baostockExe) {
    log.info(`[dataService] ✅ 命中可用 baostock 解释器: ${baostockExe}`);
  } else {
    log.warn(
      `[dataService] ${candidates.length} 个候选均无可用 baostock（记录 ${errors.length} 条失败原因）`,
    );
  }
  return {
    found: baostockExe,
    path: displayPath,
    version: best?.result.version ?? null,
    source: best?.candidate.source ?? null,
    candidates: candidates.map((c) => c.label),
    tried,
    modules,
    errors,
    installCommands: modules
      .filter((m) => !m.installed)
      .map((m) => m.installCommand as string),
  };
}

let cachedPython: string | null | undefined;
/** 缓存对应的配置路径：用户一改路径/清空，缓存立即作废 */
let cachedPythonPath: string | null = null;

/** 查找能 import baostock 的解释器（带缓存；配置路径变化时强制重探） */
async function findPython(): Promise<string | null> {
  const configured = getPythonPath();
  if (cachedPython !== undefined && cachedPythonPath === configured) return cachedPython;
  const result = await probeAll();
  cachedPython = result.found;
  cachedPythonPath = configured;
  return result.found;
}

/**
 * 设置页/诊断用：真实执行 -c 探测，返回版本、三个依赖有无、失败原因与安装命令。
 * 传 path 时先持久化（空串=清空），保证「保存 → 检测」是一次原子操作。
 */
export async function detectPython(pathOverride?: string): Promise<PythonDetectResult> {
  if (pathOverride === undefined) return probeAll();
  const saved = persistPythonPath(pathOverride);
  if (saved.ok) return probeAll();
  const modules = moduleStatuses(null, saved.path);
  return {
    found: null,
    path: saved.path,
    version: null,
    source: null,
    candidates: [],
    tried: [],
    modules,
    errors: [saved.error ?? '解释器路径保存失败'],
    installCommands: modules.map((m) => m.installCommand as string),
  };
}

/** 单向推送抓取进度（没有窗口时静默忽略） */
function emitProgress(p: PullProgress): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(IPC_EVENT.PULL_PROGRESS, p);
  }
}

/**
 * 当前生效的拉取引擎（双轨开关）。
 * - 'node'（默认）：纯 Node Provider，零依赖、不需要用户装 Python/baostock；
 * - 'python'：旧 baostock 路径，仅当用户显式选择时才走（实验项）。
 * 开关存 meta.pullEngine，UI 在 P4/P5 提供；读不到一律按 node（向后兼容老库）。
 */
function pullEngine(): 'node' | 'python' {
  return getMeta('pullEngine') === 'python' ? 'python' : 'node';
}

/** 设置拉取引擎（供设置页 UI 调用） */
export function setPullEngine(engine: 'node' | 'python'): void {
  setMeta('pullEngine', engine);
  log.info(`[dataService] 拉取引擎已切换为 ${engine}`);
}

/**
 * 把 meta.providerPref.* 回灌进 registry（P4）。
 * 偏好存 meta 而不是主进程全局变量：用户换机器 / 清缓存重装后，选择仍然在库里。
 * 单条失效（例如给名单层存了个 tdx）只丢这一条，不影响其它层。
 */
function applyProviderPreference(): void {
  bootstrapDefaultProviders();
  const caps: Capability[] = ['universe', 'snapshot', 'dailyBars'];
  for (const cap of caps) {
    const raw = getMeta(`providerPref.${cap}`);
    if (raw === null) continue;
    try {
      setPreferred(cap, raw as ProviderId);
    } catch (e) {
      log.warn(`[dataService] 忽略失效的数据源偏好 providerPref.${cap}=${raw}：${String(e)}`);
    }
  }
}

/**
 * 【Python/baostock 旧路径】用户显式选择才走。
 * 保留全部原有 R1 守卫：真库上一律不回退 mock（seedMockData 是 DELETE FROM daily 全量重灌）。
 */
async function runPythonPath(
  mode: 'full' | 'incremental' | 'fill-missing',
  universe: number,
  lookbackYears: number,
): Promise<PullResult> {
  const python = await findPython();

  // 【R1 守卫】seedMockData() 会清空整张 daily，在真实行情库上跑一次 369 万根当场消失。
  // 判据看库里实打实的行数（见 services/mockGuard.ts），而不是 meta.dataSource ——
  // 后者会被写入层改写，换源 / 降级 / 改 schema 都会让它失效。
  const gate0 = canSeedMock(barCountNow(), getMeta('dataSource') as string | null);
  if (!gate0.allowed) {
    log.warn(`[dataService] 拒绝写入演示数据：${gate0.reason}`);
    if (!python) {
      // 真库在、数据源又拉不到 → 保留原数据 + 明确回传原因，别让用户空等一轮还以为软件坏了
      return {
        inserted: 0,
        updated: 0,
        error: seedRefusalMessage(gate0),
        source: realSourceLabel(getMeta('dataSource') as string | null),
      };
    }
    log.warn('[dataService] 演示数据被拒，转由 Python/baostock 路径继续');
  }

  if (python) {
    // v0.9.44：python 脚本直连同一个 db 文件写库，本模块看不到它的写入，
    // 因此拉取期间暂停 data_stat 校验，结束后强制重算一次（否则脚本写进来的行数不会被记账）
    pullActive = true;
    let res: PullResult;
    try {
      res = await runPython(python, { mode, universe, lookbackYears });
    } finally {
      pullActive = false;
    }
    refreshDataStat();
    // 只要脚本成功执行（无 error）就采信其结果——即使 inserted=0（数据已最新）
    // 也不要回退 mock，否则会把真实行情库覆盖成演示数据。
    if (!res.error) {
      // 选股池跟随本次选择的范围；fill-missing 是「补名单」不是「改范围」，不动 poolLimit
      if (mode !== 'fill-missing') setMeta('poolLimit', String(universe));
      return { ...res, source: 'baostock' };
    }
    log.warn('[dataService] baostock 拉取失败:', res.error);

    const gate1 = canSeedMock(barCountNow(), getMeta('dataSource') as string | null);
    if (!gate1.allowed) {
      log.warn('[dataService] 保留本地已有的真实行情数据，不覆盖为演示数据');
      return {
        inserted: 0,
        updated: 0,
        error: seedRefusalMessage(gate1, res.error),
        source: realSourceLabel(getMeta('dataSource') as string | null),
      };
    }
    log.warn('[dataService] 本地无真实数据，回退内置演示数据以保证应用可用');
    return { ...seedMockData(), source: 'mock', error: res.error };
  }

  // 用户显式选了 Python 却没装 → 报明确原因，不要偷偷灌演示数据
  const msg =
    '已选择 Python/baostock 数据源，但本机未检测到可用的 Python + baostock 环境。' +
    '请在「设置 → 数据源」切回「Node 内置源（推荐）」，或自行安装 Python 与 baostock 后重试。';
  log.warn('[dataService]', msg);
  const gate = canSeedMock(barCountNow(), getMeta('dataSource') as string | null);
  if (!gate.allowed) {
    return {
      inserted: 0,
      updated: 0,
      error: msg,
      source: realSourceLabel(getMeta('dataSource') as string | null),
    };
  }
  return { ...seedMockData(), source: 'mock', error: msg };
}

/**
 * 【Node Provider 路径】默认引擎。
 * 三条来自 P2 实测的硬约束（见 docs/DATA_LAYER_MIGRATION.md §0.5）：
 *  ① 只续拉不重灌 —— 换源会改写 37.54% 的行，故 `date < 库内最后一根` 一律跳过；
 *  ② amount 换源后无源（腾讯 K 线只有 6 字段），只补当日、历史留 0，由 meta.amountCoverage 如实暴露；
 *  ③ 拿不到 qfq 的票（实测约 2%）跳过并保留库内原数据，绝不擦除；
 *     注：早期归因「近期大比例除权股专属」已由 2026-10-06 实测证伪（qfqday 一直在），名单见 meta.knownAdjustBias。
 */
async function runNodePath(
  mode: 'full' | 'incremental' | 'fill-missing',
  universe: number,
  lookbackYears: number,
  resume = true,
): Promise<PullResult> {
  bootstrapDefaultProviders(); // 幂等：重复注册同 id 会被忽略

  // 244 个交易日/年；腾讯 fqkline 单次上限约 800 根，clamp 防越界
  const years = Math.min(10, Math.max(1, lookbackYears || 3));
  const barsPerCode = Math.min(800, Math.max(60, Math.round(years * 244)));
  const before = barCountNow();

  // v0.9.44：拉取期间 daily 每秒都在变，读侧暂停 data_stat 的一致性校验（否则 UI 轮询
  // 每次都判「不一致」→ 每次都扫全表，反而把 744ms 变成每秒一次）
  pullActive = true;
  let stats: Awaited<ReturnType<typeof runNodePull>>;
  try {
    stats = await runNodePull(
    {
      db: getDb(),
      onProgress: emitProgress,
      log: (level, msg): void => {
        if (level === 'error') log.error('[pullRunner]', msg);
        else if (level === 'warn') log.warn('[pullRunner]', msg);
        else log.info('[pullRunner]', msg);
      },
    },
    {
      mode,
      universe,
      barsPerCode,
      concurrency: Number(process.env.QUANTPILOT_PULL_CONCURRENCY ?? 5) || 5,
      adjust: 'qfq', // 与存量库口径一致；改这个会污染 369 万根
      resume, // v0.9.75：标的级断点续拉
    },
    );
  } finally {
    pullActive = false;
  }
  // v0.9.72：兜底统计每次拉取都覆盖写 —— 主源恢复后必须归零，
  // 绝不能让上一次的「TickFlow 兜底 1000 只」残留在界面上误导。
  setMeta('dailyFallback.provider', stats.fallbackUsed > 0 ? 'tickflow' : '');
  setMeta('dailyFallback.used', String(stats.fallbackUsed));
  setMeta('dailyFallback.rejected', String(stats.fallbackRejected));
  setMeta(
    'dailyFallback.at',
    stats.fallbackUsed > 0 || stats.fallbackRejected > 0 ? new Date().toISOString() : '',
  );
  if (stats.fallbackSamples.length > 0) {
    setMeta('dailyFallback.samples', JSON.stringify(stats.fallbackSamples.slice(0, 5)));
  }

  // 拉取结束后重算一次计数（≈744ms，一次拉取只付一次；此后 getStatus 全是毫秒级）
  refreshDataStat();

  // 只 INSERT/UPDATE，行数不该下降；真下降说明写入层出 bug，必须留痕
  const after = barCountNow();
  if (after < before) {
    log.error(`[dataService] K 线总数从 ${before} 降到 ${after}，写入层异常！`);
  }

  const total = stats.codes;
  const usable = total - stats.failed - stats.noAdjust;
  const allFailed = total > 0 && usable <= 0;
  // meta.dataSource 写实际命中的源（通常是 tencent），前端 `isMock` 判据是 === 'mock'，不受影响
  const source: DataSourceId = (stats.providers[0] as DataSourceId | undefined) ?? 'tencent';

  if (!allFailed) {
    setMeta('lastUpdate', new Date().toISOString());
    setMeta('dataSource', source);
    setMeta('provider', source);
    setMeta('adjust', 'qfq');
    if (mode !== 'fill-missing') setMeta('poolLimit', String(universe));
    if (stats.universeSize !== null) setMeta('universeSize', String(stats.universeSize));
    // 成交额覆盖率如实落库：换源后新行 amount=0，这个数会缓慢下降，前端可据此提示
    setMeta('amountCoverage', amountCoverage(getDb()).toFixed(4));
  }

  const error = allFailed
    ? `全部 ${total} 只标的拉取失败${stats.failures[0] ? `（${stats.failures[0]}）` : ''}`
    : null;
  return {
    inserted: stats.inserted,
    updated: stats.updated,
    error,
    source,
    codes: total,
    failed: stats.failed + stats.noAdjust,
    universeSize: stats.universeSize ?? undefined,
    resumedFrom: stats.resumedFrom,
  };
}

function runPython(
  cmd: string,
  opts: { mode: 'full' | 'incremental' | 'fill-missing'; universe: number; lookbackYears: number },
): Promise<PullResult> {
  return new Promise<PullResult>((resolve) => {
    const modeArgs =
      opts.mode === 'fill-missing'
        ? // 补拉缺失标的（v0.9.2）：Python 侧目标 = universe − 库内已有，不清理
          ['--fill-missing']
        : [
            opts.mode === 'full' ? '--full' : '--incremental',
            // 增量模式语义 = 只更新库内已有标的（加 --local-only，不受 --limit 截断）
            // 全量：universe=0 → `--limit 0`，Python 侧 0=不截断，直接走全市场标的集合。
            ...(opts.mode === 'full' ? ['--limit', String(opts.universe)] : ['--local-only']),
          ];
    const args = [
      PY_SCRIPT,
      '--db', DB_PATH(),
      ...modeArgs,
      '--lookback-years', String(opts.lookbackYears),
    ];
    log.info(`[dataService] 启动 baostock 抓取：${cmd} ${args.slice(1).join(' ')}`);
    emitProgress({
      phase: 'code-list',
      done: 0,
      total: 0,
      bars: 0,
      message:
        opts.mode === 'fill-missing'
          ? '正在对照全市场名单，补拉缺失标的…'
          : opts.mode === 'full'
            ? '正在获取股票列表并清理旧数据…'
            : '正在续拉库内已有标的…',
    });
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let lastProgress = '';
    // 看门狗：baostock 服务端繁忙时 query_history_k_data_plus 会**长时间静默挂起**。
    // 用「空闲超时」而非「总超时」——只要还在出 progress 就说明在推进，
    // 但连续 IDLE_MS 无任何输出就判定卡死并终止，避免用户干等 20 分钟。
    const IDLE_MS = Number(process.env.QUANTPILOT_IDLE_TIMEOUT_MS ?? 180_000);
    let killTimer: NodeJS.Timeout;
    let killedByIdle = false;
    const armWatchdog = (): void => {
      clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        killedByIdle = true;
        log.error(
          `[baostock] 连续 ${Math.round(IDLE_MS / 1000)}s 无进度输出，判定服务端无响应，终止抓取`,
        );
        p.kill();
      }, IDLE_MS);
    };
    armWatchdog();
    p.stdout.on('data', (b) => {
      out += b.toString();
      armWatchdog();
    });
    p.stderr.on('data', (b) => {
      const chunk = b.toString();
      armWatchdog();
      for (const raw of chunk.split(/\r?\n/)) {
        const s = raw.trim();
        if (!s) continue;
        const m = s.match(/progress\s+(\d+)\/(\d+)/);
        if (m) {
          const bars = Number(s.match(/bars=(\d+)/)?.[1] ?? 0);
          lastProgress = `${m[1]}/${m[2]}`;
          emitProgress({
            phase: 'fetch',
            done: Number(m[1]),
            total: Number(m[2]),
            bars,
            message: s,
          });
          log.info('[baostock]', s);
        } else if (s.startsWith('info:') || s.includes('info:')) {
          emitProgress({ phase: 'code-list', done: 0, total: 0, bars: 0, message: s });
          log.info('[baostock]', s);
        } else {
          log.warn('[baostock]', s);
        }
      }
    });
    p.on('close', (code) => {
      clearTimeout(killTimer);
      try {
        const line = out
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('{'))
          .pop();
        const r = line ? (JSON.parse(line) as Record<string, unknown>) : {};
        // 脚本自身报错（如 baostock 未安装 / 登录失败）以 JSON error 字段返回，
        // 此时退出码仍可能是 0 —— 必须优先采纳 error，否则会被误判为成功。
        if (typeof r.error === 'string' && r.error) {
          emitProgress({ phase: 'error', done: 0, total: 0, bars: 0, message: r.error });
          resolve({ inserted: 0, updated: 0, error: r.error });
          return;
        }
        if (code !== 0) {
          const msg = killedByIdle
            ? `baostock 服务端无响应（连续 ${Math.round(IDLE_MS / 1000)} 秒无数据返回），已中止。请稍后重试，或改用增量更新`
            : `Python 退出码 ${code}`;
          emitProgress({ phase: 'error', done: 0, total: 0, bars: 0, message: msg });
          resolve({ inserted: 0, updated: 0, error: msg });
          return;
        }
        if (!line) {
          const msg = `Python 无输出（脚本可能启动失败）${lastProgress ? `，最后进度 ${lastProgress}` : ''}`;
          emitProgress({ phase: 'error', done: 0, total: 0, bars: 0, message: msg });
          resolve({ inserted: 0, updated: 0, error: msg });
          return;
        }
        // 只有真正写入成功才标记 lastUpdate / dataSource
        setMeta('lastUpdate', new Date().toISOString());
        setMeta('dataSource', 'baostock');
        const inserted = Number(r.inserted ?? 0);
        const updated = Number(r.updated ?? 0);
        const codes = Number(r.codes ?? 0);
        const failed = Number(r.failed ?? 0);
        const universeSize = Number(r.universeSize ?? 0);
        if (universeSize > 0) setMeta('universeSize', String(universeSize));
        emitProgress({
          phase: 'done',
          done: codes,
          total: codes,
          bars: inserted,
          message: `完成 · 目标 ${codes} 只 / 新增 ${inserted} 根 / 更新 ${updated} 根${
            failed > 0 ? ` / ${failed} 只未取到` : ''
          }`,
        });
        resolve({ inserted, updated, error: null, codes, failed, universeSize });
      } catch (e) {
        const msg = `Python 输出解析失败：${String(e)}`;
        emitProgress({ phase: 'error', done: 0, total: 0, bars: 0, message: msg });
        resolve({ inserted: 0, updated: 0, error: msg });
      }
    });
    p.on('error', (e) => resolve({ inserted: 0, updated: 0, error: String(e) }));
  });
}

// ---------------------------------------------------------------------------
// Mock 兜底：生成演示数据写入 SQLite
// ---------------------------------------------------------------------------

/**
 * 库内 K 线总行数。
 * 【R1】这是 mock 守卫生效的权威判据来源：`meta.dataSource` 是**会被写入层改写的可变状态**
 * （换源、降级、改 schema 都会动它），而 daily 表的行数不会。宁可多付一次 COUNT(*)。
 */
/**
 * v0.9.44 数据规模计数（data_stat）—— 把 getStatus() 从 744ms 拉回毫秒级。
 *
 * ★ 问题：`SELECT COUNT(*) FROM daily` + `COUNT(DISTINCT code)` 在 390 万行的表上
 *   每次约 744ms，而**探针一次运行要问三次** getStatus（算缓存键、判据 R4、界面刷新），
 *   于是「缓存省下的时间被自己吃掉」—— 见 v0.9.43 的假优化复盘。
 *
 * ★ 做法：单行表 data_stat 存精确计数 + `max_rowid`。
 *   读的时候用 `MAX(rowid)`（走 rowid B 树，O(1)）做一致性校验：
 *   与记录值不一致 = 有本模块之外的写入（python 脚本 / 手工 SQL / 旧版程序）→ **重算一次自愈**。
 *   拉取期间不做校验（写入每秒都在发生），拉取结束后由拉取流程显式刷新。
 *
 * ★ 关键约束（不可妥协）：这里存的是**精确行数**，不是估算。
 *   `dataVersionOf()` 由 barCount/barTo 组成，一旦用近似值，探针缓存键就会指向错误的
 *   「数据版本」——缓存会静默命中一个其实对应的不是当前数据的结果。宁可多算一次，不估算。
 */
interface DataStat {
  barCount: number;
  codeCount: number;
  barFrom: string;
  barTo: string;
  maxRowid: number;
  updatedAt: string;
}

/** 拉取进行中：此时 daily 每秒都在变，读侧不做自愈重算（否则每次 UI 轮询都要扫全表） */
let pullActive = false;

/** O(1)：rowid B 树的最后一个键，不扫表 */
function liveMaxRowid(): number {
  try {
    const row = getDb().prepare('SELECT IFNULL(MAX(rowid),0) AS mx FROM daily').get() as
      | { mx: number }
      | undefined;
    return Number(row?.mx) || 0;
  } catch {
    return 0;
  }
}

function readStatRow(): DataStat | null {
  try {
    const r = getDb()
      .prepare(
        `SELECT bar_count AS barCount, code_count AS codeCount, bar_from AS barFrom,
                bar_to AS barTo, max_rowid AS maxRowid, updated_at AS updatedAt
           FROM data_stat WHERE id = 1`,
      )
      .get() as DataStat | undefined;
    if (!r) return null;
    return {
      barCount: Number(r.barCount) || 0,
      codeCount: Number(r.codeCount) || 0,
      barFrom: String(r.barFrom ?? ''),
      barTo: String(r.barTo ?? ''),
      maxRowid: Number(r.maxRowid) || 0,
      updatedAt: String(r.updatedAt ?? ''),
    };
  } catch {
    return null; // 老库还没建表（迁移未跑）→ 当作无缓存，走一次重算
  }
}

/**
 * 全量重算并写回（**唯一**会扫 daily 的地方）。
 * 成本 ≈ 744ms（390 万行），只应在三种时机被调用：库初始化、拉取结束、一致性校验失败。
 */
function refreshDataStat(): DataStat {
  const d = getDb();
  const r = d
    .prepare(
      `SELECT COUNT(*) AS barCount, COUNT(DISTINCT code) AS codeCount,
              IFNULL(MIN(date),'') AS barFrom, IFNULL(MAX(date),'') AS barTo,
              IFNULL(MAX(rowid),0) AS maxRowid
         FROM daily`,
    )
    .get() as { barCount: number; codeCount: number; barFrom: string; barTo: string; maxRowid: number };
  const stat: DataStat = {
    barCount: Number(r.barCount) || 0,
    codeCount: Number(r.codeCount) || 0,
    barFrom: String(r.barFrom ?? ''),
    barTo: String(r.barTo ?? ''),
    maxRowid: Number(r.maxRowid) || 0,
    updatedAt: new Date().toISOString(),
  };
  try {
    d.prepare(
      `INSERT INTO data_stat(id, bar_count, code_count, bar_from, bar_to, max_rowid, updated_at)
       VALUES(1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         bar_count=excluded.bar_count, code_count=excluded.code_count,
         bar_from=excluded.bar_from, bar_to=excluded.bar_to,
         max_rowid=excluded.max_rowid, updated_at=excluded.updated_at`,
    ).run(
      stat.barCount, stat.codeCount, stat.barFrom, stat.barTo, stat.maxRowid, stat.updatedAt,
    );
  } catch (e) {
    log.warn(`[dataService] 写 data_stat 失败（下次仍会重算，不影响读取）：${String(e)}`);
  }
  return stat;
}

/**
 * 读计数：快路径命中缓存，慢路径重算自愈。
 * 返回的计数**永远是精确值**（见上方「关键约束」）。
 */
function currentDataStat(): DataStat {
  const row = readStatRow();
  if (!row) return refreshDataStat();
  if (pullActive) return row;
  const mx = liveMaxRowid();
  if (mx === row.maxRowid) return row;
  log.info(
    `[dataService] data_stat 与 daily 不一致（max_rowid ${row.maxRowid} → ${mx}），`
    + '判定为外部写入（脚本/手工 SQL/旧版程序），重算一次',
  );
  return refreshDataStat();
}

function barCountNow(): number {
  return currentDataStat().barCount;
}

function seedMockData(): PullResult {
  // 【R1 二次闸】即使调用方绕过了 pullHistory 的守卫，也不允许在真库上跑全量重灌。
  // 这里的判据同样只看行数 —— meta.dataSource 换源后会过期，行数不会。
  const gate = canSeedMock(barCountNow(), getMeta('dataSource') as string | null);
  if (!gate.allowed) {
    log.warn(`[dataService] seedMockData 被守卫拦截：${gate.reason}`);
    return { inserted: 0, updated: 0, error: seedRefusalMessage(gate), codes: 0 };
  }
  const d = getDb();
  const pool = generateMockPool();
  const insStock = d.prepare(
    'INSERT OR REPLACE INTO stocks(code,name,industry,market) VALUES(@code,@name,@industry,@market)',
  );
  const insBar = d.prepare(
    `INSERT OR REPLACE INTO daily(code,date,open,high,low,close,volume,amount,preClose)
     VALUES(@code,@date,@open,@high,@low,@close,@volume,@amount,@preClose)`,
  );
  const tx = d.transaction(() => {
    // mock 是全量重灌：先清空，避免日期平移后旧日期行残留成脏 K 线
    // （INSERT OR REPLACE 以 (code,date) 为键，旧日期不会被覆盖）
    d.prepare('DELETE FROM daily').run();
    let inserted = 0;
    for (const s of pool) {
      insStock.run(s.meta);
      for (const b of s.bars) {
        insBar.run({ code: s.meta.code, ...b });
        inserted++;
      }
    }
    return inserted;
  });
  let inserted = 0;
  try {
    inserted = tx();
  } catch (e) {
    // 与 Python 抓取器抢写锁时，宁可明确报失败让用户稍后再试，
    // 也不要留下一半删一半写的脏 K 线（DELETE 已生效、INSERT 还没跑完）。
    const msg = isBusyError(e)
      ? '数据库正被数据抓取任务占用，请等回填完成后重试'
      : `写入演示数据失败：${String(e)}`;
    log.warn(`[dataService] ${msg}`);
    return { inserted: 0, updated: 0, error: msg, codes: 0 };
  }
  setMeta('lastUpdate', new Date().toISOString());
  setMeta('dataSource', 'mock');
  // v0.9.44：整表重灌后计数必须重算（DELETE 会改变行数而不改变 max_rowid 的连续性判定）
  refreshDataStat();
  log.info(`[dataService] mock 数据已写入 ${pool.length} 只 / ${inserted} 根K线`);
  return { inserted, updated: 0, error: null, codes: pool.length };
}
