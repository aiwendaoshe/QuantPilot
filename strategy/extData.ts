import type {
  UnlockRow,
  IndexBar,
  MarketCapRow,
  UnlockHint,
  CapTier,
} from '../src/shared/types/decision';

/**
 * 扩展数据源解析 + 未来函数审查（v0.9.38）——纯函数，零 IO、零 Electron 依赖。
 *
 * 三类真实数据（东方财富，2026-12-01 用 --noproxy '*' 直连实测 HTTP 200 真实数据）：
 *   ① 解禁日历 datacenter-web RPT_LIFT_STAGE：FREE_DATE 是**事前公开的解禁日程**，
 *      不是行情数据。作为「临近解禁风险提示」合法（今天就能查到未来解禁安排），
 *      但绝不参与任何信号评分 / 回测收益 / 前瞻标签——见 auditNoLookAhead。
 *   ② 指数日 K push2his klines：严格 asOf 截断（date <= asOf），绝不读未来 bar。
 *   ③ 个股市值 push2：★ 单只 stock/get 是 f116/f117 有值、f20/f21 空；
 *      批量 ulist.np 反过来 f20/f21 有值、f116/f117=0。解析器必须兼容两者。
 *
 * ★ 绝不伪造：解析失败/空信封一律返回 [] 或抛错，由服务层如实回传，UI 如实展示。
 */

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) && x !== 0 ? x : null;
};

