<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { quantApi } from '../api/quantApi';
import { IPC } from '@shared/constants/channels';
import type { StrategyId } from '@shared/types/signal';
import type {
  EntryCheckResult,
  HistoryComparison,
  EntryPlan,
} from '@shared/types/entryCheck';
import { DEFAULT_ENTRY_PLAN } from '@shared/types/entryCheck';
import { useStockStore } from '../stores/stockStore';
import StockSearchInput from '../components/StockSearchInput.vue';

const store = useStockStore();

const code = ref('sh.600000');
const asOf = ref('');
const strategyId = ref<StrategyId>('maBullish');
const horizon = ref(20);
const plan = reactive<EntryPlan>({ ...DEFAULT_ENTRY_PLAN });

const result = ref<EntryCheckResult | null>(null);
const history = ref<HistoryComparison | null>(null);
const error = ref('');
const busy = ref(false);
const exporting = ref('');
const exported = ref('');

const levelColor: Record<string, string> = {
  high: 'text-bull',
  medium: 'text-accent',
  low: 'text-gray-400',
};
const riskColor: Record<string, string> = {
  info: 'text-gray-400 border-edge',
  warn: 'text-amber-400 border-amber-500/40',
  block: 'text-bear border-bear/50',
};

const radar = computed(() => {
  const b = result.value?.breakdown;
  if (!b) return [];
  return [
    { key: '趋势强度', v: b.trend },
    { key: '量能配合', v: b.volume },
    { key: '资金流向(代理)', v: b.fund },
    { key: '板块热度', v: b.sector },
    { key: '技术形态', v: b.pattern },
    { key: '波动率', v: b.volatility },
    { key: '相对强度', v: b.strength },
  ];
});

