<script setup lang="ts">
/**
 * 多周期共振排行（v0.9.23）—— 把单票趋势评估批量扫全市场的横截面榜单。
 *
 * ⚠️ 诚实边界（不可删改）：这是「技术状态一致性 + 风险位置」排序，
 * 不是涨跌预测、不是推荐买入名单。consensus 高≠会涨；赔率高只代表上方空间大。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { quantApi } from '../api/quantApi';
import type { ResonanceRankResult, ResonanceRankRow, TrendState } from '@shared/types/ipc';
import { fmtPct, pctClass } from '../utils/market';

const router = useRouter();

const result = ref<ResonanceRankResult | null>(null);
const loading = ref(false);
const msg = ref('');
/** 前端筛选/排序（后端只负责扫一次 TOP 池，UI 本地重排不重扫） */
const direction = ref<'all' | '偏多' | '偏空'>('all');
const riskMax = ref<'all' | '低' | '中' | '高' | '极高'>('all');
const sortBy = ref<'riskAdjusted' | 'consensus' | 'rewardRisk' | 'changePct'>('riskAdjusted');

const RISK_ORDER = ['低', '中', '高', '极高'];

const filtered = computed<ResonanceRankRow[]>(() => {
  const rows = result.value?.rows ?? [];
  const out = rows.filter(
    (r) =>
      (direction.value === 'all' || r.direction === direction.value) &&
      (riskMax.value === 'all' || RISK_ORDER.indexOf(r.riskLevel) <= RISK_ORDER.indexOf(riskMax.value)),
  );
  return out.slice().sort((a, b) => {
    if (sortBy.value === 'changePct') return b.changePct - a.changePct;
    if (sortBy.value === 'rewardRisk') return (b.rewardRisk ?? -1) - (a.rewardRisk ?? -1);
    return b[sortBy.value] - a[sortBy.value];
  });
});

async function load(force = false): Promise<void> {
  loading.value = true;
  msg.value = force ? '正在全市场扫描（约数秒～数十秒，请稍候）…' : '正在读取共振排行…';
  try {
    const r = await quantApi().invoke('ranking:resonance', { force });
    result.value = r;
    const t = new Date(r.computedAt).toLocaleString('zh-CN', { hour12: false });
    msg.value = r.cached
      ? `命中缓存（扫描于 ${t}）——数据没变就不会重算。`
      : `本次实扫完成于 ${t}。`;
  } catch (e) {
    msg.value = `扫描失败：${String(e)}`;
  } finally {
    loading.value = false;
  }
}

function stateClass(s: TrendState): string {
  if (s === '多头排列' || s === '偏强震荡') return 'text-bull';
  if (s === '空头排列' || s === '偏弱震荡') return 'text-bear';
  return 'text-gray-500';
}

function riskClass(level: ResonanceRankRow['riskLevel']): string {
  if (level === '极高') return 'text-red-400';
  if (level === '高') return 'text-orange-400';
  if (level === '中') return 'text-yellow-400';
  return 'text-emerald-400';
}

function openStock(code: string): void {
  void router.push(`/stock/${code}`);
}

onMounted(() => void load(false));
</script>

