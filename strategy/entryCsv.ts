/**
 * 入场前体检 / 历史同类样本对照 / 决策支持 本地 CSV 导出（v0.9.36，v0.9.38 扩展）
 *
 * ⚠️ 本文件不碰任何 IO：只把服务层已经算好的结果渲染成 CSV 文本，
 *    弹保存框 / 写盘 / 加 BOM 全在 ipc-router 与服务层，口径可脱离 Electron 单测。
 *
 * 三条诚实 / 安全要求（与 journalCsv.ts 一脉相承）：
 *   ① **自带完整口径与免责**：CSV 会被存到本地、转发、脱离 UI 阅读，
 *      免责 / notes / caveats / 数据覆盖声明一律原样写进文件，绝不导出裸数字表；
 *   ② **防 CSV 公式注入**：复用 csvCell，自由文本以 = + - @ tab CR 开头一律前置单引号；
 *   ③ **数字用原始小数**（0.031 = +3.1%），不预先乘 100、不格式化，便于线下复核；
 *      仓位 / 止损 / 最大亏损同为原始小数。
 *
 * 导出内容仅本地写盘、不联网、不预测未来走势、不构成投资建议、不含买卖建议字段。
 * v0.9.38 新增：批量体检汇总 / 规则化候选清单 / 概率化前瞻 / 分组漂移 四种渲染。
 */
import type { EntryCheckResult, HistoryComparison } from '../src/shared/types/entryCheck';
import type { Forecast, ScreeningResult, DriftResult } from '../src/shared/types/decision';
import { csvCell } from './journalCsv';

function csvLine(cells: unknown[]): string {
  return cells.map(csvCell).join(',');
}

const HEAD = [
  '# QuantPilot 入场前体检 / 历史同类样本对照 · 本地 CSV 导出',
  '# 仅本地写盘、不联网；用于线下核对，不预测未来走势、不构成投资建议、不含买入/卖出建议。',
  '# 形态完备度是技术形态的事后评分（0–100），不是收益率、胜率或「适合入场」判断。',
  '# 数字一律为原始小数（0.031 = +3.1%），未乘 100、未含交易成本与滑点。',
];

const DECISION_HEAD = [
  '# QuantPilot 决策支持 · 本地 CSV 导出（概率化前瞻 / 规则化候选 / 分组漂移 / 批量体检）',
  '# 仅本地写盘、不联网；前瞻是历史样本外统计的条件期望估计，不是价格预言、不是收益承诺。',
  '# 候选清单是按您自定义规则筛出的候选池，不是买入指令、不构成投资建议。',
  '# 数字一律为原始小数（0.031 = +3.1%），未乘 100、未含交易成本与滑点。',
];

/** 体检结果 → CSV 文本（不含 BOM，BOM 由服务层写盘时加） */
export function buildEntryCheckCsv(result: EntryCheckResult): string {
  const out: string[] = [...HEAD];
  const cells = (...xs: unknown[]): void => {
    out.push(csvLine(xs));
  };

  cells('# ----- 体检摘要 -----');
  cells('项目', '值');
  cells('股票代码', result.code);
  cells('股票名称', result.name);
  cells('截至交易日', result.asOf);
  cells('形态完备度(0-100)', result.completeness);
  cells('完备度分档', result.completenessLevel);
  cells('完备度标签', result.completenessLabel);
  cells('计划止损比例(小数)', result.plan.stopLossPct);
  cells('计划持有交易日', result.plan.holdDays);
  cells('单票仓位比例(小数)', result.plan.positionPct);
  cells('最大亏损占总资金(小数)', result.maxLossOfCapital);
  cells('生成时刻', result.generatedAt);
  out.push('');

  cells('# ----- 7 因子形态完备度（与选股同量纲，非收益）-----');
  cells('因子', '分值(0-100)');
  const b = result.breakdown;
  cells('趋势强度', b.trend);
  cells('量能配合', b.volume);
  cells('资金流向(代理)', b.fund);
  cells('板块热度', b.sector);
  cells('技术形态', b.pattern);
  cells('波动率', b.volatility);
  cells('相对强度(非指数对照)', b.strength);
  out.push('');

  cells('# ----- 风险事实 / 数据覆盖声明 -----');
  cells('类别', '代码', '等级', '标题', '说明');
  for (const f of result.riskFlags) {
    cells(f.coverage ? '数据覆盖声明(本地无数据)' : '本地可验证风险事实', f.code, f.level, f.label, f.detail);
  }
  if (!result.riskFlags.length) cells('(无)', '', '', '本地未触发风险项', '不代表没有风险');
  out.push('');

  cells('# ----- 口径与数据说明 -----');
  result.notes.forEach((n, i) => cells(`说明${i + 1}`, n));
  out.push('');
  cells('# ----- 免责声明（完整保留，不得删改）-----');
  cells(result.disclaimer);
  return out.join('\r\n') + '\r\n';
}

