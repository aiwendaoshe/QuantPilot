<script setup lang="ts">
/**
 * 板块/行业（M2）—— 浏览新浪行业板块涨幅榜，点开看成分股。
 *
 * 数据需先点「刷新板块」从新浪拉取并落库（本页不自动拉，避免每次进来就打新浪）。
 * 板块涨跌幅/成交额/领涨股来自板块源（新浪）；成分股的收盘/涨跌叠加**本地行情库**
 * 最新一根 K 线（与「A股行情」同源），库外成分只显示代码/名称。
 */
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { quantApi } from '../api/quantApi';
import type { SectorDetail, SectorRow, RotationResult } from '@shared/types/ipc';
import { fmtPct, pctClass } from '../utils/market';

const router = useRouter();

/** v0.9.67 热度轮动状态刻画（非预测）：行业 / 题材切换 */
const rotationKind = ref<'industry' | 'theme'>('industry');
const rotationLookback = ref(20);
const rotation = ref<RotationResult | null>(null);
const rotationLoading = ref(false);
const rotationMsg = ref('');

async function loadRotation(): Promise<void> {
  rotationLoading.value = true;
  rotationMsg.value = '';
  try {
    const r = await quantApi().invoke('sector:rotation', {
      kind: rotationKind.value,
      lookback: rotationLookback.value,
    });
    rotation.value = r;
    if (r.rows.length === 0) {
      rotationMsg.value = rotationKind.value === 'theme'
        ? '题材历史逐日积累中（外部无题材板块历史 K 线）：点「落今日快照」开始累积，满回看窗口×2 个交易日后即可刻画轮动。'
        : '历史样本不足，暂无法刻画轮动。';
    }
  } catch (e) {
    rotationMsg.value = `轮动刻画读取失败：${String(e)}`;
  } finally {
    rotationLoading.value = false;
  }
}

function switchRotationKind(kind: 'industry' | 'theme'): void {
  rotationKind.value = kind;
  void loadRotation();
}

/** v0.9.67 落一条题材真快照（外部无题材历史，只能逐日累积） */
const themeRefreshing = ref(false);
async function refreshThemes(): Promise<void> {
  themeRefreshing.value = true;
  rotationMsg.value = '正在从新浪拉取 172 个题材并落当日快照…';
  try {
    const r = await quantApi().invoke('sector:refreshThemes');
    rotationMsg.value = r.ok
      ? `已落 ${r.themes} 个题材快照；明天再点可再累积一天，满 ${rotationLookback.value * 2} 天即可刻画轮动。`
      : `题材拉取失败：${r.error ?? '未知错误'}`;
    if (r.ok) await loadRotation();
  } catch (e) {
    rotationMsg.value = `题材拉取失败：${String(e)}`;
  } finally {
    themeRefreshing.value = false;
  }
}

const sort = ref<'changePct' | 'amount'>('changePct');
const rows = ref<SectorRow[]>([]);
const loading = ref(false);
const refreshing = ref(false);
const msg = ref('');
/** 展开的板块详情（null=只看列表） */
const detail = ref<SectorDetail | null>(null);
const detailLoading = ref(false);

async function loadList(): Promise<void> {
  loading.value = true;
  try {
    rows.value = await quantApi().invoke('sector:list', { sort: sort.value });
  } finally {
    loading.value = false;
  }
}

async function refresh(): Promise<void> {
  refreshing.value = true;
  msg.value = '正在从新浪拉取板块与成分（约十几秒）…';
  try {
    const r = await quantApi().invoke('sector:refresh', { withMembers: true });
    if (r.ok) {
      msg.value = `已刷新：${r.sectors} 个板块 / ${r.members} 条成分`;
      await loadList();
    } else {
      msg.value = `刷新失败：${r.error ?? '未知错误'}`;
    }
  } catch (e) {
    msg.value = `刷新失败：${String(e)}`;
  } finally {
    refreshing.value = false;
  }
}