<template>
  <div>
    <div class="flex items-start justify-between mb-4 gap-4">
      <div>
        <h1 class="text-xl font-bold">多周期共振排行</h1>
        <p class="text-xs text-gray-500 mt-0.5">
          全市场技术状态横截面扫描：短/中/长周期方向是否一致、风险几何、赔率如何。
          <span class="text-yellow-400">评估 ≠ 预测，榜单 ≠ 推荐买入。</span>
        </p>
      </div>
      <button
        class="px-3 py-1.5 text-xs rounded-lg border border-accent/50 text-accent hover:bg-panel2 disabled:opacity-50 shrink-0"
        :disabled="loading"
        @click="load(true)"
      >
        {{ loading ? '扫描中…' : '重新扫描全市场' }}
      </button>
    </div>

    <div v-if="msg" class="mb-3 rounded-lg bg-panel2 px-3 py-2 text-xs text-gray-400">{{ msg }}</div>

    <!-- 概览 + 筛选 -->
    <div v-if="result" class="rounded-xl bg-panel2 border border-edge p-3 mb-3">
      <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs mb-3">
        <span class="text-gray-500">基准日 <b class="text-gray-200">{{ result.date ?? '—' }}</b></span>
        <span class="text-gray-500">扫描 <b class="text-gray-200">{{ result.scanned }}</b> 只</span>
        <span class="text-gray-500">合格 <b class="text-gray-200">{{ result.eligible }}</b> 只</span>
        <span class="text-bull">偏多 {{ result.distribution.bull }}</span>
        <span class="text-bear">偏空 {{ result.distribution.bear }}</span>
        <span class="text-gray-500">分歧 {{ result.distribution.mixed }}</span>
      </div>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <label class="text-gray-500">方向</label>
        <select v-model="direction" class="bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200">
          <option value="all">全部</option>
          <option value="偏多">仅偏多</option>
          <option value="偏空">仅偏空</option>
        </select>
        <label class="text-gray-500 ml-2">风险不高于</label>
        <select v-model="riskMax" class="bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200">
          <option value="all">不限</option>
          <option value="低">低</option>
          <option value="中">中</option>
          <option value="高">高</option>
          <option value="极高">极高</option>
        </select>
        <label class="text-gray-500 ml-2">排序</label>
        <select v-model="sortBy" class="bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200">
          <option value="riskAdjusted">风险调整分</option>
          <option value="consensus">共振度</option>
          <option value="rewardRisk">赔率</option>
          <option value="changePct">当日涨幅</option>
        </select>
        <span class="text-gray-600 ml-auto">调整分 = 共振 × 风险 × 赔率(封顶) × 方向权重(偏多1/分歧0.6/偏空0.3)；后端取 TOP {{ result.rows.length }}，前端在此范围内筛选重排</span>
      </div>
    </div>

    <div v-if="loading && !result" class="rounded-lg bg-panel2 border border-edge py-16 text-center text-sm text-gray-500">
      正在扫描全市场，请稍候…
    </div>
    <div v-else-if="result && filtered.length === 0" class="rounded-lg bg-panel2 border border-edge py-12 text-center">
      <p class="text-sm text-gray-400">当前筛选条件下没有标的</p>
      <p class="text-xs text-gray-600 mt-1">放宽方向/风险条件试试。</p>
    </div>
    <div v-else-if="result" class="rounded-xl bg-panel2 border border-edge overflow-hidden">
      <table class="w-full text-xs border-collapse">
        <thead class="bg-panel text-gray-500 sticky top-0">
          <tr>
            <th class="px-2 py-2 text-left w-10">#</th>
            <th class="px-2 py-2 text-left">标的</th>
            <th class="px-2 py-2 text-left hidden md:table-cell">行业</th>
            <th class="px-2 py-2 text-right">现价</th>
            <th class="px-2 py-2 text-right">涨跌</th>
            <th class="px-2 py-2 text-center">短</th>
            <th class="px-2 py-2 text-center">中</th>
            <th class="px-2 py-2 text-center">长</th>
            <th class="px-2 py-2 text-right">共振</th>
            <th class="px-2 py-2 text-right">调整分</th>
            <th class="px-2 py-2 text-center">风险</th>
            <th class="px-2 py-2 text-right">赔率</th>
            <th class="px-2 py-2 text-right">红旗</th>
            <th class="px-2 py-2 text-right w-14">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(r, i) in filtered"
            :key="r.code"
            class="border-t border-edge hover:bg-panel cursor-pointer"
            @click="openStock(r.code)"
          >
            <td class="px-2 py-1.5 text-gray-600">{{ i + 1 }}</td>
            <td class="px-2 py-1.5">
              <div class="font-medium" :class="r.isSt ? 'text-orange-400' : 'text-gray-200'">
                {{ r.name }}<span v-if="r.isSt" class="ml-1 text-[10px] border border-orange-400/60 rounded px-0.5">ST</span>
              </div>
              <div class="text-[10px] text-gray-600">{{ r.code }}</div>
            </td>
            <td class="px-2 py-1.5 text-gray-500 hidden md:table-cell">{{ r.industry }}</td>
            <td class="px-2 py-1.5 text-right text-gray-200">{{ r.close.toFixed(2) }}</td>
            <td class="px-2 py-1.5 text-right" :class="pctClass(r.changePct)">{{ fmtPct(r.changePct) }}</td>
            <td class="px-2 py-1.5 text-center" :class="stateClass(r.states.short)">{{ r.states.short.replace('排列', '').replace('震荡', '') }}</td>
            <td class="px-2 py-1.5 text-center" :class="stateClass(r.states.mid)">{{ r.states.mid.replace('排列', '').replace('震荡', '') }}</td>
            <td class="px-2 py-1.5 text-center" :class="stateClass(r.states.long)">{{ r.states.long.replace('排列', '').replace('震荡', '') }}</td>
            <td class="px-2 py-1.5 text-right text-gray-200">{{ r.consensus }}</td>
            <td class="px-2 py-1.5 text-right text-accent">{{ r.riskAdjusted }}</td>
            <td class="px-2 py-1.5 text-center" :class="riskClass(r.riskLevel)">{{ r.riskLevel }}</td>
            <td class="px-2 py-1.5 text-right text-gray-400">{{ r.rewardRisk === null ? '—' : r.rewardRisk.toFixed(2) }}</td>
            <td class="px-2 py-1.5 text-right" :class="r.redFlagCount > 0 ? 'text-orange-400' : 'text-gray-600'">{{ r.redFlagCount }}</td>
            <td class="px-2 py-1.5 text-right text-accent">查看 ›</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="result" class="rounded-lg bg-panel2 border border-edge mt-3 p-3 text-[11px] text-gray-500 leading-relaxed">
      <p class="text-yellow-400 mb-1">⚠️ 免责声明（原样展示）</p>
      <p>{{ result.disclaimer }}</p>
      <p class="mt-2 text-gray-600">口径：{{ result.method }}</p>
    </div>
  </div>
</template>
