<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { useStockStore, UNIVERSE_OPTIONS } from '../stores/stockStore';
import { quantApi } from '../api/quantApi';
import type { StrategyHealthResult } from '@shared/types/strategyHealth';
import StockCard from '../components/StockCard.vue';
import SignalTag from '../components/SignalTag.vue';
import type { Signal } from '@shared/types/signal';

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
const signals = computed(() => store.signals);
/** 评分条基准：用本批最高分做相对刻度（绝对刻度在 30~90 间跳动，条长会失真） */
const maxScore = computed(() => Math.max(1, ...signals.value.map((s) => s.score)));
/** 同一只票被几个策略命中（>1 才显示徽章） */
function hitsOf(s: Signal): number {
  const h = s.extra?.hits;
  return typeof h === 'number' && h > 1 ? h : 0;
}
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
 * 日 K 数据源明示（M6）。
 * 日 K 层锁死腾讯 qfq 且无降级兜底，所以把「出处 + 单点风险」直接写进状态栏，
 * 让用户随时知道库里的 K 线是谁给的，不靠猜。
 */
const dailySourceLabel = computed(() => {
  const map: Record<string, string> = { tencent: '腾讯财经', sina: '新浪财经', tdx: '通达信' };
  const name = map[store.dbStatus.dailySource] ?? store.dbStatus.dailySource;
  return `${name} · ${store.dbStatus.adjust ?? 'qfq'} 复权`;
});
/** 日 K 熔断=降级停摆（M6）：腾讯无兜底，熔断就拉不到，必须显式警示而非静默 */
const dailyDegraded = computed(() => store.dbStatus.degraded);
const dailyBreakerLabel = computed(() =>
  store.dbStatus.dailyBreaker === 'half-open' ? '试探中' : '已熔断',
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
</script>

<template>
  <div>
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
        <h1 class="text-xl font-bold">今日选股 · TOP {{ signals.length }}</h1>
        <p class="text-xs text-gray-500 mt-0.5">
          <template v-if="screenStamp">结果基于 <b class="text-gray-300">{{ screenStamp }}</b></template>
          <template v-else>收盘后运行全部启用策略，按综合评分降序排列，点击卡片查看个股详情。</template>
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
      <!-- 日 K 数据源明示（M6）：锁死腾讯 qfq、无自动降级兜底，熔断时显式警示 -->
      <span
        class="px-1.5 py-0.5 rounded"
        :class="dailyDegraded ? 'bg-warn/15 text-warn' : 'bg-panel1 text-gray-300'"
        :title="
          dailyDegraded
            ? `日 K 源${dailySourceLabel}当前${dailyBreakerLabel}，暂时拉不到新 K 线（日 K 无自动降级兜底）。库内已有数据仍可正常选股。`
            : `日 K 线来自 ${dailySourceLabel}（锁死主源 · 无自动降级兜底）`
        "
      >
        日K源 {{ dailySourceLabel }}{{ dailyDegraded ? ` · ${dailyBreakerLabel}` : '' }}
      </span>
      <span v-if="store.pullMessage" class="text-accent">{{ store.pullMessage }}</span>
    </div>

    <!-- 日 K 源降级警示条（M6）：只在熔断时出现，平时不占版面 -->
    <div
      v-if="dailyDegraded"
      class="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn"
    >
      <b>日 K 数据源{{ dailyBreakerLabel }}</b>：{{ dailySourceLabel }} 当前不可用，
      暂时无法拉取新 K 线。库内已有数据仍可正常选股/回测；待源恢复后点「增量更新数据」补齐。
      <span class="text-warn/80">（日 K 锁死单一主源，暂无自动降级兜底 —— 这是当前数据韧性的已知边界）</span>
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
    <div v-else-if="signals.length === 0" class="text-gray-500 py-20 text-center">
      <template v-if="store.screenMeta">暂无信号（可点击「增量更新数据」拉取行情，或点「重新选股」）</template>
      <template v-else>还没有选股结果，点「重新选股」跑一次；或先「增量更新数据」把行情拉下来。</template>
    </div>
    <div v-else>
      <!-- 结果工具条：条数 + 视图切换（紧凑表格 / 卡片雷达） -->
      <div class="flex items-center justify-between gap-3 mb-2">
        <span class="text-[11px] text-gray-500">
          共 <b class="text-gray-300">{{ signals.length }}</b> 只 · 按综合评分降序 · 点名称进个股详情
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

      <!-- 紧凑表格：一屏可扫 15+ 只，行高 ~30px -->
      <div v-if="viewMode === 'table'" class="rounded-xl border border-edge overflow-hidden">
        <table class="w-full text-[12px] border-collapse">
          <thead>
            <tr class="bg-panel2/70 text-gray-500 text-[11px]">
              <th class="w-9 px-2 py-1.5 text-right font-normal">#</th>
              <th class="px-2 py-1.5 text-left font-normal w-[92px]">代码</th>
              <th class="px-2 py-1.5 text-left font-normal w-[130px]">名称</th>
              <th class="px-2 py-1.5 text-left font-normal w-[132px]">综合评分</th>
              <th class="px-2 py-1.5 text-left font-normal w-[92px]">形态</th>
              <th class="px-2 py-1.5 text-right font-normal w-[80px]">现价</th>
              <th class="px-2 py-1.5 text-left font-normal">触发理由</th>
              <th class="px-2 py-1.5 text-right font-normal w-[86px]">日期</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(s, i) in signals"
              :key="s.code + s.date"
              class="border-t border-edge/60 hover:bg-panel2/50 transition-colors"
            >
              <td class="px-2 py-1 text-right text-gray-600 num">{{ i + 1 }}</td>
              <td class="px-2 py-1 font-mono text-gray-400 whitespace-nowrap">{{ s.code }}</td>
              <td class="px-2 py-1 whitespace-nowrap">
                <RouterLink :to="`/stock/${s.code}`" class="text-gray-100 font-medium hover:text-accent" :title="s.name">
                  {{ s.name || '—' }}
                </RouterLink>
                <span
                  v-if="hitsOf(s)"
                  class="ml-1 text-[9px] px-1 rounded bg-accent/15 text-accent align-middle"
                  :title="String(s.extra?.strategyIds ?? '')"
                >
                  +{{ hitsOf(s) - 1 }}
                </span>
              </td>
              <td class="px-2 py-1">
                <div class="flex items-center gap-1.5">
                  <span class="num font-semibold text-accent text-right w-7 shrink-0">{{ s.score }}</span>
                  <span class="h-1.5 flex-1 min-w-[36px] rounded-full bg-panel2 overflow-hidden">
                    <span
                      class="block h-full bg-accent rounded-full"
                      :style="{ width: `${Math.max(6, Math.round((s.score / maxScore) * 100))}%` }"
                    />
                  </span>
                </div>
              </td>
              <td class="px-2 py-1"><SignalTag :type="s.type" /></td>
              <td class="px-2 py-1 text-right num text-bull whitespace-nowrap">¥{{ s.price.toFixed(2) }}</td>
              <td class="px-2 py-1 text-gray-500">
                <span class="block truncate max-w-[440px]" :title="s.reason">{{ s.reason }}</span>
              </td>
              <td class="px-2 py-1 text-right text-gray-600 num whitespace-nowrap">{{ s.date }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 卡片详情：含评分雷达，适合单只深入看形态 -->
      <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-3">
        <StockCard
          v-for="(s, i) in signals"
          :key="s.code + s.date"
          :signal="s"
          :rank="i + 1"
        />
      </div>
    </div>
  </div>
</template>
