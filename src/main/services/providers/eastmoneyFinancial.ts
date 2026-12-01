import { getText } from './http';
import type { FinancialRow, ReportType } from '../../../shared/types/financial';

/**
 * 东财财报 Provider（v0.9.45）
 *
 * 端点（公开 Web 接口，非官方 SDK）：
 *  · 业绩报表：`datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD`
 *    → 归母净利润 / 营业总收入 / 基本每股收益 + **NOTICE_DATE（公告日）**
 *  · 资产负债表：`reportName=RPT_F10_FINANCE_GBALANCE`
 *    → TOTAL_PARENT_EQUITY（归母股东权益）
 *
 * ★ 为什么按**报告期**批量拉，而不是逐只股票查：
 *   全市场 5400 只 × 每只一次请求 = 5400 次，光是握手就要几分钟；
 *   而按报告期分页，一个报告期约 24~28 页（每页 500 条），一次年报只要十几秒。
 *   三个年报 + 四个季报 ≈ 180 页 ≈ 1 分钟，够日常用。
 *
 * ★ 为什么必须要 NOTICE_DATE：
 *   报告期期末（2025-12-31）不是「知道的时间」，公告日（2026-04-29）才是。
 *   没有公告日就无法做时点判定，财报口径会变成未来函数。东财这两个报表都带该字段，
 *   但**个别记录可能为空** → 空公告日的行在 financialGuard 里一律不参与判定（不猜）。
 *
 * ★ 实测（2026-12-01 本机电信出口）：HTTP 200，年报 REPORTDATE 过滤返回 24 页 ≈ 12000 行；
 *   资产负债表 2777 页 @ pageSize=5（≈13885 行），pageSize=500 时约 28 页。
 *   ⚠️ 东财对 `TOTAL_PARENT_EQUITY` 只在 GBALANCE 报表里认，DMSK_FN_BALANCE 会报
 *   「返回字段不存在」（code 9501）—— 换报表名时先拿一只股票试字段。
 */

const BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

interface EmResponse {
  success?: boolean;
  message?: string;
  result?: { pages?: number; data?: Record<string, unknown>[] } | null;
}

/** 报告期 → 报告类型 */
export function reportTypeOf(period: string): ReportType {
  if (period.endsWith('-12-31')) return 'ANNUAL';
  if (period.endsWith('-03-31')) return 'Q1';
  if (period.endsWith('-06-30')) return 'H1';
  if (period.endsWith('-09-30')) return 'Q3';
  return 'UNKNOWN';
}

/**
 * 6 位数字代码 → DB 主键 `sh.600519` / `sz.000001` / `bj.430047`。
 * 北交所：4/8 开头 与 920 新段；其余 6 开头沪市、0/3 开头深市。
 */
export function dbCodeOf(numeric: string): string {
  const s = String(numeric ?? '').trim();
  if (!/^\d{6}$/.test(s)) return '';
  if (s.startsWith('92') || s.startsWith('4') || s.startsWith('8')) return `bj.${s}`;
  if (s.startsWith('6')) return `sh.${s}`;
  return `sz.${s}`;
}

