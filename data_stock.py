"""台股已結束日盤，保存分 K 原始回應與同日官方核對資料。"""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta
from hashlib import sha256
import json
import math
import re
import subprocess
import time as pacing
from zoneinfo import ZoneInfo

TAIPEI = ZoneInfo("Asia/Taipei")
SECTION = "台股日盤"
CLOSING_CALL_MINUTES = 5
# 預設清單：成交與關注度較高的權值／金融／航運／電子股、常見 ETF，以及既有上櫃測試標的。
DEFAULTS = {
    "0050": ("元大台灣50", "TW"), "0056": ("元大高股息", "TW"), "006208": ("富邦台50", "TW"),
    "00878": ("國泰永續高股息", "TW"), "00919": ("群益台灣精選高息", "TW"),
    "2330": ("台積電", "TW"), "2317": ("鴻海", "TW"), "2454": ("聯發科", "TW"),
    "2308": ("台達電", "TW"), "2382": ("廣達", "TW"), "2303": ("聯電", "TW"),
    "3711": ("日月光投控", "TW"), "2357": ("華碩", "TW"), "3008": ("大立光", "TW"),
    "3034": ("聯詠", "TW"), "2379": ("瑞昱", "TW"), "6669": ("緯穎", "TW"),
    "3017": ("奇鋐", "TW"), "2345": ("智邦", "TW"), "2412": ("中華電", "TW"),
    "2880": ("華南金", "TW"), "2881": ("富邦金", "TW"), "2882": ("國泰金", "TW"),
    "2884": ("玉山金", "TW"), "2886": ("兆豐金", "TW"), "2891": ("中信金", "TW"),
    "2892": ("第一金", "TW"), "2603": ("長榮", "TW"), "2609": ("陽明", "TW"),
    "2615": ("萬海", "TW"), "1301": ("台塑", "TW"), "1303": ("南亞", "TW"),
    "2002": ("中鋼", "TW"), "2207": ("和泰車", "TW"), "2395": ("研華", "TW"),
    "2912": ("統一超", "TW"), "3045": ("台灣大", "TW"), "6505": ("台塑化", "TW"),
    "6488": ("環球晶", "TWO"), "8299": ("群聯", "TWO"),
}
# 舊版預設清單裡、已從公開練習清單拿掉的代號。本機舊紀錄仍可對上這些商品。
RETIRED = {
    "00935": ("野村臺灣新科技50", "TW"), "1101": ("台泥", "TW"), "2618": ("長榮航", "TW"),
    "3036": ("文曄", "TW"), "3231": ("緯創", "TW"), "6239": ("力成", "TW"), "6278": ("台表科", "TW"),
}
CODE = re.compile(r"([1-9]\d{3}|00\d{2,3})(?:\.(TW|TWO))?")
YAHOO_FILE = re.compile(r"Yahoo_(\d+)\.(TW|TWO)_(\d+)_(\d+)_(query[12])_[0-9a-f]+\.json")
OFFICIAL_FILE = re.compile(r"(twse|tpex)_(daily|limits|daytrade)_(\d{4}-\d{2}-\d{2})\.json")
FEEDS = {
    "twse": {
        "daily": "https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date={day:%Y%m%d}&type=ALLBUT0999&response=json",
        "limits": "https://www.twse.com.tw/exchangeReport/TWT84U?date={day:%Y%m%d}&response=json",
        "daytrade": "https://www.twse.com.tw/rwd/zh/dayTrading/TWTB4U?date={day:%Y%m%d}&selectType=All&response=json",
    },
    "tpex": {
        "daily": "https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date={day:%Y}%2F{day:%m}%2F{day:%d}&id=&response=json",
        "daytrade": "https://www.tpex.org.tw/www/zh-tw/intraday/list?date={day:%Y}%2F{day:%m}%2F{day:%d}&response=json",
    },
}
SOURCES = {"twse": {"daily": "TWSE MI_INDEX", "limits": "TWSE TWT84U", "daytrade": "TWSE TWTB4U"},
           "tpex": {"daily": "TPEx dailyQuotes", "daytrade": "TPEx intraday/list"}}
