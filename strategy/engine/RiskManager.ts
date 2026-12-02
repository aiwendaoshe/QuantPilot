import { gateBuy, type RiskLimits } from '../../src/shared/riskGate';
import type { RiskCheckInput, RiskVerdict, RiskManagerLike, PortfolioState } from './types';
import { AuditLog } from './AuditLog';
import { loadYamlFile, safeNum, safeInt } from './yaml';

/**
 * 前置风控闸门（RMS）—— 实现 1
 *
 * ★ 定位：**订单发送函数被调用之前**执行的独立闸门。任何不通过的订单被拒绝并记录原因。
 *   它不是策略、不预测涨跌、不替人决定风险偏好；只回答「按你设的上限，这笔还能不能发」。
 *
 * ★ 复用而非重写：核心预算除法沿用项目已有的纯函数 `riskGate.gateBuy`
 *   （单票 / 总仓位 / 持仓数 / 单日亏损熔断 / 成交量容量），本类补上三件事：
 *     ① 类化 —— 订单发送前的唯一入口 `check()`；
 *     ② 新增第 4 条规则「最大回撤清仓阈值」（v0.9.49 新增，riskGate 原先没有）；
 *     ③ 参数从独立 YAML 加载 + 所有决策写独立审计日志。
 *
 * ★ 四条必配规则（YAML 可配，缺省值见 DEFAULT_RISK_CONFIG）：
 *   ① maxSinglePct            单票最大仓位占比（参考默认 30%）
 *   ② maxTotalPct             总仓位上限
 *   ③ maxDailyLossPct         单日最大亏损熔断（触发后当日禁止新开仓）
 *   ④ maxDrawdownLiquidatePct 最大回撤清仓阈值（参考默认 15%）
 *   附：maxPositions 持仓笔数、stopLossPct 单笔止损 5%、maxVolumePct 容量约束。
 *
 * ⚠️ 本层全程 paper / 仿真：不连券商、不发真实委托、不动真实资金。
 */

export interface RiskConfig {
  version: string;
  maxSinglePct: number;
  maxTotalPct: number;
  maxPositions: number;
  maxDailyLossPct: number;
  maxDrawdownLiquidatePct: number;
  stopLossPct: number;
  maxVolumePct: number;
  lotSize: number;
}

/** 参考默认值 [reference:26]：单票 ≤30%、回撤 >15% 清仓、单笔止损 5% */
export const DEFAULT_RISK_CONFIG: RiskConfig = {
  version: '1.0',
  maxSinglePct: 0.30,
  maxTotalPct: 0.90,
  maxPositions: 8,
  maxDailyLossPct: 0.03,
  maxDrawdownLiquidatePct: 0.15,
  stopLossPct: 0.05,
  maxVolumePct: 0.05,
  lotSize: 100,
};

export interface DrawdownVerdict {
  liquidate: boolean;
  dailyHalt: boolean;
  drawdown: number;
  dayLoss: number;
  reason: string;
}

function mergeRiskConfig(raw: unknown, base: RiskConfig): RiskConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    version: String(o.version ?? base.version),
    maxSinglePct: safeNum(o.maxSinglePct, base.maxSinglePct),
    maxTotalPct: safeNum(o.maxTotalPct, base.maxTotalPct),
    maxPositions: safeInt(o.maxPositions, base.maxPositions, 1, 1000),
    maxDailyLossPct: safeNum(o.maxDailyLossPct, base.maxDailyLossPct, 0, 0.5),
    maxDrawdownLiquidatePct: safeNum(o.maxDrawdownLiquidatePct, base.maxDrawdownLiquidatePct, 0, 0.9),
    stopLossPct: safeNum(o.stopLossPct, base.stopLossPct, 0, 0.9),
    maxVolumePct: safeNum(o.maxVolumePct, base.maxVolumePct, 0, 1),
    lotSize: safeInt(o.lotSize, base.lotSize, 1, 100000),
  };
}

export class RiskManager implements RiskManagerLike {
  readonly config: RiskConfig;
  readonly source: 'file' | 'default' | 'legacy-limits' | 'inline';
  readonly configPath: string;
  readonly loadError?: string;
  private readonly audit: AuditLog;

