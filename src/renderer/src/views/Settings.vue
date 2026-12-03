<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useStockStore } from '../stores/stockStore';
import { quantApi } from '../api/quantApi';
import type {
  AdjustBiasEntry,
  Capability,
  LayerStatusInfo,
  ProviderId,
  PythonDetectResult,
} from '@shared/types/ipc';
import type { FinancialCoverage, FinancialPullResult } from '@shared/types/financial';
import type {
  SchedulerConfig,
  FeishuPushResult,
  SchedulerRunNowResult,
} from '@shared/types/scheduler';
import { DEFAULT_SCHEDULER } from '@shared/types/scheduler';
import type { DisplayZoomState } from '@shared/types/display';

const api = quantApi();
const store = useStockStore();
const draft = reactive<SchedulerConfig>({ ...DEFAULT_SCHEDULER });
const saved = ref(false);
const running = ref(false);

/* ---------------- v0.9.65 飞书推送自检 / 立即运行定时链路 ---------------- */
/** 测试推送进行中 / 结构化结果 */
const pushTesting = ref(false);
const pushResult = ref<FeishuPushResult | null>(null);
/** 完整运行（选股 + 通知 + 飞书）进行中 / 结构化结果 */
const runningFull = ref(false);
const runNowResult = ref<SchedulerRunNowResult | null>(null);

/**
 * 设置页左侧边栏（顶部导航「设置」→ 页内三页）。
 * 顺序即用户动线：先进「数据源」（行情从哪来），再看「定时任务」（什么时候跑），
 * 最后「财报数据」（口径判定要用的基本面事实）—— 前两件不做好，财报也没处用。
 */
type SettingsTab = 'source' | 'scheduler' | 'financial' | 'display';
const TABS: { key: SettingsTab; label: string }[] = [
  { key: 'source', label: '数据源' },
  { key: 'scheduler', label: '定时任务' },
  { key: 'financial', label: '财报数据' },
  { key: 'display', label: '显示与字号' },
];
const tab = ref<SettingsTab>('source');

/* ---------------- v0.9.63 显示与字号（护眼缩放） ---------------- */
const zoom = ref<DisplayZoomState | null>(null);
const zoomApplying = ref(false);
const zoomError = ref('');
const zoomSaved = ref(false);

async function loadZoom(): Promise<void> {
  try {
    zoom.value = await api.getDisplayZoom();
    zoomError.value = '';
  } catch (e) {
    zoomError.value = e instanceof Error ? e.message : String(e);
  }
}

async function setZoom(factor: number): Promise<void> {
  zoomApplying.value = true;
  zoomError.value = '';
  try {
    const r = await api.setDisplayZoom(factor);
    if (!r.ok) {
      zoomError.value = r.error ?? '设置失败';
      return;
    }
    if (zoom.value) zoom.value = { ...zoom.value, factor: r.factor };
    zoomSaved.value = true;
    setTimeout(() => (zoomSaved.value = false), 1600);
  } catch (e) {
    zoomError.value = e instanceof Error ? e.message : String(e);
  } finally {
    zoomApplying.value = false;
  }
}

/* ---------------- v0.9.45 财报数据 ---------------- */
const finCoverage = ref<FinancialCoverage | null>(null);
const finPeriods = ref<string[]>([]);
const finPulling = ref(false);
const finResult = ref<FinancialPullResult | null>(null);
const finError = ref('');

async function loadFinancial(): Promise<void> {
  try {
    const r = await api.invoke('financial:status');
    finCoverage.value = r;
    finPeriods.value = r.periods ?? [];
    finError.value = '';
  } catch (e) {
    finError.value = e instanceof Error ? e.message : String(e);
  }
}

async function pullFinancial(): Promise<void> {
  finPulling.value = true;
  finError.value = '';
  try {
    finResult.value = await api.invoke('financial:pull', { replace: true });
    await loadFinancial();
  } catch (e) {
    finError.value = e instanceof Error ? e.message : String(e);
  } finally {
    finPulling.value = false;
  }
}

async function clearFinancial(): Promise<void> {
  await api.invoke('financial:clear');
  finResult.value = null;
  await loadFinancial();
}

// 数据源区块（P4）：只放开「名单 / 快照」两层，日 K 由主进程锁死 BaoStock qfq（v0.9.74）
const capLabel: Record<Capability, string> = {
  universe: '名单（全市场标的清单）',
  snapshot: '快照（实时/最新价）',
  dailyBars: '日 K（历史 K 线）',
};
const capHint: Record<Capability, string> = {
  universe: '决定「补拉缺失标的 / 全量回填」的目标集合',
  snapshot: '用于补当日成交额（腾讯 K 线本身不返回 amount）',
  dailyBars: '锁死 BaoStock 前复权：与库内历史 100% 对拍（近端 200/200 + 远端 36/36），自带真实成交额',
};

const LAYER_ORDER: Capability[] = ['universe', 'snapshot', 'dailyBars'];

const cfg = computed(() => store.sourceConfig);
const engine = computed(() => cfg.value?.engine ?? 'node');

