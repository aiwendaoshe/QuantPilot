<script setup lang="ts">
/**
 * 决策支持（v0.9.38）——给主子「有预测、有推荐、切实可用」的界面。
 *
 * 四个工作台：
 *   ① 概率化前瞻：基于历史样本外统计的条件期望 / 胜率 / 区间 / 置信度 / 可回溯校准；
 *   ② 规则化候选清单：按主子自定义规则筛出 Top-N，每项带依据、风险、按计划最大亏损；
 *   ③ 分组漂移：按行业 / 规模档观察历史超额分布（replay 事后切片）；
 *   ④ 批量体检 CSV：多只标的逐只重算后导出，自带免责、防公式注入。
 *
 * 诚实边界克制呈现：给真实可用的数字与清单，同时一行标清「统计期望非价格预言 / 候选非买入指令」，
 * 不把不确定性包装成保证上涨，也不用免责把功能淹没。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { quantApi } from '../api/quantApi';
import { IPC } from '@shared/constants/channels';
import type { StrategyId } from '@shared/types/signal';
import type {
  Forecast, ScreeningResult, DriftResult, ScreeningRules,
  ExtDataStatus, DecisionExportKind,
} from '@shared/types/decision';
import { DEFAULT_SCREENING_RULES, CAP_TIER_LABEL } from '@shared/types/decision';
import type { EntryPlan } from '@shared/types/entryCheck';
import { DEFAULT_ENTRY_PLAN } from '@shared/types/entryCheck';
import { useStockStore } from '../stores/stockStore';

const store = useStockStore();
type Tab = 'forecast' | 'screen' | 'drift' | 'batch';
const tab = ref<Tab>('forecast');

const strategyId = ref<StrategyId>('maBullish');
const horizon = ref(20);
const forecast = ref<Forecast | null>(null);
const screening = ref<ScreeningResult | null>(null);
const drift = ref<DriftResult | null>(null);
const extStatus = ref<ExtDataStatus | null>(null);

const rules = reactive<ScreeningRules>({ ...DEFAULT_SCREENING_RULES });
const plan = reactive<EntryPlan>({ ...DEFAULT_ENTRY_PLAN });
const batchCodes = ref('');
const batchAsOf = ref('');

const busy = ref('');
const error = ref('');
const notice = ref('');
const exporting = ref('');

const pct = (x: number | null | undefined, d = 1): string =>
  x === null || x === undefined || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`;
const num = (x: number | null | undefined, d = 2): string =>
  x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(d);
/** A股惯例：正=红(bull)，负=绿(bear) */
const signClass = (x: number | null | undefined): string =>
  x === null || x === undefined || !Number.isFinite(x) ? 'text-gray-400' : x >= 0 ? 'text-bull' : 'text-bear';

const tierStyle: Record<string, string> = {
  'evidence-strong': 'text-bull border-bull/50 bg-bull/10',
  'evidence-limited': 'text-amber-400 border-amber-500/40 bg-amber-500/10',
  'no-outperform': 'text-bear border-bear/50 bg-bear/10',
  insufficient: 'text-gray-400 border-edge bg-panel2',
};

const confidencePct = computed(() => (forecast.value ? pct(forecast.value.winRate, 0) : '—'));

function parseCodes(text: string): string[] {
  return text.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean).slice(0, 200);
}

function resetMsg(): void {
  error.value = '';
  notice.value = '';
}

