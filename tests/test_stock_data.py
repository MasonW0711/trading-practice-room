from contextlib import closing
from datetime import date, time
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

import data_stock as stocks
import update_data as app


class StockDataTests(unittest.TestCase):
    def require_stock_raw(self, *names):
        missing = [name for name in names if not (app.RAW / "stocks" / name).is_file()]
        if missing:
            self.skipTest("缺少本機台股 raw 快取：" + ", ".join(missing))

    def test_catalog_persists_custom_symbols_and_packages_empty_rows(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript(app.SCHEMA + stocks.SCHEMA)
            stocks.register(db, ["1102", "3081.TWO"])
            stocks.register(db, [])
            catalog = stocks.catalog(db)
            self.assertEqual(catalog["3081"]["exchange"], "TPEx")
            self.assertIsNone(catalog["1102"]["exchange"])
            self.assertEqual(len(catalog), len(stocks.DEFAULTS) + 2)
            self.assertNotIn("1101", catalog)
            self.assertIn("2330", stocks.published(db))
            data, html = app.package(db, 45)
            self.assertEqual(data["3081"], [])
            self.assertIn(b'"3081":{"label":"3081","etf":false,"exchange":"TPEx"', html)
            with self.assertRaises(ValueError):
                stocks.register(db, ["2330.TWO"])
            with self.assertRaises(ValueError):
                stocks.register(db, ["00679B"])

    def test_verified_archive_and_official_companions(self):
        day = "2026-12-30"
        raw = app.RAW / "stocks"
        if not raw.is_dir() or not any(raw.glob("*.json")):
            self.skipTest("缺少本機台股 raw 快取目錄")
        official = stocks.official_data(raw.glob("*.json"), stocks.DEFAULTS)
        listed = stocks.metadata("2330", "TW", day, official, False)
        self.assertEqual(listed["limits"], dict(up=2350.0, down=1930.0, settlement=2140.0,
                                                referenceDay=day, source="TWSE TWT84U"))
        self.assertEqual(listed["officialDayVolume"], 17_017_532)
        self.assertTrue(listed["shortAllowed"])
        otc = stocks.metadata("6488", "TWO", day, official, False)
        self.assertEqual(otc["limits"]["referenceDay"], "2026-12-29")
        self.assertEqual(otc["closeAuction"]["officialClose"], 571)
        self.assertTrue(otc["dayTrade"])
        self.assertFalse(otc["shortAllowed"])
        self.assertEqual(stocks.metadata("6488", "TWO", "2026-12-28", official, False)["limits"]["referenceDay"],
                         "2026-12-24")
        with closing(sqlite3.connect(app.DATA / "market.sqlite3")) as db:
            rows = db.execute("SELECT minute,open,high,low,close,volume FROM minute_bars "
                              "WHERE symbol='6488' AND session=? ORDER BY minute", (f"{day}/{stocks.SECTION}",)).fetchall()
            taipei_cutoff = stocks.clock_minute(date.fromisoformat(day), time(13, 25))
            listed_tail = db.execute("SELECT minute,close FROM minute_bars WHERE symbol='2330' AND session=? "
                                     "ORDER BY minute DESC LIMIT 1", (f"{day}/{stocks.SECTION}",)).fetchone()
            self.assertEqual(listed_tail, (taipei_cutoff - 1, 2180))
        self.assertEqual(rows[-1][0], stocks.clock_minute(date.fromisoformat(day), time(13, 24)))
        self.assertEqual(rows[-1][4], 572)
        self.assertTrue(any(row[5] % 1000 for row in rows))
        self.assertEqual(sum(row[5] for row in rows), 21_605_763)
        self.assertLess(sum(row[5] for row in rows), otc["officialDayVolume"])

    def test_retains_auction_only_with_a_matching_positive_volume_source_row(self):
        raw = app.RAW / "stocks"
        day = "2026-12-30"
        self.require_stock_raw(f"twse_daily_{day}.json")
        end = stocks.clock_minute(date.fromisoformat(day), time(13, 30))
        start = end - 270
        meta = dict(symbol="2330.TW", currency="TWD", dataGranularity="1m",
                    exchangeTimezoneName="Asia/Taipei", instrumentType="EQUITY")
        # 測試用的最短 Yahoo API 回應，與正式行情檔分開。
        result = dict(meta=meta, timestamp=[minute * 60 for minute in (start, end - 6, end - 5, end - 1, end)],
                      indicators=dict(quote=[dict.fromkeys(
                          ("open", "high", "low", "close"), [2135, 2170, 2165, 2175, 2175]
                      ) | dict(volume=[1000, 1500, 750, 500, 2000])]))
        response = dict(chart=dict(result=[result], error=None))
        with TemporaryDirectory(dir=app.TMP) as folder, closing(sqlite3.connect(":memory:")) as db:
            directory = Path(folder)
            (directory / f"twse_daily_{day}.json").write_bytes((raw / f"twse_daily_{day}.json").read_bytes())
            path = directory / f"Yahoo_2330.TW_{start * 60}_{(end + 1) * 60}_query1_123.json"
            path.write_text(json.dumps(response))
            db.executescript(app.SCHEMA + stocks.SCHEMA)
            stocks.register(db, [])
            session_id = f"{day}/{stocks.SECTION}"
            with db:
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)",
                           ("2330", session_id, day, stocks.SECTION, start, end, "", "Yahoo Finance 2330.TW"))
                db.execute("INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?)",
                           ("2330", session_id, end - 5, 2165, 2165, 2165, 2165, 750))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            session = data["2330"][0]
            self.assertEqual([row[0] for row in session["rows"]], [start, end - 6, end])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM minute_bars WHERE minute>=? AND minute<?",
                                        (end - 5, end)).fetchone()[0], 0)
            _, diagnostics = stocks.yahoo_bars(path.read_bytes(), "2330", "TW", (start * 60, (end + 1) * 60))
            self.assertEqual(diagnostics["excluded"]["closing_call_wait"], 2)
            self.assertEqual(session["rows"][-1], [end, 2175, 2175, 2175, 2175, 2000, "auction"])
            self.assertTrue(session["closeAuction"]["available"])
            self.assertEqual(session["openCheck"]["status"], "match")
            self.assertEqual(app.quality(data["2330"], stock=True)["opening_mismatch_days"], 0)
            quote = result["indicators"]["quote"][0]
            for field in ("open", "high", "low", "close"):
                quote[field][0] = 2130
            quote["volume"][-1] = 0
            path.write_text(json.dumps(response))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            session = data["2330"][0]
            self.assertFalse(session["closeAuction"]["available"])
            self.assertEqual(session["rows"],
                             [[start, 2130, 2130, 2130, 2130, 1000], [end - 6, 2170, 2170, 2170, 2170, 1500]])
            self.assertEqual(session["openCheck"], dict(minute=start, sourceFile=path.name, sourceOpen=2130,
                                                       officialOpen=2135, officialSource="TWSE MI_INDEX",
                                                       status="mismatch", boundsStatus="unknown", retained=True))
            self.assertEqual(app.quality(data["2330"], stock=True)["opening_mismatch_days"], 1)
            result["timestamp"] = result["timestamp"][1:]
            result["indicators"]["quote"][0] = {field: values[1:] for field, values in quote.items()}
            path.write_text(json.dumps(response))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            self.assertEqual(data["2330"][0]["rows"], session["rows"])
            self.assertEqual(app.quality(data["2330"], stock=True)["opening_mismatch_days"], 1)
            result["timestamp"].insert(0, start * 60)
            for field, values in result["indicators"]["quote"][0].items():
                values.insert(0, 0 if field == "volume" else 2135)
            path.write_text(json.dumps(response))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            self.assertEqual(data["2330"][0]["rows"], session["rows"])
            self.assertEqual(app.quality(data["2330"], stock=True)["opening_mismatch_days"], 1)

    def test_opening_price_only_survives_reimport_and_closing_wait_does_not_count_as_missing(self):
        raw = app.RAW / "stocks"
        day = "2026-12-30"
        self.require_stock_raw(f"twse_daily_{day}.json", f"twse_limits_{day}.json")
        taipei_day = date.fromisoformat(day)
        start = stocks.clock_minute(taipei_day, time(9))
        end = stocks.clock_minute(taipei_day, time(13, 30))
        minutes = [start + 1, start + 2, start + 3, end - 1, end]
        prices = [2135, 2140, 2130, 2170, 2175]
        quote = dict.fromkeys(("open", "high", "low", "close"), prices) | dict(volume=[0, 0, 1000, 500, 0])
        result = dict(meta=dict(symbol="2330.TW", currency="TWD", dataGranularity="1m",
                                exchangeTimezoneName="Asia/Taipei", instrumentType="EQUITY"),
                      timestamp=[minute * 60 for minute in minutes], indicators=dict(quote=[quote]))
        with TemporaryDirectory(dir=app.TMP) as folder, closing(sqlite3.connect(":memory:")) as db:
            directory = Path(folder)
            for feed in ("daily", "limits"):
                name = f"twse_{feed}_{day}.json"
                (directory / name).write_bytes((raw / name).read_bytes())
            path = directory / f"Yahoo_2330.TW_{start * 60}_{(end + 1) * 60}_query1_123.json"
            path.write_text(json.dumps(dict(chart=dict(result=[result]))))
            db.executescript(app.SCHEMA + stocks.SCHEMA)
            stocks.register(db, [])
            for _ in range(2):
                stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            session = data["2330"][0]
            self.assertEqual(session["rows"], [[start + 1, 2135, 2135, 2135, 2135, 0, "volume-missing"],
                                              [start + 3, 2130, 2130, 2130, 2130, 1000]])
            self.assertEqual(session["openCheck"], dict(minute=start + 1, sourceFile=path.name, sourceOpen=2135,
                                                       officialOpen=2135, officialSource="TWSE MI_INDEX",
                                                       status="match", boundsStatus="inside", retained=True))
            quality = app.quality(data["2330"], stock=True)
            self.assertEqual(quality["missing_open_minutes"], 1)
            self.assertEqual(quality["missing_intraday_minutes"], 262)
            self.assertEqual(quality["missing_close_auction_days"], 1)
            self.assertEqual(quality["opening_volume_missing_bars"], 1)
            prices[0] = 2130
            path.write_text(json.dumps(dict(chart=dict(result=[result]))))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            session = data["2330"][0]
            self.assertEqual(session["openCheck"]["status"], "mismatch")
            self.assertTrue(session["openCheck"]["retained"])
            self.assertEqual(app.quality(data["2330"], stock=True)["opening_mismatch_days"], 1)
            prices[0] = 2500
            path.write_text(json.dumps(dict(chart=dict(result=[result]))))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            session = data["2330"][0]
            self.assertEqual([row[0] for row in session["rows"]], [start + 3])
            self.assertEqual(session["openCheck"]["status"], "mismatch")
            self.assertEqual(session["openCheck"]["boundsStatus"], "outside")
            self.assertFalse(session["openCheck"]["retained"])
            (directory / f"twse_limits_{day}.json").unlink()
            prices[0] = 2135
            path.write_text(json.dumps(dict(chart=dict(result=[result]))))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            session = data["2330"][0]
            self.assertEqual(session["openCheck"]["status"], "match")
            self.assertEqual(session["openCheck"]["boundsStatus"], "unknown")
            self.assertFalse(session["openCheck"]["retained"])
            quote["volume"][0] = 1000
            prices[0] = 2130
            path.write_text(json.dumps(dict(chart=dict(result=[result]))))
            stocks.import_stocks(db, directory)
            data, _ = app.package(db, 45)
            self.assertEqual(data["2330"][0]["rows"][0], [start + 1, 2130, 2130, 2130, 2130, 1000])
            self.assertNotIn("openCheck", data["2330"][0])
            self.assertEqual(app.quality(data["2330"], stock=True)["opening_mismatch_days"], 0)

    def test_missing_official_daily_keeps_verified_limits(self):
        raw = app.RAW / "stocks"
        day = "2026-12-30"
        self.require_stock_raw(f"twse_daily_{day}.json", f"twse_limits_{day}.json")
        start = stocks.clock_minute(date.fromisoformat(day), time(9))
        end = stocks.clock_minute(date.fromisoformat(day), time(13, 30))
        quote = dict.fromkeys(("open", "high", "low", "close"), [2135, 2135]) | dict(volume=[1000, 1000])
        result = dict(meta=dict(symbol="2330.TW", currency="TWD", dataGranularity="1m",
                                exchangeTimezoneName="Asia/Taipei", instrumentType="EQUITY"),
                      timestamp=[start * 60, (start + 1) * 60], indicators=dict(quote=[quote]))
        with TemporaryDirectory(dir=app.TMP) as folder, closing(sqlite3.connect(":memory:")) as db:
            directory = Path(folder)
            for feed in ("daily", "limits"):
                name = f"twse_{feed}_{day}.json"
                (directory / name).write_bytes((raw / name).read_bytes())
            path = directory / f"Yahoo_2330.TW_{start * 60}_{(end + 1) * 60}_query1_123.json"
            path.write_text(json.dumps(dict(chart=dict(result=[result]))))
            db.executescript(app.SCHEMA + stocks.SCHEMA)
            stocks.register(db, [])
            stocks.import_stocks(db, directory)
            before = json.loads(db.execute(
                "SELECT metadata FROM stock_meta WHERE symbol='2330'"
            ).fetchone()[0])
            self.assertIn("limits", before)
            (directory / f"twse_daily_{day}.json").unlink()
            stocks.import_stocks(db, directory)
            after = json.loads(db.execute(
                "SELECT metadata FROM stock_meta WHERE symbol='2330'"
            ).fetchone()[0])
            self.assertEqual(after["limits"], before["limits"])
            self.assertEqual(after.get("officialDayVolume"), before.get("officialDayVolume"))

    def test_missing_previous_tpex_daily_keeps_next_day_limits(self):
        def daily_file(day, close, nxt):
            fields = ["代號", "名稱", "收盤", "開盤", "成交股數", "次日 漲停價", "次日 參考價", "次日 跌停價"]
            row = ["6488", "環球晶", str(close), str(close), "1000", str(nxt[0]), str(nxt[1]), str(nxt[2])]
            return json.dumps(dict(stat="ok", date=day.replace("-", ""),
                                   tables=[dict(fields=fields, data=[row])])).encode()

        def twse_daily_file(day):
            fields = ["證券代號", "證券名稱", "收盤價", "開盤價", "成交股數"]
            row = ["2330", "台積電", "100", "100", "1000"]
            return json.dumps(dict(stat="ok", date=day.replace("-", ""),
                                   tables=[dict(fields=fields, data=[row])])).encode()

        def yahoo_file(day, start, end):
            stamps = [start * 60, (start + 1) * 60]
            quote = dict.fromkeys(("open", "high", "low", "close"), [100, 101]) | dict(volume=[1000, 1000])
            result = dict(meta=dict(symbol="6488.TWO", currency="TWD", dataGranularity="1m",
                                    exchangeTimezoneName="Asia/Taipei", instrumentType="EQUITY"),
                          timestamp=stamps, indicators=dict(quote=[quote]))
            return f"Yahoo_6488.TWO_{start * 60}_{(end + 1) * 60}_query1_123.json", json.dumps(
                dict(chart=dict(result=[result])))

        days = (("2026-12-09", 90, (99, 90, 81)),
                ("2026-12-10", 100, (110, 100, 90)),
                ("2026-12-11", 101, (111, 101, 91)))
        with TemporaryDirectory(dir=app.TMP) as folder, closing(sqlite3.connect(":memory:")) as db:
            directory = Path(folder)
            for day, close, nxt in days:
                (directory / f"tpex_daily_{day}.json").write_bytes(daily_file(day, close, nxt))
                (directory / f"twse_daily_{day}.json").write_bytes(twse_daily_file(day))
                start = stocks.clock_minute(date.fromisoformat(day), time(9))
                end = stocks.clock_minute(date.fromisoformat(day), time(13, 30))
                name, payload = yahoo_file(day, start, end)
                (directory / name).write_text(payload)
            db.executescript(app.SCHEMA + stocks.SCHEMA)
            stocks.register(db, [])
            stocks.import_stocks(db, directory)
            before = json.loads(db.execute(
                "SELECT metadata FROM stock_meta WHERE symbol='6488' AND session='2026-12-11/台股日盤'"
            ).fetchone()[0])
            self.assertEqual(before["limits"]["referenceDay"], "2026-12-10")
            (directory / "tpex_daily_2026-12-10.json").unlink()
            stocks.import_stocks(db, directory)
            after = json.loads(db.execute(
                "SELECT metadata FROM stock_meta WHERE symbol='6488' AND session='2026-12-11/台股日盤'"
            ).fetchone()[0])
            self.assertEqual(after["limits"], before["limits"])

    def test_provider_errors_and_empty_result_are_distinct(self):
        raw = app.RAW / "stocks"
        rejected = next(raw.glob("Yahoo_2330.TW_1796054400_1796227200_query1_*.json"), None)
        if rejected is None:
            self.skipTest("缺少 Yahoo 拒絕回應的台股 raw 快取")
        self.assertIn("within the last 30 days", stocks.yahoo_bars(
            rejected.read_bytes(), "2330", "TW", (1796054400, 1796227200))[1]["detail"])
        empty = b'{"chart":{"result":[],"error":null}}'
        self.assertEqual(stocks.yahoo_bars(empty, "2330", "TW", (0, 1))[1]["status"], "empty")


if __name__ == "__main__":
    unittest.main()
