#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QuantPilot 历史成交额（amount）一次性补全脚本 —— 数据管道改造 2。

背景
----
生产库 daily.amount 的 0 表示「数据源未提供」（腾讯日 K 不返回成交额，
Node 写库对缺失固定写 0），不是「当日零成交」。本脚本用 AKShare 的**真实
成交额**把这部分缺口补上，只写 amount 一列，不动 OHLCV / preClose / 复权口径。

★ 不接真实资金、不下单、不做交易；只修历史数据质量。不构成投资建议。
★ 绝不写 volume×close 之类的估算值：估算一旦混入 amount 就无法与真值区分，
  会污染成交额门槛、量能因子与回测。宁可跳过，也不造假。
★ 默认 --dry-run：只统计、不写库；加 --no-dry-run 才真正 UPDATE。
★ 只更新 (amount IS NULL OR amount<=0) 的行，绝不覆盖已有真值。

数据源（严格串行，禁止并发/轰炸）
---------------------------------
1) 【默认首选】新浪：ak.stock_zh_a_hist_sina(symbol='sh600000', ..., adjust='') 的 amount 列。
   本机实测东方财富 push2 出口 IP 被限流，新浪可用且直接返回真实成交额（元）。
2) 失败轮换东方财富：ak.stock_zh_a_hist_em(symbol, period='daily', ..., adjust='')。
   ★ AKShare 1.20.46+ 已改名：stock_zh_a_hist→stock_zh_a_hist_em、
     stock_zh_a_daily→stock_zh_a_hist_sina；脚本对老版本保留别名回退。
每次请求前 time.sleep（默认 0.35s，可配），失败按 2^n 指数退避（上限 8s）。

单位校验
--------
用**库里已有的真值**做锚：对同一只股票、同一批日期比较 fetched_amount /
db_amount 的中位数。≈1 判为「元」才采用；≈1000 判为「疑似千元」→ 跳过该股
并记录；锚点不足或比值落在其它区间 → 同样跳过记录。不做任何单位换算。

运行（使用项目隔离环境，勿污染系统 Python）
-------------------------------------------
    python/.venv-akshare/Scripts/python.exe python/akshare_amount_backfill.py \
        --db <库路径> --dry-run --limit 3