SCHEMA = """
CREATE TABLE IF NOT EXISTS stock_catalog (symbol TEXT PRIMARY KEY, label TEXT NOT NULL, suffix TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stock_meta (
    symbol TEXT, session TEXT, metadata TEXT NOT NULL, PRIMARY KEY(symbol, session),
    FOREIGN KEY(symbol, session) REFERENCES sessions(symbol, id) ON DELETE CASCADE
);
"""


def clock_minute(day, clock):
    return int(datetime.combine(day, clock, TAIPEI).timestamp()) // 60


def requested(value):
    match = CODE.fullmatch(value.upper())
    if not match:
        raise ValueError(f"{value} 不符合支援的本地股票或數字型股票 ETF 代號")
    return match.groups()


def catalog(db):
    exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_catalog'").fetchone()
    if not exists:
        return {}
    return {code: dict(label=label, etf=code.startswith("00"), exchange={"TW": "TWSE", "TWO": "TPEx"}.get(suffix),
                       yahoo=f"{code}.{suffix}" if suffix else None)
            for code, label, suffix in db.execute("SELECT symbol,label,suffix FROM stock_catalog ORDER BY rowid")}


def published(db):
    """公開網頁清單以 DEFAULTS 為準，另外保留 --stock 追加、且不在下架名單的代號。"""
    saved = catalog(db)
    result = {}
    for code, (label, suffix) in DEFAULTS.items():
        info = saved.get(code) or {}
        result[code] = dict(label=info.get("label") or label, etf=code.startswith("00"),
                            exchange={"TW": "TWSE", "TWO": "TPEx"}[suffix], yahoo=f"{code}.{suffix}")
    for code, info in saved.items():
        if code not in result and code not in RETIRED:
            result[code] = info
    return result


def register(db, values):
    with db:
        for code, (label, suffix) in DEFAULTS.items():
            db.execute(
                "INSERT INTO stock_catalog VALUES (?,?,?) ON CONFLICT(symbol) DO UPDATE SET "
                "label=CASE WHEN stock_catalog.label=stock_catalog.symbol THEN excluded.label ELSE stock_catalog.label END, "
                "suffix=excluded.suffix",
                (code, label, suffix),
            )
        keep = set(DEFAULTS)
        for (code,) in db.execute("SELECT symbol FROM stock_catalog"):
            if code not in RETIRED:
                keep.add(code)
        for value in values:
            code, suffix = requested(value)
            existing = db.execute("SELECT suffix FROM stock_catalog WHERE symbol=?", (code,)).fetchone()
            if existing and suffix and existing[0] and existing[0] != suffix:
                raise ValueError(f"{code} 既有交易所為 {existing[0]}，與指定 {suffix} 不符")
            db.execute("INSERT OR IGNORE INTO stock_catalog VALUES (?,?,?)", (code, code, suffix or ""))
            if suffix:
                db.execute("UPDATE stock_catalog SET suffix=? WHERE symbol=? AND suffix=''", (suffix, code))
            keep.add(code)
        for (code,) in db.execute("SELECT symbol FROM stock_catalog").fetchall():
            if code not in keep:
                db.execute("DELETE FROM stock_catalog WHERE symbol=?", (code,))
        return keep


def windows(now):
    today = now.date()
    end = clock_minute(today, time(15) if now.time() >= time(15) else time()) * 60
    earliest = max(end - 30 * 86400, int(now.timestamp()) - 30 * 86400 + 60)
    while end > earliest:
        start = max(end - 7 * 86400, earliest)
        yield start, end
        end = start


