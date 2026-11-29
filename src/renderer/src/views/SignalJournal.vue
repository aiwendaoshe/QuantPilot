<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import { quantApi } from '../api/quantApi';
import type {
  JournalClearResult,
  JournalSourceFilter,
  ReviewRow,
  SignalJournalReview,
  SnapshotResult,
  TrackVerdict,
  AutoFreezeStatus,
  AttributionDimension,
  AttributionResult,
  RollingPoint,
  WindowSensitivity,
  WindowConsistency,
  JournalExportResult,
  BackfillResult,
  WindowProgress,
  ConfigComparison,
  ConfigComparisonResult,
  ConfigConsistency,
  VintageCohort,
} from '@shared/types/signalJournal';

const result = ref<SignalJournalReview | null>(null);
const loading = ref(false);
const errorMsg = ref('');
const actionMsg = ref('');
const actionOk = ref(true);
const busy = ref<'live' | 'replay' | 'backfill' | 'compare' | 'clear' | 'sensitivity' | 'csv' | 'wincsv' | ''>('');
const clearArmed = ref(false);

// v0.9.29 收盘自动冻结状态（只读内存态 + 定时任务配置）
const autoFreeze = ref<AutoFreezeStatus | null>(null);
const autoFreezeError = ref('');
async function loadAutoFreeze(): Promise<void> {
  try {
    autoFreeze.value = await quantApi().invoke('journal:autoFreezeStatus');
  } catch (e) {
    // 状态读取失败不阻断记分卡主流程，仅在状态条上如实提示
    autoFreeze.value = null;
    autoFreezeError.value = e instanceof Error ? e.message : String(e);
  }
}

// v0.9.29 分组归因：三维度切换，默认按策略
const attributionTab = ref<AttributionDimension>('strategy');
const ATTRIBUTION_TABS: { key: AttributionDimension; label: string }[] = [
  { key: 'strategy', label: '按策略' },
  { key: 'scoreBand', label: '按评分区间' },
  { key: 'source', label: '按来源' },
];
const currentAttribution = computed<AttributionResult | null>(
  () => result.value?.attribution.dimensions.find((d) => d.dimension === attributionTab.value) ?? null,
);

// v0.9.30 按时间的批次表现：图 / 表只显示最近 24 个基准日，避免长期积累后 x 轴挤爆
const rollingPoints = computed<RollingPoint[]>(() => result.value?.rolling.points.slice(-24) ?? []);

const horizon = ref(20);
const sourceFilter = ref<JournalSourceFilter>('all');
const from = ref('');
const to = ref('');
const stepDays = ref(15);
const maxPoints = ref(8);
const topN = ref(30);

function showAction(text: string, ok: boolean): void {
  actionMsg.value = text;
  actionOk.value = ok;
}

