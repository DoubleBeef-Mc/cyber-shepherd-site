#!/usr/bin/env python3
"""赛博牧羊人 Altare 巡检: 主站探活 + 条目备份 + 到期检查, 每小时一轮"""
import json, time, urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

MAIN = "https://cyber-shepherd.com"
OUT = Path("../patrol")
OUT.mkdir(parents=True, exist_ok=True)
LOG = OUT / "patrol.log"

def log(msg):
    line = f"{datetime.now(timezone(timedelta(hours=8))):%Y-%m-%d %H:%M:%S} {msg}"
    print(line, flush=True)
    with open(LOG, "a") as f:
        f.write(line + "\n")

def fetch(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": "cyber-shepherd-patrol"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read()

def round_once():
    # 1. 主站探活
    try:
        code, _ = fetch(MAIN + "/healthz")
        log(f"main healthz {code}")
    except Exception as e:
        log(f"MAIN DOWN healthz {e}")
    # 2. 条目备份 + 到期检查
    try:
        code, body = fetch(MAIN + "/api/entries")
        data = json.loads(body)
        entries = data.get("entries", [])
        stamp = f"{datetime.now(timezone(timedelta(hours=8))):%Y%m%d}"
        (OUT / f"entries-{stamp}.json").write_bytes(body)
        today = f"{datetime.now(timezone(timedelta(hours=8))):%Y-%m-%d}"
        soon = [e for e in entries if e.get("deadline") and today <= e["deadline"] <= str(datetime.now(timezone(timedelta(hours=8))).date() + timedelta(days=3))]
        past = [e for e in entries if e.get("deadline") and e["deadline"] < today and e.get("status") == "open"]
        log(f"entries {len(entries)} backup ok, deadline<=3d {[e['slug']+':'+e['deadline'] for e in soon]}, past-deadline-open {[e['slug']+':'+e['deadline'] for e in past]}")
    except Exception as e:
        log(f"MAIN DOWN entries {e}")

if __name__ == "__main__":
    while True:
        round_once()
        time.sleep(3600)
