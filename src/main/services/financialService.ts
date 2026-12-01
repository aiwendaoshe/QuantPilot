import log from 'electron-log';
import { dataService } from './dataService';
import { fetchFinancialPeriod, periodsToPull } from './providers/eastmoneyFinancial';
import type { FinancialCoverage, FinancialPullResult, FinancialRow } from '../../shared/types/financial';

/**
 * 财报数据服务（v0.9.45）
 *
 * 职责只有三件：拉（按报告期全市场批量）、存（dataService.financial_*）、报（覆盖度）。
 * 判定逻辑一律在 strategy/financialGuard.ts（纯函数），本层不做任何「谁该排除」的判断 ——
 * 一旦服务层开始掺和口径，回落路径和 Worker 就会各有一套，分叉且不报错。
 *
 * ★ 拉取是**全有或全无**的宽口径：先拉完再写库，中途失败只影响该报告期，
 *   已成功的报告期照常入库（下次重拉会因主键冲突被覆盖/合并，不会重复）。
 */
export const financialService = {
  /**
   * 拉取财报。
   *
   * @param req.refDate 参考日（默认库内最新交易日；决定「拉哪些报告期」）
   * @param req.annualYears 年报年数（默认 3）
   * @param req.quarters 季报数（默认 4）
   * @param req.replace true = 先清空再拉（默认 false，累加合并）
   */
  async pull(
    req?: { refDate?: string; annualYears?: number; quarters?: number; replace?: boolean },
  ): Promise<FinancialPullResult> {
    const t0 = Date.now();
    const refDate = String(req?.refDate ?? '').trim()
      || dataService.getStatus().barTo
      || new Date().toISOString().slice(0, 10);
    const periods = periodsToPull(
      refDate,
      Math.max(1, Math.min(8, Math.round(Number(req?.annualYears) || 3))),
      Math.max(0, Math.min(12, Math.round(Number(req?.quarters) || 4))),
    );
    if (req?.replace === true) dataService.financialClear();

    const failed: { period: string; report: string; error: string }[] = [];
    let written = 0;
    const codeSet = new Set<string>();

    for (const period of periods) {
      try {
        const r = await fetchFinancialPeriod(period);
        for (const f of r.failed) failed.push({ period, report: 'page', error: f.error });
        if (r.rows.length === 0) {
          failed.push({ period, report: 'empty', error: '该报告期未返回任何记录（可能尚未披露）' });
          continue;
        }
        written += dataService.financialUpsert(r.rows);
        for (const row of r.rows) codeSet.add(row.code);
        log.info(
          `[financial] ${period} 入库 ${r.rows.length} 行（${r.pages} 页），累计覆盖 ${codeSet.size} 只`,
        );
      } catch (e) {
        failed.push({ period, report: 'period', error: e instanceof Error ? e.message : String(e) });
        log.warn(`[financial] ${period} 拉取失败：${String(e)}`);
      }
    }

    const cov = dataService.financialCoverage();
    const ms = Date.now() - t0;
    return {
      ok: written > 0,
      rows: written,
      codes: cov.codes,
      periods,
      failed,
      ms,
      note:
        written > 0
          ? `已入库 ${written} 行 / 覆盖 ${cov.codes}/${cov.universe} 只（${(cov.coverage * 100).toFixed(1)}%），`
            + `最新公告日 ${cov.latestNotice || '—'}，耗时 ${(ms / 1000).toFixed(1)}s。`
            + (failed.length ? `有 ${failed.length} 个分页/报告期失败，见 failed 明细。` : '')
            + '★ 财报口径按公告日生效：补拉之后选股结果会变，这是正常的（旧结果里「没排除」是因为当时没数据）。'
          : '没有拉到任何财报数据 —— 连亏两年 / 净资产为负两条口径仍是「无法判定」，选股不会因此排除任何标的。',
    };
  },

  /** 覆盖度（UI 与选股报告都读它） */
  coverage(): FinancialCoverage {
    const c = dataService.financialCoverage();
    return {
      rows: c.rows,
      codes: c.codes,
      latestNotice: c.latestNotice,
      earliestReport: c.earliestReport,
      universe: c.universe,
      coverage: c.coverage,
      note: c.note,
    };
  },

  /** 指定标的的财报行（详情页/排查用） */
  rows(codes?: string[]): FinancialRow[] {
    return dataService.financialRows(codes);
  },

  /** 清空（重新拉取前用） */
  clear(): { ok: boolean; note: string } {
    dataService.financialClear();
    log.info('[financial] 财报数据已清空');
    return {
      ok: true,
      note: '财报数据已清空。依赖财报的两条口径现在一律「无法判定」（不排除但计数），选股结果会变。',
    };
  },

  /** 报告期清单预览（让用户知道「点一下会拉哪些期」） */
  previewPeriods(refDate?: string, annualYears = 3, quarters = 4): string[] {
    const ref = String(refDate ?? '').trim()
      || dataService.getStatus().barTo
      || new Date().toISOString().slice(0, 10);
    return periodsToPull(ref, annualYears, quarters);
  },
};