async function refresh(): Promise<void> {
  loading.value = true;
  errorMsg.value = '';
  try {
    result.value = await quantApi().invoke('journal:review', {
      horizon: horizon.value,
      source: sourceFilter.value,
    });
    await nextTick();
    renderChart();
    renderRollingChart();
    // 自动冻结状态与记分卡一起刷新（冻结/重放/清空后状态可能变化）
    void loadAutoFreeze();
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

async function doLive(): Promise<void> {
  busy.value = 'live';
  actionMsg.value = '';
  try {
    const r: SnapshotResult = await quantApi().invoke('journal:snapshotLive', { topN: topN.value });
    showAction(r.message, r.ok);
    if (r.ok) await refresh();
  } catch (e) {
    showAction(`冻结失败：${String(e)}`, false);
  } finally {
    busy.value = '';
  }
}

async function doReplay(): Promise<void> {
  busy.value = 'replay';
  actionMsg.value = '';
  try {
    const r: SnapshotResult = await quantApi().invoke('journal:replay', {
      ...(from.value ? { from: from.value } : {}),
      ...(to.value ? { to: to.value } : {}),
      stepDays: stepDays.value,
      maxPoints: maxPoints.value,
      topN: topN.value,
      horizon: horizon.value,
    });
    showAction(r.message, r.ok);
    if (r.ok) await refresh();
  } catch (e) {
    showAction(`历史重放失败：${String(e)}`, false);
  } finally {
    busy.value = '';
  }
}

// ---- v0.9.33 一键回补最近 N 个交易日（显式「诊断入口」，产物恒为 replay）----
// 与「冻结当前选股信号(live)」分开：这里补的是历史回放诊断样本，
// 不是软件当时真的推荐过。UI 用醒目警示把「不能当真实业绩」写在最前面。
const backfillDays = ref(5);
const backfill = ref<BackfillResult | null>(null);
const backfillMsg = ref('');
const backfillOk = ref(true);
const backfillPerAsOfText = computed(() =>
  backfill.value
    ? backfill.value.perAsOf.map((x) => `${x.asOf}: ${x.written} 条`).join('、')
    : '',
);

async function doBackfill(): Promise<void> {
  busy.value = 'backfill';
  backfillMsg.value = '';
  try {
    const r: BackfillResult = await quantApi().invoke('journal:backfillRecent', {
      days: backfillDays.value,
      topN: topN.value,
    });
    backfill.value = r;
    backfillMsg.value = r.message;
    backfillOk.value = r.ok;
    if (r.ok) await refresh();
  } catch (e) {
    backfillMsg.value = `回补失败：${String(e)}`;
    backfillOk.value = false;
  } finally {
    busy.value = '';
  }
}

// ---- v0.9.34 配置快照对比（同一批历史日 × 三组预设配置，非配置推荐、纯内存不落库）----
// 与「回补 / 重放」不同：这里**不写任何 signal_journal 记录**，只在后台线程里
// 对同一批历史日各回放三组系统预设配置，观察「换配置结论会不会变」。
// 用户没有参数旋钮 —— 三组配置由服务层硬编码，UI 只给「跑一次」。
const compare = ref<ConfigComparison | null>(null);
const compareMsg = ref('');
const compareOk = ref(true);
const CONFIG_CONSISTENCY_BADGE: Record<ConfigConsistency, string> = {
  insufficient: 'border-gray-500/40 bg-gray-500/10 text-gray-300',
  drifting: 'border-amber-500/45 bg-amber-500/10 text-amber-300',
  consistent: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
};

async function doCompare(): Promise<void> {
  busy.value = 'compare';
  compareMsg.value = '';
  try {
    const r: ConfigComparisonResult = await quantApi().invoke('journal:compareConfigs', {
      ...(from.value ? { from: from.value } : {}),
      ...(to.value ? { to: to.value } : {}),
      stepDays: stepDays.value,
      maxPoints: Math.min(maxPoints.value, 8),
      topN: topN.value,
      horizon: horizon.value,
    });
    compare.value = r.comparison;
    if (!r.ok) {
      compareMsg.value = `配置对比失败：${r.error ?? '未知原因'}（未写入任何记录）`;
      compareOk.value = false;
    } else {
      compareOk.value = true;
    }
  } catch (e) {
    compareMsg.value = `配置对比失败：${String(e)}`;
    compareOk.value = false;
  } finally {
    busy.value = '';
  }
}

// 冻结批次口径体检：把 ISO 冻结时刻压成可读文案（仅展示，不参与任何统计）
function vintageLabel(iso: string): string {
  if (!iso || iso === '未知冻结时刻') return '未知冻结时刻';
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}
function cohortAsOfRange(c: VintageCohort): string {
  if (!c.asOfFrom || !c.asOfTo) return '—';
  return c.asOfFrom === c.asOfTo ? c.asOfFrom : `${c.asOfFrom} ~ ${c.asOfTo}`;
}

async function doClear(): Promise<void> {
  if (!clearArmed.value) {
    clearArmed.value = true;
    showAction('再点一次「确认清空」才会真正删除。信号日志是不可重建的真实记录，请谨慎。', false);
    return;
  }
  clearArmed.value = false;
  busy.value = 'clear';
  try {
    const r: JournalClearResult = await quantApi().invoke('journal:clear', { confirm: true });
    showAction(r.ok ? `已清空 ${r.deleted} 条记录。` : (r.error ?? '未清空'), r.ok);
    if (r.ok) await refresh();
  } catch (e) {
    showAction(`清空失败：${String(e)}`, false);
  } finally {
    busy.value = '';
  }
}

// ---- v0.9.31 窗口长度敏感度（v0.9.32 下放 Worker）----
// 独立触发：要按 5 个窗口分别查真实日 K（等权基准 CTE 较重），
// 刻意不塞进每次主记分卡刷新；v0.9.32 起查库放进 Worker 线程，主界面不再被卡住。
// Worker 不可用/超时/失败会退化主进程同步算，computeVia 字段如实标注，绝不静默改口径。
// ---- v0.9.33 Worker 逐窗口进度（主进程推送，只带 done/total/horizon）----
// 刻意不显示任何单个窗口的超额/结论：完整结果只在全部窗口算完后一次性给出。
const windowProgress = ref<WindowProgress | null>(null);
let unsubWindowProgress: (() => void) | null = null;
const progressText = computed(() => {
  const p = windowProgress.value;
  if (!p) return '';
  const via = p.via === 'main-fallback' ? '（主进程退化）' : '（后台线程）';
  return `已完成 ${p.done}/${p.total} 个窗口 · 刚算完 ${p.horizon} 日窗口${via}`;
});
const progressPct = computed(() => {
  const p = windowProgress.value;
  return p && p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
});

const sensitivity = ref<WindowSensitivity | null>(null);
const sensError = ref('');
const sensActionMsg = ref('');
const sensActionOk = ref(true);
const CONSISTENCY_BADGE: Record<WindowConsistency, string> = {
  insufficient: 'border-gray-500/40 bg-gray-500/10 text-gray-300',
  drifting: 'border-amber-500/45 bg-amber-500/10 text-amber-300',
  consistent: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
};

function showSensAction(text: string, ok: boolean): void {
  sensActionMsg.value = text;
  sensActionOk.value = ok;
}

async function doSensitivity(): Promise<void> {
  busy.value = 'sensitivity';
  sensError.value = '';
  sensActionMsg.value = '';
  windowProgress.value = null; // 每次重跑先清掉上一轮的进度
  try {
    sensitivity.value = await quantApi().invoke('journal:windowSensitivity', {
      source: sourceFilter.value,
    });
  } catch (e) {
    sensError.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = '';
  }
}

// v0.9.32 导出全部窗口敏感度结果：弹系统保存框，路径由用户选；仅本地写盘、不联网。
// 服务层复用 windowSensitivity（Worker 优先）重新算一遍并自带完整口径与免责。
async function doExportWindowCsv(): Promise<void> {
  busy.value = 'wincsv';
  sensActionMsg.value = '';
  try {
    const r: JournalExportResult = await quantApi().invoke('journal:exportWindowCsv', {
      source: sourceFilter.value,
    });
    if (r.canceled) {
      showSensAction('已取消导出，没有写入任何文件。', true);
    } else if (r.ok) {
      showSensAction(
        `已导出 ${r.rows} 个窗口结果（${(r.bytes / 1024).toFixed(1)} KB）到 ${r.path}。`
          + '文件自带完整口径与免责，仅保存在本机、不联网。',
        true,
      );
    } else {
      showSensAction(r.error ?? '导出失败', false);
    }
  } catch (e) {
    showSensAction(`导出失败：${String(e)}`, false);
  } finally {
    busy.value = '';
  }
}

/** 计算通道诚实标注：worker=后台线程（不阻塞界面）/ main-fallback=主进程退化 */
const computeViaLabel = computed(() => {
  const s = sensitivity.value;
  if (!s) return '';
  const via = s.computeVia === 'worker' ? '后台线程计算（主界面不阻塞）' : '主进程退化计算（Worker 不可用）';
  const ms = typeof s.elapsedMs === 'number' ? ` · ${(s.elapsedMs / 1000).toFixed(1)} 秒` : '';
  return `${via}${ms}`;
});
const computeViaCls = computed(() =>
  sensitivity.value?.computeVia === 'worker'
    ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10'
    : 'border-amber-500/35 text-amber-300/90 bg-amber-500/5',
);

// v0.9.31 本地 CSV 导出：弹系统保存框，路径完全由用户选；仅本地写盘、不联网
async function doExportCsv(): Promise<void> {
  busy.value = 'csv';
  actionMsg.value = '';
  try {
    const r: JournalExportResult = await quantApi().invoke('journal:exportCsv', {
      horizon: horizon.value,
      source: sourceFilter.value,
    });
    if (r.canceled) {
      showAction('已取消导出，没有写入任何文件。', true);
    } else if (r.ok) {
      showAction(
        `已导出 ${r.rows} 条逐条明细（${(r.bytes / 1024).toFixed(1)} KB）到 ${r.path}。`
          + '文件自带完整口径与免责，仅保存在本机、不联网。',
        true,
      );
    } else {
      showAction(r.error ?? '导出失败', false);
    }
  } catch (e) {
    showAction(`导出失败：${String(e)}`, false);
  } finally {
    busy.value = '';
  }
}

onMounted(() => {
  void refresh();
  // v0.9.33 订阅逐窗口进度；只在「跑敏感度」时更新，导出 CSV 等动作不会误刷进度条
  unsubWindowProgress = quantApi().onWindowProgress((p) => {
    if (busy.value === 'sensitivity') windowProgress.value = p;
  });
});

// ---- 超额分布直方图：红=跑赢等权基准 / 绿=跑输（A 股习惯，与股价涨跌同色义）----
const chartEl = ref<HTMLDivElement | null>(null);
let chart: echarts.ECharts | null = null;

function renderChart(): void {
  const r = result.value;
  if (!chartEl.value || !r) return;
  if (!chart) chart = echarts.init(chartEl.value);
  const option: EChartsOption = {
    backgroundColor: 'transparent',
    animation: false,
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#1a212e',
      borderColor: '#2a3342',
      textStyle: { color: '#e2e8f0' },
    },
    grid: { left: 48, right: 18, top: 18, bottom: 48 },
    xAxis: {
      type: 'category',
      data: r.histogram.map((b) => b.label),
      axisLine: { lineStyle: { color: '#2a3342' } },
      axisLabel: { color: '#94a3b8', fontSize: 10, rotate: 30 },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLabel: { color: '#94a3b8', fontSize: 10 },
      splitLine: { lineStyle: { color: '#2a3342' } },
    },
    series: [
      {
        name: '信号条数',
        type: 'bar',
        barMaxWidth: 44,
        data: r.histogram.map((b) => ({
          value: b.count,
          itemStyle: { color: b.from >= 0 ? '#ef4444' : '#22c55e' },
        })),
      },
    ],
  };
  chart.setOption(option, true);
  chart.resize();
}

// v0.9.30 按时间的批次表现：每个基准日一根柱（批次独立、刻意不连成净值曲线）
// 红=该批平均跑赢等权 / 绿=平均跑输；样本不足门槛的柱淡色 + 灰描边，零线为「与等权持平」。
const rollingChartEl = ref<HTMLDivElement | null>(null);
let rollingChart: echarts.ECharts | null = null;

function renderRollingChart(): void {
  const pts = rollingPoints.value;
  if (!rollingChartEl.value) return;
  if (!rollingChart) rollingChart = echarts.init(rollingChartEl.value);
  const option: EChartsOption = {
    backgroundColor: 'transparent',
    animation: false,
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#1a212e',
      borderColor: '#2a3342',
      textStyle: { color: '#e2e8f0' },
    },
    grid: { left: 54, right: 18, top: 16, bottom: 54 },
    xAxis: {
      type: 'category',
      data: pts.map((p) => p.asOf),
      axisLine: { lineStyle: { color: '#2a3342' } },
      axisLabel: { color: '#94a3b8', fontSize: 10, rotate: 40 },
    },
    yAxis: {
      type: 'value',
      name: '平均超额 %',
      nameTextStyle: { color: '#94a3b8', fontSize: 10 },
      axisLabel: { color: '#94a3b8', fontSize: 10 },
      splitLine: { lineStyle: { color: '#2a3342' } },
    },
    series: [
      {
        name: '该批平均超额',
        type: 'bar',
        barMaxWidth: 34,
        data: pts.map((p) => {
          const v = p.avgExcess === null ? 0 : p.avgExcess * 100;
          return {
            value: Number(v.toFixed(2)),
            itemStyle: {
              color: v >= 0 ? '#ef4444' : '#22c55e',
              opacity: p.sufficient ? 0.95 : 0.32,
              borderColor: p.sufficient ? 'transparent' : '#94a3b8',
              borderWidth: p.sufficient ? 0 : 1.5,
            },
          };
        }),
        markLine: {
          silent: true,
          symbol: 'none',
          lineStyle: { color: '#64748b', type: 'dashed', width: 1 },
          data: [{ yAxis: 0 }],
        },
      },
    ],
  };
  rollingChart.setOption(option, true);
  rollingChart.resize();
}

watch(
  () => result.value,
  () =>
    void nextTick(() => {
      renderChart();
      renderRollingChart();
    }),
);
onBeforeUnmount(() => {
  chart?.dispose();
  chart = null;
  rollingChart?.dispose();
  rollingChart = null;
  unsubWindowProgress?.();
  unsubWindowProgress = null;
});

