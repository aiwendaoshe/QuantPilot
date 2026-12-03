<script setup lang="ts">
/**
 * v0.9.58：操作必读（新手引导）。
 *
 * 设计原则（为什么不是「功能说明书」）：
 *  ① **只讲顺序**：普通用户卡住的地方不是「按钮在哪」，而是「现在该干哪一步」；
 *  ② 每一步都写「成功标志」，否则用户不知道自己有没有做对；
 *  ③ 每条都写真实按钮文案（照抄界面上那几个字），不写「点击相应按钮」这种废话；
 *  ④ 如实标注实验/默认禁用功能，不把研究性模块包装成必用功能。
 */
import { ref } from 'vue';

/** 当前展开的步骤（默认全展开：新手不点也能顺着读） */
const openStep = ref<number | null>(null);

function close(): void {
  window.close();
}

interface Step {
  n: number;
  title: string;
  where: string;
  todo: string[];
  done: string;
  pitfall?: string;
}

const steps: Step[] = [
  {
    n: 1,
    title: '把行情数据拉下来',
    where: '左侧「选股仪表盘」顶部工具栏',
    todo: [
      '点「增量更新数据」——只补最近没拉到的交易日，日常用这个。',
      '第一次使用或数据明显残缺时，点「全量回填」——会清空重建，慢，但干净。',
      '等待进度条走完。拉取过程中不要去点「重新选股」，会拿到半截数据。',
    ],
    done: '顶部状态芯片「数据」显示的是最近交易日，「股票 / K线」根数不为 0。',
    pitfall: '如果页面提示「数据覆盖不全」并给出缺失只数，点「补拉缺失标的」，只补缺的那部分。',
  },
  {
    n: 2,
    title: '确认要启用哪些策略',
    where: '左侧「研究与调优 → 策略配置」',
    todo: [
      '这里列出全部策略，每个都有开关。默认开启的是经过实盘化改动的少数几个。',
      '不确定就点「保守模式（只留均线放量突破 + N字反包）」一键收窄：实验策略及其余策略全部关闭，只留这两个可用策略。',
      '不需要看懂每个参数。先只保证「形态类」策略开关符合你的习惯。',
      '带「数据占位」标注的参数当前版本不参与选股，别在上面花时间。',
      '改完会自动写入本地配置，下次选股立即生效，不需要重启。',
    ],
    done: '至少有一个策略处于启用状态（开关变亮）。',
    pitfall: '不确定就先别动参数。改参数会让不同时间的选股结果不可比，回测结论也会跟着变。',
  },
  {
    n: 3,
    title: '跑一次选股，看今天有什么',
    where: '左侧「选股仪表盘」',
    todo: [
      '点「重新选股」。引擎会遍历标的池，把命中启用策略的股票按「策略家族」分到两个独立榜单。',
      '视图A（趋势/突破）用动量+量能排序；视图B（反转/反包）用超跌、企稳、缩量、位置排序，刻意不掺趋势分。',
      '两个榜单的分数不能互相比：它们是两把不同的尺子，族内排名才有意义。',
      '看每行的「触发理由」——它写的是形态事实（例如「昨跌停@某日·今反包收X元」），不是预测。',
      '点任意一行进「个股详情」，看 K 线与评分雷达（反转族卡片改画家族因子条，不画 7 因子雷达）。',
    ],
    done: '看到两个榜单各自的候选，或看到「本族今天没有命中」的明确提示（后者说明今天确实没信号，不是坏了）。',
    pitfall:
      '当「策略健康度」判定某策略历史检验亮红灯时，该策略已剥夺优先权：默认榜单折叠为「高危观察区」，共振池不进前 5 名。这只是展示风控，不是买入建议，也不等于没红灯的策略就安全。',
  },
  {
    n: 4,
    title: '下单前先做一次体检',
    where: '左侧「研究 → 入场前体检」',
    todo: [
      '输入代码，点体检。它会算形态、位置、风险，并给出「这不是选股器」的明确边界。',
      '重点看风控侧的提示：仓位是否超单票上限、当日成交量够不够你打算买的量。',
      '如果你打算记模拟单，这一步的结果会一起留痕。',
    ],
    done: '看到体检结论与风控条目（放行 / 拦住 + 具体原因）。',
    pitfall: '体检「放行」只代表按你设的上限这笔还买得起，不代表该买——判定是机械的预算除法。',
  },
  {
    n: 5,
    title: '用回测检验策略，而不是用它找参数',
    where: '左侧「研究与调优 → 回测面板」',
    todo: [
      '选策略、选区间，点「运行回测」。默认口径已包含 T+1 次日开盘成交、涨跌停不可成交、佣金/印花税/滑点。',
      '想判断「是不是靠某个神奇数字赚钱」→ 去「参数稳健性」，点「生成势力图」。',
      '势力图要看的是「好参数是否连成一片」，不是找最亮的那个格。',
    ],
    done: '拿到总收益率、最大回撤、夏普、成交笔数这四项。',
    pitfall: '看到「0 笔成交 / 0.00%」先别下「策略失效」的结论——多数情况是条件一次都没触发。查策略参数（例如把涨跌停阈值从「自动」改成具体百分比，会把正常涨跌停判掉），再看数据区间是否够长。',
  },
  {
    n: 6,
    title: '想练手就用模拟盘，别接真钱',
    where: '左侧「自选与交易 → 动态测试日常化 / 模拟台账」',
    todo: [
      '在「动态测试日常化」里保存参数，点「运行」：结算昨天挂单 → 评估持仓退出 → 按当日数据选股挂单 → 记当日净值。',
      '「模拟台账」里能看到每一笔从候选到提交的轨迹（只到「已提交」，不假装成交）。',
      '在「设置」里可以开「启用每日自动选股」，让它在收盘后自己跑。',
    ],
    done: '模拟台账里出现记录，净值曲线开始有数据点。',
    pitfall: '这条链路是「纸面模拟」：不连券商、不产生真实委托。任何金额都只用于检验流程与风控，不是资金曲线承诺。',
  },
];

