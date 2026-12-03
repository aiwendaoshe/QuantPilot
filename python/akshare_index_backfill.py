#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QuantPilot 指数历史数据接入（paper / 离线研究工具）

★ 不接真实资金、不下单、不做交易；只补历史指数行情，不构成投资建议。
★ 默认 --dry-run：只统计「将插入多少行 / 日期跨度 / 口径风险」，不写库。
  只有显式 --no-dry-run 才写 index_daily，且只插入 (index_code,date) 不存在的行，
  参数化 SQL、逐指数 commit，绝不 UPDATE / 覆盖已有行。

口径铁律（不要编造、不要混写）
--------------------------------
1) 新浪 index_zh_daily_sina = 指数**不复权**点位；腾讯 index_zh_daily_tx = **前复权**序列。
   两者口径不同，同一 index_code **禁止**拼在一起，否则历史点位出现不可解释的跳变。
2) index_daily 表本身**没有来源列**（见 src/main/services/dataService.ts:178-183），
   来源只能靠 meta 表的 key 标记：indexDaily.source.<index_code>（如 indexDaily.source.sh000300）。
   - 已有行 + 无来源标记 → 拒绝写入并提示，绝不猜测已有行是哪家源；
   - 已有行 + 标记来源与本次 --source 不一致 → 拒绝混写；
   - 空指数 → 允许首次写入，写库时同时落 meta 标记（后续增量才能继续）。
3) 实证边界（务必先看 dry-run 的 warnings）：
   - sh000985 新浪源只到 2016-06-13，不完整；腾讯源可取 2022 但是前复权，
     不能拿它当「2022 中证全指不复权事实」用于回测结论。
   - 东财 index_zh_hist_em 当前 Push2RateLimitError 限流，本脚本不提供该源。
   - 生产库 index_daily 目前只有 1.000001 的 22 行，无沪深300/中证500/中证全指。

限速：严格串行，每次请求前 sleep（默认 0.35s），失败按 2^n 退避（封顶 8s）。

运行（使用项目隔离环境，勿污染系统 Python）
-------------------------------------------
    python/.venv-akshare/Scripts/python.exe python/akshare_index_backfill.py \
        --db <库路径> --index sh000300 --source sina --start 2026-11-01 --end 2026-12-02 \
        --dry-run --limit 5
