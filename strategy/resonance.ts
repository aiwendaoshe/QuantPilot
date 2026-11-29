// 全市场多周期共振排行（v0.9.23）—— 纯 TS、零 electron 依赖、无未来函数。
//
// ★★★ 定位（务必传达 UI，绝不违背）★★★
// 这是把单票 analyzeTrend（v0.9.22）批量应用到全市场的**技术状态横截面扫描**，
// 回答「截至最新交易日，哪些票短/中/长周期方向一致、风险位置如何」，
// 不是「哪些票会涨」的预测器。consensus 高只代表技术状态一致，不代表上涨概率高。
//
// 性能：Worker 直连 SQLite 流式取池（strategy/dbPool.ts），内存只驻留「当前一只」K 线，
// 不把 5400×300 根克隆出 Worker（审计 PID-02 的同款打法）。
import type { Database } from 'better-sqlite3';
import type { DailyBar } from '../src/shared/types/stock';
import type {
  ResonanceRankRow,
  ResonanceRankResult,
  TrendState,
} from '../src/shared/types/ipc';
import { analyzeTrend } from './trend';
import { streamSeries, screeningSql, clampPool, POOL_HARD_CAP } from './dbPool';

/** 默认每只票取最近 300 根日线（覆盖长周期 MA250） */
export const RESONANCE_BARS = 300;
/** 默认返回 TOP N */
export const RESONANCE_TOP_N = 200;
/** 最少 K 线：短/中周期 MA60 成型所需，低于此样本不足不参与排名 */
const MIN_BARS = 65;

const METHOD =
  '每只标的最近 300 根日线（前复权 qfq）跑短 MA5/10/20、中 MA20/30/60、长 MA60/120/250 的状态评估；' +
  '方向一致性 = 同向周期数/3×100，排行分 = 0.6×方向一致性 + 0.4×平均强度；' +
  '调整分 = 共振度×(100-风险分)/100×赔率因子(0.7~1.0，>2 不加分)×方向权重(偏多 1 / 分歧 0.6 / 偏空 0.3)。' +
  '★方向权重为什么必须有：验证时发现下跌途中的票「偏弱震荡 + 高赔率 + 风险分 0」会霸榜，' +
  '但那是套牢盘上方空间，不是机会；故默认让偏多票优先，偏空票仍可切「方向=偏空」查看（作规避名单）。' +
  '风险分只反映波动/追高/暴涨暴跌，不含基本面与趋势方向风险；ST/*ST 单独标注并按 0.5 降权（涨跌停/退市结构不同）。赔率基于近 60 日高低点，' +
  '长期上升趋势股下方空间会被放大，请结合个股详情看，别单看一个数。' +
  '样本 <65 根的新股不参与排名；下方空间≈0 时赔率留空（按 0.85 中性因子处理）。' +
  '⚠️ qfq 前复权序列会随未来除权重绘，历史 asOf 回看的绝对价位与当时真实可见数据不一致，' +
  '涨停判定/支撑压力仅供当前横截面参考。计算本身只用已发生 K 线，无函数级未来数据。';

const DISCLAIMER =
  '本榜是「已发生 K 线」的技术状态横截面，不是未来涨跌预测、不是推荐买入名单，也不构成投资建议。' +
  '共振度只说明方向一致性，不代表一定会涨；赔率高只代表上方空间大，不代表划算。' +
  '排名靠前的票同样可能大幅亏损，请自行判断、控制仓位、风险自担。';

const BULL: TrendState[] = ['多头排列', '偏强震荡'];
const BEAR: TrendState[] = ['空头排列', '偏弱震荡'];

