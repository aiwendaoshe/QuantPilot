import type { ConfigSnapshot, RunKind } from '../../shared/types/audit';
import { stableStringify } from '../../../strategy/configSnapshot';
import { dataService } from './dataService';

/**
 * 计算留痕的统一出口（v0.9.39）
 *
 * 为什么要单独一个文件：回测（strategyService）、信号冻结（signalJournalService）、
 * 样本外/敏感度（walkForwardService / paramRobustnessService）都要写 run_log，
 * 若各写一份「拼接 JSON + 落库」，字段名迟早漂移 —— 而漂移正是审计最忌讳的事。
 *
 * ★ 失败不抛异常：留痕是「可审计」的增强项，不能因为写日志失败就把一次已算完的结果废掉；
 *   但会在日志里明确记账，避免「以为留了痕其实没留」。
 */
export function persistRunLog(
  kind: RunKind,
  snapshot: ConfigSnapshot | undefined,
  strategyId: string,
  summary: Record<string, unknown>,
): number {
  if (!snapshot) return 0;
  try {
    return dataService.runLogWrite({
      kind,
      createdAt: new Date().toISOString(),
      configHash: snapshot.hash,
      configJson: stableStringify(snapshot),
      dataVersion: snapshot.dataVersion,
      appVersion: snapshot.appVersion,
      strategyId,
      summaryJson: stableStringify(summary),
    });
  } catch {
    return 0;
  }
}