async function open(row: SectorRow): Promise<void> {
  detailLoading.value = true;
  detail.value = null;
  try {
    detail.value = await quantApi().invoke('sector:detail', { id: row.id });
  } finally {
    detailLoading.value = false;
  }
}

function closeDetail(): void {
  detail.value = null;
}

function openStock(code: string): void {
  void router.push(`/stock/${code}`);
}

onMounted(() => {
  void loadList();
  void loadRotation();
});
</script>

<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <div>
        <h1 class="text-xl font-bold">板块 / 行业</h1>
        <p class="text-xs text-gray-500 mt-0.5">
          新浪行业板块涨跌幅榜。板块数据来自板块源，成分股涨跌叠加本地行情库（非实时报价）。
        </p>
      </div>
      <div class="flex items-center gap-2">
        <select v-model="sort" class="bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200" @change="loadList">
          <option value="changePct">按涨幅</option>
          <option value="amount">按成交额</option>
        </select>
        <button
          class="px-3 py-1 text-xs rounded-lg border border-panel2 hover:bg-panel2 text-gray-300 disabled:opacity-50"
          :disabled="refreshing"
          @click="refresh"
        >
          {{ refreshing ? '刷新中…' : '刷新板块' }}
        </button>
      </div>
    </div>

    <div v-if="msg" class="mb-3 rounded-lg bg-panel2 px-3 py-2 text-xs text-gray-400">{{ msg }}</div>

    <!-- v0.9.67 热度轮动状态刻画（非预测） -->
    <section class="mb-4 rounded-xl bg-panel2 border border-edge overflow-hidden">
      <div class="flex items-center gap-2 flex-wrap px-3 py-2 border-b border-edge">
        <span class="text-xs font-bold text-gray-200">热度轮动 · 状态刻画</span>
        <div class="flex rounded-lg border border-edge overflow-hidden text-[11px]">
          <button
            class="px-2 py-0.5"
            :class="rotationKind === 'industry' ? 'bg-accent/20 text-accent' : 'text-gray-500 hover:text-gray-300'"
            @click="switchRotationKind('industry')"
          >行业</button>
          <button
            class="px-2 py-0.5"
            :class="rotationKind === 'theme' ? 'bg-accent/20 text-accent' : 'text-gray-500 hover:text-gray-300'"
            @click="switchRotationKind('theme')"
          >题材</button>
        </div>
        <label class="text-[11px] text-gray-500 ml-1">回看</label>
        <select
          v-model.number="rotationLookback"
          class="bg-panel border border-edge rounded px-1.5 py-0.5 text-[11px] text-gray-200"
          @change="loadRotation"
        >
          <option :value="10">10 日</option>
          <option :value="20">20 日</option>
          <option :value="40">40 日</option>
          <option :value="60">60 日</option>
        </select>
        <button
          v-if="rotationKind === 'theme'"
          class="px-2 py-0.5 text-[11px] rounded border border-accent/40 text-accent hover:bg-panel2 disabled:opacity-50"
          :disabled="themeRefreshing"
          @click="refreshThemes"
        >{{ themeRefreshing ? '落库中…' : '落今日快照' }}</button>
        <button
          class="ml-auto px-2 py-0.5 text-[11px] rounded border border-edge text-gray-400 hover:text-gray-200 disabled:opacity-50"
          :disabled="rotationLoading"
          @click="loadRotation"
        >{{ rotationLoading ? '读取中…' : '重算' }}</button>
      </div>

      <div v-if="rotationMsg" class="px-3 py-4 text-center text-[11px] text-gray-500">{{ rotationMsg }}</div>
      <template v-else-if="rotation">
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 px-3 py-3">
          <div class="rounded-lg bg-panel px-3 py-2">
            <div class="text-[11px] text-gray-500">可见数据</div>
            <div class="text-sm text-gray-200 num">{{ rotation.lastDate }}</div>
            <div class="text-[10px] text-gray-600">{{ rotation.days }} 交易日 · {{ rotation.sectorCount }} 板块</div>
          </div>
          <div class="rounded-lg bg-panel px-3 py-2">
            <div class="text-[11px] text-gray-500">轮动速度</div>
            <div class="text-sm text-gray-200 num">{{ rotation.rotationSpeed }} <span class="text-[10px] text-gray-600">名/窗口</span></div>
            <div class="text-[10px] text-gray-600">排名平均变动，越高切换越快</div>
          </div>
          <div class="rounded-lg bg-panel px-3 py-2">
            <div class="text-[11px] text-gray-500">资金集中度</div>
            <div class="text-sm text-gray-200 num">{{ rotation.concentrationTop3 }}<span class="text-[10px] text-gray-600">%</span></div>
            <div class="text-[10px] text-gray-600">Top3 板块成交额占比</div>
          </div>
          <div class="rounded-lg bg-panel px-3 py-2">
            <div class="text-[11px] text-gray-500">数据源</div>
            <div class="text-sm text-gray-200">{{ rotation.source === 'derived' ? '派生历史' : '实时快照' }}</div>
            <div class="text-[10px] text-gray-600">回看 {{ rotation.lookback }} 日</div>
          </div>
        </div>

        <div v-if="rotation.rows.length" class="overflow-x-auto px-3 pb-2">
          <table class="w-full text-[11px] border-collapse">
            <thead>
              <tr class="text-gray-500 border-b border-edge">
                <th class="py-1.5 text-left font-normal w-8">#</th>
                <th class="py-1.5 text-left font-normal">板块</th>
                <th class="py-1.5 text-right font-normal">动量</th>
                <th class="py-1.5 text-right font-normal">排名迁移</th>
                <th class="py-1.5 text-right font-normal">成交额占比</th>
                <th class="py-1.5 text-right font-normal">资金变化</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in rotation.rows.slice(0, 15)" :key="r.sectorId" class="border-b border-edge/40">
                <td class="py-1 text-gray-600 num">{{ r.rank }}</td>
                <td class="py-1 text-gray-200">{{ r.name }}</td>
                <td class="py-1 text-right num" :class="pctClass(r.momentumPct)">{{ fmtPct(r.momentumPct) }}%</td>
                <td class="py-1 text-right num">
                  <span v-if="r.rankChange > 0" class="text-bull">↑{{ r.rankChange }}</span>
                  <span v-else-if="r.rankChange < 0" class="text-bear">↓{{ Math.abs(r.rankChange) }}</span>
                  <span v-else class="text-gray-600">—</span>
                </td>
                <td class="py-1 text-right num text-gray-400">{{ r.amountSharePct }}%</td>
                <td class="py-1 text-right num" :class="r.shareChangePct > 0 ? 'text-bull' : r.shareChangePct < 0 ? 'text-bear' : 'text-gray-600'">
                  {{ r.shareChangePct > 0 ? '+' : '' }}{{ r.shareChangePct }}pp
                </td>
              </tr>
            </tbody>
          </table>
          <p class="text-[10px] text-gray-600 mt-1">显示前 15 / 共 {{ rotation.rows.length }} 个板块。排名迁移 = 上一窗口排名 − 当前排名（正数=上升）。</p>
        </div>

        <div class="px-3 py-2 text-[10px] leading-relaxed">
          <p class="text-yellow-400">⚠️ {{ rotation.disclaimer }}</p>
          <p v-if="rotation.caveat" class="text-gray-500 mt-1">{{ rotation.caveat }}</p>
        </div>
      </template>
    </section>

    <!-- 空态：还没拉过 -->
    <div v-if="!loading && rows.length === 0" class="rounded-lg bg-panel2 border border-edge py-16 text-center">
      <p class="text-sm text-gray-400 mb-1">还没有板块数据</p>
      <p class="text-xs text-gray-600">点右上角「刷新板块」从新浪拉取（首次约十几秒）。</p>
    </div>

    <div v-else-if="loading" class="text-sm text-gray-500 py-16 text-center">读取中…</div>

    <div v-else class="flex gap-4">
      <!-- 板块列表 -->
      <div class="flex-1 grid gap-1" :class="detail ? 'lg:max-w-md' : ''">
        <div
          v-for="s in rows"
          :key="s.id"
          class="flex items-center gap-3 rounded-lg bg-panel2 border border-edge px-3 py-2 cursor-pointer hover:border-accent/40"
          :class="detail?.id === s.id ? 'border-accent' : ''"
          @click="open(s)"
        >
          <div class="flex-1 min-w-0">
            <div class="text-sm text-gray-200 font-medium truncate">{{ s.name }}</div>
            <div class="text-[11px] text-gray-500">
              {{ s.stockCount }} 只 · 库内 {{ s.memberCount }} 只
            </div>
          </div>
          <div class="text-right shrink-0 w-20">
            <div class="text-sm font-medium" :class="pctClass(s.changePct)">{{ fmtPct(s.changePct) }}%</div>
            <div class="text-[11px] text-gray-600">{{ (s.amount / 1e8).toFixed(0) }}亿</div>
          </div>
          <div class="text-right shrink-0 w-24 hidden sm:block">
            <div class="text-[11px] text-gray-400 truncate">{{ s.leaderName }}</div>
            <div class="text-[11px]" :class="pctClass(s.leaderChangePct)">{{ fmtPct(s.leaderChangePct) }}%</div>
          </div>
        </div>
      </div>

      <!-- 板块详情（成分股） -->
      <div v-if="detailLoading" class="flex-1 text-sm text-gray-500 py-16 text-center">读取成分…</div>
      <div v-else-if="detail" class="flex-1 rounded-xl bg-panel2 border border-edge p-4">
        <div class="flex items-center justify-between mb-3">
          <div>
            <h2 class="text-lg font-bold">{{ detail.name }}</h2>
            <p class="text-xs text-gray-500 mt-0.5">
              涨幅 <b :class="pctClass(detail.changePct)">{{ fmtPct(detail.changePct) }}%</b> ·
              {{ detail.stockCount }} 只 · 领涨 {{ detail.leaderName }}
              <b :class="pctClass(detail.leaderChangePct)">{{ fmtPct(detail.leaderChangePct) }}%</b>
            </p>
          </div>
          <button class="px-2 py-1 text-xs text-gray-500 hover:text-gray-200" @click="closeDetail">关闭 ✕</button>
        </div>
        <div class="grid gap-1">
          <div
            v-for="m in detail.members"
            :key="m.code"
            class="flex items-center gap-3 rounded px-2 py-1.5 hover:bg-panel cursor-pointer"
            :class="m.inLibrary ? '' : 'opacity-50'"
            @click="openStock(m.code)"
          >
            <div class="flex-1 min-w-0">
              <div class="text-sm text-gray-200 truncate">{{ m.name }}</div>
              <div class="text-[11px] text-gray-500">{{ m.code }}</div>
            </div>
            <div v-if="m.inLibrary" class="text-right shrink-0 w-24">
              <div class="text-sm font-medium" :class="m.changePct === null ? '' : pctClass(m.changePct)">
                {{ m.changePct === null ? '—' : fmtPct(m.changePct) + '%' }}
              </div>
              <div class="text-[11px] text-gray-600">{{ m.close?.toFixed(2) ?? '—' }}</div>
            </div>
            <div v-else class="text-[11px] text-gray-600 shrink-0 w-24 text-right">库内无行情</div>
          </div>
        </div>
        <p class="text-[11px] text-gray-600 mt-3">「库内无行情」= 该成分在本软件行情库里还没有 K 线（未回填到），仅板块源有它的归属。</p>
      </div>
    </div>
  </div>
</template>
