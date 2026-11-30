#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build_sources.py - turn probe results into the Worker source pool.

Rules:
  - only sources whose search actually returns hits are enabled
  - timeout scales with observed latency (slow source -> longer budget)
  - quickSearch=1 only for sources under the fast threshold
  - sources that die get enabled=0 but stay in the pool for auto-recovery
"""
import argparse
import json
import re
import urllib.parse

# name -> short id
def slug(name, url):
    host = urllib.parse.urlparse(url).netloc
    base = re.sub(r"[^a-zA-Z0-9]+", "_", host.split(".")[0]).strip("_").lower()
    return base or "src"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--probed", default="pool_probed.json")
    ap.add_argument("--out", default="sources.json")
    ap.add_argument("--fast-ms", type=int, default=2500)
    ap.add_argument("--min-hits", type=int, default=1)
    a = ap.parse_args()

    probed = json.load(open(a.probed, encoding="utf-8"))
    out = []
    used = set()
    for r in probed:
        url = r.get("target")
        if not url:
            continue
        alive = bool(r.get("alive"))
        hits = int(r.get("searchHits") or 0)
        ms = int(r.get("ms") or 0)
        sms = int(r.get("searchMs") or 0)
        names = r.get("names") or [r.get("name") or "源"]
        # clean display name: strip emoji/suffix decorations
        disp = names[0]
        disp = re.sub(r"[\u200b-\u2bff\ufe0f\U0001F300-\U0001FAFF]", "", disp).strip()
        disp = re.sub(r"^[\u2600-\u27bf\U0001F300-\U0001FAFF\s]+", "", disp)
        disp = re.sub(r"[\(（【\[][^\)）】\]]*[\)）】\]]", "", disp).strip() or disp
        if r.get("skip") == "adult":
            continue
        sid = slug(disp, url)
        base = sid
        i = 2
        while sid in used:
            sid = f"{base}{i}"
            i += 1
        used.add(sid)
        enabled = alive and hits >= a.min_hits
        timeout = max(6, min(20, int(round((max(ms, sms) / 1000.0) * 2.5)) + 3))
        quick = 1 if (enabled and max(ms, sms) <= a.fast_ms) else 0
        out.append({
            "id": sid,
            "name": disp,
            "url": url.split("?")[0].rstrip("/") + "/",
            "enabled": enabled,
            "searchable": 1,
            "quickSearch": quick,
            "timeout": timeout,
            "classes": r.get("classes", 0),
            "total": r.get("total", 0),
            "searchHits": hits,
            "ms": ms,
            "searchMs": sms,
            "error": r.get("error") or r.get("searchErr") or "",
        })

    out.sort(key=lambda x: (-(x["searchHits"] or 0), x["ms"] or 99999))
    json.dump(out, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    enabled = [x for x in out if x["enabled"]]
    print("池内源 %d | 启用 %d" % (len(out), len(enabled)))
    print("%-4s %-26s %8s %8s %6s %6s %s" % ("id", "name", "total", "hits", "ms", "to", "url"))
    for x in enabled:
        print("%-4s %-26s %8s %8s %6s %6s %s" % (
            x["id"], x["name"][:26], x["total"], x["searchHits"], x["ms"], x["timeout"], x["url"]))


if __name__ == "__main__":
    main()