def fetch(url, timeout=12, retries=0):
    command = ["curl", "-q", "-sSL", "--fail-with-body", "--max-time", str(timeout), "-A", "Mozilla/5.0"]
    if retries:
        command += ["--retry", str(retries), "--retry-delay", "2", "--retry-all-errors"]
    command.append(url)
    return subprocess.run(command, capture_output=True)


def yahoo_bars(raw, code, suffix, window):
    metrics = Counter()
    chart = json.loads(raw)["chart"]
    if error := chart.get("error"):
        return {}, dict(status="rejected", detail=error.get("description") or str(error), raw_rows=0)
    if not chart.get("result"):
        return {}, dict(status="empty", detail="Yahoo chart.result 為空，原因未提供", raw_rows=0)
    result = chart["result"][0]
    meta = result["meta"]
    if (meta.get("symbol"), meta.get("currency"), meta.get("dataGranularity"), meta.get("exchangeTimezoneName")
            ) != (f"{code}.{suffix}", "TWD", "1m", "Asia/Taipei"):
        raise ValueError("Yahoo 代號、幣別、1 分 K 週期或時區不符")
    instrument = "ETF" if code.startswith("00") else "EQUITY"
    if meta.get("instrumentType") != instrument:
        raise ValueError(f"Yahoo 商品類型 {meta.get('instrumentType')} 不符預期 {instrument}")
    timestamps = result.get("timestamp") or []
    if not timestamps:
        return {}, dict(status="empty", detail="Yahoo timestamp 為空，原因未提供", raw_rows=0)
    quotes = result["indicators"]["quote"][0]
    days = {}
    for stamp, o, h, l, c, v in zip(timestamps, *(quotes[k] for k in ("open", "high", "low", "close", "volume")),
                                   strict=True):
        if type(stamp) is not int or stamp % 60:
            metrics["unaligned_timestamp"] += 1
            continue
        local = datetime.fromtimestamp(stamp, TAIPEI)
        day = local.date()
        start = clock_minute(day, time(9))
        end = clock_minute(day, time(13, 30))
        if not window[0] <= stamp < window[1] or not start <= stamp // 60 <= end or local.weekday() >= 5:
            metrics["outside_session"] += 1
            continue
        if window[0] > start * 60 or window[1] <= end * 60:
            metrics["incomplete_session_window"] += 1
            continue
        if any(type(x) not in (int, float) or not math.isfinite(x) for x in (o, h, l, c, v)):
            metrics["missing_ohlcv"] += 1
            continue
        if min(o, h, l, c) <= 0 or l > min(o, c) or h < max(o, c) or v < 0 or int(v) != v:
            metrics["invalid_ohlcv_or_zero_volume"] += 1
            continue
        prices = [round(p, 2) for p in (o, h, l, c)]
        if any(abs(p - r) > max(1e-5, abs(p) * 1e-7) for p, r in zip((o, h, l, c), prices)):
            metrics["off_decimal_precision"] += 1
            continue
        minute = stamp // 60
        # 13:25 起進入收盤集合競價等候區間，只有 13:30 的實際撮合可入列。
        if end - CLOSING_CALL_MINUTES <= minute < end:
            metrics["closing_call_wait"] += 1
            continue
        if minute == end and v == 0:
            metrics["invalid_ohlcv_or_zero_volume"] += 1
            continue
        rows = days.setdefault(day.isoformat(), {})
        if kept := rows.get(minute):
            metrics["duplicate_minute"] += 1
            if kept[5] > 0 and v == 0:
                continue
        rows[minute] = [minute, *prices, int(v)]
    for rows in days.values():
        first = min(rows)
        for minute, row in list(rows.items()):
            if row[5] == 0 and minute != first:
                del rows[minute]
                metrics["invalid_ohlcv_or_zero_volume"] += 1
        if first in rows and rows[first][5] == 0:
            metrics["opening_volume_missing_candidates"] += 1
    count = sum(map(len, days.values()))
    return days, dict(status="ok" if count else "empty", raw_rows=len(timestamps), accepted_rows=count,
                      detail=None if count else "沒有通過已結束日盤、區間、時間戳與有效 OHLCV 檢查",
                      excluded=dict(metrics))


