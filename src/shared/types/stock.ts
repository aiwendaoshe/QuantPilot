// 股票基础数据模型 —— 全工程唯一数据源定义，禁止 any

import type { SignalMark } from './signal';

// 供前端从 stock 模块统一取用（KLineChart / chartOptions 均从此导入）
export type { SignalMark };

/** 单根日 K 线（前复权 qfq） */
export interface DailyBar {
  date: string; // 'YYYY-MM-DD'
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // 成交量（手）
  amount: number; // 成交额（元）
  preClose: number; // 昨收
}

/** 股票元信息 */
export interface StockMeta {
  code: string; // 'sh.600000' / 'sz.000001'
  name: string;
  industry: string;
  market: string; // 'sh' | 'sz' | 'bj'
  /**
   * 该股所属板块的当日涨跌幅 %（M2 真实板块数据；由 Worker 从 sectors/sector_members 查得后注入）。
   * null/undefined = 无板块数据（板块未刷新、或该股不在任何板块）→ 评分「板块」轴回退价格派生代理值。
   * ⚠️ 只用于**实时选股**；回测的 score() 不注入此字段（用当日板块涨幅评历史=未来函数）。
   */
  sectorChangePct?: number | null;
  /**
   * v0.9.41：退市日（`YYYY-MM-DD`）。`''` / `null` / `undefined` = 在市或未知。
   *
   * ★ 为什么回测需要它：退市整理期的连续跌停、流动性枯竭是「历史收益偏乐观」的主要来源。
   *   不知道哪只已退市，就只能把所有「数据结束」都当成「数据版本截断」按收盘价平仓 ——
   *   而真实世界里那根收盘价往往是买不回来的（当天可能一字跌停，根本卖不掉）。
   *   本字段只服务回测的成交建模，实时选股不依赖它（在市股票该字段为空）。
   */
  outDate?: string | null;
}

/** 单只股票完整序列（元信息 + 升序 K 线） */
export interface StockSeries {
  meta: StockMeta;
  bars: DailyBar[];
}

/** 个股详情（前端详情页数据：K 线 + 历史上叠加的信号标记） */
export interface StockDetail {
  meta: StockMeta;
  bars: DailyBar[]; // 近 N 根（升序）
  marks: SignalMark[]; // 各策略在该区间内的信号点
}
