<script setup lang="ts">
// 多周期趋势评估面板（v0.9.22）
// ★ 定位：这是「截至最新 K 线的趋势状态评估」，不是未来走势预测，不构成投资建议。
//   所有判断都给出「依据」，并把免责声明原样展示，避免小白误当成财富密码。
import type { TrendAnalysisResult, CycleAssessment } from '@shared/types/ipc';

defineProps<{ result: TrendAnalysisResult | null }>();

/** 趋势状态配色：多头/偏强=红（A股涨色），空头/偏弱=绿，震荡=灰 */
function stateColor(state: string): string {
  if (state === '多头排列') return 'text-bull';
  if (state === '偏强震荡') return 'text-bull/80';
  if (state === '空头排列') return 'text-bear';
  if (state === '偏弱震荡') return 'text-bear/80';
  return 'text-gray-400';
}
function stateBg(state: string): string {
  if (state === '多头排列') return 'bg-bull/10 border-bull/30';
  if (state === '偏强震荡') return 'bg-bull/5 border-bull/20';
  if (state === '空头排列') return 'bg-bear/10 border-bear/30';
  if (state === '偏弱震荡') return 'bg-bear/5 border-bear/20';
  return 'bg-panel2 border-edge';
}
/** 风险等级配色：越高越红 */
function riskColor(level: string): string {
  if (level === '极高' || level === '高') return 'text-bull';
  if (level === '中') return 'text-yellow-500';
  return 'text-bear';
}
function strengthBar(strength: number): string {
  if (strength >= 70) return 'bg-bull';
  if (strength <= 30) return 'bg-bear';
  return 'bg-gray-400';
}
const cycleIcon = (c: CycleAssessment): string =>
  c.key === 'short' ? '短线' : c.key === 'mid' ? '中线' : '长线';

function rrColor(v: number | null): string {
  if (v === null) return 'text-gray-500';
  return v >= 2 ? 'text-bull' : v >= 1 ? 'text-yellow-500' : 'text-bear';
}
</script>