def official_rows(raw, source, feed, day, symbols):
    data = json.loads(raw)
    if str(data.get("stat", "")).lower() != "ok" or data.get("date") != day.replace("-", ""):
        return None
    tables = [data] if (source, feed) == ("twse", "limits") else data.get("tables", [])
    for table in tables:
        fields = table.get("fields", [])
        if not fields or not table.get("data"):
            continue
        if feed == "limits":
            # 同名欄位出現兩次，前三個只能取表頭「本日」群組。
            keys = ["漲停價", "開盤競價基準", "跌停價"]
            if fields[2:5] != keys or not any(g.get("title") == "本日" and g.get("start") == 2 and
                                                 g.get("span") == 3 for g in table.get("groups", [])):
                continue
            return {r[0]: dict(zip(("up", "reference", "down"), (number(x) for x in r[2:5])))
                    for r in table["data"] if r[0] in symbols}
        if feed == "daytrade":
            flag = "暫停現股賣出後現款買進當沖註記"
            if fields[:2] != ["證券代號", "證券名稱"] or flag not in fields:
                continue
            pos = fields.index(flag)
            rows = {r[0]: dict(dayTrade=True, shortAllowed=not r[pos].strip()) for r in table["data"]
                    if r[0] in symbols}
            for row in table.get("disposalData", []):
                if isinstance(row, list) and row and row[0] in symbols:
                    rows[row[0]] = dict(dayTrade=False, shortAllowed=False)
            return rows
        close_field, open_field = ("收盤價", "開盤價") if source == "twse" else ("收盤", "開盤")
        expected = [close_field, open_field, "成交股數"]
        if source == "tpex":
            expected += ["次日 漲停價", "次日 參考價", "次日 跌停價"]
        if not all(key in fields for key in expected):
            continue
        indices = [fields.index(key) for key in expected]
        rows = {}
        for r in table["data"]:
            if r[0] in symbols:
                close, opening, shares, *next_limits = (number(r[i]) for i in indices)
                rows[r[0]] = dict(close=close, open=opening, shares=int(shares) if shares is not None else None,
                                  label=r[1])
                if next_limits:
                    rows[r[0]]["nextLimits"] = dict(zip(("up", "reference", "down"), next_limits))
        return rows
    return None


def number(value):
    try:
        n = float(str(value).replace(",", ""))
    except ValueError:
        return None
    return n if math.isfinite(n) else None


def save_response(path, raw, atomic):
    if not path.exists() or path.read_bytes() != raw:
        atomic(path, raw)


