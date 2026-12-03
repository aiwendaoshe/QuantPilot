import type { SectorDailyRow } from '../src/shared/types/sector';

/**
 * 行业/题材热度轮动「状态刻画」（v0.9.67）—— 纯函数，不碰 Electron / 不读库 / 不联网。
 *
 * ★ 红线（不可删改）：这是**技术状态的事后刻画**，不是轮动规律预测、不是涨跌预判、
 *   不是推荐买入名单。「当前谁强、资金往哪集中、切换有多快」是已发生事实的复算；
 *   「明天哪个板块领涨」属于走势预测，本模块不做、也无法承诺质量。
 *
 * ★ 无未来函数：所有窗口严格取 date < asOf 的行；asOf 当日及之后一律不可见。
 * ★ 数据偏差：derived 来源用「当前成分快照 + 库内日 K」回填，成分归属变更无法还原，
 *   属已知幸存者偏差，必须在 UI 如实披露，不得当作 point-in-time 真值。
 */

export interface RotationRow {
  sectorId: string;
  name: string;
  /** 近 lookback 日累计收益（%） */
  momentumPct: number;
  /** 当前动量排名（1 = 最强） */
  rank: number;
  /** lookback 日前的排名（用于看迁移）；0 = 样本不足 */
  prevRank: number;
  /** 排名迁移（prevRank - rank，正=上升） */
  rankChange: number;
  /** 近期日均成交额占全市场板块比例（%），资金聚焦度 */
  amountSharePct: number;
  /** lookback 日前的成交额占比（%） */
  prevAmountSharePct: number;
  /** 占比变化（百分点，正=资金流入） */
  shareChangePct: number;
}

export interface RotationResult {
  /** 刻画所依据的可见最后交易日（< asOf） */
  lastDate: string;
  /** 回看窗口（交易日） */
  lookback: number;
  /** 参与统计的板块数 */
  sectorCount: number;
  /** 可见交易日总数 */
  days: number;
  /** 数据来源（derived/live） */
  source: string;
  /** 板块状态明细（按动量排名升序） */
  rows: RotationRow[];
  /**
   * 轮动速度：相邻两个窗口之间「板块动量排名的平均绝对变动名次」。
   * 高 = 排名剧烈切换（快速轮动）；低 = 排名稳定（抱团/趋势延续）。
   * 这只是速度刻画，不含方向预判。
   */
  rotationSpeed: number;
  /** 资金聚焦度：当前 top3 板块成交额占比之和（%），越高越集中 */
  concentrationTop3: number;
  /** 诚实边界说明（UI 原样展示） */
  disclaimer: string;
  /** 数据偏差提醒（derived 时非空） */
  caveat: string | null;
}

const DISCLAIMER =
  '轮动状态刻画 = 对已发生行情的复算，用于观察「当前谁强、资金是否集中、切换快慢」。' +
  '不构成涨跌预测、不推荐买入任何板块，不构成投资建议。';
const CAVEAT_DERIVED =
  '历史板块序列由「当前成分快照 + 库内个股日 K」回填（derived），成分归属变更无法还原，' +
  '存在幸存者偏差；仅作状态参考，不等同于 point-in-time 板块指数真值。';

interface InternalRow extends RotationRow {
  _mom: number;
  _prevMom: number;
  _amt: number;
  _prevAmt: number;
}

/** 累计收益（%），严格用窗口内 [from, to) 的 changePct 累乘 */
function cumPct(vals: number[]): number {
  let cum = 1;
  for (const v of vals) cum *= 1 + v / 100;
  return (cum - 1) * 100;
}

function changeWindow(bySector: Map<string, SectorDailyRow[]>, sectorId: string, from: number, to: number): number[] {
  const arr = bySector.get(sectorId) ?? [];
  return arr.slice(Math.max(0, from), Math.max(0, to)).map((r) => r.changePct);
}

function avgAmount(bySector: Map<string, SectorDailyRow[]>, sectorId: string, from: number, to: number): number {
  const arr = bySector.get(sectorId) ?? [];
  const win = arr.slice(Math.max(0, from), Math.max(0, to));
  if (!win.length) return 0;
  return win.reduce((s, r) => s + (r.amount > 0 ? r.amount : 0), 0) / win.length;
}

