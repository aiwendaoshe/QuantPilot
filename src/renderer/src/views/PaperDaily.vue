<script setup lang="ts">
/**
 * 动态测试日常化（v0.9.42）
 *
 * ★ 这页要回答的问题只有一个：**软件有没有真的每天按当时的真实数据做决定，并且把结果钉住**。
 *   所以它展示的不是「策略多能赚」，而是「流水线跑没跑、跑成什么样、钱是怎么变动的」。
 *
 * 三条与本页绑定的诚实规则：
 *   ① 成交由日频限价单规则判定（涨跌停封板买不进/卖不掉、停牌不成交、未触及即撤单），
 *      页面把每一笔结算的原因原样摊开，不只给结论；
 *   ② 净值曲线是纸面规则的产物，页头必须写着「不代表真实业绩」，不许换成收益率的口气；
 *   ③ 前置闸门没过就明确显示「今天没跑」，绝不拿旧数据假装跑过。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { IPC } from '@shared/constants/channels';
import {
  DEFAULT_PAPER_PARAMS,
  type PaperDailyStatus,
  type PaperDailyResult,
  type PaperParams,
  type PaperRunRow,
} from '@shared/types/paper';
// v0.9.73：模拟盘策略隔离开关（首板回调 A 阶段计划）
import { STRATEGY_IDS, STRATEGY_LABELS } from '@shared/constants/strategies';
import { quantApi } from '../api/quantApi';
import AppIcon from '../components/AppIcon.vue';
import { useStockStore } from '../stores/stockStore';

const api = quantApi();
// v0.9.60：持仓表要显示中文名，复用行情页已加载的 name 映射（同一份缓存，不额外查库）
const store = useStockStore();

const st = ref<PaperDailyStatus | null>(null);
const last = ref<PaperDailyResult | null>(null);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const runDate = ref('');
const backfillDays = ref(20);
const resetWord = ref('');

const form = reactive<PaperParams>({ ...DEFAULT_PAPER_PARAMS });
const dirty = ref(false);

function syncForm(): void {
  const p = st.value?.params ?? DEFAULT_PAPER_PARAMS;
  Object.assign(form, p);
  dirty.value = false;
}

async function load(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    st.value = await api.invoke(IPC.PAPER_DAILY_STATUS);
    if (!dirty.value) syncForm();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function saveParams(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const r = await api.invoke(IPC.PAPER_DAILY_PARAMS_SAVE, { ...form });
    Object.assign(form, r.params);
    dirty.value = false;
    notice.value = '参数已保存（下一次运行生效）';
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function runOnce(): Promise<void> {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const req = runDate.value.trim() ? { tradeDate: runDate.value.trim(), trigger: 'manual' as const } : { trigger: 'manual' as const };
    const r = await api.invoke(IPC.PAPER_DAILY_RUN, req);
    last.value = r;
    if (r.blockers.length) {
      error.value = `未跑成：${r.blockers.join('；')}`;
    } else if (r.skipped) {
      notice.value = r.notes.join(' ');
    } else {
      notice.value =
        `${r.tradeDate} 完成：结算 ${r.settlements.length} 笔、挂买 ${r.entryOrders.filter((o) => o.ok).length} 张、`
        + `挂卖 ${r.exitOrders.filter((o) => o.ok).length} 张`;
    }
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function backfill(): Promise<void> {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const r = await api.invoke(IPC.PAPER_DAILY_BACKFILL, { days: backfillDays.value });
    notice.value = r.note;
    last.value = r.results.length ? (r.results[r.results.length - 1] ?? null) : null;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function resetAll(): Promise<void> {
  if (resetWord.value.trim().toUpperCase() !== 'RESET') {
    error.value = '请先在下框输入 RESET 确认（这会清空全部模拟订单与净值曲线）';
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const r = await api.invoke(IPC.PAPER_DAILY_RESET, { confirm: 'RESET' });
    if (r.ok) {
      notice.value = `已重置：清空 ${r.deletedOrders} 张订单、运行记录与净值曲线`;
      resetWord.value = '';
      last.value = null;
      await load();
    } else {
      error.value = r.error ?? '重置失败';
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void load();
  if (store.marketRows.length === 0) void store.loadMarket();
});

/* ---------------- 派生数据 ---------------- */

