<script setup lang="ts">
/**
 * 专业终端线性图标集（v0.9.37）——零依赖、内联 SVG、currentColor 跟随文字色。
 * 统一 24×24 viewBox / stroke 1.7 / 圆角端点，避免 emoji 与字体制图标的玩具感。
 */
import { computed } from 'vue';
import type { NavIcon } from '../config/navigation';

type IconName = NavIcon | 'chevron-left' | 'chevron-right' | 'chevron-down' | 'logo' | 'shield';

const props = withDefaults(defineProps<{ name: IconName; size?: number }>(), { size: 18 });

/** 每个图标用一条或多条 path 描述；全线性、无填充，保证深色底上的清晰度 */
const ICONS: Record<IconName, string[]> = {
  dashboard: ['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z'],
  market: ['M3 17l5-5 4 3 8-8', 'M15 7h5v5'],
  limitup: ['M5 11l7-7 7 7', 'M12 4v12', 'M5 20h14'],
  sentiment: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'M8.5 14c1-1.2 2-1.2 3 0', 'M12.5 14c1-1.2 2-1.2 3 0', 'M9 9.5h.01', 'M15 9.5h.01'],
  sectors: ['M12 3l8 4.5v9L12 21l-8-4.5v-9z', 'M4 7.5l8 4.5 8-4.5', 'M12 12v9'],
  ranking: ['M4 20h16', 'M6.5 20v-6h3v6', 'M11 20V6h3v14', 'M15.5 20v-9h3v9'],
  watchlist: ['M12 3l2.9 6 6.6 1-4.8 4.6 1.2 6.5L12 18.2 5.9 21l1.2-6.5L2.3 10l6.6-1z'],
  orders: ['M6 3h12v18l-3-2-3 2-3-2-3 2z', 'M9 8h6', 'M9 12h6', 'M9 16h4'],
  entry: ['M12 3v11', 'M7.5 10.5L12 15l4.5-4.5', 'M4 20h16', 'M9 3h6'],
  decision: ['M4 19h16', 'M6 15l4-4 3 2 5-7', 'M17 6h3v3', 'M4 4v15'],
  stock: ['M3 17l5-6 4 3 5-7 4 3', 'M3 21h18'],
  strategy: ['M4 6h16', 'M4 12h16', 'M4 18h16', 'M8 4v4', 'M16 10v4', 'M10 16v4'],
  backtest: ['M4 4v16h16', 'M7 15l4-5 3 2 5-6'],
  walkforward: ['M4 18h16', 'M6.5 18v-5', 'M10.5 18V8', 'M14.5 18v-8', 'M18.5 18V5'],
  robustness: ['M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z', 'M9 12l2 2 4-4'],
  health: ['M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z', 'M12 8v5', 'M12 16h.01'],
  journal: ['M5 3h11l3 3v15H5z', 'M8 9h8', 'M8 13h8', 'M8 17h5'],
  settings: ['M12 8.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7', 'M12 2.5v3', 'M12 18.5v3', 'M2.5 12h3', 'M18.5 12h3', 'M5.2 5.2l2.1 2.1', 'M16.7 16.7l2.1 2.1', 'M18.8 5.2l-2.1 2.1', 'M7.3 16.7l-2.1 2.1'],
  about: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'M12 11v6', 'M12 7h.01'],
  'chevron-left': ['M15 18l-6-6 6-6'],
  'chevron-right': ['M9 6l6 6-6 6'],
  'chevron-down': ['M6 9l6 6 6-6'],
  logo: ['M3 18L9 7l3.5 6 3-4 5.5 9', 'M3 21h18'],
  shield: ['M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z'],
};

  const paths = computed(() => ICONS[props.name] ?? ICONS.about);

</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    class="shrink-0"
  >
    <path v-for="(d, i) in paths" :key="i" :d="d" />
  </svg>
</template>
