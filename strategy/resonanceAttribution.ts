import type { Signal } from '../src/shared/types/signal';
import type { MarketRegime } from '../src/shared/types/ipc';
import {
  FACTOR_GROUP_LABELS,
  groupLabels,
  strategyGroupOf,
  type FactorGroup,
} from '../src/shared/constants/strategyGroups';

/**
 * 共振池「每日宏观归因」（v0.9.68）—— 0 条真共振时不再只显示空白。
 *
 * ★ 它解释的是**信号结构**（今天是哪几个独立维度在出信号、是否形成交集），
 *   不是涨跌预测，也不是买入建议。所有文案都带「仅描述、不构成投资建议」口径。
 * ★ 证据完全来自当日未截断的 signals（与共振池同一份输入），不读未来数据。
 */

export interface ResonanceGroupStat {
  group: FactorGroup;
  label: string;
  /** 该组命中的不同标的数（按 code 去重） */
  stocks: number;
  /** 该组产生的信号条数（同股多策略重复计） */
  signals: number;
  /** 该组出信号的策略数 */
  strategies: number;
}

export type AttributionKind =
  | 'no-signal'
  | 'single-volumePrice'
  | 'single-sentiment'
  | 'single-fundamental'
  | 'single-other'
  | 'mixed'
  | 'resonance';

export interface ResonanceAttribution {
  /** 信号日（取输入里最大的 date；无信号为 null） */
  date: string | null;
  kind: AttributionKind;
  /** 一句话宏观归因（UI 常显） */
  text: string;
  /** 0 条共振时的可操作提示；有共振时提示仍要看质量 */
  advice: string;
  /** 证据串：各组「标签 标的数/信号数」 */
  evidence: string;
  groups: ResonanceGroupStat[];
  dominantGroups: FactorGroup[];
  /** 主导组占全部信号标的的比例（0~1） */
  dominantShare: number;
  totalStocks: number;
  totalSignals: number;
  resonanceCount: number;
  disclaimer: string;
}

const ORDER: FactorGroup[] = ['volumePrice', 'sentiment', 'fundamental', 'other'];

/** 聚合当日各因子组的信号分布；同股多策略只算 1 只标的，但信号条数照实记。 */
export function groupSignalStats(input: readonly Signal[]): {
  groups: ResonanceGroupStat[];
  totalStocks: number;
  totalSignals: number;
  date: string | null;
} {
  const acc = new Map<FactorGroup, { codes: Set<string>; signals: number; strategies: Set<string> }>();
  let date: string | null = null;
  for (const s of input) {
    if (!s?.code || !s.date) continue;
    const group = strategyGroupOf(s.strategyId);
    const a = acc.get(group) ?? { codes: new Set<string>(), signals: 0, strategies: new Set<string>() };
    a.codes.add(s.code);
    a.signals += 1;
    a.strategies.add(s.strategyId);
    acc.set(group, a);
    if (!date || s.date > date) date = s.date;
  }
  const groups = ORDER.map((g) => {
    const a = acc.get(g);
    return {
      group: g,
      label: FACTOR_GROUP_LABELS[g],
      stocks: a?.codes.size ?? 0,
      signals: a?.signals ?? 0,
      strategies: a?.strategies.size ?? 0,
    };
  });
  const totalStocks = new Set(
    input.filter((s) => s?.code).map((s) => s.code),
  ).size;
  return {
    groups,
    totalStocks,
    totalSignals: groups.reduce((n, g) => n + g.signals, 0),
    date,
  };
}

/**
 * 生成当日归因。dominantShare ≥ 0.9 视为「单一维度主导」——
 * 阈值只是解释口径，不参与任何交易判定；同时把原始计数写进 evidence 供复核。
 */
