/**
 * QuantPilot 导航信息架构（v0.9.37 UI 重构，v0.9.38 扩展）
 *
 * 16 个平铺顶栏项 → 语义分组（v0.9.37 六组；v0.9.38 扩为 7 组，新增「决策支持」）。
 * 单一数据源：侧栏渲染、面包屑、产物级断言都读这里，
 * 避免「导航一份、路由另一份」的漂移。
 *
 * 分组逻辑按专业量化软件的工作流排列（从左到右 = 从观察到决策再到复盘）：
 *   总览 → 行情观察 → 自选与交易 → 策略研究 → 决策支持 → 验证与复盘 → 系统
 *
 * ★ 诚实边界不变：这些只是功能入口的归类，不代表「按这个顺序操作就能赚钱」。
 */

export type NavIcon =
  | 'dashboard'
  | 'market'
  | 'limitup'
  | 'sentiment'
  | 'sectors'
  | 'ranking'
  | 'watchlist'
  | 'orders'
  | 'entry'
  | 'decision'
  | 'stock'
  | 'strategy'
  | 'backtest'
  | 'walkforward'
  | 'robustness'
  | 'health'
  | 'journal'
  | 'settings'
  | 'about';

export interface NavItem {
  path: string;
  label: string;
  /** 英文小标：专业终端常用双行信息，弱化「纯中文菜单」的玩具感 */
  sub: string;
  icon: NavIcon;
  /** 该入口的一句话说明，用于 title 悬浮提示 */
  hint: string;
  /** 动态路由（如 /stock/:code）不作为独立菜单项，只做高亮归属 */
  dynamic?: boolean;
}

export interface NavGroup {
  id: string;
  label: string;
  /** 分组英文标，侧栏分组标题右侧弱化显示 */
  sub: string;
  icon: NavIcon;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'overview',
    label: '总览',
    sub: 'OVERVIEW',
    icon: 'dashboard',
    items: [
      { path: '/', label: '选股仪表盘', sub: 'Dashboard', icon: 'dashboard', hint: '今日选股结果、数据状态与策略健康度一屏总览' },
    ],
  },
  {
    id: 'market',
    label: '行情观察',
    sub: 'MARKET',
    icon: 'market',
    items: [
      { path: '/market', label: 'A股行情', sub: 'Market', icon: 'market', hint: '本地库内行情与标的覆盖情况' },
      { path: '/limitup', label: '涨停池', sub: 'Limit-up Pool', icon: 'limitup', hint: '按板块阈值识别的涨停/连板事实清单' },
      { path: '/sentiment', label: '市场情绪', sub: 'Sentiment', icon: 'sentiment', hint: '基于本地历史数据的情绪代理指标' },
      { path: '/sectors', label: '板块行业', sub: 'Sectors', icon: 'sectors', hint: '板块成分与热度（本地数据）' },
      { path: '/ranking', label: '共振排行', sub: 'Resonance', icon: 'ranking', hint: '多策略共振结果排序；是形态打分，不是买入推荐' },
    ],
  },
  {
    id: 'watch',
    label: '自选与交易',
    sub: 'WATCH & ENTRY',
    icon: 'watchlist',
    items: [
      { path: '/watchlist', label: '我的自选', sub: 'Watchlist', icon: 'watchlist', hint: '本地自选股池与批量操作' },
      { path: '/orders', label: '模拟台账', sub: 'Paper Book', icon: 'orders', hint: 'paper 订单状态机 + 事件流水对账；不连券商、不代表真实成交' },
      { path: '/paper-daily', label: '日常化流水线', sub: 'Paper Daily', icon: 'orders', hint: '每天收盘后自动结算昨日单 → 评估退出 → 按当日数据建 paper 单 → 记当日净值' },
      { path: '/stock/sh.600000', label: '个股详情', sub: 'Stock Detail', icon: 'stock', hint: '单只标的的 K 线与历史信号；进入后从列表选股', dynamic: true },
    ],
  },
  {
    id: 'strategy',
    label: '策略研究',
    sub: 'STRATEGY',
    icon: 'strategy',
    items: [
      { path: '/strategy', label: '策略配置', sub: 'Configure', icon: 'strategy', hint: '生效参数、口径说明与交叉约束校验' },
      { path: '/backtest', label: '回测面板', sub: 'Backtest', icon: 'backtest', hint: '历史回放；结果不等于未来收益' },
      { path: '/walkforward', label: '样本外检验', sub: 'Walk-forward', icon: 'walkforward', hint: '分段推进检验；仍需防数据窥探' },
      { path: '/paramrobustness', label: '参数稳健性', sub: 'Robustness', icon: 'robustness', hint: '参数邻域敏感性；不是找最优参数' },
      { path: '/health', label: '策略健康度', sub: 'Health', icon: 'health', hint: '红旗/警告/无红旗的事实体检' },
    ],
  },
  {
    id: 'decision',
    label: '决策支持',
    sub: 'DECISION',
    icon: 'decision',
    items: [
      { path: '/entry-check', label: '入场体检', sub: 'Entry Check', icon: 'entry', hint: '形态完备度 + 风险事实 + 历史同类样本；不是买卖建议' },
      { path: '/decision', label: '前瞻与候选', sub: 'Forecast & Screening', icon: 'decision', hint: '概率化前瞻（样本外统计估计）+ 按您规则筛出的候选清单 + 行业/规模漂移 + 批量 CSV' },
    ],
  },
  {
    id: 'review',
    label: '验证与复盘',
    sub: 'REVIEW',
    icon: 'journal',
    items: [
      { path: '/journal', label: '信号复盘', sub: 'Signal Journal', icon: 'journal', hint: '冻结信号的事后记分卡；replay ≠ 真实推荐' },
    ],
  },
  {
    id: 'system',
    label: '系统',
    sub: 'SYSTEM',
    icon: 'settings',
    items: [
      { path: '/settings', label: '设置', sub: 'Settings', icon: 'settings', hint: '数据源、引擎与本地偏好' },
    ],
  },
];

/** 所有静态路由项（扁平），用于查找与产物级断言 */
export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

/**
 * 导航项数量（**不含** fullscreen 页面：关于页 /about、操作必读页 /guide）。
 * 与 routers/index.ts 对照时应加 2。
 */
export const NAV_ROUTE_COUNT = NAV_ITEMS.length;

/** 按当前路径找到所属分组（动态 /stock/xxx 归属 watch 组） */
export function groupOf(path: string): NavGroup | null {
  const direct = NAV_GROUPS.find((g) => g.items.some((i) => i.path === path));
  if (direct) return direct;
  if (path.startsWith('/stock/')) return NAV_GROUPS.find((g) => g.id === 'watch') ?? null;
  // fullscreen 帮助页统一归属「系统」组（不渲染侧栏，仅用于面包屑兜底）
  if (path === '/about' || path === '/guide') return NAV_GROUPS.find((g) => g.id === 'system') ?? null;
  return null;
}

/** 精确匹配当前导航项（动态路由匹配到「个股详情」占位项） */
export function activeItemOf(path: string): NavItem | null {
  const direct = NAV_ITEMS.find((i) => i.path === path);
  if (direct) return direct;
  if (path.startsWith('/stock/')) return NAV_ITEMS.find((i) => i.dynamic) ?? null;
  return null;
}
