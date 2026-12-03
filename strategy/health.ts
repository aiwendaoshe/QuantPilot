/**
 * 策略健康度聚合（v0.9.27）—— 纯函数，不碰 Electron / 不读库 / 不跑回测，便于离线验证。
 *
 * 输入是三个诊断工具「最近一次已算结果」（可为 null = 用户还没跑过）+ 实时数据状态。
 * 输出是一页体检结论。判定刻意保守：一票否决、证据不足不冒充合格、永不给「可以用」绿灯。
 */
import type { DbStatus, ResonanceRankResult } from '../src/shared/types/ipc';
import type { WalkForwardResult } from '../src/shared/types/walkForward';
import type { ParamRobustnessResult } from '../src/shared/types/paramRobustness';
import type {
  DataCheck,
  HealthDimension,
  HealthStatus,
  HealthVerdict,
  StrategyHealthResult,
  ToolSnapshot,
} from '../src/shared/types/strategyHealth';
import type { StrategyMeta } from '../src/shared/types/strategy';
import { buildFamilyHealth, applyFamilyGate, buildStrategyHealthViews } from './familyHealth';

/** 数据过期阈值（自然日）：超过就标黄，含周末故取宽松值 */
const STALE_DAYS = 10;

const METHOD =
  '只汇总三个工具「最近一次已算结果」的内存缓存，不重新扫描、不重跑回测、不产生新预测。' +
  '判定采用保守一票否决：历史 alpha 与参数稳健性任一亮红灯即「不建议依赖」；任一关键检验没跑过即「证据不足」，' +
  '绝不把「没报错」当合格。今日技术横截面只作参考，不参与绿灯。缓存里的检验可能针对某个具体策略，' +
  '页面会原样标出策略名，不冒充全策略结论。';

const DISCLAIMER =
  '本页是对「历史回测表现」与「截至最新 K 线的已发生技术状态」的诊断汇总，不是对未来走势的预测，' +
  '不是买入推荐，也不构成任何投资建议。短期价格近似随机游走，任何人都无法确定性预知涨跌；' +
  '历史上有超额、参数稳健、今天偏多，都不能保证明天赚钱。最乐观的结论也只是「未见明显红线」，' +
  '绝不等于「可以用」或「能赚钱」。请自行判断、控制仓位、设置止损、风险自担。';

const pct = (x: number, digits = 1): string => `${(x * 100).toFixed(digits)}%`;
const num = (x: number, digits = 2): string => x.toFixed(digits);

/** UTC 自然日差，避免本地时区/夏令时把「今天」算成明天 */
function stalenessDays(barTo: string | null, now: Date): number | null {
  if (!barTo) return null;
  const parts = barTo.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const [y, m, d] = parts;
  const barMs = Date.UTC(y, m - 1, d);
  const nowMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.round((nowMs - barMs) / 86_400_000));
}

function buildData(status: DbStatus, now: Date): {
  check: DataCheck;
  dimension: HealthDimension;
} {
  const isEmpty = status.stockCount === 0 || status.barCount === 0 || !status.barTo;
  const isMock = status.dataSource === 'mock';
  const staleness = stalenessDays(status.barTo, now);
  const isStale = staleness !== null && staleness > STALE_DAYS;

  const check: DataCheck = {
    stockCount: status.stockCount,
    poolCount: status.poolCount,
    barCount: status.barCount,
    barFrom: status.barFrom,
    barTo: status.barTo,
    lastUpdate: status.lastUpdate,
    dataSource: status.dataSource,
    provider: status.provider,
    adjust: status.adjust,
    amountCoverage: status.amountCoverage,
    poolLimit: status.poolLimit,
    stalenessDays: staleness,
    isMock,
    isEmpty,
  };

  let healthStatus: HealthStatus = 'green';
  let summary = '';
  if (isEmpty) {
    healthStatus = 'red';
    summary = '库里没有可用的 K 线数据，任何选股与检验结论都不可靠';
  } else if (isMock) {
    healthStatus = 'red';
    summary = '当前是演示（mock）数据，不能用来判断策略真实表现';
  } else if (isStale) {
    healthStatus = 'yellow';
    summary = `K 线截止 ${status.barTo}，距本次体检 ${staleness} 天，数据可能已过期`;
  } else {
    summary = `真实数据 ${status.poolCount} 只 / ${status.barCount.toLocaleString()} 根日 K，截止 ${status.barTo}`;
  }

  const evidence = [
    `标的数 ${status.stockCount}，带 K 线 ${status.poolCount}，日 K 共 ${status.barCount.toLocaleString()} 根`,
    `区间 ${status.barFrom ?? '—'} ~ ${status.barTo ?? '—'}`,
    `数据源 ${status.dataSource ?? '未记录'} / 复权 ${status.adjust ?? '未记录'} / 最近源 ${status.provider ?? '未记录'}`,
    `成交额覆盖度 ${status.amountCoverage === null ? '未统计' : pct(status.amountCoverage)}`,
    staleness === null ? '数据新鲜度：无法计算' : `数据距今天数：${staleness} 天（>${STALE_DAYS} 天标黄）`,
  ];

  return {
    check,
    dimension: {
      key: 'data',
      label: '数据体检',
      status: healthStatus,
      advisoryOnly: false,
      assessed: true,
      summary,
      evidence,
      actionHint:
        isEmpty || isMock
          ? '先去「设置 / A股行情」拉取真实历史数据，再来谈策略好坏'
          : '保持收盘后增量更新，别拿过期数据下结论',
      link: '/settings',
      linkLabel: '去设置',
    },
  };
}