"""
import argparse
import json
import math
import sqlite3
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

# 与 Node 侧 dataService / dbPool 保持一致，避免争写锁把 UI 打崩。
BUSY_TIMEOUT_MS = 15000

# 唯一写库语句：INSERT OR IGNORE + 主键 (index_code,date) = 绝不覆盖已有行（参数化）。
INSERT_SQL = (
    "INSERT OR IGNORE INTO index_daily"
    "(index_code, date, open, high, low, close, volume, amount) "
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
)

# 来源标记写在既有 meta(key,value) 表；表名/列名都做存在性检查，不擅自建表。
META_TABLES = ("meta", "index_source_meta", "app_meta")
META_KEY_PREFIX = "indexDaily.source."
MAX_BACKOFF_S = 8.0

# 两源口径说明：始终输出，避免使用者忽略。
RISK_WARNINGS = [
    "口径不可混用：新浪=不复权指数点位；腾讯=前复权序列。同一 index_code 禁止跨源拼接。",
    "腾讯前复权历史点位会随后续除权变动，不是固定历史真值；不可与新浪/东财口径拼接。",
    "sh000985 新浪源仅到 2016-06-13（不完整）；腾讯可取 2022 但为前复权，"
    "不可作为「2022 中证全指不复权」的事实依据。",
    "东财 index_zh_hist_em 当前限流（Push2RateLimitError），本脚本不提供该源。",
    "paper/离线研究工具：不接真实资金、不下单，不构成投资建议。",
]


def log(msg: str) -> None:
    """进度/告警走 stderr，stdout 末尾留给机器可读的 JSON 汇总。"""
    sys.stderr.write(msg + "\n")


def ymd(date_str: str) -> str:
    """库内 YYYY-MM-DD → AKShare 的 YYYYMMDD。"""
    return (date_str or "").replace("-", "")


def std_date(value: Any) -> Optional[str]:
    """把数据源的日期字段（列值或索引）归一为 YYYY-MM-DD，失败返回 None。"""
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


def finite(value: Any) -> Optional[float]:
    """NaN / Inf / 空 / 非数字一律 None：宁可留空，绝不编造。"""
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def pick_column(df: Any, candidates: Tuple[str, ...]) -> Optional[Any]:
    """列名兼容中英文与首尾空格；找不到返回 None。"""
    mapping = {str(c).strip(): c for c in df.columns}
    for name in candidates:
        if name in mapping:
            return mapping[name]
    return None


def normalize_index(raw: str) -> str:
    """--index 归一：sh000300 / SH000300 / 000300 → sh000300（不猜交易所时用 sh）。"""
    s = (raw or "").strip().lower().replace(" ", "")
    if len(s) == 6 and s.isdigit():
        return "sh" + s
    return s


def _rate_limit(sleep_s: float, attempt: int) -> None:
    """每次请求都限速；第 n 次失败后按 2^n 退避（封顶 8s）。串行调用，无并发。"""
    delay = min(sleep_s * (2 ** attempt), MAX_BACKOFF_S)
    if delay > 0:
        time.sleep(delay)


# ---------------------------------------------------------------- meta 来源标记
def has_source_column(conn: sqlite3.Connection) -> bool:
    return any(
        r[1] == "source"
        for r in conn.execute("PRAGMA table_info(index_daily)").fetchall()
    )


def meta_table(conn: sqlite3.Connection) -> Optional[str]:
    """找一张 (key,value) 结构的 meta 表；没有返回 None（不擅自建表）。"""
    existing = {
        r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()
    }
    for name in META_TABLES:
        if name not in existing:
            continue
        cols = [r[1] for r in conn.execute(f"PRAGMA table_info({name})").fetchall()]
        if "key" in cols and "value" in cols:
            return name
    return None


def read_source_mark(
    conn: sqlite3.Connection, code: str,
) -> Tuple[str, Optional[str], Optional[str]]:
    """返回 (判定方式, 已标记来源或 None, 冲突说明或 None)。"""
    if has_source_column(conn):
        marks = [
            str(r[0]).strip()
            for r in conn.execute(
                "SELECT DISTINCT source FROM index_daily "
                "WHERE index_code=? AND source IS NOT NULL AND source<>''",
                (code,),
            ).fetchall()
        ]
        if len(marks) > 1:
            return "column", None, f"index_daily.source 出现多个来源：{marks}"
        return "column", (marks[0] if marks else None), None

    table = meta_table(conn)
    if table:
        row = conn.execute(
            f"SELECT value FROM {table} WHERE key=?", (META_KEY_PREFIX + code,)
        ).fetchone()
        return "meta", (str(row[0]).strip() if row and row[0] else None), None

    return "none", None, "index_daily 无来源列，且库内无 (key,value) meta 表可存标记"


def write_source_mark(conn: sqlite3.Connection, code: str, source: str) -> bool:
    """仅 --no-dry-run 调用：把本次来源落到 meta 表；没有可用 meta 表则跳过（如实报）。"""
    table = meta_table(conn)
    if not table:
        return False
    conn.execute(
        f"INSERT INTO {table}(key,value) VALUES (?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (META_KEY_PREFIX + code, source),
    )
    return True


# ---------------------------------------------------------------- 数据抓取
def _call_with_retry(fn: Any, kwargs: Dict[str, Any], positional: Tuple[Any, ...],
                     sleep_s: float, retries: int, label: str) -> Any:
    """统一限速 + 退避重试；两种调用风格（关键字 / 位置）依次尝试。"""
    last: Optional[Exception] = None
    for attempt in range(retries + 1):
        _rate_limit(sleep_s, attempt)
        try:
            try:
                return fn(**kwargs)
            except TypeError:
                return fn(*positional)
        except Exception as exc:  # noqa: BLE001 - 网络/接口异常统一记录
            last = exc
            if attempt < retries:
                log(f"  warn: {label} 第 {attempt + 1} 次失败：{exc}；退避重试")
    raise RuntimeError(f"{label} 失败：{last}")


def _frame_to_rows(df: Any) -> List[Tuple[str, Optional[float], ...]]:
    """DataFrame → [(date, open, high, low, close, volume, amount), ...]。"""
    if df is None or len(df) == 0:
        return []
    date_col = pick_column(df, ("date", "日期"))
    if date_col is None and df.index.name and "date" in str(df.index.name).lower():
        df = df.reset_index()
        date_col = pick_column(df, ("date", "日期"))
    if date_col is None:
        raise ValueError("返回数据缺少 date/日期列")

    cols = {
        "open": pick_column(df, ("open", "开盘")),
        "high": pick_column(df, ("high", "最高")),
        "low": pick_column(df, ("low", "最低")),
        "close": pick_column(df, ("close", "收盘")),
        "volume": pick_column(df, ("volume", "成交量")),
        "amount": pick_column(df, ("amount", "成交额")),
    }
    out: List[Tuple[str, Optional[float], ...]] = []
    for _, row in df.iterrows():
        day = std_date(row[date_col])
        if not day:
            continue
        vals = tuple(finite(row[c]) if c is not None else None for c in cols.values())
        # close 是指数点位核心字段：缺失/非数则整行丢弃，不写半行。
        if vals[3] is None or vals[3] <= 0:
            continue
        out.append((day, *vals))
    return out


def fetch_sina(ak: Any, symbol: str, sleep_s: float, retries: int) -> List[Tuple[Any, ...]]:
    """新浪指数日线（不复权）。实测 index_zh_daily_sina('sh000300') 可用。"""
    fn = getattr(ak, "index_zh_daily_sina", None)
    if fn is None:
        raise RuntimeError("当前 AKShare 没有 index_zh_daily_sina")
    df = _call_with_retry(fn, {"symbol": symbol}, (symbol,), sleep_s, retries,
                          f"新浪 {symbol}")
    return _frame_to_rows(df)


def fetch_tx(ak: Any, symbol: str, start: str, end: str,
             sleep_s: float, retries: int) -> List[Tuple[Any, ...]]:
    """腾讯指数日线（★前复权）。实测 index_zh_daily_tx('sh000985',...) 可取 2022。"""
    fn = getattr(ak, "index_zh_daily_tx", None)
    if fn is None:
        raise RuntimeError("当前 AKShare 没有 index_zh_daily_tx")
    kwargs = {"symbol": symbol, "start_date": ymd(start), "end_date": ymd(end)}
    positional = (symbol, ymd(start), ymd(end))
    df = _call_with_retry(fn, kwargs, positional, sleep_s, retries, f"腾讯 {symbol}")
    return _frame_to_rows(df)


# ---------------------------------------------------------------- 主流程
def main() -> int:
    ap = argparse.ArgumentParser(
        description="指数历史数据接入（默认 dry-run；paper/离线研究，不构成投资建议）")
    ap.add_argument("--db", required=True, help="生产 SQLite 库路径（只读打开直到 --no-dry-run）")
    ap.add_argument("--index", default="sh000300,sh000905,sh000985",
                    help="逗号分隔指数代码，如 sh000300,sh000905,sh000985")
    ap.add_argument("--source", choices=("sina", "tx"), default="sina",
                    help="数据源：sina=不复权；tx=前复权（不可与 sina 混写）")
    ap.add_argument("--start", default="", help="起始日期 YYYY-MM-DD（含；空=不限）")
    ap.add_argument("--end", default="", help="结束日期 YYYY-MM-DD（含；空=不限）")
    ap.add_argument("--dry-run", dest="dry_run", action="store_true", default=True,
                    help="只统计不写库（默认）")
    ap.add_argument("--no-dry-run", dest="dry_run", action="store_false",
                    help="真正写库（仅确认口径后使用）")
    ap.add_argument("--sleep", type=float, default=0.35, help="每次请求间隔秒（默认 0.35）")
    ap.add_argument("--retries", type=int, default=2, help="单源失败重试次数（默认 2）")
    ap.add_argument("--limit", type=int, default=0, help="每个指数最多插入 N 行（0=不限）")
    args = ap.parse_args()

    for w in RISK_WARNINGS:
        log("WARN " + w)

    try:
        import akshare as ak
    except ImportError:
        print(json.dumps({"error": "akshare 未安装；请用 python/.venv-akshare/Scripts/python.exe 运行"},
                         ensure_ascii=False))
        return 2

    codes: List[str] = []
    for raw in args.index.split(","):
        if not raw.strip():
            continue
        code = normalize_index(raw)
        if code not in codes:
            codes.append(code)
    if not codes:
        print(json.dumps({"error": "--index 为空"}, ensure_ascii=False))
        return 2

    # dry-run 一律只读打开（连 journal 都不产生）；--no-dry-run 才读写打开。
    if args.dry_run:
        from urllib.parse import quote
        ro_uri = "file:" + quote(args.db.replace("\\", "/"), safe="/:") + "?mode=ro"
        conn = sqlite3.connect(ro_uri, uri=True, timeout=BUSY_TIMEOUT_MS / 1000.0)
    else:
        conn = sqlite3.connect(args.db, timeout=BUSY_TIMEOUT_MS / 1000.0)
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    results: List[Dict[str, Any]] = []
    try:
        for code in codes:
            mark_type, existing_source, mark_conflict = read_source_mark(conn, code)
            existing_dates = {
                r[0] for r in conn.execute(
                    "SELECT date FROM index_daily WHERE index_code=?", (code,)
                )
            }
            item: Dict[str, Any] = {
                "index_code": code, "source": args.source,
                "existing_rows": len(existing_dates),
                "source_mark_type": mark_type,
                "existing_source": existing_source,
            }

            # ★ 混写闸门：写入前检查，宁可拒绝也不猜。
            if mark_conflict:
                item.update(status="refused", reason=mark_conflict)
                log(f"  REFUSE {code}：{mark_conflict}")
                results.append(item)
                continue
            if existing_dates and existing_source is None:
                reason = (
                    "index_daily 无来源列且无 meta 标记，已有 "
                    f"{len(existing_dates)} 行无法确认口径；拒绝混写，"
                    "请人工确认/清空后重跑（不编造来源）"
                )
                item.update(status="refused", reason=reason)
                log(f"  REFUSE {code}：{reason}")
                results.append(item)
                continue
            if existing_source is not None and existing_source != args.source:
                reason = (
                    f"已有行标记为 {existing_source}，本次请求 {args.source}；"
                    "新浪(不复权)与腾讯(前复权)口径不可混用，拒绝写入"
                )
                item.update(status="refused", reason=reason)
                log(f"  REFUSE {code}：{reason}")
                results.append(item)
                continue

            # 抓取（限速串行 + 失败退避）。--start/--end 做客户端过滤。
            try:
                if args.source == "sina":
                    rows = fetch_sina(ak, code, args.sleep, args.retries)
                else:
                    if not args.start or not args.end:
                        raise ValueError("腾讯源必须显式给 --start 与 --end（YYYY-MM-DD）")
                    rows = fetch_tx(ak, code, args.start, args.end, args.sleep, args.retries)
            except Exception as exc:  # noqa: BLE001 - 单指数失败不影响其它指数
                item.update(status="failed", reason=str(exc))
                log(f"  FAIL {code}：{exc}")
                results.append(item)
                continue

            fetched = [
                r for r in rows
                if (not args.start or r[0] >= args.start)
                and (not args.end or r[0] <= args.end)
                and r[0] not in existing_dates
            ]
            fetched.sort(key=lambda r: r[0])
            if args.limit > 0:
                fetched = fetched[:args.limit]
            span = [fetched[0][0], fetched[-1][0]] if fetched else []
            item.update(
                status="ok",
                fetched_rows=len(fetched),
                date_span=span,
                would_insert=len(fetched) if args.dry_run else 0,
                inserted_rows=0,
            )

            if args.dry_run:
                log(f"  DRY-RUN {code} 源={args.source} 将插入 {len(fetched)} 行 "
                    f"跨度 {span[0] if span else '-'} ~ {span[1] if span else '-'}")
            else:
                changed = 0
                for r in fetched:
                    cur = conn.execute(INSERT_SQL, (code, *r))
                    changed += max(0, cur.rowcount)
                # 首次写入落来源标记；标记失败也要如实报，不静默当作成功。
                marked = write_source_mark(conn, code, args.source) if changed else False
                conn.commit()  # 逐指数 commit：中途被杀不丢已完成指数
                item.update(inserted_rows=changed, source_mark_written=marked)
                log(f"  WRITE {code} 源={args.source} 插入 {changed} 行 "
                    f"标记写入={marked}")

            results.append(item)
    finally:
        conn.close()

    summary = {
        "db": args.db,
        "dry_run": args.dry_run,
        "source": args.source,
        "range": [args.start, args.end],
        "limit": args.limit,
        "results": results,
        "would_insert_total": sum(r.get("would_insert", 0) for r in results),
        "inserted_total": sum(r.get("inserted_rows", 0) for r in results),
        "warnings": RISK_WARNINGS,
        "note": "paper/离线研究：不接真实资金、不下单，不构成投资建议。",
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
