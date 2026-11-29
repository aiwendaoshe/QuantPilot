/**
 * 信号日志本地 CSV 导出（v0.9.31）
 *
 * ⚠️ 本文件**不碰任何 IO**：只把服务层已经算好的一页记分卡渲染成 CSV 文本，
 * 弹保存框 / 写盘 / 加 BOM 全在服务层与 ipc-router。这样口径可脱离 Electron 单测。
 *
 * 三条诚实 / 安全要求：
 *   ① **自带完整口径与免责**：CSV 会被存到本地、转发、脱离 UI 阅读，
 *      因此 notes / method / disclaimer / 各区块 caveat 一律原样写进文件，
 *      绝不导出一张「只有收益数字、没有免责」的裸表（那最容易被断章取义）；
 *   ② **防 CSV 公式注入**：名称 / 理由 / 状态说明等自由文本若以 = + - @ 或
 *      tab / CR 开头，一律前置单引号再引号包裹，避免 Excel 把它当公式执行；
 *   ③ 收益一律用**原始小数**（0.031 = +3.1%），不预先乘 100、不格式化，
 *      方便线下复核与再计算；数字型负值不做文本化处理（否则会被误加引号前缀）。
 *
 * 导出内容仅本地写盘、不联网、不构成投资建议、不预测未来走势。
 */
import type {
  SignalJournalReview,
  WindowSensitivity,
} from '../src/shared/types/signalJournal';

/**
 * CSV 单元格转义。
 * - 数字 / 布尔：直接输出裸值（负收益 -0.05 是正常的数，绝不能当中性文本加前缀）。
 * - 字符串：先做公式注入防护，再统一双引号包裹、内部双引号翻倍。
 */
export function csvCell(v: unknown): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '""';
  if (typeof v === 'boolean') return v ? '1' : '0';
  let s = v === null || v === undefined ? '' : String(v);
  // 以公式触发符或控制字符开头的文本，前置单引号使其变成纯文本（保守全防）
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function csvLine(cells: unknown[]): string {
  return cells.map(csvCell).join(',');
}

/**
 * 把一页记分卡渲染成 CSV 文本（**不含 BOM**，BOM 由服务层写盘时加，便于本函数零 IO 单测）。
 * 结构：文件头 → 记分卡摘要 → 判定依据 / 下一步 → 口径披露 → 诚实边界补充 → 逐条明细。
 */
export function buildJournalCsv(review: SignalJournalReview): string {
  const out: string[] = [];
  const cells = (...xs: unknown[]): void => {
    out.push(csvLine(xs));
  };

  // ---- 文件头（# 注释行，也走 csvCell 统一转义，避免行内 ASCII 逗号撑裂列）----
  cells('# QuantPilot 信号日志与事后复盘 · 本地 CSV 导出');
  cells('# 仅本地写盘、不联网；用于线下核对，不构成投资建议、不预测未来走势。');
  cells('# 历史有正超额 ≠ 未来能复制 ≠ 买入依据；A 股有风险，任何决策请自行判断并自负盈亏。');
  cells('# 收益相关数字一律为原始小数（0.031 = +3.1%），未乘 100、未含交易成本。');
  cells('生成时刻', review.generatedAt);
  cells('复盘窗口(交易日)', review.horizon);
  cells('库内最新交易日', review.latestDate ?? '');
  cells('来源筛选', review.sourceFilter);
  out.push('');

  // ---- 记分卡摘要 ----
  cells('[记分卡摘要]');
  cells('项目', '值');
  const s = review.summary;
  cells('结论档位', review.verdictLabel);
  cells('一句话结论', review.headline);
  cells('冻结总数', s.total);
  cells('已复盘(参与统计)', s.reviewed);
  cells('未到期(pending)', s.pending);
  cells('数据缺失(invalid)', s.invalid);
  cells('冻结价偏差>1%条数', s.priceMismatch);
  cells('平均前向收益', s.avgForward);
  cells('中位前向收益', s.medianForward);
  cells('同期等权基准', s.avgBenchmark);
  cells('平均超额', s.avgExcess);
  cells('中位超额', s.medianExcess);
  cells('跑赢等权比例', s.winRate);
  cells('最好一笔超额', s.bestExcess);
  cells('最差一笔超额', s.worstExcess);
  cells('超额 t 统计', s.tStat);
  cells('最小样本门槛', s.minSample);
  cells('live / replay 冻结条数', `${review.bySource.live} / ${review.bySource.replay}`);
  out.push('');

  // ---- 判定依据 / 下一步 ----
  cells('[判定依据]');
  cells('序号', '内容');
  review.reasons.forEach((r, i) => cells(i + 1, r));
  out.push('');
  cells('[接下来该做什么]');
  cells('序号', '内容');
  review.whatToDo.forEach((w, i) => cells(i + 1, w));
  out.push('');

  // ---- 口径披露（完整带上：CSV 脱离 UI 后仍自带全部口径与免责）----
  cells('[口径披露]');
  cells('序号', '内容');
  review.notes.forEach((n, i) => cells(i + 1, n));
  cells('汇总方法', review.method);
  cells('免责声明', review.disclaimer);
  out.push('');

  // ---- 诚实边界补充（各 v0.9.29/30 区块的免责原样带入）----
  cells('[诚实边界补充]');
  cells('分组归因免责', review.attribution.disclaimer);
  cells('分组归因口径', review.attribution.method);
  cells('滚动记分卡提醒', review.rolling.caveat);
  cells('滚动记分卡观察', review.rolling.observation);
  cells('滚动记分卡口径', review.rolling.method);
  cells('来源口径对比提醒', review.sourceComparison.caveat);
  cells('稀释警告', review.sourceComparison.dilutionNote);
  cells('来源口径对比口径', review.sourceComparison.method);
  out.push('');

  // ---- 逐条复盘明细 ----
  cells('[逐条复盘明细]');
  cells(
    '基准日', '来源', '代码', '名称', '策略', '评分', '冻结价', '起点收盘', '终点收盘', '终点日',
    '冻结价偏差', '前向收益', '等权基准', '超额', '是否跑赢', '状态', '说明', '触发理由',
  );
  for (const r of review.rows) {
    cells(
      r.asOf,
      r.source,
      r.code,
      r.name,
      r.strategyId,
      r.score,
      r.frozenPrice,
      r.basePrice ?? '',
      r.endPrice ?? '',
      r.endDate ?? '',
      r.priceGap ?? '',
      r.forwardReturn ?? '',
      r.benchmarkReturn ?? '',
      r.excess ?? '',
      r.hit ?? '',
      r.status,
      r.note,
      r.reason,
    );
  }

  // CRLF 是 CSV / Excel 最稳的行尾；末尾补一个换行，方便追加核对
  return `${out.join('\r\n')}\r\n`;
}

