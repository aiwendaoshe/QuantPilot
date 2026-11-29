<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, nextTick } from 'vue';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import { quantApi } from '../api/quantApi';
import type { BacktestOptions } from '@shared/types/backtest';
import type { StrategyId } from '@shared/types/signal';
import type { StrategyMeta } from '@shared/types/strategy';
import type { WalkForwardResult, WalkForwardWindow } from '@shared/types/walkForward';

const strategies = ref<StrategyMeta[]>([]);
const strategyId = ref<StrategyId | ''>('');
const running = ref(false);
const errorMsg = ref('');
const result = ref<WalkForwardResult | null>(null);

function dateOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

const startDate = ref(dateOffset(365 * 3));
const endDate = ref(dateOffset(1));
const windowMonths = ref(6);
const benchmarkRuns = ref(3);
const includeEqualWeight = ref(true);
/** 回测池上限：越大越可靠但越慢；散步式诊断默认 150 只 */
const poolLimit = ref(150);

const opts = reactive<BacktestOptions>({
  initialCapital: 100_000,
  commissionRate: 0.00025,
  stampTaxRate: 0.001,
  minCommission: 5,
  slippage: 0.001,
  stopLossPct: 0.07,
  takeProfitPct: 0,
  tPlusOne: true,
  holdDays: 10,
  respectLimitUpDown: true,
  riskFreeRate: 0.02,
});

const resultName = computed(
  () => strategies.value.find((s) => s.id === strategyId.value)?.name ?? strategyId.value,
);

async function run(): Promise<void> {
  errorMsg.value = '';
  if (!strategyId.value) {
    errorMsg.value = '请选择策略';
    return;
  }
  if (!startDate.value || !endDate.value || startDate.value >= endDate.value) {
    errorMsg.value = '请填写有效的起止日期（开始早于结束）';
    return;
  }
  running.value = true;
  try {
    result.value = await quantApi().invoke('walkforward:run', {
      strategyId: strategyId.value as StrategyId,
      config: {
        startDate: startDate.value,
        endDate: endDate.value,
        windowMonths: windowMonths.value,
        benchmarkRuns: benchmarkRuns.value,
        includeEqualWeight: includeEqualWeight.value,
        options: { ...opts },
        poolLimit: poolLimit.value,
      },
    });
    await nextTick();
    renderChart();
  } catch (e) {
    errorMsg.value = `检验失败：${String(e)}`;
  } finally {
    running.value = false;
  }
}

// ---- 净值对比图（三条线统一归一到 100，起点对齐）----
const chartEl = ref<HTMLDivElement | null>(null);
let chart: echarts.ECharts | null = null;

function seriesValues(
  curve: { date: string; equity: number }[],
  dates: string[],
  initial: number,
): (number | null)[] {
  const m = new Map(curve.map((p) => [p.date, p.equity]));
  return dates.map((d) => {
    const v = m.get(d);
    return v === undefined || initial <= 0 ? null : +((v / initial) * 100).toFixed(2);
  });
}

function renderChart(): void {
  const r = result.value;
  if (!chartEl.value || !r) return;
  if (!chart) chart = echarts.init(chartEl.value);
  const dates = r.strategyCurve.map((p) => p.date);
  const initial = r.initialCapital;
  const series: EChartsOption['series'] = [
    {
      name: `策略（${resultName.value}）`,
      type: 'line',
      data: seriesValues(r.strategyCurve, dates, initial),
      showSymbol: false,
      lineStyle: { color: '#ef4444', width: 2 },
      itemStyle: { color: '#ef4444' },
    },
  ];
  if (r.equalWeightCurve.length) {
    series.push({
      name: '等权买入持有',
      type: 'line',
      data: seriesValues(r.equalWeightCurve, dates, initial),
      showSymbol: false,
      lineStyle: { color: '#38bdf8', width: 1.5 },
      itemStyle: { color: '#38bdf8' },
    });
  }
  if (r.randomCurve.length) {
    series.push({
      name: `随机选股（${r.benchmarkRuns} 次均值）`,
      type: 'line',
      data: seriesValues(r.randomCurve, dates, initial),
      showSymbol: false,
      lineStyle: { color: '#64748b', width: 1.2, type: 'dashed' },
      itemStyle: { color: '#64748b' },
    });
  }
  const option: EChartsOption = {
    backgroundColor: 'transparent',
    animation: false,
    tooltip: { trigger: 'axis', backgroundColor: '#1a212e', borderColor: '#2a3342', textStyle: { color: '#e2e8f0' } },
    legend: { top: 4, textStyle: { color: '#94a3b8' }, inactiveColor: '#475569' },
    grid: { left: 52, right: 18, top: 38, bottom: 30 },
    xAxis: {
      type: 'category',
      data: dates,
      axisLine: { lineStyle: { color: '#2a3342' } },
      axisLabel: { color: '#94a3b8', fontSize: 10 },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLabel: { color: '#94a3b8', fontSize: 10, formatter: '{value}' },
      splitLine: { lineStyle: { color: '#2a3342' } },
    },
    series,
  };
  chart.setOption(option, true);
  chart.resize();
}