interface PageMapRow {
  page: string;
  what: string;
  when: string;
}

const pageMap: PageMapRow[] = [
  { page: '选股仪表盘', what: '今日选股结果（打分排序）', when: '每天第一眼' },
  { page: 'A股行情 / 涨停池 / 市场情绪', what: '盘面横向观察', when: '想知道今天市场什么样' },
  { page: '板块/行业', what: '板块当日涨跌与成分', when: '看个股所处环境' },
  { page: '策略配置', what: '策略开关与参数', when: '只在想改行为时进' },
  { page: '回测面板', what: '单策略历史表现', when: '验证「这套规则过去怎么样」' },
  { page: '样本外检验', what: '时段切分后的稳定性', when: '怀疑回测是拟合出来的' },
  { page: '参数稳健性', what: '参数网格热力图', when: '怀疑收益靠单个参数' },
  { page: '策略健康度总览', what: '各策略当前状态汇总', when: '定期体检策略池' },
  { page: '信号日志与事后复盘', what: '历史信号 + 事后表现', when: '复盘自己的判断' },
  { page: '入场前体检', what: '单只票的形态与风控检查', when: '下单前' },
  { page: '前瞻与候选', what: '候选清单与敞口测算', when: '想要一组备选' },
  { page: '模拟台账 / 动态测试日常化', what: '纸面交易与净值', when: '练流程' },
  { page: '我的自选', what: '自选股跟踪', when: '持续盯几只' },
  { page: '设置', what: '数据源、定时任务、通知', when: '首次配置' },
];

interface TermRow {
  term: string;
  desc: string;
}

const terms: TermRow[] = [
  { term: 'PIT（时点对齐）', desc: '决策日只能看到那天之前已公布的财报，不能用未来数据。回测里凡是「未来才知道的信息」，结论都不算数。' },
  { term: 'T+1', desc: '今天出信号，用「次日开盘价」成交，不用信号日收盘价——后者无法实盘复现。' },
  { term: '标的池', desc: '参与计算的股票范围。池子越大越慢，也越接近全市场。' },
  { term: '夏普 / 最大回撤', desc: '前者是「每承受一份波动换来多少收益」，后者是「历史上从高点最多跌掉多少」。两项要一起看。' },
  { term: '势力图（参数稳健性）', desc: '把两个参数各取几档，每格独立跑一次回测。要看好参数是否连成片，而不是找最高那一格。' },
  { term: '换手率', desc: '调仓时被替换掉的持仓比例。换手越高，佣金+印花+滑点吃得越多。' },
];

