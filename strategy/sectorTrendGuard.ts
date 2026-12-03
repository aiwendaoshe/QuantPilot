/**
 * v0.9.62 修复4 · 质量成长策略择时叠加：行业趋势门禁（实验）
 *
 * ★ 已实证的数据前提（勿重复调研）：
 *   1. stocks.industry 生产库覆盖 0；行业标签只存在于 financial_factors.industry
 *      （东财 BOARD_NAME，报告期自带），qualityGrowthPortfolio.ts 会把 industry 带进候选。
 *      → 本模块不自行查库，code→industry 映射由调用方注入。
 *   2. sector_daily 只有 change_pct（当日行业等权收益 %），**没有指数收盘点位**，
 *      所以「行业指数 MA20」不能按点位直接算。这里把 change_pct 逐日累乘成
 *      「行业等权净值」序列（起点 1），再对该净值序列求 MA20。
 *   3. derived 源有 765 个交易日，但成分是当前快照 → 存在幸存者偏差；
 *      live 源只有 1 天（2026-12-02）→ 不足以单独算 MA20。
 *   4. 净值序列不是交易所官方行业指数点位，只是当前成分等权收益的回测代理。
 *
 * ★ 右界铁律：isAboveMa20(sectorId, date) 只用严格早于 date 的点（date < 决策日），
 *   当日及未来数据一律不可见；样本不足返回 null（不放行）。
 *
 * ★ 属实验结果：不接真实资金，不构成投资建议。
 */

export interface IndustryTrendRow {
  date: string; // 'YYYY-MM-DD'
  sectorId: string;
  changePct: number; // 当日行业等权收益，单位 %
}

export interface IndustryTrendPoint {
  date: string;
  /** 由 change_pct 累乘得到的等权净值，基准 1 */
  equity: number;
}

/** buildIndustryTrend 的返回值：按板块分组的净值序列 + MA20 判定 */
export interface IndustryTrend {
  readonly bySector: ReadonlyMap<string, readonly IndustryTrendPoint[]>;
  /** null = 无板块数据/样本不足/数值异常（不放行）；true/false = 严格在/不在 MA 之上 */
  isAboveMa20(sectorId: string, date: string, lookback?: number): boolean | null;
}

/** 供 QualityGrowth 注入的最小门禁接口（结构化类型，便于专项测试注入假实现） */
export interface TrendGuard {
  /**
   * 某 code 所属行业在 date 当天是否站在 MA 之上。
   * null = 无行业映射 / 无历史 / 样本不足 —— 调用方一律按「不放行」处理。
   */
  industryAboveMa20(code: string, date: string, lookback?: number): boolean | null;
}

/** 二分求「第一个 date >= signalDate」的下标：左半区间全部严格早于 signalDate */
function firstAtOrAfter(pts: readonly IndustryTrendPoint[], signalDate: string): number {
  let lo = 0;
  let hi = pts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid]!.date < signalDate) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 把 sector_daily 的 change_pct 行按 sectorId 累乘成净值序列。
 * 基准净值 1 位于第一行之前；第 i 行 equity = equity(i-1) * (1 + changePct_i / 100)。
 * 入参不改变；无效行（缺日期/板块、非有限收益）静默丢弃。
 */
export function buildIndustryTrend(rows: readonly IndustryTrendRow[]): IndustryTrend {
  const grouped = new Map<string, IndustryTrendRow[]>();
  for (const r of rows) {
    if (!r || !r.date || !r.sectorId || !Number.isFinite(r.changePct)) continue;
    let list = grouped.get(r.sectorId);
    if (!list) { list = []; grouped.set(r.sectorId, list); }
    list.push(r);
  }

  const bySector = new Map<string, IndustryTrendPoint[]>();
  for (const [sectorId, list] of grouped) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    let equity = 1;
    const pts: IndustryTrendPoint[] = [];
    for (const r of list) {
      equity *= 1 + r.changePct / 100;
      pts.push({ date: r.date, equity });
    }
    bySector.set(sectorId, pts);
  }

  const isAboveMa20 = (sectorId: string, date: string, lookback = 20): boolean | null => {
    const pts = bySector.get(sectorId);
    if (!pts || !date || lookback <= 0) return null;
    // ★ 未来函数闸门：右界严格 < date，当日及之后的点一律不可见
    const end = firstAtOrAfter(pts, date);
    if (end < lookback) return null;
    let sum = 0;
    for (let i = end - lookback; i < end; i++) sum += pts[i]!.equity;
    const ma = sum / lookback;
    const lastEquity = pts[end - 1]!.equity;
    if (!Number.isFinite(ma) || !Number.isFinite(lastEquity) || ma <= 0) return null;
    return lastEquity > ma; // 「在 MA20 之上」取严格大于；相等视为不放行
  };

  return { bySector, isAboveMa20 };
}

/**
 * 用 code→industry 映射把净值序列包装成 TrendGuard。
 * 支持 Map 或普通对象；映射缺失 / 行业不存在 / 样本不足一律返回 null（不放行）。
 */
export function industryGateOf(
  trend: IndustryTrend,
  codeToIndustry: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): TrendGuard {
  const lookup = (code: string): string | undefined =>
    codeToIndustry instanceof Map
      ? codeToIndustry.get(code)
      : (codeToIndustry as Readonly<Record<string, string>>)[code];

  return {
    industryAboveMa20(code, date, lookback = 20) {
      const sectorId = lookup(code);
      if (!sectorId) return null;
      return trend.isAboveMa20(sectorId, date, lookback);
    },
  };
}
