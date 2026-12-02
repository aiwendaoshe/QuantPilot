// 多周期趋势评估（v0.9.22）—— 纯 TS、零 electron 依赖、无未来函数。
//
// ★★★ 定位（务必传达 UI，绝不违背）★★★
// 这是**基于已发生 K 线的趋势状态评估**，不是、也永远不可能是「未来走势预测」。
// 它回答的是「截至最后一根 K 线，短/中/长周期各处于什么技术状态、风险几何」，
// 而不是「明天/下周会涨还是会跌」。任何声称能确定性预测未来的说法都是错误的。
//
// 为什么这样设计：
//   - 短期（日级）价格近似随机游走，方向不可预测；能稳健识别的是「趋势状态」与「风险位置」。
//   - 专业量化软件真正做的是：多周期共振判断 + 概率情景 + 风险收益比 + 仓位纪律，
//     把「能不能赚钱」的不确定性问题，转化为「风险是否可控、赔率是否划算」的决策问题。
//
// 无未来函数：所有计算只读取传入 bars 的最后一根及历史，不使用任何未来数据。
// 价格口径：与本地 K 线一致（前复权 qfq），绝对价位是复权价，相对结构有意义。
import type { DailyBar } from '../src/shared/types/stock';
import type {
  CycleKey,
  CycleAssessment,
  TrendState,
  RiskReward,
  BeginnerGuard,
  Scenario,
  TrendAnalysisResult,
} from '../src/shared/types/ipc';
import { maSeries, lastDefined, slopeUp, annualizedVolatility, pctChange } from './indicators';

const DISCLAIMER =
  '本模块是对「已发生 K 线」的技术状态评估，不是对未来走势的预测，更不构成投资建议。' +
  '短期价格近似随机游走，任何人都无法确定性预知涨跌；支撑/压力与情景区间基于近期高低点与历史波动，' +
  '仅代表赔率与风险位置参考，不代表价格一定会到达。' +
  '上方目标已按中期趋势修正：空头排列/偏弱震荡时取 MA20、MA60 或近 20 日反弹高点中最近的一条，' +
  '而不是区间最高价（那是下跌前的价格）；修正前后的数值会同时展示，请勿只看修正后那一个。' +
  '口径提示：本地为前复权 qfq 数据，序列会随未来除权重绘，绝对价位与当时实盘价不同。' +
  '请自行判断、控制仓位、风险自担。';

/** 从均线组合判定趋势状态与强度（供三周期共用） */
function assessFromMA(
  maFast: number | null,
  maMid: number | null,
  maSlow: number | null,
  price: number,
  fastUp: boolean,
  midUp: boolean,
  slowUp: boolean,
): { state: TrendState; strength: number; detail: string } {
  if (maFast === null || maMid === null || maSlow === null) {
    return { state: '横盘震荡', strength: 50, detail: '样本不足，均线尚未成型，状态不明。' };
  }
  const bull = maFast > maMid && maMid > maSlow;
  const bear = maFast < maMid && maMid < maSlow;
  const upCount = Number(fastUp) + Number(midUp) + Number(slowUp);
  const aboveAll = price > maFast && price > maMid && price > maSlow;
  const belowAll = price < maFast && price < maMid && price < maSlow;

  if (bull && upCount >= 2 && aboveAll) {
    return {
      state: '多头排列',
      strength: Math.min(100, 78 + upCount * 7),
      detail: `短中长期均线依次向上排列，价格站上全部均线，${upCount}/3 条均线向上。`,
    };
  }
  if (bear && upCount <= 1 && belowAll) {
    return {
      state: '空头排列',
      strength: Math.max(0, 22 - upCount * 7),
      detail: `短中长期均线依次向下排列，价格位于全部均线之下，仅 ${upCount}/3 条均线向上。`,
    };
  }
  if (bull || (aboveAll && upCount >= 2)) {
    return {
      state: '偏强震荡',
      strength: 62 + upCount * 4,
      detail: `均线偏多或价格站上均线，但排列/方向未完全共振（${upCount}/3 向上）。`,
    };
  }
  if (bear || (belowAll && upCount <= 1)) {
    return {
      state: '偏弱震荡',
      strength: 38 - upCount * 4,
      detail: `均线偏空或价格位于均线下方，但尚未完全空头排列（${upCount}/3 向上）。`,
    };
  }
  return {
    state: '横盘震荡',
    strength: 50,
    detail: `均线交织、方向不一致（${upCount}/3 向上），典型的震荡整理状态。`,
  };
}

