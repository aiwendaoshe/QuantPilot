/**
 * v0.9.62 · 时点一致性（point-in-time）护栏
 *
 * ★ 实证前提（不是假设）：Node 生产写库路径 `pullRunner.ts` 对 `date < 锚点` 的历史行**直接跳过**，
 *   只 UPSERT 锚点日、INSERT 新日期。因此库里的日 K 是「sticky as-observed」序列：
 *   每一根保留的是它被拉取当时所见的复权口径，而不是每次都按最新复权因子重算。
 *   所以历史 T 日之前的价格序列不会因为 T 日之后发生分红而被改写 —— 主子担心的
 *   「每天拉最新前复权覆盖历史」在 Node 路径不成立。
 *
 * ★ 仍能出事的三个口子，本模块逐一堵住：
 *   ① 有人改用「全量重灌 / INSERT OR REPLACE」把历史改写成最新 qfq → assertNoHistoryRewrite；
 *   ② 因子/回测传入了决策日之后的 K 线 → pointInTimeBars / assertNoFutureBars；
 *   ③ 行被改写却没人知道 → 可选 fetched_date 列 + auditPointInTime（迁移脚本落列后生效）。
 *
 * ★ 不能伪造的边界：库中 legacy 行的 fetched_date 为空（迁移时无法知道真实拉取日），
 *   auditPointInTime 会把它们计入 unverifiable，**不会**把它们当成「已证明无未来函数」。
 *
 * 全程 paper / 离线研究，不接真实资金，不构成投资建议。
 */
import type { DailyBar } from '../src/shared/types/stock';

/** 可在库里带拉取日标记的行（迁移脚本添加 fetched_date 列后才有值） */
export type PointInTimeBar = DailyBar & { fetchedDate?: string };

export const POINT_IN_TIME_POLICY =
  'sticky-as-observed：历史日 K 一旦写入不再覆盖；决策日只使用 date<=T 的行。';

/** 只保留决策日及之前的 K 线；不修改入参 */
export function pointInTimeBars(bars: readonly PointInTimeBar[], decisionDate: string): PointInTimeBar[] {
  return bars.filter((b) => Boolean(b?.date) && b.date <= decisionDate);
}

/** 硬断言：任何一根 K 线都不能晚于决策日 */
export function assertNoFutureBars(bars: readonly PointInTimeBar[], decisionDate: string): void {
  const bad = bars.find((b) => Boolean(b?.date) && b.date > decisionDate);
  if (bad) {
    throw new Error(`未来函数：bars 中出现 ${bad.date}，晚于决策日 ${decisionDate}`);
  }
}

/**
 * 硬断言：本次要写入的行不能改写到锚点日之前的历史。
 * anchorDate 为空时表示「全库重灌」—— 任何行都不允许被覆盖。
 */
export function assertNoHistoryRewrite(
  incoming: readonly { date: string }[],
  anchorDate?: string,
): void {
  for (const b of incoming) {
    if (!anchorDate || b.date < anchorDate) {
      throw new Error(
        `禁止改写历史日 K：${b.date}${anchorDate ? ` 早于锚点 ${anchorDate}` : '（全库重灌）'}`,
      );
    }
  }
}

export interface PointInTimeAudit {
  decisionDate: string;
  used: number;
  latestBarDate: string;
  futureCount: number;
  /** 行的拉取日晚于决策日 —— 该行不可能是当时看到的价格 */
  fetchedAfterCount: number;
  /** legacy 行无拉取日标记，无法自证 */
  unverifiable: number;
  ok: boolean;
}

/**
 * 审计「在 decisionDate 当天能看到的价格序列」是否自洽。
 * ★ strict=true 时，只要出现 fetchedDate > decisionDate 或无法验证的行就判不通过；
 *   strict=false（默认，兼容 legacy 库）只硬查未来 K 线，其余如实计数。
 */
export function auditPointInTime(
  bars: readonly PointInTimeBar[],
  decisionDate: string,
  strict = false,
): PointInTimeAudit {
  const used = pointInTimeBars(bars, decisionDate);
  const futureCount = bars.length - used.length;
  let fetchedAfterCount = 0;
  let unverifiable = 0;
  for (const b of used) {
    if (!b.fetchedDate) {
      unverifiable += 1;
    } else if (b.fetchedDate > decisionDate) {
      fetchedAfterCount += 1;
    }
  }
  return {
    decisionDate,
    used: used.length,
    latestBarDate: used.length ? used[used.length - 1]!.date : '',
    futureCount,
    fetchedAfterCount,
    unverifiable,
    ok: futureCount === 0 && (!strict || (fetchedAfterCount === 0 && unverifiable === 0)),
  };
}