export function describeResonanceAttribution(
  input: readonly Signal[],
  resonanceCount: number,
  regimeState?: MarketRegime['state'],
): ResonanceAttribution {
  const { groups, totalStocks, totalSignals, date } = groupSignalStats(input);
  const active = groups.filter((g) => g.stocks > 0);
  const top = active.slice().sort((a, b) => b.stocks - a.stocks || a.group.localeCompare(b.group))[0];
  const dominantShare = totalStocks > 0 && top ? top.stocks / totalStocks : 0;
  const dominantGroups = active.filter((g) => g.stocks / totalStocks >= 0.9).map((g) => g.group);
  const evidence = totalSignals === 0
    ? '当日无任何策略信号'
    : groups.map((g) => `${g.label} ${g.stocks}只/${g.signals}信号`).join(' · ');
  const has = (g: FactorGroup) => active.some((x) => x.group === g);
  const single = dominantGroups.length === 1;

  let kind: AttributionKind;
  let text: string;
  let advice: string;

  if (totalSignals === 0) {
    kind = 'no-signal';
    text = '当日没有任何策略命中信号：先核对数据日期是否更新、策略是否全部启用；这表示「无候选」，不是对市场方向的判断。';
    advice = '没有输入信号时谈不上共振；先查数据与开关，不要把它解释成「市场没机会」。';
  } else if (resonanceCount > 0) {
    kind = 'resonance';
    text = `今日 ${resonanceCount} 条真共振由「${groupLabels(active.map((g) => g.group)).join('+')}」等维度的交集形成：`
      + '多套独立逻辑在同一批标的上给出同向结论，是当前信号结构里最稀缺的共识。';
    advice = '有交集不等于会涨：仍需逐票核对策略健康度、门禁与成交成本。';
  } else if (single && dominantGroups[0] === 'volumePrice') {
    kind = 'single-volumePrice';
    text = regimeState === '偏空'
      ? '市场宽度偏空，但当日几乎只有量价维度出信号：这是弱势里的孤立突破，缺乏情绪与基本面确认，建议观望或控制仓位。'
      : '当前市场处于单边趋势或情绪亢奋期，仅有量价信号，缺乏左侧或基本面共振支撑，建议观望或控制仓位。';
    advice = '今日没有跨维度共振标的；先等量价之外的独立逻辑跟上，再谈共振。';
  } else if (single && dominantGroups[0] === 'sentiment') {
    kind = 'single-sentiment';
    text = regimeState === '多头'
      ? '市场宽度偏多，却主要由情绪/超跌信号触发：逆势修复缺少趋势配合，可关注超跌情绪共振标的。'
      : '市场处于回调期，趋势策略失效，可关注超跌情绪共振标的。';
    advice = '今日没有跨维度共振标的；超跌信号要等趋势或基本面确认才算真共振。';
  } else if (single && dominantGroups[0] === 'fundamental') {
    kind = 'single-fundamental';
    text = '今日仅基本面维度有信号，缺少价格行为与情绪确认：属于单维驱动，先观察是否出现跨维度验证。';
    advice = '今日没有跨维度共振标的；单靠财务因子容易在风格逆风期失去保护。';
  } else if (single) {
    kind = 'single-other';
    text = '今日仅有未归类策略信号，无法判断维度归属，按单维信号处理。';
    advice = '未登记的策略一律不算独立维度，避免凑出伪共振。';
  } else {
    kind = 'mixed';
    if (has('volumePrice') && has('sentiment')) {
      text = '量价与情绪信号同时出现但落在不同标的上：多空逻辑分歧、主线尚未形成，等待同一标的的跨维度确认。';
    } else if (has('volumePrice') && has('fundamental')) {
      text = '量价与基本面信号分化：强势票缺业绩确认、业绩票缺趋势确认，等待两者交汇。';
    } else if (has('sentiment') && has('fundamental')) {
      text = '情绪与基本面信号分化：超跌修复与质量成长尚未形成合力，关注两者的交集。';
    } else {
      text = '多个维度各有信号但没有形成交集：市场处于多逻辑并行、缺乏共识的阶段，共振为空本身即是分歧的证据。';
    }
    advice = '维度间没有交集 = 今天没有可被称为「共振」的标的；这不是故障，是分散信号结构的如实反映。';
  }

  return {
    date,
    kind,
    text,
    advice,
    evidence,
    groups,
    dominantGroups,
    dominantShare: +dominantShare.toFixed(4),
    totalStocks,
    totalSignals,
    resonanceCount,
    disclaimer: '仅描述当日信号结构与市场宽度，不是涨跌预测，也不构成投资建议。',
  };
}