async function loadStatus(): Promise<void> {
  try {
    extStatus.value = await quantApi().invoke(IPC.EXT_STATUS);
  } catch (e) {
    // 状态读取失败不影响主流程，如实提示
    error.value = `扩展数据状态读取失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function runExtSync(): Promise<void> {
  resetMsg();
  busy.value = 'sync';
  try {
    const results = await quantApi().invoke(IPC.EXT_SYNC, { kind: 'all' });
    const okCount = results.filter((r) => r.ok).length;
    const errs = results.filter((r) => !r.ok).map((r) => `${r.kind}: ${r.error}`);
    notice.value = `同步完成：${okCount}/${results.length} 类成功；写入解禁 ${results.find((r) => r.kind === 'unlock')?.written ?? 0} 条 / 指数 ${results.find((r) => r.kind === 'index')?.written ?? 0} 根 / 市值 ${results.find((r) => r.kind === 'marketCap')?.written ?? 0} 只。`;
    if (errs.length) notice.value += ` 失败（如实回传，未伪造）：${errs.join('；')}`;
    await loadStatus();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = '';
  }
}

async function runForecast(): Promise<void> {
  resetMsg();
  busy.value = 'forecast';
  try {
    forecast.value = await quantApi().invoke(IPC.DECISION_FORECAST, {
      strategyId: strategyId.value, horizon: horizon.value,
    });
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    forecast.value = null;
  } finally {
    busy.value = '';
  }
}

async function runScreen(): Promise<void> {
  resetMsg();
  busy.value = 'screen';
  try {
    screening.value = await quantApi().invoke(IPC.DECISION_SCREEN, {
      rules: { ...rules }, plan: { ...plan },
    });
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    screening.value = null;
  } finally {
    busy.value = '';
  }
}

async function runDrift(): Promise<void> {
  resetMsg();
  busy.value = 'drift';
  try {
    drift.value = await quantApi().invoke(IPC.DECISION_DRIFT, {
      strategyId: strategyId.value, horizon: horizon.value,
    });
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    drift.value = null;
  } finally {
    busy.value = '';
  }
}

/** 决策支持 CSV：只传重算参数，不回传界面结果对象（防免责文案被篡改） */
async function exportDecision(kind: DecisionExportKind): Promise<void> {
  resetMsg();
  exporting.value = kind;
  try {
    let req: Record<string, unknown> = { kind };
    if (kind === 'forecast' || kind === 'drift') {
      req = { ...req, strategyId: strategyId.value, horizon: horizon.value };
    } else if (kind === 'candidates') {
      req = { ...req, rules: { ...rules }, plan: { ...plan } };
    } else {
      const codes = parseCodes(batchCodes.value);
      if (!codes.length) {
        error.value = '请至少输入一个股票代码（逗号 / 空格 / 换行分隔）。';
        return;
      }
      req = { ...req, codes, asOf: batchAsOf.value.trim() || undefined, plan: { ...plan } };
    }
    const res = await quantApi().invoke(IPC.DECISION_EXPORT_CSV, req as never);
    if (res.canceled) return;
    if (!res.ok) {
      error.value = res.error ?? '导出失败';
      return;
    }
    notice.value = `已导出：${res.path}（${res.bytes} 字节 / ${res.rows} 行）`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    exporting.value = '';
  }
}

onMounted(async () => {
  try { await store.loadStrategies(); } catch { /* 下拉失败可手输 */ }
  await loadStatus();
});
</script>

<template>
  <div>
    <!-- 标题 + 克制护栏 -->
    <div class="flex items-start justify-between gap-4 flex-wrap">
      <div>
        <h1 class="text-xl font-bold">前瞻与候选 <span class="text-xs font-normal text-gray-500 ml-2">DECISION SUPPORT</span></h1>
        <p class="text-xs text-gray-500 mt-0.5">
          给您可以直接拿来辅助决策的<b class="text-gray-300">概率化前瞻</b>与<b class="text-gray-300">规则化候选清单</b>；
          每个数字都标清口径与失效率，<b class="text-amber-400">统计期望不是价格预言、候选不是买入指令</b>。
        </p>
      </div>
      <span class="text-[10px] px-2 py-1 rounded border border-edge text-gray-500 shrink-0">非投资建议 · 决策请您自行拍板</span>
    </div>

    <!-- 真实数据源状态条 -->
    <div class="mt-3 rounded-xl border border-edge bg-panel2 px-4 py-3">
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div class="text-xs font-semibold text-gray-300">真实扩展数据 <span class="text-[10px] font-normal text-gray-500 ml-1">东财直连 · 失败如实回传、绝不伪造</span></div>
        <button
          @click="runExtSync" :disabled="busy === 'sync'"
          class="px-3 py-1 rounded-lg text-[11px] border border-accent/60 text-accent hover:bg-accent/10 disabled:opacity-60"
        >{{ busy === 'sync' ? '同步中…' : '同步真实数据（解禁 / 指数 / 市值）' }}</button>
      </div>
      <div v-if="extStatus" class="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
        <div class="rounded-lg border border-edge bg-panel px-3 py-2">
          <div class="text-gray-500">解禁日历</div>
          <div class="num text-gray-200 mt-0.5">{{ extStatus.unlock.rows }} 条 <span class="text-gray-500 font-normal">· {{ extStatus.unlock.lastSync ? extStatus.unlock.lastSync.slice(0, 10) : '未同步' }}</span></div>
          <div v-if="extStatus.unlock.lastError" class="text-bear mt-0.5">失败：{{ extStatus.unlock.lastError }}</div>
        </div>
        <div class="rounded-lg border border-edge bg-panel px-3 py-2">
          <div class="text-gray-500">指数日 K</div>
          <div class="num text-gray-200 mt-0.5">{{ extStatus.index.rows }} 根 <span class="text-gray-500 font-normal">· {{ extStatus.index.indexCodes.length }} 个指数</span></div>
          <div v-if="extStatus.index.lastError" class="text-bear mt-0.5">失败：{{ extStatus.index.lastError }}</div>
        </div>
        <div class="rounded-lg border border-edge bg-panel px-3 py-2">
          <div class="text-gray-500">个股市值快照</div>
          <div class="num text-gray-200 mt-0.5">{{ extStatus.marketCap.rows }} 只 <span class="text-gray-500 font-normal">· {{ extStatus.marketCap.lastSync ? extStatus.marketCap.lastSync.slice(0, 10) : '未同步' }}</span></div>
          <div v-if="extStatus.marketCap.lastError" class="text-bear mt-0.5">失败：{{ extStatus.marketCap.lastError }}</div>
        </div>
      </div>
      <details v-if="extStatus" class="mt-2 text-[10px] text-gray-500">
        <summary class="cursor-pointer">数据覆盖范围与口径声明</summary>
        <ul class="list-disc pl-5 mt-1 space-y-0.5 leading-relaxed">
          <li v-for="(n, i) in extStatus.coverageNotes" :key="i">{{ n }}</li>
        </ul>
        <div class="mt-1 text-gray-400">{{ extStatus.disclaimer }}</div>
      </details>
    </div>

    <!-- Tab 条 -->
    <div class="mt-4 flex gap-1 border-b border-edge">
      <button v-for="t in [
        { k: 'forecast', label: '① 概率化前瞻' },
        { k: 'screen', label: '② 候选清单' },
        { k: 'drift', label: '③ 行业/规模漂移' },
        { k: 'batch', label: '④ 批量体检 CSV' },
      ]" :key="t.k" @click="tab = t.k as Tab"
        class="px-4 py-2 text-xs rounded-t-lg border-b-2 -mb-px"
        :class="tab === t.k ? 'border-accent text-accent bg-panel2' : 'border-transparent text-gray-500 hover:text-gray-300'">
        {{ t.label }}
      </button>
    </div>

    <!-- ① 概率化前瞻 -->
    <div v-if="tab === 'forecast'" class="mt-4 space-y-3">
      <div class="rounded-xl border border-edge bg-panel2 px-4 py-3 flex items-end gap-3 flex-wrap">
        <label class="text-[11px] text-gray-400">策略
          <select v-model="strategyId" class="ml-2 bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200">
            <option v-for="s in store.strategies" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <label class="text-[11px] text-gray-400">复盘窗口(日)
          <input v-model.number="horizon" type="number" min="1" max="60" class="ml-2 w-20 bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200 num" />
        </label>
        <button @click="runForecast" :disabled="busy === 'forecast'"
          class="px-4 py-1.5 rounded-lg text-xs bg-accent/20 border border-accent/60 text-accent hover:bg-accent/30 disabled:opacity-60">
          {{ busy === 'forecast' ? '计算中…' : '生成前瞻' }}
        </button>
        <button @click="exportDecision('forecast')" :disabled="exporting !== ''"
          class="px-3 py-1.5 rounded-lg text-[11px] border border-edge text-gray-400 hover:border-accent hover:text-accent disabled:opacity-60">
          导出前瞻 CSV（本地）
        </button>
      </div>

      <div v-if="forecast" class="rounded-xl border border-edge bg-panel2 px-4 py-4 space-y-3">
        <div class="flex items-start justify-between gap-3 flex-wrap">
          <div class="text-sm font-semibold text-gray-200 leading-relaxed max-w-2xl">{{ forecast.forecastLabel }}</div>
          <span class="text-[11px] px-2 py-1 rounded border shrink-0" :class="tierStyle[forecast.confidenceTier]">
            {{ forecast.confidenceTier }} · {{ forecast.confidenceLabel }}
          </span>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">样本外条件期望超额</div>
            <div class="num text-lg mt-0.5" :class="signClass(forecast.pointEstimate)">{{ pct(forecast.pointEstimate) }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">中间 50% 区间 [P25, P75]</div>
            <div class="num text-sm mt-1" :class="signClass(forecast.pointEstimate)">{{ pct(forecast.expectedRange[0]) }} ~ {{ pct(forecast.expectedRange[1]) }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">样本外历史胜率</div>
            <div class="num text-lg mt-0.5 text-gray-200">{{ confidencePct }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">样本外 / 样本内 样本数</div>
            <div class="num text-lg mt-0.5 text-gray-200">{{ forecast.sampleCount }} / {{ forecast.inSampleCount }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">样本内均值</div>
            <div class="num text-sm mt-1" :class="signClass(forecast.inSampleAvg)">{{ pct(forecast.inSampleAvg) }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">样本外均值（= 点估计）</div>
            <div class="num text-sm mt-1" :class="signClass(forecast.outSampleAvg)">{{ pct(forecast.outSampleAvg) }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">超额离散度 / t 统计</div>
            <div class="num text-sm mt-1 text-gray-200">{{ pct(forecast.dispersion) }} / {{ num(forecast.tStat) }}</div>
          </div>
          <div class="rounded-lg border border-edge bg-panel px-3 py-2">
            <div class="text-[10px] text-gray-500">数据截至 / 窗口</div>
            <div class="num text-sm mt-1 text-gray-200">{{ forecast.asOf || '—' }} / {{ forecast.horizon }}日</div>
          </div>
        </div>
        <div class="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300 leading-relaxed">
          <b>过拟合衰减：</b>{{ forecast.decayNote }}
        </div>
        <div class="text-[10px] text-gray-500">
          可回溯校准：<span class="num">{{ forecast.calibration.forecastId }}</span> ·
          实际超额 <b>{{ forecast.calibration.actualExcess === null ? '未到期（窗口到期后回填）' : pct(forecast.calibration.actualExcess) }}</b> ·
          命中区间 <b>{{ forecast.calibration.hitRange === null ? '未到期' : (forecast.calibration.hitRange ? '是' : '否') }}</b>
        </div>
        <details class="text-[11px] text-gray-500">
          <summary class="cursor-pointer">口径披露 / caveats</summary>
          <ul class="list-disc pl-5 mt-1 space-y-0.5"><li v-for="(c, i) in forecast.caveats" :key="i">{{ c }}</li></ul>
        </details>
        <div class="text-[10px] text-gray-500 leading-relaxed">{{ forecast.disclaimer }}</div>
      </div>
      <div v-else-if="!busy" class="rounded-xl border border-edge bg-panel2 px-4 py-6 text-xs text-gray-500 text-center">
        选择策略与窗口，点「生成前瞻」查看基于历史样本外统计的条件期望、胜率与置信度。
      </div>
    </div>

    <!-- ② 规则化候选清单 -->
    <div v-if="tab === 'screen'" class="mt-4 space-y-3">
      <div class="rounded-xl border border-edge bg-panel2 px-4 py-3">
        <div class="text-[11px] text-gray-400 mb-2 font-semibold">您的筛选规则（软件按规则排，不替您拍板）</div>
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-[11px]">
          <label class="text-gray-500">完备度下限
            <input v-model.number="rules.minCompleteness" type="number" min="0" max="100" class="w-full mt-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200 num" />
          </label>
          <label class="text-gray-500">最多风险条数
            <input v-model.number="rules.maxRiskFlags" type="number" min="0" max="20" class="w-full mt-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200 num" />
          </label>
          <label class="text-gray-500">Top-N
            <input v-model.number="rules.topN" type="number" min="1" max="100" class="w-full mt-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200 num" />
          </label>
          <label class="text-gray-500">候选池
            <select v-model="rules.pool" class="w-full mt-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200">
              <option value="watchlist">我的自选</option>
              <option value="recent-signals">最近信号</option>
              <option value="all">全市场(前500)</option>
            </select>
          </label>
          <label class="flex items-center gap-2 text-gray-500 self-end pb-2">
            <input v-model="rules.excludeBlock" type="checkbox" class="accent-amber-500" /> 排除 block 级风险
          </label>
          <label class="flex items-center gap-2 text-gray-500 self-end pb-2">
            <input v-model="rules.requireTrend" type="checkbox" class="accent-amber-500" /> 要求趋势达标
          </label>
        </div>
        <div class="mt-2 flex items-end gap-3 flex-wrap text-[11px] text-gray-500">
          <span>交易计划：</span>
          <label>止损% <input v-model.number="plan.stopLossPct" type="number" step="0.01" min="0" max="0.5" class="w-20 ml-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200 num" /></label>
          <label>仓位% <input v-model.number="plan.positionPct" type="number" step="0.01" min="0" max="1" class="w-20 ml-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200 num" /></label>
          <label>持有日 <input v-model.number="plan.holdDays" type="number" min="1" max="250" class="w-20 ml-1 bg-panel border border-edge rounded px-2 py-1 text-gray-200 num" /></label>
          <span class="text-gray-600">（小数：0.05 = 5%）</span>
        </div>
        <div class="mt-3 flex gap-2 flex-wrap">
          <button @click="runScreen" :disabled="busy === 'screen'"
            class="px-4 py-1.5 rounded-lg text-xs bg-accent/20 border border-accent/60 text-accent hover:bg-accent/30 disabled:opacity-60">
            {{ busy === 'screen' ? '扫描中…' : '生成候选清单' }}
          </button>
          <button @click="exportDecision('candidates')" :disabled="exporting !== ''"
            class="px-3 py-1.5 rounded-lg text-[11px] border border-edge text-gray-400 hover:border-accent hover:text-accent disabled:opacity-60">导出候选 CSV（本地）</button>
        </div>
      </div>

      <div v-if="screening" class="rounded-xl border border-edge bg-panel2 px-4 py-3 space-y-3">
        <div class="flex items-center justify-between gap-3 flex-wrap text-[11px]">
          <div class="text-gray-400">{{ screening.poolNote }}</div>
          <div class="num text-gray-300">扫描 <b>{{ screening.scanned }}</b> · 命中 <b class="text-accent">{{ screening.passed }}</b> · 淘汰 <b>{{ screening.rejected }}</b> · 输出 <b>{{ screening.candidates.length }}</b></div>
          <!-- v0.9.39 组合级风控：与回测同一套 RiskGate，只提示不删候选 -->
          <div class="mt-1 rounded border px-2 py-1 text-[11px]"
               :class="screening.riskGate.allowed ? 'border-edge text-gray-400' : 'border-warn/40 bg-warn/5 text-warn'">
            组合敞口：{{ screening.riskGate.reason }}
            <span class="text-gray-500">（总仓位上限 {{ (screening.riskGate.limits.maxTotalPct * 100).toFixed(0) }}% ·
              单票上限 {{ (screening.riskGate.limits.maxSinglePct * 100).toFixed(0) }}% ·
              持仓上限 {{ screening.riskGate.limits.maxPositions }} 笔）</span>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-[11px] border-collapse">
            <thead>
              <tr class="text-gray-500 border-b border-edge">
                <th class="text-left py-1.5 px-2">#</th>
                <th class="text-left py-1.5 px-2">代码 / 名称</th>
                <th class="text-left py-1.5 px-2">行业</th>
                <th class="text-left py-1.5 px-2">规模档</th>
                <th class="text-right py-1.5 px-2">完备度</th>
                <th class="text-right py-1.5 px-2">风险</th>
                <th class="text-right py-1.5 px-2">按计划最大亏损</th>
                <th class="text-left py-1.5 px-2">临近解禁</th>
                <th class="text-left py-1.5 px-2">入选依据</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in screening.candidates" :key="c.code" class="border-b border-edge/60 hover:bg-panel">
                <td class="py-1.5 px-2 num text-gray-500">{{ c.rank }}</td>
                <td class="py-1.5 px-2"><span class="num text-gray-200">{{ c.code }}</span><br /><span class="text-gray-400">{{ c.name }}</span></td>
                <td class="py-1.5 px-2 text-gray-400">{{ c.industry }}</td>
                <td class="py-1.5 px-2 text-gray-400">{{ CAP_TIER_LABEL[c.capTier] }}</td>
                <td class="py-1.5 px-2 text-right num" :class="c.completeness >= 75 ? 'text-bull' : 'text-gray-200'">{{ c.completeness }}</td>
                <td class="py-1.5 px-2 text-right num" :class="c.riskCount ? 'text-amber-400' : 'text-gray-500'">{{ c.riskCount }}</td>
                <td class="py-1.5 px-2 text-right num text-bear">{{ pct(c.maxLossOfCapital) }}</td>
                <td class="py-1.5 px-2 text-[10px] text-amber-400 max-w-[160px]">{{ c.unlockHint ?? '—' }}</td>
                <td class="py-1.5 px-2 text-[10px] text-gray-500 max-w-[260px]">{{ c.reasons.join(' / ') }}</td>
              </tr>
              <tr v-if="!screening.candidates.length"><td colspan="9" class="py-4 text-center text-gray-500">无标的命中当前规则；可调低门槛或先在自选 / 信号日志添加标的。</td></tr>
            </tbody>
          </table>
        </div>
        <details class="text-[11px] text-gray-500">
          <summary class="cursor-pointer">口径披露 / caveats</summary>
          <ul class="list-disc pl-5 mt-1 space-y-0.5"><li v-for="(c, i) in screening.caveats" :key="i">{{ c }}</li></ul>
        </details>
        <div class="text-[10px] text-gray-500 leading-relaxed">{{ screening.disclaimer }}</div>
      </div>
      <div v-else-if="!busy" class="rounded-xl border border-edge bg-panel2 px-4 py-6 text-xs text-gray-500 text-center">
        设好门槛与交易计划，点「生成候选清单」拿到按您规则排出的 Top-N。
      </div>
    </div>

    <!-- ③ 行业/规模漂移 -->
    <div v-if="tab === 'drift'" class="mt-4 space-y-3">
      <div class="rounded-xl border border-edge bg-panel2 px-4 py-3 flex items-end gap-3 flex-wrap">
        <label class="text-[11px] text-gray-400">策略
          <select v-model="strategyId" class="ml-2 bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200">
            <option v-for="s in store.strategies" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <label class="text-[11px] text-gray-400">复盘窗口(日)
          <input v-model.number="horizon" type="number" min="1" max="60" class="ml-2 w-20 bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200 num" />
        </label>
        <button @click="runDrift" :disabled="busy === 'drift'"
          class="px-4 py-1.5 rounded-lg text-xs bg-accent/20 border border-accent/60 text-accent hover:bg-accent/30 disabled:opacity-60">
          {{ busy === 'drift' ? '计算中…' : '生成分组漂移' }}
        </button>
        <button @click="exportDecision('drift')" :disabled="exporting !== ''"
          class="px-3 py-1.5 rounded-lg text-[11px] border border-edge text-gray-400 hover:border-accent hover:text-accent disabled:opacity-60">导出漂移 CSV（本地）</button>
      </div>

      <div v-if="drift" class="rounded-xl border border-edge bg-panel2 px-4 py-3 space-y-3">
        <div class="text-[11px] text-gray-400">{{ drift.method }}</div>
        <div v-for="grp in [
          { name: '按行业分组', rows: drift.industry },
          { name: '按规模档分组（asOf 当日成交额分位代理，零前视）', rows: drift.capTier },
        ]" :key="grp.name">
          <div class="text-xs font-semibold text-gray-300 mb-1">{{ grp.name }}</div>
          <div class="overflow-x-auto">
            <table class="w-full text-[11px] border-collapse">
              <thead><tr class="text-gray-500 border-b border-edge">
                <th class="text-left py-1 px-2">分组</th><th class="text-right py-1 px-2">样本数</th>
                <th class="text-right py-1 px-2">平均超额</th><th class="text-right py-1 px-2">正超额占比</th>
                <th class="text-right py-1 px-2">P25</th><th class="text-right py-1 px-2">P50</th><th class="text-right py-1 px-2">P75</th>
              </tr></thead>
              <tbody>
                <tr v-for="c in grp.rows" :key="c.key" class="border-b border-edge/60">
                  <td class="py-1 px-2 text-gray-300">{{ c.label }}</td>
                  <td class="py-1 px-2 text-right num" :class="c.sampleCount < 10 ? 'text-amber-400' : 'text-gray-400'">{{ c.sampleCount }}</td>
                  <td class="py-1 px-2 text-right num" :class="signClass(c.avgExcess)">{{ pct(c.avgExcess) }}</td>
                  <td class="py-1 px-2 text-right num text-gray-300">{{ c.positiveShare === null ? '—' : (c.positiveShare * 100).toFixed(0) + '%' }}</td>
                  <td class="py-1 px-2 text-right num" :class="signClass(c.excessP25)">{{ pct(c.excessP25) }}</td>
                  <td class="py-1 px-2 text-right num" :class="signClass(c.excessP50)">{{ pct(c.excessP50) }}</td>
                  <td class="py-1 px-2 text-right num" :class="signClass(c.excessP75)">{{ pct(c.excessP75) }}</td>
                </tr>
                <tr v-if="!grp.rows.length"><td colspan="7" class="py-3 text-center text-gray-500">无已到期样本</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <details class="text-[11px] text-gray-500">
          <summary class="cursor-pointer">口径披露 / caveats</summary>
          <ul class="list-disc pl-5 mt-1 space-y-0.5"><li v-for="(c, i) in drift.caveats" :key="i">{{ c }}</li></ul>
        </details>
        <div class="text-[10px] text-gray-500 leading-relaxed">{{ drift.disclaimer }}</div>
      </div>
      <div v-else-if="!busy" class="rounded-xl border border-edge bg-panel2 px-4 py-6 text-xs text-gray-500 text-center">
        点「生成分组漂移」按行业与规模档观察历史超额分布，识别分布是否随分组变化。
      </div>
    </div>

    <!-- ④ 批量体检 CSV -->
    <div v-if="tab === 'batch'" class="mt-4 space-y-3">
      <div class="rounded-xl border border-edge bg-panel2 px-4 py-3 space-y-2">
        <div class="text-[11px] text-gray-400">多只股票批量入场体检 → 一次性导出本地 CSV（每行一只，自带完整口径与免责）。</div>
        <textarea v-model="batchCodes" rows="5" placeholder="sh.600000, sh.600519, sz.000001 …（逗号 / 空格 / 换行分隔，最多 200 只）"
          class="w-full bg-panel border border-edge rounded px-3 py-2 text-xs text-gray-200 num focus:border-accent outline-none"></textarea>
        <div class="flex items-end gap-3 flex-wrap text-[11px] text-gray-500">
          <label>截至交易日（留空取库内最新）
            <input v-model="batchAsOf" placeholder="YYYY-MM-DD" class="ml-2 w-36 bg-panel border border-edge rounded px-2 py-1 text-gray-200" />
          </label>
          <span>共 <b class="num text-gray-300">{{ parseCodes(batchCodes).length }}</b> 只</span>
        </div>
        <div class="flex gap-2 flex-wrap">
          <button @click="exportDecision('batch-check')" :disabled="exporting !== ''"
            class="px-4 py-1.5 rounded-lg text-xs bg-accent/20 border border-accent/60 text-accent hover:bg-accent/30 disabled:opacity-60">
            {{ exporting === 'batch-check' ? '导出中…' : '批量体检并导出 CSV（本地）' }}
          </button>
          <RouterLink to="/watchlist" class="px-3 py-1.5 rounded-lg text-[11px] border border-edge text-gray-400 hover:border-accent hover:text-accent">去我的自选复制代码</RouterLink>
        </div>
        <div class="text-[10px] text-gray-500 leading-relaxed">
          服务层按同一口径逐只重算后写盘，不信任界面结果对象；复用 csvCell 防公式注入、UTF-8 BOM、数字原始小数；
          候选清单 / 前瞻 / 漂移也可在各自页签单独导出。批量体检不预测未来走势、不构成投资建议。
        </div>
      </div>
    </div>

    <div v-if="error" class="mt-3 rounded-lg border border-bear/40 bg-bear/10 px-3 py-2 text-xs text-bear">{{ error }}</div>
    <div v-if="notice" class="mt-3 rounded-lg border border-edge bg-panel2 px-3 py-2 text-xs text-gray-300">✅ {{ notice }}</div>
  </div>
</template>
