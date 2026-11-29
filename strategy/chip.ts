// 筹码分布（v0.9.21）—— 纯 TS、零 electron 依赖。
//
// 定位：**本地 K 线可算**的成本分布估算，辅助看筹码峰与获利盘。不依赖任何外部数据源。
//
// ⚠️ 诚实边界（务必传达到 UI）：
//   真实筹码分布需要「逐笔成交 + 流通股本 + 大小单拆分」，本地只有日 K（开高低收/量/额），
//   所以这里用经典「三角形分布 + 换手衰减」做**估算**：
//     ① 每根 K 线把成交量按三角分布摊到 [low, high]（峰在当日均价 (h+l+c)/3）；
//     ② 每来一根新 K 线，旧筹码按「换手率代理」衰减，再叠加当日新筹码。
//   换手率代理 = 当日成交量 / 近 N 日平均成交量（本地无流通股本，无法算真实换手率），
//   并限制在 [0.01, 0.35] 防止极端放量把历史一笔抹平。
//   结论：这是**成本密集区估算**，不是交易所真实持仓分布，只能看趋势/相对位置，不能当精确数据。
//
// 价格口径：与本地 K 线一致（前复权 qfq）。后复权会改变绝对价格，筹码峰的「位置」是相对的，
// 但「筹码集中在哪段价格、当前价上方/下方各多少」的相对结构不变。
import type { DailyBar } from '../src/shared/types/stock';
import type { ChipDistributionResult, ChipBin } from '../src/shared/types/ipc';

const METHOD =
  '本地日K估算：成交量按三角分布摊到当日[最低,最高]价区间（峰在均价），逐日按换手率代理衰减；' +
  '换手率代理=当日量/近20日均量（本地无流通股本，非真实换手）。价格与K线同为前复权口径。' +
  '非交易所逐笔真实筹码，仅供看成本密集区与相对获利盘。';

/** 计算换手率代理序列：volume_i / 近 window 日均量，裁剪到 [0.01, 0.35] */
function turnoverProxies(bars: DailyBar[], window = 20): number[] {
  const out: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    const from = Math.max(0, i - window + 1);
    let sum = 0;
    for (let j = from; j <= i; j++) sum += bars[j]!.volume;
    const avg = sum / (i - from + 1);
    const raw = avg > 0 ? bars[i]!.volume / avg : 0;
    out.push(Math.min(0.35, Math.max(0.01, raw)));
  }
  return out;
}

/**
 * 筹码分布主函数。
 * @param bars 升序日 K（至少 1 根）
 * @param code 股票代码
 * @param binCount 价格档位数（默认 100，越多越精细）
 */
export function computeChipDistribution(
  bars: DailyBar[],
  code: string,
  binCount = 100,
): ChipDistributionResult | null {
  if (bars.length === 0) return null;
  const n = Math.max(20, Math.min(200, Math.floor(binCount)));

  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    if (b.low < lo) lo = b.low;
    if (b.high > hi) hi = b.high;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return null;

  const step = (hi - lo) / n;
  // 每档价格中枢
  const prices: number[] = Array.from({ length: n }, (_, i) => +(lo + step * (i + 0.5)).toFixed(4));
  // 筹码量数组（未归一化）
  const chips = new Float64Array(n);
  const turnovers = turnoverProxies(bars);

  for (let k = 0; k < bars.length; k++) {
    const bar = bars[k]!;
    const t = turnovers[k]!;

    // ① 旧筹码衰减：(1 - 换手率代理)
    for (let i = 0; i < n; i++) chips[i]! *= 1 - t;

    // ② 当日新筹码按三角分布摊到 [low, high]，峰在均价
    const avg = (bar.high + bar.low + bar.close) / 3;
    const peakIdx = Math.max(0, Math.min(n - 1, Math.floor((avg - lo) / step)));
    const lowIdx = Math.max(0, Math.min(n - 1, Math.floor((bar.low - lo) / step)));
    const highIdx = Math.max(0, Math.min(n - 1, Math.floor((bar.high - lo) / step)));

    // 三角核：从 lowIdx 线性升到 peakIdx，再线性降到 highIdx；区间外为 0
    let weightSum = 0;
    const w = new Float64Array(n);
    for (let i = lowIdx; i <= highIdx; i++) {
      let val = 0;
      if (peakIdx > lowIdx && i <= peakIdx) {
        val = (i - lowIdx + 1) / (peakIdx - lowIdx + 1);
      } else if (highIdx > peakIdx && i > peakIdx) {
        val = (highIdx - i + 1) / (highIdx - peakIdx + 1);
      } else {
        val = 1; // low==high（一字板）或峰在端点
      }
      w[i] = val;
      weightSum += val;
    }
    if (weightSum > 0) {
      for (let i = lowIdx; i <= highIdx; i++) chips[i]! += bar.volume * (w[i]! / weightSum);
    }
  }

  // 总量归一化为百分比
  let total = 0;
  for (let i = 0; i < n; i++) total += chips[i]!;
  if (total <= 0) return null;

  const bins: ChipBin[] = Array.from({ length: n }, (_, i) => ({
    price: prices[i]!,
    ratio: +((chips[i]! / total) * 100).toFixed(4),
  }));

  // 加权平均成本
  let costSum = 0;
  for (let i = 0; i < n; i++) costSum += prices[i]! * chips[i]!;
  const avgCost = +(costSum / total).toFixed(4);

  // 当前价（最后一根收盘）
  const currentPrice = bars[bars.length - 1]!.close;

  // 获利盘比例：当前价之下（含）的筹码占比
  let below = 0;
  for (let i = 0; i < n; i++) if (prices[i]! <= currentPrice) below += chips[i]!;
  const profitRatio = +((below / total) * 100).toFixed(2);

  // 90% 成本区间：累计 5% ~ 95% 分位对应的价格
  const sortedIdx = Array.from({ length: n }, (_, i) => i).sort((a, b) => prices[a]! - prices[b]!);
  let cum = 0;
  let low90 = prices[0]!;
  let high90 = prices[n - 1]!;
  let gotLow = false;
  for (const i of sortedIdx) {
    cum += chips[i]! / total;
    if (!gotLow && cum >= 0.05) {
      low90 = prices[i]!;
      gotLow = true;
    }
    if (cum >= 0.95) {
      high90 = prices[i]!;
      break;
    }
  }
  // 审计修复 2026-11-29：原 concentration90 = (high-low)/(high+low) 其实是「相对宽度」，
  // 越大越分散，与字段名「集中度」和 UI 文案相反。现改为真正的集中度 = 1 - 宽度（越大越集中），
  // 原宽度值另存 width90 保留口径连续性。
  const width90 = +((high90 - low90) / (high90 + low90)).toFixed(4);
  const concentration90 = +(1 - width90).toFixed(4);

  // 最大筹码峰
  let peakI = 0;
  for (let i = 1; i < n; i++) if (chips[i]! > chips[peakI]!) peakI = i;

  return {
    code,
    date: bars[bars.length - 1]!.date,
    currentPrice: +currentPrice.toFixed(4),
    bins,
    profitRatio,
    avgCost,
    range90: { low: +low90.toFixed(4), high: +high90.toFixed(4) },
    concentration90,
    width90,
    mainPeakPrice: prices[peakI]!,
    bars: bars.length,
    method: METHOD,
  };
}