// ---- 展示辅助 ----
function pct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}
function num(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}
function fixed(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}
/** 超额为正=红（跑赢），为负=绿（跑输）：中国 A 股习惯 */
function excessClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'text-gray-500';
  return v > 0 ? 'text-red-400' : v < 0 ? 'text-green-400' : 'text-gray-400';
}

const VERDICT_META: Record<TrackVerdict, { box: string; badge: string }> = {
  insufficient: {
    box: 'border-gray-500/45 bg-gray-500/10',
    badge: 'bg-gray-500/20 text-gray-300 border-gray-500/40',
  },
  'no-edge': {
    box: 'border-green-500/45 bg-green-500/10',
    badge: 'bg-green-500/20 text-green-300 border-green-500/40',
  },
  mixed: {
    box: 'border-amber-500/45 bg-amber-500/10',
    badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  },
  'positive-history': {
    box: 'border-red-500/45 bg-red-500/10',
    badge: 'bg-red-500/20 text-red-300 border-red-500/40',
  },
};
const verdictMeta = computed(() =>
  result.value ? VERDICT_META[result.value.verdict] : VERDICT_META.insufficient,
);

/** 归因分组结论用同一套保守配色；样本不足恒为灰（insufficient） */
function groupVerdictBadge(v: TrackVerdict): string {
  return VERDICT_META[v].badge;
}
function groupExcessClass(v: number | null | undefined): string {
  return excessClass(v);
}

const shownRows = computed<ReviewRow[]>(() => (result.value ? result.value.rows.slice(0, 200) : []));
const statCards = computed(() => {
  const s = result.value?.summary;
  if (!s) return [];
  return [
    { label: '冻结总数', value: String(s.total), sub: `live ${result.value?.bySource.live ?? 0} / replay ${result.value?.bySource.replay ?? 0}`, cls: 'text-gray-200' },
    { label: '已复盘（参与统计）', value: String(s.reviewed), sub: `门槛 ${s.minSample} 条`, cls: 'text-sky-400' },
    { label: '未到期 / 数据缺失', value: `${s.pending} / ${s.invalid}`, sub: '均不计入统计', cls: 'text-amber-300' },
    { label: '平均超额', value: pct(s.avgExcess), sub: `中位数 ${pct(s.medianExcess)}`, cls: excessClass(s.avgExcess) },
    { label: '跑赢等权比例', value: pct(s.winRate, 1), sub: `最好 ${pct(s.bestExcess)} / 最差 ${pct(s.worstExcess)}`, cls: s.winRate !== null && s.winRate > 0.5 ? 'text-red-400' : 'text-green-400' },
    { label: '平均前向收益', value: pct(s.avgForward), sub: `同期等权 ${pct(s.avgBenchmark)}`, cls: excessClass(s.avgForward) },
    { label: '超额 t 统计', value: num(s.tStat), sub: '|t| ≥ 2 才谈得上显著', cls: 'text-gray-200' },
    { label: '冻结价偏差 >1%', value: String(s.priceMismatch), sub: '收益以库内收盘为准', cls: s.priceMismatch > 0 ? 'text-amber-300' : 'text-gray-400' },
  ];
});
const generatedLabel = computed(() => {
  if (!result.value) return '';
  const d = new Date(result.value.generatedAt);
  return Number.isNaN(d.getTime()) ? result.value.generatedAt : d.toLocaleString('zh-CN');
});
const lastFreezeLabel = computed(() => {
  const at = autoFreeze.value?.last?.at;
  if (!at) return '本次启动尚未触发';
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : d.toLocaleString('zh-CN');
});
</script>

