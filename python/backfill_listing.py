#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""上市/退市事实回填 + 窗口内退市股日 K 补齐（v0.9.40）

为什么单独一个脚本，而不是塞进 baostock_fetcher.py：
    抓取器负责「日常增量拉行情」，本脚本负责「一次性补齐历史全样本」，两者的失败语义不同。
    回填是可重复执行的数据修复动作，需要有独立的核验输出（补了多少、缺口还剩多少）。

背景（静态审计维度 1「幸存者偏差」的根治）：
    stocks 表原先只包含「拉名单那一刻还在市」的标的 → 任何历史胜率都只在存活者上统计。
    实测 baostock query_stock_basic 返回 type=1 共 5566 只（5223 在市 + 343 已退市），
    而库内 5224 只全部是**在市**股票，343 只退市股一只都没有。
    其中退市日 >= 库内日 K 起点（2023-10-09）的有 108 只 —— 这 108 只才是真正污染
    现有回测窗口的样本（它们在窗口内曾经是在市股票，却被系统性排除）。

本脚本做三件事：
    1. 回填全部 A 股的 ipo_date / out_date / list_status（含退市股，退市股会新建行）；
    2. 对「退市日在库内窗口之内」的退市股，补拉窗口内前复权日 K，回测才能真正看到它们；
    3. 打印核验报告：回填前后缺口、窗口内退市股补 K 线成功/失败清单。

用法：
    py -3 python/backfill_listing.py                 # 全量回填 + 补退市股日 K
    py -3 python/backfill_listing.py --no-kline      # 只回填元数据（快，几秒）
    py -3 python/backfill_listing.py --limit 10      # 小样本试跑（只补前 10 只退市股日 K）
    py -3 python/backfill_listing.py --dry-run       # 只统计，不写库

⚠️ 口径声明：
   · 复权用 adjustflag=2（前复权），与库内腾讯 qfq 序列**算法不同源**（baostock 以该股最后交易日
     为基准向前调整，腾讯以最新价为基准）。同一条序列内部收益率自洽，但绝对价位不可跨源比较。
   · preClose 一律由「上一根 K 线的 close」推导（与 Node 侧 pullRunner 同一口径），
     不直接采信数据源的 preclose 字段——前复权序列里它可能是未复权值，会造出假日涨跌停。
   · 成交量单位＝股（baostock 原生即股，与库内约定一致，无需 ×100）。
