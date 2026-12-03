// 全市场共振排行服务（v0.9.23）：Worker 优先、主进程兜底，结果与扫描输入指纹缓存。
// 与 strategyService 的选股缓存同理：K 线没变、池上限没变，重扫在数学上不会得到不同结果。
import log from 'electron-log';
import { computeResonanceRank } from '../../../strategy/resonance';
import { openPoolDb } from '../../../strategy/dbPool';
import { computeService } from './computeService';
import { dataService } from './dataService';
import { saveSnapshot, loadSnapshot, snapshotMeta, clearSnapshot } from './healthSnapshotStore';
import type { ResonanceRankResult } from '@shared/types/ipc';

interface RankCache {
  key: string;
  result: ResonanceRankResult;
}

/** 内存缓存 + 并发锁（连点「重新扫描」只跑一次） */
let cache: RankCache | null = null;
let task: Promise<ResonanceRankResult> | null = null;

/** 审计修复 2026-11-29：与 screenKeyOf 对齐，补全所有影响结果的输入维度 */
function cacheKey(req?: { topN?: number; asOf?: string }): string {
  const st = dataService.getStatus();
  return [
    st.barTo ?? '',
    st.barCount ?? 0, // 补 K：同 barTo 下补数/就地修正也会改变结果
    dataService.poolLimit(),
    st.dataSource ?? '', // 换源口径
    st.adjust ?? '', // 复权口径
    req?.topN ?? '',
    req?.asOf ?? '',
  ].join('|');
}

async function get(
  req: { force?: boolean; topN?: number; asOf?: string } | undefined,
): Promise<ResonanceRankResult> {
  const force = req?.force === true;
  const key = cacheKey(req);

  // 并发锁放缓存前：同时点两次只跑一次
  if (task) return task;
  if (!force && cache && cache.key === key) {
    return { ...cache.result, cached: true };
  }

  task = (async (): Promise<ResonanceRankResult> => {
    const dbPath = dataService.dbPath();
    const limit = dataService.poolLimit();
    let result: ResonanceRankResult | null = null;

    const res = await computeService.call({
      kind: 'resonanceRank',
      dbPath,
      limit,
      topN: req?.topN,
      asOf: req?.asOf,
    });
    if (res && res.ok && res.kind === 'resonanceRank') {
      result = res.result;
      log.info(
        `[resonance] Worker 扫描完成：扫 ${result.scanned} 只 / 合格 ${result.eligible} 只 / 日期 ${result.date}`,
      );
    } else if (res && !res.ok) {
      log.warn('[resonance] Worker 扫描失败，回退主进程:', res.error);
    }

    // Worker 不可用（打包缺失/异常/超时）→ 主进程同步兜底：同一实现，结果口径一致，只是会卡 UI
    if (!result) {
      log.warn('[resonance] 使用主进程兜底扫描（可能较慢）');
      result = computeResonanceRank(openPoolDb(dbPath), {
        limit,
        topN: req?.topN,
        asOf: req?.asOf,
      });
    }

    cache = { key: cacheKey(req), result };
    // v0.9.65：结论持久化（带数据版本），重启后健康度总览仍能读到
    saveSnapshot('resonance', result);
    return result;
  })();

  try {
    return await task;
  } finally {
    task = null;
  }
}

/** 数据变动（拉新 K 线/换源）时显式作废：内存 + 盘上快照一起清，双保险 */
function invalidate(): void {
  cache = null;
  clearSnapshot('resonance');
  log.info('[resonance] 缓存与盘上快照已显式作废（数据/口径变动，需重扫）');
}

/**
 * v0.9.27 策略健康度总览专用：**只读，绝不触发重算**。
 * v0.9.65：内存优先；内存为空时从盘上恢复「上次运行」的结论，
 * 但数据版本不一致则判 stale 并返回 null —— 绝不拿旧结论给新数据背书。
 */
function peek(): ResonanceRankResult | null {
  if (cache) return { ...cache.result, cached: true };
  const s = loadSnapshot<ResonanceRankResult>('resonance');
  return s && !s.stale ? s.result : null;
}

/** v0.9.65：供总览页展示来源/时刻/过期状态，不参与判定 */
function peekMeta() {
  return snapshotMeta('resonance', cache !== null);
}

export const resonanceService = { get, peek, peekMeta, invalidate };