function buildAlpha(wf: WalkForwardResult | null): HealthDimension {
  if (!wf) {
    return {
      key: 'alpha',
      label: '历史超额（样本外检验）',
      status: 'unknown',
      advisoryOnly: false,
      assessed: false,
      summary: '尚未跑过样本外检验，无法判断历史上到底有没有真超额',
      evidence: [],
      actionHint: '去「样本外检验」页跑一次滚动窗口 + 双基准对比（普通「回测」页不计入本项）',
      link: '/walkforward',
      linkLabel: '去检验',
    };
  }

  const stat = wf.alpha.vsEqualWeight ?? wf.alpha.vsRandom;
  const evidence = [
    `策略样本外总收益 ${pct(wf.summary.strategy.totalReturn)}，同期等权买入持有 ${
      wf.summary.equalWeight ? pct(wf.summary.equalWeight.totalReturn) : '未启用'
    }`,
    `策略夏普 ${num(wf.summary.strategy.sharpe)}，最大回撤 ${pct(wf.summary.strategy.maxDrawdown)}`,
    `检验区间 ${wf.startDate} ~ ${wf.endDate}，${wf.windows.length} 个滚动窗口，累计 ${wf.summary.strategy.totalTrades} 笔交易`,
  ];

  if (!stat) {
    return {
      key: 'alpha',
      label: '历史超额（样本外检验）',
      status: 'yellow',
      advisoryOnly: false,
      assessed: true,
      summary: '检验已跑，但未启用任何基准，无法计算超额收益',
      evidence,
      actionHint: '重跑时勾选「等权买入持有」基准，才能判断有没有选股能力',
      link: '/walkforward',
      linkLabel: '去检验',
    };
  }

  evidence.push(
    `年化超额 ${pct(stat.annualizedExcess)}，t = ${num(stat.tStat)}，胜窗 ${stat.winWindows}/${stat.totalWindows}`,
  );

  let healthStatus: HealthStatus;
  let summary: string;
  switch (stat.verdict) {
    case 'negative':
      healthStatus = 'red';
      summary = `样本外显著跑输基准（年化超额 ${pct(stat.annualizedExcess)}，t=${num(stat.tStat)}）`;
      break;
    case 'none':
      healthStatus = 'yellow';
      summary = `未发现统计上显著的超额（年化超额 ${pct(stat.annualizedExcess)}，t=${num(stat.tStat)}）——没有证据支持有 alpha`;
      break;
    case 'insufficient':
      healthStatus = 'yellow';
      summary = `窗口数太少（${stat.totalWindows} 窗），统计功效不足，结论只作参考`;
      break;
    case 'positive':
      healthStatus = 'green';
      summary = `样本外相对基准有正超额（年化 ${pct(stat.annualizedExcess)}），但仅代表这段历史`;
      break;
  }

  return {
    key: 'alpha',
    label: '历史超额（样本外检验）',
    status: healthStatus,
    advisoryOnly: false,
    assessed: true,
    summary,
    evidence,
    actionHint:
      healthStatus === 'red'
        ? '别加大仓位；先检查交易频率与成本，必要时换策略，再用模拟盘验证'
        : '定期重跑检验，样本外表现会随行情变化',
    link: '/walkforward',
    linkLabel: '去检验',
  };
}

