#!/usr/bin/env python3
"""探測公開行情來源是否可從目前網路環境抓到（含 GitHub Actions 海外 IP）。"""
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"

PROBES = {
    "taifex_list": "https://www.taifex.com.tw/cht/3/dlFutPrevious30DaysSalesData",
    "yahoo_nq": "https://query1.finance.yahoo.com/v8/finance/chart/NQ=F?interval=1m&range=7d",
    "yahoo_2330": "https://query1.finance.yahoo.com/v8/finance/chart/2330.TW?interval=1m&range=5d",
    "twse_daytrade": "https://www.twse.com.tw/rwd/zh/dayTrading/TWTB4U?date=20261230&selectType=All&response=json",
    "tpex_daytrade": "https://www.tpex.org.tw/www/zh-tw/intraday/list?date=2026%2F12%2F30&response=json",
    "twse_limits": "https://www.twse.com.tw/exchangeReport/TWT84U?date=20261230&response=json",
}


def fetch(url):
    return subprocess.check_output(
        ["curl", "-q", "-sSL", "--fail-with-body", "--retry", "2", "--max-time", "25", "-A", "Mozilla/5.0", url],
        stderr=subprocess.PIPE,
    )


def probe_one(name, url):
    last_error = None
    for attempt in range(3):
        try:
            raw = fetch(url)
            result = {"ok": True, "bytes": len(raw), "attempts": attempt + 1}
            if name == "taifex_list":
                links = re.findall(r"Daily_\d{4}_\d{2}_\d{2}\.zip", raw.decode("utf-8", "replace"))
                result["zip_links"] = len(dict.fromkeys(links))
                if result["zip_links"] < 1:
                    last_error = "no zip links"
                    continue
            if name.startswith("yahoo_") and (b"Too Many Requests" in raw or b"Unauthorized" in raw):
                last_error = "yahoo blocked"
                continue
            if name.endswith("daytrade") or name.endswith("limits"):
                if b'"stat":"OK"' not in raw and b'"tables"' not in raw:
                    last_error = "official payload missing tables"
                    continue
            return result, None
        except subprocess.CalledProcessError as exc:
            last_error = (exc.stderr or exc.output or b"").decode("utf-8", "replace")[-300:]
    return {"ok": False, "detail": last_error, "attempts": 3}, name


def main():
    results = {}
    failed = []
    for name, url in PROBES.items():
        result, failure = probe_one(name, url)
        results[name] = result
        if failure:
            failed.append(failure)
    DATA.mkdir(exist_ok=True)
    (DATA / "source_probe.json").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(results, ensure_ascii=False, indent=2))
    if failed:
        raise SystemExit(f"來源探測失敗：{', '.join(failed)}")


if __name__ == "__main__":
    main()
    sys.exit(0)
