import type { StockSeries } from '../src/shared/types/stock';
import type { StrategyBase } from './StrategyBase';
import type { BacktestOptions } from '../src/shared/types/backtest';
import type {
  ParamAxis,
  ParamRobustnessConfig,
  ParamRobustnessResult,
  RobustnessCell,
  RobustnessStats,
  RobustnessVerdict,
} from '../src/shared/types/paramRobustness';
import { runBacktest } from './backtest';
import { allStrategies } from './registry';

/**
 * 参数稳健性热力图（v0.9.26）—— 识别过拟合，不是找最优参数。
 *
 * 性能：Worker 读一次池，网格每格复用同一池跑回测（避免 N×M 次重复读库）。
 * 诊断抗尖峰：用中位数而非均值做基准，单独算最优格邻域落差与好格连通率。
 *
 * ⚠️ 数据窥探偏差：在全样本上挑最优格天然乐观。真正可信的是「一片稳定区域」，
 * 而不是「单点最高」。结论明确不构成投资建议。
 */

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** 把网格轴的某格参数应用到策略实例 + 回测选项。返回本次要用的 options 与策略。 */
function applyCell(
  strategy: StrategyBase,
  baseOptions: BacktestOptions,
  xAxis: ParamAxis,
  xv: number,
  yAxis: ParamAxis,
  yv: number,
): BacktestOptions {
  let opts: BacktestOptions = { ...baseOptions };
  const applyOne = (axis: ParamAxis, value: number): void => {
    if (axis.source === 'backtest') {
      opts = { ...opts, [axis.key]: value } as BacktestOptions;
    } else {
      // 策略参数：通过 setConfig 覆盖（只覆盖该键，保留其余用户参数）
      const cur = strategy.getConfig();
      strategy.setConfig({
        ...cur,
        params: { ...cur.params, [axis.key]: value },
      });
    }
  };
  applyOne(xAxis, xv);
  applyOne(yAxis, yv);
  return opts;
}

/** 若两轴指向同一 backtest 参数（用户误配），后者覆盖前者——不报错，但在 notes 里声明 */
function axesConflict(xAxis: ParamAxis, yAxis: ParamAxis): boolean {
  return xAxis.source === yAxis.source && xAxis.key === yAxis.key;
}

