import type {
  FamilyHealth,
  FamilyHealthView,
  HealthStatus,
  StrategyHealthView,
} from '../src/shared/types/strategyHealth';
import type { StrategyFamily, StrategyId } from '../src/shared/types/signal';
import type { StrategyMeta } from '../src/shared/types/strategy';
import type { WalkForwardResult } from '../src/shared/types/walkForward';
import type { ParamRobustnessResult } from '../src/shared/types/paramRobustness';
import { FAMILY_LABELS, familyOfType } from './familyScore';

/**
 * 策略健康度 + 优先级门禁（v0.9.59 家族版 / v0.9.61 逐策略版）—— 纯函数，不碰 Electron / 不读库 / 不跑回测。
 *
 * ## 它解决什么问题
 * 原健康度只给「一个策略」的结论（取决于最后一次样本外检验跑的是谁），
 * 而榜单是**多策略混排**的 —— 用 A 策略的红灯去给 B 策略的股票降权，是错配；
 * 完全不看健康度、让趋势票和反转票同台比分数，又是用户投诉的那个问题。
 *
 * v0.9.59 把证据按**家族**归集（两族各一份结论）。
 * v0.9.61 榜单改成「每个策略一个 Tab」，于是再补一份**逐策略**归集：
 *   Tab 上的红灯必须来自**这个策略自己**的检验，不能借用同族兄弟的结论。
 *
 * ## 三条诚实铁律（与 health.ts 一致，不放松）
 * ① 某策略/某族没跑过检验 → `unknown`，**绝不当作合格**，也**不触发门禁**（不拿「没证据」当「有问题」）；
 * ② 证据来自具体策略时必须点名是谁的证据，不冒充全族/全体结论；
 * ③ 红灯 = 降级 + 打标，不是"禁止买入"；绿灯 ≠ 能赚钱。门禁只是排序与提示，不产生买卖建议。
 */

const VERDICT_OF_ALPHA: Record<string, HealthStatus> = {
  negative: 'red',
  positive: 'green',
  none: 'yellow',
  insufficient: 'yellow',
};

const VERDICT_OF_ROBUST: Record<string, HealthStatus> = {
  'mostly-negative': 'red',
  'isolated-peak': 'red',
  'stable-plateau': 'green',
  'no-signal': 'yellow',
  mixed: 'yellow',
  insufficient: 'yellow',
};

/** 合并多条证据：任一红灯即红灯；全部绿才绿；有证据但未全绿 → 黄；没证据 → 未知 */
function combine(statuses: HealthStatus[]): HealthStatus {
  if (statuses.length === 0) return 'unknown';
  if (statuses.includes('red')) return 'red';
  if (statuses.every((s) => s === 'green')) return 'green';
  return 'yellow';
}

interface Tally {
  statuses: HealthStatus[];
  evidence: string[];
  evidenceFrom: string[];
}

/**
 * 归集证据（家族版与逐策略版**共用同一实现**）。
 * `match` 决定「这条证据算不算我的」：家族版按 id 集合，逐策略版按 id 相等。
 * ★ 两版若各写一套，早晚会分叉成「家族红、Tab 绿」的自相矛盾。
 */
function tallyEvidence(input: {
  walkForward: WalkForwardResult | null;
  paramRobustness: ParamRobustnessResult | null;
  match: (id: StrategyId) => boolean;
}): Tally {
  const { walkForward: wf, paramRobustness: pr, match } = input;
  const statuses: HealthStatus[] = [];
  const evidence: string[] = [];
  const evidenceFrom: string[] = [];

  // ① 样本外 alpha 证据
  if (wf && match(wf.strategyId as StrategyId)) {
    const a = wf.alpha.vsEqualWeight ?? wf.alpha.vsRandom;
    const st: HealthStatus = a ? (VERDICT_OF_ALPHA[a.verdict] ?? 'yellow') : 'yellow';
    statuses.push(st);
    evidenceFrom.push(`样本外检验 · ${wf.strategyName}`);
    evidence.push(
      a
        ? `样本外检验（${wf.strategyName}）：策略 ${(wf.summary.strategy.totalReturn * 100).toFixed(1)}%，`
          + `年化超额 ${(a.annualizedExcess * 100).toFixed(1)}%，t=${a.tStat.toFixed(2)}，胜窗 ${a.winWindows}/${a.totalWindows}`
        : `样本外检验（${wf.strategyName}）未启用基准，无法计算超额`,
    );
  }

  // ② 参数稳健性证据
  if (pr && match(pr.strategyId as StrategyId)) {
    const st: HealthStatus = VERDICT_OF_ROBUST[pr.verdict] ?? 'yellow';
    statuses.push(st);
    evidenceFrom.push(`参数稳健性 · ${pr.strategyName}`);
    evidence.push(
      `参数稳健性（${pr.strategyName}）：${pr.verdictLabel}，`
        + `${pr.stats.validCells}/${pr.stats.totalCells} 格有效，正收益占比 ${(pr.stats.positiveRatio * 100).toFixed(1)}%`,
    );
  }

  return { statuses, evidence, evidenceFrom };
}

