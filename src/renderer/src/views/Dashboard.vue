<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { useStockStore, UNIVERSE_OPTIONS } from '../stores/stockStore';
import { quantApi } from '../api/quantApi';
import type { StrategyHealthResult } from '@shared/types/strategyHealth';
import StockCard from '../components/StockCard.vue';
import type { FamilyFactor, Signal, SignalType, StrategyFamily, StrategyId } from '@shared/types/signal';
import type { MarketRegime, ResonanceEntry, StrategyBoardBucket } from '@shared/types/ipc';
import { STRATEGY_LABELS } from '@shared/constants/strategies';
import { FACTOR_GROUP_LABELS, strategyGroupOf, type FactorGroup } from '@shared/constants/strategyGroups';
// v0.9.59/v0.9.61：家族归属、策略专属分、市场门禁**必须与后端同一份实现**，
// 前端不另写一套（否则「看到的排序/水印」与「后端算出来的」两张皮）
import { familyOfType } from '@strategy/familyScore';
import { profileOf, strategyScoreOf } from '@strategy/strategyScore';
import { describeStrategyGate, type StrategyGate } from '@strategy/marketRegime';

const store = useStockStore();

/**
 * v0.9.58 视图密度：**默认紧凑表格**。
 *
 * 原来的单卡布局每只票占 ~330px 高（含 148px 雷达图），一屏 1440×900 只能看 6~8 只，
 * 选股结果动辄 20~30 只，需要反复滚动才能扫完 —— 「看着专业」但「看不过来」。
 * 表格行高 ~30px，同屏可看 15+ 只，扫读排序、评分、形态、理由一步到位。
 *
 * 卡片（含评分雷达）不删，切成第二视图：需要**深入看单只票形态**时才用。
 * 选择持久化，尊重用户习惯。
 */
const VIEW_KEY = 'qp.dashView';
const viewMode = ref<'table' | 'card'>(
  window.localStorage.getItem(VIEW_KEY) === 'card' ? 'card' : 'table',
);
function setView(v: 'table' | 'card'): void {
  viewMode.value = v;
  window.localStorage.setItem(VIEW_KEY, v);
}

/**
 * v0.9.27 首页健康度横幅：纯读缓存（毫秒级），不阻塞选股主流程。
 * 让小白打开软件第一眼就看到「这个策略现在到底能不能用」的一句话结论。
 */
const health = ref<StrategyHealthResult | null>(null);
const healthBorder = computed(() => {
  const v = health.value?.overall.verdict;
  if (v === 'not-recommended') return 'border-red-500/40 bg-red-500/5';
  if (v === 'caution') return 'border-amber-500/40 bg-amber-500/5';
  if (v === 'no-red-flags') return 'border-emerald-500/40 bg-emerald-500/5';
  return 'border-edge bg-panel2';
});
async function loadStrategyHealth(): Promise<void> {
  try {
    health.value = await quantApi().invoke('health:strategy');
  } catch {
    // 横幅是锦上添花，读失败静默不显示，绝不打断主页面
    health.value = null;
  }
}
/**
 * v0.9.61 分策略榜单状态。
 *
 * 为什么从「两个家族视图」再拆成「每个策略一个 Tab」：
 * 家族视图解决了「趋势票碾压反转票」，但同族里两个策略仍共用一把尺子 ——
 * 海龟突破的候选被按均线多头的权重排序，界面上还写着「趋势分」。
 * 现在每个 Tab 只放该策略自己选出的票、按该策略自己的维度排序，跨 Tab 不比较。
 */
interface TabModel {
  id: StrategyId;
  name: string;
  type: SignalType;
  family: StrategyFamily;
  enabled: boolean;
  /** 截断前候选数（> signals.length 时提示「另有 N 只未展示」） */
  total: number;
  signals: Signal[];
}

/** 逐策略健康度（v0.9.61）：Tab 上的红灯必须来自这个策略自己 */
function healthOf(id: StrategyId) {
  return health.value?.strategies?.[id] ?? null;
}
/** 市场宽度（本次选股池等权统计；样本不足为 null） */
const regime = computed<MarketRegime | null>(() => store.screenMeta?.marketRegime ?? null);
const regimeText = computed(() => {
  const r = regime.value;
  if (!r) return '市场宽度：样本不足，未判状态（不拿没数据当有问题）';
  return `市场宽度 ${r.state} · 站上MA20 ${(r.aboveMa20Ratio * 100).toFixed(0)}%`
    + ` · 20日中位数 ${(r.medianRet20 * 100).toFixed(2)}%`;
});

/** 后端分策略桶；老缓存没有 buckets 时按 strategyId 现场分组兜底（不重排） */
const buckets = computed<StrategyBoardBucket[]>(() => {
  const b = store.screenMeta?.buckets;
  if (b && b.length) return b;
  const map = new Map<StrategyId, Signal[]>();
  for (const s of store.signals) {
    const arr = map.get(s.strategyId) ?? [];
    arr.push(s);
    map.set(s.strategyId, arr);
  }
  return Array.from(map.entries()).map(([id, list]) => ({
    strategyId: id,
    name: STRATEGY_LABELS[id] ?? String(id),
    family: familyOfType(list[0].type),
    total: list.length,
    signals: list.slice(0, 10),
  }));
});

/**
 * Tab 列表：以**注册表全量策略**为准（8 个），不是「今天有信号的策略」——
 * 否则某个策略今天 0 命中就会从界面上消失，用户会以为它没启用。
 */
const tabList = computed<TabModel[]>(() => {
  const configsLoaded = store.configs.length > 0;
  const enabledOf = (id: StrategyId): boolean => {
    if (!configsLoaded) return true; // 配置还没读到时先按启用展示，避免把 Tab 全藏了
    return store.configs.find((c) => c.id === id)?.enabled === true;
  };
  const out: TabModel[] = [];
  if (store.strategies.length) {
    for (const m of store.strategies) {
      const b = buckets.value.find((x) => x.strategyId === m.id);
      out.push({
        id: m.id,
        name: m.name,
        type: m.type,
        family: familyOfType(m.type),
        enabled: enabledOf(m.id),
        total: b?.total ?? 0,
        signals: b?.signals ?? [],
      });
    }
    return out;
  }
  // 兜底：策略元信息没加载到 → 至少把已有桶画出来
  for (const b of buckets.value) {
    out.push({
      id: b.strategyId,
      name: b.name,
      type: b.family === 'trend' ? 'trend' : 'reversal',
      family: b.family,
      enabled: true,
      total: b.total,
      signals: b.signals,
    });
  }
  return out;
});

const TAB_KEY = 'qp.dashStrategyTab';
const savedTab = window.localStorage.getItem(TAB_KEY) as StrategyId | null;
const chosenTab = ref<StrategyId | null>(savedTab);
const currentTab = computed<TabModel | null>(() => {
  const list = tabList.value;
  if (!list.length) return null;
  const hit = chosenTab.value ? list.find((t) => t.id === chosenTab.value) : null;
  if (hit) return hit;
  // v0.9.69：红灯策略不再作为默认视图 —— 它选出的票只进「高危观察区」，
  // 默认必须落在未亮红灯的启用策略上（避免一进页面就看到高危票排在最前）。
  // v0.9.70 任务 2：市场偏空时，纯右侧趋势/突破类（volumePrice 组）也不作默认首页，
  // 默认优先落在 B 组（情绪/反转）或 C 组（基本面）策略上。
  const safe = (t: TabModel) => t.enabled && gateOf(t).highRisk === false;
  const bearish = regime.value?.state === '偏空';
  const hasSignals = (t: TabModel) => safe(t) && t.signals.length > 0;
  // 偏空：只认 B 组（情绪/反转）或 C 组（基本面）策略作默认首页；趋势类虽有信号也不默认展示。
  const candidates = bearish
    ? [hasSignals, safe]
    : [hasSignals, safe];
  if (bearish) {
    const defensive = (t: TabModel) => strategyGroupOf(t.id) !== 'volumePrice';
    const dv = list.find((t) => hasSignals(t) && defensive(t))
      ?? list.find((t) => safe(t) && defensive(t));
    if (dv) return dv;
  }
  for (const pick of candidates) {
    const hit = list.find(pick);
    if (hit) return hit;
  }
  return list.find((t) => t.enabled) ?? list[0];
});
function pickTab(id: StrategyId): void {
  chosenTab.value = id;
  window.localStorage.setItem(TAB_KEY, String(id));
}

