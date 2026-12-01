import type { EntryCheckResult, EntryPlan } from '../src/shared/types/entryCheck';
import type {
  ScreeningRules,
  ScreeningResult,
  CandidateItem,
  CapTier,
} from '../src/shared/types/decision';
import { SCREENING_DISCLAIMER, CAP_TIER_LABEL } from '../src/shared/types/decision';
import { DEFAULT_RISK_LIMITS, gatePortfolioExposure, sanitizeRiskLimits } from '../src/shared/riskGate';

/**
 * 规则化候选清单（v0.9.38）——纯函数，零 IO。
 *
 * ★ 这是给主子的「推荐」功能，但用专业量化里正当的形态：
 *   推荐 = 按**主子自定义规则**筛出的候选池 Top-N，规则完全由用户设
 *   （完备度门槛 / 最多风险项 / 是否排除 block / 是否要求趋势达标 / 候选池 / TopN），
 *   软件只负责「把规则命中程度排清楚 + 把按您计划的最大亏损算清楚」，不替用户拍板。
 *
 * ★ 措辞红线：rank 只是清单序号、reasons 只陈述「规则命中」，
 *   绝不写「建议买入 / 越靠前越该买 / 目标价」；selection 结果不含任何买卖指令字段。
 */

export interface ScreeningInput {
  /** 服务层对每只标的跑 checkEntry 的结果（截至 asOf，无未来函数） */
  result: EntryCheckResult;
  industry: string;
  capTier: CapTier;
  /** 临近解禁提示（真实数据源；no 时为 null） */
  unlockHint: string | null;
}

/** 服务层准备好的全部候选 → 按规则过滤 / 排序 / 截断（零 IO，可单测） */
export function screenCandidates(
  inputs: ScreeningInput[],
  rules: ScreeningRules,
  plan: EntryPlan,
  asOf: string,
  poolNote: string,
  generatedAt = new Date(),
): ScreeningResult {
  const minC = Math.max(0, Math.min(100, Number(rules.minCompleteness) || 0));
  const maxRisk = Math.max(0, Math.round(Number(rules.maxRiskFlags) || 0));
  const topN = Math.max(1, Math.min(100, Math.round(Number(rules.topN) || 10)));

  const passed: CandidateItem[] = [];
  let rejected = 0;

  for (const it of inputs) {
    const r = it.result;
    // 数据覆盖声明（coverage）不是本地算出的风险事实，不计入风险条数
    const facts = r.riskFlags.filter((f) => !f.coverage);
    const riskCount = facts.length;
    const hasBlock = facts.some((f) => f.level === 'block');
    const reasons: string[] = [];

    let ok = true;
    if (r.completeness < minC) ok = false;
    else reasons.push(`形态完备度 ${r.completeness} ≥ 门槛 ${minC}`);

    if (riskCount > maxRisk) ok = false;
    else reasons.push(`本地可验证风险 ${riskCount} 条 ≤ 上限 ${maxRisk} 条`);

    if (rules.excludeBlock && hasBlock) ok = false;
    else if (rules.excludeBlock) reasons.push('无 block 级风险项');

    if (rules.requireTrend && r.breakdown.trend < 60) ok = false;
    else if (rules.requireTrend) reasons.push(`趋势强度 ${r.breakdown.trend} ≥ 60`);

    if (!ok) {
      rejected += 1;
      continue;
    }

    reasons.push(`规模档 ${CAP_TIER_LABEL[it.capTier]}（${it.capTier}）`);
    passed.push({
      rank: 0, // 排序后统一编号
      code: r.code,
      name: r.name,
      industry: it.industry,
      capTier: it.capTier,
      completeness: r.completeness,
      completenessLevel: r.completenessLevel,
      reasons,
      riskCount,
      riskLabels: facts.map((f) => `${f.label}(${f.level})`),
      unlockHint: it.unlockHint,
      maxLossOfCapital: r.maxLossOfCapital,
      breakdown: r.breakdown,
    });
  }

  // 稳定排序：完备度降序 → 风险少优先 → code 兜底（避免同分抖动）
  passed.sort(
    (a, b) => b.completeness - a.completeness || a.riskCount - b.riskCount || a.code.localeCompare(b.code),
  );
  const candidates = passed.slice(0, topN).map((c, i) => ({ ...c, rank: i + 1 }));

  const caveats = [
    `扫描 ${inputs.length} 只，命中规则 ${passed.length} 只，按规则取前 ${candidates.length} 只；淘汰 ${rejected} 只。`,
    '排序键为「形态完备度降序 → 风险项少优先 → 代码」，只是规则命中程度，不是收益排名、不是买入优先级。',
    '形态完备度是技术形态的事后评分（0–100），不是收益率、胜率或「未来会涨」的证明。',
    '数据覆盖声明（本地无数据的维度）不计入风险条数，也不代表那些风险已排除，仍需自行核对。',
    '最大亏损 = 您自设的单票仓位 × 止损比例，仅按您的计划计算，软件不替您决定风险偏好。',
    '临近解禁提示来自事前公开日历，仅作提示，不参与评分、不影响候选排序。',
    '候选池恒为本地库数据的事后计算，非实时行情；不含手续费、滑点，未按 T+1 不可成交过滤。',
  ];

  // v0.9.39：组合级敞口判定 —— 与回测同一套 RiskGate，把「N 只 × 单票仓位」这个乘法摆明白。
  // 注意：判定为「超限」不会删除候选，也不会改排序；它只是如实告诉你这张清单整体超出你设的总仓位上限。
  const limits = sanitizeRiskLimits(rules.riskLimits ?? DEFAULT_RISK_LIMITS);
  const exposure = gatePortfolioExposure({
    count: candidates.length,
    positionPct: plan.positionPct,
    limits,
  });
  if (!exposure.allowed) {
    caveats.push(`组合敞口提示：${exposure.reason}（清单不给删减建议，由您自己决定取几只）`);
  }

  return {
    generatedAt: generatedAt.toISOString(),
    asOf,
    rules,
    plan,
    candidates,
    scanned: inputs.length,
    passed: passed.length,
    rejected,
    poolNote,
    riskGate: { limits, plannedExposure: exposure.plannedExposure, allowed: exposure.allowed, reason: exposure.reason },
    caveats,
    disclaimer: SCREENING_DISCLAIMER,
  };
}