"""
import argparse
import json
import math
import sqlite3
import statistics
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

# 与 Node 侧 dataService / baostock_fetcher.py 保持一致，避免争写锁把 UI 打崩。
BUSY_TIMEOUT_MS = 15000

# 唯一写库语句：只改 amount，且只改缺失行（参数化，杜绝注入）。
UPDATE_SQL = "UPDATE daily SET amount=? WHERE code=? AND date=? AND (amount IS NULL OR amount<=0)"

# 单位判定阈值：中位比落在 [0.5, 2.0] 视为元；[500, 2000] 视为千元（跳过）。
MIN_ANCHORS = 3
ANCHOR_PADDING_DAYS = 45
YUAN_RATIO_RANGE = (0.5, 2.0)
KILO_RATIO_RANGE = (500.0, 2000.0)
MAX_BACKOFF_S = 8.0


def log(msg: str) -> None:
    """进度/告警走 stderr，stdout 末尾留给机器可读的 JSON 汇总。"""
    sys.stderr.write(msg + "\n")


def normalize_db_code(raw: str) -> str:
    """把 --codes 的多种写法归一到库内格式 sh.600000 / sz.000001。"""
    s = (raw or "").strip().lower().replace(" ", "")
    if "." in s:
        prefix, num = s.split(".", 1)
        if prefix in ("sh", "sz", "bj") and len(num) == 6 and num.isdigit():
            return f"{prefix}.{num}"
        return s
    if len(s) > 6 and s[:2] in ("sh", "sz", "bj") and s[2:].isdigit():
        return f"{s[:2]}.{s[2:]}"
    if len(s) == 6 and s.isdigit():
        prefix = "sh" if s[0] == "6" else ("sz" if s[0] in ("0", "3") else "bj")
        return f"{prefix}.{s}"
    return s


def to_hist_symbol(db_code: str) -> str:
    """东方财富 stock_zh_a_hist 只认 6 位数字。"""
    return db_code.split(".")[-1]


def to_sina_symbol(db_code: str) -> str:
    """新浪 stock_zh_a_daily 认 sh600000 / sz000001。"""
    return db_code.replace(".", "")


def ymd(date_str: str) -> str:
    """库内 YYYY-MM-DD → AKShare 的 YYYYMMDD。"""
    return (date_str or "").replace("-", "")


def shift_date(date_str: str, days: int) -> str:
    """库内日期前后平移，用来多取一段真值做单位校验锚点。"""
    try:
        from datetime import datetime, timedelta
        return (datetime.strptime(date_str[:10], "%Y-%m-%d")
                + timedelta(days=days)).strftime("%Y-%m-%d")
    except (ValueError, OverflowError):
        return date_str


def std_date(value: Any) -> Optional[str]:
    """把数据源的日期字段归一为 YYYY-MM-DD，失败返回 None。"""
    if value is None:
        return None
    s = str(value).strip()
    if not s or s.lower() in ("nan", "none", "nat"):
        return None
    s = s.split(" ")[0]
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:]}"
    try:
        return time.strftime("%Y-%m-%d", time.strptime(s[:10], "%Y-%m-%d"))
    except ValueError:
        return None


def pick_column(df: Any, candidates: Tuple[str, ...]) -> Optional[Any]:
    """列名兼容中英文与首尾空格；找不到返回 None。"""
    mapping = {str(c).strip(): c for c in df.columns}
    for name in candidates:
        if name in mapping:
            return mapping[name]
    return None


def _rate_limit(sleep_s: float, attempt: int) -> None:
    """每次请求都限速；第 n 次失败后按 2^n 退避（封顶 8s）。串行调用，无并发。"""
    delay = min(sleep_s * (2 ** attempt), MAX_BACKOFF_S)
    if delay > 0:
        time.sleep(delay)


def _to_amount_map(df: Any, date_col: Any, amount_col: Any) -> Dict[str, float]:
    out: Dict[str, float] = {}
    for _, row in df.iterrows():
        day = std_date(row[date_col])
        if not day:
            continue
        try:
            amount = float(row[amount_col])
        except (TypeError, ValueError):
            continue  # '-' / '' / NaN 字符串一律丢弃，不推测
        if not math.isfinite(amount) or amount <= 0:
            continue
        out[day] = amount
    return out


def _ak_func(ak: Any, new_name: str, old_name: str) -> Any:
    """兼容 AKShare 1.20.46+ 改名；两个名字都没有时抛清晰错误。"""
    fn = getattr(ak, new_name, None) or getattr(ak, old_name, None)
    if fn is None:
        raise RuntimeError(f"当前 AKShare 版本既没有 {new_name} 也没有 {old_name}")
    return fn


def fetch_eastmoney(
    ak: Any, db_code: str, start: str, end: str, sleep_s: float, retries: int,
) -> Tuple[Dict[str, float], str]:
    """东方财富日 K 的「成交额」（元）。失败抛异常，由主流程轮换新浪。"""
    symbol = to_hist_symbol(db_code)
    fn = _ak_func(ak, "stock_zh_a_hist_em", "stock_zh_a_hist")
    last_error: Optional[Exception] = None
    for attempt in range(retries + 1):
        _rate_limit(sleep_s, attempt)
        try:
            df = fn(
                symbol=symbol, period="daily",
                start_date=ymd(start), end_date=ymd(end), adjust="",
            )
            if df is None or len(df) == 0:
                raise ValueError("东方财富日 K 返回空数据")
            date_col = pick_column(df, ("日期", "date"))
            amount_col = pick_column(df, ("成交额", "amount"))
            if date_col is None or amount_col is None:
                raise ValueError("返回列缺少 日期/成交额")
            result = _to_amount_map(df, date_col, amount_col)
            if not result:
                raise ValueError("无有效成交额行")
            return result, "eastmoney"
        except Exception as exc:  # noqa: BLE001 - 网络/接口异常统一轮换
            last_error = exc
            if attempt < retries:
                log(f"  warn: 东方财富 {symbol} 第 {attempt + 1} 次失败：{exc}；退避重试")
    raise RuntimeError(f"东方财富 {symbol} 失败：{last_error}")


def fetch_sina(
    ak: Any, db_code: str, start: str, end: str, sleep_s: float, retries: int,
) -> Tuple[Dict[str, float], str]:
    """新浪日 K 的 amount 列；本机实测可用，作为默认首选源。"""
    symbol = to_sina_symbol(db_code)
    fn = _ak_func(ak, "stock_zh_a_hist_sina", "stock_zh_a_daily")
    last_error: Optional[Exception] = None
    for attempt in range(retries + 1):
        _rate_limit(sleep_s, attempt)
        try:
            df = fn(
                symbol=symbol, start_date=ymd(start), end_date=ymd(end), adjust="",
            )
            if df is None or len(df) == 0:
                raise ValueError("新浪日 K 返回空数据")
            date_col = pick_column(df, ("date", "日期"))
            if date_col is None and df.index.name and "date" in str(df.index.name).lower():
                df = df.reset_index()
                date_col = pick_column(df, ("date", "日期"))
            amount_col = pick_column(df, ("amount", "成交额"))
            if date_col is None or amount_col is None:
                raise ValueError("返回列缺少 date/amount")
            result = _to_amount_map(df, date_col, amount_col)
            if not result:
                raise ValueError("无有效成交额行")
            return result, "sina"
        except Exception as exc:  # noqa: BLE001 - 兜底源失败则记录跳过
            last_error = exc
            if attempt < retries:
                log(f"  warn: 新浪 {symbol} 第 {attempt + 1} 次失败：{exc}；退避重试")
    raise RuntimeError(f"新浪 {symbol} 失败：{last_error}")


def validate_unit(
    fetched: Dict[str, float], truth: Dict[str, float],
) -> Tuple[bool, str]:
    """用库内真值锚点判断 fetched 的单位；可疑则跳过，绝不换算猜测。"""
    common = sorted(set(fetched) & set(truth))
    if len(common) < MIN_ANCHORS:
        return False, f"真值锚点不足({len(common)}<{MIN_ANCHORS})，无法校验单位"
    ratios = [fetched[d] / truth[d] for d in common if truth[d] > 0]
    if not ratios:
        return False, "无可比真值"
    median = statistics.median(ratios)
    if YUAN_RATIO_RANGE[0] <= median <= YUAN_RATIO_RANGE[1]:
        return True, f"元(中位比{median:.3f})"
    if KILO_RATIO_RANGE[0] <= median <= KILO_RATIO_RANGE[1]:
        return False, f"疑似千元(中位比{median:.3f})，跳过不换算"
    return False, f"单位可疑(中位比{median:.3f})，跳过不猜测"


def coverage(conn: sqlite3.Connection, codes: List[str]) -> Dict[str, Any]:
    """统计范围内的总行数与 amount>0 行数。codes 为空表示全库。"""
    where = ""
    params: List[str] = []
    if codes:
        marks = ",".join("?" for _ in codes)
        where = f" WHERE code IN ({marks})"
        params = list(codes)
    row = conn.execute(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN amount IS NOT NULL AND amount>0 "
        f"THEN 1 ELSE 0 END), 0) FROM daily{where}",
        params,
    ).fetchone()
    total, covered = int(row[0]), int(row[1])
    return {
        "total": total,
        "covered": covered,
        "pct": round(covered * 100.0 / total, 2) if total else 0.0,
    }


def missing_dates(
    conn: sqlite3.Connection, code: str, start: Optional[str], end: Optional[str],
) -> List[str]:
    sql = "SELECT date FROM daily WHERE code=? AND (amount IS NULL OR amount<=0)"
    params: List[str] = [code]
    if start:
        sql += " AND date>=?"
        params.append(start)
    if end:
        sql += " AND date<=?"
        params.append(end)
    sql += " ORDER BY date"
    return [r[0] for r in conn.execute(sql, params).fetchall()]


def truth_amounts(
    conn: sqlite3.Connection, code: str, start: str, end: str,
) -> Dict[str, float]:
    rows = conn.execute(
        "SELECT date, amount FROM daily "
        "WHERE code=? AND amount IS NOT NULL AND amount>0 AND date>=? AND date<=?",
        (code, start, end),
    ).fetchall()
    return {r[0]: float(r[1]) for r in rows}


def select_codes(
    conn: sqlite3.Connection, raw_codes: str, limit: int,
) -> List[str]:
    if raw_codes.strip():
        requested = [normalize_db_code(c) for c in raw_codes.split(",") if c.strip()]
    else:
        # 没有显式 --codes 时，只挑「确实有缺失行」的股票，省请求。
        requested = [
            r[0] for r in conn.execute(
                "SELECT code FROM daily WHERE amount IS NULL OR amount<=0 "
                "GROUP BY code ORDER BY code",
            ).fetchall()
        ]
    existing = {r[0] for r in conn.execute("SELECT code FROM daily").fetchall()}
    codes = [c for c in requested if c in existing]
    absent = [c for c in requested if c not in existing]
    for code in absent:
        log(f"  warn: {code} 不在库内，跳过")
    return codes[:limit] if limit > 0 else codes


def main() -> int:
    ap = argparse.ArgumentParser(description="AKShare 真实成交额补全（只补 amount，默认 dry-run）")
    ap.add_argument("--db", required=True, help="生产 SQLite 库路径")
    ap.add_argument("--dry-run", dest="dry_run", action="store_true", default=True,
                    help="只统计不写库（默认）")
    ap.add_argument("--no-dry-run", dest="dry_run", action="store_false",
                    help="真正写库（仅在确认单位校验通过后使用）")
    ap.add_argument("--limit", type=int, default=0, help="最多处理 N 只股票（0=不限）")
    ap.add_argument("--codes", default="", help="逗号分隔代码，支持 sh.600000 / sh600000 / 600000")
    ap.add_argument("--start", default="", help="起始日期 YYYY-MM-DD（默认取缺失行范围）")
    ap.add_argument("--end", default="", help="结束日期 YYYY-MM-DD（默认取缺失行范围）")
    ap.add_argument("--sleep", type=float, default=0.35, help="每次请求间隔秒（默认 0.35）")
    ap.add_argument("--retries", type=int, default=2, help="单源失败重试次数（默认 2）")
    ap.add_argument("--source", choices=("auto", "sina", "eastmoney"), default="auto",
                    help="首选源；auto=新浪优先（本机东财被限流），默认 auto")
    args = ap.parse_args()

    try:
        import akshare as ak
    except ImportError:
        print(json.dumps({"error": "akshare 未安装；请用 python/.venv-akshare/Scripts/python.exe 运行"},
                         ensure_ascii=False))
        return 2

    conn = sqlite3.connect(args.db)
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    try:
        codes = select_codes(conn, args.codes, args.limit)
        before = coverage(conn, codes)
        log(f"info: 目标 {len(codes)} 只，当前覆盖率 {before['covered']}/{before['total']} "
            f"= {before['pct']}%（dry_run={args.dry_run}）")

        would_update = 0
        updated = 0
        sources = {"eastmoney": 0, "sina": 0}
        skipped: List[Dict[str, str]] = []
        failed: List[Dict[str, str]] = []

        for index, code in enumerate(codes, 1):
            missing = missing_dates(conn, code, args.start or None, args.end or None)
            if not missing:
                skipped.append({"code": code, "reason": "noMissingRows"})
                continue
            start = args.start or missing[0]
            end = args.end or missing[-1]
            # 多取一段带真实 amount 的历史，给单位校验提供锚点；
            # 只有命中 missing_set 的日期才会被补写，扩展窗口不扩大写入范围。
            anchor_start = shift_date(start, -ANCHOR_PADDING_DAYS)
            anchor_end = shift_date(end, ANCHOR_PADDING_DAYS)

            fetched: Dict[str, float] = {}
            source = ""
            sina_first = args.source in ("auto", "sina")
            first_name = "新浪" if sina_first else "东方财富"
            second_name = "东方财富" if sina_first else "新浪"
            try:
                if sina_first:
                    fetched, source = fetch_sina(
                        ak, code, anchor_start, anchor_end, args.sleep, args.retries,
                    )
                else:
                    fetched, source = fetch_eastmoney(
                        ak, code, anchor_start, anchor_end, args.sleep, args.retries,
                    )
            except Exception as first_error:  # noqa: BLE001 - 轮换下一源
                if args.source != "auto":
                    failed.append({"code": code, "reason": f"{first_name}失败: {first_error}"})
                    continue
                log(f"  warn: {code} {first_name}最终失败（{first_error}），轮换{second_name}")
                try:
                    if sina_first:
                        fetched, source = fetch_eastmoney(
                            ak, code, anchor_start, anchor_end, args.sleep, args.retries,
                        )
                    else:
                        fetched, source = fetch_sina(
                            ak, code, anchor_start, anchor_end, args.sleep, args.retries,
                        )
                except Exception as second_error:  # noqa: BLE001 - 串行跳过
                    failed.append({"code": code, "reason": f"bothSourcesFailed: {second_error}"})
                    continue
            sources[source] = sources.get(source, 0) + 1

            ok, unit_note = validate_unit(
                fetched, truth_amounts(conn, code, anchor_start, anchor_end),
            )
            if not ok:
                skipped.append({"code": code, "reason": unit_note})
                log(f"  warn: {code} 单位校验未通过：{unit_note}")
                continue

            missing_set = set(missing)
            candidates = [(amount, code, day) for day, amount in fetched.items()
                          if day in missing_set]
            if not candidates:
                skipped.append({"code": code, "reason": "noMatchingDates"})
                continue

            if args.dry_run:
                would_update += len(candidates)
            else:
                changed = 0
                for amount, c, day in candidates:
                    cur = conn.execute(UPDATE_SQL, (amount, c, day))
                    changed += max(0, cur.rowcount)
                conn.commit()  # 逐只提交：中途被杀不会丢已完成的标的
                updated += changed

            log(f"  progress {index}/{len(codes)} {code} "
                f"源={source} 单位={unit_note} 命中={len(candidates)} "
                f"{'dry-run' if args.dry_run else 'written'}")

        after = coverage(conn, codes)
        summary = {
            "db": args.db,
            "dry_run": args.dry_run,
            "requested": len(codes),
            "coverage_before": before,
            "coverage_after": after,
            "would_update": would_update,
            "updated_rows": updated,
            "sources": sources,
            "skipped_count": len(skipped),
            "failed_count": len(failed),
            "skipped": skipped[:50],
            "failed": failed[:50],
            "note": "只补 amount 真值；不接真实资金、不下单，不构成投资建议。",
        }
        log(f"info: 覆盖率 {before['pct']}% → {after['pct']}%"
            f"（{'预计可补' if args.dry_run else '已写入'} "
            f"{would_update if args.dry_run else updated} 行）")
        print(json.dumps(summary, ensure_ascii=False))
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
