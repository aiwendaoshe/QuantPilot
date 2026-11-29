/**
 * 信号日志 · 配置快照对比纯函数（v0.9.34）
 *
 * ⚠️ 定位（断言锁死，不是口号）：这是「同一批历史日 × 多组预设配置」的**敏感性观察**，
 *   回答「换一组配置，事后记分卡的结论会不会变」，绝不是「调参就能变好」，
 *   更不是配置排行榜 / 参数优化器。
 *
 * 本文件刻意**不碰任何 IO、不重算收益**：
 *   - 每组配置的事后数字由服务层用**同一份共享编排**
 *     （journalFacts.computeFacts + buildSignalJournalReview）算出，这里只接收轻量结果；
 *   - 只做「按固定输入序组装 + 保守一致性判定 + 诚实文案」。
 *
 * 五条诚实铁律：
 *   ① 恒标 replay：全部是事后重建的诊断样本，绝无 live，从类型与文案双重锁死；
 *   ② 纯内存不落库：绝不写 signal_journal、绝不稀释真实 live 占比（persistenceNote 明写）；
 *   ③ 固定输入序输出，绝不按超额 / 胜率重排；返回体**无**
 *      bestConfig / optimal / rank / recommended / winner 任何字段；
 *   ④ 保守一致性：任一组样本不足 minSample → insufficient（一票否决）；
 *      verdict 不一致 → drifting；一致 → consistent（标签仍叫「不等于未来」，绝不给绿灯）；
 *   ⑤ caveat 点破数据窥探：在同一批已发生行情上挑最高超额的配置 = p-hacking / 参数过拟合，
 *      样本外几乎必然失效；结论漂移恰恰说明记分卡对配置敏感、不能当稳定证据。
 *
 * 全程事后统计，非预测、非投资建议。
 */
import type {
  ConfigVariantMeta,
  ConfigVariantKey,
  ConfigComparison,
  ConfigComparisonRow,
  ConfigConsistency,
  TrackVerdict,
  JournalSource,
  JournalEntry,
} from '../src/shared/types/signalJournal';
import type { Signal } from '../src/shared/types/signal';

/** Worker 一次读池、多 asOf 切片回放的产物（一组配置 → 每个基准日一批信号） */
export interface ReplaySnapshot {
  asOf: string;
  signals: Signal[];
}

/**
 * 把回放信号转成**纯内存** JournalEntry[]，供 computeFacts 复盘。
 * ⚠️ 绝不写 signal_journal 表：source 恒为 replay、id 只是内存序号；
 * 与 signalJournalService.toInsertRows 同一套「防未来函数」过滤（触发日晚于 asOf 一律丢弃）。
 * 抽成共享纯函数，让 Worker 与离线验证脚本用**同一份映射**，口径零漂移。
 */
export function buildMemoryEntries(snapshots: ReplaySnapshot[], capturedAt: string): JournalEntry[] {
  const entries: JournalEntry[] = [];
  let id = 1;
  for (const snap of snapshots) {
    for (const s of snap.signals) {
      if (s.date > snap.asOf) continue; // 防御未来函数：触发日晚于基准日的信号一律不进复盘
      entries.push({
        id: id++,
        capturedAt,
        asOf: snap.asOf,
        source: 'replay',
        code: s.code,
        name: s.name,
        strategyId: s.strategyId,
        signalType: s.type,
        score: s.score,
        price: s.price,
        reason: s.reason,
      });
    }
  }
  return entries;
}

/** 单组配置的事后轻量结果（由服务层用共享 buildSignalJournalReview 取字段，本纯函数不重算） */
export interface ConfigVariantOutcome {
  key: ConfigVariantKey;
  /** 该组在这批历史日上回放出的信号条数（纯内存，未落库） */
  signalCount: number;
  reviewed: number;
  pending: number;
  invalid: number;
  avgExcess: number | null;
  winRate: number | null;
  tStat: number | null;
  verdict: TrackVerdict;
  verdictLabel: string;
}

export interface BuildConfigComparisonInput {
  /** 固定输入序的配置组元信息：rows 严格按此顺序输出，绝不按表现重排 */
  variants: ConfigVariantMeta[];
  /** 各组的事后结果（可能乱序 / 缺组，内部按 variants 顺序对齐） */
  outcomes: ConfigVariantOutcome[];
  horizon: number;
  /** 同一批历史基准日（升序），所有组共用 */
  asOfList: string[];
  /** 直接取 buildSignalJournalReview 的 summary.minSample，绝不另写常量造成口径漂移 */
  minSample: number;
  /** 便于单测固定生成时刻 */
  generatedAt?: string;
}

/** 结论档位的固定自然序（用于 verdictSpread 去重展示，不按表现排序） */
const VERDICT_ORDER: TrackVerdict[] = ['insufficient', 'no-edge', 'mixed', 'positive-history'];

/** 一致性档位文案：最乐观档也刻意不叫「已验证有效」 */
const CONSISTENCY_LABEL: Record<ConfigConsistency, string> = {
  insufficient: '证据不足 · 有配置组样本不够',
  drifting: '结论随配置漂移',
  consistent: '各配置结论档位一致 · 不等于未来能复制',
};

