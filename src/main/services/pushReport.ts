/**
 * v0.9.71 飞书推送文案（纯函数，不依赖 Electron / 数据库，便于专项验证）。
 *
 * ★ 与仪表盘同源：直接使用选股结果里附带的共振池和 v0.9.70 风控字段，
 *   不再拿「单榜 Top10 + 旧七因子分」冒充选股结论。
 * ★ 只列通过门禁的安全共振标的：共振池里的红灯、逆风、高位追涨条目一律不推成行动清单。
 * ★ 全中文输出：策略类型、技术缩写都转成中文（必要处括号保留英文原文便于复核）。
 * ★ 不构成投资建议：文案只做技术状态评估与风险提示。
 */
import type {
  MarketRegime,
  ResonanceAttribution,
  ResonanceEntry,
  ResonanceRiskSummary,
} from '@shared/types/ipc';
import { SIGNAL_TYPE_LABELS } from '@shared/constants/strategies';

export interface PushReportInput {
  resonance?: ResonanceEntry[];
  resonanceRisk?: ResonanceRiskSummary;
  resonanceAttribution?: ResonanceAttribution;
  marketRegime?: MarketRegime | null;
  dataDate?: string | null;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 技术缩写中文化；无法完全替换的缩写用「中文（英文）」保留复核锚点 */
function cn(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/BIAS20/g, '20日乖离率（BIAS20）')
    .replace(/\bBIAS\b/g, '乖离率（BIAS）')
    .replace(/\bMA20\b/g, '20日均线（MA20）')
    .replace(/\bMA60\b/g, '60日均线（MA60）')
    .replace(/\btrend\b/gi, '趋势')
    .replace(/\breversal\b/gi, '反包')
    .replace(/\bbreakout\b/gi, '突破')
    .replace(/\blimitdown\b/gi, '跌停反包');
}

/** 股票代码去掉英文交易所前缀，改成中文市场名 */
function marketOf(code: string): string {
  const m = /^(sh|sz|bj)\.(.+)$/i.exec(code ?? '');
  if (!m) return code ?? '';
  const market = m[1]!.toLowerCase() === 'sh' ? '沪市' : m[1]!.toLowerCase() === 'sz' ? '深市' : '北交所';
  return `${market} ${m[2]}`;
}

/** 通过全部风控门禁、且允许出现在默认首页的共振标的 */
export function safeResonanceOf(entries: readonly ResonanceEntry[] | undefined): ResonanceEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => e.safe === true && e.homeVisible !== false && e.priority !== false);
}

/**
 * 生成飞书文本日报。
 * @param input 选股结果里的共振/风控字段（缺失时如实说明，不伪造「今日无信号」）
 * @param at 推送时刻，仅用于标题日期
 */
export function formatPushReport(input: PushReportInput, at: Date = new Date()): string {
  const title = `【QuantPilot（量化选股工具）每日选股 · ${at.getFullYear()}/${pad2(at.getMonth() + 1)}/${pad2(at.getDate())}】`;
  const lines: string[] = [title];

  const all = Array.isArray(input.resonance) ? input.resonance : null;
  if (all === null) {
    lines.push('共振池数据缺失（可能是旧缓存），请点击「重新选股」后重试。');
    lines.push('说明：本推送只展示通过风控门禁的真共振标的，不构成投资建议。');
    return lines.join('\n');
  }

  const risk = input.resonanceRisk;
  const attribution = input.resonanceAttribution;
  const state = risk?.regimeState ?? input.marketRegime?.state ?? '样本不足';
  const safeAll = safeResonanceOf(all);
  const shown = safeAll.slice(0, 5);
  const dataDate = input.dataDate ?? attribution?.date ?? '未知';

  lines.push(`数据日期：${dataDate}｜市场状态：${state}`);
  lines.push(
    `安全共振标的：${safeAll.length} 只（展示前 ${shown.length} 只）`
    + `｜共振池 ${all.length} 条｜风控降级或隐藏 ${all.length - safeAll.length} 条`,
  );

  if (shown.length === 0) {
    lines.push('今日无通过风控门禁的安全共振标的，建议空仓观望。');
  } else {
    lines.push('安全共振标的：');
    shown.forEach((e, i) => {
      const dims = e.dimensionLabels?.length
        ? e.dimensionLabels.join('+')
        : `${e.dimensions ?? e.strategies.length}个维度`;
      const hits = e.strategies
        .map((h) => `${h.name} ${Math.round(h.score)}分`)
        .join('、');
      const type = SIGNAL_TYPE_LABELS[e.signal?.type] ?? '其他';
      const price = typeof e.price === 'number' && Number.isFinite(e.price) ? `｜参考价：¥${e.price.toFixed(2)}` : '';
      lines.push(`${i + 1}. ${e.name}（${marketOf(e.code)}）｜共振维度：${dims}｜命中策略：${hits}｜信号类型：${type}${price}`);
    });
  }

  // 风险提示：安全标的为 0 时用主子指定的空仓原文；其余情况给降级/追涨计数，便于复核。
  const banner = cn(risk?.emptyBanner) || cn(risk?.warning);
  if (banner) lines.push(`风控：${banner}`);
  const dropped: string[] = [];
  if (risk?.highChaseCount) dropped.push(`高位追涨 ${risk.highChaseCount} 条`);
  if (risk?.redCount) dropped.push(`红灯策略 ${risk.redCount} 条`);
  if (risk?.headwindCount) dropped.push(`逆风趋势 ${risk.headwindCount} 条`);
  if (dropped.length) lines.push(`剔除统计：${dropped.join('、')}（已剥夺置顶资格，不列为推荐）`);

  // 空池也要给出「为什么空」——这是 v0.9.68 宏观归因的价值所在。
  if (attribution) {
    lines.push(`归因：${cn(attribution.text)}`);
    lines.push(`提示：${cn(attribution.advice)}`);
  }

  lines.push('说明：仅做技术状态评估与风险提示，不预测涨跌，不构成投资建议。');
  return lines.join('\n');
}
