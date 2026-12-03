/**
 * 一次性数据修复（v0.9.73）：用 TickFlow 免费日 K 的**收盘终值成交额**校正生产库近期错值。
 *
 * 背景：12-02 浦发库内 6.47 亿，TickFlow/BaoStock/AshareAPI 三源一致 7.49 亿；
 * 根因是盘中快照成交额被写成终值，且 UPSERT 旧规则「amount>0 就保留」把它钉死。
 * 另发现 sh.689009（科创板 CDR）腾讯快照成交量单位是「股」而非「手」，被多乘 100。
 *
 * 用法：node scripts/repair-amount-20261203.mjs [--write]
 * 默认只读演练；--write 前自动备份 quantpilot.db。只改 amount / 明显的 volume 单位错误，
 * 绝不改 OHLC / preClose / 历史日期。全程 paper / 离线数据修复，不构成投资建议。
 */
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

/** 抓取结果缓存：429 限流时重跑不重复付费/重复请求，也让演练与正式写库用同一批数据 */
const CACHE = 'C:/Users/Administrator/AppData/Local/Temp/qp-tf-kline-cache.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cached = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, 'utf8')) : {};

const DB = process.env.QP_DB || 'C:/Users/Administrator/AppData/Roaming/quantpilot/quantpilot.db';
const WRITE = process.argv.includes('--write');
const DAYS = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'];
const DAYSET = new Set(DAYS);
const BATCH = 50;
const UA = { 'User-Agent': 'tickflow-python-sdk/0.1.26' };

const ro = new DatabaseSync(DB, { readOnly: true });
const codes = ro.prepare(
  `SELECT DISTINCT code FROM daily WHERE date>=? AND date<=? ORDER BY code`,
).all(DAYS[0], DAYS[DAYS.length - 1]).map((r) => r.code).filter((c) => /^(sh|sz)\.\d{6}$/.test(c));
console.log(`目标日期 ${DAYS.length} 天，A 股代码 ${codes.length} 只，模式=${WRITE ? 'WRITE' : 'DRY-RUN'}`);
if (!WRITE) {
  const bak = `${DB}.bak-v0973-amount`;
  console.log(`[写模式将备份到] ${bak}（${existsSync(bak) ? '已存在，写模式会拒绝覆盖' : '不存在'}）`);
}
ro.close();

const symbolOf = (c) => `${c.slice(3)}.${c.slice(0, 2).toUpperCase()}`;
const dbCodeOf = (s) => `${s.slice(-2).toLowerCase()}.${s.slice(0, 6)}`;
const dateOf = (ts) => new Date(Number(ts) + 8 * 3600_000).toISOString().slice(0, 10);

async function fetchBatch(list) {
  const key = list.join(',');
  if (cached[key]) return cached[key];
  const url = `https://free-api.tickflow.org/v1/klines/batch?symbols=${key}&period=1d&count=12&adjust=forward`;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(45_000) });
      if (r.status === 429) {
        const wait = Math.max(1000, Number(r.headers.get('retry-after') || 5) * 1000);
        console.warn(`  429 限流，等待 ${wait / 1000}s（${list[0]}…）`);
        await sleep(wait);
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const json = await r.json();
      const data = json?.data && typeof json.data === 'object' ? json.data : {};
      cached[key] = data;
      writeFileSync(CACHE, JSON.stringify(cached));
      return data;
    } catch (e) {
      console.warn(`  批次重试 ${attempt}/5（${list[0]}…）：${String(e)}`);
      await sleep(1500 * attempt);
    }
  }
  return null;
}

