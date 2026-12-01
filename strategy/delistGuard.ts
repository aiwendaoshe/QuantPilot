import type { DailyBar } from '../src/shared/types/stock';

/**
 * 退市口径守卫（v0.9.44）—— 纯函数、零 IO。
 *
 * ★ 为什么单独抽一层：v0.9.41 在回测里做了一次「退市整理期」建模，v0.9.44 又要给
 *   ① 退市整理期首日无涨跌幅限制（成交判定）、② 选股层排除 ST / 退市整理标的（策略口径）
 *   各写一遍。三处判定如果各写一套，「同一只票在回测里算整理期、在 paper 里不算」这种
 *   自相矛盾就会发生，而且**不会报错**——只是两条口径悄悄分叉。所以窗口判定只留这一份。
 *
 * ★ 数据事实（沪深现行规则，2020 年退市新规后）：
 *   · 退市整理期 = 15 个交易日（此前主板 30 个）；
 *   · **整理期首日无价格涨跌幅限制**，次日起恢复 ±10%（科创板/创业板 ±20%）；
 *   · 首日盘中的临时停牌（涨跌 30% / 60% 各停一次）本模型**不建模**——日 K 看不出停牌次数。
 *
 * ★ 判定前提（宁可少判，也不多判）：
 *   只有 `stocks.out_date` 有值、且该股**最后一根 K 线与退市日的间隔 ≤ 10 个自然日**时，
 *   才承认「数据末尾这一段就是退市整理期」。数据被截断（只抓到 2024 年、退市日在 2025 年）
 *   时一律不宣称整理期——不知道就不假设，否则会凭空给正常股票加上不存在的约束。
 */

/** 退市整理期长度（交易日）。2020 年退市新规后主板/创业板/科创板统一 15 个 */
export const DEFAULT_DELIST_TAIL_DAYS = 15;

/**
 * 「数据末尾 ≈ 退市日」的最大容差（自然日）。
 * 超过这个间隔说明数据没跑到退市日附近（被截断），不能把尾部当整理期。
 */
export const DELIST_END_TOLERANCE_DAYS = 10;

/**
 * 名称是否为风险警示 / 退市整理标的。
 *
 * 判据只有两条，都是交易所命名规则里**强制带**的字样：
 *   · 含 `ST`（`ST` / `*ST` / `SST` / `S*ST` 全覆盖）→ 风险警示股，涨跌幅 5%（主板旧规）/ 10%（2025-06-27 起）；
 *   · 含 `退`（退市整理期统一命名为「XX退」）→ 整理期标的，退市几乎已成定局。
 *
 * ★ 不猜的部分：靠「股价跌破 1 元」「市值过小」这类指标去推断「可能退市」，
 *   那是预测而不是事实，本函数不做。
 */
export function isRiskName(name: string | null | undefined): boolean {
  const n = String(name ?? '').toUpperCase();
  if (!n) return false;
  if (n.includes('ST')) return true;
  return n.includes('退');
}

function daysBetweenIso(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.NaN;
  return Math.round((tb - ta) / 86400000);
}

/** 退市整理期窗口 */
export interface DelistWindow {
  /** 整理期全部交易日（升序） */
  dates: string[];
  /** 整理期首日 —— **该日无涨跌幅限制** */
  firstDay: string;
  /** 该股最后一根 K 线日期 */
  lastBarDate: string;
  /** 退市日（数据源给的 out_date） */
  outDate: string;
  /** 判定依据（写进留痕，事后能回答「凭什么说它在整理期」） */
  basis: string;
}

/**
 * 解析退市整理期窗口。判定不成立时返回 `null`（**不抛异常、不做保守假设**）。
 *
 * @param dates 该股全部（或至少最近 N 根）交易日期，**升序**
 * @param outDate 退市日 `YYYY-MM-DD`；空 = 在市或未知
 * @param tailDays 整理期长度（交易日）
 */
export function resolveDelistWindow(
  dates: readonly string[],
  outDate: string | null | undefined,
  tailDays = DEFAULT_DELIST_TAIL_DAYS,
): DelistWindow | null {
  const out = String(outDate ?? '').trim();
  if (!out) return null;
  const ds = dates.filter((d) => Boolean(d));
  if (ds.length === 0) return null;

  const last = ds[ds.length - 1]!;
  const gap = Math.abs(daysBetweenIso(last, out));
  if (!Number.isFinite(gap) || gap > DELIST_END_TOLERANCE_DAYS) return null;

  // 允许 1（用户显式声明「只有最后一天算整理期」时不该被静默改成 2）
  const n = Math.max(1, Math.floor(Number(tailDays) || DEFAULT_DELIST_TAIL_DAYS));
  // 数据本身不足 n 根时，「最后 n 根」等于全部历史 —— 那首日就是上市首日，
  // 把上市首日当成整理期首日会把「新股首日无涨跌幅」和我们想建模的东西混为一谈。
  if (ds.length <= n) return null;

  const tail = ds.slice(-n);
  return {
    dates: tail,
    firstDay: tail[0]!,
    lastBarDate: last,
    outDate: out,
    basis: `数据末根 ${last} 距退市日 ${out} 共 ${gap} 个自然日（≤${DELIST_END_TOLERANCE_DAYS}），`
      + `取最后 ${n} 个交易日为整理期，首日 ${tail[0]}`,
  };
}

/** 便捷版：直接吃 K 线数组（回测/选股池里都是这个形态） */
export function resolveDelistWindowOfBars(
  bars: readonly DailyBar[],
  outDate: string | null | undefined,
  tailDays = DEFAULT_DELIST_TAIL_DAYS,
): DelistWindow | null {
  if (bars.length === 0) return null;
  return resolveDelistWindow(bars.map((b) => b.date), outDate, tailDays);
}

/**
 * 某个交易日在该股上是否**无涨跌幅限制**。
 *
 * 目前只有一种情形会返回 true：**退市整理期首日**。
 * （新股上市首日、科创板/创业板新股前 5 日也无限制，但本项目不交易上市首日的标的，
 *   且检测它们需要 ipo_date —— 那属于另一个口径，未纳入本函数，见文档「未建模」。）
 */
export function isNoPriceLimitDay(
  win: DelistWindow | null | undefined,
  date: string,
): boolean {
  if (!win || !date) return false;
  return win.firstDay === date;
}

/** 只要「首日」这一个值时的轻量版（回测/结算里已缓存首日，不必构造整个窗口对象） */
export function isNoLimitDate(firstDay: string | null | undefined, date: string): boolean {
  if (!firstDay || !date) return false;
  return firstDay === date;
}

/** 某个交易日是否落在退市整理期内（含首日） */
export function inDelistWindow(win: DelistWindow | null | undefined, date: string): boolean {
  if (!win || !date) return false;
  return win.dates.includes(date);
}
