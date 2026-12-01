import log from 'electron-log';
import { writeFileSync } from 'node:fs';
import type { StrategyId } from '../../shared/types/signal';
import type { JournalSourceFilter } from '../../shared/types/signalJournal';
import type { EntryPlan, EntryCheckResult, HistoryComparison, EntryExportResult } from '../../shared/types/entryCheck';
import { DEFAULT_ENTRY_PLAN } from '../../shared/types/entryCheck';
import type {
  Forecast, ScreeningResult, ScreeningRules, DriftResult,
  ExtDataStatus, ExtSyncResult, CapTier,
} from '../../shared/types/decision';
import { DEFAULT_SCREENING_RULES } from '../../shared/types/decision';
import type { IpcRequestMap } from '../../shared/types/ipc';
import { dataService } from './dataService';
import { extDataService } from './extDataService';
import { checkEntry } from '../../../strategy/entryCheck';
import { computeReview } from '../../../strategy/journalFacts';
import { buildHistoryComparison } from '../../../strategy/historyComparison';
import { buildForecast } from '../../../strategy/forecast';
import { screenCandidates } from '../../../strategy/screening';
import type { ScreeningInput } from '../../../strategy/screening';
import { buildDrift } from '../../../strategy/drift';
import { capTierByAmount, capTierByMarketCap } from '../../../strategy/extData';
import { pickPoolCodes, DEFAULT_POOL_SEED } from '../../../strategy/dbPool';
import { sanitizeRiskLimits } from '../../shared/riskGate';
import {
  buildEntryCheckCsv, buildHistoryComparisonCsv,
  buildBatchEntryCsv, buildCandidateCsv, buildForecastCsv, buildDriftCsv,
} from '../../../strategy/entryCsv';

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
type ExportReq = IpcRequestMap['entry:exportCsv'];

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

/**
 * v0.9.36 本地 CSV 导出：按 kind 用同一入口重算结果，再渲染写盘。
 * ★ 不接收渲染层传来的结果对象——否则免责文案可被前端篡改后导出成裸数字表。
 *   缓存/口径零漂移，文件自带完整口径、免责公式注入防护由 csvCell 承担。
 */
function exportCsv(req: ExportReq | undefined): EntryExportResult {
  const filePath = String(req?.filePath ?? '').trim();
  if (!filePath) return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: '缺少保存路径' };
  try {
    let text: string;
    let rows: number;
    if (req?.kind === 'check') {
      const result = check({ code: req.code ?? '', asOf: req.asOf, plan: req.plan });
      if (!result) return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: '未找到该股票或指定交易日的 K 线数据' };
      text = buildEntryCheckCsv(result);
      rows = result.riskFlags.length + 8; // 摘要口径行数 + 风险项，仅作导出规模提示
    } else if (req?.kind === 'history') {
      const strategyId = String(req?.strategyId ?? '') as StrategyId;
      if (!strategyId) return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: '缺少策略 id' };
      const historyResult = history({ strategyId, horizon: req.horizon, source: req.source });
      text = buildHistoryComparisonCsv(historyResult);
      rows = historyResult.cohorts.length + historyResult.monthlyCohorts.length;
    } else {
      return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: '未知导出类型' };
    }
    const buf = Buffer.from(`\uFEFF${text}`, 'utf8'); // UTF-8 BOM：Excel / WPS 打开中文不乱码
    writeFileSync(filePath, buf);
    log.info(`[entryCheck] CSV 已导出：${filePath}（${rows} 行 / ${buf.length} 字节，非投资建议）`);
    return { ok: true, canceled: false, path: filePath, bytes: buf.length, rows, error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[entryCheck] CSV 导出失败:', msg);
    return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: `导出失败：${msg}` };
  }
}

/* ==================== v0.9.38 决策支持编排 ====================
 * 全部复用上面的 check() / computeReview() 口径，绝不另算收益、绝不另立评分，
 * 避免「诊断一套、预测一套」的口径漂移。预测只用样本外、候选只按用户规则、漂移只作事后切片。
 */

function latestTradingDay(): string {
  try {
    const row = dataService.limitUpScanDb().prepare('SELECT MAX(date) AS d FROM daily').get() as { d?: string } | undefined;
    return row?.d ?? '';
  } catch {
    return '';
  }
}

function reviewOf(horizon: number, source: JournalSourceFilter) {
  return computeReview(dataService.journalQuery(), horizon, source);
}

function industryMap(): Map<string, string> {
  const m = new Map<string, string>();
  try {
    const rows = dataService.limitUpScanDb().prepare('SELECT code,industry FROM stocks').all() as { code: string; industry: string }[];
    for (const r of rows) m.set(r.code, r.industry || '未分类');
  } catch { /* 表缺失时返回空 map，分组归「未分类」，不伪造 */ }
  return m;
}

function plainCode(code: string): string {
  return code.replace(/^(sh|sz|bj)\./i, '');
}