export function buildFamilyHealth(input: {
  strategies: Array<Pick<StrategyMeta, 'id' | 'type' | 'name'>>;
  walkForward: WalkForwardResult | null;
  paramRobustness: ParamRobustnessResult | null;
}): Record<StrategyFamily, FamilyHealth> {
  const families: StrategyFamily[] = ['trend', 'reversal'];

  return families.reduce(
    (acc, family) => {
      const members = input.strategies.filter((s) => familyOfType(s.type) === family);
      const ids = members.map((m) => m.id as StrategyId);
      const tally = tallyEvidence({
        walkForward: input.walkForward,
        paramRobustness: input.paramRobustness,
        match: (id) => ids.includes(id),
      });

      const status = combine(tally.statuses);
      const label = FAMILY_LABELS[family];
      const names = tally.evidenceFrom.length ? tally.evidenceFrom.join('、') : '无';
      const memberHint = members.length
        ? `本族策略：${members.map((m) => m.name).join(' / ')}`
        : '本族当前没有任何已注册策略';

      let headline: string;
      switch (status) {
        case 'red':
          headline = `「${label}」历史检验已亮红灯（证据：${names}）—— 本族候选按高风险处理，并让位给另一族`;
          break;
        case 'green':
          headline = `「${label}」两项检验未见红线（证据：${names}）—— 仍只是这段历史，不等于能赚钱`;
          break;
        case 'yellow':
          headline = `「${label}」证据存疑或未全评（证据：${names}）—— 不足以判定，不触发门禁`;
          break;
        default:
          headline = `「${label}」没有任何检验证据 —— 不冒充合格，也不触发门禁（先跑样本外与参数稳健性）`;
          break;
      }

      acc[family] = {
        family,
        label,
        status,
        headline,
        evidence: [...tally.evidence, memberHint],
        strategyIds: ids,
        evidenceFrom: tally.evidenceFrom,
      };
      return acc;
    },
    {} as Record<StrategyFamily, FamilyHealth>,
  );
}

/**
 * v0.9.61 逐策略健康度。
 * 只认**该策略自己**的检验证据；没有就 unknown（不高攀同族结论，也不冒充合格）。
 */
export function buildStrategyHealthViews(input: {
  strategies: Array<Pick<StrategyMeta, 'id' | 'type' | 'name'>>;
  walkForward: WalkForwardResult | null;
  paramRobustness: ParamRobustnessResult | null;
}): Partial<Record<StrategyId, StrategyHealthView>> {
  const out: Partial<Record<StrategyId, StrategyHealthView>> = {};
  for (const m of input.strategies) {
    const id = m.id as StrategyId;
    const tally = tallyEvidence({
      walkForward: input.walkForward,
      paramRobustness: input.paramRobustness,
      match: (x) => x === id,
    });
    const status = combine(tally.statuses);
    const assessed = tally.statuses.length > 0;
    let reason: string;
    if (status === 'red') {
      reason = `本策略历史检验亮红灯（${tally.evidenceFrom.join('、')}）—— 候选按高风险处理，仅作研究观察`;
    } else if (status === 'green') {
      reason = `本策略两项检验未见红线（${tally.evidenceFrom.join('、')}）—— 绿灯不等于能赚钱`;
    } else if (status === 'yellow') {
      reason = `本策略证据存疑或未全评（${tally.evidenceFrom.join('、')}）—— 不降级、不打红灯`;
    } else {
      reason = '本策略还没有样本外/参数稳健性证据 —— 不冒充合格，也不降级（去「策略健康度」跑一次）';
    }
    out[id] = {
      strategyId: id,
      name: m.name,
      family: familyOfType(m.type),
      status,
      highRisk: status === 'red',
      assessed,
      evidence: tally.evidence,
      evidenceFrom: tally.evidenceFrom,
      reason,
    };
  }
  return out;
}

/**
 * 优先级门禁：把家族健康度翻译成「榜单怎么排、要不要打高风险标」。
 *
 * ★ 只有 status==='red' 才生效。unknown/yellow 一律不降级 ——
 *   否则「没跑过检验」会让某一族被无声地打入冷宫，这比不排序更误导。
 */
export function applyFamilyGate(
  health: Record<StrategyFamily, FamilyHealth>,
): Record<StrategyFamily, FamilyHealthView> {
  const reds = (['trend', 'reversal'] as StrategyFamily[]).filter(
    (f) => health[f].status === 'red',
  );
  const gateApplied = reds.length > 0;
  const out = {} as Record<StrategyFamily, FamilyHealthView>;
  for (const family of ['trend', 'reversal'] as StrategyFamily[]) {
    const h = health[family];
    const highRisk = h.status === 'red';
    // 单族红灯 → 另一族置顶；两族都红 → 都打标、都不置顶（没有「更安全」的那一边可说）
    const pinnedFirst = gateApplied && reds.length === 1 && !highRisk;
    const other = family === 'trend' ? health.reversal : health.trend;
    let gateReason: string;
    if (highRisk) {
      gateReason = `本族历史检验亮红灯：全部候选标「高风险」并在榜单中后置；另一族（${other.label}）提到前面`;
    } else if (pinnedFirst) {
      gateReason = `因「${reds.length === 1 ? health[reds[0]].label : ''}」亮红灯，本族提到榜单前面 —— 这是「相对降级」的排序结果，不是买入建议`;
    } else if (gateApplied) {
      gateReason = '两族都亮红灯，门禁无「安全方向」可指，仅全部标高风险';
    } else {
      gateReason = h.status === 'unknown'
        ? '本族缺少检验证据，门禁未生效（没有证据就不降级）'
        : '本族未见红灯，门禁未生效';
    }
    out[family] = { ...h, highRisk, pinnedFirst, gateApplied, gateReason };
  }
  return out;
}
