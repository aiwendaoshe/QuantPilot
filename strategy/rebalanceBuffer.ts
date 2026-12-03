/**
 * v0.9.63 · 排序增强层（LambdaRank）高换手修复：缓冲带 + 最小持仓周期。
 *
 * ★ 这是一个**抑制换手的实验机制**，不保证收益，也不保证降低风险。
 *   它只在「调仓日决定换不换仓」这一层加摩擦；真正的强制卖出（止损 / 末根 / 退市）
 *   仍由回测引擎按既有规则处理，本模块绝不越权干预。
 *
 * ★ 数据铁律：只用**已发生信息**。`scoreOf` / `industryOf` / `heldDaysOf` 都由调用方
 *   按决策日 T 的时点口径提供（行业来自 financial_factors 的 PIT BOARD_NAME，
 *   不用 sector_members 当前快照 —— 那会引入前视偏差）。本模块零 IO、零时钟、零数据库。
 *
 * ★ 不接真实资金、不构成投资建议；默认关闭，仅供成本对照实验与审计使用。
 */

/** 决策原因（全部可枚举、可审计，不允许「 silently skipped 」） */
export type ReplacementReason =
  | 'minHoldDays'             // 持仓未满最小周期，强制保留
  | 'alreadyHeld'             // 候选已在持仓中，不重复买
  | 'industryUnknown'         // 候选行业无法判定 → 宁可漏不可错，跳过替换
  | 'heldIndustryUnknown'     // 同行业 / 全局池里的持仓行业无法判定 → 不作为替换对象
  | 'scoreUnavailable'        // 候选分数无效
  | 'heldScoreUnavailable'    // 持仓分数无效，不能做比较基准
  | 'noEligibleHeld'          // 没有任何可替换的持仓
  | 'sameIndustryBelowBuffer' // 同行业最优持仓也未超过缓冲带
  | 'globalBelowBuffer'       // 全局最差持仓也未超过缓冲带（行业无持仓时的兜底）
  | 'sameIndustryReplacement' // 同行业内触发替换
  | 'globalReplacement'       // 行业无持仓，按全局最差持仓触发替换
  | 'kept';                   // 未触发替换，保留

export interface ReplacementDecision {
  /** 被决策的 code（候选或持仓） */
  code: string;
  action: 'keep' | 'sell' | 'buy' | 'skip';
  reason: ReplacementReason;
  /** 该 code 的时点行业（未知时为 undefined） */
  industry?: string;
  /** 该 code 的时点分数（不可用时为 undefined） */
  score?: number;
  /** 比较 / 替换对象（sell 决策里是被谁替换；buy 决策里是被替换的持仓） */
  againstCode?: string;
  againstScore?: number;
  /** 实际生效的替换阈值 */
  threshold?: number;
  /** 持仓天数（仅持仓侧有值） */
  heldDays?: number;
  /** 是否走了「行业无持仓 → 全局最差」兜底路径 */
  fallbackGlobal?: boolean;
  /** 人读原因，便于审计逐笔回溯 */
  detail: string;
}

export interface ReplacementInput {
  /** 当前持仓 code 列表 */
  held: readonly string[];
  /** 候选 code 列表（通常已按目标分数降序；本函数自身也会按 scoreOf 再排一次） */
  candidates: readonly string[];
  /** 决策日 T 的时点分数；不可返回 NaN/Infinity，返回 null/undefined 即「分数未知」 */
  scoreOf: (code: string) => number | null | undefined;
  /** 决策日 T 的时点行业；空串 / null / undefined 均视为「无法判定」 */
  industryOf: (code: string) => string | null | undefined;
  /** 缓冲带比例，缺省 0.2（候选须比被替换持仓高 20% 以上） */
  bufferPct?: number;
  /** 最小持仓周期（交易日，下限），缺省 3；不足者一律保留 */
  minHoldDays?: number;
  /** 持仓已持有天数；缺省视为无限大（即全部可替换） */
  heldDaysOf?: (code: string) => number;
}

export interface ReplacementPlan {
  keep: string[];
  sell: string[];
  buy: string[];
  decisions: ReplacementDecision[];
  /** 审计统计 */
  stats: {
    held: number;
    candidates: number;
    minHoldLocked: number;
    industryUnknown: number;
    globalFallbacks: number;
    replacements: number;
  };
}