/** 概率化前瞻（预测）：直接用主记分卡同一份复盘产物，只用样本外段 */
function forecast(req: IpcRequestMap['decision:forecast'] | undefined): Forecast {
  const strategyId = String(req?.strategyId ?? '') as StrategyId;
  if (!strategyId) throw new Error('缺少策略 id');
  const horizon = clampInt(req?.horizon, 20, 1, 60);
  const source: JournalSourceFilter = req?.source ?? 'all';
  return buildForecast(reviewOf(horizon, source), strategyId);
}

function normalizeRules(r: Partial<ScreeningRules> | undefined): ScreeningRules {
  const def = DEFAULT_SCREENING_RULES;
  const pool = r?.pool === 'recent-signals' || r?.pool === 'all' ? r.pool : 'watchlist';
  return {
    minCompleteness: clampInt(r?.minCompleteness, def.minCompleteness, 0, 100),
    maxRiskFlags: clampInt(r?.maxRiskFlags, def.maxRiskFlags, 0, 20),
    excludeBlock: r?.excludeBlock !== false,
    requireTrend: r?.requireTrend === true,
    pool,
    topN: clampInt(r?.topN, def.topN, 1, 100),
    // v0.9.39：组合级风控上限随规则透传（缺省走默认闸门，绝不静默放大）
    riskLimits: sanitizeRiskLimits(r?.riskLimits),
  };
}