function cohortRows(label: string, c: HistoryComparison['cohorts'][number]): unknown[] {
  return [
    label,
    c.split,
    c.month ?? '',
    c.sampleCount,
    c.avgExcess,
    c.positiveShare,
    c.excessP25,
    c.excessP50,
    c.excessP75,
    c.bucketBy,
  ];
}

/** 历史同类样本对照 → CSV 文本（不含 BOM） */
export function buildHistoryComparisonCsv(h: HistoryComparison): string {
  const out: string[] = [...HEAD];
  const cells = (...xs: unknown[]): void => {
    out.push(csvLine(xs));
  };

  cells('# ----- 摘要 -----');
  cells('项目', '值');
  cells('策略 id', h.strategyId);
  cells('已到期可统计样本数', h.totalSamples);
  cells('生成时刻', h.generatedAt);
  cells('# 说明：样本内/外仅按 asOf 时间顺序切分，不是真样本外；月度分组不是按月择时信号，恒为 replay。');
  out.push('');

  cells('# ----- 样本内 / 样本外分段 -----');
  cells('分段', '类型', '月份', '样本数', '平均超额(小数)', '正超额占比(小数)', '超额P25', '超额P50', '超额P75', '分桶口径');
  for (const c of h.cohorts) cells(...cohortRows(c.label, c));
  out.push('');

  cells('# ----- 自然月分组（分布漂移观察，非择时）-----');
  cells('分段', '类型', '月份', '样本数', '平均超额(小数)', '正超额占比(小数)', '超额P25', '超额P50', '超额P75', '分桶口径');
  for (const c of h.monthlyCohorts) cells(...cohortRows(c.label, c));
  if (!h.monthlyCohorts.length) cells('(无已到期样本)', '', '', 0, '', '', '', '', '', '');
  out.push('');

  cells('# ----- 口径披露 / caveats -----');
  h.caveats.forEach((c, i) => cells(`caveat${i + 1}`, c));
  out.push('');
  cells('# ----- 免责声明（完整保留，不得删改）-----');
  cells(h.disclaimer);
  return out.join('\r\n') + '\r\n';
}

/* ==================== v0.9.38 新增四种决策支持 CSV ==================== */