/**
 * v0.9.32 把「全部窗口长度敏感度结果」渲染成 CSV 文本（零 IO，不含 BOM）。
 *
 * 与 buildJournalCsv 同样遵守三条铁律：
 *   ① 自带完整口径与免责 —— 窗口表脱离 UI 后仍随文件带上 caveat / method / disclaimer /
 *      一致性观察与「不构成投资建议」，绝不导出一张只有超额数字、没有免责的裸表；
 *   ② 复用 csvCell 的公式注入防护（结论标签 / 观察文本等自由文本同样转义）；
 *   ③ 收益 / 胜率 / t 统计一律原始小数，不预乘 100、不格式化；数字型负值保留裸值。
 *
 * 刻意不写「哪个窗口最好 / 推荐持有期」——结构里本就没有这类字段，
 * 逐窗口行按 horizon 升序固定输出（数据本身即升序，这里再按序取，不重排）。
 */
export function buildWindowSensitivityCsv(ws: WindowSensitivity): string {
  const out: string[] = [];
  const cells = (...xs: unknown[]): void => {
    out.push(csvLine(xs));
  };

  // ---- 文件头 ----
  cells('# QuantPilot 信号日志 · 窗口长度敏感度 · 本地 CSV 导出');
  cells('# 仅本地写盘、不联网；用于线下核对，不构成投资建议、不预测未来走势。');
  cells('# 这是「同一批冻结信号」在不同持有期下的事后统计，不是独立验证，也不是找最优持有期的工具。');
  cells('# 只挑一个跑赢的窗口宣称策略有效＝选择性呈现(p-hacking)；历史结论一致 ≠ 被验证有效 ≠ 未来能复制。');
  cells('# 收益 / 胜率 / t 统计一律为原始小数（0.031 = +3.1%），未乘 100、未含交易成本。');
  cells('生成时刻', ws.generatedAt);
  cells('来源筛选', ws.sourceFilter);
  cells('窗口列表(交易日)', ws.horizons.join(' / '));
  cells('最小样本门槛', ws.minSample);
  cells('一致性判定', ws.consistency);
  cells('一致性标签', ws.consistencyLabel);
  cells('出现过的结论档位', ws.verdictSpread.join(' / '));
  cells('计算通道', ws.computeVia ?? '未标注');
  cells('计算耗时(毫秒)', ws.elapsedMs ?? '');
  out.push('');

  // ---- 一致性观察 / 醒目提醒 / 口径 / 免责（原样带入，防断章取义）----
  cells('[一致性观察]');
  cells(ws.observation);
  out.push('');
  cells('[醒目提醒]');
  cells(ws.caveat);
  out.push('');
  cells('[汇总口径]');
  cells(ws.method);
  out.push('');
  cells('[免责声明]');
  cells(ws.disclaimer);
  out.push('');

  // ---- 逐窗口指标表（升序固定序，绝不按表现重排）----
  cells('[逐窗口事后结果]');
  cells(
    '复盘窗口(交易日)', '到期样本', '未到期', '数据缺失', '平均超额', '跑赢比例',
    't 统计', '结论档位', '结论标签', '样本达标',
  );
  for (const r of ws.rows) {
    cells(
      r.horizon,
      r.reviewed,
      r.pending,
      r.invalid,
      r.avgExcess ?? '',
      r.winRate ?? '',
      r.tStat ?? '',
      r.verdict,
      r.verdictLabel,
      r.sufficient ? 1 : 0,
    );
  }
  out.push('');
  cells('# 本文件由 QuantPilot 生成，仅本地保存。A 股有风险，任何决策请自行判断并自负盈亏。');

  // CRLF 是 CSV / Excel 最稳的行尾；末尾补一个换行，方便追加核对
  return `${out.join('\r\n')}\r\n`;
}
