import { ipcMain, type IpcMainInvokeEvent, BrowserWindow, app, dialog } from 'electron';
import path from 'node:path';
import log from 'electron-log';
import type { IpcRequestMap, IpcResponseMap, IpcChannel } from '@shared/types/ipc';
import { dataService, detectPython } from '../services/dataService';
import { strategyService } from '../services/strategyService';
import { schedulerService } from '../services/schedulerService';
import { sectorService } from '../services/sectorService';
import { rotationService } from '../services/rotationService';
import { billboardService } from '../services/billboardService';
import { resonanceService } from '../services/resonanceService';
import { walkForwardService } from '../services/walkForwardService';
import { paramRobustnessService } from '../services/paramRobustnessService';
import { strategyHealthService } from '../services/strategyHealthService';
import { clearAllSnapshots } from '../services/healthSnapshotStore';
import { signalJournalService } from '../services/signalJournalService';
import { entryCheckService } from '../services/entryCheckService';
import { orderService } from '../services/orderService';
import { readinessService } from '../services/readinessService';
import { paperDailyService } from '../services/paperDailyService';
import { financialService } from '../services/financialService';
import { displayService } from '../services/displayService';
import { computeChipDistribution } from '../../../strategy/chip';
import { analyzeTrend } from '../../../strategy/trend';
import { getAppInfo } from '../appInfo';
import { fitAboutWindow, openAboutWindow } from '../about';
import { openGuideWindow } from '../guide';
import { IPC, IPC_EVENT } from '@shared/constants/channels';

type Handler<C extends IpcChannel> = (
  event: IpcMainInvokeEvent,
  req: IpcRequestMap[C],
) => IpcResponseMap[C] | Promise<IpcResponseMap[C]>;

