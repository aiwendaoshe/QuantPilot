/**
 * v0.9.55 质量成长多因子：财务因子数据层 + PIT 时点守卫。
 *
 * ★ PIT 铁律：决策日 T 只能使用 announce_time（notice_date）**严格早于 T** 的最新一期财务字段。
 *   项目已有 strategy/financialGuard.ts 的 snapshotAt（口径为 noticeDate <= asOf，
 *   即「当天公告视为当日已知」）；本模块复用其索引思路，但按用户要求收紧为严格 <。
 *   不改 snapshotAt 本身 —— 六项作弊检测引用它，数值必须逐字不变。
 *
 * ★ 数据来源：东财 datacenter-web RPT_LICO_FN_CPD（实测 2026-12-02 可用）。
 *   WEIGHTAVG_ROE / XSMLL / YSTZ / SJLTZ / NOTICE_DATE / BOARD_NAME 均为该报表原生字段，
 *   非推算、非代理值。口径为「报告期加权平均 ROE / 销售毛利率 / 营收同比 / 净利润同比」，
 *   数据源未提供 TTM 比率字段 —— 报告中如实标注，不冒充 TTM。
 */
import type { StockSeries } from '../src/shared/types/stock';

export interface FinancialFactorRow {
  code: string;
  reportDate: string;
  noticeDate: string;
  roe: number | null;
  grossMargin: number | null;
  revenueYoY: number | null;
  netProfitYoY: number | null;
  industry: string;
  source: string;
  fetchedAt: string;
}

/** DDL 单一真源：dataService.SCHEMA 里是同文字面量，一致性由 verify-quality 断言守护 */
export const FINANCIAL_FACTORS_DDL = `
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
`;

export const SQL_UPSERT_FACTORS = `
INSERT INTO financial_factors(code, report_date, notice_date, roe, gross_margin,
                              revenue_yoy, net_profit_yoy, industry, source, fetched_at)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(code, report_date) DO UPDATE SET
  notice_date=excluded.notice_date, roe=excluded.roe, gross_margin=excluded.gross_margin,
  revenue_yoy=excluded.revenue_yoy, net_profit_yoy=excluded.net_profit_yoy,
  industry=excluded.industry, source=excluded.source, fetched_at=excluded.fetched_at
`;

/** 读模型：列名统一映射为驼峰，验证脚本与策略层共用一份 SQL */
export const SQL_FACTORS_LIST = `
SELECT code, report_date AS reportDate, notice_date AS noticeDate,
       roe, gross_margin AS grossMargin, revenue_yoy AS revenueYoY,
       net_profit_yoy AS netProfitYoY, industry, source, fetched_at AS fetchedAt
  FROM financial_factors
`;

/** 按股票代码归组（复用 financialGuard.indexFinancial 的思路，避免每股全表扫描） */
export function indexFactors(rows: readonly FinancialFactorRow[]): Map<string, FinancialFactorRow[]> {
  const out = new Map<string, FinancialFactorRow[]>();
  for (const r of rows) {
    if (!r?.code || !r.reportDate) continue;
    const arr = out.get(r.code);
    if (arr) arr.push(r);
    else out.set(r.code, [r]);
  }
  return out;
}

/**
 * 最小 PIT 过滤：只返回 announce_time < T 的最新一期。
 * - 公告日缺失 / 格式非法 / 公告日 >= T 一律不可见（不猜、不放行）；
 * - 同一公告日多期时取报告期较新者；
 * - 返回 null 表示「截至 T 财务未知」，调用方必须计数并标注，不得当作「没问题」。
 */
export function pitFactorAt(
  rows: readonly FinancialFactorRow[] | undefined,
  asOf: string,
): FinancialFactorRow | null {
  if (!rows || rows.length === 0) return null;
  const cut = String(asOf ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cut)) return null;
  let best: FinancialFactorRow | null = null;
  for (const r of rows) {
    const nd = String(r.noticeDate ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nd) || !(nd < cut)) continue;
    if (!best || nd > String(best.noticeDate).slice(0, 10)
      || (nd === String(best.noticeDate).slice(0, 10) && r.reportDate > best.reportDate)) {
      best = r;
    }
  }
  return best;
}

/** 截至 T 的 bars 切片（升序输入，严格 date <= T，杜绝未来 K 线） */
export function barsUpTo(series: StockSeries, asOf: string): StockSeries['bars'] {
  return series.bars.filter((b) => b.date <= asOf);
}
