/**
 * v0.9.65 · 诊断工具「最近一次结论」持久化仓。
 *
 * 背景：共振榜 / 样本外检验 / 参数稳健性的结果原来只存在各自 service 的**进程内存**里。
 * 用户跑完后一旦重启软件（或 data:pullHistory 静默清了缓存），策略健康度总览的三项
 * 就全部退回「未评估」，看起来像「刷新汇总不更新」。
 *
 * 口径（诚实优先）：
 *  - 用**独立** electron-store 文件 health-snapshots.json，避免与 scheduler/display
 *    共用的 config.json 互相覆盖；
 *  - 每条快照带 `version` 数据指纹（barTo / barCount / dataSource / adjust / poolLimit），
 *    与三个 service 的 cacheKey 同源；**数据一变即判 stale，绝不把旧结论当有效证据**；
 *  - 内存 cache 命中优先（本次运行），否则尝试盘上恢复（上次运行）；
 *  - 全部只读事实，不产生预测、不改任何回测口径、不接真实资金。
 */
import Store from 'electron-store';
import { dataService } from './dataService';

export type ToolKind = 'resonance' | 'walkForward' | 'paramRobustness';

export interface ToolResultMeta {
  /** memory=本次运行内存命中 / disk=重启后从盘恢复 / none=无有效结论 / stale=数据已变、结论作废 */
  source: 'memory' | 'disk' | 'none' | 'stale';
  /** ISO 时间戳；无快照时为 null */
  savedAt: string | null;
  /** 数据指纹是否与当前一致 */
  stale: boolean;
}

interface Snapshot<T> {
  kind: ToolKind;
  savedAt: string;
  version: string;
  result: T;
}

interface StoreSchema {
  snapshots: Partial<Record<ToolKind, Snapshot<unknown>>>;
}

const store = new Store<StoreSchema>({
  name: 'health-snapshots',
  defaults: { snapshots: {} },
});

/** 与三个 service 的 cacheKey 同源；amountCoverage 刻意不入指纹（成交额回填不改 OHLCV/池口径） */
export function dataVersion(): string {
  const st = dataService.getStatus();
  return [
    st.barTo ?? '',
    st.barCount ?? 0,
    st.dataSource ?? '',
    st.adjust ?? '',
    dataService.poolLimit(),
  ].join('|');
}

function readAll(): Partial<Record<ToolKind, Snapshot<unknown>>> {
  return store.get('snapshots') ?? {};
}

export function saveSnapshot<T>(kind: ToolKind, result: T): void {
  try {
    const all = readAll();
    all[kind] = {
      kind,
      savedAt: new Date().toISOString(),
      version: dataVersion(),
      result,
    } as Snapshot<unknown>;
    store.set('snapshots', all);
  } catch (e) {
    // 落盘失败不能拖垮工具本身；下次运行仍可用内存结论
    // eslint-disable-next-line no-console
    console.warn(`[healthSnapshot] 保存 ${kind} 快照失败`, e);
  }
}

export function loadSnapshot<T>(kind: ToolKind): {
  result: T;
  savedAt: string;
  stale: boolean;
} | null {
  const s = readAll()[kind];
  if (!s) return null;
  return {
    result: s.result as T,
    savedAt: s.savedAt,
    stale: s.version !== dataVersion(),
  };
}

/** 供总览页展示「结论从哪来、什么时候跑的」；不参与任何判定 */
export function snapshotMeta(kind: ToolKind, inMemory: boolean): ToolResultMeta {
  if (inMemory) return { source: 'memory', savedAt: null, stale: false };
  const s = readAll()[kind];
  if (!s) return { source: 'none', savedAt: null, stale: false };
  const stale = s.version !== dataVersion();
  return {
    source: stale ? 'stale' : 'disk',
    savedAt: s.savedAt,
    stale,
  };
}

/** 明确作废（数据更新时由 service 的 clearCache 调用），留痕可查 */
export function clearSnapshot(kind: ToolKind): void {
  try {
    const all = readAll();
    delete all[kind];
    store.set('snapshots', all);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(`[healthSnapshot] 作废 ${kind} 快照失败`, e);
  }
}

/**
 * v0.9.65：策略参数/预设变更后，把三个工具的盘上结论全部作废。
 *
 * ★ 根因：dataVersion() 只覆盖「行情数据」（barTo/barCount/源/复权/池上限），
 *   不覆盖「策略配置」。用户改了止损、权重、启用开关后，数据指纹一个字都没变，
 *   旧快照就会被当成有效证据恢复 —— 等于拿旧参数的结论给新参数背书。
 *   这里由 ipc-router 的 strategy:configSave / applyPreset 显式调用，
 *   与 dataVersion 的 stale 判定构成双保险（一个管配置、一个管数据）。
 */
export function clearAllSnapshots(): void {
  try {
    store.set('snapshots', {});
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn('[healthSnapshot] 清空全部快照失败', e);
  }
}
