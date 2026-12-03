<script setup lang="ts">
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useStockStore } from './stores/stockStore';
import { NAV_GROUPS, activeItemOf, groupOf } from './config/navigation';
import type { NavGroup, NavItem } from './config/navigation';
import AppIcon from './components/AppIcon.vue';
import StockSearchInput from './components/StockSearchInput.vue';

const store = useStockStore();
const router = useRouter();
const route = useRoute();
const searchCode = ref('');
let offNavigate: (() => void) | null = null;

/** 顶栏全局检索：代码或名称选定后进入个股详情，跳转完成清空输入。 */
async function openStock(code: string): Promise<void> {
  await router.push(`/stock/${code}`);
  searchCode.value = '';
}

/** 关于页（模态窗口内）独占整窗：不渲染侧栏与顶部状态栏，只显示内容本身 */
const fullscreen = computed(() => Boolean(route.meta.fullscreen));

/** v0.9.52：「非投资建议」按钮弹原生风格关于对话框（不再跳路由把主窗关掉） */
function openAbout(): void {
  void window.quantApi.openAbout();
}

/** v0.9.58：操作必读（独立窗口，主窗当前页面原样保留） */
function openGuide(): void {
  void window.quantApi.openGuide();
}

/** 侧栏折叠状态持久化（专业终端常见习惯，用户偏好跨会话保留） */
const SIDEBAR_KEY = 'qp.sidebarCollapsed';
const collapsed = ref(window.localStorage.getItem(SIDEBAR_KEY) === '1');
function toggleSidebar(): void {
  collapsed.value = !collapsed.value;
  window.localStorage.setItem(SIDEBAR_KEY, collapsed.value ? '1' : '0');
}

/** 当前分组 / 当前项：动态路由 /stock/:code 也能正确高亮「自选与交易」 */
const currentGroup = computed<NavGroup | null>(() => groupOf(route.path));
const currentItem = computed<NavItem | null>(() => activeItemOf(route.path));

/** 分组内当前激活：用 RouterLink 的 active-class 处理静态项；这里额外给整组加激活态 */
const isGroupActive = (g: NavGroup): boolean => currentGroup.value?.id === g.id;

