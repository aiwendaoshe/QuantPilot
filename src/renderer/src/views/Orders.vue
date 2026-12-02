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
import {
  ORDER_STATUS_LABEL,
  type BrokerFillRow,
  type BrokerReconcileReport,
  type OrderBookView,
  type OrderEventType,
  type OrderStatus,
  type PaperAccountView,
  type PlacedOrderResult,
} from '@shared/types/order';
import type { ReadinessReport, RunLogRow } from '@shared/types/audit';
import { quantApi } from '../api/quantApi';
import AppIcon from '../components/AppIcon.vue';

const book = ref<OrderBookView | null>(null);
const runLogs = ref<RunLogRow[]>([]);
const account = ref<PaperAccountView | null>(null);
const readiness = ref<ReadinessReport | null>(null);
const capital = ref(100000);
const pickText = ref('');
const pickResults = ref<PlacedOrderResult[]>([]);
const placing = ref(false);
const probing = ref(false);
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
    const [b, logs, acc, rd] = await Promise.all([
      quantApi().invoke(IPC.ORDER_LIST),
      quantApi().invoke(IPC.AUDIT_RUN_LOGS, { limit: 12 }),
      quantApi().invoke(IPC.ORDER_ACCOUNT, { initialCapital: capital.value }),
      quantApi().invoke(IPC.AUDIT_READINESS),
    ]);
    book.value = b;
    runLogs.value = logs;
    account.value = acc;
    readiness.value = rd;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

/**
 * 批量建单：把屏幕上的候选变成 paper 订单。
 * ★ 每一笔都过闸门（单票/总仓位/持仓数/容量），被拦下的也落一张 rejected 单留原因；
 * ★ 只到「已提交」，成交价要你自己按实际（或模拟）填 —— 软件不替你判定成交。
 */
async function placeFromCodes(codes: string[]): Promise<void> {
  error.value = '';
  notice.value = '';
  pickResults.value = [];
  const clean = [...new Set(codes.map((c) => c.trim()).filter(Boolean))];
  if (!clean.length) {
    error.value = '没有可建单的代码';
    return;
  }
  placing.value = true;
  try {
    const res = await quantApi().invoke(IPC.ORDER_PLACE, {
      picks: clean.map((code) => ({ code })),
      initialCapital: capital.value,
      maxVolumePct: 0.05,
      source: 'candidate',
      note: '台账页批量建单',
    });
    pickResults.value = res.results;
    notice.value = `闸门放行 ${res.placed} 只、拦下 ${res.rejected} 只（拦下的也留了 rejected 单，可查原因）`;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    placing.value = false;
  }
}

function placeFromText(): void {
  void placeFromCodes(pickText.value.split(/[\s,，;；]+/));
}

