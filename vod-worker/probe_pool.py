#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_pool.py - candidate CMS source reachability probe.

Probes each candidate:
  ac=list  -> is the endpoint alive, class count, total items
  wd=<kw>  -> does search actually return rows (the real quality gate)
Output: survivors list, ready to feed Worker sources.json.
"""
import argparse
import concurrent.futures as cf
import json
import os
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request

CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE
UA = "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"

ADULT_NAME = re.compile(r"(\u6210\u4eba|\u9ebb\u8c46|\u8272\u903c|\u8272\u6279|\u798f\u5229|\u6d69|\u60c5\u8272|\u65e0\u7801|\u5976\u5a18|\u6e29|\u8bf1\u60d1|\u5a9a|\u88f8|\u80f8|\u60c5)", re.I)
ADULT_HOST = re.compile(r"(91md|11bat|apilj|apilyzy|apilsbzy|apittzy|kkzy|shayuapi|lbapi9|adult|porn|av)", re.I)


def is_adult(name, url):
    host = urllib.parse.urlparse(url).netloc
    if ADULT_NAME.search(name or ""):
        return True
    if ADULT_HOST.search(host):
        return True
    return False


def http_json(url, timeout):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json, text/plain, */*"})
    try:
        r = urllib.request.urlopen(req, timeout=timeout, context=CTX)
        body = r.read()
    except urllib.error.HTTPError as e:
        return None, "HTTP %d" % e.code
    except Exception as e:
        return None, type(e).__name__ + ": " + str(e)[:60]
    try:
        return json.loads(body.decode("utf-8", "replace")), None
    except Exception:
        return None, "non-JSON"


def probe(item, wd, timeout, max_ms):
    url = item["target"]
    name = item.get("name") or item.get("names", [""])[0]
    if is_adult(name, url):
        return {**item, "alive": False, "skip": "adult", "ms": 0}
    # normalize: strip query so we can rebuild cleanly
    base = url.split("?")[0].rstrip("/")
    t0 = time.time()
    d, err = http_json(base + "/?ac=list", timeout)
    ms = int((time.time() - t0) * 1000)
    if d is None:
        return {**item, "alive": False, "error": err, "ms": ms}
    classes = d.get("class") or []
    total = d.get("total") or 0
    if not isinstance(classes, list) or not classes:
        return {**item, "alive": False, "error": "no class", "ms": ms}
    # search probe
    t1 = time.time()
    sd, serr = http_json(base + "/?wd=" + urllib.parse.quote(wd), timeout)
    sms = int((time.time() - t1) * 1000)
    hits = 0
    if sd is not None:
        lst = sd.get("list") or []
        hits = len(lst) if isinstance(lst, list) else 0
    slow = ms > max_ms
    return {
        **item,
        "alive": True,
        "classes": len(classes),
        "total": total,
        "searchHits": hits,
        "ms": ms,
        "searchMs": sms,
        "slow": slow,
        "searchErr": serr,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pool", default="_raw/pool.json")
    ap.add_argument("--out", default="pool_probed.json")
    ap.add_argument("--probe", default="战狼2")
    ap.add_argument("--timeout", type=int, default=12)
    ap.add_argument("--max-ms", type=int, default=5000)
    ap.add_argument("--workers", type=int, default=12)
    a = ap.parse_args()

    pool = json.load(open(a.pool, encoding="utf-8"))
    items = []
    for t, p in pool["pool"].items():
        if "cms" not in p.get("kinds", []):
            continue
        items.append({
            "target": t,
            "name": (p.get("names") or [""])[0],
            "names": p.get("names", []),
            "froms": p.get("froms", []),
        })
    # dedupe by host, keep first
    seen = set()
    uniq = []
    for it in items:
        h = urllib.parse.urlparse(it["target"]).netloc
        if h in seen:
            continue
        seen.add(h)
        uniq.append(it)
    print("候选 CMS 源(按域名去重):", len(uniq), flush=True)

    results = []
    with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
        futs = {ex.submit(probe, it, a.probe, a.timeout, a.max_ms): it for it in uniq}
        for i, f in enumerate(cf.as_completed(futs)):
            try:
                results.append(f.result())
            except Exception as e:
                results.append({**futs[f], "alive": False, "error": "probe-crash:" + str(e)[:40]})
            print("  %d/%d" % (i + 1, len(uniq)), flush=True)

    results.sort(key=lambda x: (-(x.get("searchHits") or 0), x.get("ms") or 99999))
    json.dump(results, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    alive = [r for r in results if r.get("alive") and r.get("searchHits", 0) > 0]
    alive_any = [r for r in results if r.get("alive")]
    print()
    print("探测词:", a.probe)
    print("总候选:", len(results))
    print("接口活着:", len(alive_any))
    print("搜索有命中:", len(alive))
    print()
    print("%-42s %6s %8s %6s %6s %s" % ("URL", "类", "条目", "搜索", "ms", "备注"))
    for r in results:
        if r.get("alive"):
            print("%-42s %6s %8s %6s %6s %s" % (
                r["target"][:42], r.get("classes", "-"), r.get("total", "-"),
                r.get("searchHits", "-"), r.get("ms", "-"),
                ("SLOW " if r.get("slow") else "") + (r.get("searchErr") or "")))
        else:
            print("%-42s %6s %8s %6s %6s %s" % (
                r["target"][:42], "-", "-", "-", r.get("ms", "-"),
                r.get("skip") or r.get("error", "")))


if __name__ == "__main__":
    main()
