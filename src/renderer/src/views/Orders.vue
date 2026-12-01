<script setup lang="ts">
/**
 * 模拟台账（v0.9.39，paper）
 *
 * ★ 这不是交易终端：软件不连券商、不报单、不假设任何成交。
 *   本页管理的是「用户按信号手工记录/模拟推进」的订单，唯一目的是把
 *   「信号 → 下单意图 → 状态推进 → 成交 → 对账」这条链留痕并可复算。
 *
 * 三条与本页绑定的诚实规则：
 *   ① 只渲染状态机允许的事件按钮（非法迁移在 UI 层就点不到，库层还会再拒一次）；
 *   ② 对账结果原样展示，包括「流水对不上」「孤儿事件」这类难看的问题；
 *   ③ 页面上任何数字都不是真实资金流水。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { IPC } from '@shared/constants/channels';
import { ORDER_STATUS_LABEL, type OrderBookView, type OrderEventType, type OrderStatus } from '@shared/types/order';
import type { RunLogRow } from '@shared/types/audit';
import { quantApi } from '../api/quantApi';
import AppIcon from '../components/AppIcon.vue';

const book = ref<OrderBookView | null>(null);
const runLogs = ref<RunLogRow[]>([]);
const busy = ref(false);
const error = ref('');
const notice = ref('');

const form = reactive({
  code: '',
  name: '',
  side: 'buy' as 'buy' | 'sell',
  qty: 100,
  price: 0,
  note: '',
  fillNow: false,
});

/** 每种状态下允许的事件（与 strategy/orderMachine.ts 的迁移表一一对应） */
const ALLOWED: Record<OrderStatus, OrderEventType[]> = {
  submitted: ['accept', 'cancel', 'reject'],
  accepted: ['partialFill', 'fill', 'cancel', 'reject'],
  partiallyFilled: ['partialFill', 'fill', 'cancel'],
  filled: [],
  cancelled: [],
  rejected: [],
};

const EVENT_LABEL: Record<OrderEventType, string> = {
  submit: '建单',
  accept: '受理',
  partialFill: '部分成交',
  fill: '全部成交',
  cancel: '撤单',
  reject: '拒绝',
};

const orders = computed(() => book.value?.orders ?? []);
const issues = computed(() => book.value?.report?.issues ?? []);
const summary = computed(() => book.value?.summary ?? null);