def download(raw_dir, db, now, atomic):
    raw_dir.mkdir(exist_ok=True)
    symbols = catalog(db)
    periods = list(windows(now))
    first = datetime.fromtimestamp(periods[-1][0], TAIPEI).date()
    last = datetime.fromtimestamp(periods[0][1] - 1, TAIPEI).date()
    dates = [first + timedelta(days=i) for i in range(-7, (last - first).days + 1)]
    jobs = [(code, info, window) for window in periods for code, info in symbols.items()]

    def yahoo_job(job):
        code, info, (start, end) = job
        suffixes = [info["yahoo"].split(".")[1]] if info["yahoo"] else ["TW", "TWO"]
        results = []
        for suffix in suffixes:
            for host in ("query1", "query2"):
                url = (f"https://{host}.finance.yahoo.com/v8/finance/chart/{code}.{suffix}"
                       f"?interval=1m&period1={start}&period2={end}")
                response = fetch(url)
                raw = response.stdout
                label = sha256(raw).hexdigest()[:12]
                path = raw_dir / f"Yahoo_{code}.{suffix}_{start}_{end}_{host}_{label}.json"
                save_response(path, raw, atomic)
                try:
                    _, result = yahoo_bars(raw, code, suffix, (start, end))
                except (ValueError, KeyError, TypeError, IndexError, OverflowError) as exc:
                    detail = response.stderr.decode(errors="replace").strip() or str(exc)
                    result = dict(status="error", detail=detail)
                if response.returncode and result["status"] != "rejected":
                    result.update(status="error", detail=response.stderr.decode(errors="replace").strip())
                results.append(dict(result, url=url, file=path.name, bytes=len(raw)))
                if result["status"] == "ok":
                    return code, results
        return code, results

    def official_job(source):
        result = []
        for day in dates:
            if day.weekday() >= 5:
                continue
            for feed, pattern in FEEDS[source].items():
                if day < first and (source, feed) != ("tpex", "daily"):
                    continue
                url = pattern.format(day=day)
                path = raw_dir / f"{source}_{feed}_{day}.json"
                raw = path.read_bytes() if path.exists() else b""
                try:
                    cached = official_rows(raw, source, feed, day.isoformat(), symbols) is not None
                except (ValueError, KeyError, TypeError, IndexError):
                    cached = False
                if cached:
                    continue
                usable = False
                detail = "官方回應無符合該查詢日的資料或欄位"
                raw = b""
                # 櫃買日行情約 2MB，尖峰時 45 秒仍會截斷；拉長逾時並重試，壞檔不寫成快取。
                timeout = 180 if (source, feed) == ("tpex", "daily") else 45
                for attempt in range(4):
                    response = fetch(url, timeout=timeout, retries=2)
                    raw = response.stdout
                    try:
                        usable = (not response.returncode
                                  and official_rows(raw, source, feed, day.isoformat(), symbols) is not None)
                    except (ValueError, KeyError, TypeError, IndexError, json.JSONDecodeError):
                        usable = False
                    detail = response.stderr.decode(errors="replace").strip() or (
                        None if usable else "官方回應無符合該查詢日的資料或欄位"
                    )
                    if usable:
                        break
                    pacing.sleep(3.1)
                if usable:
                    save_response(path, raw, atomic)
                result.append(dict(url=url, file=path.name, status="ok" if usable else "unavailable",
                                   bytes=len(raw), detail=detail))
                pacing.sleep(3.1)
        return result

    with ThreadPoolExecutor(max_workers=8) as pool:
        official = {source: pool.submit(official_job, source) for source in FEEDS}
        yahoo = {code: [] for code in symbols}
        for code, attempts in pool.map(yahoo_job, jobs):
            yahoo[code].append(attempts)
        return dict(checked_at=now.isoformat(), yahoo=yahoo,
                    official={source: result.result() for source, result in official.items()})


def official_data(paths, symbols):
    tables = {}
    for path in paths:
        if match := OFFICIAL_FILE.fullmatch(path.name):
            source, feed, day = match.groups()
            try:
                if (rows := official_rows(path.read_bytes(), source, feed, day, symbols)) is not None:
                    tables.setdefault((source, feed), {})[day] = rows
            except (ValueError, KeyError, TypeError, IndexError):
                continue
    return tables