const experimental = [
  '质量成长多因子（QualityGrowth）：默认禁用，实测区间为负收益，仅作研究保留。',
  '行业轮动（SectorRotation）：默认禁用，需要长期积累的板块时序才可信。',
  '短期反转（ShortTermReversal）：默认禁用，低相关但自身为负。',
  '排序增强层（LambdaRank）：默认禁用。统计上略优于随机，但换手成本约为原来的 10 倍，扣完成本为负。',
  '首板回调（FirstBoardPullback）：已升级为独立策略，但默认关闭、未验证（实测不支持启用），仅作研究保留。',
];
</script>

<template>
  <div class="min-h-screen bg-[#0f1116] text-gray-300">
    <div class="max-w-[980px] mx-auto px-8 py-7">
      <!-- 头部 -->
      <div class="flex items-start justify-between gap-4 pb-5 border-b border-white/10">
        <div>
          <h1 class="text-xl font-bold text-gray-100">操作必读</h1>
          <p class="text-[13px] text-gray-400 mt-1.5 leading-relaxed max-w-[640px]">
            QuantPilot 是一套 A 股技术形态诊断与回测工具。功能很多，但<b class="text-gray-200">日常只需要按下面 6 步走</b>。
            其他页面都是这 6 步的延伸，不是必须做的事。
          </p>
        </div>
        <button
          type="button"
          class="shrink-0 px-3.5 py-1.5 rounded-lg border border-white/15 text-[12px] text-gray-300 hover:bg-white/5"
          @click="close"
        >
          关闭
        </button>
      </div>

      <!-- 三条边界（先说清楚，避免误用） -->
      <div class="mt-5 grid grid-cols-1 md:grid-cols-3 gap-3">
        <div class="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3.5 py-3">
          <div class="text-[11px] font-semibold text-amber-300">不预测走势</div>
          <p class="text-[11.5px] text-gray-400 mt-1 leading-relaxed">
            所有输出都是对<b class="text-gray-300">已发生形态</b>的描述，不是涨跌预测。评分高低只表示形态成立程度。
          </p>
        </div>
        <div class="rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3.5 py-3">
          <div class="text-[11px] font-semibold text-emerald-300">不接真实资金</div>
          <p class="text-[11.5px] text-gray-400 mt-1 leading-relaxed">
            模拟台账全程纸面记账，不连券商、不下真实委托。带「实验」标注的模块默认关闭。
          </p>
        </div>
        <div class="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3.5 py-3">
          <div class="text-[11px] font-semibold text-sky-300">不构成投资建议</div>
          <p class="text-[11.5px] text-gray-400 mt-1 leading-relaxed">
            回测收益是历史样本的统计结果，换一段行情可能整体失效。决策与后果都由你自己承担。
          </p>
        </div>
      </div>

      <!-- 顺序总览 -->
      <div class="mt-6 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3.5">
        <div class="text-[11px] font-semibold text-gray-400 mb-2.5">顺序总览（照这个顺序做，不要跳）</div>
        <div class="flex flex-wrap items-center gap-x-1.5 gap-y-2 text-[12px]">
          <template v-for="(s, i) in steps" :key="s.n">
            <span class="px-2.5 py-1 rounded-md bg-white/[0.06] text-gray-200 whitespace-nowrap">
              <span class="text-gray-500 mr-1">{{ s.n }}</span>{{ s.title.replace('，', '·') }}
            </span>
            <span v-if="i < steps.length - 1" class="text-gray-600">→</span>
          </template>
        </div>
      </div>

      <!-- 分步详解 -->
      <h2 class="text-[13px] font-semibold text-gray-200 mt-7 mb-3">分步详解</h2>
      <div class="space-y-2.5">
        <div
          v-for="s in steps"
          :key="s.n"
          class="rounded-xl border border-white/10 bg-white/[0.02] overflow-hidden"
        >
          <button
            type="button"
            class="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-white/[0.03]"
            @click="openStep = openStep === s.n ? null : s.n"
          >
            <span
              class="shrink-0 w-6 h-6 rounded-full text-[11px] font-bold flex items-center justify-center"
              :class="openStep === s.n ? 'bg-sky-500 text-white' : 'bg-white/10 text-gray-300'"
            >
              {{ s.n }}
            </span>
            <span class="text-[13px] font-semibold text-gray-100 flex-1">{{ s.title }}</span>
            <span class="text-[11px] text-gray-500 shrink-0 hidden sm:inline">{{ s.where }}</span>
            <span class="text-gray-600 text-[11px] shrink-0">{{ openStep === s.n ? '−' : '+' }}</span>
          </button>

          <div v-if="openStep === s.n" class="px-4 pb-4 pt-0.5 border-t border-white/[0.06]">
            <div class="text-[11px] text-gray-500 mt-2.5 sm:hidden">位置：{{ s.where }}</div>
            <ol class="mt-2 space-y-1.5 list-decimal list-inside marker:text-gray-600">
              <li v-for="(t, i) in s.todo" :key="i" class="text-[12.5px] text-gray-300 leading-relaxed">
                {{ t }}
              </li>
            </ol>
            <div class="mt-3 rounded-lg bg-emerald-500/[0.07] border border-emerald-500/20 px-3 py-2">
              <span class="text-[11px] font-semibold text-emerald-300">怎么算做对了：</span>
              <span class="text-[11.5px] text-gray-300 ml-1">{{ s.done }}</span>
            </div>
            <div v-if="s.pitfall" class="mt-2 rounded-lg bg-amber-500/[0.07] border border-amber-500/20 px-3 py-2">
              <span class="text-[11px] font-semibold text-amber-300">常见坑：</span>
              <span class="text-[11.5px] text-gray-300 ml-1">{{ s.pitfall }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 页面地图 -->
      <h2 class="text-[13px] font-semibold text-gray-200 mt-7 mb-3">页面地图：哪个页面干什么</h2>
      <div class="rounded-xl border border-white/10 overflow-hidden">
        <table class="w-full text-[12px]">
          <thead>
            <tr class="bg-white/[0.04] text-gray-400 text-[11px]">
              <th class="text-left font-medium px-3 py-2 w-[26%]">页面</th>
              <th class="text-left font-medium px-3 py-2 w-[44%]">它回答什么问题</th>
              <th class="text-left font-medium px-3 py-2">什么时候进去</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in pageMap" :key="p.page" class="border-t border-white/[0.06]">
              <td class="px-3 py-2 text-gray-200">{{ p.page }}</td>
              <td class="px-3 py-2 text-gray-400">{{ p.what }}</td>
              <td class="px-3 py-2 text-gray-500">{{ p.when }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 实验 / 禁用清单 -->
      <h2 class="text-[13px] font-semibold text-gray-200 mt-7 mb-3">哪些功能是实验性的，别当主力用</h2>
      <div class="rounded-xl border border-white/10 bg-white/[0.02] px-4 py-3">
        <p class="text-[11.5px] text-gray-500 mb-2 leading-relaxed">
          下面这些模块都已实现并通过自检，但<b class="text-amber-300/90">实测结果不支持启用</b>。它们默认关闭，放在这里是为了让结论可复查，
          而不是让你去打开它们。
        </p>
        <ul class="space-y-1.5">
          <li v-for="(e, i) in experimental" :key="i" class="text-[12px] text-gray-400 leading-relaxed flex gap-2">
            <span class="text-gray-600 shrink-0">·</span><span>{{ e }}</span>
          </li>
        </ul>
        <p class="text-[11.5px] text-gray-500 mt-3 leading-relaxed">
          <b class="text-amber-300/90">保守模式</b>：全新安装 / 重置默认只启用「均线放量突破 + N字反包」两个策略；在「策略配置」点「保守模式（只留均线放量突破 + N字反包）」可一键把上面这些实验策略及其余策略全部关闭。已保存过配置的老用户需主动点击才会切换。切换只改开关、不动参数，<b class="text-gray-300">不构成投资建议</b>。
        </p>
      </div>

      <!-- 术语 -->
      <h2 class="text-[13px] font-semibold text-gray-200 mt-7 mb-3">几个必须懂的词</h2>
      <div class="rounded-xl border border-white/10 overflow-hidden">
        <table class="w-full text-[12px]">
          <tbody>
            <tr v-for="t in terms" :key="t.term" class="border-t border-white/[0.06] first:border-t-0">
              <td class="px-3 py-2 text-gray-200 align-top w-[26%] whitespace-nowrap">{{ t.term }}</td>
              <td class="px-3 py-2 text-gray-400 leading-relaxed">{{ t.desc }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p class="mt-7 text-[11px] text-gray-600 leading-relaxed">
        本页面只说明软件怎么用，不构成任何投资建议。数据口径、样本边界与已知缺口，均在对应页面的
        「口径说明 / 免责声明」里逐条写明；遇到「0 笔成交」「样本不足」这类结论，先读那里的解释，
        再判断是策略问题还是数据问题。
      </p>
    </div>
  </div>
</template>