  /** 单笔止损比例（signals_to_orders 通过窄接口读取，随订单意图传给执行适配器） */
  get stopLossPct(): number {
    return this.config.stopLossPct;
  }

  constructor(
    config: Partial<RiskConfig>,
    audit?: AuditLog,
    meta: { source?: RiskManager['source']; configPath?: string; loadError?: string } = {},
  ) {
    this.config = mergeRiskConfig(config, DEFAULT_RISK_CONFIG);
    this.source = meta.source ?? 'inline';
    this.configPath = meta.configPath ?? '';
    this.loadError = meta.loadError;
    // 不落盘的兜底日志：保证「每条决策都进审计」这条约束在任何构造路径下都成立
    this.audit = audit ?? new AuditLog('', '', { memoryOnly: true });
    this.audit.append({
      component: 'RMS',
      kind: 'risk.config.loaded',
      decision: this.loadError ? 'WARN' : 'INFO',
      reason: this.loadError
        ? `配置回退默认值：${this.loadError}`
        : `已从 ${this.source === 'inline' ? '内嵌参数' : this.configPath} 加载风控参数（独立 YAML/JSON，不与策略混写）`,
      summary: { ...this.config, source: this.source, configPath: this.configPath },
    });
  }

  /** 从独立 YAML 文件加载（生产引擎唯一推荐入口） */
  static fromYaml(path: string, audit?: AuditLog): RiskManager {
    const r = loadYamlFile<RiskConfig>(path, DEFAULT_RISK_CONFIG, mergeRiskConfig);
    return new RiskManager(r.value, audit, {
      source: r.source,
      configPath: r.path,
      loadError: r.error,
    });
  }

  /**
   * 回测兼容桥接：把 runBacktest 里已有的 RiskLimits 包成同一个类。
   * ★ 关闭新增的「最大回撤清仓」规则（=0），保证 v0.9.48 回测净值与 541 项回归一字不变；
   *   新规则只在统一引擎/仿真路径启用，边界如实写进报告，不假装旧回测已经过新闸门。
   */
  static fromLegacyLimits(limits: RiskLimits, audit?: AuditLog): RiskManager {
    return new RiskManager(
      {
        maxSinglePct: limits.maxSinglePct,
        maxTotalPct: limits.maxTotalPct,
        maxPositions: limits.maxPositions,
        maxDailyLossPct: limits.maxDailyLossPct,
        maxDrawdownLiquidatePct: 0,
      },
      audit,
      { source: 'legacy-limits', configPath: 'BacktestOptions.riskLimits' },
    );
  }

  get limits(): RiskLimits {
    return {
      maxSinglePct: this.config.maxSinglePct,
      maxTotalPct: this.config.maxTotalPct,
      maxPositions: this.config.maxPositions,
      maxDailyLossPct: this.config.maxDailyLossPct,
    };
  }

  /**
   * 组合级回撤评估（纯计算，不写日志；由调用方决定何时披露）。
   * ④ 最大回撤清仓阈值：(peak - equity)/peak >= 阈值 → 清仓且当日禁止新开仓。
   * ③ 单日亏损熔断：equity/dayStartEquity - 1 <= -阈值 → 当日禁止新开仓（不清仓）。
   */
  assessDrawdown(state: Pick<PortfolioState, 'equity' | 'peakEquity' | 'dayStartEquity'>): DrawdownVerdict {
    const peak = Number(state.peakEquity) > 0 ? Number(state.peakEquity) : 0;
    const equity = Number(state.equity);
    const drawdown = peak > 0 && equity > 0 ? Math.max(0, (peak - equity) / peak) : 0;
    const dayStart = Number(state.dayStartEquity);
    const dayLoss = dayStart > 0 && equity > 0 ? Math.min(0, equity / dayStart - 1) : 0;

    if (this.config.maxDrawdownLiquidatePct > 0 && drawdown >= this.config.maxDrawdownLiquidatePct) {
      return {
        liquidate: true,
        dailyHalt: true,
        drawdown,
        dayLoss,
        reason: `最大回撤 ${(drawdown * 100).toFixed(2)}% 已触及清仓阈值 -${(this.config.maxDrawdownLiquidatePct * 100).toFixed(2)}%：清仓且当日禁止新开仓`,
      };
    }
    if (this.config.maxDailyLossPct > 0 && dayStart > 0 && dayLoss <= -this.config.maxDailyLossPct) {
      return {
        liquidate: false,
        dailyHalt: true,
        drawdown,
        dayLoss,
        reason: `单日亏损 ${(dayLoss * 100).toFixed(2)}% 已触及熔断线 -${(this.config.maxDailyLossPct * 100).toFixed(2)}%：当日禁止新开仓`,
      };
    }
    return {
      liquidate: false,
      dailyHalt: false,
      drawdown,
      dayLoss,
      reason: `回撤 ${(drawdown * 100).toFixed(2)}% / 当日 ${(dayLoss * 100).toFixed(2)}%，未触及风控阈值`,
    };
  }