export function computeSectorRotation(args: {
  rows: SectorDailyRow[];
  asOf: string;
  lookback?: number;
  names?: Record<string, string>;
}): RotationResult {
  const lookback = Math.max(1, Math.floor(args.lookback ?? 20));
  const source = args.rows[0]?.source ?? 'derived';
  const caveat = source === 'derived' ? CAVEAT_DERIVED : null;

  // ① 严格裁掉 asOf 当日及之后（无未来函数）
  const visible = args.rows.filter((r) => r.date < args.asOf && Number.isFinite(r.changePct));
  // ② 按板块分组、按日期升序
  const bySector = new Map<string, SectorDailyRow[]>();
  for (const r of visible) {
    let arr = bySector.get(r.sectorId);
    if (!arr) { arr = []; bySector.set(r.sectorId, arr); }
    arr.push(r);
  }
  for (const arr of bySector.values()) arr.sort((a, b) => a.date.localeCompare(b.date));

  // ③ 统一交易日轴：所有板块日期的并集
  const dates = Array.from(new Set(visible.map((r) => r.date))).sort();
  const n = dates.length;
  if (n < lookback * 2) {
    return {
      lastDate: dates[n - 1] ?? args.asOf, lookback, sectorCount: bySector.size, days: n, source,
      rows: [], rotationSpeed: 0, concentrationTop3: 0, disclaimer: DISCLAIMER, caveat,
    };
  }

  const curFrom = n - lookback;
  const curTo = n;
  const prevFrom = n - lookback * 2;
  const prevTo = n - lookback;

  const rowsRaw: InternalRow[] = [];
  for (const [sectorId, arr] of bySector) {
    // 只纳入两个窗口都有数据的板块
    if (arr.length < lookback * 2) continue;
    rowsRaw.push({
      sectorId,
      name: args.names?.[sectorId] ?? sectorId,
      momentumPct: 0, rank: 0, prevRank: 0, rankChange: 0,
      amountSharePct: 0, prevAmountSharePct: 0, shareChangePct: 0,
      _mom: cumPct(changeWindow(bySector, sectorId, curFrom, curTo)),
      _prevMom: cumPct(changeWindow(bySector, sectorId, prevFrom, prevTo)),
      _amt: avgAmount(bySector, sectorId, curFrom, curTo),
      _prevAmt: avgAmount(bySector, sectorId, prevFrom, prevTo),
    });
  }
  if (!rowsRaw.length) {
    return {
      lastDate: dates[n - 1]!, lookback, sectorCount: 0, days: n, source,
      rows: [], rotationSpeed: 0, concentrationTop3: 0, disclaimer: DISCLAIMER, caveat,
    };
  }

  // ④ 动量排名（当前 vs 前一窗口）
  const byMomCur = [...rowsRaw].sort((a, b) => b._mom - a._mom || a.sectorId.localeCompare(b.sectorId));
  const byMomPrev = [...rowsRaw].sort((a, b) => b._prevMom - a._prevMom || a.sectorId.localeCompare(b.sectorId));
  const rankCur = new Map(byMomCur.map((r, i) => [r.sectorId, i + 1]));
  const rankPrev = new Map(byMomPrev.map((r, i) => [r.sectorId, i + 1]));

  // ⑤ 成交额占比（当前 vs 前一窗口）
  const totalAmt = rowsRaw.reduce((s, r) => s + r._amt, 0);
  const totalPrevAmt = rowsRaw.reduce((s, r) => s + r._prevAmt, 0);

  for (const r of rowsRaw) {
    r.rank = rankCur.get(r.sectorId) ?? 0;
    r.prevRank = rankPrev.get(r.sectorId) ?? 0;
    r.rankChange = r.prevRank - r.rank;
    r.momentumPct = +r._mom.toFixed(2);
    r.amountSharePct = totalAmt > 0 ? +(r._amt / totalAmt * 100).toFixed(2) : 0;
    r.prevAmountSharePct = totalPrevAmt > 0 ? +(r._prevAmt / totalPrevAmt * 100).toFixed(2) : 0;
    r.shareChangePct = +(r.amountSharePct - r.prevAmountSharePct).toFixed(2);
  }

  rowsRaw.sort((a, b) => a.rank - b.rank);
  const cleanRows: RotationRow[] = rowsRaw.map(({ _mom, _prevMom, _amt, _prevAmt, ...rest }) => rest);
  const concentrationTop3 = +cleanRows.slice(0, 3).reduce((s, r) => s + r.amountSharePct, 0).toFixed(2);
  const changes = cleanRows.map((r) => r.rankChange);
  const rotationSpeed = changes.length
    ? +(changes.reduce((s, c) => s + Math.abs(c), 0) / changes.length).toFixed(1)
    : 0;

  return {
    lastDate: dates[n - 1]!,
    lookback,
    sectorCount: cleanRows.length,
    days: n,
    source,
    rows: cleanRows,
    rotationSpeed,
    concentrationTop3,
    disclaimer: DISCLAIMER,
    caveat,
  };
}
