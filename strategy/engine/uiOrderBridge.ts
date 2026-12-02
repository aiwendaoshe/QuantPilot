import type { PaperAccountView, OrderEventType, OrderSide } from '../../src/shared/types/order';
import type { RiskLimits } from '../../src/shared/riskGate';
import type { OrderDraft, PortfolioState, RiskVerdict } from './types';
import { RiskManager, type RiskConfig } from './RiskManager';
import type { AuditLog } from './AuditLog';

/**
 * UI 主下单路径 → 新引擎层桥接（v0.9.50）
 *
 * ★ 定位：把 v0.9.49 建好的 RMS / OMS 接到 `orderService.create/advance` 这条
 *   真实主下单路径上。本文件**只做纯数据转换**，不 import Electron、不查库、不写文件，
 *   因此能在 Node 冒烟测试里直接断言；真正的 IO 全部留在 orderService 薄适配层。
 *
 * ★ 三条硬约束（违反任何一条都会让「接入」变成假绿）：
 *   ① **不放宽既有上限**：UI 默认单票 10% / 总仓位 60%，config/risk.yaml 是 30% / 90%。
 *      切到 YAML 时取「两者更严」，绝不因为读了新配置就静默放大敞口；
 *   ② **不假装算过**：手工建单没有日内权益 / 峰值权益快照 → dayStartEquity / peakEquity = 0，
 *      熔断与最大回撤清仓规则自然跳过，审计里如实写明，不编一个权益出来；
 *   ③ **口径唯一**：账户视图仍由 orderMachine.buildPaperAccount 推导，这里只做字段映射，
 *      不重写持仓 / 净值算法（改了就等于换了一套账）。
 *
 * ⚠️ 全程 paper / 仿真：不连券商、不报单、不动真实资金。
 */

export interface UiBridgeContext {
  /** UI 已 sanitize 的风控上限（放行的上限，不得被 YAML 放宽） */
  limits: RiskLimits;
  capital: number;
  maxVolumePct: number;
  priceByCode: Record<string, number>;
  volumeByCode: Record<string, number>;
  /** 0 = 无快照，熔断不判定（不是「没触发」） */
  dayStartEquity: number;
  /** 0 = 无快照，最大回撤清仓不判定 */
  peakEquity: number;
  lotSize: number;
}

/** 由 buildPaperAccount 的视图映射成一致性层的组合状态；字段一一对应，不重算账 */
export function portfolioStateFromAccount(acc: PaperAccountView, ctx: UiBridgeContext): PortfolioState {
  return {
    equity: Number(acc.equity) || 0,
    cash: Number(acc.cash) || 0,
    positionValue: Number(acc.positionValue) || 0,
    positionCount: acc.positions.length,
    dayStartEquity: Number(ctx.dayStartEquity) || 0,
    peakEquity: Number(ctx.peakEquity) || 0,
    initialCapital: Number(ctx.capital) > 0 ? Number(ctx.capital) : (Number(acc.initialCapital) || 0),
    priceByCode: ctx.priceByCode,
    volumeByCode: ctx.volumeByCode,
    maxVolumePct: Number(ctx.maxVolumePct) || 0,
    positionPct: ctx.limits.maxSinglePct,
    selectionMode: 'topN',
    lotSize: ctx.lotSize,
  };
}

/**
 * 用「YAML 参数 ∩ UI 上限」构造生产路径的 RiskManager。
 *
 * maxSinglePct / maxTotalPct / maxPositions / maxDailyLossPct 都是「越严越小」的上限：
 * 取 min，保证切到 YAML 后不会把 UI 原本的 10% 悄悄放宽到 30%。
 * 熔断 0 有特殊语义（关闭）：只有 UI 显式给 0 时才沿用 YAML，否则取更严者。
 */
export function riskManagerForUi(
  yaml: RiskManager,
  audit: AuditLog | undefined,
  limits: RiskLimits,
  path = 'UI_ORDER_CREATE',
): RiskManager {
  const base: RiskConfig = yaml.config;
  const dailyFromUi = Number(limits.maxDailyLossPct);
  const daily = dailyFromUi > 0
    ? Math.min(base.maxDailyLossPct > 0 ? base.maxDailyLossPct : dailyFromUi, dailyFromUi)
    : base.maxDailyLossPct;
  const effective: Partial<RiskConfig> = {
    ...base,
    maxSinglePct: Math.min(base.maxSinglePct, Number(limits.maxSinglePct) || base.maxSinglePct),
    maxTotalPct: Math.min(base.maxTotalPct, Number(limits.maxTotalPct) || base.maxTotalPct),
    maxPositions: Math.min(base.maxPositions, Number(limits.maxPositions) || base.maxPositions),
    maxDailyLossPct: daily,
  };
  const rm = new RiskManager(effective, audit, {
    source: yaml.source,
    configPath: yaml.configPath,
    loadError: yaml.loadError,
  });
  // 把「取严」这件事本身写进审计：外部审计者要能看出实际生效口径来自哪里。
  audit?.append({
    component: 'ENGINE',
    kind: 'ui.risk.effective-limits',
    decision: 'INFO',
    reason: `${path} 按「YAML 参数 ∩ 调用方上限」取严，未因加载 YAML 放宽既有上限`,
    summary: { path, yaml: base, ui: limits, effective: rm.config },
  });
  return rm;
}

/** 把 create() 的账面参数包成标准订单意图；score=0 表示 UI 路径不经策略评分 */
export function orderDraftFromUi(input: {
  code: string;
  name: string;
  side: OrderSide;
  qty: number;
  refPrice: number;
  signalDate: string;
  verdict: RiskVerdict;
  stopLossPct: number;
}): OrderDraft {
  return {
    code: input.code,
    name: input.name,
    side: input.side,
    qty: input.qty,
    requestedQty: input.qty,
    refPrice: input.refPrice,
    signalDate: input.signalDate,
    score: 0,
    verdict: input.verdict,
    stopLossPct: input.stopLossPct,
  };
}

export type OmsAction = 'fill' | 'partialFill' | 'cancel' | 'reject';

/** DB 事件类型 → OMS 动作；submit/accept 在 create 内由 submit() 一次产生，不在这里重复 */
export function omsActionOf(type: OrderEventType): OmsAction | null {
  switch (type) {
    case 'fill': return 'fill';
    case 'partialFill': return 'partialFill';
    case 'cancel': return 'cancel';
    case 'reject': return 'reject';
    default: return null;
  }
}
