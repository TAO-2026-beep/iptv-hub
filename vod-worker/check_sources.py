#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
源池巡检器 —— 这就是「每天验证更新映射」的那一环

作用：
  1. 并发实测候选源全集（sources.candidates.json）
  2. 每个源测两项：分类/总量（ac=list）与搜索命中（wd=探针词）
  3. 判定规则：活着 + 搜索有命中 + 响应够快 → 进入启用集合 sources.json
  4. 输出巡检报告 sources-report.md，附带失效原因，便于人工判断是否换源

产出：
  sources.json         —— Worker 实际读取的启用集合（CI 中作为 SOURCES_JSON 注入）
  sources-report.md    —— 巡检报告

用法：
  python check_sources.py                 # 巡检并写出结果
  python check_sources.py --probe 战狼2    # 自定义探针词
  python check_sources.py --max-ms 3000    # 响应时间上限
"""
import argparse
import concurrent.futures as cf
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
CANDIDATES = os.path.join(BASE, "sources.candidates.json")
OUTPUT = os.path.join(BASE, "sources.json")
REPORT = os.path.join(BASE, "sources-report.md")

UA = "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE


def http_get_json(url, timeout=15, retries=2):
    """取回 JSON；失败抛异常"""
    last = None
    for _ in range(retries):
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": UA, "Accept": "application/json, text/plain, */*"}
            )
            t = time.time()
            with urllib.request.urlopen(req, timeout=timeout, context=CTX) as resp:
                raw = resp.read().decode("utf-8", "replace")
            return json.loads(raw), time.time() - t
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
        except json.JSONDecodeError:
            last = "返回非 JSON"
        except Exception as e:
            last = f"{type(e).__name__}: {str(e)[:60]}"
        time.sleep(1)
    raise RuntimeError(last)


def probe_one(src, probe_word, timeout):
    """单源体检：分类 + 搜索"""
    out = {
        "id": src["id"],
        "name": src["name"],
        "url": src["url"],
        "alive": False,
        "ms": 0,
        "classes": 0,
        "total": 0,
        "searchHit": 0,
        "searchMs": 0,
        "error": "",
    }
    try:
        d, ms = http_get_json(f"{src['url']}?ac=list", timeout=timeout)
        out["ms"] = round(ms * 1000)
        out["classes"] = len(d.get("class") or [])
        out["total"] = d.get("total") or 0
        out["alive"] = out["classes"] > 0
    except Exception as e:
        out["error"] = str(e)
        return out
    try:
        d2, ms2 = http_get_json(
            f"{src['url']}?wd={urllib.parse.quote(probe_word)}", timeout=timeout
        )
        out["searchMs"] = round(ms2 * 1000)
        out["searchHit"] = len(d2.get("list") or [])
    except Exception as e:
        out["error"] = (out["error"] + " / 搜索:" + str(e)).strip()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--probe", default="战狼2", help="搜索探针词")
    ap.add_argument("--timeout", type=int, default=15, help="单次请求超时秒数")
    ap.add_argument("--max-ms", type=int, default=3000, help="响应时间上限（毫秒），超过则不启用")
    ap.add_argument("--workers", type=int, default=8, help="并发探测数")
    a = ap.parse_args()

    if not os.path.exists(CANDIDATES):
        print(f"找不到候选池文件：{CANDIDATES}")
        return 1

    cands = json.load(open(CANDIDATES, encoding="utf-8"))["candidates"]
    print(f"开始巡检 {len(cands)} 个候选源（探针词：{a.probe}）...\n")

    results = []
    with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
        futs = {ex.submit(probe_one, s, a.probe, a.timeout): s for s in cands}
        for f in cf.as_completed(futs):
            r = f.result()
            results.append(r)
            flag = "OK  " if r["alive"] else "DEAD"
            print(
                f"  {flag} {r['name']:<6} {r['ms']:>6}ms  分类{r['classes']:<3} "
                f"条目{r['total']:<7} 搜索命中{r['searchHit']:<3} {r['error']}"
            )

    order = {s["id"]: i for i, s in enumerate(cands)}
    results.sort(key=lambda r: order.get(r["id"], 999))

    enabled = [
        {
            "id": r["id"],
            "name": r["name"],
            "url": r["url"],
            "enabled": True,
        }
        for r in results
        if r["alive"] and r["searchHit"] > 0 and r["ms"] <= a.max_ms
    ]

    json.dump(enabled, open(OUTPUT, "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    lines = [
        "# 源池巡检报告",
        "",
        f"- 巡检时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 探针词：{a.probe}",
        f"- 候选源：{len(cands)}　启用：{len(enabled)}",
        "",
        "## 启用源",
        "",
    ]
    if enabled:
        for e in enabled:
            r = next(x for x in results if x["id"] == e["id"])
            lines.append(f"- **{r['name']}**　{r['ms']}ms　分类 {r['classes']}　条目 {r['total']}　搜索命中 {r['searchHit']}")
    else:
        lines.append("（无源通过全部判定，Worker 将回落到内置默认源）")
    lines += ["", "## 未启用源", ""]
    for r in results:
        if not any(e["id"] == r["id"] for e in enabled):
            reason = []
            if not r["alive"]:
                reason.append("接口不可用")
            if r["searchHit"] == 0:
                reason.append("搜索无命中")
            if r["ms"] > a.max_ms:
                reason.append(f"响应 {r['ms']}ms 超过 {a.max_ms}ms")
            if r["error"]:
                reason.append(r["error"])
            lines.append(f"- {r['name']}　{ '；'.join(reason) or '未通过判定' }")

    open(REPORT, "w", encoding="utf-8").write("\n".join(lines) + "\n")

    print(f"\n巡检完成：启用 {len(enabled)} / {len(cands)}")
    print(f"已写出：{os.path.basename(OUTPUT)}　{os.path.basename(REPORT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