/** Python 实验路径能不能点：解释器 + 桥脚本都在位（打包版随包不带 python/，故为 false） */
const pythonUsable = computed(() => Boolean(cfg.value?.pythonAvailable && cfg.value?.pythonScriptReady));

/* ---------------- Python 通道配置（实验） ---------------- */
/** 输入框初值来自 meta.pythonPath；用户可编辑后点「检测环境」保存并探测 */
const pyPathInput = ref('');
const pyDetect = ref<PythonDetectResult | null>(null);
const pyDetecting = ref(false);
const pyDetectError = ref('');

const PY_SOURCE_LABEL: Record<NonNullable<PythonDetectResult['source']>, string> = {
  configured: '设置页指定',
  env: '环境变量 QUANTPILOT_PYTHON',
  auto: '自动探测',
};

/** 先保存路径（空串=清空回退自动探测），再真实执行 -c 探测；失败原因如实显示 */
async function detectPythonEnv(): Promise<void> {
  pyDetecting.value = true;
  pyDetectError.value = '';
  try {
    const saved = await api.setPythonPath(pyPathInput.value);
    if (!saved.ok) {
      pyDetectError.value = saved.error ?? '解释器路径保存失败';
      return;
    }
    pyDetect.value = await api.detectPython();
    if (pyDetect.value.errors.length) pyDetectError.value = pyDetect.value.errors[0];
  } catch (e) {
    pyDetectError.value = e instanceof Error ? e.message : String(e);
  } finally {
    pyDetecting.value = false;
  }
}

/** 清空 = 回到环境变量 / py -3 / python3 自动兜底，不做静默保留 */
async function clearPythonPath(): Promise<void> {
  pyPathInput.value = '';
  await detectPythonEnv();
}

/** 已知口径偏差名单（meta.knownAdjustBias）；只在留档非空时显示，避免空区块占位 */
const biasList = computed<AdjustBiasEntry[]>(() => cfg.value?.adjustBias ?? []);

/** 某层的当前首选；没设过就用主进程给的候选默认 */
function preferred(cap: Capability): ProviderId | undefined {
  return cfg.value?.layers.find((l) => l.cap === cap)?.preferred ?? undefined;
}

/** 某源在某层是否可选（结构上支持 + 没被熔断 + 该层实际可用） */
function optionState(cap: Capability, id: ProviderId): { disabled: boolean; note: string } {
  const l: LayerStatusInfo | undefined = cfg.value?.layers.find((x) => x.cap === cap);
  const p = cfg.value?.providers.find((x) => x.id === id);
  if (!l || !p) return { disabled: true, note: '源未注册' };
  if (!l.available.includes(id)) {
    if (p.breaker !== 'closed') return { disabled: true, note: '该源正在熔断，稍后自动恢复' };
    if (p.optional) return { disabled: true, note: p.requiredPackage ?? '需安装可选依赖' };
    return { disabled: true, note: '不可用（熔断或故障）' };
  }
  return { disabled: false, note: '' };
}

function layerAvailableCount(cap: Capability): number {
  return cfg.value?.layers.find((l) => l.cap === cap)?.available.length ?? 0;
}

/** 状态灯：熔断 / 可选依赖缺失 / 正常 */
function lampOf(id: ProviderId): { text: string; cls: string } {
  const p = cfg.value?.providers.find((x) => x.id === id);
  if (!p) return { text: '未知', cls: 'bg-gray-600' };
  if (p.breaker === 'open') return { text: '熔断', cls: 'bg-red-500' };
  if (p.breaker === 'half-open') return { text: '探测中', cls: 'bg-amber-400' };
  if (p.optional) return { text: '需装依赖', cls: 'bg-gray-500' };
  return { text: '正常', cls: 'bg-emerald-500' };
}

const providerLabel = (id: ProviderId): string =>
  cfg.value?.providers.find((p) => p.id === id)?.label ?? id;

/**
 * 日 K 锁死源的状态灯（v0.9.74 起主源 BaoStock）。
 * 复用 lampOf 读真实 breaker 状态；主源熔断会自动尝试腾讯→TickFlow 备用链，
 * 但主源状态灯仍代表主源，兜底是否真的供数看 store.dbStatus.fallback*，不许混为一谈。
 */
const dailyLamp = computed(() => lampOf(cfg.value?.dailyLock.provider ?? 'baostock'));

onMounted(async () => {
  await store.loadScheduler();
  if (store.scheduler) Object.assign(draft, store.scheduler);
  await store.loadSourceConfig();
  pyPathInput.value = cfg.value?.pythonPath ?? '';
  await loadFinancial();
  await loadZoom();
});

async function save(): Promise<void> {
  await store.saveScheduler({ ...draft });
  saved.value = true;
  setTimeout(() => (saved.value = false), 2000);
}

/**
 * 「立即选股一次」：只跑选股刷新界面，**不经过 schedulerService、不推送飞书**。
 * 保留但明确标注，避免主子误以为点了它就应该收到飞书消息（这正是 v0.9.64 的困惑源）。
 */
