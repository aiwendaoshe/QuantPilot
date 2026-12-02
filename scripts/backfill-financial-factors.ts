/**
 * v0.9.55 财务因子历史回填 CLI（真实抓取，不造数）。
 *
 * 用法：npm run backfill:factors
 *       npm run backfill:factors -- --periods=2024-12-31   （单期冒烟）
 *
 * 数据源：东财 datacenter-web RPT_LICO_FN_CPD（原生字段 ROE/毛利率/营收同比/净利润同比/公告日/行业）。
 * PIT 依据：NOTICE_DATE 随每行落库，决策日只取 announce_time < T 的最新一期。
 * 幂等：主键 (code, report_date)，重复跑不灌水。
 */
import { DatabaseSync } from 'node:sqlite';
import { getText } from '../src/main/services/providers/http';
import { FINANCIAL_FACTORS_DDL, SQL_UPSERT_FACTORS } from '../strategy/qualityGrowthData';

const DB = process.env.QUANTPILOT_DB
  || 'C:/Users/Administrator/AppData/Roaming/QuantPilot/quantpilot.db';
const BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const COLS = 'SECURITY_CODE,REPORTDATE,NOTICE_DATE,WEIGHTAVG_ROE,XSMLL,YSTZ,SJLTZ,BOARD_NAME,PUBLISHNAME';
const TODAY = '2026-12-02';

const args = process.argv.slice(2);
const oneArg = args.find((a) => a.startsWith('--periods='));

function allPeriods(): string[] {
  const out: string[] = [];
  for (let y = 2021; y <= 2026; y += 1) {
    for (const md of ['-03-31', '-06-30', '-09-30', '-12-31']) {
      const p = `${y}${md}`;
      if (p <= TODAY) out.push(p);
    }
  }
  return out.sort();
}

const periods = oneArg ? oneArg.split('=')[1]!.split(',') : allPeriods();

function dbCode(numeric: string): string {
  const s = String(numeric ?? '').trim();
  if (!/^\d{6}$/.test(s)) return '';
  if (s.startsWith('92') || s.startsWith('4') || s.startsWith('8')) return `bj.${s}`;
  if (s.startsWith('6')) return `sh.${s}`;
  return `sz.${s}`;
}
const dateOnly = (v: unknown): string => {
  const s = String(v ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
};
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function url(period: string, page: number): string {
  const q = new URLSearchParams({
    reportName: 'RPT_LICO_FN_CPD',
    columns: COLS,
    filter: `(REPORTDATE='${period}')`,
    pageNumber: String(page),
    pageSize: '500',
    sortColumns: 'SECURITY_CODE',
    sortTypes: '1',
    source: 'WEB',
    client: 'WEB',
  });
  return `${BASE}?${q.toString()}`;
}

interface EmRow {
  SECURITY_CODE?: unknown; REPORTDATE?: unknown; NOTICE_DATE?: unknown;
  WEIGHTAVG_ROE?: unknown; XSMLL?: unknown; YSTZ?: unknown; SJLTZ?: unknown;
  BOARD_NAME?: unknown; PUBLISHNAME?: unknown;
}
interface EmResp {
  success?: boolean;
  result?: { pages?: number; data?: EmRow[] } | null;
}

async function fetchPage(period: string, page: number): Promise<EmResp> {
  let last: unknown = null;
  for (let i = 0; i < 2; i += 1) {
    try {
      const text = await getText(url(period, page), {
        timeoutMs: 25000,
        headers: { Referer: 'https://data.eastmoney.com/' },
      });
      return JSON.parse(text) as EmResp;
    } catch (e) {
      last = e;
      if (i === 0) await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function main() {
  const db = new DatabaseSync(DB);
  db.exec('PRAGMA busy_timeout = 15000;');
  db.exec(FINANCIAL_FACTORS_DDL);
  const ins = db.prepare(SQL_UPSERT_FACTORS);
  const fetchedAt = new Date().toISOString();
  const report: { period: string; rows: number; pages: number; failed: number; roe: number; gm: number; notice: number; industry: number }[] = [];

  for (const period of periods) {
    let first: EmResp;
    try {
      first = await fetchPage(period, 1);
    } catch (e) {
      report.push({ period, rows: 0, pages: 0, failed: 1, roe: 0, gm: 0, notice: 0, industry: 0 });
      console.error(`[FAIL] ${period} 第1页: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (first.success === false || !first.result?.data?.length) {
      report.push({ period, rows: 0, pages: 0, failed: 0, roe: 0, gm: 0, notice: 0, industry: 0 });
      console.log(`[EMPTY] ${period}`);
      continue;
    }
    const totalPages = Math.max(1, Math.min(120, Number(first.result.pages) || 1));
    const rows: EmRow[] = [...first.result.data];
    let failed = 0;

    // 顺序抓剩余页，温和间隔，避免打爆数据源
    for (let p = 2; p <= totalPages; p += 1) {
      try {
        const r = await fetchPage(period, p);
        if (r.success !== false && r.result?.data?.length) rows.push(...r.result.data);
      } catch { failed += 1; }
      await new Promise((res) => setTimeout(res, 60));
    }

    let n = 0, roe = 0, gm = 0, notice = 0, industry = 0;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        const code = dbCode(String(r.SECURITY_CODE ?? ''));
        if (!code) continue;
        const noticeDate = dateOnly(r.NOTICE_DATE);
        const industryName = String(r.BOARD_NAME ?? r.PUBLISHNAME ?? '').trim();
        const roeV = numOrNull(r.WEIGHTAVG_ROE);
        const gmV = numOrNull(r.XSMLL);
        if (roeV !== null) roe += 1;
        if (gmV !== null) gm += 1;
        if (noticeDate) notice += 1;
        if (industryName) industry += 1;
        ins.run(
          code, dateOnly(r.REPORTDATE) || period, noticeDate,
          roeV, gmV, numOrNull(r.YSTZ), numOrNull(r.SJLTZ),
          industryName, 'eastmoney', fetchedAt,
        );
        n += 1;
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    report.push({ period, rows: n, pages: totalPages, failed, roe, gm, notice, industry });
    console.log(`[OK] ${period} rows=${n} pages=${totalPages} failed=${failed} roe=${roe} gm=${gm} notice=${notice} ind=${industry}`);
  }

  const stat = db.prepare(
    `SELECT COUNT(*) n, COUNT(DISTINCT code) nc, COUNT(DISTINCT report_date) np,
            MIN(notice_date) nfrom, MAX(notice_date) nto
       FROM financial_factors`,
  ).get() as Record<string, unknown>;
  console.log('\n=== 汇总 ===');
  console.log(JSON.stringify({ db: DB, periods: periods.length, report, stat }, null, 2));
  db.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