/** 单策略门禁：健康度 + 市场适配性 → 红标 / 水印 / 剥夺交易优先级 */
function gateOf(t: TabModel): StrategyGate {
  return describeStrategyGate({
    status: healthOf(t.id)?.status ?? 'unknown',
    type: t.type,
    regime: regime.value,
  });
}
function gateOfId(id: StrategyId): StrategyGate {
  const t = tabList.value.find((x) => x.id === id);
  if (t) return gateOf(t);
  const h = healthOf(id);
  return describeStrategyGate({
    status: h?.status ?? 'unknown',
    type: h?.family === 'reversal' ? 'reversal' : 'trend',
    regime: regime.value,
  });
}
const currentGate = computed<StrategyGate | null>(() =>
  currentTab.value ? gateOf(currentTab.value) : null,
);
/**
 * v0.9.70 任务 2：当前榜单是否折叠进「高危观察区」。
 * 红灯策略 OR 市场偏空时的右侧量价/趋势策略 —— 两者都禁止铺在默认视图。
 */
const tabFolded = computed(() => {
  const t = currentTab.value;
  if (!t) return false;
  if (gateOf(t).highRisk) return true;
  return regime.value?.state === '偏空' && strategyGroupOf(t.id) === 'volumePrice';
});
/** 折叠原因文案（红灯 / 偏空逆风，分别说清楚，不混为一谈） */
const tabFoldReason = computed(() => {
  if (currentGate.value?.highRisk) return '本策略历史检验亮红灯';
  if (regime.value?.state === '偏空' && currentTab.value) {
    return '当前市场偏空 + 本策略属右侧趋势/突破类（逆风禁止默认展示）';
  }
  return '';
});
const redTabs = computed(() => tabList.value.filter((t) => t.enabled && gateOf(t).highRisk));
const blockedTabs = computed(() => tabList.value.filter((t) => t.enabled && gateOf(t).blocked));

/**
 * 共振池（v0.9.66 去同源）：同一天被 ≥2 个**不同因子组**选中。
 * - v0.9.66 前只数策略数，均线多头/趋势/海龟/放量四个同源量价策略常同时命中同一只票，
 *   造成「伪共振」。现在后端按因子组聚类，同组多策略只算 1 维，<2 维的条目已不进池。
 * - v0.9.69：红灯策略命中的条目由**后端**打 priority=false，前端只分区展示；
 *   偏空/震荡 + 趋势突破类同样降级（权重 0.5、禁止进前 5）。前端不重判规则。
 */
const resonanceAll = computed<ResonanceEntry[]>(() => store.screenMeta?.resonance ?? []);
/**
 * v0.9.69：风控分区。**只认后端算好的 priority 字段**，前端不重新判红灯/逆风，
 * 否则「后端一票否决、前端又按老规则放回前排」会再次出现（铁律④：能力建好≠用上）。
 */
const resonancePriority = computed(() =>
  resonanceAll.value.filter((e) => e.priority !== false).slice(0, 5),
);
const resonanceDemoted = computed(() => resonanceAll.value.filter((e) => e.priority === false));
const resonanceVisible = computed(() => [...resonancePriority.value, ...resonanceDemoted.value]);
/** v0.9.69：后端风控摘要（黄色警告 + 计数），前端照抄不二次解释 */
const resonanceRisk = computed(() => store.screenMeta?.resonanceRisk ?? null);

/**
 * v0.9.70 任务 2/4：默认首页分区 + 空仓横幅。
 * ★ 只消费后端的 homeVisible / safe 字段，前端不重判偏空/高位/红灯规则
 *   （否则「后端拦下、前端又放回首页」会重演 v0.9.69 的断链）。
 */
/** 默认首页：后端判定 homeVisible=true 的前 5 条（偏空时只剩纯 B/C 组、且非高位追涨） */
const resonanceHome = computed(() =>
  resonanceAll.value.filter((e) => e.homeVisible !== false).slice(0, 5),
);
/** 红色警告折叠面板：被后端从默认首页隐藏的条目（高位追涨 / 偏空右侧票 / 红灯 / 逆风） */
const resonanceHidden = computed(() =>
  resonanceAll.value.filter((e) => e.homeVisible === false),
);
/** 顶部强制空仓横幅：后端算好 emptyBanner（安全标的 0 条），前端只显示 */
const emptyBanner = computed(() => resonanceRisk.value?.emptyBanner ?? null);
/** 共振池标题下的可见计数以「默认首页」为准（隐藏的不算「展示」） */
const resonanceHomeCount = computed(() => resonanceHome.value.length);

/** 表格行：优先区在前、降级区在后，中间插一条分区标题行（同一套行模板，避免两处渲染分叉） */
interface ResonanceRow {
  kind: 'row' | 'divider';
  entry?: ResonanceEntry;
  index?: number;
  demoted?: boolean;
  label?: string;
}
const resonanceRows = computed<ResonanceRow[]>(() => {
  // v0.9.70：默认首页 = 后端 homeVisible=true 的前 5；其余全部进红色折叠面板。
  const rows: ResonanceRow[] = resonanceHome.value.map((entry, i) => ({
    kind: 'row', entry, index: i + 1, demoted: false,
  }));
  if (resonanceHidden.value.length) {
    rows.push({
      kind: 'divider',
      label: `已从默认首页隐藏 · ${resonanceHidden.value.length} 条（高位追涨 / 偏空右侧票 / 红灯策略 / 逆风环境，禁止推荐交易）`,
    });
    resonanceHidden.value.forEach((entry, i) => rows.push({ kind: 'row', entry, index: i + 1, demoted: true }));
  }
  return rows;
});
/** v0.9.66：后端剔除的同源伪共振条数（如实展示，让用户知道「少掉的是废共振」） */
const pseudoDropped = computed(() => store.screenMeta?.pseudoResonanceDropped ?? 0);
/**
 * v0.9.68：每日宏观归因（后端根据当日各因子组信号分布算好，前端只展示、不二次解释）。
 * 老缓存没有这个字段 → 显示兜底文案，绝不自己编一段「市场状态」。
 */
const attribution = computed(() => store.screenMeta?.resonanceAttribution ?? null);

/** 共振维度徽标配色：静态类名（Tailwind 只认静态串），量与情绪/基本面三色可辨 */
function groupBadgeClass(g?: FactorGroup): string {
  if (g === 'volumePrice') return 'border-blue-400/40 bg-blue-400/10 text-blue-300';
  if (g === 'sentiment') return 'border-purple-400/40 bg-purple-400/10 text-purple-300';
  if (g === 'fundamental') return 'border-emerald-400/40 bg-emerald-400/10 text-emerald-300';
  return 'border-gray-500/40 bg-gray-500/10 text-gray-400';
}