async function runNow(): Promise<void> {
  running.value = true;
  try {
    await store.runScreener();
  } finally {
    running.value = false;
  }
}

/** v0.9.65：只测飞书 Webhook 连通性与业务码，不跑选股、不写台账、不发桌面通知 */
async function testFeishuPush(): Promise<void> {
  pushTesting.value = true;
  pushResult.value = null;
  try {
    pushResult.value = await store.testFeishuPush();
  } catch (e) {
    pushResult.value = {
      ok: false,
      httpStatus: null,
      code: null,
      msg: null,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    pushTesting.value = false;
  }
}

/** v0.9.65：立即完整跑一次定时链路（选股 + 桌面通知 + 飞书），不必等到 15:30 */
async function runSchedulerNow(): Promise<void> {
  runningFull.value = true;
  runNowResult.value = null;
  try {
    runNowResult.value = await store.runSchedulerNow();
  } catch (e) {
    runNowResult.value = {
      ok: false,
      summary: null,
      push: null,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    runningFull.value = false;
  }
}

/** 结果卡颜色：成功绿 / 失败红，绝不含糊 */
const okCls = (ok: boolean): string =>
  ok ? 'border-emerald-500/40 bg-emerald-500/5 text-emerald-300' : 'border-red-500/40 bg-red-500/5 text-red-300';
</script>

<template>
  <div class="flex gap-5 max-w-5xl">
    <!-- 左侧边栏：设置页的页内导航，默认停在「数据源」 -->
    <aside class="w-36 shrink-0 flex flex-col gap-1 self-start">
      <button
        v-for="t in TABS"
        :key="t.key"
        @click="tab = t.key"
        class="text-left px-3 py-2 rounded-lg text-sm border transition-colors"
        :class="
          tab === t.key
            ? 'border-accent/40 bg-panel2 text-accent'
            : 'border-transparent text-gray-400 hover:text-gray-200 hover:bg-panel2'
        "
      >
        {{ t.label }}
      </button>
    </aside>

    <div class="flex-1 min-w-0">
    <template v-if="tab === 'scheduler'">
        <h1 class="text-xl font-bold mb-4">定时任务与推送</h1>

        <div class="bg-panel2 border border-edge rounded-xl p-5 flex flex-col gap-4">
          <label class="flex items-center justify-between">
            <div>
              <div class="font-medium">启用每日自动选股</div>
              <div class="text-xs text-gray-500">到达设定时间后自动运行全部启用策略</div>
            </div>
            <input type="checkbox" v-model="draft.enabled" class="accent-[#f59e0b] w-5 h-5" />
          </label>

          <div class="grid grid-cols-3 gap-3">
            <label class="flex flex-col gap-1 text-xs text-gray-500">
              触发小时(0-23)
              <input type="number" min="0" max="23" v-model.number="draft.hour" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-gray-500">
              触发分钟(0-59)
              <input type="number" min="0" max="59" v-model.number="draft.minute" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-gray-500">
              TOP N 数量
              <input type="number" min="5" max="100" v-model.number="draft.topN" class="bg-panel border border-edge rounded px-2 py-1.5 text-sm text-gray-200" />
            </label>
          </div>

          <label class="flex items-center justify-between">
            <div>
              <div class="font-medium">桌面通知</div>
              <div class="text-xs text-gray-500">选股完成后弹出系统通知</div>
            </div>
            <input type="checkbox" v-model="draft.notifyDesktop" class="accent-[#f59e0b] w-5 h-5" />
          </label>

          <!-- v0.9.29 收盘自动冻结：默认关闭，显式知情开启；与「非预测 / 可证伪」立身之本一致 -->
          <label class="flex items-center justify-between border-t border-edge pt-4">
            <div class="pr-4">
              <div class="font-medium">收盘自动冻结信号日志 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 ml-1">v0.9.29</span></div>
              <div class="text-xs text-gray-500 leading-relaxed mt-0.5">
                选股完成后，把同一份真实结果幂等存档为 live 记录，供「信号复盘」日后用真实 K 线自我证伪。
                应用需保持运行 + 定时任务启用 + 到点触发才会留痕；默认关闭，是否让软件每天自动留痕由你决定。
                <span class="text-amber-400/90">这只是事后统计素材，不构成投资建议、不预测未来。</span>
              </div>
            </div>
            <input type="checkbox" v-model="draft.autoFreeze" class="accent-[#f59e0b] w-5 h-5 shrink-0" />
          </label>

          <!-- v0.9.42 自动跑日常化：默认关闭，开启即意味着软件每天往模拟台账写单 -->
          <label class="flex items-center justify-between border-t border-edge pt-4">
            <div class="pr-4">
              <div class="font-medium">收盘自动跑动态测试日常化 <span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 ml-1">v0.9.42</span></div>
              <div class="text-xs text-gray-500 leading-relaxed mt-0.5">
                选股完成后自动执行一天完整流水线：结算昨日挂单 → 评估持仓退出 → 按当日数据选股挂 paper 单 → 记当日净值。
                同一天只跑成功一次，数据陈旧或当日 K 线不全会被前置闸门拦下并如实记「没跑」。
                <span class="text-amber-400/90">全部为 paper 模拟，不连券商、不报单、不动真实资金。</span>
                应用需保持运行 + 定时任务启用才会触发；明细见「日常化流水线」页。
              </div>
            </div>
            <input type="checkbox" v-model="draft.autoPaper" class="accent-[#f59e0b] w-5 h-5 shrink-0" />
          </label>

          <label class="flex flex-col gap-1 text-xs text-gray-500">
            飞书 Webhook 地址（自定义机器人）
            <input
              v-model="draft.feishuWebhook"
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/xxxx"
              class="bg-panel border border-edge rounded px-3 py-2 text-sm text-gray-200 focus:border-accent outline-none"
            />
            <span class="text-[11px] text-gray-600">留空则不推送飞书。可在飞书群「设置-群机器人-自定义」获取。</span>
          </label>

          <!-- v0.9.65：三个入口刻意分开，避免把「只选股」误当成「定时推送」 -->
          <div class="flex flex-wrap items-center gap-3 pt-2">
            <button
              @click="save"
              class="px-4 py-1.5 rounded-lg bg-accent text-black text-sm font-medium hover:opacity-90"
            >
              {{ saved ? '已保存 ✓' : '保存设置' }}
            </button>
            <button
              @click="testFeishuPush"
              :disabled="pushTesting"
              class="px-4 py-1.5 rounded-lg border border-sky-500/40 text-sm text-sky-300 hover:bg-sky-500/10 disabled:opacity-50"
            >
              {{ pushTesting ? '测试中…' : '测试飞书推送' }}
            </button>
            <button
              @click="runSchedulerNow"
              :disabled="runningFull"
              class="px-4 py-1.5 rounded-lg border border-accent/40 text-sm text-accent hover:bg-accent/10 disabled:opacity-50"
            >
              {{ runningFull ? '运行中…' : '立即运行一次并推送' }}
            </button>
            <button
              @click="runNow"
              :disabled="running"
              class="px-4 py-1.5 rounded-lg border border-edge text-sm text-gray-400 hover:text-gray-200 disabled:opacity-50"
              title="只刷新选股结果，不发桌面通知、不推飞书"
            >
              {{ running ? '选股中…' : '仅选股（不推送）' }}
            </button>
          </div>

          <!-- v0.9.65：飞书测试结构化结果。飞书业务失败也返回 HTTP 200，故必须显示 code -->
          <div
            v-if="pushResult"
            class="rounded-lg border px-3 py-2.5 text-[11px] leading-relaxed"
            :class="okCls(pushResult.ok)"
          >
            <div class="font-medium text-sm">
              {{ pushResult.ok ? '✓ 飞书推送成功' : '✗ 飞书推送失败' }}
            </div>
            <div class="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-gray-400">
              <span>HTTP 状态：<b class="text-gray-200">{{ pushResult.httpStatus ?? '无响应' }}</b></span>
              <span>飞书业务码：<b class="text-gray-200">{{ pushResult.code ?? '未返回' }}</b></span>
              <span class="col-span-2 break-all">返回消息：<b class="text-gray-200">{{ pushResult.msg ?? '—' }}</b></span>
              <span v-if="pushResult.error" class="col-span-2 break-all">错误：<b class="text-red-300">{{ pushResult.error }}</b></span>
            </div>
            <div v-if="!pushResult.ok" class="mt-1 text-gray-500">
              请检查：Webhook 是否填对并已保存、机器人关键词/签名/IP 白名单是否放行、本机能否访问 open.feishu.cn。
            </div>
          </div>

          <!-- v0.9.65：立即完整运行的结构化结果 -->
          <div
            v-if="runNowResult"
            class="rounded-lg border px-3 py-2.5 text-[11px] leading-relaxed"
            :class="okCls(runNowResult.ok)"
          >
            <div class="font-medium text-sm">
              {{ runNowResult.ok ? '✓ 定时链路已完整运行一次' : '✗ 运行失败' }}
            </div>
            <div v-if="runNowResult.error" class="mt-1 text-red-300 break-all">{{ runNowResult.error }}</div>
            <div v-if="runNowResult.push" class="mt-1 text-gray-400">
              飞书推送：
              <b :class="runNowResult.push.ok ? 'text-emerald-300' : 'text-red-300'">
                {{ runNowResult.push.ok ? '成功' : '失败' }}
              </b>
              · HTTP {{ runNowResult.push.httpStatus ?? '—' }} · code {{ runNowResult.push.code ?? '—' }}
              <span v-if="runNowResult.push.error" class="text-red-300">· {{ runNowResult.push.error }}</span>
              <span v-if="!draft.feishuWebhook" class="text-amber-300/90">（未配置 Webhook，故未推送）</span>
            </div>
            <pre v-if="runNowResult.summary" class="mt-1.5 whitespace-pre-wrap font-sans text-gray-300 bg-panel/60 border border-edge rounded p-2 max-h-40 overflow-auto">{{ runNowResult.summary }}</pre>
            <div v-else-if="runNowResult.ok" class="mt-1 text-gray-500">本次选股无信号，未生成摘要。</div>
          </div>

          <!-- v0.9.65：把「为什么开了却不推送」讲清楚，不再让用户猜 -->
          <div class="text-[11px] leading-relaxed text-gray-500 bg-panel border border-edge rounded-lg px-3 py-2">
            <b class="text-gray-300">定时触发口径：</b>
            软件启动时会立刻检查一次；到达设定时刻（{{ draft.hour }}:{{ String(draft.minute).padStart(2, '0') }}）或
            <b class="text-gray-300">当天已过点且当日尚未跑过</b>时触发「过点补跑」，同一天只跑一次。
            <span class="text-amber-300/90">当前时间若早于触发时刻，不会立刻推送</span> —— 想马上验证请点上面的
            「测试飞书推送」或「立即运行一次并推送」。定时调度在主进程，应用需保持运行（最小化到托盘亦可）。
            <br />飞书自定义机器人即使关键词/签名/IP 白名单校验失败也返回 HTTP 200，仅 body.code 非 0；
            本版本已解析业务码并如实显示，不再静默吞掉。
          </div>
        </div>

        </template>

        <!-- 数据源（P4）：后台是 Node Provider 层，用户只需在这三层里挑源 -->
        <!-- v0.9.63：显式写成 source 分支，避免 financial/display 时误把数据源块一并渲染 -->
    <template v-else-if="tab === 'source'">
        <h1 class="text-xl font-bold mb-4">数据源</h1>
        <div class="bg-panel2 border border-edge rounded-xl p-5 flex flex-col gap-4">
          <div class="text-xs text-gray-500">
            全部行情由软件内置接口直连获取，<span class="text-gray-300">不需要安装 Python / baostock</span>。
            数据源切换后对下一次拉取生效；首选源若因限流熔断，会自动回退到次源。
          </div>

          <div v-if="!cfg" class="text-xs text-gray-500">正在读取数据源配置…</div>

          <template v-else>
            <div v-for="cap in LAYER_ORDER" :key="cap" class="border-t border-edge pt-4 first:border-0 first:pt-0">
              <div class="flex items-center justify-between">
                <div class="font-medium">{{ capLabel[cap] }}</div>
                <span
                  class="text-[11px] px-2 py-0.5 rounded-full"
                  :class="layerAvailableCount(cap) > 0 ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'"
                >
                  {{ cap === 'dailyBars' ? '已锁死' : layerAvailableCount(cap) > 0 ? `${layerAvailableCount(cap)} 个可用` : '无可服务源' }}
                </span>
              </div>
              <div class="text-xs text-gray-500 mt-0.5">{{ capHint[cap] }}</div>

              <!-- 日 K：只做只读说明，不给下拉 -->
              <div v-if="cap === 'dailyBars'" class="mt-2 flex items-center gap-2 text-sm text-gray-300">
                <span class="inline-flex items-center gap-1.5 bg-panel border border-edge rounded-lg px-3 py-1.5">
                  <span class="w-1.5 h-1.5 rounded-full" :class="dailyLamp.cls" :title="dailyLamp.text" />
                  {{ providerLabel(cfg.dailyLock.provider) }} · 前复权（qfq）
                </span>
                <span class="text-[11px] text-gray-600">主源固定，不可切换</span>
                <span
                  v-if="dailyLamp.text === '熔断' || dailyLamp.text === '探测中'"
                  class="text-[11px] text-amber-300/90"
                >
                  {{ dailyLamp.text === '熔断' ? '主源已熔断，将自动尝试腾讯→TickFlow 同口径备用链' : '源恢复探测中…' }}
                </span>
              </div>
              <div
                v-if="store.dbStatus.fallbackUsed > 0 || store.dbStatus.fallbackRejected > 0"
                class="mt-1.5 text-[11px] text-amber-300/90"
              >
                最近一次拉取：TickFlow 兜底 {{ store.dbStatus.fallbackUsed }} 只 /
                重叠根对拍拒绝 {{ store.dbStatus.fallbackRejected }} 只
                <span v-if="store.dbStatus.fallbackAt">
                  （{{ new Date(store.dbStatus.fallbackAt).toLocaleString('zh-CN') }}）
                </span>
                —— 仅追加通过同口径对拍的新根，历史不覆盖。
              </div>

              <div v-else class="mt-2 grid gap-2">
                <div
                  v-for="id in cfg.layers.find((l) => l.cap === cap)?.options ?? []"
                  :key="id"
                  class="flex items-center gap-3 bg-panel border border-edge rounded-lg px-3 py-2"
                >
                  <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="lampOf(id).cls" :title="lampOf(id).text" />
                  <span class="text-sm text-gray-200 flex-1">{{ providerLabel(id) }}</span>
                  <span
                    v-if="optionState(cap, id).disabled"
                    class="text-[11px] text-amber-300/80"
                  >{{ optionState(cap, id).note }}</span>
                  <select
                    :value="preferred(cap) === id ? id : ''"
                    :disabled="optionState(cap, id).disabled"
                    class="bg-panel border border-edge rounded px-2 py-1 text-xs text-gray-200 disabled:opacity-40"
                    @change="store.setSourcePreference(cap, ($event.target as HTMLSelectElement).value as ProviderId)"
                  >
                    <option value="">{{ preferred(cap) === id ? '' : '默认（按优先级）' }}</option>
                    <option :value="id">{{ preferred(cap) === id ? '当前使用' : '选它' }}</option>
                  </select>
                </div>
              </div>
            </div>

            <!-- 拉取引擎 -->
            <div class="border-t border-edge pt-4">
              <div class="font-medium">拉取引擎</div>
              <div class="text-xs text-gray-500 mt-0.5">
                Node 内置源（零依赖，默认）；Python / baostock 是旧版遗留的实验路径，仅开发/调试环境可用。
              </div>
              <div class="mt-2 flex items-center gap-2">
                <button
                  v-for="e in (['node', 'python'] as const)"
                  :key="e"
                  @click="store.setPullEngine(e)"
                  :disabled="e === 'python' && !pythonUsable"
                  class="px-3 py-1.5 rounded-lg border text-sm disabled:opacity-40"
                  :class="
                    engine === e
                      ? 'border-accent text-accent'
                      : 'border-edge text-gray-400 hover:text-gray-200'
                  "
                >
                  {{ e === 'node' ? 'Node 内置源（推荐）' : 'Python / baostock（实验）' }}
                </button>
                <span v-if="engine === 'python'" class="text-[11px] text-amber-300/80">
                  需要本机自行安装 Python 与 baostock，普通用户请勿开启
                </span>
              </div>
              <div class="text-[11px] mt-1.5" :class="pythonUsable ? 'text-gray-600' : 'text-amber-300/80'">
                <template v-if="pythonUsable">
                  Python 解释器已检测到，Python 桥脚本在位 → 实验路径可切换（dev 环境）。
                </template>
                <template v-else>
                  当前不可用：{{ cfg?.pythonScriptReady ? '未检测到 Python 解释器' : '安装包未附带 Python 数据桥（v0.9.5 起已移除 extraResources），需在开发者模式下自行放置 python/baostock_fetcher.py' }}。
                </template>
              </div>
            </div>

            <!-- Python 通道配置（实验）：引导用户自带环境，绝不声称已自动下载/配置好 -->
            <div class="border-t border-edge pt-4">
              <div class="font-medium">Python 通道配置（实验）</div>
              <div class="text-xs text-gray-500 mt-0.5 leading-relaxed space-y-1">
                <div>① 打包版默认禁用 Python 引擎：安装包不附带 Python 数据桥，普通用户使用上面的 Node 内置源即可。</div>
                <div>② 开发/调试环境若要启用，需要 <span class="text-gray-300">Python 3.10+</span>，并自行安装 <span class="text-gray-300">pandas</span> 与 <span class="text-gray-300">baostock</span>。</div>
                <div>③ 成交额补全推荐 AKShare，在该解释器环境执行 <code class="text-gray-300">pip install akshare</code>（软件不会用「成交量 × 收盘价」编造成交额）。</div>
                <div>④ 这是实验通道，仅用于本地数据补齐；不接真实资金、不会下单，也不构成投资建议。</div>
              </div>

              <div class="mt-2 flex flex-wrap items-center gap-2">
                <input
                  v-model="pyPathInput"
                  type="text"
                  spellcheck="false"
                  placeholder="Python 解释器路径，例如 C:\Python312\python.exe（留空则自动探测）"
                  class="flex-1 min-w-[220px] bg-panel border border-edge rounded-lg px-3 py-1.5 text-xs text-gray-200 font-mono"
                  @keyup.enter="detectPythonEnv"
                />
                <button
                  @click="detectPythonEnv"
                  :disabled="pyDetecting"
                  class="px-3 py-1.5 rounded-lg border border-accent text-accent text-xs disabled:opacity-50"
                >
                  {{ pyDetecting ? '检测中…' : '检测环境' }}
                </button>
                <button
                  @click="clearPythonPath"
                  :disabled="pyDetecting"
                  class="px-3 py-1.5 rounded-lg border border-edge text-xs text-gray-400 hover:text-gray-200 disabled:opacity-50"
                >
                  清空（恢复自动探测）
                </button>
              </div>

              <div
                v-if="pyDetect"
                class="mt-2 rounded-lg border border-edge bg-panel px-3 py-2 text-[11px] text-gray-400 space-y-1"
              >
                <div>
                  解释器：<code class="text-gray-200 break-all">{{ pyDetect.path ?? '未找到' }}</code>
                  <span v-if="pyDetect.source" class="text-gray-600">（来源：{{ PY_SOURCE_LABEL[pyDetect.source] }}）</span>
                </div>
                <div>Python 版本：<span class="text-gray-200">{{ pyDetect.version ?? '未知' }}</span></div>
                <div class="flex flex-wrap gap-x-4 gap-y-1">
                  <span v-for="m in pyDetect.modules" :key="m.name">
                    {{ m.name }}：<span :class="m.installed ? 'text-emerald-300' : 'text-amber-300'">
                      {{ m.installed ? `已安装${m.version ? ' ' + m.version : ''}` : '未安装' }}
                    </span>
                  </span>
                </div>
                <template v-if="pyDetect.installCommands.length">
                  <div class="text-amber-300/80">缺失依赖，请在该解释器环境执行：</div>
                  <div v-for="cmd in pyDetect.installCommands" :key="cmd" class="font-mono text-gray-200 break-all">{{ cmd }}</div>
                  <div>成交额补全另需：<code class="text-gray-200">pip install akshare</code></div>
                </template>
                <details v-if="pyDetect.errors.length" class="text-gray-600">
                  <summary class="cursor-pointer select-none">探测失败 {{ pyDetect.errors.length }} 项（不静默吞错）</summary>
                  <div v-for="(err, i) in pyDetect.errors" :key="i" class="mt-0.5 font-mono break-all">{{ err }}</div>
                </details>
              </div>

              <div v-if="pyDetectError" class="mt-1 text-[11px] text-red-300">{{ pyDetectError }}</div>
            </div>

            <!-- 诚实缺口：换源后新行没有成交额 -->
            <div class="text-[11px] text-gray-600 leading-relaxed">
              成交额覆盖率：<span class="text-gray-400">{{
                cfg.amountCoverage === null ? '未知' : `${(cfg.amountCoverage * 100).toFixed(2)}%`
              }}</span>
              —— 换源后新增的历史行不含成交额（腾讯 K 线接口不返回该字段），只有最新一根会用快照补齐。
              软件不会用「成交量 × 收盘价」去编造成交额。
              <template v-if="store.sourceError">
                <br /><span class="text-amber-300/80">切换提示：{{ store.sourceError }}</span>
              </template>
            </div>

            <!-- 已知口径偏差：meta.knownAdjustBias 的事实留档，不做实时扫描 -->
            <template v-if="biasList.length">
              <div class="mt-3 rounded border border-amber-500/30 bg-amber-500/5 p-2">
                <div class="text-[11px] text-amber-300/90 font-medium">
                  已知口径偏差 {{ biasList.length }} 条（留档，非实时检测结果）
                </div>
                <ul class="mt-1 space-y-1">
                  <li v-for="(b, i) in biasList" :key="i" class="text-[11px] text-gray-500 leading-relaxed">
                    <span class="text-gray-300">{{ b.code }}</span>
                    <template v-if="b.dates.length">
                      · {{ b.dates.join('、') }}
                    </template>
                    · <span class="text-amber-300/80">{{
                      b.status === 'fixed' ? '已修复' : '有意保留'
                    }}</span>
                    <br />{{ b.detail }}
                  </li>
                </ul>
              </div>
            </template>
          </template>
        </div>

        <p class="text-[11px] text-gray-600 mt-3 leading-relaxed">
          说明：定时调度运行在主进程，应用需保持运行（最小化到托盘亦可）。应用启动时会按已保存配置自动启动定时器。
        </p>
      </template>

      <!-- ===== v0.9.45 财报数据 ===== -->
      <template v-if="tab === 'financial'">
        <h1 class="text-xl font-bold mb-4">财报数据（时点口径）</h1>

        <div class="bg-panel2 border border-edge rounded-xl p-5 flex flex-col gap-4">
          <div class="text-xs text-gray-400 leading-relaxed">
            选股口径里的「<span class="text-gray-200">连亏两年</span>」「<span class="text-gray-200">净资产为负</span>」
            需要财报事实。这里从东财公开接口按<span class="text-gray-200">报告期</span>批量拉取
            （一次拉全市场，不是一只一只查）。
            <br />
            <span class="text-amber-300/90">★ 关键在于「公告日」而不是「报告期」：</span>
            2025 年报通常在 2026-04 才公告，所以在 2026-03 那天你手上只有 2024 年报。
            本软件一律按公告日做时点判定 —— 否则回测会凭空提前几个月知道亏损，方向永远是「少踩雷」。
          </div>

          <div v-if="finCoverage" class="grid grid-cols-4 gap-3">
            <div class="bg-panel border border-edge rounded-lg p-3">
              <div class="text-[11px] text-gray-500">覆盖标的</div>
              <div class="text-sm text-gray-200 mt-1">
                {{ finCoverage.codes }} / {{ finCoverage.universe }}
                <span class="text-xs text-gray-500">（{{ (finCoverage.coverage * 100).toFixed(1) }}%）</span>
              </div>
            </div>
            <div class="bg-panel border border-edge rounded-lg p-3">
              <div class="text-[11px] text-gray-500">财报行数</div>
              <div class="text-sm text-gray-200 mt-1">{{ finCoverage.rows }}</div>
            </div>
            <div class="bg-panel border border-edge rounded-lg p-3">
              <div class="text-[11px] text-gray-500">最新公告日</div>
              <div class="text-sm text-gray-200 mt-1">{{ finCoverage.latestNotice || '—' }}</div>
            </div>
            <div class="bg-panel border border-edge rounded-lg p-3">
              <div class="text-[11px] text-gray-500">最早报告期</div>
              <div class="text-sm text-gray-200 mt-1">{{ finCoverage.earliestReport || '—' }}</div>
            </div>
          </div>

          <div v-if="finCoverage" class="text-[11px] leading-relaxed"
               :class="finCoverage.rows === 0 ? 'text-amber-300/90' : 'text-gray-500'">
            {{ finCoverage.note }}
          </div>

          <div class="text-[11px] text-gray-500">
            本次将拉取的报告期：
            <span class="text-gray-300">{{ finPeriods.length ? finPeriods.join('、') : '—' }}</span>
          </div>

          <div class="flex items-center gap-3">
            <button
              class="px-4 py-2 rounded-lg text-sm bg-accent/20 border border-accent/40 text-accent hover:bg-accent/30 disabled:opacity-50"
              :disabled="finPulling"
              @click="pullFinancial"
            >
              {{ finPulling ? '拉取中…（约 1~3 分钟，请勿关闭）' : '拉取财报（全市场）' }}
            </button>
            <button
              class="px-4 py-2 rounded-lg text-sm border border-edge text-gray-400 hover:text-gray-200"
              :disabled="finPulling"
              @click="clearFinancial"
            >
              清空财报数据
            </button>
            <span v-if="finError" class="text-xs text-rose-400">{{ finError }}</span>
          </div>

          <div v-if="finResult" class="rounded-lg border border-edge bg-panel p-3 text-[11px] leading-relaxed">
            <div class="text-gray-300">{{ finResult.note }}</div>
            <div v-if="finResult.failed.length" class="mt-2 text-amber-300/90">
              失败 {{ finResult.failed.length }} 项：
              <ul class="mt-1 space-y-0.5 list-disc list-inside">
                <li v-for="(f, i) in finResult.failed.slice(0, 8)" :key="i">
                  {{ f.period }} · {{ f.report }} · {{ f.error }}
                </li>
              </ul>
            </div>
          </div>
        </div>

        <p class="text-[11px] text-gray-600 mt-3 leading-relaxed">
          说明：财报是<b>外部事实</b>，不是本机推演。拉取失败不会静默 —— 失败的报告期/分页会逐条列出。
          拉完之后选股结果会变（原本「没数据判不了」的标的现在能判了），这是正常的，不是 bug。
        </p>
      </template>

      <!-- ===== v0.9.63 显示与字号（护眼缩放） ===== -->
      <template v-if="tab === 'display'">
        <h1 class="text-xl font-bold mb-4">显示与字号</h1>

        <div class="bg-panel2 border border-edge rounded-xl p-5 flex flex-col gap-4">
          <div class="text-xs text-gray-400 leading-relaxed">
            主子反馈「整个软件文字太小，影响视力」。这里用<b class="text-gray-200">界面整体缩放</b>一次性放大
            所有文字、表格、图表与 K 线标注 —— 不是逐行改几百处字号（那样必然漏改，也改不到图表里的字）。
            选档后<b class="text-gray-200">立即生效、无需重启</b>，并对主窗口、操作必读、关于窗口全部生效；
            档位会记住，下次打开依旧。
          </div>

          <div v-if="!zoom" class="text-xs text-gray-500">正在读取当前档位…</div>
          <template v-else>
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-for="p in zoom.presets"
                :key="p"
                :disabled="zoomApplying"
                @click="setZoom(p)"
                class="px-4 py-2 rounded-lg border text-sm transition-colors disabled:opacity-50"
                :class="
                  Math.abs(zoom.factor - p) < 1e-6
                    ? 'border-accent/50 bg-accent/15 text-accent font-semibold'
                    : 'border-edge text-gray-300 hover:bg-panel'
                "
              >
                {{ Math.round(p * 100) }}%
                <span v-if="Math.abs(zoom.factor - p) < 1e-6" class="ml-1 text-[11px]">当前</span>
              </button>
              <span v-if="zoomSaved" class="text-xs text-emerald-400 ml-1">已应用</span>
              <span v-if="zoomError" class="text-xs text-rose-400 ml-1">{{ zoomError }}</span>
            </div>

            <div class="text-[11px] text-gray-500 leading-relaxed border-t border-edge pt-3">
              · 出厂默认 {{ Math.round(zoom.defaultFactor * 100) }}%（比原来的 100% 明显放大，护眼）。<br />
              · 放大后逻辑视口会变窄，个别密集表格/看板可能触发响应式重排或需要横向滚动，属预期代价；随时切回 100% 即可复原。<br />
              · 键盘 <b class="text-gray-300">Ctrl + 加号 / 减号 / 0</b> 是 Electron 的单窗口临时缩放，不会被保存，也不改这里的档位。<br />
              · 本设置只影响显示，不改动任何行情、回测或模拟盘数值，<b class="text-gray-300">不构成投资建议</b>。
            </div>
          </template>
        </div>
      </template>
    </div>
  </div>
</template>
