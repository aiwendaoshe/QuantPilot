<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { quantApi } from '../api/quantApi';
import type {
  HealthStatus,
  HealthVerdict,
  StrategyHealthResult,
  ToolSnapshot,
  ToolResultMeta,
} from '@shared/types/strategyHealth';

const result = ref<StrategyHealthResult | null>(null);
const loading = ref(false);
const errorMsg = ref('');

async function refresh(): Promise<void> {
  loading.value = true;
  errorMsg.value = '';
  try {
    // 纯读「最近一次结论」，毫秒级；不会触发全市场扫描或重跑回测。
    // v0.9.65：结论已带持久化，重启后版本一致仍可恢复。
    result.value = await quantApi().invoke('health:strategy');
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void refresh());

/** 状态灯：文字 + 颜色双编码。刻意不用「红=涨」的股价语义，图例里写明与涨跌无关 */
const STATUS_META: Record<HealthStatus, { label: string; dot: string; text: string; border: string; bg: string }> = {
  green: {
    label: '未见问题',
    dot: 'bg-emerald-400',
    text: 'text-emerald-300',
    border: 'border-emerald-500/40',
    bg: 'bg-emerald-500/5',
  },
  yellow: {
    label: '存疑 / 未证实',
    dot: 'bg-amber-400',
    text: 'text-amber-300',
    border: 'border-amber-500/40',
    bg: 'bg-amber-500/5',
  },
  red: {
    label: '明确有问题',
    dot: 'bg-red-400',
    text: 'text-red-300',
    border: 'border-red-500/40',
    bg: 'bg-red-500/5',
  },
  unknown: {
    label: '未评估',
    dot: 'bg-gray-500',
    text: 'text-gray-400',
    border: 'border-edge',
    bg: 'bg-panel2',
  },
};

const VERDICT_META: Record<HealthVerdict, { text: string; border: string; bg: string; badge: string }> = {
  'not-recommended': {
    text: 'text-red-300',
    border: 'border-red-500/45',
    bg: 'bg-red-500/10',
    badge: 'bg-red-500/20 text-red-300 border-red-500/40',
  },
  insufficient: {
    text: 'text-gray-200',
    border: 'border-gray-500/45',
    bg: 'bg-gray-500/10',
    badge: 'bg-gray-500/20 text-gray-300 border-gray-500/40',
  },
  caution: {
    text: 'text-amber-300',
    border: 'border-amber-500/45',
    bg: 'bg-amber-500/10',
    badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  },
  'no-red-flags': {
    text: 'text-emerald-300',
    border: 'border-emerald-500/45',
    bg: 'bg-emerald-500/10',
    badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
  },
};

const overallMeta = computed(() =>
  result.value ? VERDICT_META[result.value.overall.verdict] : VERDICT_META.insufficient,
);
const statusOf = (s: HealthStatus) => STATUS_META[s];

const generatedLabel = computed(() => {
  if (!result.value) return '';
  const d = new Date(result.value.generatedAt);
  return Number.isNaN(d.getTime()) ? result.value.generatedAt : d.toLocaleString('zh-CN');
});

const toolCards = computed<{ key: string; title: string; snap: ToolSnapshot; meta?: ToolResultMeta }[]>(() => {
  if (!result.value) return [];
  const t = result.value.tools;
  const m = result.value.toolMeta ?? {};
  return [
    { key: 'resonance', title: '共振榜 · 当前技术状态', snap: t.resonance, meta: m.resonance },
    { key: 'walkForward', title: '样本外检验 · 历史超额', snap: t.walkForward, meta: m.walkForward },
    { key: 'paramRobustness', title: '参数稳健性 · 过拟合诊断', snap: t.paramRobustness, meta: m.paramRobustness },
  ];
});

function timeLabel(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN');
}

/** v0.9.65：把「为什么是未评估 / 这条结论从哪来」直接摆在卡片上，不再让用户猜 */
function metaLabel(m?: ToolResultMeta): string {
  if (!m) return '';
  switch (m.source) {
    case 'memory': return '来源：本次运行（内存）';
    case 'disk': return `来源：上次运行（重启后恢复）· ${timeLabel(m.savedAt)}`;
    case 'stale': return `上次结论已因数据更新作废（${timeLabel(m.savedAt)}），需到对应页面重跑`;
    case 'none': return '尚未运行过对应工具';
    default: return '';
  }
}
</script>

<template>
  <div class="space-y-4 max-w-[1400px] mx-auto">
    <!-- 标题 -->
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-xl font-bold">策略健康度总览</h1>
        <p class="text-xs text-gray-500 mt-0.5">
          把「今天的技术状态 · 历史上有没有真超额 · 换参数是不是过拟合」汇成一页，回答一句话：这个策略现在到底能不能用。
        </p>
      </div>
      <div class="flex items-center gap-3">
        <span v-if="generatedLabel" class="text-[11px] text-gray-500">汇总于 {{ generatedLabel }}</span>
        <button
          @click="refresh"
          :disabled="loading"
          class="px-3 py-1.5 rounded-lg border border-panel2 text-sm hover:bg-panel2 disabled:opacity-50"
        >
          {{ loading ? '读取中…' : '刷新汇总' }}
        </button>
      </div>
    </div>

    <div v-if="errorMsg" class="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">
      读取失败：{{ errorMsg }}
    </div>

    <template v-if="result">
      <!-- 综合结论：最醒目的一张卡 -->
      <section class="rounded-xl border p-5" :class="[overallMeta.border, overallMeta.bg]">
        <div class="flex items-start gap-3">
          <span
            class="shrink-0 px-2.5 py-1 rounded-lg border text-xs font-bold"
            :class="overallMeta.badge"
          >{{ result.overall.verdictLabel }}</span>
          <div class="min-w-0">
            <h2 class="text-lg font-bold" :class="overallMeta.text">{{ result.overall.headline }}</h2>
            <p class="text-[11px] text-gray-500 mt-1">
              已评估 {{ result.overall.assessedCount }}/{{ result.overall.totalChecks }} 项 ·
              判定口径：关键检验缺失即证据不足，alpha 或参数稳健性亮红灯即一票否决
            </p>
          </div>
        </div>

        <div class="grid md:grid-cols-2 gap-4 mt-4">
          <div class="bg-panel/60 border border-edge rounded-lg p-3">
            <div class="text-xs font-semibold text-gray-300 mb-2">判定依据（含真实实证数字）</div>
            <ul class="space-y-1.5 text-xs text-gray-400 leading-relaxed">
              <li v-for="(r, i) in result.overall.reasons" :key="i" class="flex gap-1.5">
                <span class="text-gray-600 shrink-0">{{ i + 1 }}.</span><span>{{ r }}</span>
              </li>
            </ul>
          </div>
          <div class="bg-panel/60 border border-edge rounded-lg p-3">
            <div class="text-xs font-semibold text-gray-300 mb-2">接下来该做什么</div>
            <ul class="space-y-1.5 text-xs text-gray-400 leading-relaxed">
              <li v-for="(w, i) in result.overall.whatToDo" :key="i" class="flex gap-1.5">
                <span class="text-accent shrink-0">→</span><span>{{ w }}</span>
              </li>
            </ul>
          </div>
        </div>

        <div
          v-if="result.overall.missingChecks.length > 0"
          class="mt-3 text-xs text-amber-300/90 bg-amber-500/5 border border-amber-500/25 rounded-lg px-3 py-2"
        >
          还没跑：{{ result.overall.missingChecks.join('、') }}。
          <b>「没跑过」不算合格</b>——本页不会替你猜，请到对应页面跑一次再回来。
        </div>
      </section>

      <!-- 四维度体检 -->
      <section>
        <div class="flex items-center justify-between mb-2">
          <h2 class="text-sm font-bold text-gray-200">四项体检</h2>
          <div class="text-[11px] text-gray-500">
            状态灯与股价涨跌无关：
            <span class="text-emerald-300">绿=未见问题</span> ·
            <span class="text-amber-300">黄=存疑</span> ·
            <span class="text-red-300">红=明确有问题</span> ·
            <span class="text-gray-400">灰=未评估</span>
          </div>
        </div>
        <!-- v0.9.65：把「跑错页面不会更新」的歧义明写出来 -->
        <div class="mb-3 text-[11px] leading-relaxed text-gray-500 bg-panel2 border border-edge rounded-lg px-3 py-2">
          除「数据体检」实时读取外，另外三项只认<b class="text-gray-300">对应工具页</b>的最近一次结论：
          历史超额认「样本外检验」页（<b class="text-gray-300">普通「回测」页不计入</b>）、
          当前技术状态认「共振榜」页（<b class="text-gray-300">仪表盘「多策略共振池」不计入</b>）、
          参数稳健性认「参数稳健性」页。结论已支持<b class="text-gray-300">重启后恢复</b>；
          数据更新后旧结论会自动判为过期，需重跑。本页只读，不会替你重算。
        </div>
        <div class="grid md:grid-cols-2 gap-3">
          <div
            v-for="d in result.dimensions"
            :key="d.key"
            class="rounded-xl border p-4 flex flex-col"
            :class="[statusOf(d.status).border, statusOf(d.status).bg]"
          >
            <div class="flex items-center gap-2">
              <span class="w-2.5 h-2.5 rounded-full shrink-0" :class="statusOf(d.status).dot" />
              <span class="text-sm font-bold text-gray-200">{{ d.label }}</span>
              <span class="text-[11px] font-medium ml-auto" :class="statusOf(d.status).text">
                {{ statusOf(d.status).label }}
              </span>
              <span
                v-if="d.advisoryOnly"
                class="text-[10px] px-1.5 py-0.5 rounded border border-edge text-gray-500"
                title="该维度仅供参考，不参与绿灯判定"
              >仅供参考</span>
            </div>

            <p class="text-xs mt-2 leading-relaxed" :class="statusOf(d.status).text">{{ d.summary }}</p>

            <ul v-if="d.evidence.length" class="mt-2 space-y-0.5 text-[11px] text-gray-500 leading-relaxed">
              <li v-for="(e, i) in d.evidence" :key="i">· {{ e }}</li>
            </ul>
            <p v-else class="mt-2 text-[11px] text-gray-600 italic">尚无数据（这项还没跑过）</p>

            <div class="mt-auto pt-3 flex items-center justify-between gap-2">
              <span class="text-[11px] text-gray-500 leading-snug">{{ d.actionHint }}</span>
              <RouterLink
                :to="d.link"
                class="shrink-0 px-2.5 py-1 rounded-lg border border-panel2 text-[11px] hover:bg-panel2"
              >{{ d.linkLabel }} →</RouterLink>
            </div>
          </div>
        </div>
      </section>

      <!-- 三个工具的最近一次结论快照 -->
      <section>
        <h2 class="text-sm font-bold text-gray-200 mb-2">三个工具 · 最近一次结论</h2>
        <div class="grid md:grid-cols-3 gap-3">
          <div v-for="c in toolCards" :key="c.key" class="rounded-xl border border-edge bg-panel2 p-4 flex flex-col">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-bold text-gray-200">{{ c.title }}</span>
              <span
                class="text-[10px] px-1.5 py-0.5 rounded border"
                :class="c.snap.assessed ? 'border-emerald-500/30 text-emerald-300' : 'border-edge text-gray-500'"
              >{{ c.snap.assessed ? '已评估' : '未评估' }}</span>
            </div>
            <!-- v0.9.65：来源/时刻/过期，明示「为什么没更新」 -->
            <div
              class="text-[11px] mt-1.5"
              :class="c.meta?.stale ? 'text-amber-300' : 'text-gray-500'"
            >{{ metaLabel(c.meta) }}</div>
            <div class="text-[11px] text-gray-500 mt-1">
              <template v-if="c.snap.strategyName">策略：{{ c.snap.strategyName }}</template>
              <template v-else>全市场扫描（无策略概念）</template>
              <template v-if="c.snap.startDate"> · {{ c.snap.startDate }} ~ {{ c.snap.endDate }}</template>
            </div>
            <p class="text-xs text-gray-300 mt-2 leading-relaxed">{{ c.snap.headline }}</p>
            <div v-if="c.snap.metrics.length" class="mt-2 grid grid-cols-2 gap-x-2 gap-y-1">
              <div v-for="m in c.snap.metrics" :key="m.label" class="min-w-0">
                <div class="text-[10px] text-gray-500 truncate">{{ m.label }}</div>
                <div class="text-xs text-gray-200 font-medium truncate">{{ m.value }}</div>
              </div>
            </div>
            <div v-if="c.snap.verdictLabel" class="text-[11px] text-amber-300/90 mt-2">
              结论：{{ c.snap.verdictLabel }}
            </div>
            <RouterLink
              :to="c.snap.link"
              class="mt-auto pt-3 text-[11px] text-accent hover:underline"
            >{{ c.snap.linkLabel }} →</RouterLink>
          </div>
        </div>
      </section>

      <!-- 数据体检明细 -->
      <section class="rounded-xl border border-edge bg-panel2 p-4">
        <h2 class="text-sm font-bold text-gray-200 mb-3">数据体检明细</h2>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-2 text-xs">
          <div><span class="text-gray-500">标的 / 带K线：</span><span class="text-gray-200">{{ result.dataCheck.stockCount }} / {{ result.dataCheck.poolCount }}</span></div>
          <div><span class="text-gray-500">日K总数：</span><span class="text-gray-200">{{ result.dataCheck.barCount.toLocaleString() }}</span></div>
          <div><span class="text-gray-500">区间：</span><span class="text-gray-200">{{ result.dataCheck.barFrom ?? '—' }} ~ {{ result.dataCheck.barTo ?? '—' }}</span></div>
          <div><span class="text-gray-500">距今天数：</span><span class="text-gray-200">{{ result.dataCheck.stalenessDays === null ? '无法计算' : result.dataCheck.stalenessDays + ' 天' }}</span></div>
          <div><span class="text-gray-500">数据源：</span><span class="text-gray-200">{{ result.dataCheck.dataSource ?? '未记录' }}</span></div>
          <div><span class="text-gray-500">复权口径：</span><span class="text-gray-200">{{ result.dataCheck.adjust ?? '未记录' }}</span></div>
          <div><span class="text-gray-500">成交额覆盖：</span><span class="text-gray-200">{{ result.dataCheck.amountCoverage === null ? '未统计' : (result.dataCheck.amountCoverage * 100).toFixed(1) + '%' }}</span></div>
          <div><span class="text-gray-500">选股池上限：</span><span class="text-gray-200">{{ result.dataCheck.poolLimit === 0 ? '全市场' : result.dataCheck.poolLimit + ' 只' }}</span></div>
        </div>
        <p class="text-[11px] text-gray-500 mt-3">
          提示：数据体检实时读取，所以每次刷新都会变；另三项读的是工具「最近一次结论」。
          想更新结论，请到对应页面重新运行，再回来点「刷新汇总」。本页不会静默重算，也不拿过期结论充数。
        </p>
      </section>

      <!-- 口径与免责 -->
      <section class="rounded-xl border border-edge bg-panel2 p-4 space-y-2 text-[11px] leading-relaxed text-gray-500">
        <div><b class="text-gray-300">聚合口径：</b>{{ result.method }}</div>
        <div class="border-t border-edge pt-2 text-amber-300/90"><b>免责声明：</b>{{ result.disclaimer }}</div>
      </section>
    </template>

    <div v-else-if="!loading && !errorMsg" class="rounded-xl border border-edge bg-panel2 p-8 text-center text-sm text-gray-400">
      暂无汇总结果，点「刷新汇总」重试。
    </div>
  </div>
</template>