<template>
  <div class="p-4 space-y-4 max-w-[1400px] mx-auto">
    <header class="flex items-start justify-between gap-4 flex-wrap">
      <div>
        <h1 class="text-xl font-bold">信号日志与事后复盘</h1>
        <p class="text-xs text-gray-400 mt-1 leading-relaxed">
          把软件「说过的话」在当天冻结存档（永不回写），等窗口到期后用真实 K 线逐条回看：
          这批观察信号后来到底跑赢还是跑输全市场？<span class="text-amber-400">这是事后统计，不是涨跌预测，更不是投资建议。</span>
        </p>
      </div>
      <div class="flex items-center gap-3 shrink-0">
        <span v-if="generatedLabel" class="text-[11px] text-gray-500">复盘于 {{ generatedLabel }}</span>
        <button
          class="px-3 py-1.5 rounded-lg border border-panel2 text-sm hover:bg-panel2 disabled:opacity-50"
          :disabled="loading || busy !== ''"
          @click="refresh"
        >{{ loading ? '读取中…' : '刷新复盘' }}</button>
      </div>
    </header>

    <div v-if="errorMsg" class="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">
      读取失败：{{ errorMsg }}
    </div>

    <!-- v0.9.29 收盘自动冻结状态条：只读内存态 + 定时任务配置，绝不粉饰 -->
    <section class="bg-panel2 border border-edge rounded-xl p-3">
      <div class="flex items-center gap-3 flex-wrap">
        <h2 class="text-sm font-semibold text-gray-200">收盘自动冻结</h2>
        <span
          v-if="autoFreeze"
          class="text-[11px] px-2 py-0.5 rounded border"
          :class="autoFreeze.schedulerEnabled && autoFreeze.autoFreeze
            ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10'
            : 'border-gray-500/35 text-gray-400 bg-gray-500/10'"
        >{{ autoFreeze.schedulerEnabled && autoFreeze.autoFreeze ? '已开启' : '未开启' }}</span>
        <span v-if="autoFreeze" class="text-[11px] text-gray-500">
          触发时刻 {{ autoFreeze.schedule }} · 定时任务{{ autoFreeze.schedulerEnabled ? '已启用' : '未启用' }} ·
          自动冻结开关{{ autoFreeze.autoFreeze ? '已开' : '已关' }}
        </span>
        <RouterLink
          to="/settings"
          class="ml-auto text-[11px] px-2.5 py-1 rounded border border-panel2 text-gray-400 hover:bg-panel2 hover:text-gray-200"
        >去「设置 → 定时任务」开启</RouterLink>
      </div>
      <div v-if="autoFreeze" class="mt-2 grid grid-cols-2 md:grid-cols-4 gap-2">
        <div class="bg-panel border border-edge rounded-lg px-3 py-2">
          <div class="text-[10px] text-gray-500">最近一次触发</div>
          <div class="text-xs text-gray-300 mt-0.5 truncate" :title="lastFreezeLabel">{{ lastFreezeLabel }}</div>
        </div>
        <div class="bg-panel border border-edge rounded-lg px-3 py-2">
          <div class="text-[10px] text-gray-500">最近一次结果</div>
          <div class="text-xs mt-0.5" :class="autoFreeze.last && !autoFreeze.last.ok ? 'text-amber-300' : 'text-gray-300'">
            <template v-if="autoFreeze.last">
              {{ autoFreeze.last.ok ? `写入 ${autoFreeze.last.written} / 忽略 ${autoFreeze.last.skipped}` : `失败：${autoFreeze.last.error ?? '未知'}` }}
            </template>
            <template v-else>—</template>
          </div>
        </div>
        <div class="bg-panel border border-edge rounded-lg px-3 py-2">
          <div class="text-[10px] text-gray-500">本次启动累计触发</div>
          <div class="text-xs text-gray-300 mt-0.5">{{ autoFreeze.totalRuns }} 次</div>
        </div>
        <div class="bg-panel border border-edge rounded-lg px-3 py-2">
          <div class="text-[10px] text-gray-500">本次启动累计写入</div>
          <div class="text-xs text-gray-300 mt-0.5">{{ autoFreeze.totalWritten }} 条</div>
        </div>
      </div>
      <p v-if="autoFreeze" class="text-[11px] text-gray-500 mt-2 leading-relaxed">{{ autoFreeze.note }}</p>
      <p v-else-if="autoFreezeError" class="text-[11px] text-amber-300/90 mt-2">状态读取失败：{{ autoFreezeError }}（不影响记分卡）</p>
    </section>

    <!-- 操作区：冻结 / 重放 / 复盘参数 / 清空 -->
    <section class="bg-panel2 border border-edge rounded-xl p-3 space-y-3">
      <div class="flex items-center gap-3 flex-wrap">
        <button
          class="px-4 py-1.5 rounded-lg bg-accent text-black font-medium disabled:opacity-50"
          :disabled="busy !== ''"
          @click="doLive"
        >{{ busy === 'live' ? '正在冻结…' : '冻结当前选股信号' }}</button>
        <span class="text-[11px] text-gray-500 leading-relaxed">
          把仪表盘上那批<b class="text-gray-300">真实结果</b>存档为 live 记录；命中缓存时毫秒级完成，重复冻结不会灌水。
        </span>
      </div>

      <div class="border-t border-edge pt-3">
        <div class="grid grid-cols-2 md:grid-cols-5 gap-3 text-sm">
          <label class="flex flex-col gap-1">
            <span class="text-gray-400 text-xs">重放起始日（留空=约一年前）</span>
            <input v-model="from" type="date" class="bg-panel border border-edge rounded px-2 py-1.5" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-gray-400 text-xs">重放结束日（留空=保证到期）</span>
            <input v-model="to" type="date" class="bg-panel border border-edge rounded px-2 py-1.5" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-gray-400 text-xs">采样间隔（交易日）</span>
            <input v-model.number="stepDays" type="number" min="5" max="60" step="5" class="bg-panel border border-edge rounded px-2 py-1.5" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-gray-400 text-xs">最多采样点数</span>
            <input v-model.number="maxPoints" type="number" min="2" max="16" class="bg-panel border border-edge rounded px-2 py-1.5" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-gray-400 text-xs">每日冻结 TOP N</span>
            <input v-model.number="topN" type="number" min="10" max="100" step="10" class="bg-panel border border-edge rounded px-2 py-1.5" />
          </label>
        </div>
        <div class="flex items-center gap-3 flex-wrap mt-3">
          <button
            class="px-4 py-1.5 rounded-lg border border-panel2 text-sm hover:bg-panel2 disabled:opacity-50"
            :disabled="busy !== ''"
            @click="doReplay"
          >{{ busy === 'replay' ? '正在后台重放（约 30 秒）…' : '生成历史复盘样本' }}</button>
          <span class="text-[11px] text-gray-500 leading-relaxed">
            一次读池、多日切片，快速凑够统计样本。<b class="text-amber-300/90">replay 是历史重建，不是软件当时真的推荐过。</b>
          </span>
        </div>
      </div>

      <!-- v0.9.33 一键回补最近 N 个交易日：显式「诊断入口」，产物恒为 replay -->
      <div class="border-t border-edge pt-3">
        <div class="flex items-center gap-3 flex-wrap">
          <label class="flex items-center gap-1.5">
            <span class="text-gray-400 text-xs">回补最近</span>
            <input
              v-model.number="backfillDays"
              type="number"
              min="1"
              max="20"
              step="1"
              class="bg-panel border border-edge rounded px-2 py-1.5 w-20"
            />
            <span class="text-gray-400 text-xs">个连续交易日</span>
          </label>
          <button
            class="px-4 py-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-200 text-sm hover:bg-amber-500/20 disabled:opacity-50"
            :disabled="busy !== ''"
            @click="doBackfill"
          >{{ busy === 'backfill' ? '正在后台回补…' : '一键回补（诊断样本）' }}</button>
          <span class="text-[11px] text-gray-500 leading-relaxed">
            按<b class="text-gray-300">当前策略配置</b>回放最近 N 日，快速凑诊断样本。
            <b class="text-amber-300/90">产物是 replay，不是软件当时真的推荐过，绝不能当真实业绩。</b>
          </span>
        </div>
        <div class="rounded-lg border border-amber-500/35 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300/90 leading-relaxed mt-2">
          <b>为什么单列一个「诊断入口」：</b>它只是把历史行情重放一遍，用来观察复盘链路能不能跑通；
          回补出来的记录<b class="text-amber-200">不是 live 真实记录</b>，不能冒充「软件给过这些信号」，
          更不能当买入依据。最近几天的样本在复盘窗口下大多还<b class="text-amber-200">未到期（pending）</b>，
          会被单列、不计入统计 —— 这是事实，不会为了让数字好看而剔除。
          <template v-if="backfill"> {{ backfill.disclaimer }}</template>
        </div>
        <div v-if="backfill && backfill.ok" class="mt-2 space-y-1 text-[11px] leading-relaxed">
          <p class="text-sky-300/90">· 回补区间：{{ backfill.asOfList.join(' / ') }}（{{ backfill.days }} 个连续交易日，最新 {{ backfill.latestAsOf }}）</p>
          <p class="text-amber-300/90">· {{ backfill.expiryNote }}</p>
          <p class="text-amber-300/90">· {{ backfill.dilutionWarning }}</p>
          <p class="text-gray-500">· 逐日冻结：{{ backfillPerAsOfText }}；重复 {{ backfill.skipped }} 条已忽略（幂等，不灌水）。</p>
        </div>
        <div
          v-if="backfillMsg"
          class="text-xs px-3 py-2 rounded-lg border mt-2"
          :class="backfillOk ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-300' : 'border-amber-500/35 bg-amber-500/5 text-amber-300'"
        >{{ backfillMsg }}</div>
      </div>

      <!-- v0.9.34 配置快照对比：同一批历史日 × 三组系统预设配置（非配置推荐、纯内存不落库） -->
      <div class="border-t border-edge pt-3">
        <div class="flex items-center gap-3 flex-wrap">
          <button
            class="px-4 py-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 text-sky-200 text-sm hover:bg-sky-500/20 disabled:opacity-50"
            :disabled="busy !== ''"
            @click="doCompare"
          >{{ busy === 'compare' ? '正在后台对比（约 1 分钟）…' : '跑配置快照对比' }}</button>
          <span class="text-[11px] text-gray-500 leading-relaxed">
            对<b class="text-gray-300">同一批历史交易日</b>各回放 3 组系统预设配置（当前 / 全默认 / 单策略基线），
            看「换配置结论会不会变」。<b class="text-amber-300/90">不是配置推荐、不能自由调参、不写入任何记录。</b>
          </span>
        </div>
        <div class="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-[11px] text-sky-300/90 leading-relaxed mt-2">
          <b>为什么不给「调参旋钮」：</b>在同一批已发生行情上挑最高超额的配置，等于数据窥探(p-hacking)，样本外几乎必然失效。
          本功能只给三组<b class="text-sky-200">固定预设</b>、按输入序展示、不排名、不产「最优配置」；
          全部是 replay 事后重建、<b class="text-amber-300">纯内存不落库</b>，不会稀释真实 live 记录。全部非预测、非投资建议。
        </div>
        <div
          v-if="compareMsg"
          class="text-xs px-3 py-2 rounded-lg border mt-2"
          :class="compareOk ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-300' : 'border-amber-500/35 bg-amber-500/5 text-amber-300'"
        >{{ compareMsg }}</div>
      </div>

      <div class="border-t border-edge pt-3 flex items-center gap-3 flex-wrap text-sm">
        <label class="flex items-center gap-1.5">
          <span class="text-gray-400 text-xs">复盘窗口</span>
          <select v-model.number="horizon" class="bg-panel border border-edge rounded px-2 py-1.5" @change="refresh">
            <option :value="5">5 个交易日</option>
            <option :value="10">10 个交易日</option>
            <option :value="20">20 个交易日</option>
            <option :value="30">30 个交易日</option>
            <option :value="60">60 个交易日</option>
          </select>
        </label>
        <label class="flex items-center gap-1.5">
          <span class="text-gray-400 text-xs">来源</span>
          <select v-model="sourceFilter" class="bg-panel border border-edge rounded px-2 py-1.5" @change="refresh">
            <option value="all">全部</option>
            <option value="live">仅 live（真实记录）</option>
            <option value="replay">仅 replay（历史重放）</option>
          </select>
        </label>
        <span class="ml-auto"></span>
        <button
          class="px-3 py-1.5 rounded-lg border border-panel2 text-xs text-gray-300 hover:bg-panel2 disabled:opacity-50"
          :disabled="busy !== ''"
          @click="doSensitivity"
        >{{ busy === 'sensitivity' ? '正在按 5 个窗口查库…' : '跑窗口长度敏感度' }}</button>
        <button
          class="px-3 py-1.5 rounded-lg border border-panel2 text-xs text-gray-300 hover:bg-panel2 disabled:opacity-50"
          :disabled="busy !== ''"
          @click="doExportCsv"
        >{{ busy === 'csv' ? '正在导出…' : '导出 CSV（本地）' }}</button>
        <button
          class="px-3 py-1.5 rounded-lg border text-xs disabled:opacity-50"
          :class="clearArmed ? 'border-red-500/50 bg-red-500/10 text-red-300' : 'border-panel2 text-gray-400 hover:bg-panel2'"
          :disabled="busy !== ''"
          @click="doClear"
        >{{ clearArmed ? '确认清空（再点一次）' : '清空日志' }}</button>
      </div>

      <div
        v-if="actionMsg"
        class="text-xs px-3 py-2 rounded-lg border"
        :class="actionOk ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-300' : 'border-amber-500/35 bg-amber-500/5 text-amber-300'"
      >{{ actionMsg }}</div>
    </section>

    <template v-if="result">
      <!-- 结论卡 -->
      <section class="border rounded-xl p-5" :class="verdictMeta.box">
        <div class="flex items-start gap-3">
          <span class="shrink-0 px-2.5 py-1 rounded-lg border text-xs font-bold" :class="verdictMeta.badge">
            {{ result.verdictLabel }}
          </span>
          <div class="min-w-0">
            <h2 class="text-base font-bold text-gray-100 leading-relaxed">{{ result.headline }}</h2>
            <p class="text-[11px] text-gray-500 mt-1">
              窗口 {{ result.horizon }} 个交易日 · 库内最新 {{ result.latestDate ?? '—' }} ·
              筛选 {{ result.sourceFilter }} · 到期样本 {{ result.summary.reviewed }}/{{ result.summary.total }}
            </p>
          </div>
        </div>
        <div class="grid md:grid-cols-2 gap-4 mt-4">
          <div class="bg-panel/60 border border-edge rounded-lg p-3">
            <div class="text-xs font-semibold text-gray-300 mb-2">判定依据（含真实数字）</div>
            <ul class="space-y-1.5 text-xs text-gray-400 leading-relaxed">
              <li v-for="(r, i) in result.reasons" :key="i" class="flex gap-1.5">
                <span class="text-gray-600 shrink-0">{{ i + 1 }}.</span><span>{{ r }}</span>
              </li>
            </ul>
          </div>
          <div class="bg-panel/60 border border-edge rounded-lg p-3">
            <div class="text-xs font-semibold text-gray-300 mb-2">接下来该做什么</div>
            <ul class="space-y-1.5 text-xs text-gray-400 leading-relaxed">
              <li v-for="(w, i) in result.whatToDo" :key="i" class="flex gap-1.5">
                <span class="text-accent shrink-0">→</span><span>{{ w }}</span>
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- 指标格 -->
      <section class="grid grid-cols-2 md:grid-cols-4 gap-2">
        <div v-for="c in statCards" :key="c.label" class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">{{ c.label }}</div>
          <div class="text-lg font-bold mt-0.5" :class="c.cls">{{ c.value }}</div>
          <div class="text-[10px] text-gray-500 mt-0.5 truncate" :title="c.sub">{{ c.sub }}</div>
        </div>
      </section>

      <!-- 超额分布直方图 -->
      <section class="bg-panel2 border border-edge rounded-xl p-2">
        <div ref="chartEl" class="w-full h-[280px]"></div>
        <p class="text-[11px] text-gray-500 px-2 pb-1 leading-relaxed">
          横轴 = 单条信号相对全市场等权的超额收益区间，纵轴 = 条数。
          <span class="text-red-400">红 = 跑赢等权</span> · <span class="text-green-400">绿 = 跑输等权</span>（A 股涨红跌绿习惯）。
          只统计已到期且数据齐全的 {{ result.summary.reviewed }} 条；未到期与数据缺失不进图。
        </p>
      </section>

      <!-- v0.9.30 按时间的批次表现：滚动记分卡，非净值曲线、非预测 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <h2 class="text-sm font-semibold text-gray-200">
            按时间的批次表现 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">v0.9.30</span>
          </h2>
          <span class="ml-auto text-[11px] text-gray-500">
            共 {{ result.rolling.points.length }} 个基准日 · 有到期样本 {{ result.rolling.bucketsWithData }} 个 ·
            达标 {{ result.rolling.sufficientBuckets }} 个（门槛 {{ result.rolling.minSample }} 条）
            <template v-if="result.rolling.points.length > rollingPoints.length"> · 图 / 表仅显示最近 {{ rollingPoints.length }} 个</template>
            <template v-if="result.rolling.sourceFilter !== 'all'"> · 当前筛选 {{ result.rolling.sourceFilter === 'live' ? '仅 live' : '仅 replay' }}</template>
          </span>
        </div>

        <div class="rounded-lg border border-amber-500/35 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300/90 leading-relaxed mb-3">
          <b>这不是净值 / 累计收益曲线。</b>每根柱子是「那一天冻结的一批信号」各自的事后平均超额，批次彼此独立、按时间顺序排列、
          <b class="text-amber-200">刻意不累加、不连成净值线</b>（连成线最容易被误读成「策略一直在赚钱」）。
          颜色偏淡、带灰色描边的柱子 = 该批样本不足 {{ result.rolling.minSample }} 条，不下结论。{{ result.rolling.caveat }}
        </div>

        <div ref="rollingChartEl" class="w-full h-[240px]"></div>
        <p class="text-[11px] text-gray-500 px-1 mt-1 mb-2 leading-relaxed">
          纵轴 = 该批信号 {{ result.horizon }} 个交易日后相对全市场等权的平均超额（%）。
          <span class="text-red-400">红 = 该批平均跑赢</span> · <span class="text-green-400">绿 = 平均跑输</span>（A 股涨红跌绿）。
          零线 = 与等权基准持平；淡色柱为样本不足、仅作展示。
        </p>
        <p class="text-[11px] text-sky-300/90 px-1 mb-3 leading-relaxed">· 观察：{{ result.rolling.observation }}</p>

        <div v-if="rollingPoints.length" class="overflow-auto max-h-[260px]">
          <table class="w-full text-xs whitespace-nowrap">
            <thead class="text-gray-400 sticky top-0 bg-panel2">
              <tr class="border-b border-edge">
                <th class="py-1.5 text-left">基准日</th>
                <th class="text-center">到期样本</th>
                <th class="text-center">未到期 / 缺失</th>
                <th class="text-center">平均超额</th>
                <th class="text-center">中位超额</th>
                <th class="text-center">跑赢比例</th>
                <th class="text-left">样本达标</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in rollingPoints" :key="p.asOf" class="border-b border-edge/50">
                <td class="py-1.5 text-gray-300">{{ p.asOf }}</td>
                <td class="text-center text-gray-300">{{ p.sample }}</td>
                <td class="text-center text-gray-500">{{ p.pending }} / {{ p.invalid }}</td>
                <td class="text-center font-medium" :class="excessClass(p.avgExcess)">{{ p.sample ? pct(p.avgExcess) : '—' }}</td>
                <td class="text-center" :class="excessClass(p.medianExcess)">{{ p.sample ? pct(p.medianExcess) : '—' }}</td>
                <td class="text-center" :class="p.winRate !== null && p.winRate > 0.5 ? 'text-red-400' : 'text-gray-400'">{{ pct(p.winRate, 1) }}</td>
                <td class="text-left">
                  <span
                    class="text-[10px] px-1.5 py-0.5 rounded border"
                    :class="p.sufficient ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10' : 'border-amber-500/35 text-amber-300/90 bg-amber-500/5'"
                  >{{ p.sufficient ? '达标' : '样本不足' }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="text-xs text-gray-500 py-4 text-center">还没有任何基准日批次。冻结或重放之后，这里会按时间列出每一批信号的事后结果。</p>
        <p class="text-[11px] text-gray-600 mt-2 leading-relaxed border-t border-edge pt-2">{{ result.rolling.method }}</p>
      </section>

      <!-- v0.9.30 live / replay 口径差异对比：防 replay 稀释真实记录 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <h2 class="text-sm font-semibold text-gray-200">
            live / replay 口径对比 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">v0.9.30</span>
          </h2>
          <span class="ml-auto text-[11px] text-gray-500">
            到期样本占比 live {{ pct(result.sourceComparison.liveShare, 1) }} / replay {{ pct(result.sourceComparison.replayShare, 1) }}
            <template v-if="result.sourceComparison.sourceFilter !== 'all'"> · 当前筛选 {{ result.sourceComparison.sourceFilter === 'live' ? '仅 live' : '仅 replay' }}</template>
          </span>
        </div>

        <div class="rounded-lg border border-amber-500/45 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200/95 leading-relaxed mb-3">
          <b>⚠ 稀释警告：</b>{{ result.sourceComparison.dilutionNote }}
        </div>

        <div class="overflow-auto">
          <table class="w-full text-xs whitespace-nowrap">
            <thead class="text-gray-400">
              <tr class="border-b border-edge">
                <th class="py-1.5 text-left">来源</th>
                <th class="text-center">冻结总数</th>
                <th class="text-center">到期样本</th>
                <th class="text-center">未到期 / 缺失</th>
                <th class="text-center">平均超额</th>
                <th class="text-center">中位超额</th>
                <th class="text-center">跑赢比例</th>
                <th class="text-center">t 统计</th>
                <th class="text-left">结论</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="g in result.sourceComparison.rows" :key="g.source" class="border-b border-edge/50" :class="g.total === 0 ? 'opacity-50' : ''">
                <td class="py-1.5">
                  <span :class="g.source === 'live' ? 'text-sky-300' : 'text-amber-300'">{{ g.label }}</span>
                  <span v-if="g.total === 0" class="ml-1.5 text-[10px] text-gray-500">（无记录）</span>
                </td>
                <td class="text-center text-gray-300">{{ g.total }}</td>
                <td class="text-center text-gray-300">{{ g.reviewed }}</td>
                <td class="text-center text-gray-500">{{ g.pending }} / {{ g.invalid }}</td>
                <td class="text-center font-medium" :class="groupExcessClass(g.avgExcess)">{{ pct(g.avgExcess) }}</td>
                <td class="text-center" :class="groupExcessClass(g.medianExcess)">{{ pct(g.medianExcess) }}</td>
                <td class="text-center" :class="g.winRate !== null && g.winRate > 0.5 ? 'text-red-400' : 'text-gray-400'">{{ pct(g.winRate, 1) }}</td>
                <td class="text-center text-gray-400">{{ num(g.tStat) }}</td>
                <td class="text-left">
                  <span class="text-[10px] px-1.5 py-0.5 rounded border" :class="groupVerdictBadge(g.verdict)">{{ g.verdictLabel }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-amber-300/85 mt-2 leading-relaxed">· {{ result.sourceComparison.caveat }}</p>
        <p class="text-[11px] text-gray-600 mt-2 leading-relaxed border-t border-edge pt-2">{{ result.sourceComparison.method }}</p>
      </section>

      <!-- v0.9.31 窗口长度敏感度：同一批信号 × 多个持有期，防「挑好看的窗口」 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <h2 class="text-sm font-semibold text-gray-200">
            窗口长度敏感度 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">v0.9.32</span>
          </h2>
          <span
            v-if="sensitivity"
            class="text-[11px] px-2 py-0.5 rounded border"
            :class="CONSISTENCY_BADGE[sensitivity.consistency]"
          >{{ sensitivity.consistencyLabel }}</span>
          <span
            v-if="sensitivity && computeViaLabel"
            class="text-[10px] px-2 py-0.5 rounded border"
            :class="computeViaCls"
          >{{ computeViaLabel }}</span>
          <span class="ml-auto text-[11px] text-gray-500">
            同一批信号 · {{ sensitivity ? sensitivity.horizons.length : 5 }} 个窗口
            <template v-if="sensitivity && sensitivity.sourceFilter !== 'all'"> · 当前筛选 {{ sensitivity.sourceFilter === 'live' ? '仅 live' : '仅 replay' }}</template>
          </span>
          <button
            class="px-3 py-1 rounded-lg border border-panel2 text-xs text-gray-300 hover:bg-panel2 disabled:opacity-50"
            :disabled="busy !== ''"
            @click="doSensitivity"
          >{{ busy === 'sensitivity' ? '后台计算中…' : sensitivity ? '重跑' : '跑一次' }}</button>
          <button
            class="px-3 py-1 rounded-lg border border-panel2 text-xs text-gray-300 hover:bg-panel2 disabled:opacity-50"
            :disabled="busy !== ''"
            @click="doExportWindowCsv"
          >{{ busy === 'wincsv' ? '正在导出…' : '导出全部窗口 CSV' }}</button>
        </div>

        <div
          v-if="sensActionMsg"
          class="text-[11px] px-3 py-2 rounded-lg border mb-3"
          :class="sensActionOk ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-300' : 'border-amber-500/35 bg-amber-500/5 text-amber-300'"
        >{{ sensActionMsg }}</div>

        <div class="rounded-lg border border-amber-500/35 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300/90 leading-relaxed mb-3">
          <b>这不是「找最优持有期」的工具。</b>下表是<b class="text-amber-200">同一批冻结信号</b>在 5 / 10 / 20 / 30 / 60 个交易日窗口下各自的事后结果，按窗口升序排列、刻意不按表现重排、不挑好看的窗口。
          只挑一个跑赢的窗口宣称策略有效，就是选择性呈现（p-hacking）；各窗口用的是同一批样本、不是独立验证，窗口越长未到期样本通常越多，不同窗口不能简单比高低。
          <template v-if="sensitivity">{{ sensitivity.caveat }}</template>
        </div>

        <p v-if="sensError" class="text-xs text-red-300 mb-2">窗口敏感度计算失败：{{ sensError }}</p>
        <p v-if="busy === 'sensitivity'" class="text-[11px] text-sky-300/90 mb-2">
          正在后台线程按 5 个窗口分别查真实日 K（等权基准较重，可能十几秒）——主界面保持可操作，不会被卡住。
        </p>
        <!-- v0.9.33 逐窗口进度：只显示「已完成 N/total」，绝不显示任何单个窗口的超额或结论 -->
        <div v-if="busy === 'sensitivity' && windowProgress" class="mb-3 px-1">
          <div class="flex items-center justify-between text-[11px] text-sky-300/90 mb-1">
            <span>{{ progressText }}</span>
            <span class="text-gray-500">{{ progressPct }}%</span>
          </div>
          <div class="h-1.5 rounded-full bg-panel2 overflow-hidden">
            <div
              class="h-full rounded-full bg-sky-500/70 transition-all duration-200"
              :style="{ width: progressPct + '%' }"
            ></div>
          </div>
          <p class="text-[10px] text-gray-600 mt-1 leading-relaxed">
            进度只表示「算完了几个窗口」，这里刻意不显示任何单个窗口的超额或结论 ——
            完整结果只在全部窗口算完后一次性给出，避免看到某个好看窗口就急着按它下单。
          </p>
        </div>

        <template v-if="sensitivity">
          <p class="text-[11px] text-sky-300/90 px-1 mb-3 leading-relaxed">· 观察：{{ sensitivity.observation }}</p>

          <div class="overflow-auto">
            <table class="w-full text-xs whitespace-nowrap">
              <thead class="text-gray-400">
                <tr class="border-b border-edge">
                  <th class="py-1.5 text-left">复盘窗口</th>
                  <th class="text-center">到期样本</th>
                  <th class="text-center">未到期 / 缺失</th>
                  <th class="text-center">平均超额</th>
                  <th class="text-center">跑赢比例</th>
                  <th class="text-center">t 统计</th>
                  <th class="text-left">结论</th>
                  <th class="text-left">样本达标</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="w in sensitivity.rows" :key="w.horizon" class="border-b border-edge/50" :class="w.sufficient ? '' : 'opacity-60'">
                  <td class="py-1.5 text-gray-200">{{ w.horizon }} 个交易日</td>
                  <td class="text-center text-gray-300">{{ w.reviewed }}</td>
                  <td class="text-center text-gray-500">{{ w.pending }} / {{ w.invalid }}</td>
                  <td class="text-center font-medium" :class="excessClass(w.avgExcess)">{{ pct(w.avgExcess) }}</td>
                  <td class="text-center" :class="w.winRate !== null && w.winRate > 0.5 ? 'text-red-400' : 'text-gray-400'">{{ pct(w.winRate, 1) }}</td>
                  <td class="text-center text-gray-400">{{ num(w.tStat) }}</td>
                  <td class="text-left">
                    <span class="text-[10px] px-1.5 py-0.5 rounded border" :class="groupVerdictBadge(w.verdict)">{{ w.verdictLabel }}</span>
                  </td>
                  <td class="text-left">
                    <span
                      class="text-[10px] px-1.5 py-0.5 rounded border"
                      :class="w.sufficient ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10' : 'border-amber-500/35 text-amber-300/90 bg-amber-500/5'"
                    >{{ w.sufficient ? '达标' : '样本不足' }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="text-[11px] text-gray-500 mt-2 leading-relaxed">
            · 出现过的结论档位：{{ sensitivity.verdictSpread.length ? sensitivity.verdictSpread.join(' / ') : '—' }}（保守一票否决：任一窗口样本不足即整体「证据不足」）。
          </p>
          <p class="text-[11px] text-gray-600 mt-2 leading-relaxed border-t border-edge pt-2">{{ sensitivity.method }}</p>
          <p class="text-[11px] text-amber-300/85 mt-1 leading-relaxed">{{ sensitivity.disclaimer }}</p>
        </template>
        <p v-else class="text-xs text-gray-500 py-5 text-center leading-relaxed">
          还没跑过窗口敏感度。点上面「跑一次」按 5 个窗口分别查真实日 K；v0.9.32 起查库放进后台线程（Worker），
          主界面不会被卡住。它不会改动任何冻结记录，只是同一批信号的事后横切对比；
          「导出全部窗口 CSV」会把整页结果连同口径与免责一起存到本地（不联网）。
        </p>
      </section>

      <!-- v0.9.29 分组归因：事后切片，非排行榜、非推荐 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <h2 class="text-sm font-semibold text-gray-200">分组归因 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">v0.9.29</span></h2>
          <div class="flex gap-1">
            <button
              v-for="t in ATTRIBUTION_TABS"
              :key="t.key"
              class="text-xs px-2.5 py-1 rounded-lg border transition-colors"
              :class="attributionTab === t.key
                ? 'border-accent/40 bg-panel2 text-accent'
                : 'border-transparent text-gray-400 hover:text-gray-200 hover:bg-panel2'"
              @click="attributionTab = t.key"
            >{{ t.label }}</button>
          </div>
          <span class="ml-auto text-[11px] text-gray-500">
            到期样本 {{ result.attribution.reviewedTotal }} 条 · 每组门槛 {{ result.attribution.minSample }} 条
          </span>
        </div>

        <!-- 醒目免责：一排序就变「最优组排行榜」，这里刻意不排序、不说哪组好 -->
        <div class="rounded-lg border border-amber-500/35 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300/90 leading-relaxed mb-3">
          <b>这不是排行榜，也不是选股建议。</b>分组按固定自然序排列（策略名 / 评分档 / 来源），
          <b class="text-amber-200">刻意不按超额或胜率排序</b>；分组后每组样本更薄、随机波动更大，反复比较多维度还会放大假差异。
          样本不足 {{ result.attribution.minSample }} 条一律标「证据不足」；任何一组出现正超额都不代表它未来更好，更不能据此挑组下单。
          {{ result.attribution.disclaimer }}
        </div>

        <div v-if="currentAttribution" class="overflow-auto">
          <table class="w-full text-xs whitespace-nowrap">
            <thead class="text-gray-400">
              <tr class="border-b border-edge">
                <th class="py-1.5 text-left">{{ currentAttribution.label }}</th>
                <th class="text-center">到期样本</th>
                <th class="text-center">未到期 / 缺失</th>
                <th class="text-center">平均超额</th>
                <th class="text-center">中位超额</th>
                <th class="text-center">跑赢比例</th>
                <th class="text-center">t 统计</th>
                <th class="text-left">结论</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="g in currentAttribution.groups" :key="g.key" class="border-b border-edge/50">
                <td class="py-1.5 text-gray-200">{{ g.label }}</td>
                <td class="text-center text-gray-300">{{ g.sample }}</td>
                <td class="text-center text-gray-500">{{ g.pending }} / {{ g.invalid }}</td>
                <td class="text-center font-medium" :class="groupExcessClass(g.avgExcess)">{{ pct(g.avgExcess) }}</td>
                <td class="text-center" :class="groupExcessClass(g.medianExcess)">{{ pct(g.medianExcess) }}</td>
                <td class="text-center" :class="g.winRate !== null && g.winRate > 0.5 ? 'text-red-400' : 'text-gray-400'">{{ pct(g.winRate, 1) }}</td>
                <td class="text-center text-gray-400">{{ num(g.tStat) }}</td>
                <td class="text-left">
                  <span class="text-[10px] px-1.5 py-0.5 rounded border" :class="groupVerdictBadge(g.verdict)">{{ g.verdictLabel }}</span>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="!currentAttribution.groups.length" class="text-xs text-gray-500 py-4 text-center">该维度暂无冻结记录。</p>
          <p class="text-[11px] text-gray-500 mt-2 leading-relaxed">· {{ currentAttribution.caveat }}</p>
        </div>
        <p class="text-[11px] text-gray-600 mt-2 leading-relaxed border-t border-edge pt-2">{{ result.attribution.method }}</p>
      </section>

      <!-- v0.9.34 A · 配置快照对比（同一批历史日 × 三组预设配置，非排行榜、非调参工具） -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <h2 class="text-sm font-semibold text-gray-200">
            配置快照对比 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">v0.9.34</span>
          </h2>
          <span
            v-if="compare"
            class="text-[11px] px-2 py-0.5 rounded border"
            :class="CONFIG_CONSISTENCY_BADGE[compare.consistency]"
          >{{ compare.consistencyLabel }}</span>
          <span class="ml-auto text-[11px] text-gray-500">
            <template v-if="compare">{{ compare.asOfList.length }} 个历史日 · {{ compare.rows.length }} 组预设配置 · {{ compare.horizon }} 日窗口 · 恒标 replay</template>
            <template v-else>还没跑过配置对比</template>
          </span>
          <button
            class="px-3 py-1 rounded-lg border border-panel2 text-xs text-gray-300 hover:bg-panel2 disabled:opacity-50"
            :disabled="busy !== ''"
            @click="doCompare"
          >{{ busy === 'compare' ? '后台计算中…' : compare ? '重跑' : '跑一次' }}</button>
        </div>

        <!-- 醒目：非排行榜、非调参、恒 replay、不落库 -->
        <div class="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300/90 leading-relaxed mb-3">
          <b>这不是「调参就能变好」的工具，也不是配置排行榜。</b>三组配置是<b class="text-amber-200">系统预设、用户不能自由调参</b>，
          按输入序展示、<b class="text-amber-200">刻意不按超额重排、不产「最优配置」</b>。全部在同一批已发生行情上做事后回放(replay)，
          挑最高超额的那组本质是数据窥探 / 参数过拟合，样本外几乎必然失效；结论随配置漂移恰恰说明记分卡对参数敏感。
          <template v-if="compare">{{ compare.caveat }}</template>
        </div>

        <template v-if="compare">
          <p class="text-[11px] text-sky-300/90 px-1 mb-3 leading-relaxed">· 观察：{{ compare.observation }}</p>
          <div class="rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-[11px] text-emerald-300/90 leading-relaxed mb-3">
            <b>纯内存诊断：</b>{{ compare.persistenceNote }}
          </div>

          <div class="overflow-auto">
            <table class="w-full text-xs whitespace-nowrap">
              <thead class="text-gray-400">
                <tr class="border-b border-edge">
                  <th class="py-1.5 text-left">预设配置</th>
                  <th class="text-center">回放信号</th>
                  <th class="text-center">到期样本</th>
                  <th class="text-center">未到期 / 缺失</th>
                  <th class="text-center">平均超额</th>
                  <th class="text-center">跑赢比例</th>
                  <th class="text-center">t 统计</th>
                  <th class="text-left">结论</th>
                  <th class="text-left">样本达标</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in compare.rows" :key="c.key" class="border-b border-edge/50" :class="c.sufficient ? '' : 'opacity-60'">
                  <td class="py-1.5 text-left">
                    <div class="text-gray-200">{{ c.label }}</div>
                    <div class="text-[10px] text-gray-500 max-w-[280px] truncate" :title="c.description">{{ c.description }}</div>
                  </td>
                  <td class="text-center text-gray-300">{{ c.signalCount }}</td>
                  <td class="text-center text-gray-300">{{ c.reviewed }}</td>
                  <td class="text-center text-gray-500">{{ c.pending }} / {{ c.invalid }}</td>
                  <td class="text-center font-medium" :class="excessClass(c.avgExcess)">{{ pct(c.avgExcess) }}</td>
                  <td class="text-center" :class="c.winRate !== null && c.winRate > 0.5 ? 'text-red-400' : 'text-gray-400'">{{ pct(c.winRate, 1) }}</td>
                  <td class="text-center text-gray-400">{{ num(c.tStat) }}</td>
                  <td class="text-left">
                    <span class="text-[10px] px-1.5 py-0.5 rounded border" :class="groupVerdictBadge(c.verdict)">{{ c.verdictLabel }}</span>
                  </td>
                  <td class="text-left">
                    <span
                      class="text-[10px] px-1.5 py-0.5 rounded border"
                      :class="c.sufficient ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10' : 'border-amber-500/35 text-amber-300/90 bg-amber-500/5'"
                    >{{ c.sufficient ? '达标' : '样本不足' }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="text-[11px] text-gray-500 mt-2 leading-relaxed">
            · 出现过的结论档位：{{ compare.verdictSpread.length ? compare.verdictSpread.join(' / ') : '—' }}
            （保守一票否决：任一组样本不足即整体「证据不足」）。
            <template v-if="compare.elapsedMs">计算耗时 {{ (compare.elapsedMs / 1000).toFixed(1) }} 秒 · 后台线程。</template>
          </p>
          <p class="text-[11px] text-gray-600 mt-2 leading-relaxed border-t border-edge pt-2">{{ compare.method }}</p>
          <p class="text-[11px] text-amber-300/85 mt-1 leading-relaxed">{{ compare.disclaimer }}</p>
        </template>
        <p v-else class="text-xs text-gray-500 py-5 text-center leading-relaxed">
          还没跑过配置对比。点「跑一次」对同一批历史日各回放三组系统预设配置，看结论是否随配置漂移；
          整段在后台线程完成、<b class="text-gray-400">纯内存不落库</b>，不改动任何冻结记录、不稀释真实 live 记录。
        </p>
      </section>

      <!-- v0.9.34 B · 冻结批次口径体检（按数据快照时间分段，纯数据质量提示、绝不改收益口径） -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <h2 class="text-sm font-semibold text-gray-200">
            冻结批次口径体检 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">v0.9.34</span>
          </h2>
          <span class="ml-auto text-[11px] text-gray-500">
            共 {{ result.vintage.batchCount }} 个冻结批次 · {{ result.vintage.totalRecords }} 条记录
            <template v-if="result.vintage.sourceFilter !== 'all'"> · 当前筛选 {{ result.vintage.sourceFilter === 'live' ? '仅 live' : '仅 replay' }}</template>
          </span>
        </div>

        <!-- 醒目：这是数据质量体检，不是收益对比 / 排行榜 -->
        <div class="rounded-lg border border-sky-500/35 bg-sky-500/5 px-3 py-2 text-[11px] text-sky-300/90 leading-relaxed mb-3">
          <b>这是数据质量体检，不是收益对比、更不是批次排行榜。</b>下表<b class="text-sky-200">不产出超额 / 胜率 / 结论</b>、
          不按表现排序、<b class="text-sky-200">绝不改动记分卡任何一个收益数字</b>，只按「冻结写入时刻」把记录分批、
          给数据完整性提示（如偏差 / 未到期 / 数据缺失 / 混合来源）。{{ result.vintage.caveat }}
        </div>

        <p class="text-[11px] text-sky-300/90 px-1 mb-3 leading-relaxed">· 观察：{{ result.vintage.observation }}</p>

        <div v-if="result.vintage.cohorts.length" class="overflow-auto max-h-[320px]">
          <table class="w-full text-xs whitespace-nowrap">
            <thead class="text-gray-400 sticky top-0 bg-panel2">
              <tr class="border-b border-edge">
                <th class="py-1.5 text-left">冻结时刻（数据快照）</th>
                <th class="text-center">条数</th>
                <th class="text-center">到期 / 未到期 / 缺失</th>
                <th class="text-center">冻结价偏差&gt;1%</th>
                <th class="text-center">live / replay</th>
                <th class="text-center">基准日范围</th>
                <th class="text-left">数据质量提示</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in result.vintage.cohorts" :key="c.batchKey" class="border-b border-edge/50 align-top">
                <td class="py-1.5 text-gray-300">{{ vintageLabel(c.capturedAt) }}</td>
                <td class="text-center text-gray-300">{{ c.total }}</td>
                <td class="text-center text-gray-400">{{ c.reviewed }} / {{ c.pending }} / {{ c.invalid }}</td>
                <td class="text-center" :class="c.priceMismatch > 0 ? 'text-amber-300' : 'text-gray-500'">{{ c.priceMismatch }}</td>
                <td class="text-center text-gray-400">{{ c.live }} / {{ c.replay }}</td>
                <td class="text-center text-gray-500">{{ cohortAsOfRange(c) }}</td>
                <td class="text-left max-w-[360px]">
                  <p v-for="(f, i) in c.flags" :key="i" class="text-[10px] text-gray-400 leading-relaxed mb-0.5">· {{ f }}</p>
                  <span v-if="!c.flags.length" class="text-[10px] text-gray-600">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="text-xs text-gray-500 py-4 text-center">当前筛选下还没有冻结记录，无从体检。冻结或重放之后，这里会按「冻结写入时刻」把记录分成批次。</p>
        <p class="text-[11px] text-gray-600 mt-2 leading-relaxed border-t border-edge pt-2">{{ result.vintage.method }}</p>
        <p class="text-[11px] text-amber-300/85 mt-1 leading-relaxed">{{ result.vintage.disclaimer }}</p>
      </section>

      <!-- 样本构成 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <h2 class="text-sm font-semibold text-gray-200 mb-2">样本构成（按基准日）</h2>
        <div v-if="result.byAsOf.length" class="flex flex-wrap gap-2">
          <span
            v-for="a in result.byAsOf"
            :key="a.asOf"
            class="text-[11px] px-2 py-1 rounded border border-edge bg-panel text-gray-300"
          >{{ a.asOf }} · {{ a.count }} 条</span>
        </div>
        <p v-else class="text-xs text-gray-500">还没有冻结任何信号。先点「冻结当前选股信号」，或用「生成历史复盘样本」凑一批诊断样本。</p>
      </section>

      <!-- 逐条明细 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center justify-between mb-2">
          <h2 class="text-sm font-semibold text-gray-200">逐条复盘明细</h2>
          <span class="text-[11px] text-gray-500">
            共 {{ result.rows.length }} 条{{ result.rows.length > shownRows.length ? `，仅显示前 ${shownRows.length} 条` : '' }}
          </span>
        </div>
        <div class="overflow-auto max-h-[460px]">
          <table class="w-full text-xs whitespace-nowrap">
            <thead class="text-gray-400 sticky top-0 bg-panel2">
              <tr class="border-b border-edge">
                <th class="py-1.5 text-left">基准日</th>
                <th class="text-left">来源</th>
                <th class="text-left">代码 / 名称</th>
                <th class="text-left">策略</th>
                <th>评分</th>
                <th>冻结价</th>
                <th>终点日</th>
                <th>前向收益</th>
                <th>等权基准</th>
                <th>超额</th>
                <th>状态 / 说明</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in shownRows" :key="r.id" class="border-b border-edge/50">
                <td class="py-1.5 text-gray-400">{{ r.asOf }}</td>
                <td class="text-left">
                  <span
                    class="text-[10px] px-1.5 py-0.5 rounded border"
                    :class="r.source === 'live' ? 'border-sky-500/35 text-sky-300' : 'border-amber-500/35 text-amber-300'"
                  >{{ r.source }}</span>
                </td>
                <td class="text-left">
                  <span class="text-gray-200">{{ r.name }}</span>
                  <span class="text-gray-500 ml-1">{{ r.code }}</span>
                </td>
                <td class="text-left text-gray-400">{{ r.strategyId }}</td>
                <td class="text-center text-gray-400">{{ fixed(r.score, 0) }}</td>
                <td class="text-center text-gray-400">{{ fixed(r.frozenPrice) }}</td>
                <td class="text-center text-gray-500">{{ r.endDate ?? '—' }}</td>
                <td class="text-center" :class="excessClass(r.forwardReturn)">{{ pct(r.forwardReturn) }}</td>
                <td class="text-center text-sky-400">{{ pct(r.benchmarkReturn) }}</td>
                <td class="text-center font-medium" :class="excessClass(r.excess)">{{ pct(r.excess) }}</td>
                <td class="text-left max-w-[260px] truncate" :title="r.note || r.reason">
                  <span v-if="r.status === 'reviewed'" :class="r.hit ? 'text-red-400' : 'text-green-400'">
                    {{ r.hit ? '跑赢' : '跑输' }}
                  </span>
                  <span v-else-if="r.status === 'pending'" class="text-amber-300/90">未到期 · {{ r.note }}</span>
                  <span v-else class="text-gray-500">数据缺失 · {{ r.note }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="!result.rows.length" class="text-xs text-gray-500 py-6 text-center">
          暂无冻结记录。冻结或重放之后，这里会逐条列出「当时说了什么 → 后来真实走成什么样」。
        </p>
      </section>

      <!-- 口径与免责 -->
      <section class="bg-panel2 border border-edge rounded-xl p-4 space-y-2 text-[11px] leading-relaxed text-gray-500">
        <h2 class="text-sm font-semibold text-gray-300">口径披露（原样展示，不粉饰）</h2>
        <p v-for="(n, i) in result.notes" :key="i">· {{ n }}</p>
        <div class="border-t border-edge pt-2"><b class="text-gray-300">汇总方法：</b>{{ result.method }}</div>
        <div class="border-t border-edge pt-2 text-amber-300/90"><b>免责声明：</b>{{ result.disclaimer }}</div>
      </section>
    </template>

    <section v-else-if="!loading && !errorMsg" class="bg-panel2 border border-edge rounded-xl p-8 text-center text-gray-500 text-sm">
      点「刷新复盘」读取记分卡；若还没有冻结记录，先点「冻结当前选股信号」或「生成历史复盘样本」。
    </section>
  </div>
</template>