  /**
   * ★ 订单发送前唯一闸门。所有决策（通过/拒绝 + 原因 + 订单摘要）写独立审计日志。
   * 判定顺序固定（顺序本身即口径）：最大回撤清仓 → riskGate.gateBuy（熔断/持仓数/总仓位/单票/容量）。
   */
  check(input: RiskCheckInput): RiskVerdict {
    const dd = this.assessDrawdown(input.state);
    if (dd.liquidate) {
      const v: RiskVerdict = {
        allowed: false, maxQty: 0, budget: 0,
        rule: 'maxDrawdownLiquidatePct', reason: dd.reason, liquidate: true,
      };
      this.writeDecision(input, v);
      return v;
    }

    const state = input.state;
    const gate = gateBuy({
      state: {
        equity: state.equity,
        positionValue: state.positionValue,
        positionCount: state.positionCount,
        dayStartEquity: state.dayStartEquity,
      },
      limits: this.limits,
      price: input.refPrice,
      maxVolumePct: state.maxVolumePct,
      volumeShares: state.volumeByCode[input.code],
    });

    // 「请求量」与「闸门允许量」取小；gateBuy 已保证整手
    const maxQty = gate.allowed ? Math.min(input.requestedQty, gate.maxQty) : 0;
    const verdict: RiskVerdict = {
      allowed: gate.allowed && maxQty > 0,
      maxQty,
      budget: gate.budget,
      rule: gate.allowed ? 'gateBuy' : inferRule(gate.reason),
      reason: gate.allowed
        ? `${gate.reason}；请求 ${input.requestedQty} 股，闸门放行 ${maxQty} 股`
        : gate.reason,
      liquidate: false,
    };
    this.writeDecision(input, verdict);
    return verdict;
  }

  private writeDecision(input: RiskCheckInput, v: RiskVerdict): void {
    this.audit.append({
      component: 'RMS',
      kind: 'risk.decision',
      decision: v.liquidate ? 'LIQUIDATE' : (v.allowed ? 'PASS' : 'REJECT'),
      reason: v.reason,
      orderId: typeof input.summary?.orderId === 'string' ? input.summary.orderId : undefined,
      summary: {
        code: input.code,
        side: input.side,
        refPrice: input.refPrice,
        requestedQty: input.requestedQty,
        maxQty: v.maxQty,
        budget: v.budget,
        rule: v.rule,
        equity: input.state.equity,
        positionValue: input.state.positionValue,
        positionCount: input.state.positionCount,
        peakEquity: input.state.peakEquity,
        ...input.summary,
      },
    });
  }
}

/** 从 gateBuy 的原因文本推断命中的规则名（只用于审计分类，不改变判定） */
function inferRule(reason: string): string {
  if (reason.includes('熔断')) return 'maxDailyLossPct';
  if (reason.includes('持仓已达')) return 'maxPositions';
  if (reason.includes('总仓位')) return 'maxTotalPct';
  if (reason.includes('单票额度')) return 'maxSinglePct';
  if (reason.includes('容量')) return 'maxVolumePct';
  return 'dataInvalid';
}