const amountFixes = [];
let volumeFixes = [];
let failedBatches = 0;
let compared = 0;
for (let i = 0; i < codes.length; i += BATCH) {
  const chunk = codes.slice(i, i + BATCH);
  await sleep(i === 0 ? 0 : 1200); // 免费层约 60 请求/分，主动限速避免 429
  const data = await fetchBatch(chunk.map(symbolOf));
  if (!data) { failedBatches += 1; continue; }
  const ro2 = new DatabaseSync(DB, { readOnly: true });
  for (const [sym, d] of Object.entries(data)) {
    const code = dbCodeOf(sym);
    const ts = d?.timestamp;
    if (!Array.isArray(ts)) continue;
    for (let j = 0; j < ts.length; j += 1) {
      const date = dateOf(ts[j]);
      if (!DAYSET.has(date)) continue;
      const tfAmount = Number(d.amount?.[j]);
      const tfVolume = Number(d.volume?.[j]);
      if (!(tfAmount > 0)) continue;
      const row = ro2.prepare('SELECT amount,volume FROM daily WHERE code=? AND date=?').get(code, date);
      if (!row) continue;
      compared += 1;
      const dbAmount = Number(row.amount);
      if (dbAmount <= 0 || Math.abs(dbAmount - tfAmount) / tfAmount > 0.02) {
        amountFixes.push({ code, date, before: dbAmount, after: Math.round(tfAmount) });
      }
      // 只在「库内量 ≈ TickFlow量×100×100」时判为重复放大，绝不凭感觉改其它票
      const dbVolume = Number(row.volume);
      if (tfVolume > 0 && dbVolume > 0) {
        const k = dbVolume / (tfVolume * 100);
        if (k > 95 && k < 105) {
          volumeFixes.push({ code, date, before: dbVolume, after: Math.round(dbVolume / 100) });
        }
      }
    }
  }
  ro2.close();
  if ((i / BATCH) % 10 === 0) console.log(`  已处理 ${Math.min(i + BATCH, codes.length)}/${codes.length}`);
}
// 成交量单位错误不依赖外部源：volume*close/amount≈100 就是「股被当手又乘100」的硬判据。全库扫一次。
{
  const scan = new DatabaseSync(DB, { readOnly: true });
  volumeFixes = scan.prepare(
    `SELECT code,date,volume,CAST(volume/100 AS INTEGER) AS fixed
       FROM daily WHERE volume>0 AND amount>0 AND close>0
         AND (volume*close/amount)>95 AND (volume*close/amount)<105`,
  ).all().map((r) => ({ code: r.code, date: r.date, before: Number(r.volume), after: Number(r.fixed) }));
  scan.close();
}
console.log(`对拍 ${compared} 行；成交额待修 ${amountFixes.length} 行；成交量单位待修 ${volumeFixes.length} 行；失败批次 ${failedBatches}`);
const byDate = {};
for (const x of amountFixes) byDate[x.date] = (byDate[x.date] ?? 0) + 1;
console.log('成交额待修按日期', JSON.stringify(byDate));
const ratio = amountFixes.map((x) => (x.before > 0 ? x.after / x.before : Infinity));
console.log('修复倍数 min/max', Math.min(...ratio).toFixed(3), Math.max(...ratio).toFixed(3));
console.log('成交额样例', JSON.stringify(amountFixes.slice(0, 5)));
console.log('成交量样例', JSON.stringify(volumeFixes.slice(0, 5)));
if (failedBatches > 0) {
  console.error('存在失败批次，拒绝写库（避免半截修复）');
  process.exit(2);
}
if (!WRITE) { console.log('DRY-RUN 结束，未写库'); process.exit(0); }

const bak = `${DB}.bak-v0973-amount`;
if (existsSync(bak)) { console.error(`备份已存在，拒绝覆盖：${bak}`); process.exit(3); }
copyFileSync(DB, bak);
console.log(`已备份 → ${bak}`);
const rw = new DatabaseSync(DB);
rw.exec('BEGIN');
try {
  const upAmount = rw.prepare('UPDATE daily SET amount=? WHERE code=? AND date=?');
  const upVolume = rw.prepare('UPDATE daily SET volume=? WHERE code=? AND date=?');
  for (const x of amountFixes) upAmount.run(x.after, x.code, x.date);
  for (const x of volumeFixes) upVolume.run(x.after, x.code, x.date);
  rw.exec('COMMIT');
} catch (e) {
  rw.exec('ROLLBACK');
  throw e;
}
rw.close();
console.log(`写入完成：成交额 ${amountFixes.length} 行，成交量 ${volumeFixes.length} 行`);
