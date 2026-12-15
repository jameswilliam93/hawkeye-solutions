#!/usr/bin/env python3
"""
Hawkeye Solutions — Search Console performance snapshot

Authenticates the same way as submit_search_console.py (ADC via Workload
Identity Federation, no downloadable key). Pulls the last 28 days of
Search Analytics data — by page and by query, including position, which
the GSC "Insights" UI never shows — and writes a dated JSON snapshot into
the repo so performance over time is a committed, diffable record instead
of something that has to be pasted in by hand each time.

Deliberately never raises or exits non-zero: same philosophy as
submit_indexnow.py / submit_search_console.py — must never block the
daily tender pipeline's commit/push.
"""

import json
import urllib.parse
from datetime import date, timedelta
from pathlib import Path

import requests

SITE_MATCH = "hawkeye-solutions.co.uk"
SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly"]
LOOKBACK_DAYS = 28
REPORTS_DIR = Path("reports/seo")


def query_analytics(site_url: str, headers: dict, start: str, end: str, dimension: str) -> list[dict]:
    body = {
        "startDate": start,
        "endDate": end,
        "dimensions": [dimension],
        "rowLimit": 100,
        "dataState": "all",
    }
    url = (
        "https://www.googleapis.com/webmasters/v3/sites/"
        f"{urllib.parse.quote(site_url, safe='')}/searchAnalytics/query"
    )
    r = requests.post(url, headers=headers, json=body, timeout=30)
    r.raise_for_status()
    rows = r.json().get("rows", [])
    return [
        {
            dimension: row["keys"][0],
            "clicks": row["clicks"],
            "impressions": row["impressions"],
            "ctr": round(row["ctr"], 4),
            "position": round(row["position"], 2),
        }
        for row in rows
    ]


def main():
    try:
        import google.auth
        import google.auth.transport.requests
    except ImportError as e:
        print(f"SC report: google-auth not installed ({e}) — non-fatal, continuing.")
        return

    try:
        creds, _ = google.auth.default(scopes=SCOPES)
        creds.refresh(google.auth.transport.requests.Request())
    except Exception as e:
        print(f"SC report: auth failed ({e}) — non-fatal, continuing.")
        return

    headers = {"Authorization": f"Bearer {creds.token}", "Content-Type": "application/json"}

    try:
        r = requests.get("https://www.googleapis.com/webmasters/v3/sites", headers=headers, timeout=20)
        r.raise_for_status()
        sites = [s["siteUrl"] for s in r.json().get("siteEntry", [])]
    except Exception as e:
        print(f"SC report: could not list verified properties ({e}) — non-fatal, continuing.")
        return

    site_url = next((s for s in sites if SITE_MATCH in s), None)
    if not site_url:
        print(f"SC report: no verified property matching {SITE_MATCH!r} — non-fatal, continuing.")
        return

    today = date.today()
    # GSC data typically lags 2-3 days, so end the window 3 days back rather
    # than today, to avoid a misleadingly thin final day in every snapshot.
    end = today - timedelta(days=3)
    start = end - timedelta(days=LOOKBACK_DAYS - 1)
    start_s, end_s = start.isoformat(), end.isoformat()

    try:
        pages = query_analytics(site_url, headers, start_s, end_s, "page")
        queries = query_analytics(site_url, headers, start_s, end_s, "query")
    except Exception as e:
        print(f"SC report: query failed ({e}) — non-fatal, continuing.")
        return

    snapshot = {
        "generated_at": today.isoformat(),
        "window": {"start": start_s, "end": end_s, "days": LOOKBACK_DAYS},
        "site_url": site_url,
        "totals": {
            "clicks": sum(p["clicks"] for p in pages),
            "impressions": sum(p["impressions"] for p in pages),
        },
        "top_pages": pages,
        "top_queries": queries,
    }

    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    dated_path = REPORTS_DIR / f"{today.isoformat()}.json"
    latest_path = REPORTS_DIR / "latest.json"
    dated_path.write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
    latest_path.write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
    print(f"SC report: wrote {dated_path} ({len(pages)} pages, {len(queries)} queries)")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"SC report: unexpected error ({e}) — non-fatal, continuing.")