/** 取自选池前 N 只建单（自选是主子自己筛过的，比全池更接近真实意图） */
async function placeFromWatch(n: number): Promise<void> {
  error.value = '';
  try {
    const rows = await quantApi().invoke(IPC.WATCH_LIST);
    const codes = rows.slice(0, n).map((r) => r.code);
    if (!codes.length) {
      error.value = '自选池为空，先到「我的自选」加几只';
      return;
    }
    await placeFromCodes(codes);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const readyBlockers = computed(() => readiness.value?.blockers ?? []);
const readyWarns = computed(() => readiness.value?.warns ?? []);

/**
 * 现场验证：在真实池上跑一次小回测（120 只 × 最近 120 个交易日），
 * 用它的订单台账自校验结果去满足 R4。跑完把真实留痕写进 run_log —— 不是伪造通过。
 *
 * v0.9.43：结果按「配置指纹 + 数据版本 + 软件版本」三键缓存。
 * 命中时不重算，直接复用库里那条**真的跑过**的留痕（秒出）；force=true 才强制重算。
 * ★ 缓存命中也照样刷新自检报告 —— 复用旧结果不等于跳过判据，判据每次都是现算的。
 */
async function probe(force = false): Promise<void> {
  error.value = '';
  notice.value = '';
  probing.value = true;
  const t0 = Date.now();
  try {
    readiness.value = await quantApi().invoke(
      IPC.AUDIT_READINESS_PROBE,
      force ? { force: true } : undefined,
    );
    const cost = ((Date.now() - t0) / 1000).toFixed(1);
    const cachedAt = readiness.value.probeCache?.verifiedAt;
    const head = readiness.value.probeHit === 'cache'
      ? `命中缓存：同一组输入已于 ${cachedAt ? cachedAt.slice(0, 19).replace('T', ' ') : '—'} 验证过，本次未重算（${cost}s）`
      : `现场重算完成（${cost}s）`;
    const tail = readiness.value.ready
      ? '台账事件重放自校验通过，九项判据全部合格'
      : `但仍有 ${readiness.value.blockers.length} 项阻断（见下方）`;
    notice.value = `${head}；${tail}`;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    probing.value = false;
  }
}

function itemClass(s: 'pass' | 'warn' | 'fail'): string {
  return s === 'pass'
    ? 'border-positive/40 text-positive'
    : s === 'warn'
      ? 'border-warn/40 text-warn'
      : 'border-bear/40 text-bear';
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

/* ===================== v0.9.45 实盘对账（券商流水导入） ===================== */
const brokerText = ref('');
const brokerReport = ref<BrokerReconcileReport | null>(null);
const brokerFills = ref<BrokerFillRow[]>([]);
const brokerBusy = ref(false);
const brokerMsg = ref('');
const brokerSkipped = ref<{ line: number; raw: string; reason: string }[]>([]);

async function loadBroker(): Promise<void> {
  brokerFills.value = await quantApi().invoke(IPC.ORDER_BROKER_FILLS);
}

async function importBroker(dryRun: boolean): Promise<void> {
  brokerBusy.value = true;
  brokerMsg.value = '';
  try {
    const r = await quantApi().invoke(IPC.ORDER_IMPORT_BROKER, { text: brokerText.value, dryRun });
    brokerSkipped.value = r.skipped;
    brokerMsg.value = r.note;
    if (!dryRun) await loadBroker();
  } catch (e) {
    brokerMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    brokerBusy.value = false;
  }
}

async function reconcileBroker(): Promise<void> {
  brokerBusy.value = true;
  try {
    brokerReport.value = await quantApi().invoke(IPC.ORDER_RECONCILE_BROKER);
  } catch (e) {
    brokerMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    brokerBusy.value = false;
  }
}

async function clearBroker(): Promise<void> {
  brokerBusy.value = true;
  try {
    const r = await quantApi().invoke(IPC.ORDER_BROKER_CLEAR);
    brokerMsg.value = r.note;
    brokerReport.value = null;
    brokerSkipped.value = [];
    await loadBroker();
  } finally {
    brokerBusy.value = false;
  }
}

onMounted(async () => {
  await load();
  await loadBroker();
});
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

    <!-- 动态测试就绪自检（R1–R9）：不合格就明说，不靠语气修饰 -->
    <section
      class="border rounded-lg p-3"
      :class="readiness && readiness.ready ? 'border-positive/40 bg-positive/5' : 'border-bear/40 bg-bear/5'"
    >
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <h2 class="text-sm text-gray-200 font-medium">
          动态测试就绪自检
          <span class="text-[11px] font-normal ml-1"
                :class="readiness && readiness.ready ? 'text-positive' : 'text-bear'">
            {{ readiness ? (readiness.ready ? '具备进入动态测试条件' : `不具备：${readyBlockers.length} 项阻断`) : '未检查' }}
          </span>
        </h2>
        <div class="flex items-center gap-2 text-[11px] text-muted">
          <span v-if="readyWarns.length" class="text-warn">{{ readyWarns.length }} 项知情</span>
          <!-- v0.9.43：先告诉用户「这次会不会快」，再让他点，别让他猜到 -->
          <span
            v-if="readiness && readiness.probeCache"
            :class="readiness.probeCache.available ? 'text-accent' : 'text-muted'"
            :title="readiness.probeCache.available
              ? `三键命中：参数指纹 ${readiness.probeCache.configHash} / 数据 ${readiness.probeCache.dataVersion} / 版本 ${readiness.probeCache.appVersion}`
              : `三键未命中（参数、数据版本、软件版本任一变化都会导致重算）：指纹 ${readiness.probeCache.configHash} / 数据 ${readiness.probeCache.dataVersion} / 版本 ${readiness.probeCache.appVersion}`"
          >
            {{ readiness.probeCache.available
              ? `探针缓存可用（${readiness.probeCache.ageHours ?? 0}h 前验过）`
              : '探针缓存为空（点一次约 30~60s）' }}
          </span>
          <span v-if="readiness && readiness.probeWarm === 'running'" class="text-positive">后台预跑中…</span>
          <span v-else-if="readiness && readiness.probeWarm === 'done'" class="text-accent">后台已预跑</span>
          <span v-if="readiness && readiness.probeHit" :class="readiness.probeHit === 'cache' ? 'text-accent' : 'text-positive'">
            {{ readiness.probeHit === 'cache' ? '本次：缓存命中' : '本次：现算' }}
          </span>
          <span
            v-if="readiness && readiness.probeVia"
            :class="readiness.probeVia === 'worker' ? 'text-positive' : 'text-warn'"
            :title="readiness.probeVia === 'worker'
              ? '探针跑在计算线程，主进程不阻塞'
              : 'Worker 不可用，已回退主进程同步计算（期间窗口事件会迟滞）'"
          >
            探针：{{ readiness.probeVia === 'worker' ? '计算线程' : '主进程兜底' }}
          </span>
          <span v-if="readiness">检查于 {{ readiness.checkedAt.slice(0, 19).replace('T', ' ') }}</span>
          <button class="btn" :disabled="busy || probing" @click="load">重新检查</button>
          <button class="btn" :disabled="busy || probing" @click="probe(false)">
            {{ probing ? '验证中…' : readiness?.probeCache?.available ? '现场验证（命中缓存·秒出）' : '现场跑一次回测验证台账' }}
          </button>
          <button
            v-if="readiness?.probeCache?.available"
            class="btn"
            :disabled="busy || probing"
            title="无视缓存，强制重跑一次（想复核缓存结论是否仍成立时用）"
            @click="probe(true)"
          >
            强制重算
          </button>
        </div>
      </div>
      <p class="text-[11px] text-muted mt-1 leading-relaxed max-w-4xl">
        九条判据全部<strong class="text-gray-300">在真实库上现算</strong>（行数／台账流水／留痕摘要），不读源码也不做主观判断：
        任一项 fail 即判定「不具备动态测试条件」。源码级不变量（回测与实盘共用同一排序键、每笔买入必过闸门）
        由 <span class="font-num">_smoke/verify-v0943.mjs</span> 断言，不在本页自证。
        <br />
        探针按<strong class="text-gray-300">配置指纹 + 数据版本 + 软件版本</strong>三键缓存：三键不变就不重跑
        （缓存里存的是当时真的跑过的留痕，跑失败不留痕所以不会误命中）；三键任一变化自动重算。
        软件启动约 20 秒后会在后台静默预跑一次，之后点「现场验证」即可秒出。
      </p>
      <ul v-if="readiness" class="mt-2 grid grid-cols-1 xl:grid-cols-2 gap-2">
        <li v-for="it in readiness.items" :key="it.id" class="border border-edgeSoft rounded px-2 py-1.5 bg-panel/60">
          <div class="flex items-center gap-2">
            <span class="text-[11px] font-num px-1.5 py-0.5 rounded border" :class="itemClass(it.status)">{{ it.id }}</span>
            <span class="text-xs text-gray-200">{{ it.title }}</span>
          </div>
          <p class="text-[11px] text-muted mt-1 leading-relaxed">{{ it.detail }}</p>
        </li>
      </ul>
    </section>

    <!-- v0.9.60 账户概览：横排 KPI。原来把账户塞进左侧窄列，把右侧表格卡拉到同一高度，
         表格下面必然空一大片 —— 那半页空白是布局造成的，不是数据少。 -->
    <section class="grid grid-cols-2 md:grid-cols-5 gap-3">
      <div class="border border-edge rounded-lg bg-panel px-3 py-2">
        <p class="text-[11px] text-muted">现金</p>
        <p class="font-num text-base text-gray-100 mt-0.5">{{ account ? account.cash.toFixed(0) : '—' }}</p>
      </div>
      <div class="border border-edge rounded-lg bg-panel px-3 py-2">
        <p class="text-[11px] text-muted">持仓市值</p>
        <p class="font-num text-base text-gray-100 mt-0.5">{{ account ? account.positionValue.toFixed(0) : '—' }}</p>
      </div>
      <div class="border border-edge rounded-lg bg-panel px-3 py-2">
        <p class="text-[11px] text-muted">在途冻结</p>
        <p class="font-num text-base text-gray-100 mt-0.5">{{ account ? account.pendingBuyValue.toFixed(0) : '—' }}</p>
      </div>
      <div class="border border-edge rounded-lg bg-panel px-3 py-2">
        <p class="text-[11px] text-muted">权益</p>
        <p class="font-num text-base text-gray-100 mt-0.5">{{ account ? account.equity.toFixed(0) : '—' }}</p>
        <p class="text-[10px] text-muted mt-0.5">持仓 {{ account ? account.positions.length : 0 }} 只 · 在途 {{ account ? account.pendingCount : 0 }} 笔</p>
      </div>
      <div class="border border-edge rounded-lg bg-panel px-3 py-2">
        <p class="text-[11px] text-muted">初始资金（仅风控预算）</p>
        <input v-model.number="capital" type="number" step="10000" min="10000" class="input mt-1 text-xs" />
      </div>
    </section>

    <p class="text-[11px] text-muted leading-relaxed">
      账户由台账推导（唯一真相源）：不含佣金/印花税/滑点；未成交买单只记冻结额度、不扣现金。
    </p>

    <section class="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-4 items-start">
      <!-- 台账（主区）：高度由内容决定，超出在内部滚动，不靠拉伸填满 -->
      <div class="border border-edge rounded-lg bg-panel overflow-hidden">
        <div class="flex items-center justify-between px-3 py-2 border-b border-edge">
          <h2 class="text-sm text-gray-200 font-medium">
            订单（{{ orders.length }}）
            <span class="text-[11px] text-muted font-normal ml-1">按建单时间倒序 · 全部为 paper</span>
          </h2>
          <div v-if="summary" class="text-[11px] text-muted space-x-3">
            <span>未结 {{ summary.open }}</span>
            <span>成交 {{ summary.filled }}</span>
            <span>撤单 {{ summary.cancelled }}</span>
            <span>拒绝 {{ summary.rejected }}</span>
          </div>
        </div>
        <div class="overflow-auto max-h-[560px]">
          <table class="w-full text-xs">
            <thead class="text-muted sticky top-0 bg-panel2 z-10">
              <tr>
                <th class="text-left px-3 py-2 w-14">#</th>
                <th class="text-left px-3 py-2">标的</th>
                <th class="text-left px-3 py-2 w-14">方向</th>
                <th class="text-right px-3 py-2">委托/成交</th>
                <th class="text-right px-3 py-2">均价</th>
                <th class="text-left px-3 py-2">状态</th>
                <th class="text-left px-3 py-2 whitespace-nowrap">建单</th>
                <th class="text-left px-3 py-2">推进</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="o in orders" :key="o.id" class="border-t border-edgeSoft hover:bg-panel2/60">
                <td class="px-3 py-1.5 text-muted font-num">{{ o.id }}</td>
                <td class="px-3 py-1.5">
                  <div class="text-gray-200 leading-tight">
                    {{ o.name && o.name !== o.code ? o.name : '名称未知' }}
                  </div>
                  <div class="text-[11px] text-muted font-num leading-tight">{{ o.code }}</div>
                </td>
                <td class="px-3 py-1.5" :class="o.side === 'buy' ? 'text-bull' : 'text-bear'">
                  {{ o.side === 'buy' ? '买入' : '卖出' }}
                </td>
                <td class="px-3 py-1.5 text-right font-num text-gray-300">
                  {{ o.orderQty }} / {{ o.filledQty }}
                </td>
                <td class="px-3 py-1.5 text-right font-num text-gray-300">
                  {{ o.avgFillPrice === null ? '—' : o.avgFillPrice.toFixed(2) }}
                </td>
                <td class="px-3 py-1.5">
                  <span class="px-1.5 py-0.5 rounded border text-[11px]"
                        :class="o.status === 'filled' ? 'border-positive/40 text-positive'
                          : o.status === 'cancelled' || o.status === 'rejected' ? 'border-edge text-muted'
                          : 'border-accent/40 text-accent'">
                    {{ ORDER_STATUS_LABEL[o.status] }}
                  </span>
                </td>
                <td class="px-3 py-1.5 text-[11px] text-muted font-num whitespace-nowrap">
                  {{ o.createdAt.slice(5, 16).replace('T', ' ') }}
                </td>
                <td class="px-3 py-1.5">
                  <div class="flex flex-wrap gap-1">
                    <button v-for="t in ALLOWED[o.status]" :key="t" class="chip" :disabled="busy" @click="advance(o.id, t)">
                      {{ EVENT_LABEL[t] }}
                    </button>
                    <button class="chip chip-danger" :disabled="busy" @click="remove(o.id)">删</button>
                  </div>
                </td>
              </tr>
              <tr v-if="orders.length === 0">
                <td colspan="8" class="px-3 py-8 text-center text-muted">还没有记录。右侧建一笔试试。</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="px-3 py-2 border-t border-edge text-[11px] text-muted leading-relaxed">
          只渲染状态机允许的按钮 —— 非法迁移在 UI 上点不到，库层还会再拒一次；
          委托量、成交价、成交时点都是<strong class="text-gray-300">你自己记的</strong>，不是券商回报。
          名称取自本地股票表，历史订单里名称为空的会在展示层补全（不改库、不改账）。
        </p>
      </div>

      <!-- 操作区：建单 -->
      <div class="space-y-3">
        <div class="border border-edge rounded-lg bg-panel p-3 space-y-2">
          <h2 class="text-sm text-gray-200 font-medium">从候选建单（过闸门）</h2>
          <textarea
            v-model="pickText"
            rows="3"
            class="input font-num text-xs"
            placeholder="粘贴代码，逗号/空格/换行分隔，如 sh.600000 sz.000001"
          />
          <div class="flex gap-2">
            <button class="btn btn-primary flex-1" :disabled="placing || !pickText.trim()" @click="placeFromText">
              按闸门建单
            </button>
            <button class="btn" :disabled="placing" @click="placeFromWatch(5)">取自选前 5</button>
          </div>
          <p class="text-[11px] text-muted leading-relaxed">
            每笔都过单票/总仓位/持仓数/容量闸门；买入取 100 股整数倍；<strong class="text-gray-300">只到「已提交」，不假装成交</strong>。
            被拦下的也留一张 rejected 单，事后能查「为什么会拦」。
          </p>
          <ul v-if="pickResults.length" class="space-y-1 max-h-[160px] overflow-auto">
            <li v-for="r in pickResults" :key="r.code" class="text-[11px] leading-relaxed">
              <span :class="r.ok ? 'text-positive' : 'text-warn'">{{ r.ok ? '✓' : '✗' }}</span>
              <span class="ml-1 text-gray-300">{{ r.name }}</span>
              <span class="font-num ml-1 text-muted">{{ r.code }}</span>
              <span class="ml-1 text-muted">{{ r.qty > 0 ? `${r.qty} 股 @ ${r.price.toFixed(2)}` : '' }}</span>
              <span class="ml-1 text-muted">{{ r.reason }}</span>
            </li>
          </ul>
        </div>

        <div class="border border-edge rounded-lg bg-panel p-3 space-y-2">
          <h2 class="text-sm text-gray-200 font-medium">记录一笔（模拟）</h2>
          <label class="block text-xs text-muted">代码
            <input v-model="form.code" class="input mt-1 text-xs" placeholder="sh.600000" />
          </label>
          <label class="block text-xs text-muted">名称（留空自动查库）
            <input v-model="form.name" class="input mt-1 text-xs" placeholder="浦发银行" />
          </label>
          <div class="grid grid-cols-2 gap-2">
            <label class="block text-xs text-muted">方向
              <select v-model="form.side" class="input mt-1 text-xs">
                <option value="buy">买入</option>
                <option value="sell">卖出</option>
              </select>
            </label>
            <label class="block text-xs text-muted">数量（股）
              <input v-model.number="form.qty" type="number" step="100" min="100" class="input mt-1 text-xs" />
            </label>
          </div>
          <label class="flex items-center gap-2 text-xs text-muted">
            <input v-model="form.fillNow" type="checkbox" />
            建单即成交（事后补录真实成交）
          </label>
          <label v-if="form.fillNow" class="block text-xs text-muted">成交价（元）
            <input v-model.number="form.price" type="number" step="0.01" min="0" class="input mt-1 text-xs" />
          </label>
          <label class="block text-xs text-muted">备注
            <input v-model="form.note" class="input mt-1 text-xs" placeholder="依据 / 想法，便于事后复盘" />
          </label>
          <button class="btn btn-primary w-full" :disabled="busy || !form.code.trim()" @click="submit">记录</button>
          <p class="text-[11px] text-muted leading-relaxed">
            买入数量必须是 100 股整数倍；卖出允许零股。记录后不会发生任何真实交易。
          </p>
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
        真实持仓仍要你自己跟券商对。与券商流水比对请用下面的「实盘对账」。
      </p>
      <ul v-if="issues.length" class="mt-2 space-y-1">
        <li v-for="(it, i) in issues" :key="i" class="text-[11px] text-gray-300">
          <span class="text-warn">[{{ it.kind }}]</span>
          <span class="font-num ml-1">{{ it.code }}</span>
          <span class="ml-2">{{ it.detail }}</span>
        </li>
      </ul>
    </section>

    <!-- v0.9.45 实盘对账：粘贴券商成交明细 → 与本地 paper 台账分组比对（只比对，不改账） -->
    <section class="border border-edge rounded-lg bg-panel p-3 space-y-2">
      <div class="flex items-center justify-between">
        <h2 class="text-sm text-gray-200 font-medium">实盘对账（券商流水）</h2>
        <span class="text-[11px] text-muted">
          已导入 {{ brokerFills.length }} 笔
        </span>
      </div>
      <p class="text-[11px] text-muted leading-relaxed">
        把券商客户端导出的成交明细复制粘贴到下面（CSV 或制表符都认，有表头自动识别列）。
        <strong class="text-gray-300">这不是连券商</strong>：软件不联网同步、不改本机台账，只把「券商说买了多少」和「本机记了多少」摆在一起。
        <br />
        比对粒度是<strong class="text-gray-300">「标的 + 方向」分组</strong>（本机没有券商成交编号，逐笔配对只能靠猜），
        比数量与均价，不比手续费（券商佣金率各异，比出来全是噪音）。
      </p>

      <textarea
        v-model="brokerText"
        rows="4"
        class="w-full text-[11px] font-mono bg-panel2 border border-edge rounded px-2 py-1.5 text-gray-300"
        placeholder="成交日期,证券代码,证券名称,操作,成交数量,成交均价,手续费&#10;2026-11-28,600519,贵州茅台,证券买入,100,1500.00,5.00"
      />

      <div class="flex flex-wrap items-center gap-2">
        <button class="btn" :disabled="brokerBusy || !brokerText.trim()" @click="importBroker(true)">
          试解析（不写库）
        </button>
        <button class="btn btn-primary" :disabled="brokerBusy || !brokerText.trim()" @click="importBroker(false)">
          导入流水
        </button>
        <button class="btn" :disabled="brokerBusy || brokerFills.length === 0" @click="reconcileBroker">
          与台账比对
        </button>
        <button class="btn" :disabled="brokerBusy || brokerFills.length === 0" @click="clearBroker">
          清空流水
        </button>
        <span v-if="brokerMsg" class="text-[11px] text-gray-400 flex-1">{{ brokerMsg }}</span>
      </div>

      <div v-if="brokerSkipped.length" class="text-[11px] text-warn leading-relaxed">
        跳过 {{ brokerSkipped.length }} 行（不静默丢弃，逐条列出）：
        <ul class="mt-1 space-y-0.5 list-disc list-inside">
          <li v-for="(s, i) in brokerSkipped.slice(0, 8)" :key="i">
            第 {{ s.line }} 行：{{ s.reason }}
            <span class="text-muted font-mono">（{{ s.raw.slice(0, 48) }}）</span>
          </li>
        </ul>
      </div>

      <div v-if="brokerReport" class="space-y-2">
        <div class="text-[11px]" :class="brokerReport.ok ? 'text-positive' : 'text-warn'">
          {{ brokerReport.ok ? '全部一致' : `${brokerReport.issues.length} 处差异` }} ·
          券商 {{ brokerReport.brokerFills }} 笔 / 本机 {{ brokerReport.localOrders }} 单
        </div>
        <table class="w-full text-[11px]">
          <thead class="text-muted">
            <tr class="text-left border-b border-edgeSoft">
              <th class="py-1">标的</th>
              <th>方向</th>
              <th class="text-right">本机股数</th>
              <th class="text-right">券商股数</th>
              <th class="text-right">本机均价</th>
              <th class="text-right">券商均价</th>
              <th class="pl-2">结论</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(p, i) in brokerReport.pairs" :key="i" class="border-b border-edgeSoft/50">
              <td class="py-1 font-num text-gray-300">{{ p.code }}</td>
              <td :class="p.side === 'buy' ? 'text-positive' : 'text-negative'">{{ p.side === 'buy' ? '买' : '卖' }}</td>
              <td class="text-right font-num">{{ p.localQty }}</td>
              <td class="text-right font-num">{{ p.brokerQty }}</td>
              <td class="text-right font-num">{{ p.localAvgPrice === null ? '—' : p.localAvgPrice.toFixed(3) }}</td>
              <td class="text-right font-num">{{ p.brokerAvgPrice === null ? '—' : p.brokerAvgPrice.toFixed(3) }}</td>
              <td class="pl-2" :class="p.status === 'match' ? 'text-positive' : 'text-warn'">
                {{ p.status === 'match' ? '一致' : p.note }}
              </td>
            </tr>
          </tbody>
        </table>
        <div class="text-[11px] text-muted leading-relaxed">{{ brokerReport.note }}</div>
      </div>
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
