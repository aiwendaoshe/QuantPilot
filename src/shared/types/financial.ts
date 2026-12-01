/**
 * 财报事实与时点口径（v0.9.45）
 *
 * ★ 为什么要有这个文件：v0.9.44 的选股口径只排除了「名称带 ST / 退」的标的，
 *   而「连亏两年」「净资产为负」这两条是交易所**强制**风险警示（*ST）的硬条件。
 *   只靠名称排除，等于等交易所把名字改了你才知道 —— 那时候股票已经跌完了。
 *
 * ★ 时点纪律（最容易把自己骗过去的地方）：
 *   一行财报有两个日期：
 *     · `reportDate` 报告期期末（如 2025-12-31）—— 这是**会计期间**，不是「知道的时间」；
 *     · `noticeDate` 公告日（如 2026-04-29）—— 这才是市场第一次看到这份财报的日子。
 *   在 2026-03-01 做选股时，2025 年报还没公告，你手上只有 2024 年报。
 *   任何按 `reportDate <= asOf` 取最新财报的写法都是**未来函数**，
 *   而且它会让回测凭空「提前两个月知道亏损」，方向永远是「少踩雷」= 系统性乐观。
 */

/** 一季报/中报/三季报/年报 */
export type ReportType = 'Q1' | 'H1' | 'Q3' | 'ANNUAL' | 'UNKNOWN';

/** 一行财报事实（一只股票的一个报告期） */
export interface FinancialRow {
  code: string;
  /** 报告期期末 `YYYY-MM-DD` */
  reportDate: string;
  /** 公告日 `YYYY-MM-DD`；`''` = 未知（未知时该行**不参与**时点判定） */
  noticeDate: string;
  reportType: ReportType;
  /** 归母净利润（元） */
  netProfit: number | null;
  /** 归母股东权益（元）；负 = 净资产为负 */
  parentEquity: number | null;
  /** 营业总收入（元） */
  revenue: number | null;
  /** 基本每股收益（元） */
  eps: number | null;
  source: string;
  fetchedAt: string;
}

/** 按 asOf 取到的「当时可知的最新事实」 */
export interface FinancialSnapshot {
  code: string;
  /** 最新一期财报的报告期（`''` = 无数据） */
  latestReportDate: string;
  /** 最新一期财报的公告日 */
  latestNoticeDate: string;
  netProfit: number | null;
  parentEquity: number | null;
  /** 最近两个**年报**（按公告日 ≤ asOf 取），用于判「连亏两年」 */
  annuals: { reportDate: string; noticeDate: string; netProfit: number | null }[];
  /** 数据是否可用（false → 不知道，不能当作「没问题」） */
  known: boolean;
}

/** 财报口径判定结果 */
export interface FinancialVerdict {
  /** 连亏两年（最近两个已公告年报归母净利润均为负） */
  twoYearLoss: boolean;
  /** 净资产为负（最新已公告一期归母权益 < 0） */
  negativeEquity: boolean;
  /** 是否真的判过（false = 无财报数据，**不排除但必须计数**） */
  known: boolean;
  /** 是否应被排除 */
  excluded: boolean;
  /** 人话原因（写进留痕） */
  reason: string;
}

/** 财报拉取进度/状态 */
export interface FinancialPullResult {
  ok: boolean;
  /** 写入/更新的行数 */
  rows: number;
  /** 覆盖的股票数 */
  codes: number;
  /** 报告期清单 */
  periods: string[];
  /** 失败的报告期（不静默跳过） */
  failed: { period: string; report: string; error: string }[];
  ms: number;
  note: string;
}

/** 财报覆盖度（UI 与选股报告都要展示，避免「排除了 0 只」被误读成「市场很干净」） */
export interface FinancialCoverage {
  rows: number;
  codes: number;
  /** 最新公告日 */
  latestNotice: string;
  /** 最早报告期 */
  earliestReport: string;
  /** 库内股票总数 */
  universe: number;
  /** 覆盖率 0-1 */
  coverage: number;
  note: string;
}