function buildRobustness(pr: ParamRobustnessResult | null): HealthDimension {
  if (!pr) {
    return {
      key: 'robustness',
      label: '参数稳健性',
      status: 'unknown',
      advisoryOnly: false,
      assessed: false,
      summary: '尚未跑过参数网格，无法判断好结果是稳定平台还是碰运气',
      evidence: [],
      actionHint: '去「参数稳健性」页扫一组双参数网格，看有没有连成片的稳定区域',
      link: '/paramrobustness',
      linkLabel: '去扫描',
    };
  }

  const evidence = [
    `${pr.stats.totalCells} 格中有效 ${pr.stats.validCells} 格，正收益格占比 ${pct(pr.stats.positiveRatio)}`,
    `全网格收益中位数 ${pct(pr.stats.medianReturn)}，最优格 ${pct(pr.stats.bestReturn)}`,
    // v0.9.58：0 笔成交的格子必须显式列出，否则「0% 收益」会被当成「打平」
    pr.stats.zeroTradeCells > 0
      ? `其中 ${pr.stats.zeroTradeCells} 格 0 笔成交（未触发，不是打平）`
      : '所有有效格均有成交',
    `网格 ${pr.xAxis.label} × ${pr.yAxis.label}，区间 ${pr.startDate} ~ ${pr.endDate}`,
    `诊断结论：${pr.verdictLabel}`,
  ];

  let healthStatus: HealthStatus;
  let summary: string;
  switch (pr.verdict) {
    /**
     * v0.9.58：0 笔成交既不是「亏」也不是「稳」，是**无从评估**。
     * 判 yellow 而非 red：策略未必失效，很可能只是参数口径把条件判掉了 ——
     * 标红会直接把用户推向「弃用策略」，和事实不符。
     */
    case 'no-signal':
      healthStatus = 'yellow';
      summary = `全部 ${pr.stats.zeroTradeCells} 格 0 笔成交——先核对参数口径与数据区间，此时无法评估稳健性`;
      break;
    case 'mostly-negative':
      healthStatus = 'red';
      summary = `大面积亏损（仅 ${pct(pr.stats.positiveRatio)} 格盈利）——不是参数没调好，是策略在这段行情失效`;
      break;
    case 'isolated-peak':
      healthStatus = 'red';
      summary = '最优点是孤立尖峰、邻域明显更差——典型参数过敏 / 过拟合警讯，最优点不可信';
      break;
    case 'insufficient':
      healthStatus = 'yellow';
      summary = '有效格太少，不足以判断参数是否稳健';
      break;
    case 'mixed':
      healthStatus = 'yellow';
      summary = '好坏格无明显结构，无法确认稳定区域';
      break;
    case 'stable-plateau':
      healthStatus = 'green';
      summary = '好参数连成片、对参数不敏感——但仍只是同一段历史上的表现';
      break;
  }

  return {
    key: 'robustness',
    label: '参数稳健性',
    status: healthStatus,
    advisoryOnly: false,
    assessed: true,
    summary,
    evidence,
    actionHint:
      healthStatus === 'red'
        ? '不要从网格里挑「相对最好」的那一格当可用参数；先怀疑策略本身是否失效'
        : '换一组参数轴与区间再扫一次，确认稳定区域不是偶然',
    link: '/paramrobustness',
    linkLabel: '去扫描',
  };
}