/** 评估单个周期：周期长度用「该周期均线参数」定义，直接对日线取对应均线（比重采样更稳健） */
function assessCycle(
  bars: DailyBar[],
  key: CycleKey,
  label: string,
  fastP: number,
  midP: number,
  slowP: number,
): CycleAssessment {
  const price = bars[bars.length - 1].close;
  const f = maSeries(bars, fastP);
  const m = maSeries(bars, midP);
  const s = maSeries(bars, slowP);
  const res = assessFromMA(
    lastDefined(f),
    lastDefined(m),
    lastDefined(s),
    price,
    slopeUp(f, 3),
    slopeUp(m, 3),
    slopeUp(s, 3),
  );
  return {
    key,
    label,
    basis: `均线 MA${fastP}/MA${midP}/MA${slowP}（日线）`,
    strength: Math.round(res.strength),
    state: res.state,
    detail: res.detail,
    bars: bars.length,
  };
}

/** 近 n 日平均振幅（ATR 简化代理；情景区间与下方外推共用同一把尺子） */
function avgRange(bars: DailyBar[], n: number): number {
  const from = Math.max(1, bars.length - n);
  let sum = 0;
  let cnt = 0;
  for (let i = from; i < bars.length; i++) {
    sum += bars[i].high - bars[i].low;
    cnt += 1;
  }
  return cnt > 0 ? sum / cnt : 0;
}

/**
 * 计算风险收益位置（近 window 日高低点 + **中期趋势修正**）
 *
 * ★ v0.9.60 为什么必须修：原口径把「近 60 日最高」当上方空间，在中期空头排列里
 *   那个价位是下跌之前的价格、中间压着层层套牢盘与正在下压的均线。深物业 A 那种
 *   「上方 +89.6%」的赔率毫无实战意义，它只说明「跌了很多」，不说明「能涨回去」。
 *
 * 现口径：
 *   - 中期空头排列 / 偏弱震荡 → 压力位取 MA20、MA60、近 20 日反弹高点中**最近**的那条；
 *   - 中期横盘 → 取近 20 日箱体上沿；
 *   - 中期多头 → 仍用近 60 日最高（趋势里价格本来就在创新高）。
 *   下方空间保持保守口径（近 window 日最低）；但价格已经贴/破前低时，那点「下方 2%」
 *   是假安全垫，改按 2×ATR 外推。
 *
 * 修正前后的两个数都留在结果里（rawResistance / rawUpsidePct），UI 必须同时展示，
 * 不许只给一个好看的数字。
 */
function calcRiskReward(bars: DailyBar[], window: number, cycles: CycleAssessment[]): RiskReward {
  const w = Math.min(window, bars.length);
  const price = bars[bars.length - 1].close;

  let hi = -Infinity;
  let lo = Infinity;
  for (const b of bars.slice(-w)) {
    if (b.high > hi) hi = b.high;
    if (b.low < lo) lo = b.low;
  }
  const w20 = Math.min(20, bars.length);
  let hi20 = -Infinity;
  for (const b of bars.slice(-w20)) {
    if (b.high > hi20) hi20 = b.high;
  }

  const midState = cycles.find((c) => c.key === 'mid')?.state ?? '横盘震荡';
  const ma20 = lastDefined(maSeries(bars, 20));
  const ma60 = lastDefined(maSeries(bars, 60));
  const bearish = midState === '空头排列' || midState === '偏弱震荡';

  let resistance = hi;
  let resistanceBasis = `近${w}日最高`;

  if (bearish) {
    // 空头结构里「第一道墙」是头上那条均线，不是下跌前的高点
    const cands: Array<{ v: number; label: string }> = [];
    if (ma20 !== null && ma20 > price * 1.001) cands.push({ v: ma20, label: 'MA20 压制位' });
    if (ma60 !== null && ma60 > price * 1.001) cands.push({ v: ma60, label: 'MA60 压制位' });
    if (hi20 > price * 1.001) cands.push({ v: hi20, label: '近20日反弹高点' });
    cands.sort((a, b) => a.v - b.v);
    if (cands.length > 0) {
      resistance = cands[0].v;
      resistanceBasis = cands[0].label;
    } else {
      resistanceBasis = `近${w}日最高（现价已站上均线，空头结构待确认）`;
    }
  } else if (midState === '横盘震荡') {
    if (hi20 > price * 1.001) {
      resistance = hi20;
      resistanceBasis = '近20日箱体上沿';
    } else {
      resistanceBasis = `近${w}日最高（已突破箱体）`;
    }
  } else {
    resistanceBasis = `近${w}日最高（趋势上沿）`;
  }
  // 兜底：压力位不得低于现价（否则「上方空间」会是负数，UI 无法解释）
  if (!(resistance > price)) resistance = price;

  let support = lo;
  let supportBasis = `近${w}日最低`;
  const atr = avgRange(bars, 14);
  if (price > 0 && hi > 0 && (price - lo) / price < 0.015) {
    const projected = price - Math.max(atr * 2, price * 0.03);
    if (projected > 0 && projected < support) {
      support = projected;
      supportBasis = '前低已破/贴近，按 2×ATR 外推';
    }
  }

  const rawUpsidePct = price > 0 ? ((hi - price) / price) * 100 : 0;
  const upsidePct = price > 0 ? Math.max(0, ((resistance - price) / price) * 100) : 0;
  const downsidePct = price > 0 ? Math.max(0, ((price - support) / price) * 100) : 0;
  const rewardRisk = downsidePct > 0.3 ? +(upsidePct / downsidePct).toFixed(2) : null;

  return {
    price: +price.toFixed(4),
    resistance: +resistance.toFixed(4),
    support: +support.toFixed(4),
    upsidePct: +upsidePct.toFixed(2),
    downsidePct: +downsidePct.toFixed(2),
    rewardRisk,
    window: w,
    midState,
    rawResistance: +hi.toFixed(4),
    rawUpsidePct: +rawUpsidePct.toFixed(2),
    resistanceBasis,
    supportBasis,
    trendAdjusted: Math.abs(resistance - hi) > 1e-6,
  };
}