/** 顶栏状态芯片：全部接真实 store 字段，不摆样子 */
const sourceLabel = computed(() => {
  const s = store.dbStatus.dataSource;
  if (s === 'mock') return '演示数据';
  if (s === null) return '空库';
  return String(s).toUpperCase();
});
const sourceClass = computed(() => {
  const s = store.dbStatus.dataSource;
  if (s === 'mock') return 'border-amber-500/40 bg-amber-500/10 text-amber-400';
  if (s === null) return 'border-edge bg-panel2 text-gray-400';
  return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400';
});
const dataDate = computed(() => store.dbStatus.barTo ?? '—');
const isBusy = computed(() => store.pulling || store.screening || store.loading);
const busyLabel = computed(() => {
  if (store.pulling) return '数据拉取中';
  if (store.screening) return '选股计算中';
  if (store.loading) return '加载中';
  return '';
});
const resultStamp = computed(() => {
  const m = store.screenMeta;
  if (!m || !m.dataDate) return '';
  const at = m.computedAt ? new Date(m.computedAt) : null;
  const hhmm = at && !Number.isNaN(at.getTime())
    ? `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
    : '';
  return `${m.dataDate}${hhmm ? ' · ' + hhmm : ''}${m.cached ? ' · 缓存' : ''}`;
});

onMounted(() => {
  store.initUi();
  void store.refreshStatus();
  // 托盘菜单 / 应用菜单的路由跳转（主进程单向事件）
  offNavigate = window.quantApi.onNavigate((p) => void router.push(p.path));
});

onUnmounted(() => offNavigate?.());
</script>

<template>
  <div class="h-full flex flex-col app-shell">
    <!-- ==================== 关于页：独占整窗 ==================== -->
    <template v-if="fullscreen">
      <main class="flex-1 overflow-auto"><RouterView /></main>
    </template>

    <!-- ==================== 专业工作区：侧栏 + 顶栏 + 内容 ==================== -->
    <template v-else>
      <div class="flex-1 flex min-h-0">
        <!-- ---------- 左侧分组导航 ---------- -->
        <aside
          class="app-sidebar flex flex-col shrink-0 border-r border-edge bg-panel transition-[width] duration-200"
          :class="collapsed ? 'w-[68px]' : 'w-[228px]'"
        >
          <!-- 品牌区 -->
          <div class="h-14 flex items-center gap-2.5 px-3.5 border-b border-edge shrink-0">
            <div class="brand-mark w-8 h-8 rounded-lg flex items-center justify-center text-black shrink-0">
              <AppIcon name="logo" :size="19" />
            </div>
            <div v-if="!collapsed" class="min-w-0">
              <div class="text-[15px] font-bold text-gray-100 leading-tight tracking-wide">QuantPilot</div>
              <div class="text-[9px] text-gray-500 tracking-[0.14em] leading-tight mt-0.5">A-SHARE QUANT TERMINAL</div>
            </div>
          </div>

          <!-- 分组导航（可滚动） -->
          <nav class="flex-1 overflow-y-auto py-2.5 sidebar-scroll">
            <div v-for="g in NAV_GROUPS" :key="g.id" class="mb-3.5">
              <!-- 分组标题 -->
              <div
                class="flex items-center gap-2 px-3.5 mb-1.5"
                :class="collapsed ? 'justify-center' : ''"
              >
                <AppIcon :name="g.icon" :size="12" :class="isGroupActive(g) ? 'text-accent' : 'text-gray-600'" />
                <span v-if="!collapsed" class="text-[10px] font-semibold tracking-[0.12em] uppercase"
                  :class="isGroupActive(g) ? 'text-accent' : 'text-gray-600'">
                  {{ g.label }}
                </span>
                <span v-if="!collapsed" class="ml-auto text-[8px] tracking-wider text-gray-700">{{ g.sub }}</span>
              </div>

              <!-- 组内项目 -->
              <RouterLink
                v-for="item in g.items"
                :key="item.path"
                :to="item.path"
                :title="collapsed ? `${item.label} · ${item.hint}` : item.hint"
                class="nav-item relative flex items-center gap-2.5 mx-2 px-2.5 py-2 rounded-md text-[12.5px] transition-colors"
                :class="[
                  collapsed ? 'justify-center' : '',
                  route.path === item.path || (item.dynamic && route.path.startsWith('/stock/'))
                    ? 'bg-accent/10 text-accent'
                    : 'text-gray-400 hover:bg-panel2 hover:text-gray-200',
                ]"
              >
                <!-- 当前项左侧强调条 -->
                <span
                  v-if="route.path === item.path || (item.dynamic && route.path.startsWith('/stock/'))"
                  class="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-r bg-accent"
                />
                <AppIcon :name="item.icon" :size="17" />
                <span v-if="!collapsed" class="flex flex-col min-w-0 leading-tight">
                  <span class="truncate font-medium">{{ item.label }}</span>
                  <span class="text-[9px] text-gray-600 tracking-wide truncate">{{ item.sub }}</span>
                </span>
              </RouterLink>
            </div>
          </nav>

          <!-- 侧栏底部：折叠按钮 + 专业边界声明 -->
          <div class="border-t border-edge px-2 py-2 shrink-0">
            <div v-if="!collapsed" class="px-2 pb-2 text-[9px] text-gray-600 leading-relaxed">
              技术形态诊断工具 · 非投资建议
            </div>
            <button
              @click="toggleSidebar"
              :title="collapsed ? '展开侧栏' : '收起侧栏'"
              class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[11px] text-gray-500 hover:bg-panel2 hover:text-gray-300 transition-colors"
              :class="collapsed ? 'justify-center' : ''"
            >
              <AppIcon :name="collapsed ? 'chevron-right' : 'chevron-left'" :size="15" />
              <span v-if="!collapsed">收起侧栏</span>
            </button>
          </div>
        </aside>

        <!-- ---------- 右侧：顶栏 + 内容 ---------- -->
        <div class="flex-1 flex flex-col min-w-0">
          <!-- 顶部状态栏 -->
          <header class="h-14 shrink-0 flex items-center justify-between gap-3 px-5 border-b border-edge bg-panel">
            <!-- 面包屑 -->
            <div class="flex items-center gap-2 text-[12px] min-w-0">
              <span class="text-gray-600">QuantPilot</span>
              <span class="text-gray-700">/</span>
              <span class="text-gray-500">{{ currentGroup?.label ?? '工作台' }}</span>
              <span class="text-gray-700">/</span>
              <span class="text-gray-200 font-medium truncate">{{ currentItem?.label ?? (route.meta.title as string) ?? '页面' }}</span>
            </div>

            <!-- 全局检索：进软件即可按代码或名称直达个股详情 -->
            <div class="hidden md:block w-56 shrink-0">
              <StockSearchInput v-model="searchCode" compact @update:model-value="openStock" />
            </div>

            <!-- 状态芯片组 -->
            <div class="flex items-center gap-2 shrink-0">
              <div
                class="status-chip"
                :class="sourceClass"
                :title="`数据源：${store.dbStatus.dataSource ?? '空库'}（${store.dbStatus.stockCount} 只标的 / ${store.dbStatus.barCount} 根日 K）`"
              >
                <span class="w-1.5 h-1.5 rounded-full bg-current inline-block" />
                {{ sourceLabel }}
              </div>
              <div class="status-chip text-gray-400" title="库内日 K 截止交易日">
                <span class="text-gray-600">数据</span>
                <span class="num">{{ dataDate }}</span>
              </div>
              <div v-if="resultStamp" class="status-chip text-gray-400" title="上次选股结果的产生时刻与数据基准日">
                <span class="text-gray-600">结果</span>
                <span class="num">{{ resultStamp }}</span>
              </div>
              <div v-if="isBusy" class="status-chip border-accent/40 bg-accent/10 text-accent">
                <span class="w-1.5 h-1.5 rounded-full bg-accent inline-block animate-pulse" />
                {{ busyLabel }}
              </div>
              <button
                type="button"
                title="操作必读：先干什么、后干什么（不改变当前页面）"
                class="status-chip text-gray-400 hover:text-accent hover:border-accent/40 transition-colors"
                @click="openGuide"
              >
                <span class="font-semibold">?</span>
                <span class="hidden xl:inline">操作必读</span>
              </button>
              <button
                type="button"
                title="关于 / 免责声明"
                class="status-chip text-gray-500 hover:text-accent hover:border-accent/40 transition-colors"
                @click="openAbout"
              >
                <AppIcon name="shield" :size="13" />
                <span class="hidden xl:inline">非投资建议</span>
              </button>
            </div>
          </header>

          <!-- 内容区 -->
          <main class="flex-1 overflow-auto p-5 content-scroll">
            <RouterView />
          </main>
        </div>
      </div>
    </template>
  </div>
</template>
