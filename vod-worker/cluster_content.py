#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
内容库聚类分析 —— 判定「真实搜索广度」的权威口径
================================================================

为什么需要这个脚本（2026-12-01 实测发现）：
  1. 「独立搜索通道」如果用「分类数 + 条目数」精确指纹来数，会**虚高**。
     实测：红牛资源 / 速博资源 / 金鹰点播 三个不同域名，搜索「杀破狼」返回
     **完全相同的标题**（九陇城寨之杀破狼 | 杀破狼 | 杀破狼 粤语版 | ...），
     但条目数分别 119139 / 119655 / 119717，精确指纹判定为三个独立通道。
     实际上它们是同一批采集库，只是各自用了本地条目编号。
  2. 用 vod_id 重叠率也不可靠 —— 同一库的不同域名 vod_id 编号体系不同
     （196727 vs 161334 vs 160805），重叠率 0%，会误判为「完全独立」。
  3. **标题**才是内容同一性的可靠判据：标题是内容本身，与本地 ID 无关。

输出两个数字：
  - 精确指纹通道数：运维口径（同后端多域名 = 1 通道，省 CF 子请求）
  - 内容库数（标题口径）：**搜索广度真值**（对标饭太硬「32 个独立搜索资产」）

用法：
  python cluster_content.py                    # 读 sources.json
  python cluster_content.py --src sources.json --wd 杀破狼,庆余年,流浪地球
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
UA = "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE


def get_json(url, timeout=15):
    req = urllib.request.Request(
        url, headers={"User-Agent": UA, "Accept": "application/json, text/plain, */*"}
    )
    with urllib.request.urlopen(req, timeout=timeout, context=CTX) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def fetch_titles(src, words, timeout):
    """取回一个源在多个探针词下的标题集合"""
    titles = set()
    err = ""
    for w in words:
        try:
            d = get_json(f"{src['url']}?wd={urllib.parse.quote(w)}", timeout)
            for x in d.get("list") or []:
                t = str(x.get("vod_name") or x.get("title") or "").strip()
                if t:
                    titles.add(t)
        except urllib.error.HTTPError as e:
            err = f"HTTP {e.code}"
        except Exception as e:
            err = f"{type(e).__name__}: {str(e)[:50]}"
    return {
        "name": src["name"],
        "url": src["url"],
        "classes": src.get("classes", 0),
        "total": src.get("total", 0),
        "titles": titles,
        "err": err,
    }


def cluster(items, min_jaccard=0.5):
    """并查集：标题重叠 >= 阈值 且 分类数相同 → 同一内容库"""
    pairs = []
    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            a, b = items[i], items[j]
            if not a["titles"] or not b["titles"]:
                continue
            inter = len(a["titles"] & b["titles"])
            uni = len(a["titles"] | b["titles"])
            jac = inter / uni if uni else 0.0
            pairs.append((a["name"], b["name"], jac, inter, len(a["titles"]), len(b["titles"])))
    pairs.sort(key=lambda x: -x[2])

    idx = {it["name"]: i for i, it in enumerate(items)}
    parent = list(range(len(items)))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, jac, _inter, _na, _nb in pairs:
        if jac < min_jaccard:
            break
        ia, ib = idx[a], idx[b]
        # 分类数不同 → 不是同一个库（防止误并）
        if items[ia]["classes"] != items[ib]["classes"]:
            continue
        ra, rb = find(ia), find(ib)
        if ra != rb:
            parent[ra] = rb

    groups = {}
    for i, it in enumerate(items):
        r = find(i)
        groups.setdefault(r, []).append(it)
    return list(groups.values()), pairs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=os.path.join(BASE, "sources.json"))
    ap.add_argument("--wd", default="杀破狼,庆余年,流浪地球")
    ap.add_argument("--timeout", type=int, default=15)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--out", default=os.path.join(BASE, "content-clusters.json"))
    a = ap.parse_args()

    words = [w.strip() for w in a.wd.split(",") if w.strip()]
    S = json.load(open(a.src, encoding="utf-8"))
    print(f"内容库聚类分析：{len(S)} 个启用源，探针词 {'/'.join(words)}\n")

    items = []
    with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
        futs = {ex.submit(fetch_titles, s, words, a.timeout): s for s in S}
        for f in cf.as_completed(futs):
            items.append(f.result())
    items.sort(key=lambda x: x["name"])

    ok = [x for x in items if x["titles"]]
    bad = [x for x in items if not x["titles"]]
    print(f"取到结果 {len(ok)} 个，未取到 {len(bad)} 个\n")

    groups, pairs = cluster(ok)
    groups.sort(key=lambda g: -len(g))

    # 精确指纹口径
    fp = set((x["classes"], x["total"]) for x in ok)

    print("=== 内容库分组（标题口径 = 搜索广度真值）===")
    for g in groups:
        if len(g) > 1:
            print(f"  【{len(g)} 源同一库】分类{g[0]['classes']} 条目~{g[0]['total']}：")
            for x in g:
                print(f"      - {x['name']}  ({x['url']})")
        else:
            x = g[0]
            print(f"  【独立库】{x['name']}  分类{x['classes']} 条目{x['total']} 标题{x and len(x['titles'])}")

    print(f"\n精确指纹通道数（运维口径）：{len(fp)}")
    print(f"内容库数（广度真值）：{len(groups)}")
    print(f"两者差值：{len(fp) - len(groups)} 个虚高通道")

    print("\n=== 同库换皮对照表（运维口径省下的子请求）===")
    for g in groups:
        if len(g) > 1:
            print(f"  {len(g)} 源 → 1 库：{' | '.join(x['name'] for x in g)}")

    out = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "sources_total": len(S),
        "measured": len(ok),
        "unmeasured": len(bad),
        "fingerprint_channels": len(fp),
        "content_libraries": len(groups),
        "groups": [
            {
                "names": [x["name"] for x in g],
                "urls": [x["url"] for x in g],
                "classes": g[0]["classes"],
                "total": g[0]["total"],
            }
            for g in groups
        ],
    }
    json.dump(out, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"\n已写出 {os.path.basename(a.out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
