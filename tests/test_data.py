import csv
from base64 import b64decode
from contextlib import closing
from datetime import date, datetime, time
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

import update_data as app


class DataTests(unittest.TestCase):
    def require_raw(self, *names):
        missing = [name for name in names if not (app.RAW / name).is_file()]
        if missing:
            self.skipTest("缺少本機 raw 快取：" + ", ".join(missing))

    def test_known_tick_aggregation(self):
        ticks = [(2, 1, 103, 8), (1, 3, 104, 2), (1, 0, 100, 3), (1, 3, 102, 1), (1, 10, 99, 4)]
        self.assertEqual(app.aggregate_tx(ticks), [[1, 100, 104, 99, 99, 10], [2, 103, 103, 103, 103, 8]])

    def test_tx_touch_path_preserves_same_second_input_order(self):
        paths = {}
        ticks = [(1, 0, 100, 3), (1, 1, 100, 5), (1, 3, 230, 2), (1, 3, 99, 4), (1, 60, 100, 6)]
        self.assertEqual(app.aggregate_tx(ticks, paths), [[1, 100, 230, 99, 100, 20]])
        self.assertEqual(bytes(paths[1]), bytes([0, 0, 3, 132, 2, 0, 133, 2, 57, 2]))

    def test_prune_keeps_recent_days_only(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript(app.SCHEMA)
            rows = []
            for offset, day in enumerate(("2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04")):
                key = f"{day}/電子盤"
                rows.append(("NQ", key, day, "電子盤", 100 + offset, 200 + offset, "", "test"))
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)", rows[-1])
                db.execute("INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?)",
                           ("NQ", key, 100 + offset, 1, 1, 1, 1, 1))
            removed = app.prune(db, 2)
            self.assertEqual(removed, {"NQ": 2})
            self.assertEqual(
                [row[0] for row in db.execute("SELECT day FROM sessions ORDER BY day")],
                ["2026-01-03", "2026-01-04"],
            )
            self.assertEqual(db.execute("SELECT COUNT(*) FROM minute_bars").fetchone()[0], 2)

    def test_prune_keeps_settlement_before_earliest_tx_day(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript(app.SCHEMA)
            for day, section in (("2026-11-19", "日盤"), ("2026-11-20", "日盤"), ("2026-11-23", "日盤")):
                key = f"{day}/{section}"
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)",
                           ("TX", key, day, section, 1, 2, "202612", "test"))
                db.execute("INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?)",
                           ("TX", key, 1, 1, 1, 1, 1, 1))
            for day in ("2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20"):
                db.execute("INSERT INTO tx_settlements VALUES (?,?,?,?)", (day, "202612", 100, 1))
            app.prune(db, 2)
            kept = [row[0] for row in db.execute("SELECT DISTINCT day FROM sessions WHERE symbol='TX' ORDER BY day")]
            self.assertEqual(kept, ["2026-11-20", "2026-11-23"])
            settlements = [row[0] for row in db.execute("SELECT day FROM tx_settlements ORDER BY day")]
            self.assertEqual(settlements, ["2026-11-19", "2026-11-20"])
            self.assertNotIn("2026-11-17", settlements)

    def test_import_raw_does_not_rewrite_existing_minutes(self):
        with TemporaryDirectory() as directory:
            raw = Path(directory)
            (raw / "Yahoo_NQ_keep.json").write_bytes(b"{}")
            batches = [("2026-12-01", "電子盤", 10, 11, "", [[10, 9, 9, 9, 9, 9], [11, 3, 4, 2, 3, 3]])]
            with closing(sqlite3.connect(":memory:")) as db:
                db.executescript(app.SCHEMA)
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)",
                           ("NQ", "2026-12-01/電子盤", "2026-12-01", "電子盤", 10, 10, "", "old"))
                db.execute("INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?)",
                           ("NQ", "2026-12-01/電子盤", 10, 1, 2, 0.5, 1.5, 9))
                with patch.object(app, "RAW", raw), patch.object(app, "yahoo_sessions", return_value=batches):
                    self.assertEqual(app.import_raw(db), [])
                row = db.execute(
                    "SELECT open, high, low, close, volume FROM minute_bars WHERE minute=10"
                ).fetchone()
                self.assertEqual(row, (1, 2, 0.5, 1.5, 9))
                added = db.execute(
                    "SELECT open, close FROM minute_bars WHERE minute=11"
                ).fetchone()
                self.assertEqual(added, (3, 3))

    def test_official_timeout_marks_affected_stocks_and_blocks_commit(self):
        stock_download = {
            "yahoo": {"6488": [[{"status": "ok"}]], "2330": [[{"status": "ok"}]]},
            "official": {
                "twse": [{"file": "twse_daily_2026-12-30.json", "status": "ok", "detail": None}],
                "tpex": [{"file": "tpex_daily_2026-12-30.json", "status": "unavailable",
                          "detail": "curl: (28) Operation timed out", "bytes": 48192}],
            },
        }
        failed = app.failed_sources({}, stock_download, [])
        self.assertIn("6488", failed)
        self.assertIn("8299", failed)
        self.assertNotIn("2330", failed)
        self.assertTrue(app.severe_fetch_failure(failed, {"symbols": {
            symbol: {"fallback": {"status": "ok"}} for symbol in app.YAHOO_SYMBOLS
        }}, stock_download, []))
        older = {
            "yahoo": {"6488": [[{"status": "ok"}]], "2330": [[{"status": "ok"}]]},
            "official": {
                "twse": [
                    {"file": "twse_daily_2026-12-23.json", "status": "unavailable",
                     "detail": "curl: (6) Could not resolve host: www.twse.com.tw", "bytes": 0},
                    {"file": "twse_daily_2026-12-30.json", "status": "ok", "detail": None},
                ],
                "tpex": [{"file": "tpex_daily_2026-12-23.json", "status": "ok", "detail": None},
                         {"file": "tpex_daily_2026-12-30.json", "status": "ok", "detail": None}],
            },
        }
        older_failed = app.failed_sources({}, older, [])
        self.assertIn("2330", older_failed)
        self.assertFalse(app.severe_fetch_failure(older_failed, {"symbols": {
            symbol: {"fallback": {"status": "ok"}} for symbol in app.YAHOO_SYMBOLS
        }}, older, []))
        previous_tpex = {
            "yahoo": {"6488": [[{"status": "ok"}]], "2330": [[{"status": "ok"}]]},
            "official": {
                "twse": [{"file": "twse_daily_2026-12-30.json", "status": "ok", "detail": None},
                         {"file": "twse_daily_2026-12-31.json", "status": "ok", "detail": None}],
                "tpex": [{"file": "tpex_daily_2026-12-30.json", "status": "unavailable",
                          "detail": "curl: (22) The requested URL returned error: 525", "bytes": 0},
                         {"file": "tpex_daily_2026-12-31.json", "status": "ok", "detail": None}],
            },
        }
        previous_failed = app.failed_sources({}, previous_tpex, [])
        self.assertIn("6488", previous_failed)
        self.assertTrue(app.severe_fetch_failure(previous_failed, {"symbols": {
            symbol: {"fallback": {"status": "ok"}} for symbol in app.YAHOO_SYMBOLS
        }}, previous_tpex, []))

    def test_build_only_does_not_change_database(self):
        db_path = app.DATA / "market.sqlite3"
        before = db_path.read_bytes()
        app.main(["--build-only"])
        self.assertEqual(db_path.read_bytes(), before)

    def test_build_only_keeps_prior_fetch_status(self):
        status_path = app.DATA / "ci_status.json"
        previous = status_path.read_text(encoding="utf-8") if status_path.exists() else None
        try:
            status_path.write_text(json.dumps({"failed_symbols": ["6488"], "fetch_ok": True}), encoding="utf-8")
            app.main(["--build-only"])
            kept = json.loads(status_path.read_text(encoding="utf-8"))
            self.assertEqual(kept["failed_symbols"], ["6488"])
        finally:
            if previous is None:
                status_path.unlink(missing_ok=True)
            else:
                status_path.write_text(previous, encoding="utf-8")

    def test_tx_official_archive_and_roll(self):
        self.require_raw("Daily_2026_12_16.zip", "Daily_2026_12_17.zip")
        file = app.RAW / "Daily_2026_12_16.zip"
        self.assertTrue(file.is_file())
        sessions = {row[1]: row for row in app.tx_sessions(file, file.read_bytes())}
        day = sessions["日盤"]
        self.assertEqual((day[0], day[4]), ("2026-12-16", "202612"))
        self.assertEqual((app.minute_for(date(2026, 12, 16), time(8, 45), app.TAIPEI),
                          app.minute_for(date(2026, 12, 16), time(13, 29), app.TAIPEI)), (day[2], day[3]))
        with zipfile.ZipFile(file) as archive:
            with io.TextIOWrapper(archive.open(archive.namelist()[0]), encoding="cp950") as stream:
                reader = csv.DictReader(stream)
                first_minute = [(int(row["成交價格"]), int(row["成交數量(B+S)"])) for row in reader
                                if row["成交日期"] == "20261216" and row["商品代號"].strip() == "TX"
                                and row["到期月份(週別)"].strip() == "202612" and row["成交時間"].startswith("0845")]
        prices, volume = zip(*first_minute)
        self.assertEqual(day[5][0], [day[2], prices[0], max(prices), min(prices), prices[-1], sum(volume) // 2])
        night = sessions["夜盤"]
        self.assertEqual(datetime.fromtimestamp(night[5][0][0] * 60, app.TAIPEI).date(), date(2026, 12, 15))
        self.assertEqual(datetime.fromtimestamp(night[5][-1][0] * 60, app.TAIPEI).date(), date(2026, 12, 16))
        next_file = app.RAW / "Daily_2026_12_17.zip"
        self.assertTrue(all(row[4] == "202701" for row in app.tx_sessions(next_file, next_file.read_bytes())))
        by_volume = list(app.tx_sessions(file, file.read_bytes(), {"202612": 1, "202701": 2}))
        self.assertTrue(all(row[4] == "202701" for row in by_volume))

    def test_yahoo_real_raw_is_minute_data_and_excludes_unfinished_day(self):
        self.require_raw(*(f"Yahoo_{symbol}_20261231_7d.json" for symbol in ("NQ", "ES", "CL", "GC")))
        for symbol in ("NQ", "ES", "CL", "GC"):
            with self.subTest(symbol=symbol):
                path = app.RAW / f"Yahoo_{symbol}_20261231_7d.json"
                diagnostics = {}
                batch = list(app.yahoo_sessions(symbol, path.read_bytes(), diagnostics=diagnostics))
                self.assertEqual(len(batch), 6)
                self.assertEqual(batch[-1][0], "2026-12-30")
                self.assertEqual(diagnostics["raw_rows"], diagnostics["accepted_rows"] + sum(diagnostics["excluded"].values()))
                self.assertGreater(diagnostics["excluded"]["unaligned_timestamp"], 0)
                for day, _, start, end, _, bars in batch:
                    self.assertEqual(list({row[0]: None for row in bars}), sorted({row[0] for row in bars}))
                    self.assertTrue(all(start <= r[0] <= end and r[3] <= min(r[1], r[4]) and
                                        r[2] >= max(r[1], r[4]) and r[5] >= 0 for r in bars))
                    self.assertEqual(datetime.fromtimestamp(end * 60, app.NY).date().isoformat(), day)

    def test_yahoo_windows_cover_rolling_limit_without_exceeding_seven_days(self):
        for day in (date(2026, 3, 10), date(2026, 11, 3), date(2026, 12, 31)):
            with self.subTest(day=day):
                now = datetime.combine(day, time(20, 17, 25), app.NY)
                windows = list(app.yahoo_windows(now))
                self.assertEqual(windows[0][1], int(now.timestamp()) // 60 * 60)
                self.assertEqual(windows[0][1] - windows[-1][0], 30 * 86400 - 60)
                for start, end in windows:
                    self.assertLessEqual(end - start, 7 * 86400)
                    self.assertGreater(end, start)
                for current, older in zip(windows, windows[1:]):
                    self.assertEqual(current[0], older[1])
                    self.assertEqual(datetime.fromtimestamp(current[0], app.NY).time(), time(18))

    def test_yahoo_segment_ingest_keeps_final_candle_and_existing_days(self):
        self.require_raw("Yahoo_NQ_20261231_7d.json")
        raw = (app.RAW / "Yahoo_NQ_20261231_7d.json").read_bytes()
        days = (date(2026, 12, 29), date(2026, 12, 30))
        seconds = lambda day, clock: app.minute_for(day, clock, app.NY) * 60
        windows = [
            (seconds(date(2026, 12, 28), time(18)), seconds(days[0], time(17))),
            (seconds(days[0], time(18)), seconds(days[1], time(17))),
        ]
        now = datetime.combine(days[1], time(18, 30), app.NY)
        with TemporaryDirectory(dir=app.TMP) as directory, closing(sqlite3.connect(":memory:")) as db:
            db.executescript(app.SCHEMA)
            with patch.object(app, "RAW", Path(directory)), patch.object(app, "fetch", return_value=raw) as fetch:
                for index, window in enumerate(windows, 1):
                    result = app.fetch_yahoo("NQ", now, window)
                    self.assertEqual(result["status"], "ok")
                    self.assertIn(f"period1={window[0]}&period2={window[1]}", fetch.call_args.args[0])
                    self.assertEqual(app.import_raw(db), [])
                    self.assertEqual(app.import_raw(db), [])
                    rows = db.execute("SELECT day,MAX(minute) FROM sessions JOIN minute_bars "
                                      "ON sessions.id=minute_bars.session AND sessions.symbol=minute_bars.symbol "
                                      "GROUP BY day ORDER BY day").fetchall()
                    self.assertEqual(rows, [(day.isoformat(), seconds(day, time(16, 59)) // 60) for day in days[:index]])

    def test_yahoo_preserves_raw_empty_and_rejected_segments_without_importing_them(self):
        self.require_raw("Yahoo_NQ_20261231_7d.json")
        chart = json.loads((app.RAW / "Yahoo_NQ_20261231_7d.json").read_bytes())
        chart["chart"]["result"][0].pop("timestamp")
        chart["chart"]["result"][0]["indicators"] = {}
        empty = json.dumps(chart).encode()
        rejected = subprocess.CalledProcessError(
            22, ["curl"], output=b'{"chart":{"result":null,"error":{"description":"outside last 30 days"}}}',
            stderr=b"curl: (22) HTTP 422",
        )
        now = datetime.combine(date(2026, 12, 30), time(20), app.NY)
        with TemporaryDirectory(dir=app.TMP) as directory, patch.object(app, "RAW", Path(directory)):
            with patch.object(app, "fetch", side_effect=[empty, rejected]):
                result = app.fetch_yahoo("NQ", now, next(app.yahoo_windows(now)))
            self.assertEqual([a["status"] for a in result["attempts"]], ["empty", "rejected"])
            self.assertEqual(result["status"], "rejected")
            self.assertEqual(result["attempts"][1]["detail"], "outside last 30 days")
            self.assertEqual(result["attempts"][0]["raw_rows"], 0)
            for attempt, source in zip(result["attempts"], [empty, rejected.output]):
                self.assertEqual((Path(directory) / attempt["response_file"]).read_bytes(), source)
            with patch.object(app, "fetch", return_value=rejected.output):
                result = app.fetch_yahoo("NQ", now, next(app.yahoo_windows(now)))
            self.assertEqual([a["status"] for a in result["attempts"]], ["rejected", "rejected"])
            with closing(sqlite3.connect(":memory:")) as db:
                db.executescript(app.SCHEMA)
                self.assertEqual(app.import_raw(db), [])
                self.assertEqual(db.execute("SELECT COUNT(*) FROM imports").fetchone()[0], 0)

    def test_offline_bundle_matches_database_and_report(self):
        report = json.loads((app.DATA / "coverage.json").read_text())
        path = app.HTML_OUTPUT
        if not path.is_file():
            path = app.HTML_ALIAS
        if not path.is_file():
            self.skipTest("缺少打包成品 index.html")
        content = path.read_text(encoding="utf-8")
        self.assertEqual(path.stat().st_size, report["html_bytes"])
        self.assertLess(path.stat().st_size, app.HTML_SIZE_LIMIT)
        self.assertNotRegex(content, r'''(?i)\b(?:src|href|srcset|poster|action)\s*=\s*["']?(?:https?:)?//''')
        self.assertNotRegex(content, r"(?i)@import\b|\burl\([^)]*(?:https?:)?//")
        self.assertNotRegex(content, r"\b(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(")
        self.assertIn("connect-src 'self'", content)
        self.assertLess(path.stat().st_size, 5_000_000)
        manifest = json.loads(re.search(r'<script id="market-data" type="application/json">(.+?)</script>', content).group(1))
        data = {}
        for symbol, entry in manifest.items():
            blob = (app.ROOT / entry["file"]).read_bytes()
            self.assertEqual(hashlib.sha256(blob).hexdigest(), entry["sha256"])
            data[symbol] = json.loads(gzip.decompress(blob))
            self.assertEqual(len(data[symbol]), entry["sessions"])
        with closing(sqlite3.connect(app.DATA / "market.sqlite3")) as db:
            self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")
            rebuilt_data, rebuilt_html = app.package(db, report["html_days_limit"])
            self.assertEqual({symbol: sessions for symbol, sessions in rebuilt_data.items() if sessions}, data)
            self.assertEqual(path.read_bytes(), rebuilt_html)
            if app.HTML_ALIAS.is_file():
                self.assertEqual(app.HTML_ALIAS.read_bytes(), rebuilt_html)
        for symbol, sessions in data.items():
            self.assertTrue(sessions)
            for field, value in app.quality(sessions, stock=symbol not in app.TICKS).items():
                self.assertEqual(report["symbols"][symbol][field], value)
        self.assertEqual(report["symbols"]["TX"]["tick_minutes"], report["symbols"]["TX"]["bars"])
        for session in data["TX"]:
            self.assertEqual(len(session["ticks"]), len(session["rows"]))
            self.assertTrue(all(b64decode(tick) for tick in session["ticks"]))
        locked_day = next((s for s in data["TX"] if s["day"] == "2026-11-24" and s["section"] == "日盤"), None)
        if locked_day and locked_day["contract"] == "202612":
            self.assertEqual(locked_day["limits"], {"up": 40324, "down": 32994, "settlement": 36659,
                                                   "referenceDay": "2026-11-23"})
            self.assertTrue(any(bar[1:5] == [40324] * 4 for bar in locked_day["rows"]))


if __name__ == "__main__":
    unittest.main()
