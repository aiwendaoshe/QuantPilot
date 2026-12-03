import Store from 'electron-store';
import { Notification } from 'electron';
import log from 'electron-log';
import { strategyService } from './strategyService';
import { signalJournalService } from './signalJournalService';
import { paperDailyService } from './paperDailyService';
import { readinessService } from './readinessService';
import {
  DEFAULT_SCHEDULER,
  normalizeScheduler,
  type SchedulerConfig,
  type FeishuPushResult,
  type SchedulerRunNowResult,
} from '../../../src/shared/types/scheduler';
// v0.9.71：推送文案与仪表盘共振池同源；抽成纯函数便于专项验证全中文与风控一致性
import { formatPushReport, safeResonanceOf } from './pushReport';

interface StoreSchema {
  scheduler: SchedulerConfig;
}
/** v0.9.65：独立状态文件。与 displayService 共用 config.json 会互相写回覆盖 */
interface StateSchema {
  /** 最近一次「每日任务」已跑日期（YYYY-MM-DD），当日幂等 */
  lastRunDate: string;
  lastPush: FeishuPushResult | null;
}

const store = new Store<StoreSchema>({ defaults: { scheduler: DEFAULT_SCHEDULER } });
const state = new Store<StateSchema>({
  name: 'scheduler-state',
  defaults: { lastRunDate: '', lastPush: null },
});

let timer: ReturnType<typeof setInterval> | null = null;

const pad2 = (n: number): string => String(n).padStart(2, '0');
function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * v0.9.65 飞书自定义机器人推送。
 *
 * ★ 关键修复：飞书**业务失败也返回 HTTP 200**（body.code != 0，例如关键词/签名/IP 白名单不通过）。
 *   旧代码只判 resp.ok，把这类失败静默当成功，日志里什么都看不到。这里必须解析 body.code。
 * ★ 成功/失败/异常都明确留痕，并把结构化结果交 UI 展示，绝不静默吞掉。
 */
async function postFeishu(webhook: string, text: string): Promise<FeishuPushResult> {
  try {
    const resp = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    });
    // ★ 显式类型别名：不能写 `as typeof body` —— 此处 body 被控制流窄化成 null，
    //   typeof body 会退化成 null，后续访问 body.code 直接被 TS 判成 never。
    type FeishuBody = { code?: number; msg?: string; StatusMessage?: string };
    let body: FeishuBody | null = null;
    try {
      body = (await resp.json()) as FeishuBody;
    } catch {
      // 非 JSON 响应：只能靠 HTTP 状态判定，如实记录
    }
    const code = body && typeof body.code === 'number' ? body.code : null;
    const msg = body?.msg ?? body?.StatusMessage ?? null;
    const ok = resp.ok && (code === null || code === 0);
    const result: FeishuPushResult = {
      ok,
      httpStatus: resp.status,
      code,
      msg,
      error: ok ? null : (msg ?? (code !== null ? `飞书业务码 ${code}` : `HTTP ${resp.status}`)),
    };
    if (ok) log.info(`[scheduler] 飞书推送成功 http=${resp.status} code=${code ?? '—'} msg=${msg ?? '—'}`);
    else log.warn(`[scheduler] 飞书推送失败 http=${resp.status} code=${code ?? '—'} msg=${msg ?? '—'}`);
    return result;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log.error('[scheduler] 飞书推送异常', error);
    return { ok: false, httpStatus: null, code: null, msg: null, error };
  }
}

