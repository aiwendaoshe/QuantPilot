import { createRouter, createWebHashHistory } from 'vue-router';
import Dashboard from '../views/Dashboard.vue';
import Market from '../views/Market.vue';
import LimitUp from '../views/LimitUp.vue';
import StrategyConfig from '../views/StrategyConfig.vue';
import Backtest from '../views/Backtest.vue';
import StockDetail from '../views/StockDetail.vue';
import Settings from '../views/Settings.vue';
import About from '../views/About.vue';
import Guide from '../views/Guide.vue';
import Watchlist from '../views/Watchlist.vue';
import Sentiment from '../views/Sentiment.vue';
import Sectors from '../views/Sectors.vue';
import ResonanceRank from '../views/ResonanceRank.vue';
import WalkForward from '../views/WalkForward.vue';
import ParamRobustness from '../views/ParamRobustness.vue';
import StrategyHealth from '../views/StrategyHealth.vue';
import SignalJournal from '../views/SignalJournal.vue';
import EntryCheck from '../views/EntryCheck.vue';
import DecisionSupport from '../views/DecisionSupport.vue';
import Orders from '../views/Orders.vue';
import PaperDaily from '../views/PaperDaily.vue';

const routes = [
  { path: '/', name: 'dashboard', component: Dashboard, meta: { title: '选股仪表盘' } },
  { path: '/market', name: 'market', component: Market, meta: { title: 'A股行情' } },
  { path: '/limitup', name: 'limitup', component: LimitUp, meta: { title: '涨停池' } },
  { path: '/sentiment', name: 'sentiment', component: Sentiment, meta: { title: '市场情绪' } },
  { path: '/sectors', name: 'sectors', component: Sectors, meta: { title: '板块/行业' } },
  { path: '/ranking', name: 'ranking', component: ResonanceRank, meta: { title: '共振排行' } },
  { path: '/watchlist', name: 'watchlist', component: Watchlist, meta: { title: '我的自选' } },
  { path: '/strategy', name: 'strategy', component: StrategyConfig, meta: { title: '策略配置' } },
  { path: '/backtest', name: 'backtest', component: Backtest, meta: { title: '回测面板' } },
  { path: '/walkforward', name: 'walkforward', component: WalkForward, meta: { title: '样本外检验' } },
  { path: '/paramrobustness', name: 'paramrobustness', component: ParamRobustness, meta: { title: '参数稳健性' } },
  { path: '/health', name: 'health', component: StrategyHealth, meta: { title: '策略健康度总览' } },
  { path: '/journal', name: 'journal', component: SignalJournal, meta: { title: '信号日志与事后复盘' } },
  { path: '/entry-check', name: 'entry-check', component: EntryCheck, meta: { title: '入场前体检' } },
  { path: '/decision', name: 'decision', component: DecisionSupport, meta: { title: '前瞻与候选' } },
  { path: '/orders', name: 'orders', component: Orders, meta: { title: '模拟台账' } },
  { path: '/paper-daily', name: 'paper-daily', component: PaperDaily, meta: { title: '动态测试日常化' } },
  { path: '/stock/:code', name: 'stock', component: StockDetail, meta: { title: '个股详情' } },
  { path: '/settings', name: 'settings', component: Settings, meta: { title: '设置' } },
  // fullscreen：关于窗独占整窗（不渲染 App.vue 的 header 导航条）
  { path: '/about', name: 'about', component: About, meta: { title: '关于', fullscreen: true } },
  // v0.9.58：操作必读独占整窗（独立窗口内呈现，与关于窗同机制）
  { path: '/guide', name: 'guide', component: Guide, meta: { title: '操作必读', fullscreen: true } },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});