function fmtPct(v: number | null): string {
  return v === null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(2)}%`;
}

export function buildConfigComparison(input: BuildConfigComparisonInput): ConfigComparison {
  const {
    variants, outcomes, horizon, asOfList, minSample,
  } = input;
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const byKey = new Map(outcomes.map((o) => [o.key, o]));

  // 按 variants 固定输入序输出；缺结果的组如实留空行（不伪造 0 之外的数字）
  const rows: ConfigComparisonRow[] = variants.map((v) => {
    const o = byKey.get(v.key);
    const reviewed = o?.reviewed ?? 0;
    return {
      key: v.key,
      label: v.label,
      description: v.description,
      signalCount: o?.signalCount ?? 0,
      reviewed,
      pending: o?.pending ?? 0,
      invalid: o?.invalid ?? 0,
      avgExcess: o?.avgExcess ?? null,
      winRate: o?.winRate ?? null,
      tStat: o?.tStat ?? null,
      verdict: o?.verdict ?? 'insufficient',
      verdictLabel: o?.verdictLabel ?? '证据不足 · 样本不够',
      sufficient: reviewed >= minSample,
    };
  });

  // 保守一致性：一票否决优先（任一组样本不足即 insufficient），再看 verdict 是否漂移
  let consistency: ConfigConsistency;
  if (rows.some((r) => !r.sufficient) || rows.length === 0) {
    consistency = 'insufficient';
  } else {
    const verdicts = new Set(rows.map((r) => r.verdict));
    consistency = verdicts.size > 1 ? 'drifting' : 'consistent';
  }

  // verdictSpread 按固定自然序去重展示，绝不按超额重排
  const present = new Set(rows.map((r) => r.verdict));
  const verdictSpread = VERDICT_ORDER
    .filter((v) => present.has(v))
    .map((v) => rows.find((r) => r.verdict === v)!.verdictLabel);

  const excessText = rows
    .map((r) => `${r.label} ${fmtPct(r.avgExcess)}（到期 ${r.reviewed}/${r.signalCount}）`)
    .join(' / ');
  const observation = rows.length === 0
    ? '没有可用的配置组，无法对比。'
    : `${rows.length} 组预设配置在**同一批 ${asOfList.length} 个历史基准日**、同一个 ${horizon} 日窗口下各回放一次：`
      + `平均超额 ${excessText}；结论档位 [${verdictSpread.join('、') || '—'}]，`
      + `一致性 = ${CONSISTENCY_LABEL[consistency]}。`
      + (consistency === 'insufficient'
        ? ' 有配置组的到期样本不足门槛，按一票否决判为「证据不足」，绝不下任何结论。'
        : consistency === 'drifting'
          ? ' 换配置后结论档位发生变化 —— 这恰恰说明该记分卡对配置敏感，不能当稳定证据，更不能据此挑一组下单。'
          : ' 各配置结论档位一致，也只说明「在这批已发生行情上一致」，绝不等于未来能复制，更不是买入依据。');

  const caveat =
    '⚠ 这不是配置排行榜，也不是「调参就能变好」的工具：'
    + '① 几组配置是**系统预设、用户不能自由调参**，从产品形态上就不给参数旋钮；'
    + '② 全部是在**同一批已发生行情**上的事后回放(replay)，挑最高超额的那组本质是数据窥探(p-hacking) / '
    + '参数过拟合，样本外几乎必然失效；'
    + '③ 同一批历史日不是独立验证，结论随配置漂移恰恰说明记分卡对参数敏感、不能当稳定证据；'
    + '④ 恒标 replay、含幸存者与固定参数偏差，绝不是软件当时真的推荐过，也不能冒充真实业绩；'
    + '⑤ pending / invalid 单列不计入统计，任一组样本不足一律「证据不足」一票否决。'
    + '固定按输入序输出，绝不按超额重排，也无「最优配置 / 推荐配置」字段。';

  const method =
    '对每组预设配置：在**同一批历史基准日**上用 Worker 一次读池、多 asOf 切片回放选股（历史回看禁用板块真值、防未来函数），'
    + '得到纯内存 JournalEntry[]（source 恒 replay，**不写入 signal_journal 表**）；'
    + '再用与主记分卡完全相同的共享 SQL（journalSql.ts）+ 同一个 buildSignalJournalReview 计算事后记分卡，'
    + '只取 reviewed / avgExcess / winRate / tStat / verdict 轻量字段，口径与「事后复盘」页一字不差；'
    + '最后按固定输入序组装、做保守一致性判定。三组配置全程共用同一份行情库、同一窗口、同一算法，'
    + '唯一变量是策略配置（启用组合 / 默认参数）。';

  const disclaimer =
    '本页只是对「同一批历史行情 × 不同预设配置」做事后统计与自我证伪，'
    + '不构成任何投资建议，也不预测未来走势。历史有正超额 ≠ 未来能复制 ≠ 买入依据；'
    + '换配置后看似更好更不等于找到了可用策略。A 股有风险，任何决策请自行判断并自负盈亏。'
    + '（QuantPilot 所有分析均非投资建议。）';

  const persistenceNote =
    '本次为纯内存诊断：各组回放出的信号只在内存里参与复盘，**未写入任何 signal_journal 记录**，'
    + '不会稀释真实 live 记录占比，也不改变「事后复盘」页的记分卡。想看软件真实给过什么，请回主记分卡切「仅 live」。';

  const source: JournalSource = 'replay';

  return {
    generatedAt,
    mode: 'config-replay-diagnostic',
    source,
    horizon,
    asOfList,
    variants,
    rows,
    minSample,
    consistency,
    consistencyLabel: CONSISTENCY_LABEL[consistency],
    verdictSpread,
    observation,
    caveat,
    method,
    disclaimer,
    persistenceNote,
  };
}
