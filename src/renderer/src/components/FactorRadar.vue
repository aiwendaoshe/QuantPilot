<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as echarts from 'echarts';
import { buildFactorRadarOption } from './chartOptions';

/**
 * v0.9.61 策略专属因子雷达。
 * 维度由 `dims` 决定（4~5 轴，各策略不同），**不共用 7 因子那套含趋势/强度的旧轴**。
 * 同一策略内部可比；跨策略比形状没有意义（两把尺子量两件事）。
 */
const props = defineProps<{
  dims: Array<{ label: string; value: number }>;
  height?: string;
  color?: string;
}>();

const el = ref<HTMLDivElement | null>(null);
let chart: echarts.ECharts | null = null;

function render(): void {
  if (!el.value) return;
  if (!chart) chart = echarts.init(el.value);
  chart.setOption(buildFactorRadarOption(props.dims, props.color ?? '#f59e0b'), true);
  chart.resize();
}

onMounted(render);
watch(() => props.dims, render, { deep: true });
watch(() => props.color, render);
onBeforeUnmount(() => {
  chart?.dispose();
  chart = null;
});
</script>

<template>
  <div ref="el" :style="{ width: '100%', height: height ?? '148px' }"></div>
</template>