/** '2026-12-02 00:00:00' → '2026-12-02'；非法返回 null */
function dateOnly(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const d = v.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

/** 东财 datacenter { success, result: { data: [...] } } 信封 */
export function parseUnlockPayload(raw: string): UnlockRow[] {
  const parsed = JSON.parse(raw) as {
    /** ★ 实测东财 datacenter 成功信封常不带 success 字段（只有 version + result），
     *  因此不能以 `!success` 判失败；只有显式 success===false 才算失败。 */
    success?: boolean;
    result?: { data?: Record<string, unknown>[] } | null;
    message?: string;
  };
  if (parsed.success === false || !parsed.result || !Array.isArray(parsed.result.data)) {
    // 空信封（如按 code 过滤无结果）返回空数组，不伪造、不抛异常中断整批
    return [];
  }
  const out: UnlockRow[] = [];
  for (const r of parsed.result.data) {
    const freeDate = dateOnly(r['FREE_DATE']);
    const code = String(r['SECURITY_CODE'] ?? '').trim();
    if (!freeDate || !code) continue;
    out.push({
      code,
      name: String(r['SECURITY_NAME_ABBR'] ?? ''),
      freeDate,
      liftMarketCapWan: n(r['LIFT_MARKET_CAP']),
      freeRatio: n(r['FREE_RATIO']),
      freeSharesType: String(r['FREE_SHARES_TYPE'] ?? ''),
      eutime: String(r['EUTIME'] ?? ''),
    });
  }
  return out;
}

/** push2his klines：每条 'YYYY-MM-DD,开,收,高,低,量,额' */
export function parseIndexKlines(raw: string, indexCode: string): IndexBar[] {
  const parsed = JSON.parse(raw) as {
    rc?: number;
    data?: { klines?: string[] } | null;
  };
  if (!parsed.data || !Array.isArray(parsed.data.klines)) return [];
  const out: IndexBar[] = [];
  for (const line of parsed.data.klines) {
    const p = line.split(',');
    if (p.length < 7) continue;
    const d = dateOnly(p[0]);
    if (!d) continue;
    const [open, close, high, low, volume, amount] = p.slice(1, 7).map(Number);
    if (![open, close, high, low].every(Number.isFinite)) continue;
    out.push({
      indexCode,
      date: d,
      open: open!,
      close: close!,
      high: high!,
      low: low!,
      volume: Number.isFinite(volume) ? volume! : 0,
      amount: Number.isFinite(amount) ? amount! : 0,
    });
  }
  return out;
}

/**
 * push2 市值：兼容 ulist.np（data.diff[]）与 stock/get（data 单项）。
 * 总市值优先 f20 / 回退 f116；流通市值优先 f21 / 回退 f117。
 */
export function parseMarketCapPayload(raw: string, snappedAt: string): MarketCapRow[] {
  const parsed = JSON.parse(raw) as {
    rc?: number;
    data?: Record<string, unknown> | null;
  };
  const d = parsed.data;
  if (!d) return [];
  const rows: Record<string, unknown>[] = Array.isArray(d['diff'])
    ? (d['diff'] as Record<string, unknown>[])
    : [d];
  const out: MarketCapRow[] = [];
  for (const r of rows) {
    const code = String(r['f12'] ?? r['f57'] ?? '').trim();
    if (!code) continue;
    out.push({
      code,
      name: String(r['f14'] ?? r['f58'] ?? ''),
      totalCap: n(r['f20']) ?? n(r['f116']),
      floatCap: n(r['f21']) ?? n(r['f117']),
      snappedAt,
    });
  }
  return out;
}

/** YYYY-MM-DD ± 天数（UTC，避免本地时区跨日误差） */
function shiftDays(d: string, delta: number): string {
  const t = Date.parse(`${d}T00:00:00Z`) + delta * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * 临近解禁提示：只取 freeDate ∈ [asOf, asOf+windowDays]。
 * ★ 未来函数审查第一条：解禁是事前公开日历，仅作风险提示，
 *   每条 note 明确「不参与评分/回测/前瞻」；调用方不得把它喂进任何收益计算。
 */
export function upcomingUnlocks(rows: UnlockRow[], asOf: string, windowDays = 60): UnlockHint[] {
  const end = shiftDays(asOf, windowDays);
  return rows
    .filter((r) => r.freeDate >= asOf && r.freeDate <= end)
    .map((r) => ({
      code: r.code,
      name: r.name,
      freeDate: r.freeDate,
      daysAway: Math.round((Date.parse(`${r.freeDate}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86400000),
      liftMarketCapWan: r.liftMarketCapWan,
      freeRatio: r.freeRatio,
      freeSharesType: r.freeSharesType,
      note: '事前公开的解禁日程，仅作临近风险提示；不参与信号评分、回测收益或前瞻统计。',
    }))
    .sort((a, b) => a.freeDate.localeCompare(b.freeDate));
}

/** ★ 未来函数审查第二条：指数序列严格截至 asOf，绝不读之后的 bar */
export function truncateIndexBars(bars: IndexBar[], asOf: string): IndexBar[] {
  return bars.filter((b) => b.date <= asOf);
}

/** 规模档：按当日成交额（元）分位代理；零前视，用 asOf 当日 daily.amount 即可算 */
export function capTierByAmount(amount: number | null | undefined): CapTier {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount <= 0) return 'UNKNOWN';
  if (amount < 5e7) return 'XS';
  if (amount < 2e8) return 'S';
  if (amount < 8e8) return 'M';
  if (amount < 3e9) return 'L';
  return 'XL';
}

/** 规模档：按当前市值（元）划分，仅用于当期展示，标注时点错配 */
export function capTierByMarketCap(totalCap: number | null | undefined): CapTier {
  if (totalCap === null || totalCap === undefined || !Number.isFinite(totalCap) || totalCap <= 0) return 'UNKNOWN';
  if (totalCap < 3e9) return 'XS';
  if (totalCap < 1e10) return 'S';
  if (totalCap < 3e10) return 'M';
  if (totalCap < 1e11) return 'L';
  return 'XL';
}

/**
 * 未来函数审查（供验证脚本与 UI 自检调用）：
 *   · 解禁提示不得含 freeDate < asOf 的历史事件（历史解禁不当事前提示）；
 *   · 解禁提示必须全部带「不参与评分/回测/前瞻」声明；
 *   · 指数序列不得含任何 date > asOf 的 bar。
 * 返回 violations，空数组 = 通过。
 */
export function auditNoLookAhead(
  unlockHints: UnlockHint[],
  indexBars: IndexBar[],
  asOf: string,
): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  for (const h of unlockHints) {
    if (h.freeDate < asOf) violations.push(`解禁提示含历史事件：${h.code} ${h.freeDate} < ${asOf}`);
    if (!h.note.includes('不参与') || !h.note.includes('前瞻')) {
      violations.push(`解禁提示缺少「不参与评分/回测/前瞻」声明：${h.code}`);
    }
  }
  for (const b of indexBars) {
    if (b.date > asOf) violations.push(`指数序列含未来 bar：${b.indexCode} ${b.date} > ${asOf}`);
  }
  return { ok: violations.length === 0, violations };
}

/** 大盘相对强弱：个股窗口收益 - 指数窗口收益，只用 asOf 截断后的指数；数据不足返回 null */
export function indexRelativeStrength(
  stockBase: number,
  stockEnd: number,
  indexBars: IndexBar[],
  asOf: string,
): number | null {
  const cut = truncateIndexBars(indexBars, asOf);
  if (cut.length < 2 || !(stockBase > 0)) return null;
  const i0 = cut[0]!.close;
  const i1 = cut[cut.length - 1]!.close;
  if (!(i0 > 0)) return null;
  const stockRet = (stockEnd - stockBase) / stockBase;
  const indexRet = (i1 - i0) / i0;
  return stockRet - indexRet;
}
