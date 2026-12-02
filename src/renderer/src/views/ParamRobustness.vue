<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { quantApi } from '../api/quantApi';
import type { BacktestOptions } from '@shared/types/backtest';
import type { StrategyId } from '@shared/types/signal';
import type { StrategyMeta } from '@shared/types/strategy';
import type {
  ParamAxis,
  ParamRobustnessResult,
  RobustnessCell,
  RobustnessVerdict,
} from '@shared/types/paramRobustness';

const strategies = ref<StrategyMeta[]>([]);
const strategyId = ref<StrategyId | ''>('');
const running = ref(false);
const errorMsg = ref('');
const result = ref<ParamRobustnessResult | null>(null);

function dateOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}
const startDate = ref(dateOffset(365 * 2));
const endDate = ref(dateOffset(1));
const poolLimit = ref(80);

const opts = reactive<BacktestOptions>({
  initialCapital: 100_000,
  commissionRate: 0.00025,
  stampTaxRate: 0.001,
  minCommission: 5,
  slippage: 0.001,
  stopLossPct: 0.07,
  takeProfitPct: 0,
  tPlusOne: true,
  holdDays: 5,
  respectLimitUpDown: true,
  riskFreeRate: 0.02,
});

/** 回测参数可选轴（label + 默认值提示） */
const BT_AXES: { key: string; label: string; defaultValues: string }[] = [
  { key: 'holdDays', label: '持仓天数', defaultValues: '3,5,8,10' },
  { key: 'stopLossPct', label: '止损比例', defaultValues: '0.05,0.07,0.1' },
  { key: 'takeProfitPct', label: '止盈比例', defaultValues: '0,0.05,0.1' },
  { key: 'slippage', label: '滑点', defaultValues: '0.0005,0.001,0.002' },
];
const btLabel = (key: string): string => BT_AXES.find((a) => a.key === key)?.label ?? key;

interface AxisForm {
  source: 'backtest' | 'strategy';
  key: string;
  values: string;
}
const xForm = reactive<AxisForm>({ source: 'backtest', key: 'holdDays', values: '3,5,8,10' });
const yForm = reactive<AxisForm>({ source: 'backtest', key: 'stopLossPct', values: '0.05,0.07,0.1' });

/** 当前策略的数值型策略参数（可作为轴） */
const strategyNumberFields = computed(() =>
  (strategies.value.find((s) => s.id === strategyId.value)?.paramSchema ?? []).filter(
    (f) => f.type === 'number',
  ),
);

function parseValues(raw: string): number[] {
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(Number)
    .filter((n) => Number.isFinite(n));
}

function axisOf(form: AxisForm): ParamAxis {
  return {
    source: form.source,
    key: form.key,
    label: form.source === 'backtest' ? btLabel(form.key) : form.key,
    values: parseValues(form.values),
  };
}

/** 切换轴来源/key 时，自动带入一组合理默认值 */
function suggestValues(target: AxisForm): void {
  if (target.source === 'backtest') {
    target.values = BT_AXES.find((a) => a.key === target.key)?.defaultValues ?? '0,1,2';
  } else {
    const f = strategyNumberFields.value.find((x) => x.key === target.key);
    if (!f) {
      target.values = '0,1,2';
      return;
    }
    const mid = Number(f.default) || 0;
    const span = Math.max(1, Math.abs(Number(f.max ?? mid + 2) - Number(f.min ?? mid - 2)));
    target.values = [
      +(mid - span / 3).toFixed(3),
      +mid.toFixed(3),
      +(mid + span / 3).toFixed(3),
    ]
      .filter((n, i, arr) => arr.indexOf(n) === i)
      .join(',');
  }
}

function onSourceChange(target: AxisForm): void {
  if (target.source === 'strategy') {
    const f = strategyNumberFields.value[0];
    target.key = f?.key ?? '';
  } else {
    target.key = BT_AXES[0]!.key;
  }
  suggestValues(target);
}

watch(strategyId, () => {
  // 策略变了，若某轴指向旧的策略参数则重置为回测轴，避免 key 失效
  for (const t of [xForm, yForm]) {
    if (t.source === 'strategy' && !strategyNumberFields.value.some((f) => f.key === t.key)) {
      t.source = 'backtest';
      t.key = BT_AXES[0]!.key;
      suggestValues(t);
    }
  }
});