/**
 * 正分数严格按题设 `candidate > worst * (1 + bufferPct)`；
 * 非正分数若照搬乘法会把阈值反向（worst=-10 → -12，使更差的 -11 也「通过」），
 * 因此改用加法缓冲 `worst + bufferPct * max(1, |worst|)`，并要求严格优于 worst。
 */
function improvementThreshold(worst: number, bufferPct: number): number {
  return worst > 0
    ? worst * (1 + bufferPct)
    : worst + bufferPct * Math.max(1, Math.abs(worst));
}

/**
 * 调仓日替换计划（纯函数，同输入同输出，无副作用）。
 *
 * 规则：
 *   ① heldDays < minHoldDays 的持仓一律 keep（止损另由回测引擎处理，本函数不干预）；
 *   ② 候选只在**同行业**持仓里找分数最低者，超过 `worst * (1 + bufferPct)` 才替换；
 *   ③ 同行业没有可替换持仓时，用全局最差持仓 + 同样缓冲带判定，并标注 fallbackGlobal；
 *   ④ 候选行业不可判定 → industryUnknown 并跳过（宁可漏不可错）；
 *   ⑤ 每条决策都带 reason / detail，便于审计。
 */
export function planReplacement(input: ReplacementInput): ReplacementPlan {
  const heldCodes = [...new Set(input.held)];
  const candidateCodes = [...new Set(input.candidates)];
  const bufferPct = Math.max(0, Number(input.bufferPct ?? 0.2));
  const minHoldDays = Math.max(0, Math.floor(Number(input.minHoldDays ?? 3)));

  const heldSet = new Set(heldCodes);
  const industryCache = new Map<string, string | null>();
  const scoreCache = new Map<string, number | null>();

  const industryOf = (code: string): string | null => {
    if (!industryCache.has(code)) {
      const raw = input.industryOf(code);
      const v = typeof raw === 'string' ? raw.trim() : '';
      industryCache.set(code, v || null);
    }
    return industryCache.get(code) ?? null;
  };
  const scoreOf = (code: string): number | null => {
    if (!scoreCache.has(code)) {
      const v = input.scoreOf(code);
      scoreCache.set(code, typeof v === 'number' && Number.isFinite(v) ? v : null);
    }
    return scoreCache.get(code) ?? null;
  };
  const heldDaysOf = (code: string): number => {
    const v = input.heldDaysOf?.(code);
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : Infinity;
  };

  const decisions: ReplacementDecision[] = [];
  const scheduledSell = new Set<string>();
  const buyList: string[] = [];

  // ① 最小持仓周期锁定的持仓，先落一条 keep 决策；它们不进入任何替换池。
  for (const code of heldCodes) {
    const d = heldDaysOf(code);
    if (d < minHoldDays) {
      decisions.push({
        code,
        action: 'keep',
        reason: 'minHoldDays',
        heldDays: d,
        industry: industryOf(code) ?? undefined,
        score: scoreOf(code) ?? undefined,
        detail: `持有 ${d} 日 < 最小持仓周期 ${minHoldDays} 日，保留；止损等强平由回测引擎另行处理`,
      });
    }
  }

  const eligibleHeld = heldCodes.filter((c) => heldDaysOf(c) >= minHoldDays);
  const worstOf = (pool: readonly string[]): string | null => {
    let worst: string | null = null;
    let worstScore = Infinity;
    for (const code of pool) {
      const s = scoreOf(code);
      if (s === null) continue;
      if (s < worstScore || (s === worstScore && worst !== null && code.localeCompare(worst) < 0)) {
        worst = code;
        worstScore = s;
      }
    }
    return worst;
  };

  // 候选按分数降序处理：分数高者优先挑替换对象，避免低分候选抢占好仓位。
  const orderedCandidates = candidateCodes
    .map((code) => ({ code, score: scoreOf(code) }))
    .sort((a, b) =>
      (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.code.localeCompare(b.code));

  for (const { code, score } of orderedCandidates) {
    if (heldSet.has(code)) {
      decisions.push({ code, action: 'skip', reason: 'alreadyHeld', detail: '候选已在持仓中，不重复买入' });
      continue;
    }
    if (score === null) {
      decisions.push({ code, action: 'skip', reason: 'scoreUnavailable', detail: '候选时点分数未知，不触发替换' });
      continue;
    }
    const ind = industryOf(code);
    if (!ind) {
      decisions.push({
        code, action: 'skip', reason: 'industryUnknown', score,
        detail: '候选行业无法判定（宁可漏不可错），跳过替换；不得用当前行业快照代替时点行业',
      });
      continue;
    }

    const sameIndustryPool = eligibleHeld.filter((h) =>
      !scheduledSell.has(h) && industryOf(h) === ind);
    let target = worstOf(sameIndustryPool);
    let fallbackGlobal = false;

    if (!target) {
      // ③ 同行业无可替换持仓：按全局最差持仓判定，但只取行业可知且分数有效的持仓。
      const globalPool = eligibleHeld.filter((h) =>
        !scheduledSell.has(h) && industryOf(h) !== null && scoreOf(h) !== null);
      target = worstOf(globalPool);
      fallbackGlobal = true;
    }
    if (!target) {
      decisions.push({
        code, action: 'skip', reason: 'noEligibleHeld', score, industry: ind, fallbackGlobal,
        detail: '同行业与全局均无满足最小持仓周期且行业/分数可知的持仓，跳过替换',
      });
      continue;
    }

    const targetScore = scoreOf(target)!;
    const threshold = improvementThreshold(targetScore, bufferPct);
    if (!(score > targetScore && score > threshold)) {
      decisions.push({
        code, action: 'skip', score, industry: ind,
        reason: fallbackGlobal ? 'globalBelowBuffer' : 'sameIndustryBelowBuffer',
        againstCode: target, againstScore: targetScore, threshold, fallbackGlobal,
        detail: `${fallbackGlobal ? '行业无持仓→全局兜底' : '同行业'}：候选 ${score.toFixed(4)} 未超过 ${targetScore.toFixed(4)} 的缓冲阈值 ${threshold.toFixed(4)}，不替换`,
      });
      continue;
    }

    scheduledSell.add(target);
    buyList.push(code);
    const reason: ReplacementReason = fallbackGlobal ? 'globalReplacement' : 'sameIndustryReplacement';
    decisions.push({
      code, action: 'buy', reason, score, industry: ind,
      againstCode: target, againstScore: targetScore, threshold, fallbackGlobal,
      detail: `${fallbackGlobal ? '全局兜底' : '同行业'}：候选 ${score.toFixed(4)} > ${targetScore.toFixed(4)} × (1+${bufferPct}) = ${threshold.toFixed(4)}，替换 ${target}`,
    });
    decisions.push({
      code: target, action: 'sell', reason, score: targetScore,
      industry: industryOf(target) ?? undefined,
      againstCode: code, againstScore: score, threshold, fallbackGlobal,
      detail: `被候选 ${code} 替换（持仓 ${heldDaysOf(target)} 日，已满足最小周期 ${minHoldDays} 日）`,
    });
  }

  const sell = heldCodes.filter((c) => scheduledSell.has(c));
  const keep = heldCodes.filter((c) => !scheduledSell.has(c));
  const locked = new Set(decisions.filter((d) => d.reason === 'minHoldDays').map((d) => d.code));
  for (const code of keep) {
    if (locked.has(code)) continue;
    decisions.push({
      code, action: 'keep', reason: 'kept',
      heldDays: heldDaysOf(code), industry: industryOf(code) ?? undefined,
      score: scoreOf(code) ?? undefined,
      detail: '未触发替换（候选分数未过缓冲带 / 无候选 / 行业未知跳过），保留',
    });
  }

  return {
    keep,
    sell,
    buy: buyList,
    decisions,
    stats: {
      held: heldCodes.length,
      candidates: candidateCodes.length,
      minHoldLocked: locked.size,
      industryUnknown: decisions.filter((d) => d.reason === 'industryUnknown').length,
      globalFallbacks: decisions.filter((d) => d.action === 'buy' && d.reason === 'globalReplacement').length,
      replacements: sell.length,
    },
  };
}