/** 单行构造：把 TrendAnalysisResult 压成可排序的一行；不达标返回 null */
function toRow(meta: { code: string; name: string; industry: string }, bars: DailyBar[]): ResonanceRankRow | null {
  if (bars.length < MIN_BARS) return null;
  const trend = analyzeTrend(bars, meta.code);
  if (!trend) return null;

  const n = bars.length;
  const prevClose = bars[n - 2]?.close ?? bars[n - 1].close;
  const changePct = prevClose > 0 ? +(((bars[n - 1].close - prevClose) / prevClose) * 100).toFixed(2) : 0;

  const bullCount = trend.cycles.filter((c) => BULL.includes(c.state)).length;
  const bearCount = trend.cycles.filter((c) => BEAR.includes(c.state)).length;

  const byKey = (k: 'short' | 'mid' | 'long'): { state: TrendState; strength: number } => {
    const c = trend.cycles.find((x) => x.key === k);
    return c ? { state: c.state, strength: c.strength } : { state: '横盘震荡' as TrendState, strength: 50 };
  };
  const s = byKey('short');
  const m = byKey('mid');
  const l = byKey('long');

  // 赔率因子：低赔率（离压力近、回撤空间大）降权；赔率>2 不再额外加分——
  // 实盘验证过「下跌途中的票赔率看着很高」的陷阱，绝不让这类票靠单一高赔率冲上榜首。
  const rr = trend.riskReward.rewardRisk;
  const rrFactor = rr === null ? 0.85 : 0.7 + 0.3 * (Math.min(Math.max(rr, 0), 2) / 2);
  // 方向权重：本榜以「强势/偏多」为默认视角（小白最关心的是强势票），
  // 偏空票即使用高赔率也不能压过多头票——下跌途中的高赔率多半是套牢盘上方空间。
  const direction = bullCount > bearCount ? '偏多' : bearCount > bullCount ? '偏空' : '分歧';
  const biasFactor = direction === '偏多' ? 1 : direction === '分歧' ? 0.6 : 0.3;
  const isSt = meta.name.includes('ST');
  const stFactor = isSt ? 0.5 : 1;
  // v0.9.24 审计修复：trend.consensus 语义收窄为「方向一致性」，强度拆到 strengthAvg。
  // 排行分要恢复原来的综合口径 (0.6×方向 + 0.4×强度)，否则榜单会漂移。
  const alignment = trend.consensus;
  const strength = trend.strengthAvg;
  const composite = 0.6 * alignment + 0.4 * strength;

  return {
    code: meta.code,
    name: meta.name,
    industry: meta.industry,
    date: trend.date,
    isSt,
    close: trend.riskReward.price,
    changePct,
    consensus: alignment,
    direction,
    states: { short: s.state, mid: m.state, long: l.state },
    strengths: { short: s.strength, mid: m.strength, long: l.strength },
    riskLevel: trend.guard.riskLevel,
    riskScore: trend.guard.riskScore,
    riskAdjusted: Math.round(
      composite * ((100 - trend.guard.riskScore) / 100) * rrFactor * biasFactor * stFactor,
    ),
    rewardRisk: trend.riskReward.rewardRisk,
    upsidePct: trend.riskReward.upsidePct,
    downsidePct: trend.riskReward.downsidePct,
    redFlagCount: trend.guard.redFlags.length,
    bars: trend.bars,
  };
}

/**
 * 全市场共振扫描：Worker 直连 SQLite 流式取算。
 * @param db 只读行情库（openPoolDb 提供）
 * @param opts.limit 池上限（0=全市场上限硬顶 5400）
 * @param opts.topN 返回条数（默认 200）
 * @param opts.asOf 截止日期（含当日，缺省=各票末根）
 */
export function computeResonanceRank(
  db: Pick<Database, 'prepare'>,
  opts: { limit?: number; topN?: number; asOf?: string } = {},
): ResonanceRankResult {
  const cap = clampPool(opts.limit ?? 0, POOL_HARD_CAP);
  const topN = Math.max(1, Math.min(opts.topN ?? RESONANCE_TOP_N, 1000));
  const asOf = opts.asOf;
  const rows: ResonanceRankRow[] = [];
  let scanned = 0;
  let latestDate = '';

  const scan = screeningSql(asOf);
  streamSeries(
    db,
    scan.sql,
    scan.params(cap),
    (meta, revBars) => {
      scanned++;
      // SQL 按 date DESC 取尾部 300 根 → 反转为升序喂 analyzeTrend
      let bars = revBars.slice().reverse();
      if (asOf) bars = bars.filter((b) => b.date <= asOf);
      if (bars.length === 0) return;
      const last = bars[bars.length - 1].date;
      if (last > latestDate) latestDate = last;
      const row = toRow(meta, bars);
      if (row) rows.push(row);
    },
    RESONANCE_BARS,
  );

  // 主排序：风险调整分优先（不让高风险票仅凭高共振霸榜），共振度次选，赔率再选，红旗少者优先
  rows.sort(
    (a, b) =>
      b.riskAdjusted - a.riskAdjusted ||
      b.consensus - a.consensus ||
      (b.rewardRisk ?? -1) - (a.rewardRisk ?? -1) ||
      a.redFlagCount - b.redFlagCount ||
      (a.code < b.code ? -1 : 1),
  );

  const distribution = {
    bull: rows.filter((r) => r.direction === '偏多').length,
    bear: rows.filter((r) => r.direction === '偏空').length,
    mixed: rows.filter((r) => r.direction === '分歧').length,
  };

  return {
    date: latestDate || null,
    scanned,
    eligible: rows.length,
    rows: rows.slice(0, topN),
    distribution,
    computedAt: new Date().toISOString(),
    cached: false,
    method: METHOD,
    disclaimer: DISCLAIMER,
  };
}