def metadata(code, suffix, day, official, has_auction):
    source = "twse" if suffix == "TW" else "tpex"
    daily = official.get((source, "daily"), {})
    record = daily.get(day, {}).get(code, {})
    eligibility = official.get((source, "daytrade"), {}).get(day, {}).get(code, {})
    details = dict(volumeUnit="股", dayTrade=eligibility.get("dayTrade"),
                   shortAllowed=eligibility.get("shortAllowed"),
                   dayTradeSource=SOURCES[source]["daytrade"] if eligibility else None,
                   closeAuction=dict(available=has_auction, officialClose=record.get("close"),
                                     officialSource=SOURCES[source]["daily"] if record.get("close") is not None else None))
    if record.get("shares") is not None:
        details["officialDayVolume"] = record["shares"]
    bounds = {}
    reference_day = day
    if source == "twse":
        bounds = official.get((source, "limits"), {}).get(day, {}).get(code, {})
        bound_source = SOURCES[source]["limits"]
    elif source == "tpex":
        twse_days = official.get(("twse", "daily"), {})
        previous_days = [known for known in daily.keys() | twse_days.keys() if known < day]
        reference_day = max(previous_days, default=None)
        # 櫃買漲跌停來自前一交易日的次日欄。前一日日行情缺失時，不可改用更早一天。
        if reference_day in daily:
            bounds = daily.get(reference_day, {}).get(code, {}).get("nextLimits", {})
        bound_source = f'{SOURCES[source]["daily"]} 次日欄'
    up, reference, down = (bounds.get(k) for k in ("up", "reference", "down"))
    if all(isinstance(n, (int, float)) and n > 0 for n in (up, reference, down)):
        if down <= reference <= up and up <= reference * 1.100001 and down >= reference * 0.899999:
            details["limits"] = dict(up=up, down=down, settlement=reference,
                                     referenceDay=reference_day, source=bound_source)
    return details


