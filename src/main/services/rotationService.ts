import log from 'electron-log';
import { dataService } from './dataService';
import { computeSectorRotation, type RotationResult } from '../../../strategy/rotationAnalysis';

/**
 * 行业/题材热度轮动服务（v0.9.67）—— 状态刻画，非预测。
 *
 * 数据源实况（2026-12-03 实测）：
 *  - sector_daily derived：49 行业板块 × 765 交易日（2023-10-09 起），change_pct + amount 真值派生。
 *  - 题材/概念板块：新浪 newFLJK.php 可取 172 个当日快照，但**外部无历史 K 线**（实测接口返回 null），
 *    因此题材只能靠 live 逐日累积；历史不足时如实返回「样本不足」，绝不编造。
 */
export const rotationService = {
  industry(args?: { lookback?: number }): RotationResult {
    const rows = dataService.listSectorDaily({ source: 'derived' });
    const names = Object.fromEntries(dataService.listSectors('changePct').map((s) => [s.id, s.name]));
    const lookback = Math.max(1, Math.floor(args?.lookback ?? 20));
    const result = computeSectorRotation({ rows, asOf: '9999-12-31', lookback, names });
    log.info(
      `[rotation] 行业轮动状态刻画：${result.sectorCount} 板块 / ${result.days} 交易日 / `
      + `截至 ${result.lastDate} / 轮动速度 ${result.rotationSpeed} / 集中度 ${result.concentrationTop3}%`,
    );
    return result;
  },

  /**
   * 题材轮动：只从 theme_daily 的 live 逐日真快照读，历史样本不足时如实返回空。
   * ★ 绝不用行业数据冒充题材，也不回填伪造历史。
   */
  theme(args?: { lookback?: number }): RotationResult {
    const lookback = Math.max(1, Math.floor(args?.lookback ?? 20));
    const rows = dataService.listThemeDaily();
    const result = computeSectorRotation({ rows, asOf: '9999-12-31', lookback });
    log.info(`[rotation] 题材轮动：live 样本 ${result.days} 日 / ${result.sectorCount} 板块（历史逐日累积中）`);
    return result;
  },
};