async function run(): Promise<void> {
  errorMsg.value = '';
  if (!strategyId.value) {
    errorMsg.value = '请先选择策略';
    return;
  }
  if (!startDate.value || !endDate.value || startDate.value >= endDate.value) {
    errorMsg.value = '请填写有效的起止日期';
    return;
  }
  const xAxis = axisOf(xForm);
  const yAxis = axisOf(yForm);
  if (xAxis.values.length < 2 || yAxis.values.length < 2) {
    errorMsg.value = 'X / Y 轴各至少需要 2 个取值（逗号分隔）';
    return;
  }
  if (xAxis.values.length > 9 || yAxis.values.length > 9) {
    errorMsg.value = '每条轴最多 9 个取值，格子太多会非常慢';
    return;
  }
  running.value = true;
  try {
    result.value = await quantApi().invoke('paramRobustness:run', {
      strategyId: strategyId.value as StrategyId,
      config: {
        strategyId: strategyId.value as StrategyId,
        startDate: startDate.value,
        endDate: endDate.value,
        options: { ...opts },
        xAxis,
        yAxis,
        poolLimit: poolLimit.value,
      },
    });
  } catch (e) {
    errorMsg.value = `计算失败：${String(e)}`;
  } finally {
    running.value = false;
  }
}

// ---- 网格矩阵：行=Y 轴，列=X 轴 ----
const grid = computed(() => {
  const r = result.value;
  if (!r) return [];
  const xLen = r.xAxis.values.length;
  const rows: { yValue: number; cells: RobustnessCell[] }[] = [];
  for (let yi = 0; yi < r.yAxis.values.length; yi++) {
    const rowCells: RobustnessCell[] = [];
    for (let xi = 0; xi < xLen; xi++) {
      rowCells.push(
        r.cells.find((c) => c.xIndex === xi && c.yIndex === yi) ?? {
          xIndex: xi, yIndex: yi, xValue: r.xAxis.values[xi]!, yValue: r.yAxis.values[yi]!,
          totalReturn: 0, sharpe: 0, maxDrawdown: 0, winRate: 0, totalTrades: 0, failed: true,
        },
      );
    }
    rows.push({ yValue: r.yAxis.values[yi]!, cells: rowCells });
  }
  return rows;
});

/**
 * 涨红跌绿：正收益红、负收益绿，透明度随幅度；失败格灰。
 * v0.9.58：**0 笔成交单独一档（中性灰蓝）**——它不是「打平」，是「没交易」，
 * 不能和真正的 0% 挤在同一颜色里，否则用户会把「策略一次没出手」看成「收益持平」。
 */