// 唯一注册入口：所有 handler 集中于此，禁止在别处直接使用 ipcMain.on/handle
const handlers: { [C in IpcChannel]: Handler<C> } = {
  // 拉完数据后选股缓存必须作废：新 K 线进来了，指纹里的 barTo/barCount 变了（双保险：显式失效）
  'data:pullHistory': async (_e, req) => {
    const r = await dataService.pullHistory(req);
    strategyService.invalidateScreenCache('data:pullHistory');
    resonanceService.invalidate();
    walkForwardService.clearCache();
    paramRobustnessService.clearCache();
    return r;
  },
  'data:pullCheckpoint': () => dataService.pullCheckpoint(),
  'data:status': () => dataService.getStatus(),
  'data:detectPython': (_e, req) => detectPython(req?.path),
  [IPC.SET_PYTHON_PATH]: (_e, req) => dataService.setPythonPath(req.path),
  'data:dataHealth': () => dataService.getHealth(),
  'market:list': () => dataService.getMarketList(),
  'limitup:pool': (_e, req) => strategyService.getLimitUpPool(req),
  'sentiment:get': (_e, req) => strategyService.getSentiment(req),
  'strategy:list': () => strategyService.listStrategies(),
  'strategy:configGet': () => strategyService.getConfig(),
  // 改过策略配置/预设 → 选股输入变了，缓存指纹会变；这里顺手显式失效，双保险（保险项 2 是防「改了参数但指纹没变」）
  // v0.9.65：同时清空三个诊断工具的盘上快照。这些结论是「旧参数下」算出来的，
  // 而 dataVersion() 只认行情数据、不认策略配置，不清就会在重启后被当成有效证据恢复。
  'strategy:configSave': (_e, req) => {
    const r = strategyService.saveConfig(req);
    strategyService.invalidateScreenCache('strategy:configSave');
    clearAllSnapshots();
    return r;
  },
  'strategy:applyPreset': (_e, req) => {
    const r = strategyService.applyPreset(req);
    strategyService.invalidateScreenCache('strategy:applyPreset');
    clearAllSnapshots();
    return r;
  },
  'strategy:listPresets': () => strategyService.listPresets(),
  'screener:run': (_e, req) => strategyService.runScreener(req),
  'backtest:run': (_e, req) => strategyService.runBacktest(req),
  // M5：导出最近一次回测为 Excel。主进程弹保存框（路径由用户选），写盘后回路径。
  [IPC.BACKTEST_EXPORT_EXCEL]: async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const suggested = `QuantPilot-回测报告-${new Date().toISOString().slice(0, 10)}.xlsx`;
    const res = win
      ? await dialog.showSaveDialog(win, {
          title: '导出回测报告（Excel）',
          defaultPath: path.join(app.getPath('documents'), suggested),
          filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
        })
      : await dialog.showSaveDialog({ title: '导出回测报告（Excel）', defaultPath: suggested });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true, path: null };
    const r = strategyService.exportBacktestXlsx(res.filePath);
    return { ...r, path: r.ok ? res.filePath : null };
  },
  'stock:detail': (_e, req) => strategyService.getStockDetail(req),
  // v0.9.21 筹码分布：本地 K 线估算，取全量序列（近 500 根足够覆盖筹码换手）
  [IPC.STOCK_CHIP]: (_e, req) => {
    const series = dataService.getSeries(req.code);
    if (!series) return null;
    return computeChipDistribution(series.bars.slice(-500), req.code, req.bins ?? 100);
  },
  // v0.9.21 龙虎榜：东财真实数据，失败时 error 原样回传（不让 UI 误以为没上榜）
  [IPC.BILLBOARD_GET]: (_e, req) => billboardService.get(req.code, req.limit ?? 10, req.date),
  // v0.9.22 多周期趋势评估：本地 K 线算技术状态（非预测），取近 300 根足够覆盖长周期均线
  [IPC.STOCK_TREND]: (_e, req) => {
    const series = dataService.getSeries(req.code);
    if (!series) return null;
    return analyzeTrend(series.bars.slice(-300), req.code);
  },
  // v0.9.23 全市场共振排行：Worker 流式扫描 + 指纹缓存，force=true 强制重扫
  [IPC.RANKING_RESONANCE]: (_e, req) => resonanceService.get(req),
  'scheduler:get': () => schedulerService.getConfig(),
  'scheduler:set': (_e, req) => schedulerService.setConfig(req.config),
  /** v0.9.65 飞书连通性自检：只发一条测试消息，不跑选股、不写台账 */
  [IPC.SCHEDULER_TEST_PUSH]: () => schedulerService.testPush(),
  /** v0.9.65 立即完整跑一次定时链路（选股 + 通知 + 飞书），不必等到触发时刻 */
  [IPC.SCHEDULER_RUN_NOW]: () => schedulerService.runNow(),
  'app:info': () => getAppInfo(),
  // v0.9.52：渲染层按钮 → 主进程弹独立模态关于窗；用 sender 反查主窗作 parent，
  // 保证「确定」只关关于窗，绝不误关主窗（修复 RouterLink 跳转 + window.close() 关主窗的老 bug）。
  [IPC.APP_ABOUT]: (e) => {
    openAboutWindow(BrowserWindow.fromWebContents(e.sender));
  },
  // v0.9.58：操作必读（渲染层入口）→ 主进程弹独立窗口。
  // 同样用 sender 反查主窗作 parent；**不发 APP_NAVIGATE**，主窗当前页面原样保留。
  [IPC.APP_GUIDE]: (e) => {
    openGuideWindow(BrowserWindow.fromWebContents(e.sender));
  },
  // 关于窗把「内容实测高度」报上来，主进程据此把窗口调到刚好放下（去滚动条的正解）。
  // 只认关于窗的 sender，主窗口误调一律忽略（内部已校验 webContents.id）。
  [IPC.FIT_WINDOW]: (e, req) => {
    fitAboutWindow(e.sender.id, req.height);
  },
  // v0.9.63 显示缩放：只读状态 / 设置档位（全窗口即时生效，不涉及任何交易数值）
  [IPC.DISPLAY_GET_ZOOM]: () => displayService.getState(),
  [IPC.DISPLAY_SET_ZOOM]: (_e, req) => displayService.setZoom(req.factor),
  [IPC.SOURCE_CONFIG]: () => dataService.getSourceConfig(),
  // 换数据源/引擎＝换口径（历史 K 线可能整体改写），旧选股结果一定不可信，直接作废
  [IPC.SET_SOURCE_PREFERENCE]: async (_e, req) => {
    const r = await dataService.setSourcePreference(req.cap, req.provider);
    if (r.ok) {
      strategyService.invalidateScreenCache('setSourcePreference');
      resonanceService.invalidate();
    }
    return r;
  },
  [IPC.SET_PULL_ENGINE]: async (_e, req) => {
    const r = await dataService.setEngine(req.engine);
    if (r.ok) {
      strategyService.invalidateScreenCache('setPullEngine');
      resonanceService.invalidate();
    }
    return r;
  },
  // ---- 自选股（M4）----
  [IPC.WATCH_LIST]: () => dataService.listWatchlist(),
  // 改自选 = 改「仅扫自选池」的输入（指纹含自选 code 摘要）→ 显式作废，双保险
  [IPC.WATCH_UPSERT]: (_e, req) => {
    const r = dataService.upsertWatch(req);
    if (r.ok) strategyService.invalidateScreenCache('watch:upsert');
    return r;
  },
  [IPC.WATCH_REMOVE]: (_e, req) => {
    const r = dataService.removeWatch(req.code);
    strategyService.invalidateScreenCache('watch:remove');
    return r;
  },
  [IPC.WATCH_HAS]: (_e, req) => ({ has: dataService.hasWatch(req.code) }),
  // ---- 板块/行业（M2）----
  [IPC.SECTOR_REFRESH]: (_e, req) => sectorService.refresh({ withMembers: req.withMembers ?? true }),
  [IPC.SECTOR_LIST]: (_e, req) => sectorService.list(req.sort ?? 'changePct'),
  [IPC.SECTOR_DETAIL]: (_e, req) => sectorService.detail(req.id),
  [IPC.SECTOR_ROTATION]: (_e, req) =>
    (req.kind === 'theme' ? rotationService.theme : rotationService.industry)({ lookback: req.lookback }),
  [IPC.SECTOR_REFRESH_THEMES]: () => sectorService.refreshThemes(),
  // M5 多策略横向对比 / 参数敏感度
  [IPC.BACKTEST_COMPARE]: (_e, req) => strategyService.compareStrategies(req),
  [IPC.BACKTEST_SENSITIVITY]: (_e, req) => strategyService.scanSensitivity(req),
  // v0.9.25 walk-forward 样本外检验（滚动窗口 + 双基准，非预测）
  [IPC.WALKFORWARD_RUN]: (_e, req) => walkForwardService.run(req),
  // v0.9.26 参数稳健性热力图（双参数网格，识别过拟合，非找最优）
  [IPC.PARAM_ROBUSTNESS_RUN]: (_e, req) => paramRobustnessService.run(req),
  // v0.9.27 策略健康度总览（纯读缓存，毫秒级，不触发重算）
  [IPC.STRATEGY_HEALTH]: () => strategyHealthService.get(),
  // v0.9.28 信号日志与事后复盘（冻结真实记录 / 历史重放 / 复盘 / 二次确认清空）
  [IPC.JOURNAL_SNAPSHOT_LIVE]: (_e, req) => signalJournalService.snapshotLive(req),
  [IPC.JOURNAL_REPLAY]: (_e, req) => signalJournalService.snapshotReplay(req),
  [IPC.JOURNAL_REVIEW]: (_e, req) => signalJournalService.review(req),
  [IPC.JOURNAL_CLEAR]: (_e, req) => signalJournalService.clear(req),
  // v0.9.29 收盘自动冻结状态（只读内存态 + 定时任务配置，非预测）
  [IPC.JOURNAL_AUTO_FREEZE_STATUS]: () =>
    signalJournalService.autoFreezeStatus(schedulerService.getConfig()),
  // v0.9.31 窗口长度敏感度：同一批信号按多个 horizon 各复盘一次（防挑好看的窗口，非推荐）
  // v0.9.33 逐窗口进度：只发给**发起请求的那个 sender**，不广播，避免多窗口串扰；
  // 窗口已关闭则跳过（isDestroyed 检查），事件只带 done/total/horizon、不带任何中间结果。
  [IPC.JOURNAL_WINDOW_SENSITIVITY]: (e, req) =>
    signalJournalService.windowSensitivity(req, (p) => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC_EVENT.JOURNAL_WINDOW_PROGRESS, p);
    }),
  // v0.9.33 一键回补最近 N 个交易日（显式诊断入口；产物恒为 replay，绝不冒充真实推荐）
  [IPC.JOURNAL_BACKFILL_RECENT]: (_e, req) => signalJournalService.backfillRecent(req),
  // v0.9.34 配置快照对比（同一批历史日 × 三组预设配置；Worker-only、纯内存不落库、非配置推荐）
  [IPC.JOURNAL_COMPARE_CONFIGS]: (_e, req) => signalJournalService.compareConfigs(req),
  // v0.9.35 入场前体检 / 历史同类样本对照：均为事后诊断与统计，非买卖建议
  [IPC.ENTRY_CHECK]: (_e, req) => entryCheckService.check(req),
  [IPC.ENTRY_HISTORY]: (_e, req) => entryCheckService.history(req),
  // v0.9.36 体检 / 历史对照本地 CSV 导出：弹保存框后由服务层重算并写盘（自带口径免责、防公式注入）
  [IPC.ENTRY_EXPORT_CSV]: async (_e, req) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const isCheck = req?.kind === 'check';
    const suggested = `QuantPilot-${isCheck ? `入场体检-${req?.code ?? ''}` : `历史对照-${req?.strategyId ?? ''}`}-${new Date().toISOString().slice(0, 10)}.csv`;
    const res = win
      ? await dialog.showSaveDialog(win, {
          title: isCheck ? '导出入场体检（CSV）' : '导出历史同类样本对照（CSV）',
          defaultPath: path.join(app.getPath('documents'), suggested),
          filters: [{ name: 'CSV 文件', extensions: ['csv'] }],
        })
      : await dialog.showSaveDialog({
          title: isCheck ? '导出入场体检（CSV）' : '导出历史同类样本对照（CSV）',
          defaultPath: suggested,
        });
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true, path: null, bytes: 0, rows: 0, error: null };
    }
    return entryCheckService.exportCsv({ ...req, filePath: res.filePath });
  },
  // v0.9.38 决策支持：概率化前瞻（样本外统计）/ 规则化候选清单 / 分组漂移 / 批量体检
  [IPC.DECISION_FORECAST]: (_e, req) => entryCheckService.forecast(req),
  [IPC.DECISION_SCREEN]: (_e, req) => entryCheckService.screen(req),
  [IPC.DECISION_DRIFT]: (_e, req) => entryCheckService.drift(req),
  [IPC.DECISION_BATCH_CHECK]: (_e, req) => entryCheckService.batchCheck(req),
  // v0.9.38 决策支持四类结果导出本地 CSV（弹保存框 → 服务层按同一口径重算写盘，自带免责）
  [IPC.DECISION_EXPORT_CSV]: async (_e, req) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const label: Record<string, string> = {
      'batch-check': '批量体检汇总', candidates: '候选清单', forecast: '概率化前瞻', drift: '分组漂移',
    };
    const suggested = `QuantPilot-${label[req?.kind ?? ''] ?? '决策支持'}-${new Date().toISOString().slice(0, 10)}.csv`;
    const res = win
      ? await dialog.showSaveDialog(win, {
          title: '导出决策支持结果（CSV）',
          defaultPath: path.join(app.getPath('documents'), suggested),
          filters: [{ name: 'CSV 文件', extensions: ['csv'] }],
        })
      : await dialog.showSaveDialog({ title: '导出决策支持结果（CSV）', defaultPath: suggested });
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true, path: null, bytes: 0, rows: 0, error: null };
    }
    return entryCheckService.exportDecisionCsv({ ...req, filePath: res.filePath });
  },
  // v0.9.38 真实扩展数据同步 / 状态（东财真实数据；失败如实回传，绝不伪造）
  [IPC.EXT_SYNC]: (_e, req) => entryCheckService.extSync(req),
  [IPC.EXT_STATUS]: () => entryCheckService.extStatus(),
  // v0.9.39 模拟台账（paper，不连券商）：只有这五个入口能改订单，且每次变更都写事件流水
  [IPC.ORDER_LIST]: () => orderService.list(),
  [IPC.ORDER_CREATE]: (_e, req) => orderService.create(req),
  [IPC.ORDER_ADVANCE]: (_e, req) => orderService.advance(req),
  [IPC.ORDER_DELETE]: (_e, req) => orderService.remove(req.id),
  [IPC.ORDER_RECONCILE]: (_e, req) => orderService.reconcile(req?.remote),
  // v0.9.40 动态测试闭环：账户由台账推导 + 候选一键建单（每笔必过闸门，不假装成交）
  [IPC.ORDER_ACCOUNT]: (_e, req) => orderService.account(req?.initialCapital),
  [IPC.ORDER_PLACE]: (_e, req) => orderService.placeFromSignals(req),
  // v0.9.50 主下单路径接入 RMS/OMS 后：按订单 ID 查完整轨迹 + 两本账对账（只读）
  [IPC.ORDER_ENGINE_TRACE]: (_e, req) => orderService.engineTrace(req?.orderId ?? req?.id ?? 0),
  [IPC.ORDER_ENGINE_RECONCILE]: () => orderService.engineReconcile(),
  // v0.9.40 动态测试就绪自检 R1–R9（只读本机库，不联网不下单）
  [IPC.AUDIT_READINESS]: () => readinessService.check(),
  // v0.9.40 现场探针：跑一次小回测，用真实台账自校验结果满足 R4（不改历史留痕、不写业绩）
  // v0.9.43：三键（参数/数据版本/软件版本）缓存命中即秒出；req.force=true 强制重算
  [IPC.AUDIT_READINESS_PROBE]: (_e, req) => readinessService.probe(req ?? undefined),
  // v0.9.39 计算留痕查询：只读，不改任何状态
  [IPC.AUDIT_RUN_LOGS]: (_e, req) => dataService.runLogs(req?.limit ?? 50, req?.kind),
  // v0.9.42 动态测试日常化：每日收盘 → 结算昨日单 → 评估退出 → 按当日数据选股建单 → 记当日净值
  // ★ 全部 paper：不连券商、不报单；成交由日频限价规则判定（strategy/paperFill.ts）
  [IPC.PAPER_DAILY_STATUS]: () => paperDailyService.status(),
  [IPC.PAPER_DAILY_RUN]: (_e, req) => paperDailyService.runOnce(req ?? undefined),
  [IPC.PAPER_DAILY_BACKFILL]: (_e, req) => paperDailyService.backfill(req ?? undefined),
  [IPC.PAPER_DAILY_PARAMS_SAVE]: (_e, req) => paperDailyService.setParams(req),
  [IPC.PAPER_DAILY_RESET]: (_e, req) => paperDailyService.reset(String(req?.confirm ?? '')),
  // v0.9.45 实盘对账：导入券商成交流水 → 与本地 paper 台账分组比对（只读比对，不改账）
  [IPC.ORDER_IMPORT_BROKER]: (_e, req) => orderService.importBrokerFills(req),
  [IPC.ORDER_RECONCILE_BROKER]: () => orderService.reconcileBroker(),
  [IPC.ORDER_BROKER_FILLS]: () => orderService.brokerFillList(),
  [IPC.ORDER_BROKER_CLEAR]: () => orderService.clearBrokerFills(),
  /**
   * v0.9.45 财报数据拉取。
   * ★ 拉完必须让选股缓存失效：财报进 key（financialVersion），但显式失效更稳 ——
   *   万一 key 里的版本号因为并发写库没更新，旧结果会继续冒充新口径。
   */
  'financial:pull': async (_e, req) => {
    const r = await financialService.pull(req ?? undefined);
    strategyService.invalidateScreenCache('financial:pull');
    return r;
  },
  'financial:status': () => ({
    ...financialService.coverage(),
    periods: financialService.previewPeriods(),
  }),
  'financial:clear': () => {
    const r = financialService.clear();
    strategyService.invalidateScreenCache('financial:clear');
    return r;
  },  // v0.9.31 本地 CSV 导出：照 M5 Excel 先例弹保存框（路径由用户选），仅本地写盘、不联网
  [IPC.JOURNAL_EXPORT_CSV]: async (_e, req) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const suggested = `QuantPilot-信号复盘-${new Date().toISOString().slice(0, 10)}.csv`;
    const res = win
      ? await dialog.showSaveDialog(win, {
          title: '导出信号复盘（CSV）',
          defaultPath: path.join(app.getPath('documents'), suggested),
          filters: [{ name: 'CSV 文件', extensions: ['csv'] }],
        })
      : await dialog.showSaveDialog({ title: '导出信号复盘（CSV）', defaultPath: suggested });
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true, path: null, bytes: 0, rows: 0, error: null };
    }
    return signalJournalService.exportCsv(res.filePath, req);
  },
  // v0.9.32 导出「全部窗口长度敏感度结果」CSV：同样弹保存框，
  // 服务层复用 windowSensitivity（Worker 优先），文件自带完整口径与免责，仅本地写盘、不联网
  [IPC.JOURNAL_EXPORT_WINDOW_CSV]: async (_e, req) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const suggested = `QuantPilot-窗口敏感度-${new Date().toISOString().slice(0, 10)}.csv`;
    const res = win
      ? await dialog.showSaveDialog(win, {
          title: '导出全部窗口长度敏感度（CSV）',
          defaultPath: path.join(app.getPath('documents'), suggested),
          filters: [{ name: 'CSV 文件', extensions: ['csv'] }],
        })
      : await dialog.showSaveDialog({
          title: '导出全部窗口长度敏感度（CSV）',
          defaultPath: suggested,
        });
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true, path: null, bytes: 0, rows: 0, error: null };
    }
    return signalJournalService.exportWindowCsv(res.filePath, req);
  },
};

export function registerIpcHandlers(): void {
  (Object.keys(handlers) as IpcChannel[]).forEach((channel) => {
    ipcMain.handle(channel, async (event, req) => {
      try {
        return await (handlers[channel] as Handler<IpcChannel>)(event, req as never);
      } catch (err) {
        // 统一错误出口：渲染进程拿不到原因时会「点了没反应」，必须先让主进程留下痕迹
        log.error(`[ipc:${channel}] handler 执行失败`, err);
        throw err;
      }
    });
  });
}
