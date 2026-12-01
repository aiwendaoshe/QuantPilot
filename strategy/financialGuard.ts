import type {
  FinancialRow,
  FinancialSnapshot,
  FinancialVerdict,
} from '../src/shared/types/financial';

/**
 * 财报口径守卫（v0.9.45）—— 纯函数、零 IO。
 *
 * ★ 要解决的是什么：v0.9.44 的策略层排除只看**名称**（含 ST / 退）。
 *   而「最近两年连续亏损」「期末净资产为负」是交易所强制实施退市风险警示（*ST）的**硬条件**。
 *   等名字变成 ST 才排除，等于等公告发完、跌完了才躲开 —— 那不是风控，是事后记录。
 *
 * ★ 时点纪律（本文件唯一不能让步的地方）：
 *   一份财报有两个日期，只有 `noticeDate`（公告日）代表「市场什么时候第一次知道」。
 *   在 2026-03-01 选股，2025 年报（通常 2026-04 公告）**还不存在**，
 *   你手上只有 2024 年报。任何按 `reportDate <= asOf` 取最新财报的写法，
 *   都会让回测凭空提前 1~4 个月知道亏损，方向永远是「少踩雷」= 系统性乐观 —— 必须挡住。
 *
 * ★ 数据缺失怎么办：`known=false`，**不排除**，但调用方必须计数并如实展示。
 *   「查不到」和「没问题」是两件事，把它们混为一谈是最常见的自欺方式。
 */

export interface FinancialGuardOptions {
  /** 排除「连亏两年」（最近两个已公告年报归母净利润均为负） */
  excludeTwoYearLoss?: boolean;
  /** 排除「净资产为负」（最新已公告一期归母股东权益 < 0） */
  excludeNegativeEquity?: boolean;
}

/** 把全量财报行按股票代码归组（选股层一次性载入用，避免逐只查库） */
export function indexFinancial(rows: readonly FinancialRow[]): Map<string, FinancialRow[]> {
  const out = new Map<string, FinancialRow[]>();
  for (const r of rows) {
    if (!r?.code || !r.reportDate) continue;
    const arr = out.get(r.code);
    if (arr) arr.push(r);
    else out.set(r.code, [r]);
  }
  return out;
}

/** 某个公告日/报告期是否属于年报 */
function isAnnual(r: FinancialRow): boolean {
  if (r.reportType === 'ANNUAL') return true;
  // 报告期落在 12-31 一律视为年报（数据源缺 report_type 时的兜底，不看数字猜）
  return String(r.reportDate).endsWith('-12-31');
}