watch(
  () => result.value,
  () => void nextTick(renderChart),
);
onMounted(async () => {
  strategies.value = await quantApi().invoke('strategy:list');
  if (!strategyId.value && strategies.value.length) strategyId.value = strategies.value[0]!.id;
});
onBeforeUnmount(() => {
  chart?.dispose();
  chart = null;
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
function excessClass(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'text-gray-500';
  return v > 0 ? 'text-red-400' : v < 0 ? 'text-green-400' : 'text-gray-400';
}
const verdictMeta = computed(() => {
  const v = result.value?.alpha.vsEqualWeight?.verdict;
  if (v === 'positive') return { label: '样本外偏强', cls: 'border-red-500/50 bg-red-500/10 text-red-300' };
  if (v === 'negative') return { label: '样本外偏弱', cls: 'border-green-500/50 bg-green-500/10 text-green-300' };
  if (v === 'insufficient') return { label: '样本不足', cls: 'border-gray-500/50 bg-gray-500/10 text-gray-300' };
  return { label: '无显著超额', cls: 'border-amber-500/50 bg-amber-500/10 text-amber-300' };
});
const sortedWindows = computed<WalkForwardWindow[]>(() =>
  result.value ? [...result.value.windows].sort((a, b) => a.index - b.index) : [],
);
</script>

<template>
  <div class="p-4 space-y-4">
    <header>
      <h1 class="text-xl font-bold">Walk-forward 样本外检验</h1>
      <p class="text-xs text-gray-400 mt-1">
        滚动窗口逐段回测 + 等权/随机双基准 —— 用历史样本挤掉策略收益的水分。<span class="text-amber-400">这是统计诊断，不是涨跌预测。</span>
      </p>
    </header>

    <!-- 配置区 -->
    <section class="bg-panel2 border border-edge rounded-xl p-3">
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">策略</span>
          <select v-model="strategyId" class="bg-panel border border-edge rounded px-2 py-1.5">
            <option v-for="s in strategies" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">起始日期</span>
          <input v-model="startDate" type="date" class="bg-panel border border-edge rounded px-2 py-1.5" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">结束日期</span>
          <input v-model="endDate" type="date" class="bg-panel border border-edge rounded px-2 py-1.5" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">窗口长度</span>
          <select v-model.number="windowMonths" class="bg-panel border border-edge rounded px-2 py-1.5">
            <option :value="3">3 个月</option>
            <option :value="6">6 个月</option>
            <option :value="12">12 个月</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">随机基准次数</span>
          <select v-model.number="benchmarkRuns" class="bg-panel border border-edge rounded px-2 py-1.5">
            <option :value="0">不跑</option>
            <option :value="3">3 次</option>
            <option :value="6">6 次</option>
            <option :value="12">12 次</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">取池上限</span>
          <input v-model.number="poolLimit" type="number" min="50" max="500" step="50" class="bg-panel border border-edge rounded px-2 py-1.5" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">持仓上限（交易日）</span>
          <input v-model.number="opts.holdDays" type="number" min="1" max="60" class="bg-panel border border-edge rounded px-2 py-1.5" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-gray-400 text-xs">止损比例</span>
          <input v-model.number="opts.stopLossPct" type="number" min="0.01" max="0.5" step="0.01" class="bg-panel border border-edge rounded px-2 py-1.5" />
        </label>
      </div>
      <div class="flex items-center gap-4 mt-3 text-sm">
        <label class="flex items-center gap-1.5 text-gray-300">
          <input v-model="includeEqualWeight" type="checkbox" class="accent-amber-500" /> 等权买入持有基准
        </label>
        <button
          class="px-4 py-1.5 rounded-lg bg-accent text-black font-medium disabled:opacity-50"
          :disabled="running"
          @click="run"
        >
          {{ running ? '正在后台计算（约 1 分钟）…' : '开始检验' }}
        </button>
        <span v-if="errorMsg" class="text-red-400 text-xs">{{ errorMsg }}</span>
      </div>
      <p class="text-[11px] text-gray-500 mt-2">
        计算在后台线程执行，界面不会卡住；同一组参数与数据会命中缓存，不必重复等待。取池上限越大越可靠，但也越慢。
      </p>
    </section>

    <template v-if="result">
      <!-- 结论卡 -->
      <section class="border rounded-xl p-4" :class="verdictMeta.cls">
        <div class="flex items-center gap-3">
          <span class="text-lg font-bold px-2 py-0.5 rounded border border-current">{{ verdictMeta.label }}</span>
          <span class="text-xs opacity-80">{{ result.windows.length }} 个滚动窗口 · {{ result.totalTradingDays }} 个交易日 · {{ result.strategyName }}</span>
        </div>
        <p class="mt-2 text-sm leading-relaxed">{{ result.alpha.conclusion }}</p>
      </section>

      <!-- 指标对比卡 -->
      <section class="grid grid-cols-2 md:grid-cols-4 gap-2">
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">策略样本外总收益</div>
          <div class="text-lg font-bold" :class="result.summary.strategy.totalReturn > 0 ? 'text-red-400' : 'text-green-400'">
            {{ pct(result.summary.strategy.totalReturn) }}
          </div>
          <div class="text-[10px] text-gray-500">年化 {{ pct(result.summary.strategy.annualizedReturn) }}</div>
        </div>
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">等权市场基准</div>
          <div class="text-lg font-bold text-sky-400">{{ pct(result.summary.equalWeight?.totalReturn ?? null) }}</div>
          <div class="text-[10px] text-gray-500">年化 {{ pct(result.summary.equalWeight?.annualizedReturn ?? null) }}</div>
        </div>
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">相对等权年化超额</div>
          <div class="text-lg font-bold" :class="excessClass(result.alpha.vsEqualWeight?.annualizedExcess ?? null)">
            {{ pct(result.alpha.vsEqualWeight?.annualizedExcess ?? null) }}
          </div>
          <div class="text-[10px] text-gray-500">t = {{ num(result.alpha.vsEqualWeight?.tStat ?? null) }}</div>
        </div>
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">策略夏普 / 最大回撤</div>
          <div class="text-lg font-bold">{{ num(result.summary.strategy.sharpe) }}</div>
          <div class="text-[10px] text-gray-500">回撤 {{ pct(result.summary.strategy.maxDrawdown) }} · {{ result.summary.strategy.totalTrades }} 笔</div>
        </div>
      </section>

      <!-- 净值曲线 -->
      <section class="bg-panel2 border border-edge rounded-xl p-2">
        <div ref="chartEl" class="w-full h-[300px]"></div>
        <p class="text-[11px] text-gray-500 px-2 pb-1">
          三条线统一归一到 100（起点对齐）。红线=策略样本外净值，蓝线=等权市场，灰虚线=随机选股均值。
        </p>
      </section>

      <!-- 逐窗明细 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <h2 class="text-sm font-semibold mb-2">逐窗口明细</h2>
        <div class="overflow-x-auto">
          <table class="w-full text-xs">
            <thead class="text-gray-400">
              <tr class="border-b border-edge">
                <th class="py-1.5 text-left">#</th>
                <th class="text-left">检验区间</th>
                <th>交易日</th>
                <th>策略收益</th>
                <th>等权</th>
                <th>随机</th>
                <th>随机±</th>
                <th>超额(vs等权)</th>
                <th>交易</th>
                <th>胜率</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="w in sortedWindows" :key="w.index" class="border-b border-edge/50">
                <td class="py-1.5 text-gray-500">{{ w.index }}</td>
                <td>{{ w.testStart }} ~ {{ w.testEnd }}</td>
                <td class="text-center">{{ w.tradingDays }}</td>
                <td class="text-center" :class="excessClass(w.strategyReturn)">{{ pct(w.strategyReturn) }}</td>
                <td class="text-center text-sky-400">{{ pct(w.equalWeightReturn) }}</td>
                <td class="text-center text-gray-400">{{ pct(w.randomReturn) }}</td>
                <td class="text-center text-gray-500">{{ w.randomStd === null ? '—' : '±' + pct(w.randomStd, 1) }}</td>
                <td class="text-center font-medium" :class="excessClass(w.excessVsEqual)">{{ pct(w.excessVsEqual) }}</td>
                <td class="text-center">{{ w.trades }}</td>
                <td class="text-center">{{ pct(w.winRate, 1) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-gray-500 mt-2">
          随机列若与策略收益接近，说明信号可能只是运气。「随机±」是该窗口多次随机选股的收益标准差：策略超额若落在 ±1 倍标准差内，就无法排除运气因素。
        </p>
      </section>

      <!-- 口径与免责 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3 text-xs text-gray-400 space-y-1.5">
        <h2 class="text-sm font-semibold text-gray-300">口径披露</h2>
        <p v-for="(n, i) in result.notes" :key="i" class="leading-relaxed">· {{ n }}</p>
        <p class="pt-2 border-t border-edge text-amber-300/90 leading-relaxed">{{ result.disclaimer }}</p>
      </section>
    </template>

    <section v-else class="bg-panel2 border border-edge rounded-xl p-8 text-center text-gray-500 text-sm">
      选择策略与区间后点「开始检验」，这里会显示样本外净值、双基准对比与逐窗超额。
    </section>
  </div>
</template>