/** 小白守护：风险等级 + 红旗 + 仓位纪律 */
function calcGuard(
  bars: DailyBar[],
  cycles: CycleAssessment[],
  rr: RiskReward,
): BeginnerGuard {
  const price = bars[bars.length - 1].close;
  const vol = annualizedVolatility(bars, 20);
  const flags: string[] = [];
  let score = 0;

  // 波动率维度
  if (vol > 0.8) {
    score += 30;
    flags.push('年化波动率很高（>80%），价格大起大落，仓位宜轻。');
  } else if (vol > 0.5) {
    score += 18;
    flags.push('年化波动率偏高（>50%），注意回撤风险。');
  }

  // 位置维度：距近 20 日高点很近（追高风险）
  // v0.9.60：这里改用修正前的区间高点，否则空头股被「均线压制位」贴近后会被误判成「追高」
  const nearHigh = rr.rawResistance > 0 && (rr.rawResistance - price) / rr.rawResistance < 0.03;
  if (nearHigh) {
    score += 15;
    flags.push('现价接近近期高点，追高的短期回撤风险上升。');
  }

  // 空头排列维度
  const bearCount = cycles.filter((c) => c.state === '空头排列').length;
  if (bearCount >= 2) {
    score += 25;
    flags.push('多个周期处于空头排列，趋势偏弱，请勿逆势重仓。');
  }

  // 近期大涨（放量滞涨/过热代理）：近 5 日涨幅 > 25%
  if (bars.length > 5) {
    const ret5 = pctChange(price, bars[bars.length - 6].close);
    if (ret5 > 0.25) {
      score += 20;
      flags.push('近 5 日涨幅超过 25%，短期涨幅过快，警惕获利回吐。');
    } else if (ret5 < -0.2) {
      score += 15;
      flags.push('近 5 日跌幅超过 20%，处于快速下跌中，接飞刀风险高。');
    }
  }

  // 赔率维度
  if (rr.rewardRisk !== null && rr.rewardRisk < 1) {
    score += 12;
    flags.push('上方空间小于下方空间，当前位置赔率不划算。');
  }

  // 趋势修正维度（v0.9.60）：上方只是均线压制位时，别把「反弹」当「趋势」
  if (rr.trendAdjusted && rr.upsidePct < 5) {
    score += 10;
    flags.push(
      `中期${rr.midState}，上方最近压力是「${rr.resistanceBasis}」，只有 +${rr.upsidePct.toFixed(1)}% 空间，反弹空间有限。`,
    );
  }

  const riskScore = Math.min(100, score);
  const riskLevel: BeginnerGuard['riskLevel'] =
    riskScore >= 70 ? '极高' : riskScore >= 50 ? '高' : riskScore >= 28 ? '中' : '低';
  const discipline =
    riskLevel === '极高' || riskLevel === '高'
      ? '风险偏高：若参与，务必小仓位试探、设好止损，切勿追高或梭哈；不懂不碰。'
      : riskLevel === '中'
        ? '风险中等：控制单票仓位，设定明确止损位后再考虑，分散配置。'
        : '风险相对可控：仍须独立思考、控制仓位，任何投资都可能亏损，风险自担。';

  return { riskLevel, riskScore, redFlags: flags, discipline };
}

