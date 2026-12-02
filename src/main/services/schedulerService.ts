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
} from '../../../src/shared/types/scheduler';
import type { Signal } from '@shared/types/signal';

interface StoreSchema {
  scheduler: SchedulerConfig;
}

const store = new Store<StoreSchema>({ defaults: { scheduler: DEFAULT_SCHEDULER } });

let timer: ReturnType<typeof setInterval> | null = null;

export const schedulerService = {
  /** 读配置一律过 normalizeScheduler：老版本落盘的配置没有 autoFreeze 字段，避免 undefined 混入 UI/IPC */
  getConfig(): SchedulerConfig {
    return normalizeScheduler(store.get('scheduler'));
  },

  setConfig(config: SchedulerConfig): { ok: boolean } {
    const normalized = normalizeScheduler(config);
    store.set('scheduler', normalized);
    log.info('[scheduler] 配置已保存', normalized);
    this.restart();
    return { ok: true };
  },

  /** 应用启动后调用：按配置启动/停止定时轮询 */
  start(): void {
    this.restart();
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
    log.info(`[scheduler] 定时选股已启动：每日 ${cfg.hour}:${String(cfg.minute).padStart(2, '0')}`);
  },

  async tick(): Promise<void> {
    const cfg = this.getConfig();
    const now = new Date();
    if (now.getHours() === cfg.hour && now.getMinutes() === cfg.minute) {
      await this.runAndNotify();
    }
  },

  /** 运行选股并把结果推送到飞书/桌面通知 */
  async runAndNotify(): Promise<string | null> {
    const cfg = this.getConfig();
    // 走主进程统一出口：指纹命中就复用缓存（定时任务与「仪表盘 / 重新选股」拿到的是同一份结果）
    const res = await strategyService.runScreener({}, cfg.topN, { familySplit: false });
    const signals = res.signals;
    if (res.cached) log.info('[scheduler] 复用选股缓存，未重算');
    const summary = this.formatSummary(signals.slice(0, 10));
    log.info(`[scheduler] 选股完成，命中 ${signals.length} 只`);

    // v0.9.29 收盘自动冻结：复用**同一份**真实结果幂等留痕，绝不重跑全市场扫描。
    // 默认关闭；开关开启时才调用。signalJournalService 内部已吞异常，不会拖垮通知 / 飞书主流程。
    if (cfg.autoFreeze) {
      signalJournalService.autoFreezeTick(signals, res.dataDate);
      log.info(`[scheduler] 已按 autoFreeze 开关冻结本次信号（asOf=${res.dataDate ?? '—'}）`);
    }

    /**
     * v0.9.42 动态测试日常化：选股之后立刻跑一遍每日流水线。
     * 顺序不可颠倒 —— 流水线自己会重新以当日 asOf 选股（它需要的是**当日收盘后**的那一份），
     * 但先把信号冻结掉，保证「软件当天真实给出的信号」先落盘，再谈下单。
     * 流水线内部有幂等与新鲜度双闸：今天已经跑过就 skipped，数据陈旧就 blocked，绝不重复下单。
     */
    if (cfg.autoPaper) {
      try {
        const r = await paperDailyService.runOnce({ trigger: 'scheduler' });
        if (cfg.notifyDesktop) paperDailyService.notify(r);
        log.info(
          `[scheduler] 日常化流水线：${r.skipped ? '跳过（当日已跑）' : r.ok ? '完成' : '未跑成'}`,
        );
      } catch (e) {
        // 流水线失败不能拖垮定时选股本身
        log.error('[scheduler] 日常化流水线异常', e);
      }
    }

    /**
     * v0.9.43 顺手把探针缓存焐热。
     * 定时选股跑完后，当日的策略参数与数据版本都已落定 —— 这正是探针输入最"新"的时刻。
     * 用 recheck 是为了让「本次会话早先已经 done」的状态也能被重新评估：
     * 数据版本一变缓存键就变，warm 内部会自己判断该不该真跑，不必在这里重复一遍判据。
     * 延迟 5 秒，避免和刚结束的选股抢 CPU。
     */
    readinessService.warm({ delayMs: 5_000, recheck: true });

    if (cfg.notifyDesktop && typeof Notification !== 'undefined') {
      const top1 = signals[0];
      new Notification({
        title: 'QuantPilot 每日选股完成',
        body: `命中 ${signals.length} 只 · TOP1: ${top1 ? `${top1.name}(${top1.score})` : '无'}`,
      }).show();
    }

    if (cfg.feishuWebhook) {
      try {
        const resp = await fetch(cfg.feishuWebhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msg_type: 'text',
            content: { text: `【QuantPilot 每日选股 · ${new Date().toLocaleDateString()}】\n${summary}` },
          }),
        });
        if (!resp.ok) log.warn('[scheduler] 飞书推送返回', resp.status);
      } catch (e) {
        log.error('[scheduler] 飞书推送失败', e);
      }
    }
    return signals.length ? summary : null;
  },

  formatSummary(signals: Signal[]): string {
    if (signals.length === 0) return '今日无信号';
    return signals
      .map((s, i) => `${i + 1}. ${s.name}(${s.code}) 评分${s.score} ${s.type}`)
      .join('\n');
  },
};
