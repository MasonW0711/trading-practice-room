#!/usr/bin/env python3
"""下載公開行情、更新 SQLite，重建離線 HTML。只用 Python 標準函式庫與 curl。"""
import argparse
from base64 import b64encode
from collections import Counter
from contextlib import closing
import csv
from datetime import date, datetime, time, timedelta
import gzip
import hashlib
from html import unescape
import io
import json
import math
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
from zoneinfo import ZoneInfo
import zipfile
import data_stock as stock_data

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
RAW = DATA / "raw"
TMP = ROOT / "tmp"
HTML_OUTPUT = ROOT / "index.html"
# 本機雙擊用別名；GitHub Pages 讀的是 index.html。
HTML_ALIAS = ROOT / "手單練習室_v1_20261231.html"
DEFAULT_HTML_DAYS = 45
DEFAULT_DB_DAYS = 60
HTML_SIZE_LIMIT = 5_000_000
MARKETS = DATA / "markets"
TAIPEI = ZoneInfo("Asia/Taipei")
NY = ZoneInfo("America/New_York")
TAIFEX = "https://www.taifex.com.tw/cht/3/dlFutPrevious30DaysSalesData"
TX_ARCHIVE = r"https://www\.taifex\.com\.tw/file/taifex/Dailydownload/DailydownloadCSV/Daily_\d{4}_\d{2}_\d{2}\.zip"
TX_REPORT = "https://www.taifex.com.tw/cht/3/futDailyMarketReport"
TX_DAILY = re.compile(r"Daily_(\d{4}_\d{2}_\d{2})\.zip")
TX_SETTLEMENT = re.compile(r"TX_Settlement_(\d{4}_\d{2}_\d{2})\.html")
YAHOO_SYMBOLS = ("NQ", "ES", "CL", "GC")
YAHOO_SEGMENT = re.compile(r"Yahoo_(NQ|ES|CL|GC)_(\d{10})_(\d{10})_[0-9a-f]+\.json")
YAHOO_LOOKBACK_DAYS = 30
TICKS = {"NQ": 0.25, "ES": 0.25, "CL": 0.01, "GC": 0.1, "TX": 1}
SOURCES = {s: f"Yahoo Finance {s}=F" for s in TICKS if s != "TX"}
SOURCES["TX"] = "臺灣期貨交易所｜前30個交易日期貨每筆成交資料"

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    symbol TEXT, id TEXT, day TEXT, section TEXT, first_minute INTEGER,
    last_minute INTEGER, contract TEXT, source TEXT, PRIMARY KEY(symbol, id)
);
CREATE TABLE IF NOT EXISTS minute_bars (
    symbol TEXT, session TEXT, minute INTEGER, open REAL, high REAL, low REAL,
    close REAL, volume INTEGER, PRIMARY KEY(symbol, session, minute),
    FOREIGN KEY(symbol, session) REFERENCES sessions(symbol, id)
);
CREATE TABLE IF NOT EXISTS imports (name TEXT PRIMARY KEY, sha256 TEXT);
CREATE TABLE IF NOT EXISTS tx_paths (
    symbol TEXT NOT NULL DEFAULT 'TX' CHECK (symbol = 'TX'), session TEXT NOT NULL,
    minute INTEGER NOT NULL, ticks BLOB NOT NULL, PRIMARY KEY(symbol, session, minute),
    FOREIGN KEY(symbol, session, minute) REFERENCES minute_bars(symbol, session, minute) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS tx_settlements (
    day TEXT, contract TEXT, settlement INTEGER NOT NULL, volume INTEGER NOT NULL,
    PRIMARY KEY(day, contract)
);
"""


class YahooRejected(ValueError):
    pass


def fetch(url):
    return subprocess.check_output(
        ["curl", "-q", "-sSL", "--fail-with-body", "--retry", "1", "--max-time", "25",
         "-A", "Mozilla/5.0", url], stderr=subprocess.PIPE
    )


def atomic(path, data):
    # 暫存與成品同一顆磁碟，重打包中斷時舊版仍可用。
    with tempfile.NamedTemporaryFile(dir=TMP, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(data)
            file.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def yahoo_windows(now):
    end = int(now.timestamp()) // 60 * 60
    earliest = end - YAHOO_LOOKBACK_DAYS * 86400 + 60
    while end > earliest:
        boundary = datetime.fromtimestamp(end, NY).date() - timedelta(days=7)
        start = minute_for(boundary, time(18), NY) * 60
        if end - start > 7 * 86400:
            start = minute_for(boundary + timedelta(days=1), time(18), NY) * 60
        start = max(start, earliest)
        yield start, end
        end = start


def save_yahoo_response(symbol, host, data):
    if not data:
        return {}
    label = hashlib.sha256(data).hexdigest()[:16]
    path = RAW / f"Yahoo_Response_{symbol}_{host}_{label}.json"
    if not path.exists():
        atomic(path, data)
    return {"response_file": path.name, "bytes": len(data)}


def fetch_yahoo(symbol, now, window=None, *, range_value="192h"):
    query = f"range={range_value}" if window is None else f"period1={window[0]}&period2={window[1]}"
    record = {"query": query, "attempts": []}
    if window:
        record["period1"], record["period2"] = (
            datetime.fromtimestamp(stamp, NY).isoformat() for stamp in window
        )
    attempts = record["attempts"]
    for host in ("query1", "query2"):
        url = f"https://{host}.finance.yahoo.com/v8/finance/chart/{symbol}=F?interval=1m&{query}"
        attempt = {"host": host, "raw_rows": 0, "accepted_rows": 0, "excluded": {}}
        data = None
        try:
            data = fetch(url)
            batches = list(yahoo_sessions(symbol, data, window, attempt))
        except subprocess.CalledProcessError as exc:
            data = exc.output
            detail = (exc.stderr or b"").decode(errors="replace").strip().splitlines()
            attempt.update(status="error", detail=detail[-1] if detail else str(exc))
            try:
                description = json.loads(exc.output)["chart"]["error"]["description"]
            except (ValueError, KeyError, TypeError):
                description = None
            if description:
                attempt.update(status="rejected", detail=description)
        except YahooRejected as exc:
            attempt.update(status="rejected", detail=str(exc))
        except (ValueError, KeyError, TypeError, IndexError, OSError) as exc:
            attempt.update(status="error", detail=str(exc))
        else:
            if batches:
                label = hashlib.sha256(data).hexdigest()[:10]
                period = f"{window[0]}_{window[1]}" if window else f"{now:%Y%m%d}"
                path = RAW / f"Yahoo_{symbol}_{period}_{label}.json"
                if not path.exists():
                    atomic(path, data)
                attempts.append(dict(attempt, status="ok", response_file=path.name, bytes=len(data)))
                return dict(record, status="ok", days=len(batches), raw_file=path.name)
            detail = "回應沒有 timestamp 或為空陣列" if not attempt["raw_rows"] else "所有資料列未通過入庫規則"
            attempt.update(status="empty", detail=detail)
        attempt.update(save_yahoo_response(symbol, host, data))
        attempts.append(attempt)
    statuses = {attempt["status"] for attempt in attempts}
    status = "rejected" if "rejected" in statuses else "empty" if "empty" in statuses else "error"
    return dict(record, status=status, days=0)


def tx_settlement_rows(day, raw):
    page = raw.decode("utf-8")
    body = page.partition("dataStart")[2].partition("dataEnd")[0]
    if "一般交易時段行情表" not in body:
        return {}
    if day.strftime("%Y/%m/%d") not in body or "結算價" not in body:
        raise ValueError("期交所日行情日期或結算價欄位不符")
    values = {}
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", body, flags=re.I | re.S):
        cells = [unescape(re.sub("<[^>]*>", "", cell)).strip().replace(",", "")
                 for cell in re.findall(r"<td\b[^>]*>(.*?)</td>", row, flags=re.I | re.S)]
        if len(cells) <= 11 or cells[0] != "TX" or not re.fullmatch(r"\d{6}", cells[1]):
            continue
        if cells[11].isdigit() and int(cells[11]) > 0:
            values[cells[1]] = int(cells[11]), int(cells[9]) if cells[9].isdigit() else 0
    if not values:
        raise ValueError("期交所一般交易時段行情沒有可用的 TX 結算價")
    return values


def download_tx_settlements(now, warnings):
    days = sorted(date.fromisoformat(match[1].replace("_", "-"))
                  for path in RAW.iterdir() if (match := TX_DAILY.fullmatch(path.name)))
    if not days:
        return

    def fetch_day(day):
        path = RAW / f"TX_Settlement_{day:%Y_%m_%d}.html"
        if path.exists():
            return True
        url = f"{TX_REPORT}?queryDate={day:%Y%%2F%m%%2F%d}&commodity_id=TX"
        try:
            data = fetch(url)
            if tx_settlement_rows(day, data):
                atomic(path, data)
                return True
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            warnings.append(f"{day} 期交所結算價：{exc}")
        return False

    for day in days:
        if day == now.date() and now.time() < time(14):
            continue
        if not fetch_day(day):
            warnings.append(f"{day} 沒有可核對的期交所日盤結算價。")
    for offset in range(1, 8):
        if fetch_day(days[0] - timedelta(days=offset)):
            break


def download():
    warnings = []
    try:
        links = list(dict.fromkeys(re.findall(TX_ARCHIVE, fetch(TAIFEX).decode("utf-8"))))
        if not links:
            raise ValueError("公開頁面沒有 ZIP 連結")
        for index, url in enumerate(links):
            path = RAW / url.rsplit("/", 1)[1]
            if path.exists() and index > 1:
                continue
            try:
                data = fetch(url)
                with zipfile.ZipFile(io.BytesIO(data)) as file:
                    if len(file.namelist()) != 1 or file.testzip():
                        raise ValueError("ZIP 檢查失敗")
                if not path.exists() or path.read_bytes() != data:
                    atomic(path, data)
            except (OSError, subprocess.SubprocessError, ValueError, zipfile.BadZipFile) as exc:
                warnings.append(f"{path.name}：{exc}")
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        warnings.append(f"期交所下載清單：{exc}")
    now = datetime.now(TAIPEI)
    download_tx_settlements(now, warnings)
    windows = list(yahoo_windows(now))
    result = {}
    for symbol in YAHOO_SYMBOLS:
        # Yahoo 期貨 1 分 K 對 period1/period2 常回空陣列，先用 range 拿近端再補區間。
        attempts = []
        fallback = None
        for range_value in ("192h", "8d", "7d"):
            attempts.append(fetch_yahoo(symbol, now, range_value=range_value))
            if attempts[-1]["status"] == "ok":
                fallback = attempts[-1]
                break
        segments = []
        if fallback is None:
            segments = [fetch_yahoo(symbol, now, window) for window in windows]
        result[symbol] = {"segments": segments, "fallback_attempts": attempts, "fallback": fallback or {}}
        if fallback is None:
            failed = sum(segment["status"] != "ok" for segment in segments) or len(windows)
            warnings.append(f"{symbol}：{failed}/{len(windows)} 個 Yahoo 日期區間未取得已結束的 1 分 K，既有行情保留。詳見 yahoo_download。")
            warnings.append(f"{symbol}：Yahoo 近 192 小時／8 日／7 日備援也未取得已結束的 1 分 K。")
    return warnings, {"checked_at": now.isoformat(timespec="seconds"), "symbols": result}


def minute_for(day, clock, zone):
    return int(datetime.combine(day, clock, zone).timestamp()) // 60


def append_varint(data, number):
    while number >= 128:
        data.append((number & 127) | 128)
        number >>= 7
    data.append(number)


def aggregate_tx(ticks, touch_paths=None):
    bars = {}
    # 成交時間相同時，保留官方檔內的列順序。
    for minute, second, price, volume in sorted(ticks, key=lambda tick: tick[:2]):
        bar = bars.get(minute)
        if bar is None:
            bars[minute] = [minute, price, price, price, price, volume]
            if touch_paths is not None:
                path = touch_paths[minute] = bytearray()
                append_varint(path, second)
                append_varint(path, 0)
                previous = (second, price)
        else:
            bar[2] = max(bar[2], price)
            bar[3] = min(bar[3], price)
            bar[4] = price
            bar[5] += volume
            if touch_paths is not None and price != previous[1]:
                delta = price - previous[1]
                append_varint(path, second - previous[0])
                append_varint(path, 2 * delta if delta >= 0 else -2 * delta - 1)
                previous = (second, price)
    return list(bars.values())


def tx_sessions(path, raw, previous_volumes=None, touch_paths=None):
    trade_day = date.fromisoformat(path.stem.removeprefix("Daily_").replace("_", "-"))
    groups = {"日盤": {}, "夜盤": {}}
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        with io.TextIOWrapper(archive.open(archive.namelist()[0]), encoding="cp950") as file:
            reader = csv.reader(file)
            header = [column.strip() for column in next(reader)]
            if header[:6] != ["成交日期", "商品代號", "到期月份(週別)", "成交時間", "成交價格", "成交數量(B+S)"]:
                raise ValueError("期交所逐筆欄位已變更")
            for row in reader:
                if len(row) < 8 or row[1].strip() != "TX":
                    continue
                day, _, month, clock, value, qty, near, far = (field.strip() for field in row[:8])
                if not re.fullmatch(r"\d{6}", month) or near != "-" or far != "-":
                    continue
                if len(clock) != 6 or not clock.isdigit():
                    raise ValueError("成交時間格式錯誤")
                if "084500" <= clock <= "134500":
                    section = "日盤"
                elif clock >= "150000" or clock <= "050000":
                    section = "夜盤"
                else:
                    continue
                calendar_day = date.fromisoformat(day)
                if section == "日盤" and calendar_day != trade_day:
                    raise ValueError("日盤成交日期與檔名不符")
                if section == "夜盤" and (calendar_day > trade_day or (clock >= "150000" and calendar_day == trade_day)):
                    raise ValueError("夜盤成交日期與檔名不符")
                second = time(int(clock[:2]), int(clock[2:4]), int(clock[4:]))
                minute = minute_for(calendar_day, second, TAIPEI)
                price = int(value)
                count = int(qty)
                if count <= 0 or count % 2:
                    raise ValueError("成交數量 (B+S) 不是正偶數")
                groups[section].setdefault(month, []).append((minute, second.second, price, count // 2))
    for section, months in groups.items():
        if not months:
            continue
        month = min(months)
        if previous_volumes:
            month = max(sorted(months), key=lambda m: previous_volumes.get(m, 0))
        ticks = months[month]
        if section == "日盤":
            expiry = (trade_day.strftime("%Y%m") == month
                      and trade_day.weekday() == 2 and 15 <= trade_day.day <= 21)
            start = minute_for(trade_day, time(8, 45), TAIPEI)
            end = minute_for(trade_day, time(13, 30 if expiry else 45), TAIPEI) - 1
        else:
            evening = datetime.fromtimestamp(min(ticks)[0] * 60, TAIPEI).date()
            if evening == trade_day:
                evening -= timedelta(days=1)
            start = minute_for(evening, time(15), TAIPEI)
            end = minute_for(evening + timedelta(days=1), time(5), TAIPEI) - 1
        # 若成交恰為收盤整秒，歸入最後一根 1 分 K。
        ticks = [(min(t, end), 60 if t == end + 1 else sec, price, vol)
                 for t, sec, price, vol in ticks if start <= t <= end + 1]
        if ticks:
            paths = None if touch_paths is None else touch_paths.setdefault(section, {})
            yield (trade_day.isoformat(), section, start, end, month, aggregate_tx(ticks, paths))


def yahoo_sessions(symbol, raw, window=None, diagnostics=None):
    diagnostics = {} if diagnostics is None else diagnostics
    excluded = Counter()
    diagnostics.update(raw_rows=0, accepted_rows=0, excluded=excluded)
    chart = json.loads(raw)["chart"]
    if error := chart.get("error"):
        detail = error.get("description") if isinstance(error, dict) else None
        raise YahooRejected(detail or str(error))
    result = chart["result"]
    if not result:
        return
    result = result[0]
    meta = result["meta"]
    if (meta["symbol"] != f"{symbol}=F" or meta.get("instrumentType") != "FUTURE"
            or meta.get("dataGranularity") != "1m" or meta.get("currency") != "USD"):
        raise ValueError("來源商品、商品類型、幣別或週期不符合")
    timestamps = result.get("timestamp") or []
    diagnostics["raw_rows"] = len(timestamps)
    if not timestamps:
        return
    quote = result["indicators"]["quote"][0]
    dates = {}
    decimals = {"NQ": 2, "ES": 2, "CL": 2, "GC": 1}[symbol]
    for t, o, h, l, c, v in zip(timestamps, *(quote[k] for k in ("open", "high", "low", "close", "volume")), strict=True):
        if not isinstance(t, int):
            excluded["invalid_timestamp"] += 1
            continue
        if window and not window[0] <= t < window[1]:
            excluded["outside_window"] += 1
            continue
        if t % 60:
            excluded["unaligned_timestamp"] += 1
            continue
        if any(not isinstance(x, (int, float)) or not math.isfinite(x) for x in (o, h, l, c, v)):
            excluded["missing_ohlcv"] += 1
            continue
        if l > min(o, c) or h < max(o, c) or v < 0 or int(v) != v:
            excluded["invalid_ohlcv"] += 1
            continue
        tick = TICKS[symbol]
        prices = [round(round(x / tick) * tick, decimals) for x in (o, h, l, c)]
        # Yahoo 小數價格有浮點尾差，容許來源精度範圍內的誤差。
        if any(abs(p - x) > max(tick * 0.001, abs(x) * 1e-7) for p, x in zip(prices, (o, h, l, c))):
            excluded["off_tick"] += 1
            continue
        local = datetime.fromtimestamp(t, NY)
        if 17 <= local.hour < 18:
            excluded["maintenance"] += 1
            continue
        day = local.date() + timedelta(days=int(local.hour >= 18))
        if day.weekday() >= 5:
            excluded["weekend"] += 1
            continue
        minute = t // 60
        bars = dates.setdefault(day, {})
        if minute in bars:
            excluded["duplicate_minute"] += 1
        bars[minute] = [minute, *prices, int(v)]
    # 歷史請求以明確的區間終點判斷收盤，最後一根通常正好是 16:59。
    watermark = (window[1] if window else max((t for t in timestamps if isinstance(t, int)), default=0)) // 60
    for day, bars in sorted(dates.items()):
        start = minute_for(day - timedelta(days=1), time(18), NY)
        end = minute_for(day, time(17), NY) - 1
        # 即時或截尾批次不拿來做「收盤平倉」；至少已跨過正常收盤。
        if watermark <= end:
            excluded["unfinished_session"] += len(bars)
            continue
        if len(bars) < 60:
            excluded["less_than_60_bars"] += len(bars)
            continue
        diagnostics["accepted_rows"] += len(bars)
        yield (day.isoformat(), "電子盤", start, end, "", [bars[t] for t in sorted(bars)])


def tx_references(db, days):
    references = {}
    for day, contract, settlement, volume in db.execute("SELECT day,contract,settlement,volume FROM tx_settlements"):
        references.setdefault(day, {})[contract] = (settlement, volume)
    ordered = sorted(set(days) | references.keys())
    return {day: (previous, references.get(previous, {})) for previous, day in zip(ordered, ordered[1:])}


def import_raw(db, tx_roll="near"):
    warnings = []
    paths = sorted(RAW.iterdir(), key=lambda f: (f.stat().st_mtime, f.name))
    for path in paths:
        if match := TX_SETTLEMENT.fullmatch(path.name):
            day = date.fromisoformat(match[1].replace("_", "-"))
            try:
                rows = tx_settlement_rows(day, path.read_bytes())
                if rows:
                    with db:
                        # 既有結算價不覆蓋，只補缺少的交易日與契約。
                        db.executemany("INSERT OR IGNORE INTO tx_settlements VALUES (?,?,?,?)",
                                       ((day.isoformat(), month, *row) for month, row in rows.items()))
            except (ValueError, OSError) as exc:
                warnings.append(f"{path.name}：{exc}")
    days = [row[0] for row in db.execute("SELECT DISTINCT day FROM sessions WHERE symbol='TX'")]
    days.extend(match[1].replace("_", "-") for path in paths if (match := TX_DAILY.fullmatch(path.name)))
    references = tx_references(db, days)
    for path in paths:
        window = None
        volumes = {}
        if match := TX_DAILY.fullmatch(path.name):
            symbol = "TX"
            if tx_roll == "volume":
                _, reference = references.get(match[1].replace("_", "-"), ("", {}))
                volumes = {month: row[1] for month, row in reference.items()}
        elif match := YAHOO_SEGMENT.fullmatch(path.name):
            symbol = match[1]
            window = tuple(map(int, match.group(2, 3)))
        elif match := re.fullmatch(r"Yahoo_(NQ|ES|CL|GC)_[\w-]+\.json", path.name):
            symbol = match[1]
        else:
            continue
        raw = path.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if symbol == "TX":
            digest = hashlib.sha256(f"{digest}:tx-path-v1:{tx_roll}:{sorted(volumes.items())}".encode()).hexdigest()
        if db.execute("SELECT 1 FROM imports WHERE name=? AND sha256=?", (path.name, digest)).fetchone():
            continue
        try:
            touch_paths = {}
            batches = list(tx_sessions(path, raw, volumes, touch_paths) if symbol == "TX"
                           else yahoo_sessions(symbol, raw, window))
            if not batches:
                raise ValueError("沒有可用的已結束時段")
            with db:
                for day, section, start, end, contract, bars in batches:
                    key = f"{day}/{section}"
                    existing = db.execute(
                        "SELECT first_minute, last_minute FROM sessions WHERE symbol=? AND id=?",
                        (symbol, key),
                    ).fetchone()
                    if existing is None:
                        db.execute(
                            "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)",
                            (symbol, key, day, section, start, end, contract, SOURCES[symbol]),
                        )
                    else:
                        # 只把時段邊界往外擴，不改既有契約或來源。
                        db.execute(
                            "UPDATE sessions SET first_minute=MIN(first_minute, ?), last_minute=MAX(last_minute, ?) "
                            "WHERE symbol=? AND id=?",
                            (start, end, symbol, key),
                        )
                    known = {row[0] for row in db.execute(
                        "SELECT minute FROM minute_bars WHERE symbol=? AND session=?", (symbol, key))}
                    fresh = [bar for bar in bars if bar[0] not in known]
                    if fresh:
                        db.executemany(
                            "INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?)",
                            ((symbol, key, *bar) for bar in fresh),
                        )
                    if symbol == "TX":
                        known_paths = {row[0] for row in db.execute(
                            "SELECT minute FROM tx_paths WHERE symbol=? AND session=?", (symbol, key))}
                        fresh_paths = [
                            (symbol, key, minute, payload)
                            for minute, payload in touch_paths[section].items()
                            if minute not in known_paths
                        ]
                        if fresh_paths:
                            db.executemany("INSERT INTO tx_paths VALUES (?,?,?,?)", fresh_paths)
                db.execute("INSERT OR REPLACE INTO imports VALUES (?,?)", (path.name, digest))
        except (ValueError, KeyError, IndexError, TypeError, OSError, zipfile.BadZipFile) as exc:
            warnings.append(f"{path.name}：{exc}")
    return warnings


def prune(db, keep_days):
    """只保留各商品最近 keep_days 個交易日，避免 SQLite／網頁隨時間無限膨脹。"""
    removed = {}
    with db:
        symbols = [row[0] for row in db.execute("SELECT DISTINCT symbol FROM sessions")]
        for symbol in symbols:
            days = [row[0] for row in db.execute(
                "SELECT DISTINCT day FROM sessions WHERE symbol=? ORDER BY day DESC", (symbol,))]
            drop = days[keep_days:]
            if not drop:
                continue
            removed[symbol] = len(drop)
            placeholders = ",".join("?" * len(drop))
            params = (symbol, *drop)
            db.execute(
                f"DELETE FROM tx_paths WHERE symbol=? AND session IN "
                f"(SELECT id FROM sessions WHERE symbol=? AND day IN ({placeholders}))",
                (symbol, *params),
            )
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_meta'").fetchone():
                db.execute(
                    f"DELETE FROM stock_meta WHERE symbol=? AND session IN "
                    f"(SELECT id FROM sessions WHERE symbol=? AND day IN ({placeholders}))",
                    (symbol, *params),
                )
            db.execute(
                f"DELETE FROM minute_bars WHERE symbol=? AND session IN "
                f"(SELECT id FROM sessions WHERE symbol=? AND day IN ({placeholders}))",
                (symbol, *params),
            )
            db.execute(f"DELETE FROM sessions WHERE symbol=? AND day IN ({placeholders})", params)
        tx_days = [row[0] for row in db.execute(
            "SELECT DISTINCT day FROM sessions WHERE symbol='TX' ORDER BY day")]
        if tx_days:
            # 漲跌停要用最早交易日的前一個結算日，不能從最早交易日當天砍掉。
            previous = db.execute(
                "SELECT MAX(day) FROM tx_settlements WHERE day < ?", (tx_days[0],)
            ).fetchone()[0]
            cutoff = previous or tx_days[0]
            db.execute("DELETE FROM tx_settlements WHERE day < ?", (cutoff,))
    return removed


def drop_retired_stocks(db):
    """下架代號不再保留分 K，避免資料庫與靜態檔持續變大。"""
    removed = {}
    for code in stock_data.RETIRED:
        days = db.execute("SELECT COUNT(DISTINCT day) FROM sessions WHERE symbol=?", (code,)).fetchone()[0]
        if not days:
            continue
        removed[code] = days
        db.execute("DELETE FROM stock_meta WHERE symbol=?", (code,))
        db.execute("DELETE FROM minute_bars WHERE symbol=?", (code,))
        db.execute("DELETE FROM sessions WHERE symbol=?", (code,))
    return removed


def fingerprint(db):
    """用來判斷本次更新有沒有真的寫進新行情。"""
    return {
        "sessions": db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],
        "bars": db.execute("SELECT COUNT(*) FROM minute_bars").fetchone()[0],
        "imports": db.execute("SELECT COUNT(*) FROM imports").fetchone()[0],
        "days": dict(db.execute("SELECT symbol, COUNT(DISTINCT day) FROM sessions GROUP BY symbol")),
        "latest": dict(db.execute("SELECT symbol, MAX(day) FROM sessions GROUP BY symbol")),
    }


def write_html(html):
    atomic(HTML_OUTPUT, html)
    # 本機雙擊用別名，不進 git（與 index.html 內容相同，避免重複佔空間）。
    atomic(HTML_ALIAS, html)


def coverage_stats(sessions, stock=False):
    """給設定頁用的摘要，對齊前端 Engine.range，不必一次載入全部分檔。"""
    days = sorted({session["day"] for session in sessions})
    missing_open = sum(session["rows"][0][0] - session["start"] for session in sessions)
    missing_intraday = 0
    for session in sessions:
        if not stock:
            missing_intraday += session["rows"][-1][0] - session["rows"][0][0] + 1 - len(session["rows"])
            continue
        continuous = [row for row in session["rows"] if row[0] < session["end"] - 5]
        missing_intraday += max(0, session["end"] - 5 - min(session["rows"][0][0], session["end"] - 5) - len(continuous))
    return dict(
        first=days[0] if days else None, last=days[-1] if days else None, days=len(days),
        bars=sum(len(session["rows"]) for session in sessions),
        missingOpen=missing_open, missingIntraday=missing_intraday,
        openingVolumeMissing=sum(
            len(session["rows"][0]) > 6 and session["rows"][0][6] == "volume-missing"
            for session in sessions) if stock else 0,
        openingMismatchDays=sum(session.get("openCheck", {}).get("status") == "mismatch"
                                for session in sessions) if stock else 0,
        missingAuctions=sum(
            session["section"] == "台股日盤"
            and (len(session["rows"][-1]) < 7 or session["rows"][-1][6] != "auction")
            for session in sessions
        ) if stock else 0,
    )


def worker_connect_src(app_source):
    match = re.search(r"const WORKER_URL = '([^']*)'", app_source)
    worker_url = match.group(1) if match else ""
    parts = ["'self'", "http://127.0.0.1:*", "http://localhost:*"]
    if worker_url:
        parsed = re.match(r"https?://[^/]+", worker_url)
        if parsed:
            parts.insert(1, parsed.group(0))
    return " ".join(parts)


def package(db, day_limit):
    data = {}
    stocks = stock_data.published(db)
    references = tx_references(db, [row[0] for row in db.execute("SELECT DISTINCT day FROM sessions WHERE symbol='TX'")])
    for symbol in (*TICKS, *stocks):
        sessions = []
        headers = db.execute(
            "SELECT id,day,section,first_minute,last_minute,contract,source FROM sessions "
            "WHERE symbol=? AND day IN (SELECT DISTINCT day FROM sessions WHERE symbol=? ORDER BY day DESC LIMIT ?) "
            "ORDER BY first_minute",
            (symbol, symbol, day_limit),
        )
        for key, day, section, start, end, contract, source in headers:
            rows = db.execute("SELECT minute,open,high,low,close,volume FROM minute_bars "
                              "WHERE symbol=? AND session=? ORDER BY minute", (symbol, key)).fetchall()
            if rows:
                compact = [[int(x) if isinstance(x, float) and x.is_integer() else x for x in row] for row in rows]
                session = dict(id=key, day=day, section=section, start=start, end=end,
                               contract=contract, source=source, rows=compact)
                if symbol == "TX":
                    ticks = dict(db.execute("SELECT minute,ticks FROM tx_paths WHERE symbol='TX' AND session=?", (key,)))
                    session["ticks"] = [b64encode(ticks[row[0]]).decode("ascii") if row[0] in ticks else None
                                        for row in compact]
                    ref_day, ref = references.get(day, ("", {}))
                    if contract in ref:
                        settlement = ref[contract][0]
                        session["limits"] = dict(up=settlement * 110 // 100, down=(settlement * 90 + 99) // 100,
                                                 settlement=settlement, referenceDay=ref_day)
                elif symbol in stocks:
                    record = db.execute("SELECT metadata FROM stock_meta WHERE symbol=? AND session=?",
                                        (symbol, key)).fetchone()
                    if record:
                        session.update(json.loads(record[0]))
                        if session["closeAuction"]["available"] and compact[-1][0] == end:
                            compact[-1].append("auction")
                    if compact[0][5] == 0:
                        compact[0].append("volume-missing")
                sessions.append(session)
        data[symbol] = sessions
    assets = ROOT / "src"
    app_source = (assets / "app.js").read_text(encoding="utf-8")
    manifest = {}
    for symbol, sessions in data.items():
        if not sessions:
            continue
        payload = json.dumps(sessions, ensure_ascii=False, separators=(",", ":")).encode()
        blob = gzip.compress(payload, compresslevel=9, mtime=0)
        digest = hashlib.sha256(blob).hexdigest()
        entry = dict(file=f"data/markets/{symbol}.json.gz", sha256=digest, sessions=len(sessions),
                     source=sessions[0]["source"], **coverage_stats(sessions, stock=symbol in stocks))
        if symbol in stocks:
            entry.update(label=stocks[symbol]["label"], etf=stocks[symbol]["etf"],
                         exchange=stocks[symbol]["exchange"], yahoo=stocks[symbol]["yahoo"])
        manifest[symbol] = entry
    encoded = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    template = (assets / "index.html").read_text(encoding="utf-8")
    stock_json = json.dumps(stocks, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    for marker, replacement in {
        "/* CONNECT_SRC */": worker_connect_src(app_source),
        "/* STYLE */": (assets / "style.css").read_text(encoding="utf-8"),
        "/* MARKET */": encoded,
        "/* STOCKS */": stock_json,
        "/* ENGINE */": (assets / "engine.js").read_text(encoding="utf-8"),
        "/* EXECUTION */": (assets / "execution.js").read_text(encoding="utf-8"),
        "/* PERFORMANCE */": (assets / "performance.js").read_text(encoding="utf-8"),
        "/* APP */": app_source,
    }.items():
        if template.count(marker) != 1:
            raise ValueError(f"打包標記異常：{marker}")
        template = template.replace(marker, replacement, 1)
    return data, template.encode()


def write_markets(data):
    MARKETS.mkdir(parents=True, exist_ok=True)
    keep = set()
    for symbol, sessions in data.items():
        if not sessions:
            continue
        payload = json.dumps(sessions, ensure_ascii=False, separators=(",", ":")).encode()
        blob = gzip.compress(payload, compresslevel=9, mtime=0)
        name = f"{symbol}.json.gz"
        atomic(MARKETS / name, blob)
        keep.add(name)
    for path in MARKETS.glob("*.json.gz"):
        if path.name not in keep:
            path.unlink()


def markets_digest():
    if not MARKETS.is_dir():
        return None
    digest = hashlib.sha256()
    for path in sorted(MARKETS.glob("*.json.gz")):
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()


def quality(sessions, stock=False):
    dates = sorted({x["day"] for x in sessions})
    counts = dict(
        start=dates[0] if dates else None, end=dates[-1] if dates else None,
        days=len(dates), sessions=len(sessions),
        bars=sum(len(s["rows"]) for s in sessions),
    )
    if stock:
        counts.update(missing_open_minutes=0, missing_intraday_minutes=0, missing_close_auction_days=0,
                      opening_volume_missing_bars=0, opening_mismatch_days=0)
        for session in sessions:
            cutoff = session["end"] - stock_data.CLOSING_CALL_MINUTES
            first = min(cutoff, session["rows"][0][0])
            counts["missing_open_minutes"] += first - session["start"]
            counts["missing_intraday_minutes"] += cutoff - first - sum(row[0] < cutoff for row in session["rows"])
            counts["missing_close_auction_days"] += not session.get("closeAuction", {}).get("available", False)
            counts["opening_volume_missing_bars"] += session["rows"][0][6:] == ["volume-missing"]
            counts["opening_mismatch_days"] += session.get("openCheck", {}).get("status") == "mismatch"
        return counts
    counts.update(
        missing_nominal=sum(s["end"] - s["start"] + 1 - len(s["rows"]) for s in sessions),
        missing_between=sum(s["rows"][-1][0] - s["rows"][0][0] + 1 - len(s["rows"]) for s in sessions),
        zero_volume=sum(row[5] == 0 for s in sessions for row in s["rows"]),
    )
    return counts


def stock_quality(sessions):
    return dict(
        volume_unit="股",
        auction_sessions=sum(s.get("closeAuction", {}).get("available", False) for s in sessions),
        official_close_sessions=sum(s.get("closeAuction", {}).get("officialClose") is not None for s in sessions),
        official_volume_sessions=sum(s.get("officialDayVolume") is not None for s in sessions),
        limit_sessions=sum("limits" in s for s in sessions),
        daytrade_verified_sessions=sum(s.get("dayTrade") is not None for s in sessions),
        short_allowed_sessions=sum(s.get("shortAllowed") is True for s in sessions),
        short_suspended_sessions=sum(s.get("dayTrade") is True and s.get("shortAllowed") is False for s in sessions),
    )


def file_digest(path):
    if not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def failed_sources(yahoo_download, stock_download, warnings):
    """標出這次沒抓成功的商品；不拿本機舊快取當成這次成功。"""
    failed = []
    symbols = (yahoo_download or {}).get("symbols") or {}
    for symbol in YAHOO_SYMBOLS:
        info = symbols.get(symbol) or {}
        ok = (info.get("fallback") or {}).get("status") == "ok" or any(
            segment.get("status") == "ok" for segment in info.get("segments") or []
        )
        if not ok:
            failed.append(symbol)
    if any(str(item).startswith("期交所下載清單") for item in warnings or []):
        failed.append("TX")
    if stock_download:
        yahoo = stock_download.get("yahoo") or {}
        for code, attempts in yahoo.items():
            ok = any(item.get("status") == "ok" for batch in attempts for item in batch)
            if not ok:
                failed.append(code)
        official = stock_download.get("official") or {}
        official_ok = any(
            item.get("status") == "ok"
            for rows in official.values()
            for item in rows
        )
        if official and not official_ok:
            failed.append("STOCK_OFFICIAL")
        # 休市日的空回應不算失敗；逾時或截斷要標出受影響的股票。
        broken = set()
        for source, rows in official.items():
            for item in rows:
                if official_transport_failed(item):
                    broken.add(source)
        for code, (_label, suffix) in stock_data.DEFAULTS.items():
            source = "twse" if suffix == "TW" else "tpex"
            if source in broken and code not in failed:
                failed.append(code)
    return failed


def official_transport_failed(item):
    detail = str(item.get("detail") or "")
    return item.get("status") != "ok" and (detail.startswith("curl:") or "timed out" in detail)


def download_ok(yahoo_download, stock_download, warnings=None):
    """至少有一個期貨 Yahoo 近端成功，或這次期交所清單／台股官方有可用結果。"""
    failed = set(failed_sources(yahoo_download, stock_download, warnings or []))
    yahoo_ok = any(symbol not in failed for symbol in YAHOO_SYMBOLS)
    tx_ok = "TX" not in failed and not any(str(item).startswith("期交所下載清單") for item in warnings or [])
    stock_ok = False
    if stock_download:
        for attempts in (stock_download.get("yahoo") or {}).values():
            if any(item.get("status") == "ok" for batch in attempts for item in batch):
                stock_ok = True
                break
        official = stock_download.get("official") or {}
        if any(item.get("status") == "ok" for rows in official.values() for item in rows):
            stock_ok = True
    return yahoo_ok or tx_ok or stock_ok


def severe_fetch_failure(failed, yahoo_download, stock_download, warnings):
    """全部主要來源都失敗，或期交所清單與海外期貨同時失敗，就不提交。"""
    failed = set(failed)
    futures_failed = all(symbol in failed for symbol in YAHOO_SYMBOLS)
    tx_failed = "TX" in failed
    stocks = list((stock_download or {}).get("yahoo") or {})
    stocks_failed = bool(stocks) and all(code in failed for code in stocks)
    if futures_failed and tx_failed and (stocks_failed or not stocks):
        return True
    if tx_failed and futures_failed:
        return True
    official = (stock_download or {}).get("official") or {}
    daily_ok = set()
    daily_timeout = set()
    for source, rows in official.items():
        for item in rows:
            name = str(item.get("file") or "")
            if f"{source}_daily_" not in name:
                continue
            day = name.removeprefix(f"{source}_daily_").removesuffix(".json")
            if item.get("status") == "ok":
                daily_ok.add(day)
            elif official_transport_failed(item):
                daily_timeout.add((source, day))
    # 最新交易日若另一市場已有日行情、這市場卻抓失敗，就不提交半套官方資料。
    # 較早日期的短暫 DNS 失敗只標出商品，既有資料庫仍保留。
    if daily_ok:
        latest = max(daily_ok)
        if any(day == latest for _source, day in daily_timeout):
            return True
        # 櫃買最新日的漲跌停來自前一交易日日行情；那天抓失敗就不能當成已核對。
        tpex_ok = set()
        for item in official.get("tpex") or []:
            name = str(item.get("file") or "")
            if item.get("status") == "ok" and name.startswith("tpex_daily_"):
                tpex_ok.add(name.removeprefix("tpex_daily_").removesuffix(".json"))
        if tpex_ok:
            latest_tpex = max(tpex_ok)
            previous = max((day for day in daily_ok if day < latest_tpex), default=None)
            if previous and ("tpex", previous) in daily_timeout:
                return True
    return not download_ok(yahoo_download, stock_download, warnings)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-only", action="store_true", help="離線讀取本機原始檔與行情庫")
    parser.add_argument("--html-days", type=int, default=DEFAULT_HTML_DAYS,
                        help=f"每項商品最多內嵌最近幾個交易日（預設 {DEFAULT_HTML_DAYS}）")
    parser.add_argument("--db-days", type=int, default=DEFAULT_DB_DAYS,
                        help=f"SQLite 各商品最多保留幾個交易日（預設 {DEFAULT_DB_DAYS}）")
    parser.add_argument("--tx-roll", choices=("near", "volume"),
                        help="台指期取近月或前一日盤成交量最大的合約（預設近月）")
    parser.add_argument("--stock", action="append", default=[], metavar="代號",
                        help="追加台股代號（可重複指定，例 3008 或 3081.TWO）")
    parser.add_argument("--stocks-only", action="store_true", help="線上僅更新台股，沿用既有期貨資料")
    parser.add_argument("--ci", action="store_true",
                        help="CI 模式：抓取全面失敗時以非 0 結束；結果另寫 data/ci_status.json")
    args = parser.parse_args(argv)
    if args.html_days < 1:
        parser.error("--html-days 必須大於 0")
    if args.db_days < 1:
        parser.error("--db-days 必須大於 0")
    for directory in (RAW, TMP, DATA):
        directory.mkdir(parents=True, exist_ok=True)
    coverage_path = DATA / "coverage.json"
    previous = json.loads(coverage_path.read_text(encoding="utf-8")) if coverage_path.exists() else {}
    tx_roll = args.tx_roll or previous.get("tx_roll", "near")
    stock_download = None
    if args.build_only or args.stocks_only:
        warnings, yahoo_download = list(previous.get("warnings", [])), previous.get("yahoo_download", {})
    else:
        warnings, yahoo_download = download()
    stock_download_path = DATA / "stock_download.json"
    status = {"changed": False, "fetch_ok": True, "pruned": {}, "html_bytes": 0, "failed_symbols": [],
              "rewritten_stock_bars": 0}
    db_path = DATA / "market.sqlite3"
    before_db = file_digest(db_path)
    before_html = file_digest(HTML_OUTPUT)
    before_markets = markets_digest()
    connect = f"file:{db_path}?mode=ro" if args.build_only else str(db_path)
    with closing(sqlite3.connect(connect, uri=args.build_only, timeout=30)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        if not args.build_only:
            db.executescript(SCHEMA)
            db.executescript(stock_data.SCHEMA)
        before = fingerprint(db)
        if not args.build_only:
            try:
                stock_data.register(db, args.stock)
            except ValueError as exc:
                parser.error(str(exc))
            stock_download = stock_data.download(RAW / "stocks", db, datetime.now(TAIPEI), atomic)
            atomic(stock_download_path, (json.dumps(stock_download, ensure_ascii=False, indent=2) + "\n").encode())
            warnings.extend(import_raw(db, tx_roll))
            rewritten_stock_bars = 0
            if (RAW / "stocks").is_dir():
                rewritten_stock_bars = stock_data.import_stocks(db, RAW / "stocks") or 0
            if rewritten_stock_bars:
                warnings.append(f"台股開盤核對修正了 {rewritten_stock_bars} 根既有分鐘 K")
            pruned = prune(db, args.db_days)
            with db:
                retired = drop_retired_stocks(db)
            if retired:
                pruned = {**pruned, **{f"retired:{code}": days for code, days in retired.items()}}
            if pruned:
                db.execute("VACUUM")
        else:
            if stock_download_path.exists():
                stock_download = json.loads(stock_download_path.read_text(encoding="utf-8"))
            pruned = {}
            rewritten_stock_bars = 0
        after = fingerprint(db)
        warnings = list(dict.fromkeys(warnings))
        day_limit = args.html_days
        while True:
            data, html = package(db, day_limit)
            if len(html) <= HTML_SIZE_LIMIT or day_limit == 1:
                break
            day_limit = max(1, day_limit * 4 // 5)
        stocks = stock_data.published(db)
        report = {s: dict(source=SOURCES.get(s) or
                          (f"Yahoo Finance {stocks[s]['yahoo']}" if stocks[s]["yahoo"] else "Yahoo Finance 待確認代號"),
                          **quality(sessions, stock=s in stocks)) for s, sessions in data.items()}
        for code, info in stocks.items():
            report[code].update(info, **stock_quality(data[code]))
            if not data[code]:
                report[code]["unavailable_reason"] = "沒有通過檢核的歷史分 K，詳見台股下載紀錄"
        report["TX"].update(tick_minutes=sum(bool(row) for s in data["TX"] for row in s["ticks"]),
                            limit_sessions=sum("limits" in s for s in data["TX"]))
        totals = dict(db.execute("SELECT symbol, COUNT(DISTINCT day) FROM sessions GROUP BY symbol"))
        write_html(html)
        write_markets(data)
        summary = dict(
            html_bytes=len(html), html_days_limit=day_limit, database_days=totals,
            db_days_limit=args.db_days, pruned_days=pruned, symbols=report,
            warnings=warnings, yahoo_download=yahoo_download, tx_roll=tx_roll,
        )
        if stock_download_path.exists():
            summary["stock_download_file"] = stock_download_path.name
        atomic(coverage_path, (json.dumps(summary, ensure_ascii=False, indent=2) + "\n").encode())
        failed = [] if args.build_only else failed_sources(yahoo_download, stock_download, warnings)
        fetch_ok = True if args.build_only else not severe_fetch_failure(
            failed, yahoo_download, stock_download, warnings)
        after_db = file_digest(db_path)
        after_html = hashlib.sha256(html).hexdigest()
        content_changed = (before_db != after_db or before_html != after_html or before != after
                           or before_markets != markets_digest())
        status.update(
            changed=bool(content_changed),
            fetch_ok=bool(fetch_ok),
            failed_symbols=failed,
            pruned=pruned,
            rewritten_stock_bars=rewritten_stock_bars,
            html_bytes=len(html),
            html_sha256=after_html,
            database_sha256=after_db,
            database_days=totals,
            before=before,
            after=after,
        )
    if args.build_only and file_digest(db_path) != before_db:
        raise SystemExit("build-only 改動了行情庫，已中止")
    status_path = DATA / "ci_status.json"
    # 同一輪稍後的 build-only 不可蓋掉剛剛抓取寫下的失敗商品。
    if not (args.build_only and status_path.exists()):
        atomic(status_path, (json.dumps(status, ensure_ascii=False, indent=2) + "\n").encode())
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if args.ci and not args.build_only and not fetch_ok:
        raise SystemExit(2)
    return status


if __name__ == "__main__":
    main()
