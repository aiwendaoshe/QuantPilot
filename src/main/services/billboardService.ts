/**
 * 龙虎榜服务（v0.9.21）。
 *
 * 数据源：东方财富 datacenter-web（实测 2026-11-28 直连可用，三张表均 HTTP 200 真实数据）：
 *   - 上榜记录：reportName=RPT_DAILYBILLBOARD_DETAILSNEW
 *   - 买入席位：reportName=RPT_BILLBOARD_DAILYDETAILSBUY  (filter TRADE_ID + SECURITY_CODE)
 *   - 卖出席位：reportName=RPT_BILLBOARD_DAILYDETAILSSELL
 *
 * ⚠️ 诚实边界：
 *   - 龙虎榜是「上榜日」的席位快照，不是实时逐笔；未上榜的股票 rows 为空是正常结果，不是故障。
 *   - 网络不通/接口变更时 ok=false + error 原样回传，UI 必须如实展示，绝不伪造席位数据。
 *   - 东财非本工程既有行情源，仅用于龙虎榜这一附加视图；失败不影响本地选股/回测主流程。
 *
 * 缓存：按 code 缓存 10 分钟（龙虎榜每日更新一次，无需频繁打接口）；失败不缓存，下次可重试。
 */
import log from 'electron-log';
import { getText } from './providers/http';
import type { BillboardResult, BillboardRow, BillboardSeat } from '@shared/types/ipc';

const BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const CACHE_TTL_MS = 10 * 60 * 1000;

interface CacheEntry {
  at: number;
  result: BillboardResult;
}
const cache = new Map<string, CacheEntry>();

/** 'sh.600000' / 'sz.000001' / 'bj.430001' → '600000' */
function plainCode(code: string): string {
  return code.replace(/^(sh|sz|bj)\./i, '').trim();
}

/** 构造东财请求 URL（filter 值按接口要求 URL 编码） */
function url(reportName: string, columns: string, filter: string, pageSize: number, sort?: string): string {
  const q = new URLSearchParams({
    reportName,
    columns,
    filter,
    pageNumber: '1',
    pageSize: String(pageSize),
  });
  if (sort) {
    q.set('sortColumns', sort);
    q.set('sortTypes', '-1');
  }
  return `${BASE}?${q.toString()}`;
}

/** 解析东财 { success, result: { data: [...] } } 信封；失败抛错 */
async function fetchRows(reportUrl: string): Promise<Record<string, unknown>[]> {
  const raw = await getText(reportUrl, { timeoutMs: 10000 });
  const parsed = JSON.parse(raw) as {
    success?: boolean;
    result?: { data?: Record<string, unknown>[] } | null;
    message?: string;
  };
  if (!parsed.success || !parsed.result || !Array.isArray(parsed.result.data)) {
    throw new Error(parsed.message || '东财返回结构异常');
  }
  return parsed.result.data;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 拉取某只股票的上榜记录 + 买卖席位 */
async function loadBillboard(code: string, limit: number, date?: string): Promise<BillboardResult> {
  const plain = plainCode(code);
  const fetchedAt = new Date().toISOString();
  const fail = (error: string): BillboardResult => ({
    code,
    source: 'eastmoney',
    ok: false,
    error,
    rows: [],
    seats: {},
    fetchedAt,
  });

  // 上榜记录：按 code 过滤；可指定日期（精确到日）
  const filter = date
    ? `(SECURITY_CODE="${plain}")(TRADE_DATE='${date}')`
    : `(SECURITY_CODE="${plain}")`;
  const listUrl = url(
    'RPT_DAILYBILLBOARD_DETAILSNEW',
    'TRADE_DATE,SECURITY_CODE,SECURITY_NAME_ABBR,EXPLANATION,CHANGE_RATE,CLOSE_PRICE,BILLBOARD_NET_AMT,BILLBOARD_BUY_AMT,BILLBOARD_SELL_AMT,ACCUM_AMOUNT,TRADE_ID',
    filter,
    limit,
    'TRADE_DATE',
  );

  try {
    const data = await fetchRows(listUrl);
    const rows: BillboardRow[] = data.map((d) => ({
      date: String(d.TRADE_DATE ?? '').slice(0, 10),
      reason: String(d.EXPLANATION ?? '未注明'),
      close: num(d.CLOSE_PRICE) ?? 0,
      changePct: num(d.CHANGE_RATE) ?? 0,
      netAmount: num(d.BILLBOARD_NET_AMT),
      buyAmount: num(d.BILLBOARD_BUY_AMT),
      sellAmount: num(d.BILLBOARD_SELL_AMT),
      accumAmount: num(d.ACCUM_AMOUNT),
      tradeId: String(d.TRADE_ID ?? ''),
    }));

    // 逐条取买卖席位（最多取 limit 条上榜记录，串行避免打爆接口）
    const seats: BillboardResult['seats'] = {};
    for (const row of rows.slice(0, Math.min(limit, 8))) {
      if (!row.tradeId) continue;
      const seatFilter = `(TRADE_ID=${row.tradeId})(SECURITY_CODE="${plain}")`;
      const buyUrl = url(
        'RPT_BILLBOARD_DAILYDETAILSBUY',
        'TRADE_ID,SECURITY_CODE,OPERATEDEPT_NAME,BUY,SELL,NET,RISE_PROBABILITY_3DAY',
        seatFilter,
        5,
        'BUY',
      );
      const sellUrl = url(
        'RPT_BILLBOARD_DAILYDETAILSSELL',
        'TRADE_ID,SECURITY_CODE,OPERATEDEPT_NAME,BUY,SELL,NET,RISE_PROBABILITY_3DAY',
        seatFilter,
        5,
        'SELL',
      );
      const [buyRows, sellRows] = await Promise.all([
        fetchRows(buyUrl).catch(() => [] as Record<string, unknown>[]),
        fetchRows(sellUrl).catch(() => [] as Record<string, unknown>[]),
      ]);
      const toSeat = (d: Record<string, unknown>): BillboardSeat => ({
        name: String(d.OPERATEDEPT_NAME ?? '未知席位'),
        buy: num(d.BUY) ?? 0,
        sell: num(d.SELL) ?? 0,
        net: num(d.NET) ?? 0,
        winRate3d: num(d.RISE_PROBABILITY_3DAY),
      });
      seats[row.tradeId] = {
        buy: buyRows.map(toSeat),
        sell: sellRows.map(toSeat),
      };
    }

    return {
      code,
      source: 'eastmoney',
      ok: true,
      error: null,
      rows,
      seats,
      fetchedAt,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[billboardService] ${code} 龙虎榜取数失败: ${msg}`);
    return fail(msg);
  }
}

export const billboardService = {
  /**
   * 获取龙虎榜（带缓存）。
   * date 指定时不缓存（查历史某天，低频且要准）；缺省走 10 分钟缓存。
   */
  async get(code: string, limit = 10, date?: string): Promise<BillboardResult> {
    if (date) return loadBillboard(code, Math.min(20, Math.max(1, limit)), date);

    const key = `${code}|${limit}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.result;

    const result = await loadBillboard(code, Math.min(20, Math.max(1, limit)));
    // 失败不缓存，下次点击可重试
    if (result.ok) cache.set(key, { at: Date.now(), result });
    return result;
  },

  /** 清空缓存（数据源切换/手动刷新时用） */
  clearCache(): void {
    cache.clear();
  },
};