function cellStyle(c: RobustnessCell): Record<string, string> {
  if (c.failed) return { background: 'rgba(100,116,139,0.18)', color: '#64748b' };
  if (c.totalTrades === 0) return { background: 'rgba(100,116,139,0.10)', color: '#94a3b8' };
  const ret = c.totalReturn;
  const alpha = 0.16 + Math.min(Math.abs(ret) / 0.5, 1) * 0.62;
  const rgb = ret > 0 ? '239,68,68' : ret < 0 ? '34,197,94' : '148,163,184';
  return { background: `rgba(${rgb},${alpha.toFixed(2)})`, color: '#fff' };
}
const pct = (v: number | null, digits = 1): string =>
  v === null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)}%`;

const verdictClass = (v: RobustnessVerdict): string =>
  ({
    'stable-plateau': 'text-red-400 border-red-500/40 bg-red-500/10',
    'isolated-peak': 'text-amber-400 border-amber-500/40 bg-amber-500/10',
    'mostly-negative': 'text-green-400 border-green-500/40 bg-green-500/10',
    'no-signal': 'text-gray-400 border-gray-500/40 bg-gray-500/10',
    mixed: 'text-sky-400 border-sky-500/40 bg-sky-500/10',
    insufficient: 'text-gray-400 border-edge bg-panel2',
  })[v];

function fmtVal(v: number): string {
  return Math.abs(v) >= 1 ? String(v) : String(+v.toFixed(4));
}

onMounted(async () => {
  strategies.value = await quantApi().invoke('strategy:list');
  if (!strategyId.value && strategies.value.length) strategyId.value = strategies.value[0]!.id;
});
</script>

<template>
  <div class="p-4 space-y-4 max-w-6xl mx-auto">
    <!-- 配置区 -->
    <section class="bg-panel2 border border-edge rounded-xl p-3">
      <h1 class="text-base font-semibold text-gray-200 mb-1">参数稳健性热力图</h1>
      <p class="text-[11px] text-gray-500 mb-3">
        双参数网格 × 严格回测。用途是识别「过拟合尖峰」——最优格孤立突出、邻域却差，就是调参陷阱；一片都好才相对可信。
      </p>
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
        <label class="block">
          <span class="text-gray-400">策略</span>
          <select v-model="strategyId" class="mt-1 w-full bg-panel border border-edge rounded px-2 py-1.5 text-gray-200">
            <option value="" disabled>请选择</option>
            <option v-for="s in strategies" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <label class="block">
          <span class="text-gray-400">开始日期</span>
          <input v-model="startDate" type="date" class="mt-1 w-full bg-panel border border-edge rounded px-2 py-1.5 text-gray-200" />
        </label>
        <label class="block">
          <span class="text-gray-400">结束日期</span>
          <input v-model="endDate" type="date" class="mt-1 w-full bg-panel border border-edge rounded px-2 py-1.5 text-gray-200" />
        </label>
        <label class="block">
          <span class="text-gray-400">标的池上限（越大越慢）</span>
          <input v-model.number="poolLimit" type="number" min="20" max="500" class="mt-1 w-full bg-panel border border-edge rounded px-2 py-1.5 text-gray-200" />
        </label>
      </div>

      <!-- 双轴配置 -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
        <div class="border border-edge rounded-lg p-2.5 space-y-2">
          <div class="text-xs font-medium text-sky-400">X 轴（表格列）</div>
          <div class="flex gap-2">
            <select v-model="xForm.source" class="bg-panel border border-edge rounded px-2 py-1 text-gray-200 flex-1" @change="onSourceChange(xForm)">
              <option value="backtest">回测参数</option>
              <option value="strategy">策略参数</option>
            </select>
            <select v-model="xForm.key" class="bg-panel border border-edge rounded px-2 py-1 text-gray-200 flex-1" @change="suggestValues(xForm)">
              <template v-if="xForm.source === 'backtest'">
                <option v-for="a in BT_AXES" :key="a.key" :value="a.key">{{ a.label }}</option>
              </template>
              <template v-else>
                <option v-for="f in strategyNumberFields" :key="f.key" :value="f.key">{{ f.label }}</option>
              </template>
            </select>
          </div>
          <input v-model="xForm.values" placeholder="逗号分隔，如 3,5,8,10" class="w-full bg-panel border border-edge rounded px-2 py-1 text-gray-200" />
          <div class="text-[10px] text-gray-500">取值个数 = 列数（2~9）</div>
        </div>
        <div class="border border-edge rounded-lg p-2.5 space-y-2">
          <div class="text-xs font-medium text-violet-400">Y 轴（表格行）</div>
          <div class="flex gap-2">
            <select v-model="yForm.source" class="bg-panel border border-edge rounded px-2 py-1 text-gray-200 flex-1" @change="onSourceChange(yForm)">
              <option value="backtest">回测参数</option>
              <option value="strategy">策略参数</option>
            </select>
            <select v-model="yForm.key" class="bg-panel border border-edge rounded px-2 py-1 text-gray-200 flex-1" @change="suggestValues(yForm)">
              <template v-if="yForm.source === 'backtest'">
                <option v-for="a in BT_AXES" :key="a.key" :value="a.key">{{ a.label }}</option>
              </template>
              <template v-else>
                <option v-for="f in strategyNumberFields" :key="f.key" :value="f.key">{{ f.label }}</option>
              </template>
            </select>
          </div>
          <input v-model="yForm.values" placeholder="逗号分隔，如 0.05,0.07,0.1" class="w-full bg-panel border border-edge rounded px-2 py-1 text-gray-200" />
          <div class="text-[10px] text-gray-500">取值个数 = 行数（2~9）</div>
        </div>
      </div>

      <div class="flex items-center gap-3 mt-3 flex-wrap">
        <button
          @click="run"
          :disabled="running || !strategyId"
          class="px-4 py-1.5 rounded-lg bg-accent text-white text-xs font-medium hover:opacity-90 disabled:opacity-50"
        >
          {{ running ? '扫描中（多格回测，请稍候）…' : '生成热力图' }}
        </button>
        <span class="text-[11px] text-gray-500">
          其余回测参数沿用默认值（T+1 / 涨跌停不可成交 / 印花税千1 / 佣金万2.5 全开）
        </span>
      </div>
      <p v-if="errorMsg" class="text-xs text-red-400 mt-2">{{ errorMsg }}</p>
    </section>

    <template v-if="result">
      <!-- 稳健性诊断卡 -->
      <section class="border rounded-xl p-4" :class="verdictClass(result.verdict)">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <h2 class="text-sm font-semibold">稳健性诊断：{{ result.verdict }}</h2>
          <span class="text-[11px] opacity-80">{{ result.strategyName }} · {{ result.startDate }} ~ {{ result.endDate }}</span>
        </div>
        <p class="text-xs mt-2 leading-relaxed">{{ result.verdictLabel }}</p>
        <p class="text-xs mt-1.5 leading-relaxed opacity-90">{{ result.conclusion }}</p>
      </section>

      <!-- 诊断指标 -->
      <!-- v0.9.58：0 笔成交时，下面四张卡的百分比都失去解释意义，先说明再展示，避免误读 -->
      <div
        v-if="result.verdict === 'no-signal'"
        class="rounded-lg border border-gray-500/30 bg-gray-500/10 px-3 py-2 text-[11.5px] text-gray-400 leading-relaxed"
      >
        下面四项指标衡量的是<b class="text-gray-300">交易结果</b>，而本次网格
        <b class="text-gray-300">一笔都没成交</b>——所以它们的数字没有解释意义。
        请先按上方结论里的排查顺序核对策略参数口径与数据区间，再回来看这张图。
      </div>
      <section class="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">正收益格占比</div>
          <div class="text-lg font-bold" :class="result.stats.positiveRatio >= 0.5 ? 'text-red-400' : 'text-green-400'">
            {{ pct(result.stats.positiveRatio, 0) }}
          </div>
          <div class="text-[10px] text-gray-600">{{ result.stats.validCells }}/{{ result.stats.totalCells }} 格有效</div>
        </div>
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">收益中位数</div>
          <div class="text-lg font-bold" :class="result.stats.medianReturn >= 0 ? 'text-red-400' : 'text-green-400'">
            {{ pct(result.stats.medianReturn) }}
          </div>
          <div class="text-[10px] text-gray-600">抗尖峰干扰的整体水平</div>
        </div>
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">最优点落差</div>
          <div class="text-lg font-bold" :class="(result.stats.isolationGap ?? 0) > 0.15 ? 'text-amber-400' : 'text-gray-300'">
            {{ result.stats.isolationGap === null ? '—' : pct(result.stats.isolationGap) }}
          </div>
          <div class="text-[10px] text-gray-600">越大越像过拟合尖峰</div>
        </div>
        <div class="bg-panel2 border border-edge rounded-lg p-3">
          <div class="text-[11px] text-gray-500">好格连通率</div>
          <div class="text-lg font-bold" :class="(result.stats.clusterRatio ?? 0) >= 0.5 ? 'text-red-400' : 'text-gray-300'">
            {{ pct(result.stats.clusterRatio, 0) }}
          </div>
          <div class="text-[10px] text-gray-600">好参数是否连成一片</div>
        </div>
      </section>

      <!-- 热力矩阵 -->
      <section class="bg-panel2 border border-edge rounded-xl p-3">
        <div class="flex items-center justify-between mb-2 flex-wrap gap-2">
          <h2 class="text-sm font-semibold text-gray-300">
            {{ result.xAxis.label }}（列） × {{ result.yAxis.label }}（行）
          </h2>
          <span class="text-[11px] text-gray-500">
            <span class="text-red-400">■</span> 正收益 <span class="text-green-400">■</span> 负收益
            <span class="text-gray-500">■</span> 失败格
            <span class="text-slate-400">■</span> 未触发（0 笔）
          </span>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-xs border-collapse">
            <thead>
              <tr>
                <th class="p-2 text-left text-gray-500 font-normal">{{ result.yAxis.label }} \ {{ result.xAxis.label }}</th>
                <th v-for="xv in result.xAxis.values" :key="'x' + xv" class="p-2 text-center text-gray-400 font-medium">{{ fmtVal(xv) }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in grid" :key="'y' + row.yValue">
                <td class="p-2 text-left text-gray-400 font-medium whitespace-nowrap">{{ fmtVal(row.yValue) }}</td>
                <td
                  v-for="c in row.cells"
                  :key="`${c.xIndex}-${c.yIndex}`"
                  class="p-0.5"
                >
                  <div
                    class="rounded-md h-14 min-w-[64px] flex flex-col items-center justify-center cursor-default transition-transform hover:scale-105"
                    :style="cellStyle(c)"
                    :title="`${result.xAxis.label}=${fmtVal(c.xValue)}, ${result.yAxis.label}=${fmtVal(c.yValue)}\n收益 ${pct(c.totalReturn)} · 夏普 ${c.sharpe.toFixed(2)} · 回撤 ${pct(c.maxDrawdown)} · 交易 ${c.totalTrades} 笔`"
                  >
                    <span class="font-semibold text-sm">
                      {{ c.failed ? '—' : c.totalTrades === 0 ? '未触发' : pct(c.totalReturn) }}
                    </span>
                    <span class="text-[9px] opacity-80">{{ c.totalTrades }} 笔</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-gray-500 mt-2">
          鼠标悬停看夏普/回撤/交易数。红=盈利、绿=亏损（A 股口径）。中位数为基准，
          <span class="text-amber-400">别只盯着最红那一格</span>——它孤立无援时恰恰最危险。
          <span class="block mt-0.5 text-gray-600">
            「未触发」= 该参数组合下策略一次都没出手，不是「打平」；这类格子的 0% 不计入好坏比较。
          </span>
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
      选好策略、区间与两条参数轴后点「生成热力图」，这里会显示 N×M 收益矩阵与过拟合诊断。
    </section>
  </div>
</template>
