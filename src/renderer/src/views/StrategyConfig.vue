<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useStockStore } from '../stores/stockStore';
import type { StrategyConfig, ParamValue, ParamField } from '@shared/types/strategy';
import type { SignalType } from '@shared/types/signal';
import { formatParamIssues, validateAllConfigs } from '@shared/strategyParamRules';
import { defaultEnabledFor, EXPERIMENTAL_STRATEGY_IDS } from '@strategy/presets';

const store = useStockStore();

/** 实验策略：缺配置时默认关闭，并在卡片上给出醒目警告 */
const isExperimental = (id: string): boolean => EXPERIMENTAL_STRATEGY_IDS.includes(id);

// 本地编辑副本：id -> { enabled, params }
const draft = reactive<Record<string, { enabled: boolean; params: Record<string, ParamValue> }>>({});
/** idle | saving | saved | error —— 保存必须让用户看见结果，禁止「点了没反应」 */
const saveState = ref<'idle' | 'saving' | 'saved' | 'error'>('idle');
const saveError = ref('');
const loadError = ref('');
/** 正在应用的组合预设 id（防连点） */
const presetApplying = ref('');
const presetMsg = ref('');

const typeLabel: Record<SignalType, string> = {
  trend: '趋势',
  reversal: '反包',
  breakout: '突破',
  limitdown: '跌停反包',
};

/**
 * 以「策略清单」为准建全量草稿：
 * 历史 bug 是只按 configGet 的结果建条目，一旦加载慢/失败草稿就为空，
 * 此时 setParam 会静默丢弃用户输入，最终保存的是空配置（把已存参数全清回默认）。
 */
function initDraft(): void {
  for (const k of Object.keys(draft)) delete draft[k];
  for (const c of store.configs) {
    draft[c.id] = { enabled: c.enabled, params: { ...c.params } };
  }
  // 兜底：configGet 没返回（或缺失）的策略也要建条目
  for (const m of store.strategies) {
    if (!draft[m.id]) draft[m.id] = { enabled: defaultEnabledFor(m.id), params: { ...m.defaultParams } };
  }
}

const list = computed(() =>
  store.strategies.map((m) => ({
    meta: m,
    cfg:
      draft[m.id] ?? {
        enabled: defaultEnabledFor(m.id),
        params: { ...m.defaultParams } as Record<string, ParamValue>,
      },
  })),
);

/** 当前草稿的启用集合，是否完全命中某个预设（完全一致才高亮）；未命中 = 自定义 */
const activePresetId = computed(() => {
  const enabled = store.strategies
    .filter((m) => draft[m.id]?.enabled)
    .map((m) => m.id)
    .sort();
  if (enabled.length === 0) return '';
  for (const p of store.presets) {
    const pe = [...p.enabled].sort();
    if (pe.length === enabled.length && pe.every((x, i) => x === enabled[i])) return p.id;
  }
  return '';
});

/** 由当前草稿组装全量配置（策略清单为准，缺条目回落到默认） */
function draftConfigs(): StrategyConfig[] {
  return store.strategies.map((m) => {
    const v = draft[m.id] ?? { enabled: defaultEnabledFor(m.id), params: { ...m.defaultParams } };
    return { id: m.id, enabled: v.enabled, params: { ...v.params } };
  });
}

onMounted(async () => {
  try {
    await store.loadStrategies();
    await store.loadConfig();
    await store.loadPresets();
  } catch (e) {
    // 加载失败必须显式暴露，否则页面永远停在一句「加载中…」
    loadError.value = e instanceof Error ? e.message : String(e);
  } finally {
    initDraft();
  }
});

async function save(): Promise<void> {
  if (saveState.value === 'saving') return; // 防连点重复写盘
  if (configIssues.value.length) {
    saveError.value = `参数不合法：${configIssueText.value}`;
    saveState.value = 'error';
    return;
  }
  saveState.value = 'saving';
  saveError.value = '';
  try {
    // 以策略清单为准组装，草稿缺条目也不会丢策略
    const configs: StrategyConfig[] = store.strategies.map((m) => {
      const v = draft[m.id] ?? { enabled: defaultEnabledFor(m.id), params: { ...m.defaultParams } };
      // 展开成纯对象：响应式代理过不了 ipcRenderer.invoke 的结构化克隆
      return { id: m.id, enabled: v.enabled, params: { ...v.params } };
    });
    await store.saveConfig(configs);
    saveState.value = 'saved';
    setTimeout(() => {
      if (saveState.value === 'saved') saveState.value = 'idle';
    }, 4000);
  } catch (e) {
    saveError.value = e instanceof Error ? e.message : String(e);
    saveState.value = 'error';
  }
}