export const schedulerService = {
  /** 读配置一律过 normalizeScheduler：老版本落盘的配置没有自动字段，避免 undefined 混入 UI/IPC */
  getConfig(): SchedulerConfig {
    return normalizeScheduler(store.get('scheduler'));
  },

  setConfig(config: SchedulerConfig): { ok: boolean } {
    const normalized = normalizeScheduler(config);
    store.set('scheduler', normalized);
    log.info('[scheduler] 配置已保存', normalized);
    this.restart();
    // v0.9.65：保存即检查一次。旧版只重启定时器、不立即 tick，
    // 用户「启用并保存」后若当天已过点，要干等下一分钟才可能触发，体验上像没生效。
    // tick 自带当日幂等（lastRunDate），不会因反复保存而重复推送。
    void this.tick();
    return { ok: true };
  },

  /** 应用启动后调用：按配置启动/停止定时轮询，并立刻检查一次当天是否该补跑 */
  start(): void {
    this.restart();
    void this.tick();
  },

  restart(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      log.info('[scheduler] 定时选股已禁用');
      return;
    }
    // 每分钟检查一次是否到达触发时刻
    timer = setInterval(() => void this.tick(), 60_000);
    log.info(`[scheduler] 定时选股已启动：每日 ${cfg.hour}:${pad2(cfg.minute)}（支持过点补跑）`);
  },

  /**
   * v0.9.65：把「只在恰好那一分钟」改成「准点 或 当天已过点且尚未跑过」。
   * 旧口径下只要 15:30 那一分钟软件没开着，当天就永远不触发、也永不补跑 ——
   * 日志里于是只有「已启动」没有「选股完成」，用户看到的就是「开了却不推送」。
   * 先落 lastRunDate 再跑：当天幂等，推送失败也不重复刷屏。
   */
  async tick(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;
    const now = new Date();
    const today = localDay(now);
    if (state.get('lastRunDate') === today) return;

    const onMinute = now.getHours() === cfg.hour && now.getMinutes() === cfg.minute;
    const pastTarget = now.getHours() * 60 + now.getMinutes() > cfg.hour * 60 + cfg.minute;
    if (!onMinute && !pastTarget) return;

    state.set('lastRunDate', today);
    log.info(
      `[scheduler] 触发每日选股（${onMinute ? '准点' : '过点补跑'}） ${today} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    );
    try {
      await this.runAndNotify();
    } catch (e) {
      // ★ 选股/流水线**异常**时撤销当日幂等位，允许下一分钟重试；否则一次意外就让
      //   当天再也不跑，用户看到的又是「开了却不推送」。
      //   注意：飞书推送失败不会抛（postFeishu 返回结构化失败结果），因此不会在这里
      //   被当作异常重试，避免关键词/白名单配错时反复刷屏。
      state.set('lastRunDate', '');
      log.error('[scheduler] 定时选股异常（已撤销当日幂等位，下一分钟可重试）', e);
    }
  },

  /** 运行选股并把结果推送到飞书/桌面通知 */
  async runAndNotify(): Promise<string | null> {
    const cfg = this.getConfig();
    // 走主进程统一出口：指纹命中就复用缓存（定时任务与「仪表盘 / 重新选股」拿到的是同一份结果）
    const res = await strategyService.runScreener({}, cfg.topN, { familySplit: false });
    const signals = res.signals;
    if (res.cached) log.info('[scheduler] 复用选股缓存，未重算');
    /**
     * v0.9.71：推送与仪表盘用同一份共振池 + 同一套 v0.9.70 风控字段。
     * ★ flat 口径的 `signals` 仍原样交给冻结/纸面流水线，资金路径零改动；
     *   只是结果里带的共振/风控信息现在被推送真正用上（能力必须被用上）。
     */
    const safeHits = safeResonanceOf(res.resonance);
    const summary = formatPushReport(res, new Date());
    log.info(
      `[scheduler] 选股完成，单榜命中 ${signals.length} 只`
      + `· 共振 ${res.resonance?.length ?? 0} 条 · 安全共振 ${safeHits.length} 只`,
    );

    // v0.9.29 收盘自动冻结：复用**同一份**真实结果幂等留痕，绝不重跑全市场扫描。
    if (cfg.autoFreeze) {
      signalJournalService.autoFreezeTick(signals, res.dataDate);
      log.info(`[scheduler] 已按 autoFreeze 开关冻结本次信号（asOf=${res.dataDate ?? '—'}）`);
    }

    /**
     * v0.9.42 动态测试日常化：选股之后立刻跑一遍每日流水线。
     * 流水线内部有幂等与新鲜度双闸：今天已经跑过就 skipped，数据陈旧就 blocked。
     */
    if (cfg.autoPaper) {
      try {
        const r = await paperDailyService.runOnce({ trigger: 'scheduler' });
        if (cfg.notifyDesktop) paperDailyService.notify(r);
        log.info(
          `[scheduler] 日常化流水线：${r.skipped ? '跳过（当日已跑）' : r.ok ? '完成' : '未跑成'}`,
        );
      } catch (e) {
        log.error('[scheduler] 日常化流水线异常', e);
      }
    }

    /** v0.9.43 顺手把探针缓存焐热（延迟 5 秒，避免和刚结束的选股抢 CPU） */
    readinessService.warm({ delayMs: 5_000, recheck: true });

    if (cfg.notifyDesktop && typeof Notification !== 'undefined') {
      new Notification({
        title: '每日选股完成',
        body: safeHits.length
          ? `安全共振 ${safeHits.length} 只 · 首只：${safeHits[0]!.name}`
          : '今日无安全共振标的，建议空仓观望',
      }).show();
    }

    let push: FeishuPushResult | null = null;
    if (cfg.feishuWebhook) {
      push = await postFeishu(cfg.feishuWebhook, summary);
    } else {
      log.info('[scheduler] 未配置飞书 Webhook，跳过推送');
    }
    state.set('lastPush', push);
    return signals.length ? summary : null;
  },

  /** v0.9.65：只发一条测试消息，不跑选股。用于把「Webhook 不可用」和「软件没触发」分开 */
  async testPush(): Promise<FeishuPushResult> {
    const cfg = this.getConfig();
    if (!cfg.feishuWebhook) {
      return {
        ok: false,
        httpStatus: null,
        code: null,
        msg: null,
        error: '未填写飞书 Webhook 地址（请先填好并点保存设置）',
      };
    }
    const r = await postFeishu(
      cfg.feishuWebhook,
      `【QuantPilot（量化选股工具）推送测试】${new Date().toLocaleString('zh-CN')} · 收到此消息说明网络钩子与软件链路均正常。`,
    );
    state.set('lastPush', r);
    return r;
  },

  /** v0.9.65：立即完整跑一次（选股 + 通知 + 飞书），验证定时链路而不必等到 15:30 */
  async runNow(): Promise<SchedulerRunNowResult> {
    try {
      const summary = await this.runAndNotify();
      return { ok: true, summary, push: state.get('lastPush') };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      log.error('[scheduler] 立即运行失败', error);
      return { ok: false, summary: null, push: null, error };
    }
  },
};