/** 当前策略的评分口径（列名与雷达维度都从这里取，保证与排序键同一把尺子） */
const currentProfile = computed(() =>
  currentTab.value ? profileOf(currentTab.value.id, currentTab.value.type) : null,
);
const scoreLabel = computed(() => currentProfile.value?.label ?? '策略分');
const dims = computed(() => currentProfile.value?.dims ?? []);
const maxScore = computed(() =>
  Math.max(1, ...(currentTab.value?.signals ?? []).map((s) => strategyScoreOf(s))),
);
const hiddenCount = computed(() => {
  const t = currentTab.value;
  if (!t) return 0;
  return Math.max(0, t.total - t.signals.length);
});
function factorOf(s: Signal, key: string): FamilyFactor | undefined {
  return s.strategyFactors?.find((f) => f.key === key);
}
function fScore(s: Signal, key: string): number | null {
  const f = factorOf(s, key);
  return f ? f.score : null;
}
function fTip(s: Signal, key: string): string {
  const f = factorOf(s, key);
  return f ? `${f.label}：${f.value} → ${f.score} 分（权重 ${Math.round(f.weight * 100)}%）` : '';
}
/** 同一只票被几个策略命中（共振池里已有专门视图，这里只做提示） */
function hitsOf(s: Signal): number {
  const h = s.extra?.hits;
  return typeof h === 'number' && h > 1 ? h : 0;
}
/** 健康度人话标签：unknown 必须显示成「未评估」，绝不显示成合格 */
function statusText(g: StrategyGate | null): string {
  if (!g) return '未评估';
  if (g.status === 'red') return '历史检验亮红灯';
  if (g.status === 'green') return '未见红线（≠能赚钱）';
  if (g.status === 'yellow') return '证据存疑';
  return '未评估';
}
function statusClass(g: StrategyGate | null): string {
  if (!g) return 'border-edge text-gray-500';
  if (g.status === 'red') return 'border-bear/50 text-bear bg-bear/10';
  if (g.status === 'green') return 'border-emerald-500/40 text-emerald-300 bg-emerald-500/10';
  if (g.status === 'yellow') return 'border-amber-500/40 text-amber-300 bg-amber-500/10';
  return 'border-edge text-gray-500';
}
/** 门禁为什么没生效，必须说清楚，不能静默 */
const gateNote = computed(() => {
  if (!health.value) return '健康度未加载：门禁未启用，各策略平权展示';
  if (blockedTabs.value.length) return '';
  if (redTabs.value.length) {
    return `有 ${redTabs.value.length} 个策略亮红灯 → 已剥夺优先权，仅展示，禁止推荐交易`;
  }
  return '未见红灯证据：门禁未生效，各策略平权展示';
});
const enabledCount = computed(() => tabList.value.filter((t) => t.enabled).length);
const shownCount = computed(() =>
  tabList.value.filter((t) => t.enabled).reduce((n, t) => n + t.signals.length, 0),
);

const loading = computed(() => store.loading);

const confirmFull = ref(false);
const isMock = computed(() => store.dbStatus.dataSource === 'mock');
const universeHint = computed(
  () => UNIVERSE_OPTIONS.find((o) => o.value === store.universe)?.hint ?? '',
);
/** 范围的人话说法（0 = 全市场，绝不能显示成「0 只」） */
const universeLabel = computed(() =>
  store.universe === 0 ? '全市场（沪深 A 股）' : `${store.universe} 只`,
);
/** 全量回填按钮的悬浮说明（三元放不进 :title 模板串，抽成 computed） */
const fullTitle = computed(() =>
  confirmFull.value
    ? `再次点击确认：清空重建为 ${universeLabel.value}（约 ${universeHint.value}）`
    : `全量回填：按「范围」重建标的池（约 ${universeHint.value}）`,
);
/** 重新选股按钮：全市场档要提前告知耗时 */
const poolTitle = computed(() =>
  store.universe === 0 ? '选股池 = 全市场约 5400 只，单次选股约数分钟' : '',
);

/** 选股范围切换（M4）：全市场 ⇄ 仅自选池 */
function toggleScope(): void {
  void store.setScreenScope(store.screenScope === 'all' ? 'watchlist' : 'all');
}

/** 数据健康（v0.9.3）：覆盖 <95% 或「未知」（从未跑过全市场口径回填）都视为不健康——未知≠合格 */
const healthLow = computed(() => {
  const h = store.health;
  if (!h) return false;
  if (h.universeSize === null) return true;
  return h.stocksCount < h.universeSize * 0.95;
});
/** 覆盖度未知：meta.universeSize 为空 = 从未对照过全市场名单 */
const healthUnknown = computed(
  () => !!store.health && store.health.universeSize === null,
);
const missingCount = computed(() => {
  const h = store.health;
  if (!h || h.universeSize === null) return 0;
  return Math.max(0, h.universeSize - h.stocksCount);
});
const confirmFill = ref(false);

/**
 * 抓取进度条右侧说明（v0.9.6）。
 * 历史上这里写死「baostock 逐只拉取」，但 v0.9.4 起默认引擎已是 Node 内置源、且日 K 锁定腾讯 qfq，
 * 那句话会误导用户以为软件还在用 Python 逐只抓 —— 改成按 meta.pullEngine 如实显示。
 */
const progressHint = computed(() =>
  store.dbStatus.engine === 'python'
    ? 'Python / baostock 逐只拉取（旧实验路径），可先去「A股行情」页面查看已有数据'
    : 'Node 内置源批量拉取（腾讯财经 · 前复权 qfq），可先去「A股行情」页面查看已有数据',
);

/**
 * 日 K 数据源明示（v0.9.74 起主源换成 BaoStock）。
 * 主源 BaoStock（Node 原生 TCP，零 Python 依赖，qfq 口径与库内 100% 对拍）；
 * 腾讯 WAF 501 时已降为备用，TickFlow 免费层是最后兜底（限流、盘中不更新）。
 * 状态栏如实写「出处 + 当前是否降级」，让用户随时知道库里的 K 线是谁给的。
 */
const dailySourceLabel = computed(() => {
  const map: Record<string, string> = {
    baostock: '证券宝 BaoStock', tencent: '腾讯财经', sina: '新浪财经',
    tdx: '通达信', tickflow: 'TickFlow 免费备用',
  };
  const name = map[store.dbStatus.dailySource] ?? store.dbStatus.dailySource;
  return `${name} · ${store.dbStatus.adjust ?? 'qfq'} 复权`;
});
/** 主源熔断=降级（v0.9.74）：BaoStock 熔断时自动尝试腾讯→TickFlow，仍须显式警示 */
const dailyDegraded = computed(() => store.dbStatus.degraded);
const dailyBreakerLabel = computed(() =>
  store.dbStatus.dailyBreaker === 'half-open' ? '试探中' : '已熔断',
);
/** 兜底是否真的供了数 —— 不能只凭「主源熔断」就说拉不到，也不能掩盖对拍拒绝 */
const fallbackUsed = computed(() => store.dbStatus.fallbackUsed ?? 0);
const fallbackRejected = computed(() => store.dbStatus.fallbackRejected ?? 0);
const fallbackActive = computed(
  () => store.dbStatus.fallbackProvider === 'tickflow' && fallbackUsed.value > 0,
);
const fallbackNote = computed(() =>
  fallbackActive.value
    ? `主源异常，已由 TickFlow（前复权）兜底 ${fallbackUsed.value} 只；`
      + `重叠根对拍拒绝 ${fallbackRejected.value} 只（口径不一致整只跳过，历史未改动）。`
      + `免费层盘中不更新，仅收盘后补根。`
    : '',
);