const pct = (x: number | null | undefined, digits = 1) =>
  x === null || x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(digits)}%`;

async function runCheck(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    result.value = await quantApi().invoke(IPC.ENTRY_CHECK, {
      code: code.value.trim(),
      asOf: asOf.value.trim() || undefined,
      plan: { ...plan },
    });
    if (!result.value) error.value = '未找到该股票或指定交易日的 K 线数据。';
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    result.value = null;
  } finally {
    busy.value = false;
  }
}

async function runHistory(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    history.value = await quantApi().invoke(IPC.ENTRY_HISTORY, {
      strategyId: strategyId.value,
      horizon: horizon.value,
    });
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    history.value = null;
  } finally {
    busy.value = false;
  }
}

/** v0.9.36 导出 CSV：只传重算参数，不把界面结果对象回传（防止免责文案被篡改） */
async function exportCsv(kind: 'check' | 'history'): Promise<void> {
  exporting.value = kind;
  error.value = '';
  try {
    const req = kind === 'check'
      ? { kind, code: code.value.trim(), asOf: asOf.value.trim() || undefined, plan: { ...plan } }
      : { kind, strategyId: strategyId.value, horizon: horizon.value };
    const res = await quantApi().invoke(IPC.ENTRY_EXPORT_CSV, req);
    if (res.canceled) return;
    if (!res.ok) {
      error.value = res.error ?? '导出失败';
      return;
    }
    exported.value = `已导出：${res.path}（${res.bytes} 字节）`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    exporting.value = '';
  }
}

onMounted(async () => {
  try {
    await store.loadStrategies();
  } catch {
    // 策略清单只用于下拉选项，失败不影响检索标的
  }
  try {
    await store.loadMarket();
  } catch {
    // 名称候选只用于检索，失败不影响直接输入代码体检
  }
});
</script>

<template>
  <div>
    <h1 class="text-xl font-bold">入场前体检</h1>
    <p class="text-xs text-gray-500 mt-0.5">
      截至选定交易日，给出形态完备度与可验证的风险事实；<b class="text-gray-300">不预测涨跌、不输出买卖建议</b>。
    </p>

    <div class="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-[11px] text-gray-400 leading-relaxed">
      <div class="text-amber-400 font-semibold mb-1">⚠ 这不是「选股器」</div>
      <ul class="list-disc pl-5 space-y-0.5">
        <li>形态完备度是<b class="text-gray-300">技术形态的事后评分（0–100）</b>，不是收益率、胜率或「适合入场」的判断。</li>
        <li>风险红线只列本地数据<b class="text-gray-300">能验证的事实</b>（ST、流动性、波动、乖离、一字板等），不做未来推断。</li>
        <li>止损 / 仓位 / 持有天数<b class="text-gray-300">由您自己设定</b>，软件不替您决定风险偏好，也不保证止损能成交。</li>
        <li>历史同类样本是对已发生行情的<b class="text-gray-300">事后统计</b>，样本外段仅按时间顺序切分，不代表本次结果。</li>
        <li><b class="text-gray-300">本页所有内容不构成投资建议，买入与否请您自行决策。</b></li>
      </ul>
    </div>

    <div class="mt-4 grid grid-cols-1 xl:grid-cols-2 gap-4">
      <!-- 体检 -->
      <div class="rounded-xl border border-edge bg-panel2 p-4 flex flex-col gap-3">
        <div class="font-semibold">① 形态与风险体检</div>
        <div class="grid grid-cols-2 gap-3">
          <div class="flex flex-col gap-1 text-[11px] text-gray-500">
            <label>股票代码或名称</label>
            <StockSearchInput v-model="code" @submit="runCheck" />
          </div>
          <label class="flex flex-col gap-1 text-[11px] text-gray-500">
            截至日期（留空取最新）
            <input v-model="asOf" placeholder="YYYY-MM-DD" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
          </label>
          <label class="flex flex-col gap-1 text-[11px] text-gray-500">
            止损(%)
            <input v-model.number="plan.stopLossPct" type="number" min="0.5" max="50" step="0.5" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
          </label>
          <label class="flex flex-col gap-1 text-[11px] text-gray-500">
            单票仓位(%)
            <input v-model.number="plan.positionPct" type="number" min="1" max="100" step="1" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
          </label>
          <label class="flex flex-col gap-1 text-[11px] text-gray-500 col-span-2">
            计划持有交易日
            <input v-model.number="plan.holdDays" type="number" min="1" max="250" step="1" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
          </label>
        </div>
        <button
          @click="runCheck"
          :disabled="busy"
          class="self-start px-4 py-1.5 rounded-lg text-sm font-medium bg-accent text-black hover:opacity-90 disabled:opacity-60"
        >{{ busy ? '体检中…' : '开始体检' }}</button>

        <div v-if="result" class="mt-1 flex flex-col gap-3">
          <div class="flex items-baseline justify-between border-b border-edge pb-2">
            <div>
              <div class="font-semibold text-gray-200">{{ result.name }} <span class="text-xs text-gray-500">{{ result.code }}</span></div>
              <div class="text-[11px] text-gray-500">截至 {{ result.asOf }} · 只到这一日为止</div>
            </div>
            <div class="text-right">
              <div class="text-2xl font-bold" :class="levelColor[result.completenessLevel]">{{ result.completeness }}</div>
              <div class="text-[11px]" :class="levelColor[result.completenessLevel]">{{ result.completenessLabel }}</div>
            </div>
          </div>

          <div>
            <div class="text-xs text-gray-400 mb-1">7 因子形态完备度（同一量纲，非收益）</div>
            <div v-for="r in radar" :key="r.key" class="flex items-center gap-2 mb-1">
              <span class="text-[11px] text-gray-500 w-24 shrink-0">{{ r.key }}</span>
              <div class="flex-1 h-1.5 rounded bg-panel overflow-hidden">
                <div class="h-full bg-accent/70" :style="{ width: `${r.v}%` }"></div>
              </div>
              <span class="text-[11px] text-gray-400 w-8 text-right">{{ r.v }}</span>
            </div>
          </div>

          <div>
            <div class="text-xs text-gray-400 mb-1">风险事实（{{ result.riskFlags.filter(f => !f.coverage).length }} 条）</div>
            <div v-if="!result.riskFlags.filter(f => !f.coverage).length" class="text-[11px] text-gray-500">本地数据未触发任何风险提示项；不代表没有风险。</div>
            <div v-for="f in result.riskFlags.filter(f => !f.coverage)" :key="f.code" class="mb-1 rounded-lg border px-2 py-1.5 text-[11px]" :class="riskColor[f.level]">
              <div class="font-semibold">{{ f.label }} <span class="opacity-70">· {{ f.level }}</span></div>
              <div class="opacity-80 leading-relaxed">{{ f.detail }}</div>
            </div>
          </div>

          <div v-if="result.riskFlags.some(f => f.coverage)">
            <div class="text-xs text-gray-400 mb-1">数据覆盖声明（本地无数据，未核验 ≠ 无风险）</div>
            <div v-for="f in result.riskFlags.filter(f => f.coverage)" :key="f.code" class="mb-1 rounded-lg border border-edge bg-panel px-2 py-1.5 text-[11px] text-gray-500">
              <div class="font-semibold text-gray-400">{{ f.label }}</div>
              <div class="leading-relaxed mt-0.5">{{ f.detail }}</div>
            </div>
          </div>

          <div class="rounded-lg bg-panel px-3 py-2 text-[11px] text-gray-400">
            <div>按您自设的仓位 {{ (result.plan.positionPct * 100).toFixed(0) }}% 与止损 {{ (result.plan.stopLossPct * 100).toFixed(1) }}%：</div>
            <div class="text-gray-200 mt-0.5">若止损触发，最大亏损约占总资金 <b class="text-bear">{{ pct(result.maxLossOfCapital, 2) }}</b>（不含滑点与跳空）</div>
          </div>

          <div class="text-[10px] text-gray-500 leading-relaxed">{{ result.disclaimer }}</div>
          <details class="text-[11px] text-gray-500">
            <summary class="cursor-pointer">口径与数据说明</summary>
            <ul class="list-disc pl-5 mt-1 space-y-0.5">
              <li v-for="(n, i) in result.notes" :key="i">{{ n }}</li>
            </ul>
          </details>
          <button
            @click="exportCsv('check')"
            :disabled="exporting !== ''"
            class="self-start px-3 py-1 rounded-lg text-[11px] border border-edge text-gray-400 hover:border-accent hover:text-accent disabled:opacity-60"
          >{{ exporting === 'check' ? '导出中…' : '导出体检 CSV（本地）' }}</button>
        </div>
      </div>

      <!-- 历史对照 -->
      <div class="rounded-xl border border-edge bg-panel2 p-4 flex flex-col gap-3">
        <div class="font-semibold">② 历史同类样本对照</div>
        <div class="grid grid-cols-2 gap-3">
          <label class="flex flex-col gap-1 text-[11px] text-gray-500">
            策略
            <select v-model="strategyId" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200">
              <option v-for="s in store.strategies" :key="s.id" :value="s.id">{{ s.name }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-[11px] text-gray-500">
            复盘窗口(交易日)
            <input v-model.number="horizon" type="number" min="1" max="60" step="1" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
          </label>
        </div>
        <button
          @click="runHistory"
          :disabled="busy"
          class="self-start px-4 py-1.5 rounded-lg text-sm font-medium bg-panel border border-edge text-gray-200 hover:border-accent disabled:opacity-60"
        >{{ busy ? '统计中…' : '查看历史分布' }}</button>

        <div v-if="history" class="mt-1 flex flex-col gap-3">
          <div class="text-[11px] text-gray-500">该策略已到期样本 {{ history.totalSamples }} 条；样本内/外按 asOf 时间顺序切分</div>
          <table class="w-full text-[11px]">
            <thead class="text-gray-500">
              <tr class="border-b border-edge">
                <th class="text-left py-1">分段</th>
                <th class="text-right">样本</th>
                <th class="text-right">平均超额</th>
                <th class="text-right">正超额占比</th>
                <th class="text-right">P25 / P50 / P75</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in history.cohorts" :key="c.split" class="border-b border-edge/50 text-gray-300">
                <td class="py-1.5">{{ c.label }}</td>
                <td class="text-right">{{ c.sampleCount }}</td>
                <td class="text-right" :class="c.avgExcess !== null && c.avgExcess > 0 ? 'text-bull' : 'text-bear'">{{ pct(c.avgExcess, 2) }}</td>
                <td class="text-right">{{ pct(c.positiveShare) }}</td>
                <td class="text-right">{{ pct(c.excessP25) }} / {{ pct(c.excessP50) }} / {{ pct(c.excessP75) }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="history.monthlyCohorts.length">
            <div class="text-xs text-gray-400 mb-1">自然月分布漂移观察（replay 事后统计，非按月择时）</div>
            <div class="max-h-48 overflow-y-auto">
              <table class="w-full text-[11px]">
                <thead class="text-gray-500">
                  <tr class="border-b border-edge">
                    <th class="text-left py-1">月份</th>
                    <th class="text-right">样本</th>
                    <th class="text-right">平均超额</th>
                    <th class="text-right">正超额占比</th>
                    <th class="text-right">P25 / P50 / P75</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="c in history.monthlyCohorts" :key="c.month ?? c.label" class="border-b border-edge/50 text-gray-300">
                    <td class="py-1.5">{{ c.month }}</td>
                    <td class="text-right" :class="c.sampleCount < 5 ? 'text-gray-500' : ''">{{ c.sampleCount }}</td>
                    <td class="text-right" :class="c.avgExcess !== null && c.avgExcess > 0 ? 'text-bull' : 'text-bear'">{{ pct(c.avgExcess, 2) }}</td>
                    <td class="text-right">{{ pct(c.positiveShare) }}</td>
                    <td class="text-right">{{ pct(c.excessP25) }} / {{ pct(c.excessP50) }} / {{ pct(c.excessP75) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div class="text-[11px] text-gray-500 leading-relaxed">
            <div v-for="(c, i) in history.caveats" :key="i">· {{ c }}</div>
          </div>
          <div class="text-[10px] text-gray-500 leading-relaxed">{{ history.disclaimer }}</div>
          <button
            @click="exportCsv('history')"
            :disabled="exporting !== ''"
            class="self-start px-3 py-1 rounded-lg text-[11px] border border-edge text-gray-400 hover:border-accent hover:text-accent disabled:opacity-60"
          >{{ exporting === 'history' ? '导出中…' : '导出历史对照 CSV（本地）' }}</button>
        </div>
      </div>
    </div>

    <div v-if="error" class="mt-3 rounded-lg border border-bear/40 bg-bear/10 px-3 py-2 text-xs text-bear">
      {{ error }}
    </div>
    <div v-if="exported" class="mt-3 rounded-lg border border-edge bg-panel2 px-3 py-2 text-xs text-gray-400">
      ✅ {{ exported }}
    </div>
  </div>
</template>
