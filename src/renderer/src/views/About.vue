<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, version as vueVersion } from 'vue';
import type { AppInfo } from '@shared/types/ipc';
// 二维码由 Vite 处理成带 hash 的产物 URL（base 是 './'，file:// 下也能正确解析）
import qrUrl from '../assets/aiwendao-qr.jpg';

const info = ref<AppInfo | null>(null);
const err = ref('');
const year = new Date().getFullYear();
/** 根节点 ref：它的 scrollHeight 就是「本页内容真实需要的高度」 */
const rootEl = ref<HTMLElement | null>(null);

/**
 * 版本行：对齐参考图的「版本 / Electron / Chrome / Node.js」四行，
 * 外加本项目的 Vue（渲染层框架，主进程 process.versions 里没有，从 vue 包直接读）。
 */
const rows = computed(() => [
  { label: '版本:', value: info.value?.version ?? '…' },
  { label: 'Electron:', value: info.value?.electron ?? '—' },
  { label: 'Chrome:', value: info.value?.chrome ?? '—' },
  { label: 'Node.js:', value: info.value?.node ?? '—' },
  { label: 'Vue:', value: vueVersion },
]);

/**
 * v0.9.52：本页只存在于独立模态关于窗里，window.close() 关的是关于窗本身，
 * 不再是「主窗跳 /about 路由后把主窗关掉」（那是老 bug 的根因）。
 */
function close(): void {
  window.close();
}

function onKey(e: KeyboardEvent): void {
  // 模态对话框：Esc / Enter 均可关（本页无输入控件，Enter 不会误触）
  if (e.key === 'Escape' || e.key === 'Enter') close();
}

let ro: ResizeObserver | null = null;
let rafId = 0;

/**
 * 把「内容真实高度」上报给主进程，由它 setContentSize 把窗口调到刚好放下。
 * 硬编码高度在换字体/DPI 时一定会溢出或留白，所以高度必须实测回传。
 */
function reportHeight(): void {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    const el = rootEl.value;
    if (!el) return;
    const h = el.scrollHeight;
    if (h > 0) void window.quantApi.fitWindowHeight(h);
  });
}

onMounted(async () => {
  window.addEventListener('keydown', onKey);

  await nextTick();
  reportHeight();

  if (rootEl.value && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => reportHeight());
    ro.observe(rootEl.value);
  }

  try {
    info.value = await window.quantApi.getAppInfo();
  } catch (e) {
    err.value = e instanceof Error ? e.message : String(e);
  }

  await nextTick();
  reportHeight();
  void document.fonts?.ready.then(reportHeight);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKey);
  ro?.disconnect();
  ro = null;
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<template>
  <!--
    v0.9.52：仿 Windows 原生「关于」对话框风格（白底 + 蓝色 i 图标 + 蓝色标题 + 版本行 +
    右下确定按钮），在此基础上加公众号二维码与免责声明全文。
    根节点刻意不写 h-full：scrollHeight 必须是内容实需，主进程据此 setContentSize。
  -->
  <div
    ref="rootEl"
    data-about-root
    class="about-native"
    style="background: #fff; color: #1b1b1b"
  >
    <div class="about-body">
      <div class="about-head">
        <!-- 蓝色圆形 i 图标（仿图2） -->
        <span class="about-info-icon" aria-hidden="true">i</span>

        <div class="about-head-main">
          <div style="color: #0067c0; font-size: 18px; font-weight: 700; line-height: 1.25">QuantPilot</div>
          <p style="margin: 2px 0 0; color: #6b7280; font-size: 11px">A 股短线选股引擎 · 本地离线计算 · 非投资建议</p>

          <!-- 版本行：label 定宽对齐，值超出不换行截断 -->
          <dl class="about-rows">
            <template v-for="r in rows" :key="r.label">
              <dt>{{ r.label }}</dt>
              <dd>{{ r.value }}</dd>
            </template>
          </dl>
        </div>

        <!-- 右上角：公众号二维码（主子指定，原生对话框基础上新增） -->
        <figure class="about-qr">
          <img
            :src="qrUrl"
            alt="AI问道社 公众号二维码"
            width="82"
            height="82"
            draggable="false"
          />
          <figcaption>AI问道社</figcaption>
        </figure>
      </div>

      <!-- 免责声明（主子硬要求：务必保留全文；原生对话框基础上新增） -->
      <div class="about-disclaimer">
        <div class="about-disclaimer-title">免责声明</div>
        <p>
          本软件为个人技术演示与量化研究工具，所有选股信号、评分与回测结果均由本地算法生成，
          <b>不构成任何投资建议或买卖要约</b>。股市有风险，据此操作，风险自担。
        </p>
      </div>

      <p v-if="err" class="about-err">读取应用信息失败：{{ err }}</p>
    </div>

    <!-- 底栏：左版权 + 右「确定」（仿原生按钮：浅灰底、细边框、蓝色聚焦环） -->
    <div class="about-footer">
      <span class="about-copyright">© {{ year }} AI问道社</span>
      <button type="button" class="about-ok" autofocus @click="close">确定</button>
    </div>
  </div>
</template>

<style scoped>
.about-native {
  box-sizing: border-box;
  font-family: 'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif;
  font-size: 12px;
  max-height: 100vh;
  overflow-y: auto;
}
.about-body {
  padding: 16px 18px 12px;
}
.about-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.about-info-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  margin-top: 1px;
  border-radius: 50%;
  background: #0067c0;
  color: #fff;
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 22px;
  font-style: italic;
  font-weight: 700;
  line-height: 1;
}
.about-head-main {
  min-width: 0;
  flex: 1 1 auto;
}
.about-rows {
  display: grid;
  grid-template-columns: 62px 1fr;
  gap: 2px 8px;
  margin: 9px 0 0;
  font-size: 11px;
  line-height: 1.45;
}
.about-rows dt {
  color: #4b5563;
}
.about-rows dd {
  margin: 0;
  color: #1b1b1b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.about-qr {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  margin: 0;
}
.about-qr img {
  width: 82px;
  height: 82px;
  display: block;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  background: #fff;
}
.about-qr figcaption {
  margin-top: 3px;
  color: #6b7280;
  font-size: 10px;
  line-height: 1;
}
.about-disclaimer {
  margin-top: 12px;
  padding: 8px 10px;
  border: 1px solid #fcd34d;
  border-radius: 5px;
  background: #fffbeb;
}
.about-disclaimer-title {
  color: #92400e;
  font-size: 11px;
  font-weight: 700;
}
.about-disclaimer p {
  margin: 3px 0 0;
  color: #4b5563;
  font-size: 11px;
  line-height: 1.65;
}
.about-disclaimer b {
  color: #1b1b1b;
}
.about-err {
  margin: 8px 0 0;
  color: #dc2626;
  font-size: 11px;
}
.about-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 18px 10px;
  border-top: 1px solid #e5e7eb;
}
.about-copyright {
  color: #9ca3af;
  font-size: 11px;
}
.about-ok {
  min-width: 78px;
  padding: 4px 14px;
  border: 1px solid #7a7a7a;
  border-radius: 2px;
  background: linear-gradient(#fff, #f0f0f0);
  color: #1b1b1b;
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  outline: none;
}
.about-ok:hover {
  background: linear-gradient(#f8f8f8, #e6e6e6);
  border-color: #0067c0;
}
.about-ok:focus {
  outline: 2px solid #0067c0;
  outline-offset: 1px;
}
</style>