/** 结果版本一行（v0.9.7 指纹缓存）：如实告诉用户「这排结果是基于哪天数据、什么时候算的」 */
const screenStamp = computed(() => {
  const m = store.screenMeta;
  if (!m) return null;
  const d = m.dataDate ? `${m.dataDate.slice(0, 10)} 数据` : '数据日期未知';
  const t = m.computedAt ? new Date(m.computedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
  return `${d} · 计算于 ${t}${m.cached ? ' · 缓存命中（未重算）' : ''}`;
});
/** 结果比库内数据旧（库里有更新日期，但结果不是基于它算的）→ 提示重算 */
const screenStale = computed(() => {
  const m = store.screenMeta;
  const barTo = store.dbStatus.barTo;
  return !!m && !!barTo && !!m.dataDate && m.dataDate < barTo;
});

/** 抓取进度百分比（拉取中才显示） */
const progressPct = computed(() => {
  const p = store.pullProgress;
  if (!p || p.phase !== 'fetch' || p.total <= 0) return 0;
  return Math.min(100, Math.round((p.done / p.total) * 100));
});

onMounted(async () => {
  void loadStrategyHealth(); // 不 await：健康度读缓存毫秒级，但绝不能挡住选股
  // v0.9.61：策略元信息（8 个 Tab 的名字/类型）+ 配置（哪些启用）都要先拿到；
  // 读失败也不挡选股，界面会退回「按已有桶展示」。
  void store.loadStrategies().catch(() => undefined);
  void store.loadConfig().catch(() => undefined);
  await store.refreshStatus();
  void store.loadHealth();
  await store.runScreener();
});

function doPull(force: boolean): void {
  if (force && !confirmFull.value) {
    confirmFull.value = true;
    return;
  }
  confirmFull.value = false;
  void store.pullHistory(force);
}

/** 补拉缺失标的（两段确认：先亮按钮再点一次才执行） */
function doFillMissing(): void {
  if (!confirmFill.value) {
    confirmFill.value = true;
    return;
  }
  confirmFill.value = false;
  void store.pullHistory(true, 'fill-missing');
}

/** v0.9.75：忽略断点，从清单第 0 只重跑（用户主动选择，不是默认行为） */
function doPullFresh(): void {
  if (!confirmFresh.value) {
    confirmFresh.value = true;
    return;
  }
  confirmFresh.value = false;
  const cp = store.pullCheckpoint;
  void store.pullHistory(cp?.mode === 'incremental' ? false : true, cp?.mode ?? undefined, false);
}

const confirmFresh = ref(false);
/** 上次中断进度（只在非拉取中显示，避免与实时进度条打架） */
const resumeHint = computed(() => {
  const cp = store.pullCheckpoint;
  if (!cp?.active || store.pulling) return '';
  const mode = cp.mode === 'full' ? '全量回填' : cp.mode === 'fill-missing' ? '补拉缺失标的' : '增量更新';
  const when = cp.updatedAt ? new Date(cp.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
  return `${mode}上次在 ${cp.done}/${cp.total} 只处中断（${when}）；再点同一按钮将从断点续拉，已处理的 ${cp.done} 只不会重复请求。`;
});
</script>

<template>
  <div>
    <!-- v0.9.70 任务4：安全标的 0 条 → 顶部红色横幅（后端算好，前端只显示，一字不改） -->
    <div
      v-if="emptyBanner"
      class="mb-4 rounded-xl border-2 border-red-500 bg-red-500/15 px-4 py-3 flex items-start gap-3"
    >
      <span class="shrink-0 text-lg leading-none text-red-400">⛔</span>
      <div class="min-w-0">
        <div class="text-sm font-bold text-red-300 leading-relaxed">{{ emptyBanner }}</div>
        <div class="mt-1 text-[10px] text-red-300/70">
          判定：共振池 {{ resonanceVisible.length }} 条中，同时满足「非高位追涨 + 市场顺风 + 非红灯策略」的安全标的为 0 条。
          门禁只做展示提示，不构成投资建议；绿灯也不等于能赚钱。
        </div>
      </div>
    </div>
    <!-- v0.9.27 策略健康度一句话结论：首页直达，不必自己找诊断页 -->
    <div
      v-if="health"
      class="mb-4 rounded-xl border px-4 py-2.5 flex items-center gap-3"
      :class="healthBorder"
    >
      <span class="text-xs font-bold text-gray-300 shrink-0">策略健康度</span>
      <span class="text-[11px] px-2 py-0.5 rounded border border-edge text-gray-300 shrink-0">
        {{ health.overall.verdictLabel }}
      </span>
      <span class="text-xs text-gray-200 truncate min-w-0">{{ health.overall.headline }}</span>
      <span class="text-[11px] text-gray-500 shrink-0 hidden lg:inline">
        已评估 {{ health.overall.assessedCount }}/{{ health.overall.totalChecks }} 项
      </span>
      <RouterLink
        to="/health"
        class="ml-auto shrink-0 text-[11px] px-2.5 py-1 rounded-lg border border-panel2 hover:bg-panel2 text-accent"
      >查看总览 →</RouterLink>
    </div>
    <div class="flex items-center justify-between mb-4">
      <div>
        <h1 class="text-xl font-bold">
          今日选股 · 策略分列榜单
          <span class="text-xs font-normal text-gray-500 ml-1">
            启用 {{ enabledCount }} 个策略 · 展示 {{ shownCount }} 只 · 共振 {{ resonanceVisible.length }} 只
          </span>
        </h1>
        <p class="text-xs text-gray-500 mt-0.5">
          <template v-if="screenStamp">结果基于 <b class="text-gray-300">{{ screenStamp }}</b></template>
          <template v-else>
            每个策略一个独立榜单，只放该策略自己选出的票（Top 10），按该策略自己的维度排序；
            跨策略分数不可比，也不再把不同逻辑混进同一个总分榜。
          </template>
          <!-- v0.9.44：口径排除了多少只要说出来，否则「今天怎么只选出 2 只」无法解释 -->
          <span v-if="store.screenMeta && store.screenMeta.filteredCount" class="text-warn">
            （已按口径排除 {{ store.screenMeta.filteredCount }} 只 ST / 退市整理标的）
          </span>
        </p>
      </div>
      <div class="flex items-center gap-2">
        <!-- 拉取范围：全量回填按所选范围重建，增量更新只续拉库内已有标的 -->
        <label class="flex items-center gap-1.5 text-xs text-gray-400" title="全量回填的目标标的数；范围越大越慢">
          范围
          <select
            :value="store.universe"
            :disabled="store.pulling || loading"
            @change="store.setUniverse(Number(($event.target as HTMLSelectElement).value))"
            class="bg-panel2 border border-panel2 rounded-lg px-2 py-1.5 text-xs text-gray-200 disabled:opacity-50"
          >
            <option v-for="o in UNIVERSE_OPTIONS" :key="o.value" :value="o.value">
              {{ o.label }}
            </option>
          </select>
        </label>
        <button
          @click="doPull(false)"
          :disabled="store.pulling || loading"
          class="px-3 py-1.5 rounded-lg border border-panel2 text-sm hover:bg-panel2 disabled:opacity-50"
          title="只续拉本地库已有标的的最新 K 线（快，不新增标的）"
        >
          {{ store.pulling ? '拉取中…' : '增量更新数据' }}
        </button>
        <button
          @click="doPull(true)"
          :disabled="store.pulling || loading"
          class="px-3 py-1.5 rounded-lg border text-sm disabled:opacity-50"
          :class="confirmFull ? 'border-bull text-bull' : 'border-panel2 hover:bg-panel2'"
          :title="fullTitle"
        >
          {{ confirmFull ? '确认全量回填 ' + universeLabel + '？' : '全量回填' }}
        </button>
        <button
          @click="store.runScreener(true)"
          :disabled="loading || store.pulling"
          class="px-3 py-1.5 rounded-lg bg-accent text-black text-sm font-medium disabled:opacity-50"
          :title="poolTitle"
        >
          {{ loading ? '计算中…' : '重新选股' }}
        </button>
        <!-- 选股范围切换（M4）：全市场 / 仅自选池 -->
        <button
          @click="toggleScope"
          :disabled="store.screening || store.pulling"
          class="px-3 py-1.5 rounded-lg border text-sm disabled:opacity-50"
          :class="
            store.screenScope === 'watchlist'
              ? 'border-accent text-accent bg-accent/10'
              : 'border-panel2 hover:bg-panel2 text-gray-300'
          "
          :title="
            store.screenScope === 'watchlist'
              ? '当前只对自选池选股。点一下改回「全市场」。'
              : '当前全市场选股。点一下改为「仅对自选池」选股。'
          "
        >
          {{ store.screenScope === 'watchlist' ? '仅扫自选池 ✓' : '全市场' }}
        </button>
        <button
          @click="store.detectPythonEnv()"
          :disabled="store.detecting || store.pulling"
          class="px-3 py-1.5 rounded-lg border border-panel2 text-sm hover:bg-panel2 disabled:opacity-50"
          title="旧版遗留实验项：检查本机是否装好 Python + baostock（默认拉取已走 Node 内置源，普通用户无需此项）"
        >
          {{ store.detecting ? '检测中…' : 'Python 环境（旧）' }}
        </button>
      </div>
    </div>

    <!-- 本地行情库状态 -->
    <div class="flex flex-wrap items-center gap-x-5 gap-y-1 mb-3 rounded-lg bg-panel2 px-3 py-2 text-xs text-gray-400">
      <span>本地行情库</span>
      <span>
        股票 <b class="text-gray-200">{{ store.dbStatus.stockCount }}</b> 只
        <span v-if="store.dbStatus.poolCount !== store.dbStatus.stockCount" class="text-warn">
          （有行情 {{ store.dbStatus.poolCount }} 只）
        </span>
      </span>
      <span>
        K线 <b class="text-gray-200">{{ store.dbStatus.barCount }}</b> 根
      </span>
      <span v-if="store.dbStatus.barFrom && store.dbStatus.barTo">
        区间 <b class="text-gray-200">{{ store.dbStatus.barFrom }}</b> ~
        <b class="text-gray-200">{{ store.dbStatus.barTo }}</b>
      </span>
      <span>
        更新 <b class="text-gray-200">{{ store.dbStatus.lastUpdate ? store.dbStatus.lastUpdate.slice(0, 10) : '—' }}</b>
      </span>
      <span title="选股只会跑这个范围内的标的">
        选股池上限 <b class="text-gray-200">{{ store.dbStatus.poolLimit || '不限' }}</b>
      </span>
      <span
        class="px-1.5 py-0.5 rounded"
        :class="isMock ? 'bg-warn/15 text-warn' : 'bg-bull/15 text-bull'"
        :title="
          isMock
            ? '未取到真实行情（当前为内置演示数据，仅供功能演示）'
            : `数据来自真实行情：${store.dbStatus.provider ?? '—'} · ${store.dbStatus.adjust ?? '—'} 复权`
        "
      >
        {{ isMock ? '演示数据' : '真实行情' }}
      </span>
      <!-- 日 K 数据源明示（v0.9.74）：主源 BaoStock qfq，故障时腾讯→TickFlow 兜底并明示 -->
      <span
        class="px-1.5 py-0.5 rounded"
        :class="dailyDegraded ? 'bg-warn/15 text-warn' : 'bg-panel1 text-gray-300'"
        :title="
          dailyDegraded
            ? fallbackActive
              ? `日 K 主源${dailySourceLabel}${dailyBreakerLabel}；${fallbackNote}`
              : `日 K 主源${dailySourceLabel}${dailyBreakerLabel}，本次兜底未供数。库内已有数据仍可正常选股。`
            : `日 K 线来自 ${dailySourceLabel}（锁死主源 · 故障时自动尝试同口径兜底并明示）`
        "
      >
        日K源 {{ dailySourceLabel }}{{ dailyDegraded ? ` · ${dailyBreakerLabel}` : '' }}{{ fallbackActive ? ' · 兜底中' : '' }}
      </span>
      <span v-if="store.pullMessage" class="text-accent">{{ store.pullMessage }}</span>
    </div>

    <!-- 日 K 源降级警示条（v0.9.74）：主源熔断时出现；有兜底必须说清兜底与对拍拦截 -->
    <div
      v-if="dailyDegraded"
      class="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn"
    >
      <b>日 K 主源{{ dailyBreakerLabel }}</b>：{{ dailySourceLabel }} 当前不可用。
      <template v-if="fallbackActive">
        {{ fallbackNote }}库内历史未被覆盖；主源恢复后点「增量更新数据」继续常规拉取。
      </template>
      <template v-else>
        本次未取得同口径备用源数据，库中已有数据仍可正常选股/回测；待源恢复后点「增量更新数据」补齐。
      </template>
      <span class="text-warn/80">
        （备用源仅追加通过重叠根对拍的新根；免费层盘中不更新，不构成投资建议）
      </span>
    </div>

    <!-- 数据健康（v0.9.2）：覆盖不全时提示补拉——历史上残缺名单曾静默删掉 ~1100 只 -->
    <div
      v-if="healthLow && store.health"
      class="mb-3 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-xs flex items-center justify-between gap-3"
    >
      <span v-if="healthUnknown" class="text-warn">
        ⚠️ 数据覆盖度未知：本地
        <b>{{ store.health.stocksCount }}</b> 只，但从未对照过全市场名单校验——历史名单可能残缺（曾静默漏 ~1100 只），涨停池与选股可能漏股。建议补拉校验并补齐（只拉缺的，几分钟）。
      </span>
      <span v-else class="text-warn">
        ⚠️ 数据覆盖不全：本地
        <b>{{ store.health.stocksCount }}</b> / 全市场
        <b>{{ store.health.universeSize }}</b> 只（缺 {{ missingCount }}），
        涨停池与选股可能漏股。建议补拉缺失标的（只拉缺的，几分钟）。
      </span>
      <button
        @click="doFillMissing"
        :disabled="store.pulling || loading"
        class="shrink-0 px-3 py-1.5 rounded-lg border text-xs disabled:opacity-50"
        :class="confirmFill ? 'border-warn text-warn font-medium' : 'border-warn/50 text-warn hover:bg-warn/10'"
      >
        {{ confirmFill ? '确认开始补拉？' : '补拉缺失标的' }}
      </button>
    </div>

    <!-- v0.9.75 断点提示：中断后明确告诉用户从哪只续，以及怎么从头重来 -->
    <div
      v-if="resumeHint"
      class="mb-3 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2 text-xs flex items-center justify-between gap-3"
    >
      <span class="text-accent">⏸️ {{ resumeHint }}</span>
      <button
        @click="doPullFresh"
        :disabled="loading"
        class="shrink-0 px-3 py-1.5 rounded-lg border text-xs disabled:opacity-50"
        :class="confirmFresh ? 'border-warn text-warn font-medium' : 'border-accent/40 text-accent hover:bg-accent/10'"
      >
        {{ confirmFresh ? '确认从头重跑？' : '从头开始' }}
      </button>
    </div>

    <!-- 抓取进度：baostock 逐只回填很慢，没有进度条用户会以为点了没反应 -->
    <div v-if="store.pulling" class="mb-3 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2">
      <div class="flex items-center justify-between text-xs text-accent">
        <span>
          正在拉取
          <template v-if="store.pullProgress?.phase === 'fetch'">
            · {{ store.pullProgress.done }}/{{ store.pullProgress.total }} 只（{{ progressPct }}%）
            · 已写入 {{ store.pullProgress.bars }} 根
          </template>
          <template v-else>· 正在准备目标清单…</template>
        </span>
        <span class="text-gray-500">{{ progressHint }}</span>
      </div>
      <div class="mt-1.5 h-1.5 rounded-full bg-panel overflow-hidden">
        <div
          class="h-full bg-accent transition-all duration-300"
          :style="{ width: `${progressPct}%` }"
        ></div>
      </div>
    </div>

    <!-- Python 环境探测明细（点「检测环境」后展开） -->
    <div
      v-if="store.pyDetect"
      class="mb-3 rounded-lg border px-3 py-2 text-xs"
      :class="store.pyDetect.found ? 'border-bull/40 bg-bull/5' : 'border-warn/40 bg-warn/5'"
    >
      <div v-if="store.pyDetect.found" class="text-bull">
        ✅ 已找到可用的 Python / baostock 解释器（旧实验路径，默认拉取不走这里）：
        <code class="text-gray-200">{{ store.pyDetect.found }}</code>
      </div>
      <div v-else class="text-warn">
        ⚠️ 未找到带 baostock 的 Python 解释器。请在装有 baostock 的环境执行
        <code class="text-gray-200">pip install baostock</code>；若已装好仍检测不到，
        可设置环境变量 <code class="text-gray-200">QUANTPILOT_PYTHON</code> 指向该 python.exe
        后重启应用。
      </div>
      <details class="mt-1.5 text-gray-500">
        <summary class="cursor-pointer select-none">
          已生成 {{ store.pyDetect.candidates.length }} 个候选 / 已尝试
          {{ store.pyDetect.tried.length }} 个
        </summary>
        <div class="mt-1 space-y-0.5 font-mono text-[11px] break-all">
          <div
            v-for="c in store.pyDetect.candidates"
            :key="c"
            :class="c === store.pyDetect.found ? 'text-bull' : ''"
          >
            {{ c === store.pyDetect.found ? '▶ ' : '· ' }}{{ c }}
          </div>
        </div>
      </details>
    </div>

    <!-- 结果比库内数据旧：只提示，不抢着自动重算（v0.9.7 主子定的规矩） -->
    <div
      v-if="screenStale"
      class="mb-3 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-xs flex items-center justify-between gap-3"
    >
      <span class="text-warn">
        库内数据已更新到 <b>{{ store.dbStatus.barTo }}</b>，但当前结果基于
        <b>{{ store.screenMeta?.dataDate }}</b> —— 这排结果里没有新数据。
      </span>
      <button
        @click="store.runScreener(true)"
        :disabled="loading || store.pulling"
        class="shrink-0 px-3 py-1.5 rounded-lg border text-xs hover:bg-warn/10"
        :class="loading ? 'border-panel2 text-gray-500' : 'border-warn/50 text-warn font-medium'"
      >
        {{ loading ? '重算中…' : '用新数据重算' }}
      </button>
    </div>

    <div v-if="store.screening || store.pulling" class="text-gray-500 py-20 text-center">正在运行策略引擎…</div>
    <div v-else-if="!store.screenMeta" class="text-gray-500 py-20 text-center">
      还没有选股结果，点「重新选股」跑一次；或先「增量更新数据」把行情拉下来。
    </div>
    <div v-else>
      <!-- ① 多策略共振池（置顶）：同一天被 ≥2 个不同策略选中 -->
      <!-- 始终渲染：0 条共振也要说出来，否则用户会以为功能没做 -->
      <section
        v-if="tabList.length"
        class="mb-4 rounded-xl border overflow-hidden"
        :class="resonanceHomeCount ? 'border-accent/40 bg-accent/5' : 'border-edge bg-panel2/30'"
      >
        <div class="flex items-center gap-2 flex-wrap px-3 py-2 border-b border-accent/20">
          <span class="text-xs font-bold text-accent">多策略共振池</span>
          <span class="num text-[10px] px-1.5 py-0.5 rounded bg-accent/20 text-accent">
            默认首页 {{ resonanceHomeCount }} 只
          </span>
          <span v-if="resonanceHidden.length" class="num text-[10px] px-1.5 py-0.5 rounded bg-bear/15 text-bear">
            隐藏 {{ resonanceHidden.length }} 只
          </span>
          <span class="text-[11px] text-gray-400">
            同一交易日被 <b class="text-gray-200">两个及以上不同因子维度</b>同时选中（量价 / 情绪 / 基本面）——
            同维度多策略只算 1 维，杜绝「同源伪共振」；仅说明多套独立逻辑给出同向结论，不构成买入建议
          </span>
          <span v-if="pseudoDropped > 0" class="text-[11px] text-orange-400">
            （已剔除 {{ pseudoDropped }} 条同源伪共振）
          </span>
          <span v-if="resonanceRisk?.demotedCount" class="text-[11px] text-bear">
            （{{ resonanceRisk.demotedCount }} 条已被风控降级，仅进观察区、不进前 5 名）
          </span>
        </div>
        <!-- v0.9.68：每日一句宏观归因，0 条共振也必须解释「为什么空」，不是空白 -->
        <div
          v-if="attribution"
          class="px-3 py-2 border-b border-edge/40 bg-panel1/40 text-left"
        >
          <div class="flex items-start gap-2 flex-wrap">
            <span class="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-accent/15 text-accent num">宏观归因</span>
            <span class="text-[11px] text-gray-200 leading-relaxed flex-1 min-w-[240px]">{{ attribution.text }}</span>
          </div>
          <div class="mt-1 text-[10px] text-gray-500 num">{{ attribution.evidence }}</div>
        </div>
        <!-- v0.9.69：共振池紧急风险提示（后端算好，前端只照抄；红灯/逆风一律强制降级） -->
        <div
          v-if="resonanceRisk?.warning"
          class="px-3 py-2 border-b border-amber-400/40 bg-amber-400/10 text-left"
        >
          <div class="flex items-start gap-2">
            <span class="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-amber-400/25 text-amber-200 num">
              ⚠ 共振风险
            </span>
            <div class="min-w-0">
              <div class="text-[12px] font-bold text-amber-200 leading-relaxed">
                {{ resonanceRisk.warning }}
              </div>
              <div class="mt-1 text-[10px] text-amber-200/70 num">{{ resonanceRisk.basis }}</div>
              <div class="mt-1 text-[10px] text-amber-200/50">{{ resonanceRisk.disclaimer }}</div>
            </div>
          </div>
        </div>
        <div
          v-if="resonanceVisible.length === 0"
          class="px-3 py-4 text-center text-[11px] text-gray-500"
        >
          <div>
            本次没有股票被「两个及以上不同因子维度」同时选中 —— 这不是故障。
          </div>
          <div v-if="resonanceHomeCount === 0 && resonanceHidden.length > 0" class="mt-1 text-bear leading-relaxed">
            有 {{ resonanceHidden.length }} 条共振，但全部被风控从默认首页拦下（高位追涨 / 偏空右侧票 / 红灯策略 / 逆风环境）—— 见下方「已从默认首页隐藏」区，禁止推荐交易。
          </div>
          <div v-if="attribution" class="mt-1 text-amber-300/90 leading-relaxed">
            {{ attribution.advice }}
          </div>
          <div v-else class="mt-1 text-gray-600">
            共振少说明各维度的判断分歧大，本身也是一个信息。
          </div>
          <div v-if="attribution" class="mt-1 text-[10px] text-gray-600">
            {{ attribution.disclaimer }}
          </div>
        </div>
        <table v-else class="w-full text-[12px] border-collapse">
          <thead>
            <tr class="bg-panel2/50 text-gray-500 text-[11px]">
              <th class="w-9 px-2 py-1.5 text-right font-normal">#</th>
              <th class="px-2 py-1.5 text-left font-normal w-[92px]">代码</th>
              <th class="px-2 py-1.5 text-left font-normal w-[120px]">名称</th>
              <th class="px-2 py-1.5 text-left font-normal">被哪些策略同时选中</th>
              <th class="px-2 py-1.5 text-left font-normal w-[132px]">共振维度</th>
              <th class="px-2 py-1.5 text-right font-normal w-[56px]">维度数</th>
              <th class="px-2 py-1.5 text-right font-normal w-[86px]">现价</th>
              <th class="px-2 py-1.5 text-right font-normal w-[86px]">日期</th>
            </tr>
          </thead>
          <tbody>
            <template
              v-for="(row, ri) in resonanceRows"
              :key="row.kind === 'divider' ? `divider-${ri}` : `${row.entry?.code}-${row.entry?.date}`"
            >
              <tr v-if="row.kind === 'divider'">
                <td colspan="8" class="px-2 py-1.5 bg-bear/10 text-[11px] text-bear font-semibold">
                  {{ row.label }}
                </td>
              </tr>
              <tr
                v-else
                class="border-t border-edge/50 hover:bg-panel2/40 transition-colors"
                :class="row.demoted ? 'opacity-70' : ''"
              >
                <td class="px-2 py-1 text-right text-gray-600 num">{{ row.index }}</td>
                <td class="px-2 py-1 font-mono text-gray-400 whitespace-nowrap">{{ row.entry?.code }}</td>
                <td class="px-2 py-1 whitespace-nowrap">
                  <RouterLink :to="`/stock/${row.entry?.code}`" class="text-gray-100 font-medium hover:text-accent">
                    {{ row.entry?.name || '—' }}
                  </RouterLink>
                  <span
                    v-if="row.entry?.crossFamily"
                    class="ml-1 text-[9px] px-1 rounded bg-purple-400/15 text-purple-300 align-middle"
                    title="趋势类与反转类各有一个策略同时选中 —— 两套逻辑互不相关，交集更值得看"
                    >跨族</span
                  >
                </td>
                <td class="px-2 py-1">
                  <span class="text-gray-300">被</span>
                  <span
                    v-for="h in (row.entry?.strategies ?? [])"
                    :key="h.strategyId"
                    class="mx-1 px-1.5 py-0.5 rounded bg-panel1 text-[11px]"
                    :class="gateOfId(h.strategyId).highRisk ? 'text-bear border border-bear/50' : 'text-gray-200'"
                    :title="`${h.name}（${h.group ? FACTOR_GROUP_LABELS[h.group as FactorGroup] : '未分组'}）给它 ${h.score} 分（该策略专属口径）；同组多策略只算 1 个维度${gateOfId(h.strategyId).highRisk ? '；该策略历史检验亮红灯，已一票否决其优先展示资格' : ''}`"
                  >{{ h.name }}<span v-if="gateOfId(h.strategyId).highRisk" class="text-bear">·红灯</span><span class="text-gray-500 num"> {{ h.score }}</span></span>
                  <span class="text-gray-300">同时选中</span>
                  <span v-if="row.entry?.hideReason" class="block mt-0.5 text-[9px] text-bear">
                    {{ row.entry.hideReason }}
                  </span>
                  <span v-else-if="row.entry?.riskReasons?.length" class="block mt-0.5 text-[9px] text-bear/70">
                    {{ row.entry.riskReasons.join('；') }}
                  </span>
                </td>
                <td class="px-2 py-1">
                  <span
                    v-for="(label, gi) in (row.entry?.dimensionLabels ?? [])"
                    :key="gi"
                    class="mr-1 px-1.5 py-0.5 rounded text-[10px] border"
                    :class="groupBadgeClass(row.entry?.factorGroups?.[gi])"
                  >{{ label }}</span>
                  <span v-if="!row.entry?.dimensionLabels?.length" class="text-gray-600">—</span>
                  <!-- v0.9.70：高位追涨灰标（BIAS≥15% 或 20日涨幅≥35%），提醒这不是底部左侧共振 -->
                  <span
                    v-if="row.entry?.highChase"
                    class="ml-1 text-[9px] px-1 rounded border border-bear/50 bg-bear/10 text-bear align-middle"
                    :title="row.entry?.highChaseText ?? ''"
                    >【高位追涨】</span
                  >
                  <span
                    v-else-if="row.entry?.rightSideHigh"
                    class="ml-1 text-[9px] px-1 rounded border border-gray-500/50 bg-gray-500/15 text-gray-400 align-middle"
                    :title="row.entry?.rightSideText ?? ''"
                    >【右侧高危】</span
                  >
                </td>
                <td class="px-2 py-1 text-right num font-semibold text-accent">
                  {{ row.entry?.dimensions ?? row.entry?.strategies.length }}
                </td>
                <td class="px-2 py-1 text-right num text-bull whitespace-nowrap">
                  ¥{{ (row.entry?.price ?? 0).toFixed(2) }}
                </td>
                <td class="px-2 py-1 text-right text-gray-600 num whitespace-nowrap">{{ row.entry?.date }}</td>
              </tr>
            </template>
          </tbody>
        </table>
      </section>

      <!-- ② 门禁总览：只在真的有红灯时出现 -->
      <div
        v-if="redTabs.length"
        class="mb-3 rounded-xl border border-bear/40 bg-bear/5 px-3 py-2 text-[11px] leading-relaxed"
      >
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-xs font-bold text-bear">信号门禁：{{ redTabs.length }} 个策略历史检验亮红灯</span>
          <span class="text-gray-400">{{ redTabs.map((t) => t.name).join(' / ') }}</span>
          <RouterLink to="/health" class="ml-auto text-accent hover:underline shrink-0">查看检验依据 →</RouterLink>
        </div>
        <div v-if="blockedTabs.length" class="mt-1 text-bear/90">
          <b>{{ blockedTabs.length }} 个策略同时「市场状态不适配」</b>（{{ blockedTabs.map((t) => t.name).join(' / ') }}）：
          其候选已打「高风险 / 不建议实盘」水印，并已剥夺优先权：仅展示、禁止推荐交易（共振池降级、榜单折叠观察区）。
        </div>
        <div v-else class="mt-1 text-gray-500">
          红灯已一票否决：已剥夺优先权，仅展示，禁止推荐交易（共振池前 5 名与默认榜单均已排除）。
        </div>
      </div>

      <!-- ③ 策略 Tab：8 个（含未启用的，如实标注） -->
      <div class="flex items-center gap-1 mb-2 flex-wrap">
        <button
          v-for="t in tabList"
          :key="t.id"
          type="button"
          class="px-2.5 py-1.5 rounded-lg border text-xs transition-colors flex items-center gap-1.5"
          :class="
            currentTab?.id === t.id
              ? gateOf(t).blocked
                ? 'border-bear/70 bg-bear/10 text-bear'
                : gateOf(t).highRisk
                  ? 'border-bear/50 bg-bear/5 text-bear/90'
                  : 'border-accent/60 bg-accent/10 text-accent'
              : 'border-edge text-gray-400 hover:bg-panel2'
          "
          :title="t.enabled ? `${t.name}：本策略专属口径，跨 Tab 分数不可比` : `${t.name}：当前未启用`"
          @click="pickTab(t.id)"
        >
          <span class="font-medium">{{ t.name }}</span>
          <span
            class="num px-1 rounded text-[10px]"
            :class="t.enabled ? 'bg-panel1/80' : 'bg-panel1/40 text-gray-600'"
          >
            {{ t.enabled ? t.signals.length : '未启用' }}
          </span>
          <span
            v-if="gateOf(t).blocked"
            class="text-[9px] px-1 rounded bg-bear/25 text-bear border border-bear/50"
            >水印</span
          >
          <span
            v-else-if="gateOf(t).highRisk"
            class="text-[9px] px-1 rounded bg-bear/15 text-bear border border-bear/40"
            >红灯</span
          >
        </button>
        <span v-if="gateNote" class="text-[10px] text-gray-600">{{ gateNote }}</span>
      </div>

      <!-- ④ 当前策略头：名字 + 健康度 + 口径 + 计数 + 视图 -->
      <div v-if="currentTab" class="flex items-start justify-between gap-3 mb-2">
        <div class="min-w-0">
          <h2 class="text-sm font-bold text-gray-100 flex items-center gap-2 flex-wrap">
            {{ currentTab.name }}
            <span class="text-[10px] font-normal px-1.5 py-0.5 rounded border" :class="statusClass(currentGate)">
              {{ statusText(currentGate) }}
            </span>
            <span class="text-[10px] font-normal px-1.5 py-0.5 rounded bg-panel2 text-gray-400">
              {{ scoreLabel }}
            </span>
          </h2>
          <p class="text-[11px] text-gray-500 mt-1">{{ currentProfile?.method }}</p>
          <p class="text-[10px] text-gray-600 mt-0.5">{{ regimeText }}</p>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <span class="text-[11px] text-gray-500">
            展示 <b class="text-gray-300">{{ currentTab.signals.length }}</b>
            <template v-if="currentTab.total > currentTab.signals.length">
              / 候选 {{ currentTab.total }}
            </template> 只
            <span v-if="hiddenCount > 0" class="text-warn">（另有 {{ hiddenCount }} 只未展示）</span>
          </span>
          <div class="flex items-center gap-0.5 rounded-lg border border-edge p-0.5">
            <button
              type="button"
              class="px-2.5 py-1 rounded-md text-[11px] transition-colors"
              :class="viewMode === 'table' ? 'bg-panel2 text-accent' : 'text-gray-500 hover:text-gray-300'"
              @click="setView('table')"
            >
              紧凑表格
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded-md text-[11px] transition-colors"
              :class="viewMode === 'card' ? 'bg-panel2 text-accent' : 'text-gray-500 hover:text-gray-300'"
              @click="setView('card')"
            >
              卡片详情
            </button>
          </div>
        </div>
      </div>

      <!-- ⑤ 本策略红灯横幅：贴在榜单头上，不需要用户自己去健康度页找 -->
      <div
        v-if="currentTab && currentGate?.highRisk"
        class="mb-2 rounded-lg border border-bear/40 bg-bear/5 px-3 py-2 text-[11px] leading-relaxed"
      >
        <div class="text-bear">
          <b>本策略历史检验已亮红灯</b>：下列候选<strong>全部</strong>按高风险处理，仅作研究观察，不构成买入建议。
          {{ healthOf(currentTab.id)?.reason }}
        </div>
        <div v-if="currentGate.unsuitable" class="mt-1 text-bear/90">
          ⚠ 且当前市场为「{{ regime?.state }}」，与本策略逻辑不适配：已打
          <b>「{{ currentGate.watermark }}」</b>强制水印，并<b>剥夺优先权</b>：仅展示、禁止推荐交易（共振池降级、榜单折叠观察区）。
        </div>
        <div v-else class="mt-1 text-gray-500">
          已剥夺优先权，仅展示，禁止推荐交易（默认视图折叠为高危观察区，共振池不进前 5 名）。
        </div>
      </div>
      <!-- 仅市场不适配（策略本身未见红灯）：只提示，不降级 -->
      <div
        v-else-if="currentTab && currentGate?.unsuitable"
        class="mb-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300/90 leading-relaxed"
      >
        当前市场为「{{ regime?.state }}」，与这类逻辑不完全适配 —— {{ currentGate.reason }}
      </div>

      <!-- ⑥ 未启用 -->
      <div
        v-if="currentTab && !currentTab.enabled"
        class="rounded-xl border border-edge bg-panel2/30 px-4 py-10 text-center text-xs text-gray-500"
      >
        本策略当前<strong>未启用</strong>：去「策略配置」打开后才会产生信号。
        <span class="block mt-1 text-[11px] text-gray-600">
          （未启用的策略不参与选股，所以这里不是「0 信号」，而是「没在跑」。）
        </span>
      </div>

      <!-- ⑦ 0 信号：必须说清是「今天没命中」，不是「系统坏了」 -->
      <div
        v-else-if="currentTab && currentTab.total === 0"
        class="rounded-xl border border-edge bg-panel2/30 px-4 py-10 text-center"
      >
        <div class="text-2xl font-bold text-gray-500">0 信号</div>
        <div class="text-xs text-gray-500 mt-2">
          「{{ currentTab.name }}」在本次数据的 {{ store.dbStatus.poolCount || '—' }} 只标的里没有命中。
        </div>
        <div class="text-[11px] text-gray-600 mt-1">
          这是「今天没有符合该策略条件的票」，不是故障；本榜单不会为了凑数放宽条件。
        </div>
      </div>

      <!-- ⑧ 紧凑表格：列 = 该策略自己的维度（不同 Tab 列不同） -->
      <!-- v0.9.70：红灯策略 / 偏空下的右侧趋势策略默认折叠为「高危观察区」，不铺在默认视图 -->
      <component
        :is="tabFolded ? 'details' : 'div'"
        v-else-if="currentTab && viewMode === 'table'"
        class="rounded-xl border overflow-hidden"
        :class="tabFolded ? 'border-bear/40 bg-bear/5' : 'border-edge'"
      >
        <summary
          v-if="tabFolded"
          class="cursor-pointer px-3 py-2 text-[11px] text-bear font-semibold"
        >
          ⚠ 高危观察区（{{ tabFoldReason }} · 已剥夺优先权 · 禁止推荐交易）—— 点击展开 {{ currentTab.signals.length }} 只
        </summary>
        <table class="w-full text-[12px] border-collapse">
          <thead>
            <tr class="bg-panel2/70 text-gray-500 text-[11px]">
              <th class="w-9 px-2 py-1.5 text-right font-normal">#</th>
              <th class="px-2 py-1.5 text-left font-normal w-[92px]">代码</th>
              <th class="px-2 py-1.5 text-left font-normal w-[132px]">名称</th>
              <th class="px-2 py-1.5 text-left font-normal w-[132px]">{{ scoreLabel }}</th>
              <th
                v-for="d in dims"
                :key="d.key"
                class="px-2 py-1.5 text-right font-normal"
                :style="{ minWidth: '64px' }"
                :title="`权重 ${Math.round(d.weight * 100)}%（本策略专属维度）`"
              >
                {{ d.label }}
              </th>
              <th class="px-2 py-1.5 text-right font-normal w-[78px]">现价</th>
              <th class="px-2 py-1.5 text-left font-normal">触发理由</th>
              <th class="px-2 py-1.5 text-right font-normal w-[86px]">日期</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(s, i) in currentTab.signals"
              :key="s.code + s.date"
              class="border-t border-edge/60 hover:bg-panel2/50 transition-colors"
              :class="currentGate?.blocked ? 'opacity-70' : ''"
            >
              <td class="px-2 py-1 text-right text-gray-600 num">{{ i + 1 }}</td>
              <td class="px-2 py-1 font-mono text-gray-400 whitespace-nowrap">{{ s.code }}</td>
              <td class="px-2 py-1 whitespace-nowrap">
                <RouterLink
                  :to="`/stock/${s.code}`"
                  class="text-gray-100 font-medium hover:text-accent"
                  :title="s.name"
                >
                  {{ s.name || '—' }}
                </RouterLink>
                <span
                  v-if="hitsOf(s)"
                  class="ml-1 text-[9px] px-1 rounded bg-accent/15 text-accent align-middle"
                  :title="String(s.extra?.strategyIds ?? '')"
                >
                  另被 {{ hitsOf(s) - 1 }} 策略选中
                </span>
                <span
                  v-if="currentGate?.blocked"
                  class="ml-1 text-[9px] px-1 rounded bg-bear/20 text-bear align-middle"
                  :title="currentGate?.reason"
                  >{{ currentGate?.watermark }}</span
                >
                <span
                  v-else-if="currentGate?.highRisk"
                  class="ml-1 text-[9px] px-1 rounded bg-bear/15 text-bear align-middle"
                  title="本策略历史检验亮红灯，按高风险处理"
                  >高风险</span
                >
              </td>
              <td class="px-2 py-1">
                <div class="flex items-center gap-1.5">
                  <span class="num font-semibold text-accent text-right w-7 shrink-0">
                    {{ strategyScoreOf(s) }}
                  </span>
                  <span class="h-1.5 flex-1 min-w-[36px] rounded-full bg-panel2 overflow-hidden">
                    <span
                      class="block h-full rounded-full"
                      :class="currentGate?.blocked ? 'bg-bear/70' : 'bg-accent'"
                      :style="{ width: `${Math.max(6, Math.round((strategyScoreOf(s) / maxScore) * 100))}%` }"
                    />
                  </span>
                </div>
              </td>
              <td
                v-for="d in dims"
                :key="d.key"
                class="px-2 py-1 text-right num text-gray-300"
                :title="fTip(s, d.key)"
              >
                {{ fScore(s, d.key) ?? '—' }}
              </td>
              <td class="px-2 py-1 text-right num text-bull whitespace-nowrap">
                ¥{{ s.price.toFixed(2) }}
              </td>
              <td class="px-2 py-1 text-gray-500">
                <span class="block truncate max-w-[380px]" :title="s.reason">{{ s.reason }}</span>
              </td>
              <td class="px-2 py-1 text-right text-gray-600 num whitespace-nowrap">{{ s.date }}</td>
            </tr>
          </tbody>
        </table>
      </component>

      <!-- ⑨ 卡片详情：雷达维度随策略变化，红灯/水印跟随门禁（v0.9.70 偏空趋势类同样折叠） -->
      <component
        :is="tabFolded ? 'details' : 'div'"
        v-else-if="currentTab"
        class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-3"
        :class="tabFolded ? 'rounded-xl border border-bear/40 bg-bear/5 p-3' : ''"
      >
        <summary
          v-if="tabFolded"
          class="col-span-full cursor-pointer text-[11px] text-bear font-semibold"
        >
          ⚠ 高危观察区（{{ tabFoldReason }} · 已剥夺优先权 · 禁止推荐交易）—— 点击展开 {{ currentTab.signals.length }} 只
        </summary>
        <StockCard
          v-for="(s, i) in currentTab.signals"
          :key="s.code + s.date"
          :signal="s"
          :rank="i + 1"
          :high-risk="currentGate?.highRisk"
          :blocked="currentGate?.blocked"
          :watermark="currentGate?.watermark"
        />
      </component>
    </div>
  </div>
</template>