function setParam(id: string, key: string, value: ParamValue): void {
  if (!draft[id]) draft[id] = { enabled: defaultEnabledFor(id), params: {} as Record<string, ParamValue> };
  draft[id].params[key] = value;
}

/** 配置页只渲染「当前版本真正生效」的参数；死参数保留在存储里兼容旧配置，但不再误导用户去调 */
function effectiveFields(fields: ParamField[] | undefined): ParamField[] {
  return (fields ?? []).filter((f) => f.effective !== false);
}

/**
 * 显示值转换：percent 存小数/显示百分数；yi 存元/显示亿元。
 * 注意存储与算法永远用原始值，这里只影响输入框里的数字。
 */
function displayValue(raw: ParamValue | undefined, field: ParamField): number | string {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return '';
  if (field.display === 'percent') return Math.round(n * 1000) / 10;
  if (field.display === 'yi') return Math.round(n / 1e6) / 100;
  return n;
}

/** 输入值反向转回存储值；空输入返回 NaN，交给校验层拦下，杜绝 Number('')===0 静默生效 */
function parseInput(raw: string, field: ParamField): ParamValue {
  if (raw.trim() === '') return Number.NaN;
  const n = Number(raw);
  if (!Number.isFinite(n)) return Number.NaN;
  if (field.display === 'percent') return Math.round((n / 100) * 1e6) / 1e6;
  if (field.display === 'yi') return Math.round(n * 1e8);
  return n;
}

/** 显示步长同步换算，避免百分比字段还按 0.01 步进 */
function displayStep(field: ParamField): number {
  if (field.display === 'percent') return Math.max(0.1, Math.round((field.step ?? 0.01) * 1000) / 10);
  if (field.display === 'yi') return Math.max(0.01, Math.round((field.step ?? 1e7) / 1e8) / 100);
  return field.step ?? 1;
}

/** 前端实时校验：与主进程共用同一套纯函数，保存前就把矛盾参数拦下 */
const configIssues = computed(() =>
  validateAllConfigs(
    draftConfigs(),
    store.strategies.map((s) => ({ id: s.id, name: s.name, type: s.type, description: s.description, defaultParams: s.defaultParams, paramSchema: s.paramSchema })),
  ),
);
const configIssueText = computed(() => formatParamIssues(configIssues.value));

/**
 * 应用组合预设：一键切换各策略启用开关（不动参数），立即落库生效。
 * 携带当前草稿参数，保证用户已调未保存的参数不被抹掉。
 */
async function applyPreset(id: string): Promise<void> {
  if (presetApplying.value) return; // 防连点
  presetApplying.value = id;
  presetMsg.value = '';
  saveError.value = '';
  try {
    await store.applyPreset(id, draftConfigs());
    initDraft(); // 以持久化后的权威配置重建草稿
    const name = store.presets.find((p) => p.id === id)?.name ?? id;
    presetMsg.value = `已应用「${name}」：仅切换启用开关，参数保持不变`;
    setTimeout(() => {
      if (presetMsg.value) presetMsg.value = '';
    }, 4000);
  } catch (e) {
    saveError.value = e instanceof Error ? e.message : String(e);
    saveState.value = 'error';
  } finally {
    presetApplying.value = '';
  }
}
</script>