function poolCodes(pool: ScreeningRules['pool']): { codes: string[]; note: string } {
  const d = dataService.limitUpScanDb();
  try {
    if (pool === 'watchlist') {
      const codes = (d.prepare('SELECT code FROM watchlist ORDER BY code').all() as { code: string }[]).map((r) => r.code);
      return { codes, note: '候选池＝我的自选' };
    }
    if (pool === 'recent-signals') {
      const codes = (d.prepare(
        'SELECT DISTINCT code FROM signal_journal WHERE as_of=(SELECT MAX(as_of) FROM signal_journal) ORDER BY code',
      ).all() as { code: string }[]).map((r) => r.code);
      return { codes, note: '候选池＝最近一次冻结的信号日志' };
    }
    // v0.9.39：全市场候选池不再按代码序截断（那等于只扫沪市主板），改为确定性抽样
    const pick = pickPoolCodes(d, { cap: 500, seed: DEFAULT_POOL_SEED });
    return {
      codes: pick.codes,
      note: `候选池＝全市场抽样 ${pick.codes.length}/${pick.info.universeSize ?? '?'} 只（种子 ${pick.info.seed ?? '-'}，覆盖全市场而非按代码序截断）`,
    };
  } catch (e) {
    return { codes: [], note: `候选池读取失败：${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 规则化候选清单（推荐）：对候选池逐只跑同一个 check()，按主子规则过滤排序 */
function screen(req: IpcRequestMap['decision:screen'] | undefined): ScreeningResult {
  const rules = normalizeRules(req?.rules as Partial<ScreeningRules> | undefined);
  const plan: EntryPlan = req?.plan ?? DEFAULT_ENTRY_PLAN;
  const asOf = String(req?.asOf ?? '').trim() || latestTradingDay();
  const { codes, note } = poolCodes(rules.pool);
  const d = dataService.limitUpScanDb();
  const inds = industryMap();

  // 当期市值快照（存在时点错配，仅用于候选展示，绝不用于历史分组）
  const caps = new Map<string, number>();
  try {
    const rows = d.prepare('SELECT code,total_cap FROM stock_mktcap').all() as { code: string; total_cap: number | null }[];
    for (const r of rows) if (Number.isFinite(r.total_cap) && r.total_cap) caps.set(r.code, r.total_cap as number);
  } catch { /* 未同步市值时回退成交额代理 */ }

  const amountStmt = d.prepare('SELECT amount FROM daily WHERE code=? AND date<=? ORDER BY date DESC LIMIT 1');
  const hints = extDataService.unlockHintsFor(codes, asOf);
  const hintMap = new Map<string, string>();
  for (const h of hints) {
    if (hintMap.has(h.code)) continue;
    const ratio = h.freeRatio === null ? '' : `，占流通比 ${(h.freeRatio * 100).toFixed(2)}%`;
    hintMap.set(h.code, `${h.freeDate} 解禁（${h.freeSharesType}${ratio}）`);
  }

  const inputs: ScreeningInput[] = [];
  for (const code of codes) {
    const r = check({ code, asOf, plan });
    if (!r) continue;
    const plain = plainCode(code);
    let amount: number | null = null;
    try {
      const row = amountStmt.get(code, asOf) as { amount?: number } | undefined;
      amount = row?.amount ?? null;
    } catch { /* ignore */ }
    const capTier: CapTier = caps.has(plain) ? capTierByMarketCap(caps.get(plain)) : capTierByAmount(amount);
    inputs.push({
      result: r,
      industry: inds.get(code) ?? '未分类',
      capTier,
      unlockHint: hintMap.get(plain) ?? null,
    });
  }

  const poolNote = codes.length
    ? `${note}：${codes.length} 只，有 K 线可体检 ${inputs.length} 只。`
    : `${note}：为空；请先在自选 / 信号日志添加标的，或在决策支持页点「同步真实数据」。`;
  return screenCandidates(inputs, rules, plan, asOf, poolNote);
}

/** 按行业 / 规模分组的历史分布漂移（事后切片，零前视） */
function drift(req: IpcRequestMap['decision:drift'] | undefined): DriftResult {
  const strategyId = String(req?.strategyId ?? '') as StrategyId;
  if (!strategyId) throw new Error('缺少策略 id');
  const horizon = clampInt(req?.horizon, 20, 1, 60);
  const source: JournalSourceFilter = req?.source ?? 'all';
  const review = reviewOf(horizon, source);
  const inds = industryMap();
  const amountStmt = dataService.limitUpScanDb().prepare(
    'SELECT amount FROM daily WHERE code=? AND date<=? ORDER BY date DESC LIMIT 1',
  );
  return buildDrift(review, strategyId, {
    industryOf: (code) => inds.get(code) ?? '未分类',
    capTierOf: (code, asOf) => {
      try {
        const row = amountStmt.get(code, asOf) as { amount?: number } | undefined;
        return capTierByAmount(row?.amount ?? null);
      } catch {
        return 'UNKNOWN';
      }
    },
  });
}

/** 多只批量体检（供批量 CSV 导出） */
function batchCheck(req: IpcRequestMap['decision:batchCheck'] | undefined): EntryCheckResult[] {
  const codes = Array.isArray(req?.codes)
    ? req!.codes.map((c) => String(c).trim()).filter(Boolean).slice(0, 200)
    : [];
  const asOf = String(req?.asOf ?? '').trim();
  const plan: EntryPlan = req?.plan ?? DEFAULT_ENTRY_PLAN;
  const out: EntryCheckResult[] = [];
  for (const code of codes) {
    const r = check({ code, asOf, plan });
    if (r) out.push(r);
  }
  return out;
}

/** 决策支持四类 CSV：服务层按同一口径重算后写盘，不信任渲染层结果对象 */
function exportDecisionCsv(req: IpcRequestMap['decision:exportCsv'] | undefined): EntryExportResult {
  const filePath = String(req?.filePath ?? '').trim();
  if (!filePath) return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: '缺少保存路径' };
  try {
    let text: string;
    let rows: number;
    switch (req?.kind) {
      case 'batch-check': {
        const rs = batchCheck({ codes: req.codes ?? [], asOf: req.asOf, plan: req.plan });
        text = buildBatchEntryCsv(rs);
        rows = rs.length;
        break;
      }
      case 'candidates': {
        const s = screen({ rules: req.rules ?? DEFAULT_SCREENING_RULES, plan: req.plan, asOf: req.asOf });
        text = buildCandidateCsv(s);
        rows = s.candidates.length;
        break;
      }
      case 'forecast': {
        const f = forecast({ strategyId: (req.strategyId ?? '') as StrategyId, horizon: req.horizon, source: req.source });
        text = buildForecastCsv(f);
        rows = 8;
        break;
      }
      case 'drift': {
        const d = drift({ strategyId: (req.strategyId ?? '') as StrategyId, horizon: req.horizon, source: req.source });
        text = buildDriftCsv(d);
        rows = d.industry.length + d.capTier.length;
        break;
      }
      default:
        return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: '未知导出类型' };
    }
    const buf = Buffer.from(`\uFEFF${text}`, 'utf8');
    writeFileSync(filePath, buf);
    log.info(`[decision] CSV 已导出：${filePath}（${rows} 行 / ${buf.length} 字节，非投资建议）`);
    return { ok: true, canceled: false, path: filePath, bytes: buf.length, rows, error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('[decision] CSV 导出失败:', msg);
    return { ok: false, canceled: false, path: null, bytes: 0, rows: 0, error: `导出失败：${msg}` };
  }
}

/** 真实扩展数据状态（UI 如实展示，网络失败不伪造） */
function extStatus(): ExtDataStatus {
  return extDataService.status();
}

/** 同步真实扩展数据（单类 / 全部），失败如实回传 */
async function extSync(req: IpcRequestMap['ext:sync'] | undefined): Promise<ExtSyncResult[]> {
  const kind = req?.kind ?? 'all';
  if (kind === 'unlock') return [await extDataService.syncUnlock()];
  if (kind === 'index') return [await extDataService.syncIndex()];
  if (kind === 'marketCap') return [await extDataService.syncMarketCap()];
  return extDataService.syncAll();
}

export const entryCheckService = {
  check, history, exportCsv,
  forecast, screen, drift, batchCheck, exportDecisionCsv,
  extStatus, extSync,
};