function diagnose(
  cells: RobustnessCell[],
): { stats: RobustnessStats; verdict: RobustnessVerdict; verdictLabel: string } {
  const valid = cells.filter((c) => !c.failed && Number.isFinite(c.totalReturn));
  const totalCells = cells.length;
  const returns = valid.map((c) => c.totalReturn);
  const med = median(returns);
  const positives = returns.filter((r) => r > 0).length;
  /**
   * v0.9.58：0 笔成交的格子 —— 它的 totalReturn 恒为 0，
   * 但语义是「一次都没交易」，不是「打平」。必须单独计数并在界面上区分。
   */
  const zeroTradeCells = valid.filter((c) => c.totalTrades === 0).length;
  const allNoTrade = valid.length > 0 && zeroTradeCells === valid.length;

  let bestCell: RobustnessCell | null = null;
  for (const c of valid) {
    if (!bestCell || c.totalReturn > bestCell.totalReturn) bestCell = c;
  }

  // 最优格 4 邻域（不含自身）
  let neighborAvg: number | null = null;
  let isolationGap: number | null = null;
  if (bestCell) {
    const { xIndex: bx, yIndex: by } = bestCell;
    const neighbors: RobustnessCell[] = [];
    const at = new Map(cells.map((c) => [`${c.xIndex},${c.yIndex}`, c]));
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const n = at.get(`${bx + dx},${by + dy}`);
      if (n && !n.failed && Number.isFinite(n.totalReturn)) neighbors.push(n);
    }
    if (neighbors.length) {
      neighborAvg = neighbors.reduce((s, n) => s + n.totalReturn, 0) / neighbors.length;
      isolationGap = bestCell.totalReturn - neighborAvg;
    }
  }

  // 好格连通率：≥中位数的格之间四邻相连的比例（BFS 最大连通块 / 好格总数）
  let clusterRatio: number | null = null;
  const goodSet = new Set(
    valid.filter((c) => c.totalReturn >= med).map((c) => `${c.xIndex},${c.yIndex}`),
  );
  if (goodSet.size > 0) {
    const seen = new Set<string>();
    let largest = 0;
    for (const key of goodSet) {
      if (seen.has(key)) continue;
      let size = 0;
      const queue = [key];
      seen.add(key);
      while (queue.length) {
        const cur = queue.shift()!;
        size++;
        const [cx, cy] = cur.split(',').map(Number) as [number, number];
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nk = `${cx + dx},${cy + dy}`;
          if (goodSet.has(nk) && !seen.has(nk)) {
            seen.add(nk);
            queue.push(nk);
          }
        }
      }
      largest = Math.max(largest, size);
    }
    clusterRatio = largest / goodSet.size;
  }

  const stats: RobustnessStats = {
    totalCells,
    validCells: valid.length,
    positiveRatio: valid.length ? positives / valid.length : 0,
    medianReturn: med,
    bestReturn: bestCell?.totalReturn ?? 0,
    bestIndex: bestCell ? { x: bestCell.xIndex, y: bestCell.yIndex } : null,
    bestNeighborAvg: neighborAvg,
    isolationGap,
    clusterRatio,
    zeroTradeCells,
  };

  let verdict: RobustnessVerdict;
  let verdictLabel: string;
  // 孤立尖峰判据：最优格相对四邻落差 > 0.15（15pct），且邻域收益明显偏低。
  // 不用 neighborAvg < med：当尖峰是唯一正收益格时，neighborAvg 恰好等于中位数，
  // 那个严格小于号会把最典型的过拟合场景漏掉。
  const hasIsolatedPeak =
    isolationGap !== null &&
    neighborAvg !== null &&
    isolationGap > 0.15 &&
    neighborAvg < stats.bestReturn - 0.15;
  if (allNoTrade) {
    /**
     * v0.9.58 修复的误导性结论（真实案例）：
     * 「上升跌停反包」在 limitPct 被设成 0.093 后，跌停判定改用固定 9.3% 阈值，
     * 而 isLimitDownStrict 的下界护栏是 -(ratio+0.002) → 真实 -10% 跌停被判定为「不是跌停」，
     * 于是整段区间 0 个信号。旧诊断却输出「仅 0% 的组合盈利 —— 策略在这段行情大概率失效」，
     * 把**参数口径错误**说成**策略失效**，用户会据此调参或弃用策略。
     *
     * 0 笔成交是一个**必须先排除的工程/口径问题**，优先级高于任何收益结论。
     */
    verdict = 'no-signal';
    verdictLabel =
      `全部 ${valid.length} 格 0 笔成交——这不是「亏损」也不是「打平」，` +
      '是策略条件在本区间一次都没触发。请先查参数口径与数据区间，再谈策略好坏';
  } else if (valid.length < Math.max(3, totalCells * 0.3)) {
    verdict = 'insufficient';
    verdictLabel = `有效格仅 ${valid.length}/${totalCells}，样本不足以下结论`;
  } else if (hasIsolatedPeak) {
    // 优先级高于 mostly-negative：即使整体大面积亏损，一个孤立高收益格仍是
    // 「看到单点就想追」的最大陷阱，必须最先点破——这正是本工具的核心价值。
    verdict = 'isolated-peak';
    verdictLabel =
      `最优格收益 ${(stats.bestReturn * 100).toFixed(1)}%，但四邻均值仅 ${(neighborAvg! * 100).toFixed(1)}%` +
      `（落差 ${(isolationGap! * 100).toFixed(1)}pct）——典型「参数过敏 / 过拟合尖峰」，最优点不可信`;
  } else if (stats.positiveRatio < 0.2) {
    verdict = 'mostly-negative';
    verdictLabel = `仅 ${(stats.positiveRatio * 100).toFixed(0)}% 的参数组合盈利——不是调参问题，策略在这段行情大概率失效`;
  } else if (stats.positiveRatio >= 0.5 && (clusterRatio ?? 0) >= 0.5) {
    verdict = 'stable-plateau';
    verdictLabel =
      `${(stats.positiveRatio * 100).toFixed(0)}% 组合盈利，好参数连成片（连通率 ${(clusterRatio! * 100).toFixed(0)}%）` +
      `——对参数不敏感，相对更可信，但仍非未来保证`;
  } else {
    verdict = 'mixed';
    verdictLabel = `盈利格 ${(stats.positiveRatio * 100).toFixed(0)}%，好坏参数交错，无稳定区域，调参意义有限`;
  }
  return { stats, verdict, verdictLabel };
}

