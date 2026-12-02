/**
 * v0.9.54 板块历史时序类型。
 *
 * ★ 为什么必须有时序：v0.9.53 阶段零审计发现 sectors.change_pct 只有一个 updated_at
 *   （当日快照），sector_members 也是当前成分快照。拿它们回测历史 = 未来函数/幸存者偏差。
 *   本文件定义的是「带交易日 + 来源 + 成分快照日」的可审计历史行。
 */

export type SectorHistorySource = 'derived' | 'live';

/** sector_daily 表的一行（落库形态） */
export interface SectorDailyRow {
  date: string; // 交易日 YYYY-MM-DD
  sectorId: string;
  source: SectorHistorySource;
  changePct: number; // 当日板块等权收益（%）
  amount: number; // 当日成分股成交额合计
  memberCount: number; // 当日有效成分数（有 K 线且 preClose>0）
  asOf: string; // 成分快照日期 YYYY-MM-DD；live 为快照日
  createdAt: string; // 写入时刻 ISO
}

/** 策略可读的板块日收益点 */
export interface SectorDailyPoint {
  date: string;
  changePct: number;
}

/**
 * 注入策略的板块历史上下文。
 * ⚠️ derived 来源使用当前成分快照回溯，成分归属变更无法从现有数据还原 —— 属已知偏差，
 *    必须在报告与策略描述中披露，不得当作 point-in-time 真值对外宣称。
 */
export interface SectorHistoryContext {
  /** sectorId -> 按日期升序的日收益点 */
  bySector: Map<string, SectorDailyPoint[]>;
  /** 个股代码 -> 所属板块 id 列表（当前成分快照） */
  memberOf: Map<string, string[]>;
  /** 成分快照交易日 */
  asOf: string;
  /** 实际使用的数据来源 */
  source: SectorHistorySource;
  /** 回测可见的最后日期（由调用方按回测右界裁切） */
  lastDate: string;
}
