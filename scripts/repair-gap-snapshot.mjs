/**
 * v0.9.74：用腾讯收盘快照补齐 12-03 缺口（三免费源同时被风控时的应急补数）。
 *
 * 数据诚实性铁律（与 v0.9.73 pullRunner 一致）：
 *  ① 只补「库内已有 12-02、缺 12-03」的标的；
 *  ② 快照必须有时间戳且 ≥15:05（收盘终值，盘中值绝不冒充）；
 *  ③ 快照日期必须 == 目标日 2026-12-03；
 *  ④ **前复权一致性门禁**：库内 12-02 的 qfq close 必须 == 快照 preClose（容差 0.02），
 *     否则说明当日有除权/口径漂移，整只跳过（不用不复权价格污染 qfq 库）；
 *  ⑤ volume 单位按「amount ÷ 现价 ≈ 股数」推断（科创 CDR 689009 的坑）；
 *  ⑥ amount 用快照真实值（万元→元），不估算；
 *  ⑦ 只 INSERT 缺失行，绝不覆盖任何已有行。
 *
 * 用法：node scripts/repair-gap-snapshot.mjs            （演练）
 *       node scripts/repair-gap-snapshot.mjs --write    （真写，自动备份）
 */
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const DB = 'C:/Users/Administrator/AppData/Roaming/quantpilot/quantpilot.db';
const WRITE = process.argv.includes('--write');
const TARGET = '2026-12-03';
const PREV = '2026-12-02';

if (WRITE) {
  const bak = DB + '.bak-v0974-snapshot';
  if (!existsSync(bak)) copyFileSync(DB, bak);
  console.log('备份:', bak);
}

const db = new DatabaseSync(DB, { readOnly: !WRITE });
const gaps = db.prepare(`
  SELECT d.code, d.close AS prevClose FROM daily d
  WHERE d.date=? AND NOT EXISTS (SELECT 1 FROM daily x WHERE x.code=d.code AND x.date=?)
  ORDER BY d.code
`).all(PREV, TARGET);
console.log(`缺口标的: ${gaps.length} 只（${PREV} 有、${TARGET} 无）`);

// 腾讯快照分批拉取（qt.gtimg.cn，每批 200 只）
const qcode = (c) => c.replace('.', '');
async function fetchSnapshot(codes) {
  const url = 'https://qt.gtimg.cn/q=' + codes.map(qcode).join(',');
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 QuantPilot/0.9.74' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const text = new TextDecoder('gbk').decode(buf);
  const out = [];
  for (const line of text.split(';')) {
    const m = line.match(/v_([a-z]{2}\d{6})="([^"]+)"/);
    if (!m) continue;
    const a = m[2].split('~');
    if (a.length < 40) continue;
    const code = m[1].slice(0, 2) + '.' + m[1].slice(2);
    out.push({
      code, name: a[1], close: Number(a[3]), preClose: Number(a[4]),
      open: Number(a[5]), volumeLots: Number(a[6]),
      high: Number(a[33]), low: Number(a[34]),
      snapshotAt: a[30], amountWan: Number(a[37]),
    });
  }
  return out;
}

let inserted = 0, skippedStale = 0, skippedAdjust = 0, skippedBad = 0, noSnap = 0;
const samples = [];
const BATCH = 200;
for (let i = 0; i < gaps.length; i += BATCH) {
  const chunk = gaps.slice(i, i + BATCH);
  let snaps = [];
  try { snaps = await fetchSnapshot(chunk.map((g) => g.code)); }
  catch (e) { console.log(`  批次 ${i} 快照失败: ${String(e)}`); continue; }
  const byCode = new Map(snaps.map((s) => [s.code, s]));
  for (const g of chunk) {
    const s = byCode.get(g.code);
    if (!s) { noSnap += 1; continue; }
    // ②③ 收盘终值门禁
    if (!s.snapshotAt || s.snapshotAt.length < 12 || s.snapshotAt.slice(0, 8) !== TARGET.replace(/-/g, '') || s.snapshotAt.slice(8, 12) < '1505') {
      skippedStale += 1; continue;
    }
    if (!(s.close > 0) || !(s.amountWan > 0)) { skippedBad += 1; continue; }
    // ④ 前复权一致性门禁：库内昨收 == 快照昨收
    if (Math.abs(g.prevClose - s.preClose) > 0.02) {
      skippedAdjust += 1;
      if (samples.length < 12) samples.push(`${g.code}: 昨收口径不符 库内${g.prevClose} vs 快照${s.preClose}`);
      continue;
    }
    // ⑤ 量单位推断：腾讯科创 CDR 给「股」，其余给「手」
    const amount = s.amountWan * 10000;
    const sharesByAmount = amount / s.close;
    const volume = sharesByAmount / Math.max(1, s.volumeLots) > 50 ? sharesByAmount : s.volumeLots * 100;
    const ins = db.prepare(`INSERT OR IGNORE INTO daily(code,date,open,high,low,close,volume,amount,preClose,fetched_date)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    if (WRITE) {
      const r = ins.run(g.code, TARGET, s.open, s.high, s.low, s.close, volume, amount, s.preClose, new Date().toISOString());
      inserted += r.changes;
    } else inserted += 1;
  }
  console.log(`  进度 ${Math.min(i + BATCH, gaps.length)}/${gaps.length} 应插 ${inserted} 非终值跳过 ${skippedStale} 口径跳过 ${skippedAdjust} 无快照 ${noSnap}`);
}

const cover = db.prepare("SELECT date,count(*) n FROM daily WHERE date>='2026-12-01' GROUP BY date ORDER BY date").all();
console.log('补齐结果:', JSON.stringify({ inserted, skippedStale, skippedAdjust, skippedBad, noSnap, samples }));
console.log('最新覆盖:', JSON.stringify(cover));
console.log('integrity:', db.prepare('PRAGMA integrity_check').get());
db.close();