/** 今日技术横截面：advisoryOnly=true，永不参与绿灯，永不给 green */
function buildTechnical(rr: ResonanceRankResult | null): HealthDimension {
  if (!rr) {
    return {
      key: 'technical',
      label: '当前技术状态（共振榜）',
      status: 'unknown',
      advisoryOnly: true,
      assessed: false,
      summary: '尚未扫描过全市场技术状态（这项仅作参考，不影响能不能用）',
      evidence: [],
      actionHint: '想看今天的市场状态可以去「共振榜」扫一次',
      link: '/ranking',
      linkLabel: '去扫描',
    };
  }

  const d = rr.distribution;
  return {
    key: 'technical',
    label: '当前技术状态（共振榜）',
    status: 'yellow',
    advisoryOnly: true,
    assessed: true,
    summary: `今日偏多 ${d.bull} / 偏空 ${d.bear} / 分歧 ${d.mixed} —— 技术状态横截面，不是涨跌预测，不参与绿灯`,
    evidence: [
      `扫描 ${rr.scanned} 只，样本足够完成评估 ${rr.eligible} 只`,
      `基准日 ${rr.date ?? '—'}，偏多 ${d.bull} / 偏空 ${d.bear} / 分歧 ${d.mixed}`,
      rr.method,
    ],
    actionHint: '看今天状态可以去共振榜，但别把「偏多」当买入理由',
    link: '/ranking',
    linkLabel: '去查看',
  };
}

function toolSnapshot(
  r: ResonanceRankResult | WalkForwardResult | ParamRobustnessResult | null,
  link: string,
  linkLabel: string,
  headline: (x: ResonanceRankResult | WalkForwardResult | ParamRobustnessResult) => string,
  metrics: (x: ResonanceRankResult | WalkForwardResult | ParamRobustnessResult) => {
    label: string;
    value: string;
  }[],
  strategy: (x: ResonanceRankResult | WalkForwardResult | ParamRobustnessResult) => {
    strategyId: ToolSnapshot['strategyId'];
    strategyName: ToolSnapshot['strategyName'];
    startDate: string | null;
    endDate: string | null;
    verdictLabel: string | null;
  },
): ToolSnapshot {
  if (!r) {
    return {
      assessed: false,
      strategyId: null,
      strategyName: null,
      startDate: null,
      endDate: null,
      headline: '尚未运行过，本项未评估',
      verdictLabel: null,
      metrics: [],
      link,
      linkLabel,
    };
  }
  const s = strategy(r);
  return {
    assessed: true,
    ...s,
    headline: headline(r),
    metrics: metrics(r),
    link,
    linkLabel,
  };
}