/** 多只体检汇总 → CSV（一行一只；免责与各只口径完整保留） */
export function buildBatchEntryCsv(results: EntryCheckResult[]): string {
  const out: string[] = [...DECISION_HEAD];
  const cells = (...xs: unknown[]): void => { out.push(csvLine(xs)); };
  cells('# 类型：批量入场前体检汇总');
  cells('项目', '值');
  cells('标的数', results.length);
  cells('生成时刻', new Date().toISOString());
  out.push('');

  cells('# ----- 逐只汇总 -----');
  cells('代码', '名称', '截至交易日', '形态完备度(0-100)', '完备度分档', '本地风险条数', '数据覆盖声明条数', '最大亏损占总资金(小数)', '风险标签');
  for (const r of results) {
    const facts = r.riskFlags.filter((f) => !f.coverage);
    const cover = r.riskFlags.filter((f) => f.coverage);
    cells(
      r.code, r.name, r.asOf, r.completeness, r.completenessLevel,
      facts.length, cover.length, r.maxLossOfCapital,
      facts.map((f) => `${f.label}(${f.level})`).join(' / ') || '(无)',
    );
  }
  if (!results.length) cells('(无)', '', '', '', '', 0, 0, '', '候选池为空或均无数据');
  out.push('');

  cells('# ----- 逐只 7 因子完备度明细 -----');
  cells('代码', '趋势', '量能', '资金(代理)', '板块', '形态', '波动', '相对强度');
  for (const r of results) {
    const b = r.breakdown;
    cells(r.code, b.trend, b.volume, b.fund, b.sector, b.pattern, b.volatility, b.strength);
  }
  out.push('');

  cells('# ----- 逐只免责声明（完整保留，不得删改）-----');
  const seen = new Set<string>();
  for (const r of results) {
    if (seen.has(r.disclaimer)) continue;
    seen.add(r.disclaimer);
    cells(r.disclaimer);
  }
  if (!results.length) cells('批量体检不预测未来走势、不构成投资建议、不含买入/卖出建议。');
  return out.join('\r\n') + '\r\n';
}

/** 规则化候选清单 → CSV（Top-N + 规则 + 依据 + 免责） */
export function buildCandidateCsv(s: ScreeningResult): string {
  const out: string[] = [...DECISION_HEAD];
  const cells = (...xs: unknown[]): void => { out.push(csvLine(xs)); };
  cells('# 类型：规则化候选清单（按您自定义规则筛出，非买入指令）');
  cells('项目', '值');
  cells('截至交易日', s.asOf);
  cells('生成时刻', s.generatedAt);
  cells('扫描只数', s.scanned);
  cells('命中规则只数', s.passed);
  cells('淘汰只数', s.rejected);
  cells('候选池说明', s.poolNote);
  cells('完备度门槛', s.rules.minCompleteness);
  cells('最多风险条数', s.rules.maxRiskFlags);
  cells('排除block级', s.rules.excludeBlock);
  cells('要求趋势达标', s.rules.requireTrend);
  cells('候选池', s.rules.pool);
  cells('TopN', s.rules.topN);
  cells('计划止损(小数)', s.plan.stopLossPct);
  cells('单票仓位(小数)', s.plan.positionPct);
  out.push('');

  cells('# ----- 候选 Top-N（rank 只是清单序号，不是买入优先级）-----');
  cells('序号', '代码', '名称', '行业', '规模档', '完备度', '分档', '风险条数', '临近解禁提示', '最大亏损占总资金(小数)', '入选依据', '风险标签');
  for (const c of s.candidates) {
    cells(c.rank, c.code, c.name, c.industry, c.capTier, c.completeness, c.completenessLevel,
      c.riskCount, c.unlockHint ?? '', c.maxLossOfCapital,
      c.reasons.join(' / '), c.riskLabels.join(' / '));
  }
  if (!s.candidates.length) cells('(无)', '', '', '', '', '', '', '', '', '', '无标的命中当前规则', '');
  out.push('');

  cells('# ----- 口径披露 / caveats -----');
  s.caveats.forEach((c, i) => cells(`caveat${i + 1}`, c));
  out.push('');
  cells('# ----- 免责声明（完整保留，不得删改）-----');
  cells(s.disclaimer);
  return out.join('\r\n') + '\r\n';
}

