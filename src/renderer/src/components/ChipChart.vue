<script setup lang="ts">
// 筹码分布图（v0.9.21）：横向筹码峰，颜色区分获利盘（红）/套牢盘（绿）。
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import type { ChipDistributionResult } from '@shared/types/ipc';

const props = defineProps<{
  result: ChipDistributionResult;
  height?: string;
}>();

const el = ref<HTMLDivElement | null>(null);
let chart: echarts.ECharts | null = null;

/** 构建 option：y 轴价格（升序），x 轴筹码占比；当前价之下=红(获利)，之上=绿(套牢) */
function buildOption(): EChartsOption {
  const r = props.result;
  // 从低价到高价排列（ECharts category y 轴自下而上）
  const labels = r.bins.map((b) => b.price.toFixed(2));
  const data = r.bins.map((b) => ({
    value: b.ratio,
    itemStyle: {
      color: b.price <= r.currentPrice ? '#ef4444' : '#22c55e',
      opacity: b.price <= r.currentPrice ? 0.85 : 0.7,
    },
  }));
  return {
    animation: false,
    grid: { left: 58, right: 20, top: 16, bottom: 34 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const arr = params as { dataIndex: number }[];
        const i = arr[0]?.dataIndex ?? 0;
        const b = r.bins[i];
        if (!b) return '';
        const state = b.price <= r.currentPrice ? '获利盘' : '套牢盘';
        return `价格 ${b.price.toFixed(2)}<br/>筹码 ${b.ratio.toFixed(2)}% · ${state}`;
      },
    },
    xAxis: {
      type: 'value',
      name: '筹码占比 %',
      nameTextStyle: { color: '#94a3b8', fontSize: 10 },
      axisLabel: { color: '#94a3b8', fontSize: 10 },
      splitLine: { lineStyle: { color: '#2a3342' } },
    },
    yAxis: {
      type: 'category',
      data: labels,
      axisLabel: { color: '#94a3b8', fontSize: 9, interval: Math.max(0, Math.floor(labels.length / 12)) },
      axisLine: { lineStyle: { color: '#2a3342' } },
    },
    series: [
      {
        type: 'bar',
        data,
        barWidth: '92%',
        markLine: {
          symbol: 'none',
          label: { color: '#f59e0b', fontSize: 10, formatter: '{b}' },
          lineStyle: { color: '#f59e0b', width: 1.5, type: 'dashed' },
          data: [
            {
              yAxis: r.currentPrice.toFixed(2),
              name: `现价 ${r.currentPrice.toFixed(2)}`,
            },
            {
              yAxis: r.avgCost.toFixed(2),
              name: `均本 ${r.avgCost.toFixed(2)}`,
              lineStyle: { color: '#38bdf8', width: 1, type: 'dotted' },
              label: { color: '#38bdf8', fontSize: 10 },
            },
          ],
        },
      },
    ],
  };
}

function render(): void {
  if (!el.value) return;
  if (!chart) chart = echarts.init(el.value);
  chart.setOption(buildOption(), true);
  chart.resize();
}

onMounted(render);
watch(() => props.result, render);
onBeforeUnmount(() => {
  chart?.dispose();
  chart = null;
});

/** 统计卡：获利盘 / 平均成本 / 90%区间 / 集中度 */
const stats = computed(() => {
  const r = props.result;
  return {
    profit: r.profitRatio.toFixed(1),
    avg: r.avgCost.toFixed(2),
    low: r.range90.low.toFixed(2),
    high: r.range90.high.toFixed(2),
    conc: (r.concentration90 * 100).toFixed(1),
    peak: r.mainPeakPrice.toFixed(2),
  };
});
</script>

<template>
  <div>
    <div class="flex flex-wrap gap-x-4 gap-y-1 text-[11px] mb-2">
      <span>获利盘 <b class="text-bull">{{ stats.profit }}%</b></span>
      <span>平均成本 <b class="text-accent">{{ stats.avg }}</b></span>
      <span>主峰 <b class="text-gray-200">{{ stats.peak }}</b></span>
      <span>90%成本 <b class="text-gray-200">{{ stats.low }} ~ {{ stats.high }}</b></span>
      <span>集中度 <b class="text-gray-200">{{ stats.conc }}%</b></span>
    </div>
    <div ref="el" :style="{ width: '100%', height: height ?? '300px' }"></div>
    <p class="text-[10px] text-gray-600 leading-relaxed mt-1">{{ result.method }}</p>
  </div>
</template>