export function runParamRobustness(
  strategy: StrategyBase,
  pool: StockSeries[],
  config: ParamRobustnessConfig,
): ParamRobustnessResult {
  const { xAxis, yAxis } = config;
  const xLen = xAxis.values.length;
  const yLen = yAxis.values.length;
  if (xLen < 2 || yLen < 2) {
    throw new Error('热力图每条参数轴至少需要 2 个取值');
  }
  if (xLen > 9 || yLen > 9) {
    throw new Error('热力图每条参数轴最多 9 个取值');
  }

  // 基础策略配置：用户保存的参数优先，否则用默认（含 strategy 轴之外的全部参数）
  if (config.strategyParams && Object.keys(config.strategyParams).length > 0) {
    const cur = strategy.getConfig();
    strategy.setConfig({ ...cur, params: { ...cur.params, ...config.strategyParams } });
  }

  const cells: RobustnessCell[] = [];
  const conflict = axesConflict(xAxis, yAxis);

  for (let yi = 0; yi < yLen; yi++) {
    for (let xi = 0; xi < xLen; xi++) {
      const xv = xAxis.values[xi]!;
      const yv = yAxis.values[yi]!;
      // 每格都重新 setConfig 两个轴（即便某轴值未变也是幂等重设），
      // 其余参数来自入口处的 strategyParams 基线、全程未被改动 → 不会跨格串味。
      const opts = applyCell(strategy, config.options, xAxis, xv, yAxis, yv);
      try {
        const r = runBacktest(strategy, pool, opts, {
          startDate: config.startDate,
          endDate: config.endDate,
        });
        const totalReturn = r.initialCapital > 0 ? r.finalCapital / r.initialCapital - 1 : 0;
        cells.push({
          xIndex: xi,
          yIndex: yi,
          xValue: xv,
          yValue: yv,
          totalReturn,
          sharpe: r.sharpe,
          maxDrawdown: r.maxDrawdown,
          winRate: r.winRate,
          totalTrades: r.totalTrades,
          failed: !Number.isFinite(totalReturn),
        });
      } catch {
        cells.push({
          xIndex: xi,
          yIndex: yi,
          xValue: xv,
          yValue: yv,
          totalReturn: 0,
          sharpe: 0,
          maxDrawdown: 0,
          winRate: 0,
          totalTrades: 0,
          failed: true,
        });
      }
    }
  }

  const { stats, verdict, verdictLabel } = diagnose(cells);

  const allDates = Array.from(new Set(pool.flatMap((s) => s.bars.map((b) => b.date)))).sort();
  const inScope = allDates.filter(
    (d) => (!config.startDate || d >= config.startDate) && (!config.endDate || d <= config.endDate),
  );

  let conclusion = verdictLabel + '。';
  if (verdict === 'stable-plateau') {
    conclusion +=
      ' 一片参数组合都赚钱，说明结果不依赖某个「神奇数字」，比单点最优稳健；' +
      '但仍是在同一段历史上算出来的，换个行情可能整体失效。';
  } else if (verdict === 'isolated-peak') {
    conclusion +=
      ' 边缘格突然高收益、邻居却平淡，几乎可以确定是噪声或过拟合——' +
      '按这个「最优参数」实盘，大概率拿不到回测里的收益。';
  } else if (verdict === 'mostly-negative') {
    conclusion +=
      ' 大面积参数都亏，优先检查交易频率与累计成本（佣金/印花税/滑点），' +
      '而不是继续调参找亮点。';
  } else if (verdict === 'no-signal') {
    conclusion +=
      ' 0 笔成交时收益率 / 夏普 / 回撤全部没有意义，不要据此判断策略好坏。按顺序排查：' +
      '①策略参数是否把「自动判定」改成了固定阈值（典型：涨跌停幅度填了具体百分比，' +
      '会让真实涨跌停被判成「不是涨跌停」）；' +
      '②标的池或区间是否太小，前置条件根本不可能成立；' +
      '③数据是否只覆盖了区间的一小段（看页面上的数据区间与 K 线根数）。';
  }

  const notes = [
    `网格 ${xLen}×${yLen} = ${xLen * yLen} 格：X=${xAxis.label}（${xAxis.values.join(', ')}），Y=${yAxis.label}（${yAxis.values.join(', ')}）；每格独立跑一次严格回测（T+1/涨跌停/印花税全开），共用同一标的池与区间。`,
    '诊断用中位数而非均值做基准，避免孤立高收益格把整体水平拉高，误导判断。',
  ];
  // v0.9.58：0 笔成交时，「最优格落差 / 好格连通率」这些基于收益的数字全部无意义，
  // 不能再输出（否则会得到「落差 0.0 个百分点、好格连通率 100%」这种自相矛盾的话）。
  if (verdict === 'no-signal') {
    notes.push(
      `★ 本次 ${stats.zeroTradeCells} 格全部 0 笔成交（界面显示「未触发」）：0% 收益不是「打平」，是「没有交易」。`,
      '请优先核对策略参数的口径（尤其涨跌停阈值类参数：填 0 = 按板块自动，填具体值 = 固定阈值），' +
      '以及标的池与区间是否足以让该策略的前置条件成立。',
    );
  } else {
    notes.push(
      stats.isolationGap !== null
        ? `最优格落差 ${(stats.isolationGap * 100).toFixed(1)} 个百分点；落差越大越像过拟合尖峰，越小越像稳定平台。`
        : '最优格没有可比较的邻接格（网格太小），无法判断是否为孤立尖峰。',
      stats.clusterRatio !== null
        ? `好格（收益≥中位数）最大连通块占好格 ${(stats.clusterRatio * 100).toFixed(0)}%；越接近 100% 说明好参数越连片。`
        : '无可比较的好格。',
    );
    if (stats.zeroTradeCells > 0) {
      notes.push(
        `另有 ${stats.zeroTradeCells}/${stats.validCells} 格 0 笔成交（界面上显示「未触发」）——那些格的 0% 不参与「最差」比较，` +
        '也不代表打平，代表该参数组合下策略一次都没出手。',
      );
    }
  }
  notes.push(
    '数据窥探偏差：在历史上全网格搜索「最优」天然乐观。本工具的价值是识别稳定区域与过拟合尖峰，不是给你一组能赚钱的参数。',
  );
  if (conflict) {
    notes.push('注意：X/Y 两轴指向同一参数，后应用的一轴（Y）实际生效，网格存在重复列/行。');
  }

  return {
    strategyId: strategy.id,
    strategyName: strategy.meta.name,
    startDate: inScope[0] ?? config.startDate,
    endDate: inScope[inScope.length - 1] ?? config.endDate,
    xAxis,
    yAxis,
    cells,
    stats,
    verdict,
    verdictLabel,
    conclusion,
    notes,
    disclaimer:
      '本模块是历史样本的统计诊断，不是未来走势预测，也不构成投资建议。' +
      'qfq 前复权序列会随后续除权重绘；止损按日线理想价成交，无法还原日内路径。' +
      '即使找到「稳定平台」，也不代表未来能复制——赚钱靠认知、纪律与风控，任何软件都给不了保证。',
  };
}

/**
 * 主进程兜底：从注册表找策略并跑（与 Worker 路径口径一致）。
 * 仅当 Worker 不可用时使用；正常路径由 strategyWorker 调用 runParamRobustness。
 */
export function computeParamRobustness(
  pool: StockSeries[],
  config: ParamRobustnessConfig,
): ParamRobustnessResult {
  const strategy = allStrategies().find((s) => s.id === config.strategyId);
  if (!strategy) throw new Error(`未知策略: ${config.strategyId}`);
  if (config.strategyParams && Object.keys(config.strategyParams).length > 0) {
    const cur = strategy.getConfig();
    strategy.setConfig({ ...cur, params: { ...cur.params, ...config.strategyParams } });
  }
  return runParamRobustness(strategy, pool, config);
}

/** 供回归测试：验证诊断逻辑对「孤立尖峰」与「稳定平台」的区分能力 */
export function diagnoseForTest(
  cells: RobustnessCell[],
): { stats: RobustnessStats; verdict: RobustnessVerdict; verdictLabel: string } {
  return diagnose(cells);
}