/** 保守一票否决的整体结论；把最扎心的实证数字原样摆进依据，不用概括句稀释 */
function buildOverall(
  dims: HealthDimension[],
  wf: WalkForwardResult | null,
  pr: ParamRobustnessResult | null,
): StrategyHealthResult['overall'] {
  const byKey = (k: HealthDimension['key']): HealthDimension => {
    const d = dims.find((x) => x.key === k);
    if (!d) throw new Error(`缺少维度 ${k}`);
    return d;
  };
  const data = byKey('data');
  const alpha = byKey('alpha');
  const robustness = byKey('robustness');
  const technical = byKey('technical');

  const missingChecks = dims
    .filter((d) => !d.assessed)
    .map((d) => d.label);
  const assessedCount = dims.filter((d) => d.assessed).length;
  const totalChecks = dims.length;

  let verdict: HealthVerdict;
  let verdictLabel: string;
  let headline: string;
  let whatToDo: string[];

  if (data.status === 'red') {
    verdict = 'not-recommended';
    verdictLabel = '数据不可用';
    headline = '先把数据准备好——现在任何策略结论都不可靠';
    whatToDo = [
      '去「设置 / A股行情」拉取真实历史日 K，确认不是演示数据',
      '数据就绪后再依次跑样本外检验与参数稳健性，回来重看本页',
    ];
  } else if (!alpha.assessed || !robustness.assessed) {
    verdict = 'insufficient';
    verdictLabel = '证据不足';
    headline = `证据不足：还有 ${missingChecks.length} 项检验没跑，现在不能判断这个策略能不能用`;
    whatToDo = [
      ...(!alpha.assessed ? ['去「样本外检验」跑一次滚动窗口 + 等权/随机双基准'] : []),
      ...(!robustness.assessed ? ['去「参数稳健性」扫一组双参数网格'] : []),
      ...(!technical.assessed ? ['（可选）去「共振榜」扫一次今日技术状态'] : []),
      '三项结果齐了再回来，本页不会替你猜',
    ];
  } else if (alpha.status === 'red' || robustness.status === 'red') {
    verdict = 'not-recommended';
    verdictLabel = '不建议依赖';
    headline = '不建议依赖此策略实盘——历史检验已经亮了红灯';
    whatToDo = [
      '不要加大仓位，更不要因为「今天偏多」就进场',
      '先查交易频率与成本（佣金 / 印花税 / 滑点）是不是主要损耗',
      '若调整策略，重新跑一遍样本外检验与参数网格再评估',
      '真要试，先用模拟盘小仓位验证，设好止损',
    ];
  } else if (
    alpha.status === 'green' &&
    robustness.status === 'green' &&
    data.status === 'green'
  ) {
    verdict = 'no-red-flags';
    verdictLabel = '未见明显红线';
    headline = '历史检验未见明显红线——但这不等于「可以用」，更不等于能赚钱';
    whatToDo = [
      '仍只用小仓位、设止损，别把历史表现当成未来保证',
      '定期重跑三项检验：行情一变，结论就可能翻转',
      '本页只提供诊断，不提供买入信号，最终决策与风险由你自己承担',
    ];
  } else {
    verdict = 'caution';
    verdictLabel = '存疑 / 需谨慎';
    headline = '存在存疑项，暂时不宜把它当成可靠策略';
    whatToDo = [
      '把标黄的维度补跑或复核（窗口数、基准、网格区间、数据新鲜度）',
      '在结论转清晰之前，控制仓位、不要加码',
      '记住：没有显著超额 ≠ 略微赚钱，成本会持续磨损',
    ];
  }

  // 关键实证数字优先展示：概括句（「未发现显著超额」）不足以让用户看清亏了多少
  const keyFacts: string[] = [];
  if (wf) {
    const a = wf.alpha.vsEqualWeight ?? wf.alpha.vsRandom;
    keyFacts.push(
      `样本外实证：策略 ${pct(wf.summary.strategy.totalReturn)}，同期等权买入持有 ${
        wf.summary.equalWeight ? pct(wf.summary.equalWeight.totalReturn) : '未启用'
      }${a ? `，年化超额 ${pct(a.annualizedExcess)}（t=${num(a.tStat)}、胜窗 ${a.winWindows}/${a.totalWindows}）` : ''}`,
    );
  }
  if (pr) {
    keyFacts.push(
      `参数网格实证：${pr.stats.validCells}/${pr.stats.totalCells} 格有效，正收益占比 ${pct(
        pr.stats.positiveRatio,
      )}，收益中位数 ${pct(pr.stats.medianReturn)}`,
    );
  }

  const reasons = [
    ...keyFacts,
    ...dims.filter((d) => d.assessed).map((d) => `${d.label}：${d.summary}`),
  ];
  if (missingChecks.length > 0) {
    reasons.push(`未评估：${missingChecks.join('、')}——「没跑过」不算合格`);
  }
  reasons.push('判定口径：关键检验缺失即证据不足；alpha 或参数稳健性任一亮红灯即一票否决；技术横截面仅供参考。');

  return {
    verdict,
    verdictLabel,
    headline,
    reasons,
    whatToDo,
    missingChecks,
    assessedCount,
    totalChecks,
  };
}

