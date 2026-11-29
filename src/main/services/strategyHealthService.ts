/**
 * 策略健康度总览服务（v0.9.27）
 *
 * 只做三件事：读实时数据状态 + 读三个工具的内存缓存（peek，绝不触发重算）+ 调纯函数汇总。
 * 全程内存操作、毫秒级，无需 Worker、无需缓存；数据更新时三个工具自己的缓存已被作废，
 * 本页下次读取自然反映最新状态。
 */
import { buildStrategyHealth } from '../../../strategy/health';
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
  });
}

export const strategyHealthService = { get };