async function load(): Promise<void> {
  error.value = '';
  try {
    book.value = await quantApi().invoke(IPC.ORDER_LIST);
    runLogs.value = await quantApi().invoke(IPC.AUDIT_RUN_LOGS, { limit: 12 });
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

/** 留痕摘要：只挑几个关键键展示，完整 JSON 留给需要的人自己查库 */
function summaryBrief(json: string): string {
  try {
    const o = JSON.parse(json) as Record<string, unknown>;
    return Object.entries(o)
      .filter(([, v]) => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean')
      .slice(0, 4)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' · ');
  } catch {
    return json.slice(0, 60);
  }
}

async function submit(): Promise<void> {
  error.value = '';
  notice.value = '';
  busy.value = true;
  try {
    const res = await quantApi().invoke(IPC.ORDER_CREATE, {
      code: form.code.trim(),
      name: form.name.trim() || form.code.trim(),
      side: form.side,
      qty: Number(form.qty),
      limitPrice: null,
      source: 'manual',
      note: form.note.trim(),
      fillNow: form.fillNow,
      fillPrice: form.fillNow ? Number(form.price) : null,
    });
    if (!res.ok) {
      error.value = res.error ?? '建单失败';
      return;
    }
    notice.value = `已记录订单 #${res.id}（paper，仅台账留痕，未发出任何委托）`;
    form.code = '';
    form.name = '';
    form.note = '';
    form.price = 0;
    await load();
  } finally {
    busy.value = false;
  }
}

/** 推进状态：成交类必须填价，部分成交还要填量 */
async function advance(orderId: number, type: OrderEventType): Promise<void> {
  error.value = '';
  notice.value = '';
  const needQty = type === 'fill' || type === 'partialFill';
  const priceStr = window.prompt('成交价（元）。这是你记录的成交价，不是券商回报：', '');
  if (priceStr === null) return;
  const price = Number(priceStr);
  if (!Number.isFinite(price) || price <= 0) {
    error.value = '成交价必须为正数';
    return;
  }
  let qty = 0;
  if (type === 'partialFill') {
    const qtyStr = window.prompt('本次成交数量（股）：', '');
    if (qtyStr === null) return;
    qty = Number(qtyStr);
    if (!Number.isFinite(qty) || qty <= 0) {
      error.value = '成交数量必须为正数';
      return;
    }
  }
  busy.value = true;
  try {
    const res = await quantApi().invoke(IPC.ORDER_ADVANCE, {
      orderId,
      type,
      qty: needQty ? qty || undefined : undefined,
      price,
      reason: '',
    });
    if (!res.ok) {
      error.value = res.error ?? '状态推进失败';
      return;
    }
    notice.value = `#${orderId} 已推进为「${res.order ? ORDER_STATUS_LABEL[res.order.status] : '-'}」`;
    await load();
  } finally {
    busy.value = false;
  }
}

async function remove(id: number): Promise<void> {
  if (!window.confirm(`删除订单 #${id} 及其事件流水？此操作不可恢复。`)) return;
  await quantApi().invoke(IPC.ORDER_DELETE, { id });
  await load();
}

async function reconcile(): Promise<void> {
  error.value = '';
  const report = await quantApi().invoke(IPC.ORDER_RECONCILE, {});
  if (book.value) book.value = { ...book.value, report };
  notice.value = report.ok
    ? `对账通过：${report.orders} 单 / ${report.events} 条事件，未发现不一致`
    : `对账发现 ${report.issues.length} 处问题（见下方）`;
}

onMounted(load);
</script>

<template>
  <div class="p-5 space-y-4">
    <header class="flex items-start justify-between gap-4">
      <div>
        <h1 class="text-lg font-semibold text-gray-100 flex items-center gap-2">
          <AppIcon name="orders" />
          模拟台账
          <span class="text-[11px] font-normal px-2 py-0.5 rounded border border-warn/40 bg-warn/10 text-warn">paper · 不连券商</span>
        </h1>
        <p class="text-xs text-muted mt-1 leading-relaxed max-w-3xl">
          这里记录的是<strong class="text-gray-300">你自己录入的模拟订单</strong>，软件不发送任何委托、不假设任何成交。
          状态机只接受合法迁移，所有变更写入 append-only 事件流水 —— 任何订单态都能用流水重放复算，
          这就是「断线恢复 / 状态对账」的最小可信实现。
        </p>
      </div>
      <div class="flex gap-2">
        <button class="btn" :disabled="busy" @click="load">刷新</button>
        <button class="btn" :disabled="busy" @click="reconcile">对账</button>
      </div>
    </header>

    <p v-if="error" class="text-xs text-bear border border-bear/40 bg-bear/10 rounded px-3 py-2">{{ error }}</p>
    <p v-if="notice" class="text-xs text-positive border border-positive/40 bg-positive/10 rounded px-3 py-2">{{ notice }}</p>

    <section class="grid grid-cols-1 lg:grid-cols-[320px_1fr] gap-4">
      <!-- 建单 -->
      <div class="border border-edge rounded-lg bg-panel p-3 space-y-2">
        <h2 class="text-sm text-gray-200 font-medium">记录一笔（模拟）</h2>
        <label class="block text-xs text-muted">代码
          <input v-model="form.code" class="input mt-1" placeholder="sh.600000" />
        </label>
        <label class="block text-xs text-muted">名称（可空）
          <input v-model="form.name" class="input mt-1" placeholder="浦发银行" />
        </label>
        <div class="grid grid-cols-2 gap-2">
          <label class="block text-xs text-muted">方向
            <select v-model="form.side" class="input mt-1">
              <option value="buy">买入</option>
              <option value="sell">卖出</option>
            </select>
          </label>
          <label class="block text-xs text-muted">数量（股）
            <input v-model.number="form.qty" type="number" step="100" min="100" class="input mt-1" />
          </label>
        </div>
        <label class="flex items-center gap-2 text-xs text-muted">
          <input v-model="form.fillNow" type="checkbox" />
          建单即成交（事后补录真实成交）
        </label>
        <label v-if="form.fillNow" class="block text-xs text-muted">成交价（元）
          <input v-model.number="form.price" type="number" step="0.01" min="0" class="input mt-1" />
        </label>
        <label class="block text-xs text-muted">备注
          <input v-model="form.note" class="input mt-1" placeholder="依据 / 想法，便于事后复盘" />
        </label>
        <button class="btn btn-primary w-full" :disabled="busy || !form.code.trim()" @click="submit">记录</button>
        <p class="text-[11px] text-muted leading-relaxed">
          买入数量必须是 100 股整数倍；卖出允许零股。记录后不会发生任何真实交易。
        </p>
      </div>

      <!-- 台账 -->
      <div class="border border-edge rounded-lg bg-panel overflow-hidden">
        <div class="flex items-center justify-between px-3 py-2 border-b border-edge">
          <h2 class="text-sm text-gray-200 font-medium">订单（{{ orders.length }}）</h2>
          <div v-if="summary" class="text-[11px] text-muted space-x-3">
            <span>未结 {{ summary.open }}</span>
            <span>成交 {{ summary.filled }}</span>
            <span>撤单 {{ summary.cancelled }}</span>
            <span>拒绝 {{ summary.rejected }}</span>
          </div>
        </div>
        <div class="overflow-auto max-h-[420px]">
          <table class="w-full text-xs">
            <thead class="text-muted sticky top-0 bg-panel2">
              <tr>
                <th class="text-left px-3 py-2">#</th>
                <th class="text-left px-3 py-2">标的</th>
                <th class="text-left px-3 py-2">方向</th>
                <th class="text-right px-3 py-2">委托/成交</th>
                <th class="text-right px-3 py-2">均价</th>
                <th class="text-left px-3 py-2">状态</th>
                <th class="text-left px-3 py-2">推进</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="o in orders" :key="o.id" class="border-t border-edgeSoft hover:bg-panel2/60">
                <td class="px-3 py-2 text-muted font-num">{{ o.id }}</td>
                <td class="px-3 py-2">
                  <div class="text-gray-200">{{ o.name }}</div>
                  <div class="text-[11px] text-muted font-num">{{ o.code }}</div>
                </td>
                <td class="px-3 py-2" :class="o.side === 'buy' ? 'text-bull' : 'text-bear'">
                  {{ o.side === 'buy' ? '买入' : '卖出' }}
                </td>
                <td class="px-3 py-2 text-right font-num text-gray-300">
                  {{ o.orderQty }} / {{ o.filledQty }}
                </td>
                <td class="px-3 py-2 text-right font-num text-gray-300">
                  {{ o.avgFillPrice === null ? '—' : o.avgFillPrice.toFixed(2) }}
                </td>
                <td class="px-3 py-2">
                  <span class="px-1.5 py-0.5 rounded border text-[11px]"
                        :class="o.status === 'filled' ? 'border-positive/40 text-positive'
                          : o.status === 'cancelled' || o.status === 'rejected' ? 'border-edge text-muted'
                          : 'border-accent/40 text-accent'">
                    {{ ORDER_STATUS_LABEL[o.status] }}
                  </span>
                </td>
                <td class="px-3 py-2">
                  <div class="flex flex-wrap gap-1">
                    <button v-for="t in ALLOWED[o.status]" :key="t" class="chip" :disabled="busy" @click="advance(o.id, t)">
                      {{ EVENT_LABEL[t] }}
                    </button>
                    <button class="chip chip-danger" :disabled="busy" @click="remove(o.id)">删</button>
                  </div>
                </td>
              </tr>
              <tr v-if="orders.length === 0">
                <td colspan="7" class="px-3 py-6 text-center text-muted">还没有记录。左侧建一笔试试。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- 对账 -->
    <section class="border rounded-lg p-3" :class="issues.length ? 'border-warn/40 bg-warn/5' : 'border-edge bg-panel'">
      <div class="flex items-center justify-between">
        <h2 class="text-sm text-gray-200 font-medium">对账</h2>
        <span class="text-[11px]" :class="issues.length ? 'text-warn' : 'text-positive'">
          {{ issues.length ? `${issues.length} 处不一致` : '台账内部一致' }}
        </span>
      </div>
      <p class="text-[11px] text-muted mt-1 leading-relaxed">
        口径：订单当前态 vs 事件流水重放。只校验台账自身一致性 —— 软件没有券商接口，
        真实持仓仍要你自己跟券商对。传入外部快照可逐笔比对（本页暂不提供粘贴入口）。
      </p>
      <ul v-if="issues.length" class="mt-2 space-y-1">
        <li v-for="(it, i) in issues" :key="i" class="text-[11px] text-gray-300">
          <span class="text-warn">[{{ it.kind }}]</span>
          <span class="font-num ml-1">{{ it.code }}</span>
          <span class="ml-2">{{ it.detail }}</span>
        </li>
      </ul>
    </section>

    <!-- 计算留痕（run_log）：回测/样本外/稳健性/冻结每次一条，只读 -->
    <section class="border border-edge rounded-lg bg-panel p-3">
      <div class="flex items-center justify-between">
        <h2 class="text-sm text-gray-200 font-medium">计算留痕（run_log）</h2>
        <span class="text-[11px] text-muted">最近 {{ runLogs.length }} 条 · 只读</span>
      </div>
      <p class="text-[11px] text-muted mt-1 leading-relaxed">
        每次回测 / 样本外检验 / 参数稳健性 / 信号冻结都会留一条：<strong class="text-gray-300">配置指纹 + 数据版本 + 结果摘要</strong>。
        同一指纹＝同一组输入，可据此判断「两次结果不同，是参数变了还是数据变了」。
      </p>
      <div class="mt-2 overflow-auto max-h-[220px]">
        <table class="w-full text-[11px]">
          <thead class="text-muted">
            <tr>
              <th class="text-left px-2 py-1">类型</th>
              <th class="text-left px-2 py-1">时间</th>
              <th class="text-left px-2 py-1">指纹</th>
              <th class="text-left px-2 py-1">策略</th>
              <th class="text-left px-2 py-1">数据版本</th>
              <th class="text-left px-2 py-1">摘要</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in runLogs" :key="r.id" class="border-t border-edgeSoft">
              <td class="px-2 py-1 text-gray-300">{{ r.kind }}</td>
              <td class="px-2 py-1 text-muted font-num">{{ r.createdAt.slice(0, 19).replace('T', ' ') }}</td>
              <td class="px-2 py-1 font-num text-accent">{{ r.configHash }}</td>
              <td class="px-2 py-1 text-gray-400">{{ r.strategyId || '—' }}</td>
              <td class="px-2 py-1 text-muted font-num truncate max-w-[180px]">{{ r.dataVersion }}</td>
              <td class="px-2 py-1 text-gray-400 truncate max-w-[280px]">{{ summaryBrief(r.summaryJson) }}</td>
            </tr>
            <tr v-if="runLogs.length === 0">
              <td colspan="6" class="px-2 py-4 text-center text-muted">还没有留痕。跑一次回测就会出现。</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.input {
  @apply w-full bg-panel2 border border-edge rounded px-2 py-1.5 text-sm text-gray-200 outline-none focus:border-accent/60;
}
.btn {
  @apply px-3 py-1.5 text-xs rounded border border-edge bg-panel2 text-gray-300 hover:border-accent/40 disabled:opacity-40;
}
.btn-primary {
  @apply border-accent/50 bg-accent/15 text-accent hover:bg-accent/20;
}
.chip {
  @apply px-1.5 py-0.5 text-[11px] rounded border border-edge bg-panel2 text-gray-300 hover:border-accent/40 disabled:opacity-40;
}
.chip-danger {
  @apply border-bear/40 text-bear hover:bg-bear/10;
}
</style>
