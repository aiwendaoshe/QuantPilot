/**
 * 策略健康度总览服务（v0.9.27）
 *
 * 只做三件事：读实时数据状态 + 读三个工具的内存缓存（peek，绝不触发重算）+ 调纯函数汇总。
 * 全程内存操作、毫秒级，无需 Worker、无需缓存；数据更新时三个工具自己的缓存已被作废，
 * 本页下次读取自然反映最新状态。
 */
import { buildStrategyHealth } from '../../../strategy/health';
import { allStrategies } from '../../../strategy/registry';
import { dataService } from './dataService';
import { resonanceService } from './resonanceService';
import { walkForwardService } from './walkForwardService';
import { paramRobustnessService } from './paramRobustnessService';
import type { StrategyHealthResult } from '../../shared/types/strategyHealth';

function get(): StrategyHealthResult {
  return buildStrategyHealth({
    status: dataService.getStatus(),
    resonance: resonanceService.peek(),
    walkForward: walkForwardService.peek(),
    paramRobustness: paramRobustnessService.peek(),
    // v0.9.59：策略表是「策略 → 家族」归属的唯一真源（meta.type），
    // 前端不自己维护一份映射表，避免两处不一致。
    strategies: allStrategies().map((s) => ({ id: s.id, type: s.meta.type, name: s.meta.name })),
  });
}

export const strategyHealthService = { get };
