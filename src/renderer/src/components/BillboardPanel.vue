<script setup lang="ts">
// 龙虎榜面板（v0.9.21）：上榜记录 + 买卖席位展开。数据源东财，失败/未上榜如实展示。
import { computed, ref } from 'vue';
import type { BillboardResult, BillboardSeat } from '@shared/types/ipc';

const props = defineProps<{
  result: BillboardResult | null;
  loading?: boolean;
}>();

const emit = defineEmits<{ refresh: [] }>();

/** 当前展开的交易日 tradeId */
const expanded = ref<string | null>(null);
function toggle(tradeId: string): void {
  expanded.value = expanded.value === tradeId ? null : tradeId;
}

/** 金额格式化：亿 / 万 / 元，带正负号 */
function money(v: number | null): string {
  if (v === null) return '—';
  const sign = v > 0 ? '+' : '';
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${sign}${(v / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${sign}${(v / 1e4).toFixed(1)}万`;
  return `${sign}${v.toFixed(0)}`;
}

function pctColor(v: number): string {
  return v > 0 ? 'text-bull' : v < 0 ? 'text-bear' : 'text-gray-400';
}

const hasRows = computed(() => (props.result?.rows.length ?? 0) > 0);
const seatsOf = (tradeId: string): { buy: BillboardSeat[]; sell: BillboardSeat[] } =>
  props.result?.seats[tradeId] ?? { buy: [], sell: [] };
</script>

<template>
  <div>
    <div class="flex items-center justify-between mb-2">
      <div class="text-[11px] text-gray-500">
        <template v-if="result?.ok">
          数据源：东方财富 · 更新于 {{ result.fetchedAt.slice(11, 19) }}
        </template>
        <template v-else-if="result && !result.ok">数据未取到</template>
      </div>
      <button
        class="px-2 py-0.5 text-[11px] rounded border border-edge text-gray-400 hover:text-accent hover:border-accent/50 disabled:opacity-40"
        :disabled="loading"
        title="重新拉取龙虎榜"
        @click="emit('refresh')"
      >
        {{ loading ? '拉取中…' : '刷新' }}
      </button>
    </div>

    <div v-if="loading && !result" class="text-xs text-gray-500 py-6 text-center">拉取龙虎榜中…</div>
    <div v-else-if="result && !result.ok" class="rounded-lg border border-warn/40 bg-warn/5 p-3">
      <div class="text-xs text-warn font-bold mb-1">⚠ 龙虎榜数据未取到</div>
      <p class="text-[11px] text-gray-400 leading-relaxed">{{ result.error }}</p>
      <p class="text-[10px] text-gray-600 mt-1">
        可能网络不通或接口变更。此为附加视图，不影响本地选股/回测；可点「刷新」重试。
      </p>
    </div>
    <div v-else-if="!hasRows" class="text-xs text-gray-500 py-6 text-center">
      该股近期未上龙虎榜（属正常情况，非数据故障）
    </div>
    <div v-else class="space-y-2">
      <div
        v-for="row in result!.rows"
        :key="row.tradeId || row.date"
        class="rounded-lg border border-edge bg-panel overflow-hidden"
      >
        <button
          class="w-full flex items-center gap-2 px-2.5 py-2 text-left hover:bg-panel2 transition-colors"
          @click="toggle(row.tradeId)"
        >
          <span class="text-[11px] text-gray-400 font-mono shrink-0">{{ row.date }}</span>
          <span class="text-[11px] text-gray-300 flex-1 truncate" :title="row.reason">{{ row.reason }}</span>
          <span class="text-[11px] font-mono shrink-0" :class="pctColor(row.changePct)">
            {{ row.changePct > 0 ? '+' : '' }}{{ row.changePct.toFixed(2) }}%
          </span>
          <span
            class="text-[11px] font-mono shrink-0 w-20 text-right"
            :class="row.netAmount === null ? 'text-gray-500' : row.netAmount > 0 ? 'text-bull' : 'text-bear'"
          >
            净 {{ money(row.netAmount) }}
          </span>
          <span class="text-gray-600 text-[10px] shrink-0">{{ expanded === row.tradeId ? '▲' : '▼' }}</span>
        </button>

        <div v-if="expanded === row.tradeId" class="px-2.5 pb-2.5 border-t border-edge/60 pt-2">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <div class="text-[11px] font-bold text-bull mb-1">买入席位 TOP5</div>
              <table class="w-full text-[10px]">
                <thead>
                  <tr class="text-gray-600">
                    <th class="text-left py-0.5 font-normal">营业部</th>
                    <th class="text-right font-normal">买入</th>
                    <th class="text-right font-normal">净额</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(s, i) in seatsOf(row.tradeId).buy" :key="i" class="border-t border-edge/40">
                    <td class="py-0.5 text-gray-300 truncate max-w-[150px]" :title="s.name">{{ s.name }}</td>
                    <td class="text-right text-gray-400 font-mono">{{ money(s.buy) }}</td>
                    <td class="text-right font-mono" :class="s.net > 0 ? 'text-bull' : 'text-bear'">
                      {{ money(s.net) }}
                    </td>
                  </tr>
                  <tr v-if="seatsOf(row.tradeId).buy.length === 0">
                    <td colspan="3" class="py-1 text-gray-600 text-center">席位数据未取到</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div>
              <div class="text-[11px] font-bold text-bear mb-1">卖出席位 TOP5</div>
              <table class="w-full text-[10px]">
                <thead>
                  <tr class="text-gray-600">
                    <th class="text-left py-0.5 font-normal">营业部</th>
                    <th class="text-right font-normal">卖出</th>
                    <th class="text-right font-normal">净额</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(s, i) in seatsOf(row.tradeId).sell" :key="i" class="border-t border-edge/40">
                    <td class="py-0.5 text-gray-300 truncate max-w-[150px]" :title="s.name">{{ s.name }}</td>
                    <td class="text-right text-gray-400 font-mono">{{ money(s.sell) }}</td>
                    <td class="text-right font-mono" :class="s.net > 0 ? 'text-bull' : 'text-bear'">
                      {{ money(s.net) }}
                    </td>
                  </tr>
                  <tr v-if="seatsOf(row.tradeId).sell.length === 0">
                    <td colspan="3" class="py-1 text-gray-600 text-center">席位数据未取到</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
      <p class="text-[10px] text-gray-600 leading-relaxed">
        龙虎榜是上榜日席位快照，非实时成交；席位数据来自东方财富，仅供复盘参考，不构成投资建议。
      </p>
    </div>
  </div>
</template>
