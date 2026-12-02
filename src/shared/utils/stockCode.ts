/**
 * 股票代码归一化（v0.9.60）
 *
 * 为什么单独抽出来：个股详情页要允许用户「直接输 6 位数字」，但本地库内所有
 * code 都是带交易所前缀的 `sh.600000` 形态。归一化规则必须**唯一**，
 * 否则前端猜一套、后端查一套，就会出现「输入 600000 查不到 600000」这种鬼故事。
 *
 * 纯函数、零依赖，渲染层与主进程都能用，也便于离线断言。
 */

const PREFIXED = /^(sh|sz|bj)\.(\d{6})$/;

/**
 * 把用户输入归一化成库内口径（`sh.600000` / `sz.000001` / `bj.430047`）。
 * 无法判定时返回空串 —— 调用方必须显式处理「没认出来」，不许瞎猜一个市场。
 *
 * 判定依据（A 股现行代码段）：
 *   sh: 60/68/90（主板/科创板/B 股）、5（沪市基金）、11（沪市可转债）
 *   sz: 00/30/20（主板/创业板/B 股）、15/16/18（深市基金）、12（深市可转债）
 *   bj: 4/8（北交所，含原新三板 43/83/87 段）
 */
export function normalizeStockCode(input: string): string {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return '';
  const pre = PREFIXED.exec(raw);
  if (pre) return `${pre[1]}.${pre[2]}`;

  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length !== 6) return '';

  if (/^(60|68|90|50|51|56|58|11)/.test(digits)) return `sh.${digits}`;
  if (/^(00|30|20|15|16|18|12)/.test(digits)) return `sz.${digits}`;
  if (/^(4|8)/.test(digits)) return `bj.${digits}`;
  return '';
}

/** 代码 → 交易所中文短名（仅用于展示，不参与任何判定） */
export function marketLabelOf(code: string): string {
  const c = normalizeStockCode(code);
  if (c.startsWith('sh.')) return '沪';
  if (c.startsWith('sz.')) return '深';
  if (c.startsWith('bj.')) return '北';
  return '—';
}