<template>
  <div v-if="!result" class="text-xs text-gray-500 py-10 text-center">
    本地 K 线不足（需 ≥30 根），无法做趋势评估
  </div>
  <div v-else class="space-y-4" :key="result.code + result.date">
    <!-- 顶部：一句话总评 + 基准日 -->
    <div class="rounded-lg border border-edge bg-panel2 p-3">
      <div class="flex items-center justify-between mb-1.5">
        <span class="text-[11px] text-gray-400 font-mono">基准交易日 {{ result.date }}</span>
        <span class="text-[10px] px-1.5 py-0.5 rounded bg-info/10 text-info border border-info/30">
          技术状态评估 · 非预测
        </span>
      </div>
      <p class="text-xs text-gray-200 leading-relaxed">{{ result.summary }}</p>
    </div>

    <!-- 三周期卡片 -->
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
      <div
        v-for="c in result.cycles"
        :key="c.key"
        class="rounded-lg border p-3"
        :class="stateBg(c.state)"
      >
        <div class="flex items-center justify-between mb-2">
          <span class="text-xs font-bold text-gray-200">{{ cycleIcon(c) }}</span>
          <span class="text-[11px] font-bold" :class="stateColor(c.state)">{{ c.state }}</span>
        </div>
        <div class="mb-1">
          <div class="flex items-center justify-between text-[10px] text-gray-500 mb-1">
            <span>趋势强度</span><span class="font-mono">{{ c.strength }}/100</span>
          </div>
          <div class="h-1.5 rounded-full bg-edge/40 overflow-hidden">
            <div class="h-full rounded-full" :class="strengthBar(c.strength)" :style="{ width: c.strength + '%' }" />
          </div>
        </div>
        <p class="text-[10px] text-gray-400 leading-relaxed mt-2">{{ c.basis }}</p>
        <p class="text-[10px] text-gray-500 leading-relaxed mt-1">{{ c.detail }}</p>
      </div>
    </div>

    <!-- 共振度 -->
    <div class="rounded-lg border border-edge bg-panel p-3">
      <div class="flex items-center justify-between mb-1.5">
        <span class="text-xs font-bold text-gray-200">周期共振度</span>
        <span class="text-sm font-mono" :class="result.consensus >= 70 ? 'text-bull' : result.consensus <= 30 ? 'text-bear' : 'text-gray-300'">
          {{ result.consensus }}/100
        </span>
      </div>
      <div class="h-2 rounded-full bg-edge/40 overflow-hidden mb-2">
        <div
          class="h-full rounded-full"
          :class="result.consensus >= 70 ? 'bg-bull' : result.consensus <= 30 ? 'bg-bear' : 'bg-gray-400'"
          :style="{ width: result.consensus + '%' }"
        />
      </div>
      <p class="text-[11px] text-gray-400 leading-relaxed">{{ result.consensusLabel }}</p>
    </div>

    <!-- 风险收益位置 + 小白守护 -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
      <div class="rounded-lg border border-edge bg-panel p-3">
        <div class="flex items-center justify-between mb-2">
          <div class="text-xs font-bold text-gray-200">
            风险收益位置
            <span class="text-[10px] text-gray-600 font-normal ml-1">近 {{ result.riskReward.window }} 日 · 已按中期趋势修正</span>
          </div>
          <span class="text-[10px] px-1.5 py-0.5 rounded border"
                :class="result.riskReward.trendAdjusted ? 'border-warn/40 text-warn' : 'border-edge text-gray-500'">
            中期{{ result.riskReward.midState }}
          </span>
        </div>
        <div class="grid grid-cols-2 gap-y-2 text-[11px]">
          <div><span class="text-gray-500">当前价</span> <span class="font-mono text-gray-200 ml-1">{{ result.riskReward.price.toFixed(2) }}</span></div>
          <div>
            <span class="text-gray-500">压力位</span>
            <span class="font-mono text-bull ml-1">{{ result.riskReward.resistance.toFixed(2) }}</span>
            <div class="text-[10px] text-gray-600">{{ result.riskReward.resistanceBasis }}</div>
          </div>
          <div><span class="text-gray-500">支撑位</span> <span class="font-mono text-bear ml-1">{{ result.riskReward.support.toFixed(2) }}</span></div>
          <div>
            <span class="text-gray-500">赔率比</span>
            <span class="font-mono ml-1" :class="rrColor(result.riskReward.rewardRisk)">
              {{ result.riskReward.rewardRisk === null ? '—' : result.riskReward.rewardRisk.toFixed(2) }}
            </span>
          </div>
          <div><span class="text-gray-500">上方空间</span> <span class="font-mono ml-1" :class="result.riskReward.upsidePct > 0 ? 'text-bull' : 'text-gray-400'">+{{ result.riskReward.upsidePct.toFixed(1) }}%</span></div>
          <div><span class="text-gray-500">下方空间</span> <span class="font-mono text-bear ml-1">-{{ result.riskReward.downsidePct.toFixed(1) }}%</span></div>
        </div>
        <div v-if="result.riskReward.trendAdjusted" class="mt-2 rounded border border-warn/30 bg-warn/5 px-2 py-1.5 text-[10px] leading-relaxed text-warn/90">
          原口径（近 {{ result.riskReward.window }} 日最高 {{ result.riskReward.rawResistance.toFixed(2) }}）会给出
          +{{ result.riskReward.rawUpsidePct.toFixed(1) }}%，但中期{{ result.riskReward.midState }}下那个价位压着套牢盘与下压均线，
          不是能碰到的目标；已改按「{{ result.riskReward.resistanceBasis }}」计为 +{{ result.riskReward.upsidePct.toFixed(1) }}%。
        </div>
        <p class="text-[10px] text-gray-600 leading-relaxed mt-2">
          压力位取决于中期趋势：空头/偏弱 → MA20、MA60、近 20 日反弹高点中最近的一条；横盘 → 近 20 日箱体上沿；多头 → 近 60 日最高。
          支撑位口径为「{{ result.riskReward.supportBasis }}」。赔率比＝上方空间÷下方空间，数值高只说明上方空间大，不代表划算；
          下方空间≈0 时无法计算（显示 —）。上方目标仍然只是赔率尺，不是价格承诺。
        </p>
      </div>

      <div class="rounded-lg border p-3" :class="result.guard.riskScore >= 50 ? 'border-bull/30 bg-bull/5' : 'border-edge bg-panel'">
        <div class="flex items-center justify-between mb-2">
          <span class="text-xs font-bold text-gray-200">小白守护 · 风险等级</span>
          <span class="text-sm font-bold" :class="riskColor(result.guard.riskLevel)">{{ result.guard.riskLevel }}</span>
        </div>
        <div class="h-1.5 rounded-full bg-edge/40 overflow-hidden mb-2">
          <div
            class="h-full rounded-full"
            :class="result.guard.riskScore >= 50 ? 'bg-bull' : result.guard.riskScore >= 28 ? 'bg-yellow-500' : 'bg-bear'"
            :style="{ width: result.guard.riskScore + '%' }"
          />
        </div>
        <p class="text-[11px] leading-relaxed mb-2" :class="result.guard.riskScore >= 50 ? 'text-bull' : 'text-gray-300'">
          {{ result.guard.discipline }}
        </p>
        <div v-if="result.guard.redFlags.length" class="space-y-1">
          <div v-for="(f, i) in result.guard.redFlags" :key="i" class="flex gap-1.5 text-[10px] text-gray-400 leading-relaxed">
            <span class="text-bull shrink-0">旗</span><span>{{ f }}</span>
          </div>
        </div>
        <div v-else class="text-[10px] text-gray-600">未触发明显风险红旗（仍不可掉以轻心）。</div>
      </div>
    </div>

    <!-- 情景区间（诚实标注） -->
    <div class="rounded-lg border border-edge bg-panel p-3">
      <div class="text-xs font-bold text-gray-200 mb-2">条件情景区间<span class="text-[10px] text-gray-600 font-normal ml-1">「若…则」的波动尺，不是预测</span></div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div v-for="s in result.scenarios" :key="s.name" class="rounded border border-edge/60 bg-panel2 p-2">
          <div class="text-[11px] font-bold text-gray-300 mb-1">{{ s.name }}</div>
          <div class="text-xs font-mono text-gray-200 mb-1">{{ s.low.toFixed(2) }} ~ {{ s.high.toFixed(2) }}</div>
          <div class="text-[10px] text-gray-600 leading-relaxed">{{ s.note }}</div>
        </div>
      </div>
    </div>

    <!-- 免责声明（原样展示，绝不省略） -->
    <div class="rounded-lg border border-warn/30 bg-warn/5 p-3">
      <div class="text-[11px] font-bold text-warn mb-1">⚠ 请务必阅读</div>
      <p class="text-[10px] text-gray-400 leading-relaxed">{{ result.disclaimer }}</p>
    </div>
  </div>
</template>