/** 概率化前瞻 → CSV（点估计/区间/样本内外衰减/校准记录/免责） */
export function buildForecastCsv(f: Forecast): string {
  const out: string[] = [...DECISION_HEAD];
  const cells = (...xs: unknown[]): void => { out.push(csvLine(xs)); };
  cells('# 类型：概率化前瞻（基于历史样本外统计的条件期望估计，非价格预言）');
  cells('项目', '值');
  cells('策略 id', f.strategyId);
  cells('复盘窗口(交易日)', f.horizon);
  cells('数据截至', f.asOf);
  cells('生成时刻', f.generatedAt);
  cells('样本外条件期望超额(小数)', f.pointEstimate);
  cells('区间下界P25(小数)', f.expectedRange[0]);
  cells('区间上界P75(小数)', f.expectedRange[1]);
  cells('样本外胜率(小数)', f.winRate);
  cells('样本外样本数', f.sampleCount);
  cells('样本内样本数', f.inSampleCount);
  cells('样本内均值(小数)', f.inSampleAvg);
  cells('样本外均值(小数)', f.outSampleAvg);
  cells('超额标准差(小数)', f.dispersion);
  cells('t统计', f.tStat);
  cells('置信度分级', f.confidenceTier);
  cells('置信度说明', f.confidenceLabel);
  cells('前瞻结论', f.forecastLabel);
  cells('样本内外衰减说明', f.decayNote);
  out.push('');

  cells('# ----- 可回溯校准记录（窗口到期后回填实际超额）-----');
  const c = f.calibration;
  cells('字段', '值');
  cells('forecastId', c.forecastId);
  cells('asOf', c.asOf);
  cells('strategyId', c.strategyId);
  cells('horizon', c.horizon);
  cells('pointEstimate', c.pointEstimate);
  cells('rangeLow', c.rangeLow);
  cells('rangeHigh', c.rangeHigh);
  cells('sampleCount', c.sampleCount);
  cells('generatedAt', c.generatedAt);
  cells('actualExcess(未到期恒为空)', c.actualExcess);
  cells('hitRange(未到期恒为空)', c.hitRange);
  out.push('');

  cells('# ----- 口径披露 / caveats -----');
  f.caveats.forEach((x, i) => cells(`caveat${i + 1}`, x));
  out.push('');
  cells('# ----- 免责声明（完整保留，不得删改）-----');
  cells(f.disclaimer);
  return out.join('\r\n') + '\r\n';
}

function driftRows(c: DriftResult['industry'][number]): unknown[] {
  return [c.key, c.label, c.sampleCount, c.avgExcess, c.positiveShare, c.excessP25, c.excessP50, c.excessP75];
}

/** 分组漂移 → CSV（行业段 + 规模段 + 口径 + 免责） */
export function buildDriftCsv(d: DriftResult): string {
  const out: string[] = [...DECISION_HEAD];
  const cells = (...xs: unknown[]): void => { out.push(csvLine(xs)); };
  cells('# 类型：按行业 / 规模分组的历史分布漂移观察（replay 事后统计，非择时）');
  cells('项目', '值');
  cells('策略 id', d.strategyId);
  cells('复盘窗口(交易日)', d.horizon);
  cells('生成时刻', d.generatedAt);
  cells('分组口径', d.method);
  out.push('');

  const hdr = ['分组键', '分组名', '样本数', '平均超额(小数)', '正超额占比(小数)', '超额P25', '超额P50', '超额P75'];
  cells('# ----- 行业分组 -----');
  cells(...hdr);
  for (const c of d.industry) cells(...driftRows(c));
  if (!d.industry.length) cells('(无已到期样本)', '', 0, '', '', '', '', '');
  out.push('');

  cells('# ----- 规模档分组（asOf 当日成交额分位代理，零前视）-----');
  cells(...hdr);
  for (const c of d.capTier) cells(...driftRows(c));
  if (!d.capTier.length) cells('(无已到期样本)', '', 0, '', '', '', '', '');
  out.push('');

  cells('# ----- 口径披露 / caveats -----');
  d.caveats.forEach((x, i) => cells(`caveat${i + 1}`, x));
  out.push('');
  cells('# ----- 免责声明（完整保留，不得删改）-----');
  cells(d.disclaimer);
  return out.join('\r\n') + '\r\n';
}