def import_stocks(db, raw_dir):
    symbols = catalog(db)
    paths = sorted(raw_dir.glob("*.json"), key=lambda p: (p.stat().st_mtime_ns, p.name))
    official = official_data(paths, symbols)
    grouped = {}
    for path in paths:
        if not (match := YAHOO_FILE.fullmatch(path.name)):
            continue
        code, suffix, start, end, _ = match.groups()
        if code not in symbols or symbols[code]["yahoo"] not in (None, f"{code}.{suffix}"):
            continue
        try:
            days, _ = yahoo_bars(path.read_bytes(), code, suffix, (int(start), int(end)))
        except (ValueError, KeyError, TypeError, IndexError, OverflowError):
            continue
        for day, bars in days.items():
            rows = grouped.setdefault((code, suffix, day), {})
            first = min(bars)
            for minute, row in bars.items():
                if minute not in rows or row[5] or rows[minute][5] == 0:
                    rows[minute] = [*row, path.name] if minute == first else row

    rewritten = 0
    with db:
        db.execute("DELETE FROM minute_bars AS bar WHERE EXISTS (SELECT 1 FROM sessions AS session "
                   "WHERE session.symbol=bar.symbol AND session.id=bar.session AND session.section=? "
                   "AND bar.minute>=session.last_minute-? AND bar.minute<session.last_minute)",
                   (SECTION, CLOSING_CALL_MINUTES))
        for (code, suffix, day), rows in sorted(grouped.items()):
            source = "twse" if suffix == "TW" else "tpex"
            daily = official.get((source, "daily"), {})
            record = daily.get(day, {}).get(code, {})
            if day in daily and (record.get("shares") or 0) <= 0:
                continue
            registered_suffix = db.execute("SELECT suffix FROM stock_catalog WHERE symbol=?", (code,)).fetchone()[0]
            if registered_suffix not in ("", suffix):
                continue
            start = clock_minute(date.fromisoformat(day), time(9))
            end = clock_minute(date.fromisoformat(day), time(13, 30))
            key = f"{day}/{SECTION}"
            auction = rows.get(end)
            official_close = record.get("close")
            if auction and (len(set(auction[1:5])) != 1 or official_close is None or auction[4] != official_close):
                del rows[end]
                auction = None
            if not auction:
                db.execute("DELETE FROM minute_bars WHERE symbol=? AND session=? AND minute=?", (code, key, end))
            if not rows:
                continue
            details = metadata(code, suffix, day, official, bool(auction))
            if code.startswith("00") and code not in DEFAULTS and "limits" not in details:
                continue
            # 重疊來源只能保留同日最早一根，既有的正量行情也優先於缺量行情。
            existing_first = db.execute("SELECT MIN(minute) FROM minute_bars WHERE symbol=? AND session=? AND volume>0",
                                        (code, key)).fetchone()[0]
            if existing_first == start and (start not in rows or rows[start][5] == 0):
                rows[start] = db.execute("SELECT minute,open,high,low,close,volume FROM minute_bars "
                                         "WHERE symbol=? AND session=? AND minute=?", (code, key, start)).fetchone()
            first = min(rows)
            for minute, row in list(rows.items()):
                has_volume = row[5] > 0
                if not has_volume and (minute != first or (existing_first is not None and existing_first <= minute)):
                    del rows[minute]
                    continue
                if has_volume and minute != start:
                    continue
                official_open = record.get("open")
                status = "unknown" if official_open is None else "match" if row[1] == official_open else "mismatch"
                limits = details.get("limits")
                bounds_status = ("unknown" if limits is None else "inside"
                                 if limits["down"] <= row[3] and row[2] <= limits["up"] else "outside")
                kept = has_volume or bounds_status == "inside"
                details["openCheck"] = dict(
                    minute=minute, sourceFile=row[6] if len(row) > 6 else None, sourceOpen=row[1], officialOpen=official_open,
                    officialSource=SOURCES[source]["daily"] if official_open is not None else None,
                    status=status, boundsStatus=bounds_status, retained=kept,
                )
                if not kept:
                    del rows[minute]
            if not rows and existing_first is None:
                continue
            db.execute("DELETE FROM minute_bars WHERE symbol=? AND session=? AND volume=0", (code, key))
            db.execute("UPDATE stock_catalog SET suffix=?, label=CASE WHEN ? IS NULL THEN label ELSE ? END "
                       "WHERE symbol=?", (suffix, record.get("label"), record.get("label"), code))
            db.execute("INSERT OR IGNORE INTO sessions VALUES (?,?,?,?,?,?,?,?)",
                       (code, key, day, SECTION, start, end, "", f"Yahoo Finance {code}.{suffix}"))
            existing = {row[0]: row[1:] for row in db.execute(
                "SELECT minute,open,high,low,close,volume FROM minute_bars WHERE symbol=? AND session=?",
                (code, key))}
            for minute, row in rows.items():
                values = tuple(row[:6])
                previous = existing.get(minute)
                if previous is None:
                    db.execute("INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?)", (code, key, *values))
                elif tuple(previous) != values and (minute == start or previous[4] == 0):
                    # 只修正開盤核對用的那一根；其餘既有分鐘不覆蓋。
                    db.execute("UPDATE minute_bars SET open=?, high=?, low=?, close=?, volume=? "
                               "WHERE symbol=? AND session=? AND minute=?",
                               (*values[1:], code, key, minute))
                    rewritten += 1
            previous_meta = db.execute(
                "SELECT metadata FROM stock_meta WHERE symbol=? AND session=?", (code, key)
            ).fetchone()
            # 當日官方日行情沒抓到時，保留已核對過的漲跌停與收盤資料。
            if previous_meta and day not in daily:
                old = json.loads(previous_meta[0])
                for field in ("limits", "dayTrade", "dayTradeSource", "shortAllowed",
                              "officialDayVolume", "closeAuction", "openCheck"):
                    if field in old:
                        details[field] = old[field]
            elif previous_meta and "limits" not in details:
                old = json.loads(previous_meta[0])
                if "limits" in old:
                    details["limits"] = old["limits"]
            db.execute("INSERT INTO stock_meta VALUES (?,?,?) ON CONFLICT(symbol,session) "
                       "DO UPDATE SET metadata=excluded.metadata",
                       (code, key, json.dumps(details, ensure_ascii=False)))
        db.execute("DELETE FROM sessions AS session WHERE session.section=? AND NOT EXISTS ("
                   "SELECT 1 FROM minute_bars AS bar WHERE bar.symbol=session.symbol AND bar.session=session.id)",
                   (SECTION,))
    return rewritten
