<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import type { Signal } from '@shared/types/signal';
import { STRATEGY_LABELS } from '@shared/constants/strategies';
import SignalTag from './SignalTag.vue';
import ScoreRadar from './ScoreRadar.vue';

/**
 * v0.9.59：卡片跟随「家族口径」。
 * - 反转族**不画 7 因子雷达**：那套雷达里趋势 0.25 + 强度 0.15 正是把反转票压下去的尺子，
 *   在反转榜里继续展示它，等于自己打自己的脸。改画家族四因子条（超跌/企稳/缩量/位置）。
 * - 分数显示家族分（列表按它排序），总分放 title 里保留可追溯性。
 */
const props = defineProps<{ signal: Signal; rank: number; highRisk?: boolean }>();
const hasBreakdown = computed(() => props.signal.breakdown !== undefined);
const isReversal = computed(
  () => props.signal.family === 'reversal' || props.signal.type === 'reversal' || props.signal.type === 'limitdown',
);
const showRadar = computed(() => hasBreakdown.value && !isReversal.value);
const factors = computed(() => props.signal.familyFactors ?? []);
const score = computed(() =>
  typeof props.signal.familyScore === 'number' ? props.signal.familyScore : props.signal.score,
);
const scoreLabel = computed(() => (isReversal.value ? '反转分' : '趋势分'));

/** 同一只票被几个策略命中（aggregateSignals 已合并成一条，这里只做提示） */
const hits = computed(() => {
  const h = props.signal.extra?.hits;
  return typeof h === 'number' && h > 1 ? h : null;
});
</script>

<template>
  <RouterLink :to="`/stock/${props.signal.code}`" class="block">
    <div
      class="bg-panel2 border rounded-xl p-4 flex flex-col gap-2 hover:border-accent/60 transition cursor-pointer h-full"
      :class="props.highRisk ? 'border-bear/40' : 'border-edge'"
    >
      <!-- 身份行：排名 · 代码 · 中文名（代码后紧跟名称，名称只出现一次，避免与标题重复） -->
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-baseline gap-2 min-w-0">
          <span class="text-xs text-gray-600 shrink-0">{{ props.rank }}</span>
          <span class="text-xs text-gray-400 font-mono shrink-0">{{ props.signal.code }}</span>
          <span class="text-base font-bold truncate" :title="props.signal.name">
            {{ props.signal.name || '—' }}
          </span>
        </div>
        <div class="text-right shrink-0">
          <div
            class="text-2xl font-extrabold"
            :class="isReversal ? 'text-purple-300' : 'text-accent'"
            :title="`7 因子总分 ${props.signal.score}（家族分才是本榜排序键）`"
          >
            {{ score }}
          </div>
          <div class="text-[10px] text-gray-500">{{ scoreLabel }}</div>
        </div>
      </div>

      <div class="flex items-center gap-2 flex-wrap">
        <SignalTag :type="props.signal.type" />
        <span class="text-sm text-bull">¥{{ props.signal.price.toFixed(2) }}</span>
        <span
          v-if="hits"
          class="text-[10px] px-1.5 py-0.5 rounded bg-accent/15 text-accent"
          :title="String(props.signal.extra?.strategyIds ?? '')"
        >
          +{{ hits - 1 }} 策略
        </span>
        <span
          v-if="props.highRisk"
          class="text-[10px] px-1.5 py-0.5 rounded bg-bear/15 text-bear border border-bear/40"
          title="本族历史检验亮红灯，按高风险处理"
          >高风险</span
        >
      </div>

      <p class="text-xs text-gray-400 leading-relaxed line-clamp-2">{{ props.signal.reason }}</p>

      <!-- 反转族：家族四因子条（不含趋势/强度） -->
      <div v-if="isReversal && factors.length" class="mt-1 space-y-1">
        <div v-for="f in factors" :key="f.key" class="flex items-center gap-2">
          <span class="text-[10px] text-gray-500 w-[52px] shrink-0">{{ f.label }}</span>
          <span class="h-1.5 flex-1 rounded-full bg-panel1 overflow-hidden">
            <span
              class="block h-full rounded-full bg-purple-400"
              :style="{ width: `${Math.max(3, f.score)}%` }"
            />
          </span>
          <span class="text-[10px] text-gray-400 num w-6 text-right shrink-0">{{ f.score }}</span>
          <span class="text-[9px] text-gray-600 truncate max-w-[110px]" :title="f.value">{{ f.value }}</span>
        </div>
        <p class="text-[9px] text-gray-600 leading-tight">
          反转口径：超跌 35% + 企稳 30% + 缩量 25% + 位置 10%，刻意不含趋势/强度
        </p>
      </div>

      <div v-else-if="showRadar" class="mt-1">
        <ScoreRadar :breakdown="props.signal.breakdown!" height="148px" />
        <p class="text-[9px] text-gray-500 leading-tight mt-0.5">
          <template v-if="props.signal.sectorReal">
            板块为该股所属板块当日真实涨幅（M2）· 资金仍为价格派生估算值
          </template>
          <template v-else>
            资金·板块为价格派生估算值（板块数据未刷新或该股无板块）
          </template>
        </p>
      </div>
      <div class="text-[10px] text-gray-600 truncate">
        {{ STRATEGY_LABELS[props.signal.strategyId] ?? props.signal.strategyId }} · {{ props.signal.date }}
      </div>
    </div>
  </RouterLink>
</template>