<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <div>
        <h1 class="text-xl font-bold">策略配置</h1>
        <p class="text-xs text-gray-500 mt-0.5">
          调整各策略阈值 / 窗口期，保存后下次选股与回测自动生效。参数只是<b class="text-gray-400">技术形态的事后定义</b>，不是收益预测。
        </p>
      </div>
      <div class="flex flex-col items-end gap-1">
        <button
          @click="save"
          :disabled="saveState === 'saving'"
          class="px-4 py-1.5 rounded-lg text-sm font-medium disabled:opacity-60"
          :class="
            saveState === 'error'
              ? 'bg-bear text-white'
              : 'bg-accent text-black hover:opacity-90'
          "
        >
          {{
            saveState === 'saving'
              ? '保存中…'
              : saveState === 'saved'
                ? '已保存 ✓'
                : saveState === 'error'
                  ? '重新保存'
                  : '保存配置'
          }}
        </button>
        <span v-if="saveState === 'saved'" class="text-[11px] text-bull">已写入本地配置，下次选股/回测/个股信号立即生效</span>
        <span v-if="saveState === 'error'" class="text-[11px] text-bear">保存失败：{{ saveError }}</span>
      </div>
    </div>

    <!-- v0.9.35 诚实护栏：配置页此前是唯一没有免责声明的页面 -->
    <div class="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-[11px] text-gray-400 leading-relaxed">
      <div class="text-amber-400 font-semibold mb-1">⚠ 参数口径与边界（请先读）</div>
      <ul class="list-disc pl-5 space-y-0.5">
        <li>这些阈值是<b class="text-gray-300">事后定义的技术形态规则</b>，不是「能选出会涨股票」的公式；<b class="text-gray-300">不预测未来走势，不构成投资建议</b>。</li>
        <li>在同一批历史行情上把参数调到「好看」＝数据窥探 / 参数过拟合，样本外几乎必然失效；保守模式与各组合预设只用于观察结论是否随配置漂移，不是最优参数。</li>
        <li>持仓天数不在此页设置，由<b class="text-gray-300">回测页</b>控制；标注「数据占位」的参数当前版本不参与选股，已从本页隐藏。</li>
        <li>评分是统一的 <b class="text-gray-300">7 因子技术形态完备度（0–100）</b>，不是收益率、胜率或买入信号。</li>
      </ul>
    </div>

    <div
      v-if="configIssues.length"
      class="mb-4 rounded-lg border border-bear/50 bg-bear/10 px-3 py-2 text-xs text-bear"
    >
      参数校验未通过（已阻止保存）：{{ configIssueText }}
    </div>

    <!-- 组合预设：一键切换启用开关（不动参数） -->
    <div class="mb-4 rounded-xl border border-edge bg-panel2 px-4 py-3">
      <div class="flex items-center gap-2 flex-wrap">
        <span class="text-xs text-gray-400 mr-1">组合预设</span>
        <button
          v-for="p in store.presets"
          :key="p.id"
          @click="applyPreset(p.id)"
          :disabled="!!presetApplying"
          :title="`${p.description}（仅切换启用开关，不修改参数）`"
          class="px-3 py-1 rounded-lg text-xs font-medium border transition disabled:opacity-60"
          :class="
            activePresetId === p.id
              ? 'bg-accent text-black border-accent'
              : 'bg-panel text-gray-300 border-edge hover:border-accent hover:text-white'
          "
        >
          {{ p.name }}<span v-if="presetApplying === p.id"> …</span>
        </button>
        <span v-if="store.presets.length && !activePresetId" class="text-[11px] text-gray-500">
          当前为自定义启用组合
        </span>
      </div>
      <p class="text-[11px] text-gray-500 mt-1.5 leading-relaxed">
        仅切换各策略「启用」开关，<span class="text-gray-400">不修改已调参数</span>；点选后立即保存生效。
      </p>
      <span v-if="presetMsg" class="text-[11px] text-bull">{{ presetMsg }}</span>

      <!-- 一键保守模式：显式入口，明确告知会关掉哪些策略 -->
      <div class="mt-3 pt-3 border-t border-edge flex flex-wrap items-center gap-2">
        <button
          @click="applyPreset('conservative')"
          :disabled="!!presetApplying"
          title="仅保留 maVolume 与 nShapeReversal；其余策略（含全部实验策略）开关全部关闭，已调参数不变"
          class="px-3 py-1.5 rounded-lg text-xs font-semibold border border-amber-500/60 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 disabled:opacity-60"
        >
          保守模式（只留均线放量突破 + N字反包）<span v-if="presetApplying === 'conservative'"> …</span>
        </button>
        <span class="text-[11px] text-amber-200/70 leading-relaxed">
          后果：短期反转 / 行业轮动 / 质量成长 / 首板回调等实验策略及其余策略<b class="text-amber-300">全部关闭</b>，只留均线放量突破与 N字反包；<b class="text-gray-300">你已调参数不变</b>，可随时用组合 A/B/C/D 恢复。
        </span>
      </div>
    </div>

    <div
      v-if="loadError"
      class="mb-3 rounded-lg border border-bear/40 bg-bear/10 px-3 py-2 text-xs text-bear"
    >
      策略清单加载失败：{{ loadError }}。请重启应用后重试；已保存的配置不会丢失。
    </div>

    <div v-if="store.strategies.length === 0" class="text-gray-500 py-20 text-center">
      {{ loadError ? '策略清单加载失败' : '加载中…' }}
    </div>

    <div v-else class="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <div
        v-for="item in list"
        :key="item.meta.id"
        class="bg-panel2 border border-edge rounded-xl p-4 flex flex-col gap-3"
      >
        <div class="flex items-start justify-between">
          <div>
            <div class="font-bold flex items-center gap-2">
              {{ item.meta.name }}
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-panel text-gray-400">{{ typeLabel[item.meta.type] }}</span>
              <span
                v-if="isExperimental(item.meta.id)"
                class="text-[10px] px-1.5 py-0.5 rounded bg-bear/15 text-bear border border-bear/40"
              >实验 · 默认关闭</span>
            </div>
            <p class="text-xs text-gray-400 mt-1 leading-relaxed">{{ item.meta.description }}</p>
          </div>
          <label class="flex flex-col items-end gap-0.5 text-xs text-gray-400 shrink-0">
            <span class="flex items-center gap-1">
              <input
                type="checkbox"
                v-model="item.cfg.enabled"
                class="accent-[#f59e0b]"
              />
              启用
            </span>
            <span v-if="isExperimental(item.meta.id)" class="text-[10px] text-bear">默认禁用</span>
          </label>
        </div>

        <div
          v-if="isExperimental(item.meta.id)"
          class="rounded-lg border border-bear/50 bg-bear/10 px-3 py-2 text-[11px] text-bear leading-relaxed"
        >
          <b>实验性 · 默认禁用</b>：未验证 / 实测负收益，<b>不接真实资金</b>；开启仅供研究，不构成投资建议。
        </div>

        <div class="grid grid-cols-2 gap-x-4 gap-y-2">
          <div v-for="f in effectiveFields(item.meta.paramSchema)" :key="f.key" class="flex flex-col gap-1">
            <span class="text-[11px] text-gray-500 flex items-center gap-1">
              {{ f.label }}
              <span
                v-if="f.help"
                :title="f.help"
                class="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full border border-gray-600 text-[9px] text-gray-400 cursor-help shrink-0"
              >?</span>
            </span>
            <input
              v-if="f.type === 'number'"
              type="number"
              :min="f.display === 'percent' ? (f.min ?? 0) * 100 : f.display === 'yi' ? (f.min ?? 0) / 1e8 : f.min"
              :max="f.display === 'percent' ? (f.max ?? 0) * 100 : f.display === 'yi' ? (f.max ?? 0) / 1e8 : f.max"
              :step="displayStep(f)"
              :value="displayValue(item.cfg.params[f.key], f)"
              @input="setParam(item.meta.id, f.key, parseInput(($event.target as HTMLInputElement).value, f))"
              class="bg-panel border border-edge rounded px-2 py-1 text-sm text-gray-200 focus:border-accent outline-none"
            />
            <select
              v-else-if="f.type === 'select'"
              :value="String(item.cfg.params[f.key])"
              @change="setParam(item.meta.id, f.key, ($event.target as HTMLSelectElement).value)"
              class="bg-panel border border-edge rounded px-2 py-1 text-sm text-gray-200"
            >
              <option v-for="o in f.options" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
            <label v-else class="flex items-center gap-1 text-sm text-gray-300">
              <input
                type="checkbox"
                :checked="Boolean(item.cfg.params[f.key])"
                @change="setParam(item.meta.id, f.key, ($event.target as HTMLInputElement).checked)"
                class="accent-[#f59e0b]"
              />
              {{ String(item.cfg.params[f.key]) }}
            </label>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
