/**
 * 策略健康度总览服务（v0.9.27）
 *
 * 只做三件事：读实时数据状态 + 读三个工具的「最近一次结论」（绝不触发重算）+ 调纯函数汇总。
 * 全程内存操作、毫秒级，无需 Worker、无需缓存；数据更新时三个工具自己的缓存已被作废，
 * 本页下次读取自然反映最新状态。
 *
 * v0.9.65：新增 toolMeta —— 把每个结论的来源（本次运行 / 重启后从盘恢复 / 已过期 / 无）
 * 与运行时刻原样交给 UI，让用户一眼看清「为什么这项是未评估」。
 */
import { buildStrategyHealth } from '../../../strategy/health';
import { allStrategies } from '../../../strategy/registry';
import { dataService } from './dataService';
import { resonanceService } from './resonanceService';
import { walkForwardService } from './walkForwardService';
import { paramRobustnessService } from './paramRobustnessService';
import type { StrategyHealthResult } from '../../shared/types/strategyHealth';

function get(): StrategyHealthResult {
  const result = buildStrategyHealth({
    status: dataService.getStatus(),
    resonance: resonanceService.peek(),
    walkForward: walkForwardService.peek(),
    paramRobustness: paramRobustnessService.peek(),
    // v0.9.59：策略表是「策略 → 家族」归属的唯一真源（meta.type），
    // 前端不自己维护一份映射表，避免两处不一致。
    strategies: allStrategies().map((s) => ({ id: s.id, type: s.meta.type, name: s.meta.name })),
  });
  return {
    ...result,
    toolMeta: {
      resonance: resonanceService.peekMeta(),
      walkForward: walkForwardService.peekMeta(),
      paramRobustness: paramRobustnessService.peekMeta(),
    },
  };
}

export const strategyHealthService = { get };