/** 概率情景：以 ATR 尺度给出「若当前状态延续」的价格区间（不是预测，是赔率尺） */
function calcScenarios(bars: DailyBar[], rr: RiskReward): Scenario[] {
  const price = bars[bars.length - 1].close;
  const band = Math.max(avgRange(bars, 15) * 3, price * 0.05); // 约 3 倍 ATR，至少 5%
  // v0.9.60：强势情景的上沿不得超过「趋势修正后的压力位」，否则又变成画饼
  const upCap = rr.resistance > price ? rr.resistance : price * 1.02;
  const bullHigh = Math.max(price * 1.005, Math.min(price + band, upCap));
  // 三个情景共用同一道天花板：都不许越过第一道压力，避免「换个情景名就画更大的饼」
  const rangeHigh = Math.max(price * 1.005, Math.min(price + band * 0.6, upCap));
  const weakHigh = Math.max(price * 1.001, Math.min(price * 1.02, upCap));

  const scenarios: Scenario[] = [
    {
      name: '若强势状态延续',
      low: +(price * 0.98).toFixed(2),
      high: +bullHigh.toFixed(2),
      note:
        rr.trendAdjusted
          ? `按近 15 日平均振幅向上推，但被「${rr.resistanceBasis}」封顶 —— 不越过它，就不叫突破。`
          : '趋势向上时的参考波动区间（基于近 15 日平均振幅），不代表一定能到达。',
    },
    {
      name: '若转入震荡',
      low: +(price - band * 0.6).toFixed(2),
      high: +rangeHigh.toFixed(2),
      note: '多空分歧、均线交织时的常见震荡区间参考。',
    },
    {
      name: '若趋势转弱',
      low: +(price - band).toFixed(2),
      high: +weakHigh.toFixed(2),
      note: '趋势转弱、支撑失守时的参考下行区间，用于提前想好止损。',
    },
  ];
  return scenarios;
}

/** 主入口：三周期趋势评估 */
export function analyzeTrend(bars: DailyBar[], code: string): TrendAnalysisResult | null {
  if (!bars || bars.length < 30) return null;

  const cycles: CycleAssessment[] = [
    assessCycle(bars, 'short', '短期', 5, 10, 20),
    assessCycle(bars, 'mid', '中期', 20, 30, 60),
    assessCycle(bars, 'long', '长期', 60, 120, 250),
  ];
  // 样本不足时（如上市次新），长周期均线未成型会降级为横盘；strength 已在内部处理。

  const rr = calcRiskReward(bars, 60, cycles);
  const guard = calcGuard(bars, cycles, rr);
  const scenarios = calcScenarios(bars, rr);

  // 共振度（审计修复 2026-11-29）：原公式把方向化 strength（多头≈95/空头≈20/横盘50）混进
  // consensus，导致「三周期共振偏空」也拿 ≈69 分却配「趋势较弱」标签，语义自相矛盾。
  // 现 consensus 只表达**方向一致性**（0~100），平均强度拆到 strengthAvg 单独字段。
  const bullStates: TrendState[] = ['多头排列', '偏强震荡'];
  const bearStates: TrendState[] = ['空头排列', '偏弱震荡'];
  const bullCount = cycles.filter((c) => bullStates.includes(c.state)).length;
  const bearCount = cycles.filter((c) => bearStates.includes(c.state)).length;
  const sameDir = Math.max(bullCount, bearCount);
  const avgStrength = cycles.reduce((s, c) => s + c.strength, 0) / cycles.length;
  const consensus = Math.round((sameDir / 3) * 100);
  const strengthAvg = Math.round(avgStrength);
  let consensusLabel: string;
  if (bullCount === 3) consensusLabel = '三周期共振偏多，但共振不等于必涨，仍需看风险位置。';
  else if (bearCount === 3) consensusLabel = '三周期共振偏空，趋势较弱，谨慎为上。';
  else if (bullCount >= 2 || bearCount >= 2) consensusLabel = '周期间存在分歧，趋势处于过渡/选择方向阶段。';
  else consensusLabel = '周期方向混乱，典型的无明确趋势状态。';

  // 一句话总评（状态描述，无买卖指令）
  const states = cycles.map((c) => `${c.label}${c.state}`).join('、');
  const summary = `${states}；方向一致性 ${consensus}/100（非强弱分），风险等级「${guard.riskLevel}」。这只是技术状态描述，不是涨跌预测。`;

  return {
    code,
    date: bars[bars.length - 1].date,
    cycles,
    consensus,
    strengthAvg,
    consensusLabel,
    riskReward: rr,
    guard,
    scenarios,
    summary,
    disclaimer: DISCLAIMER,
    bars: bars.length,
  };
}