/** 金额转人话（亿/万），null / undefined / 空值返回 '—' —— 绝不把「没有数」显示成 0 */
export function moneyText(v: number | null | undefined): string {
  // ★ Number(null) === 0、Number('') === 0：直接 Number(v) 会把「没有数」悄悄显示成
  //   「0 元」，正是本函数要防的事。必须先显式挡掉空值，再谈数值转换。
  if (v === null || v === undefined || String(v).trim() === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (abs >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  return `${n.toFixed(0)} 元`;
}

/**
 * 取「截至 asOf 当时可知」的财报快照。
 *
 * @param rows  该股票的全部财报行（顺序不限）
 * @param asOf  交易日 `YYYY-MM-DD`
 */
export function snapshotAt(rows: readonly FinancialRow[], asOf: string): FinancialSnapshot {
  const cut = String(asOf ?? '').slice(0, 10);
  const code = rows.length ? rows[0]!.code : '';
  const empty: FinancialSnapshot = {
    code,
    latestReportDate: '',
    latestNoticeDate: '',
    netProfit: null,
    parentEquity: null,
    annuals: [],
    known: false,
  };
  if (!cut) return empty;

  // ★ 只认「公告日 ≤ asOf」的行；公告日缺失的行不参与时点判定（不能猜它什么时候公开）
  const known = rows.filter((r) => {
    const nd = String(r.noticeDate ?? '');
    return nd.length >= 10 && nd <= cut;
  });
  if (!known.length) return empty;

  const sorted = [...known].sort((a, b) => {
    const d = String(a.noticeDate).localeCompare(String(b.noticeDate));
    if (d !== 0) return d;
    return String(a.reportDate).localeCompare(String(b.reportDate));
  });
  const latest = sorted[sorted.length - 1]!;

  // 净资产取「最新一期有值的」（最新一期可能只披露了收入，没披露权益）
  let equity: number | null = null;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const v = sorted[i]!.parentEquity;
    if (Number.isFinite(Number(v))) {
      equity = Number(v);
      break;
    }
  }

  // 最近两个**年报**：按报告期去重后取最新两个
  const annualMap = new Map<string, FinancialRow>();
  for (const r of sorted) {
    if (!isAnnual(r)) continue;
    if (!Number.isFinite(Number(r.netProfit))) continue;
    annualMap.set(String(r.reportDate), r);
  }
  const annuals = [...annualMap.values()]
    .sort((a, b) => String(a.reportDate).localeCompare(String(b.reportDate)))
    .slice(-2)
    .map((r) => ({
      reportDate: String(r.reportDate),
      noticeDate: String(r.noticeDate),
      netProfit: Number(r.netProfit),
    }));

  return {
    code: latest.code,
    latestReportDate: String(latest.reportDate),
    latestNoticeDate: String(latest.noticeDate),
    netProfit: Number.isFinite(Number(latest.netProfit)) ? Number(latest.netProfit) : null,
    parentEquity: equity,
    annuals,
    known: true,
  };
}

/**
 * 财报口径判定。
 *
 * 两条判据都是交易所明文规则，不含我自己的推断：
 *   · 连亏两年：最近两个已公告年报归母净利润均为负；
 *   · 净资产为负：最新已公告一期归母股东权益 < 0。
 *
 * `known=false` 时 `excluded` 恒为 false —— 不知道就不排除，但理由里必须写明「不知道」。
 */
export function verdictOf(
  rows: readonly FinancialRow[],
  asOf: string,
  opts: FinancialGuardOptions = {},
): FinancialVerdict {
  const snap = snapshotAt(rows, asOf);
  const wantLoss = opts.excludeTwoYearLoss !== false;
  const wantEquity = opts.excludeNegativeEquity !== false;

  if (!snap.known) {
    return {
      twoYearLoss: false,
      negativeEquity: false,
      known: false,
      excluded: false,
      reason: '无截至该日已公告的财报数据 → 无法判定（不排除，但计入「财报未知」）',
    };
  }

  const twoYearLoss =
    snap.annuals.length >= 2
    && Number(snap.annuals[1]!.reportDate.slice(0, 4)) - Number(snap.annuals[0]!.reportDate.slice(0, 4)) === 1
    && snap.annuals.every((a) => Number.isFinite(Number(a.netProfit)) && Number(a.netProfit) < 0);
  const negativeEquity = snap.parentEquity !== null && snap.parentEquity < 0;

  const why: string[] = [];
  if (twoYearLoss && wantLoss) {
    why.push(
      `连亏两年（${snap.annuals.map((a) => `${a.reportDate.slice(0, 7)} 年报 ${moneyText(a.netProfit)}`).join('、')}，`
        + `公告日 ${snap.annuals.map((a) => a.noticeDate.slice(0, 10)).join(' / ')}）`,
    );
  }
  if (negativeEquity && wantEquity) {
    why.push(`净资产为负（${snap.latestReportDate.slice(0, 7)} 归母权益 ${moneyText(snap.parentEquity)}）`);
  }

  const excluded = why.length > 0;
  return {
    twoYearLoss,
    negativeEquity,
    known: true,
    excluded,
    reason: excluded
      ? why.join('；')
      : `财报口径通过（${snap.latestReportDate.slice(0, 7)} 归母权益 ${moneyText(snap.parentEquity)}、`
        + `净利润 ${moneyText(snap.netProfit)}）`,
  };
}

/** 便捷版：已建索引时直接吃 Map（选股层全市场扫描用，避免每股都过滤一遍全量数组） */
export function verdictOfIndexed(
  index: Map<string, FinancialRow[]>,
  code: string,
  asOf: string,
  opts: FinancialGuardOptions = {},
): FinancialVerdict {
  return verdictOf(index.get(code) ?? [], asOf, opts);
}