/** 主入口：把四个维度拼成一页体检结论 */
export function buildStrategyHealth(input: {
  status: DbStatus;
  resonance: ResonanceRankResult | null;
  walkForward: WalkForwardResult | null;
  paramRobustness: ParamRobustnessResult | null;
  /**
   * v0.9.59：策略表（id / type / name）。用来把「某个策略的检验结论」归到**同族**，
   * 供分族榜单做优先级门禁。不传 → 两族都 unknown → 门禁不生效（绝不猜）。
   */
  strategies?: Array<Pick<StrategyMeta, 'id' | 'type' | 'name'>>;
  /** 注入时间便于离线测试；缺省取当前时刻 */
  now?: Date;
}): StrategyHealthResult {
  const now = input.now ?? new Date();
  const { check, dimension: dataDim } = buildData(input.status, now);

  const dimensions: HealthDimension[] = [
    dataDim,
    buildAlpha(input.walkForward),
    buildRobustness(input.paramRobustness),
    buildTechnical(input.resonance),
  ];

  const rr = input.resonance;
  const wf = input.walkForward;
  const pr = input.paramRobustness;

  return {
    generatedAt: now.toISOString(),
    dataCheck: check,
    dimensions,
    tools: {
      resonance: toolSnapshot(
        rr,
        '/ranking',
        '去共振榜',
        (x) => {
          const r = x as ResonanceRankResult;
          const d = r.distribution;
          return `全市场 ${r.eligible} 只完成技术状态评估：偏多 ${d.bull} / 偏空 ${d.bear} / 分歧 ${d.mixed}（横截面，非预测）`;
        },
        (x) => {
          const r = x as ResonanceRankResult;
          return [
            { label: '扫描标的', value: String(r.scanned) },
            { label: '合格评估', value: String(r.eligible) },
            { label: '基准日', value: r.date ?? '—' },
            { label: '偏多 / 偏空 / 分歧', value: `${r.distribution.bull} / ${r.distribution.bear} / ${r.distribution.mixed}` },
          ];
        },
        (x) => {
          const r = x as ResonanceRankResult;
          return {
            strategyId: null,
            strategyName: null,
            startDate: r.date,
            endDate: r.date,
            verdictLabel: r.cached ? '缓存结果' : '本次扫描',
          };
        },
      ),
      walkForward: toolSnapshot(
        wf,
        '/walkforward',
        '去样本外检验',
        (x) => (x as WalkForwardResult).alpha.conclusion,
        (x) => {
          const r = x as WalkForwardResult;
          const a = r.alpha.vsEqualWeight ?? r.alpha.vsRandom;
          return [
            { label: '策略样本外总收益', value: pct(r.summary.strategy.totalReturn) },
            { label: '等权基准总收益', value: r.summary.equalWeight ? pct(r.summary.equalWeight.totalReturn) : '未启用' },
            { label: '年化超额', value: a ? pct(a.annualizedExcess) : '—' },
            { label: 't 统计量', value: a ? num(a.tStat) : '—' },
            { label: '胜窗', value: a ? `${a.winWindows}/${a.totalWindows}` : '—' },
            { label: '交易笔数', value: String(r.summary.strategy.totalTrades) },
          ];
        },
        (x) => {
          const r = x as WalkForwardResult;
          const a = r.alpha.vsEqualWeight ?? r.alpha.vsRandom;
          return {
            strategyId: r.strategyId,
            strategyName: r.strategyName,
            startDate: r.startDate,
            endDate: r.endDate,
            verdictLabel: a?.verdictLabel ?? null,
          };
        },
      ),
      paramRobustness: toolSnapshot(
        pr,
        '/paramrobustness',
        '去参数稳健性',
        (x) => (x as ParamRobustnessResult).conclusion,
        (x) => {
          const r = x as ParamRobustnessResult;
          return [
            { label: '有效格', value: `${r.stats.validCells}/${r.stats.totalCells}` },
            { label: '正收益格占比', value: pct(r.stats.positiveRatio) },
            { label: '收益中位数', value: pct(r.stats.medianReturn) },
            { label: '最优格收益', value: pct(r.stats.bestReturn) },
            { label: '诊断', value: r.verdict },
          ];
        },
        (x) => {
          const r = x as ParamRobustnessResult;
          return {
            strategyId: r.strategyId,
            strategyName: r.strategyName,
            startDate: r.startDate,
            endDate: r.endDate,
            verdictLabel: r.verdictLabel,
          };
        },
      ),
    },
    overall: buildOverall(dimensions, wf, pr),
    // v0.9.59：分族健康度 + 门禁。刻意与 overall **并列**而非并入：
    //   overall 回答「这软件现在能不能信」，families 回答「两个榜单各自的历史检验亮没亮红灯」。
    //   把两者混成一个结论，就会出现「A 策略红灯 → B 家族被降级」的错配。
    families: applyFamilyGate(
      buildFamilyHealth({
        strategies: input.strategies ?? [],
        walkForward: wf,
        paramRobustness: pr,
      }),
    ),
    // v0.9.61：逐策略结论（Tab 上的红灯必须来自该策略自己，不借用同族兄弟的证据）
    strategies: buildStrategyHealthViews({
      strategies: input.strategies ?? [],
      walkForward: wf,
      paramRobustness: pr,
    }),
    method: METHOD,
    disclaimer: DISCLAIMER,
  };
}
