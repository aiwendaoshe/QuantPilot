import log from 'electron-log';
import type { StrategyId } from '../../shared/types/signal';
import type { JournalSourceFilter } from '../../shared/types/signalJournal';
import type { EntryPlan, EntryCheckResult, HistoryComparison } from '../../shared/types/entryCheck';
import { DEFAULT_ENTRY_PLAN } from '../../shared/types/entryCheck';
import type { IpcRequestMap } from '../../shared/types/ipc';
import { dataService } from './dataService';
import { checkEntry } from '../../../strategy/entryCheck';
import { computeReview } from '../../../strategy/journalFacts';
import { buildHistoryComparison } from '../../../strategy/historyComparison';

/**
 * 入场体检编排层（v0.9.35）：自己不算数学、不写 SQL。
 *   check  → 取截至 asOf 的日 K → strategy/entryCheck.ts 纯函数
 *   history→ 复用 computeReview 的口径 → strategy/historyComparison.ts 纯函数
 *
 * 铁律：两个方法都只输出事后诊断与历史统计，绝不输出「建议买入 / 适合入场 / 目标价」。
 * 所有免责声明由纯函数自带，渲染层不得删改。
 */
type CheckReq = IpcRequestMap['entry:check'];
type HistoryReq = IpcRequestMap['entry:history'];

function clampInt(v: number | undefined, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function check(req: CheckReq | undefined): EntryCheckResult | null {
  const code = String(req?.code ?? '').trim();
  if (!code) throw new Error('缺少股票代码');
  const series = dataService.getSeries(code);
  if (!series || !series.bars.length) return null;

  // asOf 只做「截至该日」截断，绝不读取之后的 K 线：无未来函数
  const asOf = String(req?.asOf ?? '').trim();
  const bars = asOf ? series.bars.filter((b) => b.date <= asOf) : series.bars;
  if (!bars.length) return null;

  const incoming = req?.plan;
  const plan: EntryPlan = {
    stopLossPct: clampPct(incoming?.stopLossPct, DEFAULT_ENTRY_PLAN.stopLossPct, 0.5),
    positionPct: clampPct(incoming?.positionPct, DEFAULT_ENTRY_PLAN.positionPct, 1),
    holdDays: clampInt(incoming?.holdDays, DEFAULT_ENTRY_PLAN.holdDays, 1, 250),
  };
  const result = checkEntry(bars, series.meta, plan);
  log.info(`[entryCheck] ${code} 截至 ${bars[bars.length - 1]!.date}：形态完备度 ${result?.completeness ?? '-'}，风险提示 ${result?.riskFlags.length ?? 0} 条（非买卖建议）`);
  return result;
}

/** 百分比输入：界面填 5 表示 5%，存 0.05；上限 50% 防止荒唐值 */
function clampPct(v: number | undefined, fallback: number, maxPct: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const ratio = n > 1 ? n / 100 : n;
  return Math.max(0, Math.min(maxPct / 100, ratio));
}

function history(req: HistoryReq | undefined): HistoryComparison {
  const strategyId = String(req?.strategyId ?? '') as StrategyId;
  if (!strategyId) throw new Error('缺少策略 id');
  const horizon = clampInt(req?.horizon, 20, 1, 60);
  const sourceFilter: JournalSourceFilter = req?.source ?? 'all';
  // 与主记分卡走同一个 computeReview，收益/基准/verdict 口径零漂移
  const review = computeReview(dataService.journalQuery(), horizon, sourceFilter);
  return buildHistoryComparison(review, strategyId);
}

export const entryCheckService = { check, history };
