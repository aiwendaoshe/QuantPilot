/** 定时任务配置（每日收盘后自动选股 → 桌面通知 / 飞书推送 / 自动冻结信号日志） */
export interface SchedulerConfig {
  enabled: boolean; // 是否启用定时选股
  hour: number; // 触发小时（24h，默认 15）
  minute: number; // 触发分钟（默认 30，收盘后）
  feishuWebhook: string; // 飞书自定义机器人 webhook（空则不推送）
  notifyDesktop: boolean; // 是否弹桌面通知
  topN: number; // 选股 TOP N
  /**
   * v0.9.29：收盘定时选股完成后，把同一份真实结果幂等冻结为 live 信号日志。
   * 默认关闭 —— 是否让软件每天自动留痕，必须由用户显式知情开启。
   */
  autoFreeze: boolean;
  /**
   * v0.9.42：收盘定时选股之后，自动跑一遍「动态测试日常化」流水线
   * （结算昨日挂单 → 评估持仓退出 → 按当日数据选股建 paper 单 → 记当日净值）。
   * 默认关闭。开启即意味着软件每天自动往模拟台账写单 —— 必须由用户显式知情开启。
   */
  autoPaper: boolean;
}

/**
 * v0.9.65：飞书推送结果。
 * ★ 飞书业务失败（关键词/签名/IP 白名单）也返回 HTTP 200，只是 body.code != 0，
 *   所以必须同时带回 httpStatus 与 code，否则「不推送」永远查不出来。
 */
export interface FeishuPushResult {
  ok: boolean;
  httpStatus: number | null;
  code: number | null;
  msg: string | null;
  error: string | null;
}

/** v0.9.65：立即完整运行一次（选股 + 通知 + 飞书）的结果 */
export interface SchedulerRunNowResult {
  ok: boolean;
  summary: string | null;
  push: FeishuPushResult | null;
  error?: string;
}

export const DEFAULT_SCHEDULER: SchedulerConfig = {
  enabled: false,
  hour: 15,
  minute: 30,
  feishuWebhook: '',
  notifyDesktop: true,
  topN: 20,
  autoFreeze: false,
  autoPaper: false,
};

/**
 * 归一化定时任务配置：老版本 electron-store 里已落盘的配置没有 autoFreeze 字段，
 * 直接读会是 undefined。这里补齐所有缺省项，避免 `undefined` 悄悄混进 IPC 与 UI。
 */
export function normalizeScheduler(input: Partial<SchedulerConfig> | null | undefined): SchedulerConfig {
  const d = DEFAULT_SCHEDULER;
  const x = input ?? {};
  return {
    enabled: typeof x.enabled === 'boolean' ? x.enabled : d.enabled,
    hour: Number.isFinite(x.hour) ? Number(x.hour) : d.hour,
    minute: Number.isFinite(x.minute) ? Number(x.minute) : d.minute,
    feishuWebhook: typeof x.feishuWebhook === 'string' ? x.feishuWebhook : d.feishuWebhook,
    notifyDesktop: typeof x.notifyDesktop === 'boolean' ? x.notifyDesktop : d.notifyDesktop,
    topN: Number.isFinite(x.topN) ? Number(x.topN) : d.topN,
    autoFreeze: typeof x.autoFreeze === 'boolean' ? x.autoFreeze : d.autoFreeze,
    autoPaper: typeof x.autoPaper === 'boolean' ? x.autoPaper : d.autoPaper,
  };
}
