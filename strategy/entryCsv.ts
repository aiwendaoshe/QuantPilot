/**
 * 入场前体检 / 历史同类样本对照 本地 CSV 导出（v0.9.36）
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
 */
import type { EntryCheckResult, HistoryComparison } from '../src/shared/types/entryCheck';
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
