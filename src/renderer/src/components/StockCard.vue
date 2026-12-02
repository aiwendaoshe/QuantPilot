<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import type { Signal } from '@shared/types/signal';
import { STRATEGY_LABELS } from '@shared/constants/strategies';
import { profileOf } from '@strategy/strategyScore';
import SignalTag from './SignalTag.vue';
import FactorRadar from './FactorRadar.vue';

/**
 * v0.9.61 卡片跟随「策略口径」。
 * - 分数：该策略**自己的** 0~100 分（不是 7 因子总分，也不是家族分）；
 * - 雷达：维度取自该策略的 profile（4~5 轴），**不再共用含趋势/强度的 7 轴雷达**；
 * - 门禁：红灯 → 高风险标；红灯 + 市场不适配 → 整卡「高风险 / 不建议实盘」水印。
 */
const props = defineProps<{
  signal: Signal;
  rank: number;
  /** 该策略历史检验亮红灯 */
  highRisk?: boolean;
  /** 红灯 + 当前市场状态不适配 → 剥夺交易优先级 */
  blocked?: boolean;
  /** 水印文案（blocked 时后端/前端统一给「高风险 / 不建议实盘」） */
  watermark?: string | null;
}>();

const profile = computed(() => profileOf(props.signal.strategyId, props.signal.type));
const factors = computed(() => props.signal.strategyFactors ?? []);
const score = computed(() =>
  typeof props.signal.strategyScore === 'number'
    ? props.signal.strategyScore
    : typeof props.signal.familyScore === 'number'
      ? props.signal.familyScore
      : props.signal.score,
);
const scoreLabel = computed(() => props.signal.strategyScoreLabel ?? profile.value.label);
const dims = computed(() =>
  factors.value.map((f) => ({ label: f.label, value: f.score })),
);
const radarColor = computed(() => (props.blocked ? '#f87171' : '#f59e0b'));

/** 同一只票被几个策略命中（共振在「共振池」里单独展示，这里只作提示） */
const hits = computed(() => {
  const h = props.signal.extra?.hits;
  return typeof h === 'number' && h > 1 ? h : null;
});
</script>

<template>
  <RouterLink :to="`/stock/${props.signal.code}`" class="block">
    <div
      class="relative overflow-hidden bg-panel2 border rounded-xl p-4 flex flex-col gap-2 hover:border-accent/60 transition cursor-pointer h-full"
      :class="props.blocked ? 'border-bear/60' : props.highRisk ? 'border-bear/40' : 'border-edge'"
    >
      <!-- 强制水印：红灯 + 市场状态不适配时才出现，斜压全卡，避免被误读成可买清单 -->
      <div
        v-if="props.blocked"
        class="pointer-events-none absolute inset-0 flex items-center justify-center select-none"
        aria-hidden="true"
      >
        <span
          class="text-[15px] font-black tracking-widest text-bear/35 border-y-2 border-bear/25 px-3 py-1"
          style="transform: rotate(-16deg)"
        >{{ props.watermark ?? '高风险 / 不建议实盘' }}</span>
      </div>

      <!-- 身份行 -->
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
            :class="props.blocked ? 'text-bear/80' : 'text-accent'"
            :title="`${scoreLabel}（本策略专属口径，跨策略不可比）｜7 因子总分 ${props.signal.score}`"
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
          另被 {{ hits - 1 }} 个策略选中
        </span>
        <span
          v-if="props.highRisk"
          class="text-[10px] px-1.5 py-0.5 rounded bg-bear/15 text-bear border border-bear/40"
          title="本策略历史检验亮红灯，按高风险处理"
          >高风险</span
        >
        <span
          v-else-if="!props.blocked"
          class="text-[10px] px-1.5 py-0.5 rounded bg-panel1 text-gray-500"
          title="该策略未见红灯证据（绿灯 ≠ 能赚钱）"
          >未见红线</span
        >
      </div>

      <p class="text-xs text-gray-400 leading-relaxed line-clamp-2">{{ props.signal.reason }}</p>

      <!-- 专属因子雷达：维度随策略变化 -->
      <div v-if="dims.length" class="mt-1">
        <FactorRadar :dims="dims" :height="dims.length > 4 ? '150px' : '136px'" :color="radarColor" />
        <p class="text-[9px] text-gray-500 leading-tight mt-0.5">{{ profile.method }}</p>
      </div>
      <div v-else class="text-[10px] text-gray-600">（该策略未提供因子明细，仅有总分）</div>

      <div class="text-[10px] text-gray-600 truncate">
        {{ STRATEGY_LABELS[props.signal.strategyId] ?? props.signal.strategyId }} · {{ props.signal.date }}
      </div>
    </div>
  </RouterLink>
</template>