const equitySeries = computed(() => st.value?.equitySeries ?? []);
const runs = computed(() => st.value?.runs ?? []);
const acc = computed(() => st.value?.account ?? null);

const totalReturn = computed(() => {
  const s = equitySeries.value;
  if (s.length < 2) return null;
  const first = s[0]?.equity ?? 0;
  const lastEq = s[s.length - 1]?.equity ?? 0;
  if (!(first > 0)) return null;
  return lastEq / first - 1;
});

/** 纯 SVG 折线（零图表库）：x = 交易日序号，y = 权益 */
const chart = computed(() => {
  const s = equitySeries.value;
  if (s.length < 2) return null;
  const w = 680;
  const h = 170;
  const pad = 10;
  const eqs = s.map((r) => r.equity);
  const min = Math.min(...eqs);
  const max = Math.max(...eqs);
  const range = max - min || 1;
  const pts = s.map((r, i) => {
    const x = pad + (i / (s.length - 1)) * (w - 2 * pad);
    const y = h - pad - ((r.equity - min) / range) * (h - 2 * pad);
    return { x, y, row: r };
  });
  const base = s[0]?.equity ?? min;
  const baseY = h - pad - ((base - min) / range) * (h - 2 * pad);
  return { w, h, pts, min, max, baseY, poly: pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ') };
});

const latestEquity = computed(() => st.value?.latestEquity ?? null);

/** v0.9.60：净值派生指标 —— 光一条曲线看不出「波动多大」，最大回撤必须给数 */
const stats = computed(() => {
  const s = equitySeries.value;
  if (s.length === 0) return null;
  let peak = -Infinity;
  let mdd = 0;
  let hi = -Infinity;
  let lo = Infinity;
  for (const r of s) {
    if (r.equity > peak) peak = r.equity;
    if (peak > 0) {
      const dd = 1 - r.equity / peak;
      if (dd > mdd) mdd = dd;
    }
    if (r.equity > hi) hi = r.equity;
    if (r.equity < lo) lo = r.equity;
  }
  return { start: s[0]?.equity ?? 0, last: s[s.length - 1]?.equity ?? 0, hi, lo, mdd, days: s.length };
});

/** 持仓行：名称来自行情映射，成本金额＝股数×摊薄成本（明确不是市值） */
const posRows = computed(() => {
  const nameMap = new Map<string, string>();
  for (const r of store.marketRows) nameMap.set(r.code, r.name);
  return (acc.value?.positions ?? [])
    .map((p) => ({
      code: p.code,
      name: nameMap.get(p.code) ?? '',
      qty: p.qty,
      cost: p.avgCost,
      value: p.qty * p.avgCost,
    }))
    .sort((a, b) => b.value - a.value);
});

function money(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return n.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}

function pct(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${(n * 100).toFixed(2)}%`;
}

function pnlClass(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n === 0) return 'text-gray-300';
  return n > 0 ? 'text-bull' : 'text-bear';
}

function statusClass(s: PaperRunRow['status'] | undefined): string {
  if (s === 'ok') return 'border-positive/40 bg-positive/10 text-positive';
  if (s === 'blocked') return 'border-warn/40 bg-warn/10 text-warn';
  if (s === 'error') return 'border-bear/40 bg-bear/10 text-bear';
  return 'border-edgeSoft bg-panel2 text-muted';
}

function statusText(s: PaperRunRow['status'] | undefined): string {
  if (s === 'ok') return '已完成';
  if (s === 'blocked') return '被闸门拦下';
  if (s === 'error') return '执行出错';
  if (s === 'running') return '运行中';
  if (s === 'partial') return '部分完成';
  return '—';
}

/** 最近一次运行的明细（优先用刚跑出来的结果，其次用留痕里的 detail） */
const detail = computed(() => {
  if (last.value) return last.value;
  const run = st.value?.latestRun;
  if (!run) return null;
  const d = run.detail ?? {};
  return d as unknown as PaperDailyResult;
});
</script>

<template>
  <div class="p-5 space-y-4">
    <header class="flex items-start justify-between gap-4">
      <div>
        <h1 class="text-lg font-semibold text-gray-100 flex items-center gap-2">
          <AppIcon name="orders" />
          动态测试日常化
          <span class="text-[11px] font-normal px-2 py-0.5 rounded border border-warn/40 bg-warn/10 text-warn">paper · 不连券商</span>
        </h1>
        <p class="text-xs text-muted mt-1 leading-relaxed max-w-3xl">
          每个交易日收盘后自动做一遍：<strong class="text-gray-300">结算昨天挂的单 → 评估持仓退出 → 按当日数据选股挂单 → 记当日净值</strong>。
          挂单与成交分在两天，是因为收盘后你才知道今天的数据、此刻已经不能成交了 —— 当天挂单当天用当天收盘价成交，
          就是回测里最常见、实盘里绝无可能的未来函数。
        </p>
      </div>
      <div class="flex gap-2">
        <button class="btn" :disabled="busy" @click="load">刷新</button>
      </div>
    </header>

    <p v-if="error" class="text-xs text-bear border border-bear/40 bg-bear/10 rounded px-3 py-2">{{ error }}</p>
    <p v-if="notice" class="text-xs text-positive border border-positive/40 bg-positive/10 rounded px-3 py-2">{{ notice }}</p>

    <!-- 口径声明：必须在这一页的最上面，不许折叠 -->
    <section class="border border-warn/30 bg-warn/5 rounded-lg px-3 py-2">
      <p class="text-[11px] text-muted leading-relaxed">
        <strong class="text-warn">这不是业绩。</strong>
        成交由<strong class="text-gray-300">日频限价单规则</strong>判定：一字涨停买不进、一字跌停卖不掉、停牌不成交、全天未触及限价即撤单；
        费用按佣金万 2.5（最低 5 元）+ 过户费万 0.1 + 卖出印花税万 5 实扣。
        <strong class="text-gray-300">未建模</strong>冲击成本、盘口深度与部分成交。
        净值曲线证明的是「流程闭环、每天可复算」，不是「策略能赚钱」。
      </p>
    </section>

    <!-- 概览 -->
    <section class="grid grid-cols-2 lg:grid-cols-5 gap-3">
      <div class="border border-edge rounded-lg bg-panel p-3">
        <p class="text-[11px] text-muted">账户权益</p>
        <p class="font-num text-base text-gray-100 mt-1">{{ money(acc?.equity) }} 元</p>
        <p class="text-[11px] mt-0.5" :class="pnlClass(latestEquity?.dayPnl)">
          当日 {{ latestEquity ? `${latestEquity.dayPnl >= 0 ? '+' : ''}${money(latestEquity.dayPnl)}` : '—' }}
          <span class="text-muted">/ 累计 {{ latestEquity ? `${latestEquity.cumPnl >= 0 ? '+' : ''}${money(latestEquity.cumPnl)}` : '—' }}</span>
        </p>
      </div>
      <div class="border border-edge rounded-lg bg-panel p-3">
        <p class="text-[11px] text-muted">区间收益（纸面）</p>
        <p class="font-num text-base mt-1" :class="pnlClass(totalReturn)">{{ pct(totalReturn) }}</p>
        <p class="text-[11px] text-muted mt-0.5">{{ equitySeries.length }} 个净值点</p>
      </div>
      <div class="border border-edge rounded-lg bg-panel p-3">
        <p class="text-[11px] text-muted">持仓 / 在途</p>
        <p class="font-num text-base text-gray-100 mt-1">{{ acc?.positions.length ?? 0 }} 只</p>
        <p class="text-[11px] text-muted mt-0.5">在途单 {{ st?.openOrders ?? 0 }} 张 · 累计费用 {{ money(acc?.totalFee) }} 元</p>
      </div>
      <div class="border border-edge rounded-lg bg-panel p-3">
        <p class="text-[11px] text-muted">最近一次运行</p>
        <p class="font-num text-base text-gray-100 mt-1">{{ st?.latestRun?.tradeDate ?? '从未运行' }}</p>
        <p class="text-[11px] mt-0.5">
          <span class="px-1.5 py-0.5 rounded border" :class="statusClass(st?.latestRun?.status)">{{ statusText(st?.latestRun?.status) }}</span>
        </p>
      </div>
      <div class="border border-edge rounded-lg bg-panel p-3">
        <p class="text-[11px] text-muted">库内交易日</p>
        <p class="font-num text-base text-gray-100 mt-1">{{ st?.tradeDayCount ?? 0 }}</p>
        <p class="text-[11px] text-muted mt-0.5">最新 {{ st?.latestTradeDate || '—' }}</p>
      </div>
    </section>

    <section class="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-4 items-start">
      <!-- 净值区（主区）：曲线 + 派生指标 + 持仓，高度由内容决定，不再被右栏拉长留白 -->
      <div class="space-y-4">
        <div class="border border-edge rounded-lg bg-panel p-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm text-gray-200 font-medium">纸面净值曲线</h2>
            <span class="text-[11px] text-muted">每日收盘估值 · 已扣费用</span>
          </div>
          <div v-if="chart" class="mt-2">
            <svg :viewBox="`0 0 ${chart.w} ${chart.h}`" class="w-full" style="height: 220px">
              <line :x1="0" :x2="chart.w" :y1="chart.baseY" :y2="chart.baseY" stroke="#2a3342" stroke-dasharray="3 3" />
              <polyline :points="chart.poly" fill="none" stroke="#34d399" stroke-width="1.6" />
              <circle
                v-for="(p, i) in chart.pts"
                :key="i"
                :cx="p.x"
                :cy="p.y"
                :r="i === chart.pts.length - 1 ? 3 : 1.6"
                :fill="p.row.equity >= (chart.pts[0]?.row.equity ?? p.row.equity) ? '#ef4444' : '#22c55e'"
              />
              <text :x="2" :y="12" fill="#6b7280" font-size="10">{{ money(chart.max) }}</text>
              <text :x="2" :y="chart.h - 2" fill="#6b7280" font-size="10">{{ money(chart.min) }}</text>
            </svg>
            <div v-if="stats" class="grid grid-cols-2 md:grid-cols-4 gap-2 mt-3">
              <div class="rounded border border-edgeSoft bg-panel2/60 px-2 py-1.5">
                <div class="text-[10px] text-muted">起点 → 最新</div>
                <div class="text-xs font-num text-gray-200">{{ money(stats.start) }} → {{ money(stats.last) }}</div>
              </div>
              <div class="rounded border border-edgeSoft bg-panel2/60 px-2 py-1.5">
                <div class="text-[10px] text-muted">区间收益</div>
                <div class="text-xs font-num" :class="pnlClass(totalReturn)">{{ pct(totalReturn) }}</div>
              </div>
              <div class="rounded border border-edgeSoft bg-panel2/60 px-2 py-1.5">
                <div class="text-[10px] text-muted">最大回撤（纸面）</div>
                <div class="text-xs font-num text-bear">-{{ (stats.mdd * 100).toFixed(2) }}%</div>
              </div>
              <div class="rounded border border-edgeSoft bg-panel2/60 px-2 py-1.5">
                <div class="text-[10px] text-muted">净值高点 / 低点</div>
                <div class="text-xs font-num text-gray-200">{{ money(stats.hi) }} / {{ money(stats.lo) }}</div>
              </div>
            </div>
            <p class="text-[11px] text-muted mt-2">
              虚线＝首个净值点 {{ money(chart.pts[0]?.row.equity) }} 元；点色按「高于/低于起点」着色（红高绿低），不是当日涨跌。
              {{ stats?.days ?? 0 }} 个净值点，区间为纸面规则重放的结果，<strong class="text-gray-300">不是真实业绩</strong>。
            </p>
          </div>
          <p v-else class="text-xs text-muted mt-3 leading-relaxed">
            还没有净值数据。先点右侧「跑一天」跑最新交易日，或用「回补」把最近 N 个交易日一次性补出来 ——
            补跑用的是<strong class="text-gray-300">当前库里的历史数据</strong>，与「当天真跑」可能有差异，别把这批当成当时的事实。
          </p>
        </div>

        <!-- 持仓（由台账推导，成本口径明确标注，不冒充市值） -->
        <div v-if="posRows.length" class="border border-edge rounded-lg bg-panel overflow-hidden">
          <div class="flex items-center justify-between px-3 py-2 border-b border-edge">
            <h2 class="text-sm text-gray-200 font-medium">当前持仓（{{ posRows.length }} 只）</h2>
            <span class="text-[11px] text-muted">成本含费用 · 未按现价重估</span>
          </div>
          <div class="overflow-auto max-h-[260px]">
            <table class="w-full text-[11px]">
              <thead class="text-muted sticky top-0 bg-panel2">
                <tr>
                  <th class="text-left px-3 py-1.5">标的</th>
                  <th class="text-right px-3 py-1.5">股数</th>
                  <th class="text-right px-3 py-1.5">摊薄成本</th>
                  <th class="text-right px-3 py-1.5">成本金额</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in posRows" :key="p.code" class="border-t border-edgeSoft">
                  <td class="px-3 py-1.5">
                    <span class="text-gray-200">{{ p.name || '名称未知' }}</span>
                    <span class="ml-1 font-num text-muted">{{ p.code }}</span>
                  </td>
                  <td class="px-3 py-1.5 text-right font-num text-gray-300">{{ p.qty }}</td>
                  <td class="px-3 py-1.5 text-right font-num text-gray-300">{{ p.cost.toFixed(2) }}</td>
                  <td class="px-3 py-1.5 text-right font-num text-gray-200">{{ money(p.value) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- 操作区 -->
      <div class="space-y-3">
        <div class="border border-edge rounded-lg bg-panel p-3 space-y-2">
          <h2 class="text-sm text-gray-200 font-medium">运行</h2>
          <div class="flex items-center gap-2">
            <input
              v-model="runDate"
              class="input flex-1 text-xs"
              placeholder="指定交易日（留空＝库内最新）"
            />
            <button class="btn btn-primary whitespace-nowrap" :disabled="busy" @click="runOnce">
              {{ busy ? '执行中…' : '跑一天' }}
            </button>
          </div>
          <div class="flex items-center gap-2">
            <input v-model.number="backfillDays" type="number" min="1" max="250" class="input w-20 text-xs" />
            <span class="text-[11px] text-muted flex-1">个交易日</span>
            <button class="btn whitespace-nowrap" :disabled="busy" @click="backfill">回补</button>
          </div>
          <p class="text-[11px] text-muted leading-relaxed">
            同一天只会跑成功一次（重复触发直接跳过）—— 宁可跳过，也不允许「多跑一次多买一遍」。
          </p>
        </div>

        <div class="border border-bear/30 bg-bear/5 rounded-lg p-3 space-y-2">
          <h2 class="text-sm text-bear font-medium">重置模拟盘</h2>
          <p class="text-[11px] text-muted leading-relaxed">
            清空<strong class="text-gray-300">全部</strong>模拟订单、事件流水、运行记录与净值曲线，不可恢复。
            手工录入的订单也会一起没。
          </p>
          <div class="flex items-center gap-2">
            <input v-model="resetWord" class="input flex-1 text-xs" placeholder="输入 RESET 确认" />
            <button class="btn whitespace-nowrap" :disabled="busy" @click="resetAll">重置</button>
          </div>
        </div>
      </div>
    </section>

    <!-- 参数（全宽多列：原来挤在 380px 窄列里，竖着排十几行把整页拉得又高又空） -->
    <section class="border border-edge rounded-lg bg-panel p-3 space-y-2">
      <div class="flex items-center justify-between">
        <h2 class="text-sm text-gray-200 font-medium">参数</h2>
        <div class="flex items-center gap-2">
          <span v-if="dirty" class="text-[11px] text-warn">未保存</span>
          <button class="btn btn-primary" :disabled="busy || !dirty" @click="saveParams">保存参数</button>
        </div>
      </div>
      <div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2">
        <label class="text-[11px] text-muted">初始资金（元）
          <input v-model.number="form.initialCapital" type="number" class="input w-full text-xs mt-0.5" @input="dirty = true" />
        </label>
        <label class="text-[11px] text-muted">每日候选 TOP N
          <input v-model.number="form.topN" type="number" min="1" max="50" class="input w-full text-xs mt-0.5" @input="dirty = true" />
        </label>
        <label class="text-[11px] text-muted">策略隔离（空＝全策略单榜）
          <select
            :value="form.strategyId ?? ''"
            class="input w-full text-xs mt-0.5"
            @change="form.strategyId = (($event.target as HTMLSelectElement).value || undefined) as PaperParams['strategyId']; dirty = true"
          >
            <option value="">全策略（原口径）</option>
            <option v-for="id in STRATEGY_IDS" :key="id" :value="id">{{ STRATEGY_LABELS[id] }}</option>
          </select>
        </label>
        <label class="text-[11px] text-muted">单票仓位（%）
          <input
            :value="Math.round(form.positionPct * 1000) / 10"
            type="number" step="0.5" class="input w-full text-xs mt-0.5"
            @input="form.positionPct = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted">持仓上限（只）
          <input v-model.number="form.maxPositions" type="number" min="1" max="20" class="input w-full text-xs mt-0.5" @input="dirty = true" />
        </label>
        <label class="text-[11px] text-muted">止损（%）
          <input
            :value="Math.round(form.stopLossPct * 1000) / 10"
            type="number" step="0.5" class="input w-full text-xs mt-0.5"
            @input="form.stopLossPct = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted">止盈（%，0＝关闭）
          <input
            :value="Math.round(form.takeProfitPct * 1000) / 10"
            type="number" step="0.5" class="input w-full text-xs mt-0.5"
            @input="form.takeProfitPct = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted">持有上限（交易日）
          <input v-model.number="form.holdDays" type="number" min="1" max="120" class="input w-full text-xs mt-0.5" @input="dirty = true" />
        </label>
        <label class="text-[11px] text-muted">挂单容忍（%）
          <input
            :value="Math.round(form.limitBufferPct * 1000) / 10"
            type="number" step="0.5" class="input w-full text-xs mt-0.5"
            @input="form.limitBufferPct = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted">容量上限（% 当日量）
          <input
            :value="Math.round(form.maxVolumePct * 1000) / 10"
            type="number" step="0.5" class="input w-full text-xs mt-0.5"
            @input="form.maxVolumePct = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted">冲击系数（参与率√）
          <input
            :value="Math.round(form.impactCoef * 1000) / 10"
            type="number" step="0.5" min="0" max="50" class="input w-full text-xs mt-0.5"
            @input="form.impactCoef = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted" title="连续跌停时每日可卖量的衰减基数：0.5 = 每天打半折">
          跌停衰减（每日×）
          <input
            :value="Math.round(form.limitDownDecay * 100) / 100"
            type="number" step="0.05" min="0.05" max="1" class="input w-full text-xs mt-0.5"
            @input="form.limitDownDecay = Number(($event.target as HTMLInputElement).value); dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted" title="整理期内单日可卖量 = 当日成交量 × 该比例">
          整理期折价（占比）
          <input
            :value="Math.round(form.delistVolumeFactor * 1000) / 10"
            type="number" step="1" min="0" max="100" class="input w-full text-xs mt-0.5"
            @input="form.delistVolumeFactor = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="text-[11px] text-muted" title="冲击乘数 = σ(近20日) / 该参考值，夹在 [0.5, 3]">
          波动率参考（%）
          <input
            :value="Math.round(form.impactVolRef * 1000) / 10"
            type="number" step="0.5" min="0.1" max="20" class="input w-full text-xs mt-0.5"
            @input="form.impactVolRef = Number(($event.target as HTMLInputElement).value) / 100; dirty = true"
          />
        </label>
        <label class="flex items-center gap-1.5 text-[11px] text-muted border border-edgeSoft rounded px-2 py-1.5 self-end">
          <input v-model="form.respectLimit" type="checkbox" @change="dirty = true" />
          遵守涨跌停
        </label>
        <label class="flex items-center gap-1.5 text-[11px] text-muted border border-edgeSoft rounded px-2 py-1.5 self-end" title="名称含 ST/*ST/退 的标的不进入候选">
          <input v-model="form.excludeSt" type="checkbox" @change="dirty = true" />
          排除 ST / 风险警示
        </label>
        <label class="flex items-center gap-1.5 text-[11px] text-muted border border-edgeSoft rounded px-2 py-1.5 self-end" title="退市整理期内（15 个交易日）或已退市的标的不进入候选">
          <input v-model="form.excludeDelist" type="checkbox" @change="dirty = true" />
          排除退市整理期
        </label>
        <label class="flex items-center gap-1.5 text-[11px] text-muted border border-edgeSoft rounded px-2 py-1.5 self-end" title="最近两个已公告年报归母净利润均为负 → 排除（按公告日做时点判定；无财报数据的不排除但会计数）">
          <input v-model="form.excludeTwoYearLoss" type="checkbox" @change="dirty = true" />
          排除连亏两年
        </label>
        <label class="flex items-center gap-1.5 text-[11px] text-muted border border-edgeSoft rounded px-2 py-1.5 self-end" title="最新已公告一期归母股东权益 < 0 → 排除">
          <input v-model="form.excludeNegativeEquity" type="checkbox" @change="dirty = true" />
          排除净资产为负
        </label>
        <label class="flex items-center gap-1.5 text-[11px] text-muted border border-edgeSoft rounded px-2 py-1.5 self-end" title="关掉 = 跌停日照成交量全额可卖（乐观对照口径）">
          <input v-model="form.limitDownLiquidity" type="checkbox" @change="dirty = true" />
          启用跌停缩量
        </label>
      </div>
      <div class="grid grid-cols-1 xl:grid-cols-2 gap-2">
        <p class="text-[11px] text-muted leading-relaxed">
          冲击系数：成交价按「本单股数 / 当日成交量」的平方根劣化（系数 10 → 参与率 5% 时约贵 2.2%），
          再乘波动率乘数（σ / 参考值，夹在 0.5~3 倍）。
          调到 0 会让纸面净值变好，但那是<strong class="text-gray-300">成本被拿掉</strong>，不是策略变强。
        </p>
        <p class="text-[11px] text-muted leading-relaxed">
          排除项默认开启：ST 涨跌幅 5%、退市整理期 15 个交易日后强制摘牌，
          「连亏两年 / 净资产为负」是交易所强制 *ST 的硬条件 —— 等名字带 ST 才躲，等于等跌完才躲。
        </p>
        <p class="text-[11px] text-amber-300/70 leading-relaxed xl:col-span-2">
          跌停缩量：卖出可成交量 = 当日成交量 × 整理期折价 × 衰减<sup>上一交易日的连续跌停天数</sup>
          （0.5 → 首日半量、次日四分之一、第三日八分之一）。卖出超过可成交量时按<strong class="text-gray-300">部分成交</strong>处理，
          剩余顺延到下一交易日 —— 真实盘里跌停时就是这么卖不掉的。
        </p>
      </div>
    </section>

    <!-- 最近一次明细 -->
    <section v-if="detail" class="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <div class="border border-edge rounded-lg bg-panel p-3">
        <h2 class="text-sm text-gray-200 font-medium mb-2">昨日单结算（{{ detail.settlements?.length ?? 0 }}）</h2>
        <ul v-if="detail.settlements && detail.settlements.length" class="space-y-1.5">
          <li
            v-for="s in detail.settlements"
            :key="s.orderId"
            class="text-[11px] border border-edgeSoft rounded px-2 py-1.5 bg-panel2/60"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="text-gray-200">{{ s.name }} <span class="text-muted font-num">{{ s.code }}</span></span>
              <span :class="s.action === 'fill' ? 'text-positive' : 'text-muted'">
                {{ s.side === 'buy' ? '买' : '卖' }} · {{ s.action === 'fill' ? '成交' : '撤单' }}
              </span>
            </div>
            <p class="text-muted mt-0.5 leading-relaxed">{{ s.reason }}</p>
          </li>
        </ul>
        <p v-else class="text-[11px] text-muted">这一天没有到期可结算的挂单。</p>
      </div>

      <div class="border border-edge rounded-lg bg-panel p-3">
        <h2 class="text-sm text-gray-200 font-medium mb-2">新挂买单（{{ detail.entryOrders?.filter((o) => o.ok).length ?? 0 }}）</h2>
        <ul v-if="detail.entryOrders && detail.entryOrders.length" class="space-y-1.5">
          <li
            v-for="o in detail.entryOrders"
            :key="o.code"
            class="text-[11px] border rounded px-2 py-1.5"
            :class="o.ok ? 'border-edgeSoft bg-panel2/60' : 'border-edgeSoft/60 bg-panel/40'"
          >
            <div class="flex items-center justify-between gap-2">
              <span :class="o.ok ? 'text-gray-200' : 'text-muted'">{{ o.name }} <span class="text-muted font-num">{{ o.code }}</span></span>
              <span class="font-num" :class="o.ok ? 'text-bull' : 'text-muted'">{{ o.ok ? `${o.qty} 股 @ ${o.price}` : '未建单' }}</span>
            </div>
            <p class="text-muted mt-0.5 leading-relaxed">{{ o.reason }}</p>
          </li>
        </ul>
        <p v-else class="text-[11px] text-muted">这一天没有候选。</p>
      </div>

      <div class="border border-edge rounded-lg bg-panel p-3">
        <h2 class="text-sm text-gray-200 font-medium mb-2">退出挂卖（{{ detail.exitOrders?.length ?? 0 }}）</h2>
        <ul v-if="detail.exitOrders && detail.exitOrders.length" class="space-y-1.5">
          <li
            v-for="o in detail.exitOrders"
            :key="o.code"
            class="text-[11px] border border-edgeSoft rounded px-2 py-1.5 bg-panel2/60"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="text-gray-200">{{ o.name }} <span class="text-muted font-num">{{ o.code }}</span></span>
              <span class="font-num text-bear">{{ o.qty }} 股 @ {{ o.price }}</span>
            </div>
            <p class="text-muted mt-0.5 leading-relaxed">{{ o.reason }}</p>
          </li>
        </ul>
        <p v-else class="text-[11px] text-muted">这一天没有触发退出条件。</p>
      </div>
    </section>

    <!-- 运行记录 -->
    <section class="border border-edge rounded-lg bg-panel p-3">
      <h2 class="text-sm text-gray-200 font-medium mb-2">运行记录（最近 {{ runs.length }} 天）</h2>
      <div class="overflow-x-auto">
        <table class="w-full text-[11px]">
          <thead class="text-muted">
            <tr class="border-b border-edgeSoft">
              <th class="text-left py-1.5 pr-2">交易日</th>
              <th class="text-left py-1.5 pr-2">状态</th>
              <th class="text-right py-1.5 pr-2">结算</th>
              <th class="text-right py-1.5 pr-2">成交/撤</th>
              <th class="text-right py-1.5 pr-2">挂买</th>
              <th class="text-right py-1.5 pr-2">挂卖</th>
              <th class="text-right py-1.5 pr-2">权益</th>
              <th class="text-right py-1.5 pr-2">当日盈亏</th>
              <th class="text-left py-1.5">说明</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in runs" :key="r.id" class="border-b border-edgeSoft/60">
              <td class="py-1.5 pr-2 font-num text-gray-200">{{ r.tradeDate }}</td>
              <td class="py-1.5 pr-2">
                <span class="px-1.5 py-0.5 rounded border" :class="statusClass(r.status)">{{ statusText(r.status) }}</span>
              </td>
              <td class="py-1.5 pr-2 text-right font-num text-gray-300">{{ r.settled }}</td>
              <td class="py-1.5 pr-2 text-right font-num text-gray-300">{{ r.filled }}/{{ r.cancelled }}</td>
              <td class="py-1.5 pr-2 text-right font-num text-gray-300">{{ r.placed }}</td>
              <td class="py-1.5 pr-2 text-right font-num text-gray-300">{{ r.exits }}</td>
              <td class="py-1.5 pr-2 text-right font-num text-gray-200">{{ money(r.equity) }}</td>
              <td class="py-1.5 pr-2 text-right font-num" :class="pnlClass(r.dayPnl)">
                {{ r.dayPnl === null ? '—' : `${r.dayPnl >= 0 ? '+' : ''}${money(r.dayPnl)}` }}
              </td>
              <td class="py-1.5 text-muted">
                {{ r.blockers.length ? r.blockers.join('；') : (r.status === 'ok' ? '—' : String((r.detail as Record<string, unknown>)['error'] ?? '—')) }}
              </td>
            </tr>
            <tr v-if="!runs.length">
              <td colspan="9" class="py-3 text-center text-muted">还没有任何运行记录</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <p class="text-[11px] text-muted leading-relaxed border-t border-edgeSoft pt-2">
      {{ st?.note }}
      <br />
      定时执行需在「设置 → 每日定时选股」里开启「自动跑日常化」；不开就只有手动跑。
      本页全部数据来自本机库，不联网、不下单、不构成任何投资建议。
    </p>
  </div>
</template>
