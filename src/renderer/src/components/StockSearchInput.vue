<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { normalizeStockCode } from '@shared/utils/stockCode';
import { filterMarket } from '../utils/market';
import { useStockStore } from '../stores/stockStore';

const props = withDefaults(defineProps<{
  modelValue: string;
  placeholder?: string;
  compact?: boolean;
}>(), {
  placeholder: '输入代码或名称：600000 / 浦发银行 / sz.000001',
  compact: false,
});

const emit = defineEmits<{
  (e: 'update:modelValue', code: string): void;
  (e: 'submit', code: string): void;
}>();

const store = useStockStore();
const query = ref(props.modelValue);
const searchOpen = ref(false);
const searchMsg = ref('');

watch(() => props.modelValue, (value) => {
  query.value = value;
});

/** 与个股详情页同一份解析口径，不新增 IPC、不猜市场。 */
const suggestions = computed(() => {
  const kw = query.value.trim();
  if (!kw) return [];
  return filterMarket(store.marketRows, kw).slice(0, 8);
});

onMounted(() => {
  if (store.marketRows.length === 0) {
    void store.loadMarket().catch(() => {
      // 名称候选加载失败不影响直接输入代码，也不阻塞页面。
    });
  }
});

function applyCode(code: string): void {
  query.value = code;
  searchOpen.value = false;
  searchMsg.value = '';
  emit('update:modelValue', code);
}

function selectCandidate(code: string): void {
  applyCode(code);
}

/** 回车：先按代码归一化；认不出就取候选第一条，仍无则明确提示。 */
function submitSearch(): void {
  const kw = query.value.trim();
  if (!kw) return;
  const code = normalizeStockCode(kw) || suggestions.value[0]?.code || '';
  if (!code) {
    searchMsg.value = `没找到「${kw}」对应的标的——检查代码位数，或换成中文名再输一次。`;
    return;
  }
  applyCode(code);
  emit('submit', code);
}
</script>

<template>
  <div class="relative w-full min-w-0">
    <input
      v-model="query"
      type="text"
      autocomplete="off"
      spellcheck="false"
      role="combobox"
      aria-autocomplete="list"
      :aria-expanded="searchOpen && Boolean(query.trim())"
      :placeholder="placeholder"
      :class="compact
        ? 'w-full bg-panel2 border border-edge rounded px-2 py-1 text-xs text-gray-200 placeholder:text-gray-600 focus:border-accent/60 outline-none'
        : 'w-full bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200 placeholder:text-gray-600 focus:border-accent/60 outline-none'"
      @focus="searchOpen = true"
      @input="searchOpen = true; searchMsg = ''"
      @keydown.enter.prevent="submitSearch"
      @keydown.esc.prevent="searchOpen = false"
      @blur="searchOpen = false"
    />
    <div
      v-if="searchOpen && query.trim()"
      class="absolute z-30 mt-1 w-full max-h-64 overflow-auto rounded-lg border border-edge bg-panel2 shadow-2xl"
    >
      <button
        v-for="s in suggestions"
        :key="s.code"
        type="button"
        class="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left hover:bg-panel"
        @mousedown.prevent="selectCandidate(s.code)"
      >
        <span class="text-gray-200">{{ s.name }}</span>
        <span class="font-mono text-gray-500">{{ s.code }}</span>
      </button>
      <div v-if="!suggestions.length" class="px-3 py-2 text-[11px] text-gray-500">
        没有同名/同码的标的，回车会再按代码归一化试一次
      </div>
    </div>
    <p
      v-if="searchMsg"
      class="absolute left-0 right-0 top-full z-40 mt-1 rounded border border-amber-500/40 bg-panel2 px-2 py-1.5 text-[11px] text-amber-400 shadow-xl"
    >
      {{ searchMsg }}
    </p>
  </div>
</template>