"""
import argparse
import os
import sqlite3
import sys

A_PREFIXES = ("sh.6", "sz.0", "sz.3", "bj.4", "bj.8")
# 与 Node 侧 dataService 的 busy_timeout 保持一致（毫秒）
BUSY_TIMEOUT_MS = 15000
KLINE_FIELDS = "date,open,high,low,close,volume,amount"


def default_db() -> str:
    base = os.environ.get("APPDATA") or os.path.expanduser("~")
    return os.path.join(base, "quantpilot", "quantpilot.db")


def open_db(path: str) -> sqlite3.Connection:
    if not os.path.exists(path):
        sys.exit(f"错误：数据库不存在 {path}")
    conn = sqlite3.connect(path)
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    migrate(conn)
    return conn


def migrate(conn: sqlite3.Connection) -> None:
    """老库补列，与 Node 侧 dataService.migrate / baostock_fetcher.migrate 同一套列名。"""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(stocks)").fetchall()}
    for name, ddl in (
        ("ipo_date", "ALTER TABLE stocks ADD COLUMN ipo_date TEXT NOT NULL DEFAULT ''"),
        ("out_date", "ALTER TABLE stocks ADD COLUMN out_date TEXT NOT NULL DEFAULT ''"),
        ("list_status", "ALTER TABLE stocks ADD COLUMN list_status INTEGER NOT NULL DEFAULT 1"),
    ):
        if name not in cols:
            conn.execute(ddl)
    conn.commit()


def market_of(code: str) -> str:
    return code.split(".")[0] if "." in code else ""


def fetch_basics(bs):
    """返回全部 A 股上市事实：[{code,name,ipo,out,status}]，含已退市。"""
    rs = bs.query_stock_basic()
    if rs.error_code != "0":
        sys.exit(f"错误：query_stock_basic 失败 {rs.error_code} {rs.error_msg}")
    out = []
    while rs.next():
        d = dict(zip(rs.fields, rs.get_row_data()))
        if (d.get("type") or "1") != "1":
            continue  # 排除指数 / 其它
        code = (d.get("code") or "").strip()
        if not code or not code.startswith(A_PREFIXES):
            continue
        out.append(
            {
                "code": code,
                "name": (d.get("code_name") or "").strip() or code,
                "ipo": (d.get("ipoDate") or "").strip(),
                "out": (d.get("outDate") or "").strip(),
                "status": 1 if (d.get("status") or "1") == "1" else 0,
            }
        )
    return out


def upsert_facts(conn: sqlite3.Connection, facts) -> dict:
    """回填上市事实。已存在的行只更新三列（不覆盖 name/market/industry 的既有值）。"""
    updated = 0
    inserted = 0
    for f in facts:
        row = conn.execute("SELECT 1 FROM stocks WHERE code = ?", (f["code"],)).fetchone()
        if row:
            conn.execute(
                "UPDATE stocks SET ipo_date = ?, out_date = ?, list_status = ? WHERE code = ?",
                (f["ipo"], f["out"], f["status"], f["code"]),
            )
            updated += 1
        else:
            conn.execute(
                "INSERT INTO stocks (code, name, industry, market, ipo_date, out_date, list_status) "
                "VALUES (?, ?, '', ?, ?, ?, ?)",
                (f["code"], f["name"], market_of(f["code"]), f["ipo"], f["out"], f["status"]),
            )
            inserted += 1
    conn.commit()
    return {"updated": updated, "inserted": inserted}


def pull_kline(bs, code: str, start: str, end: str):
    """拉一只股票在 [start, end] 的前复权日 K。返回 [(date,o,h,l,c,vol,amt)]。"""
    rs = bs.query_history_k_data_plus(
        code, KLINE_FIELDS, start_date=start, end_date=end, frequency="d", adjustflag="2"
    )
    if rs.error_code != "0":
        return None, f"{rs.error_code} {rs.error_msg}"
    rows = []
    while rs.next():
        d = dict(zip(rs.fields, rs.get_row_data()))
        date = (d.get("date") or "").strip()
        try:
            close = float(d.get("close") or 0)
        except ValueError:
            continue
        # 停牌行可能只有日期没有价格 → 跳过（不造零价 K 线）
        if not date or close <= 0:
            continue
        def num(k):
            v = (d.get(k) or "").strip()
            try:
                return float(v) if v != "" else 0.0
            except ValueError:
                return 0.0
        rows.append((date, num("open"), num("high"), num("low"), close, num("volume"), num("amount")))
    return rows, None


def write_kline(conn: sqlite3.Connection, code: str, rows) -> int:
    """写日 K；preClose 由上一根 close 推导（前复权序列唯一自洽的做法）。"""
    if not rows:
        return 0
    rows.sort(key=lambda r: r[0])
    # 若库里已该股有更早的 bar，取它做首根的 preClose 基准
    prev = conn.execute(
        "SELECT close FROM daily WHERE code = ? AND date < ? ORDER BY date DESC LIMIT 1",
        (code, rows[0][0]),
    ).fetchone()
    prev_close = float(prev[0]) if prev and prev[0] else rows[0][1] or rows[0][4]
    payload = []
    for date, o, h, l, c, vol, amt in rows:
        payload.append((code, date, o, h, l, c, vol, amt, prev_close))
        prev_close = c
    conn.executemany(
        "INSERT OR REPLACE INTO daily (code,date,open,high,low,close,volume,amount,preClose) "
        "VALUES (?,?,?,?,?,?,?,?,?)",
        payload,
    )
    conn.commit()
    return len(payload)


def report(conn: sqlite3.Connection, window_start: str) -> dict:
    total = conn.execute("SELECT COUNT(*) FROM stocks").fetchone()[0]
    delisted = conn.execute("SELECT COUNT(*) FROM stocks WHERE list_status = 0").fetchone()[0]
    pit = conn.execute(
        "SELECT COUNT(*) FROM stocks WHERE ipo_date <> '' OR out_date <> ''"
    ).fetchone()[0]
    # 窗口内退市股：退市日 >= 日K起点，且库内确有该股日 K
    win_delisted = conn.execute(
        "SELECT COUNT(*) FROM stocks WHERE list_status = 0 AND out_date >= ?", (window_start,)
    ).fetchone()[0]
    win_with_bars = conn.execute(
        "SELECT COUNT(DISTINCT s.code) FROM stocks s JOIN daily d ON d.code = s.code "
        "WHERE s.list_status = 0 AND s.out_date >= ?",
        (window_start,),
    ).fetchone()[0]
    return {
        "stocks_total": total,
        "delisted": delisted,
        "with_point_in_time": pit,
        "window_delisted": win_delisted,
        "window_delisted_with_bars": win_with_bars,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="回填上市/退市事实，并补齐窗口内退市股日 K")
    ap.add_argument("--db", default=default_db(), help="quantpilot.db 路径")
    ap.add_argument("--no-kline", action="store_true", help="只回填元数据，不补退市股日 K")
    ap.add_argument("--limit", type=int, default=0, help="最多补多少只退市股日 K（0=全部）")
    ap.add_argument("--dry-run", action="store_true", help="只统计不写库")
    args = ap.parse_args()

    conn = open_db(args.db)
    window_start = conn.execute("SELECT MIN(date) FROM daily").fetchone()[0] or ""
    print(f"库内日 K 起点：{window_start}")
    before = report(conn, window_start)
    print(f"回填前：{before}")

    try:
        import baostock as bs
    except ImportError:
        sys.exit("错误：未安装 baostock，请先 py -3 -m pip install baostock")

    lg = bs.login()
    if lg.error_code != "0":
        sys.exit(f"错误：baostock 登录失败 {lg.error_code} {lg.error_msg}")
    try:
        facts = fetch_basics(bs)
        print(f"baostock 全量 A 股：{len(facts)} 只（在市 {sum(1 for f in facts if f['status']==1)}"
              f" / 退市 {sum(1 for f in facts if f['status']==0)}）")
        if args.dry_run:
            print("dry-run：不写库，退出")
            return

        res = upsert_facts(conn, facts)
        print(f"上市事实回填：更新 {res['updated']} 行、新建 {res['inserted']} 行")

        if not args.no_kline:
            targets = [
                f for f in facts
                if f["status"] == 0 and f["out"] and window_start and f["out"] >= window_start
            ]
            targets.sort(key=lambda f: f["code"])
            if args.limit > 0:
                targets = targets[: args.limit]
            print(f"待补日 K 的窗口内退市股：{len(targets)} 只（区间 {window_start} ~ 各自退市日）")
            ok = 0
            fail = []
            for i, f in enumerate(targets, 1):
                rows, err = pull_kline(bs, f["code"], window_start, f["out"])
                if err:
                    fail.append((f["code"], f["name"], err))
                    print(f"  [{i}/{len(targets)}] ✗ {f['code']} {f['name']}：{err}")
                    continue
                if not rows:
                    fail.append((f["code"], f["name"], "无数据"))
                    print(f"  [{i}/{len(targets)}] ✗ {f['code']} {f['name']}：无数据")
                    continue
                n = write_kline(conn, f["code"], rows)
                ok += 1
                print(f"  [{i}/{len(targets)}] ✓ {f['code']} {f['name']} 写入 {n} 根")
            print(f"退市股日 K：成功 {ok} 只、失败 {len(fail)} 只")
            for c, n, e in fail[:20]:
                print(f"    失败明细：{c} {n} → {e}")
    finally:
        bs.logout()
        conn.close()

    conn = open_db(args.db)
    after = report(conn, window_start)
    conn.close()
    print(f"回填后：{after}")
    gap = after["window_delisted"] - after["window_delisted_with_bars"]
    print(
        "核验："
        f"时点事实覆盖 {after['with_point_in_time']}/{after['stocks_total']} 只；"
        f"窗口内退市股 {after['window_delisted']} 只，其中已有日 K {after['window_delisted_with_bars']} 只，"
        f"缺口 {gap} 只"
    )
    if gap > 0:
        print("⚠️ 仍有缺口：这些标的在回测窗口内会缺失，结论须如实注明（不要假装已消除幸存者偏差）")
        sys.exit(2)


if __name__ == "__main__":
    main()