const DATE_ONLY = (v: unknown): string => {
  const s = String(v ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
};

const NUM_OR_NULL = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function buildUrl(input: {
  reportName: string;
  columns: string;
  filter: string;
  page: number;
  pageSize: number;
}): string {
  const q = new URLSearchParams({
    reportName: input.reportName,
    columns: input.columns,
    filter: input.filter,
    pageNumber: String(input.page),
    pageSize: String(input.pageSize),
    sortColumns: 'SECURITY_CODE',
    sortTypes: '1',
    source: 'WEB',
    client: 'WEB',
  });
  return `${BASE}?${q.toString()}`;
}

async function fetchPage(url: string, retry = 1): Promise<EmResponse> {
  let lastErr: unknown = null;
  for (let i = 0; i <= retry; i += 1) {
    try {
      const text = await getText(url, { timeoutMs: 20000, headers: { Referer: 'https://data.eastmoney.com/' } });
      return JSON.parse(text) as EmResponse;
    } catch (e) {
      lastErr = e;
      // 只对传输层失败重试一次；解析失败重试也没用（后端返回的就是那样）
      if (i < retry) await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export interface PeriodPullResult {
  rows: FinancialRow[];
  /** 该报告期实际翻了多少页 */
  pages: number;
  /** 失败的分页（不静默跳过，服务层会如实回报） */
  failed: { page: number; error: string }[];
}

/**
 * 拉一个报告期的全市场财报（业绩报表 + 资产负债表合并）。
 *
 * @param period `YYYY-MM-DD` 报告期期末
 * @param opts.pageSize 每页条数（默认 500；东财上限一般 500）
 * @param opts.maxPages 安全上限（默认 120，防止异常 pages 把流程拖死）
 * @param opts.onPage 每页回调（服务层用来推进度）
 */
export async function fetchFinancialPeriod(
  period: string,
  opts: {
    pageSize?: number;
    maxPages?: number;
    onPage?: (info: { kind: 'profit' | 'balance'; page: number; pages: number; rows: number }) => void;
  } = {},
): Promise<PeriodPullResult> {
  const pageSize = Math.min(500, Math.max(50, Math.floor(Number(opts.pageSize) || 500)));
  const maxPages = Math.max(1, Math.floor(Number(opts.maxPages) || 120));
  const failed: { page: number; error: string }[] = [];
  const fetchedAt = new Date().toISOString();
  const byCode = new Map<string, FinancialRow>();
  let pages = 0;

  const ensure = (code: string): FinancialRow => {
    const cur = byCode.get(code);
    if (cur) return cur;
    const row: FinancialRow = {
      code,
      reportDate: period,
      noticeDate: '',
      reportType: reportTypeOf(period),
      netProfit: null,
      parentEquity: null,
      revenue: null,
      eps: null,
      source: 'eastmoney',
      fetchedAt,
    };
    byCode.set(code, row);
    return row;
  };

  /* ---- ① 业绩报表（净利润 / 收入 / EPS / 公告日） ---- */
  const profitFilter = `(REPORTDATE='${period}')`;
  const profitCols = 'SECURITY_CODE,REPORTDATE,NOTICE_DATE,PARENT_NETPROFIT,TOTAL_OPERATE_INCOME,BASIC_EPS';
  let profitPages = 1;
  for (let page = 1; page <= Math.min(profitPages, maxPages); page += 1) {
    let res: EmResponse;
    try {
      res = await fetchPage(buildUrl({ reportName: 'RPT_LICO_FN_CPD', columns: profitCols, filter: profitFilter, page, pageSize }));
    } catch (e) {
      failed.push({ page, error: `业绩报表第 ${page} 页：${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    if (res.success === false) {
      // 某报告期无数据时东财会返回 success:false + 字段错误，这属于「确实没有」，不算失败页
      break;
    }
    profitPages = Math.max(1, Number(res.result?.pages) || 1);
    pages += 1;
    const data = res.result?.data ?? [];
    for (const r of data) {
      const code = dbCodeOf(String(r.SECURITY_CODE ?? ''));
      if (!code) continue;
      const row = ensure(code);
      row.reportDate = DATE_ONLY(r.REPORTDATE) || period;
      row.noticeDate = DATE_ONLY(r.NOTICE_DATE);
      row.netProfit = NUM_OR_NULL(r.PARENT_NETPROFIT);
      row.revenue = NUM_OR_NULL(r.TOTAL_OPERATE_INCOME);
      row.eps = NUM_OR_NULL(r.BASIC_EPS);
    }
    opts.onPage?.({ kind: 'profit', page, pages: profitPages, rows: data.length });
    if (data.length === 0) break;
    if (page < profitPages) await new Promise((r) => setTimeout(r, 120));
  }

  /* ---- ② 资产负债表摘要（归母股东权益） ---- */
  const balFilter = `(REPORT_DATE='${period}')`;
  const balCols = 'SECURITY_CODE,REPORT_DATE,NOTICE_DATE,TOTAL_PARENT_EQUITY';
  let balPages = 1;
  for (let page = 1; page <= Math.min(balPages, maxPages); page += 1) {
    let res: EmResponse;
    try {
      res = await fetchPage(buildUrl({ reportName: 'RPT_F10_FINANCE_GBALANCE', columns: balCols, filter: balFilter, page, pageSize }));
    } catch (e) {
      failed.push({ page, error: `资产负债表第 ${page} 页：${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    if (res.success === false) break;
    balPages = Math.max(1, Number(res.result?.pages) || 1);
    pages += 1;
    const data = res.result?.data ?? [];
    for (const r of data) {
      const code = dbCodeOf(String(r.SECURITY_CODE ?? ''));
      if (!code) continue;
      const row = ensure(code);
      row.parentEquity = NUM_OR_NULL(r.TOTAL_PARENT_EQUITY);
      // 资产负债表也有公告日：业绩报表缺公告日时用它兜底（两者通常同一天）
      if (!row.noticeDate) row.noticeDate = DATE_ONLY(r.NOTICE_DATE);
    }
    opts.onPage?.({ kind: 'balance', page, pages: balPages, rows: data.length });
    if (data.length === 0) break;
    if (page < balPages) await new Promise((r) => setTimeout(r, 120));
  }

  return { rows: [...byCode.values()], pages, failed };
}

/**
 * 计算要拉的报告期清单。
 *
 * @param refDate 参考日（通常是库内最新交易日或今天）
 * @param annualYears 往回收几个年报（默认 3：够判「连亏两年」+ 一年余量）
 * @param quarters 最近几个季报（默认 4：净资产为负要抓最新的中期数据）
 */
export function periodsToPull(
  refDate: string,
  annualYears = 3,
  quarters = 4,
): string[] {
  const ref = /^\d{4}-\d{2}-\d{2}/.test(String(refDate)) ? String(refDate).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const refYear = Number(ref.slice(0, 4));
  const out = new Set<string>();

  // 年报：已完整结束的会计年度。若参考日在 4 月底之后，本年度年报多半已披露，先按「上一年」算，
  // 多要一年余量，让「连亏两年」总能凑出两个已公告年报。
  const lastCompleted = ref >= `${refYear}-12-31` ? refYear : refYear - 1;
  for (let i = 0; i < Math.max(1, annualYears); i += 1) {
    out.add(`${lastCompleted - i}-12-31`);
  }

  // 季报：以参考日为界，取最近 4 个已过去的季末
  const qEnds: string[] = [];
  for (let y = refYear; y >= refYear - 2 && qEnds.length < 8; y -= 1) {
    for (const md of ['-09-30', '-06-30', '-03-31']) {
      const d = `${y}${md}`;
      if (d < ref) qEnds.push(d);
    }
  }
  for (const d of qEnds.slice(0, Math.max(1, quarters))) out.add(d);

  return [...out].sort();
}
