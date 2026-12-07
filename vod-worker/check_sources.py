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

# ── 成人源判定 ──
#
# 为什么必须做：实测 5 个源里有 3 个是重度成人站（分类表 45%~83% 是成人分类），
# 混进源池会让客户端首页出现「国产色情」「亚洲有码」这类分类，且搜索结果里
# 大量夹带成人条目 —— 这是内容质量底线的红线。
#
# 判定用「原始分类表」（过滤前）计算占比：
#   成人/擦边分类占比 > 25% → 整源判为成人站，不进启用池
# 词表与 Worker 侧 src/index.js 的 BLOCK_CLASS_WORDS 保持同步。
ADULT_CLASS_WORDS = [
    "SM", "主播", "乱伦", "乳", "偷拍", "偷拍自拍", "制服", "口交", "后妈", "女同",
    "媚", "巨乳", "情色", "捆绑", "换脸", "未成年", "校园", "淫乱", "爆乳", "福利",
    "美乳", "美胸", "自拍", "诱惑", "里番", "颜射", "色情", "有码", "无码", "三级",
    "成人", "偷情", "出轨", "av", "人妻", "熟女", "萝莉", "御姐", "少妇", "辣妹",
    "港姐", "素人", "网红", "传媒", "麻豆", "女优", "明星", "91", "探花", "流出",
    "网曝", "网爆", "黑料", "调教", "凌辱", "欺负", "露出", "野外", "多人", "群交",
    "闷骚", "护士", "学生", "旗袍", "丝袜", "内衣", "比基尼", "泳装", "性感", "破处",
    "处男", "初夜", "初次", "人兽", "重口味", "变态", "猎奇", "偷窥", "监控",
    "擦边", "软色情", "私密", "定制", "妻", "熟", "娇", "嫩", "婆", "妹", "兽",
]
# 豁免：这些是正常影视分类，不能被前缀规则误伤
ADULT_CLASS_KEEP = ["伦理片"]
# 成人分类占比阈值
ADULT_RATIO = 0.25


def is_adult_class(name):
    """分类名是否属于成人/擦边类（大小写不敏感 —— 「东南亚AV」必须能命中）"""
    t = str(name or "")
    for w in ADULT_CLASS_KEEP:
        if t == w:
            return False
    tl = t.lower()
    for w in ADULT_CLASS_WORDS:
        if w.lower() in tl:
            return True
    return False


def adult_ratio(class_names):
    """成人分类占比"""
    names = [str(c or "") for c in (class_names or [])]
    if not names:
        return 0.0
    hit = sum(1 for n in names if is_adult_class(n))
    return hit / len(names)


def http_get_json(url, timeout=15, retries=2):
    """取回 JSON；失败抛异常"""
    last = None
    for attempt in range(retries):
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
            # 4xx（除 429）是源自身问题，重试无意义，直接退出
            if 400 <= e.code < 500 and e.code != 429:
                break
        except json.JSONDecodeError:
            last = "返回非 JSON"
            break  # 返回 HTML 错误页，重试也是 HTML
        except Exception as e:
            last = f"{type(e).__name__}: {str(e)[:60]}"
        # 指数退避：并发打满时连接层会掐断请求，退避后重试更稳
        if attempt < retries - 1:
            time.sleep(0.8 * (2 ** attempt))
    raise RuntimeError(last)


# ── 本机网络故障 vs 源真失效 ──
#
# 为什么必须区分（实测证据）：
#   本机巡检 75 个候选，21 个报 "Tunnel connection failed: 502 Bad Gateway"，
#   8 个报 "SSL: UNEXPECTED_EOF_WHILE_READING"，其余大量 403。
#   这些**不是源坏了**，是本机代理链路的问题 —— 同一批源在 GitHub Actions
#   境外节点上全部可达（CI 巡检实测：9 源全启用，0 成人漏网）。
#
#   如果把这些当"源失效"剔出启用池，本机 sources.json 会严重低估，
#   而它会被 commit 进仓库、被部署到线上 —— 等于用本机的网络故障
#   污染生产源池。这是本轮实测踩到的最大坑。
#
#   口径：
#     网络类错误 → 标记 netBlocked，不进启用池，但也不判死，保留在候选池
#     HTTP 403/429 → 源站限流，不判死（与 IPTV 探测口径一致）
#     HTTP 404/410/451 → 硬失效，判死
#     DNS 失败 / 连接拒绝 → 源真死，判死
NET_ERROR_PATTERNS = [
    "Tunnel connection failed",
    "UNEXPECTED_EOF_WHILE_READING",
    "Connection refused",
    "Connection reset",
    "timed out",
    "Temporary failure in name resolution",
    "getaddrinfo",
    "CERTIFICATE_VERIFY_FAILED",
    "SSLV3_ALERT_HANDSHAKE_FAILURE",
    "RemoteDisconnected",
    "IncompleteRead",
]
# 源站限流（不算失效）
RATE_LIMIT_CODES = {403, 429}
# 硬失效（源真的没了）
HARD_DEAD_CODES = {404, 410, 451}


def classify_error(msg):
    """把错误信息归类：net / ratelimit / dead / other"""
    m = str(msg or "")
    for code in HARD_DEAD_CODES:
        if f"HTTP {code}" in m:
            return "dead"
    for code in RATE_LIMIT_CODES:
        if f"HTTP {code}" in m:
            return "ratelimit"
    for p in NET_ERROR_PATTERNS:
        if p in m:
            return "net"
    if "Name or service not known" in m or "nodename nor servname" in m:
        return "dead"
    if "DNS 解析失败" in m:
        return "dead"
    return "other"


def probe_one(src, probe_words, timeout):
    """单源体检：分类 + 搜索（多探针词，任一命中即算有搜索能力）"""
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
        "adult": False,
        "adultRatio": 0.0,
        "rateLimited": False,
        "netBlocked": False,     # 本机网络故障（非源失效），待境外节点复核
        "errKind": "",           # net / ratelimit / dead / other
        "error": "",
    }
    try:
        d, ms = http_get_json(f"{src['url']}?ac=list", timeout=timeout)
        out["ms"] = round(ms * 1000)
        classes = d.get("class") or []
        out["classes"] = len(classes)
        out["total"] = d.get("total") or 0
        out["alive"] = out["classes"] > 0
        # 源级成人判定（用原始分类表，算过滤前占比）
        names = [c.get("type_name") for c in classes]
        out["adultRatio"] = round(adult_ratio(names), 3)
        out["adult"] = out["adultRatio"] > ADULT_RATIO
        if out["adult"]:
            out["error"] = f"成人源（分类表 {int(out['adultRatio']*100)}% 为成人分类）"
            return out
    except Exception as e:
        out["error"] = str(e)
        out["errKind"] = classify_error(out["error"])
        if out["errKind"] == "net":
            out["netBlocked"] = True
            out["error"] = f"本机网络故障（非源失效）: {out['error']}"
        elif out["errKind"] == "ratelimit":
            out["rateLimited"] = True
        return out

    # 多探针词：单词可能刚好无命中（如源站改名/缺条目）
    best = 0
    best_ms = 0
    rate_limited = False
    net_blocked = False
    other_err = ""
    for w in probe_words:
        try:
            d2, ms2 = http_get_json(
                f"{src['url']}?wd={urllib.parse.quote(w)}", timeout=timeout
            )
            hit = len(d2.get("list") or [])
            if hit > best:
                best, best_ms = hit, round(ms2 * 1000)
        except Exception as e:
            msg = str(e)
            kind = classify_error(msg)
            if kind == "ratelimit":
                rate_limited = True
            elif kind == "net":
                net_blocked = True
            else:
                other_err = msg
    out["searchHit"] = best
    out["searchMs"] = best_ms
    if rate_limited and best == 0:
        # HTTP 403 = 限流（同 IP 短时间请求过多），不是源失效
        # → 分类表已拿到即视为可用，搜索能力留给线上再试
        out["error"] = "搜索限流(403)，分类可用"
        out["searchHit"] = -1          # 标记：未知，不参与"零命中"判定
        out["rateLimited"] = True
    elif net_blocked and best == 0:
        # 本机网络故障导致搜索不可测 —— 不判死，标记待复核
        out["error"] = "搜索因本机网络故障不可测，待境外节点复核"
        out["searchHit"] = -1
        out["netBlocked"] = True
    elif other_err and best == 0:
        out["error"] = (out["error"] + " / 搜索:" + other_err).strip()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--probe", default="战狼2", help="搜索探针词（逗号分隔，多词任一命中即算可用）")
    ap.add_argument("--timeout", type=int, default=15, help="单次请求超时秒数")
    ap.add_argument("--max-ms", type=int, default=3000, help="响应时间上限（毫秒），超过则不启用")
    ap.add_argument("--workers", type=int, default=8, help="并发探测数")
    a = ap.parse_args()

    probe_words = [w.strip() for w in a.probe.split(",") if w.strip()] or ["战狼2"]

    if not os.path.exists(CANDIDATES):
        print(f"找不到候选池文件：{CANDIDATES}")
        return 1

    cands = json.load(open(CANDIDATES, encoding="utf-8"))["candidates"]
    print(f"开始巡检 {len(cands)} 个候选源（探针词：{'/'.join(probe_words)}）...\n")

    results = []
    with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
        futs = {ex.submit(probe_one, s, probe_words, a.timeout): s for s in cands}
        for f in cf.as_completed(futs):
            r = f.result()
            results.append(r)
            flag = "OK  " if r["alive"] and not r["adult"] else ("ADULT" if r["adult"] else "DEAD")
            print(
                f"  {flag} {r['name']:<6} {r['ms']:>6}ms  分类{r['classes']:<3} "
                f"条目{r['total']:<7} 搜索命中{r['searchHit']:<3} "
                f"成人占比{int(r['adultRatio']*100)}% {r['error']}"
            )

    order = {s["id"]: i for i, s in enumerate(cands)}
    results.sort(key=lambda r: order.get(r["id"], 999))

    # 启用判定：活着 + 非成人 + 搜索有命中（或不可测但分类可用）+ 响应够快
    #
    # 注意 netBlocked 的源【不进】启用池 —— 本机测不了就说明本机做不了决策，
    # 但它也不能被判死，要留在候选池等境外节点复核。写进 sources.json 会
    # 用本机网络故障污染生产源池，是本轮踩到的最大坑。
    enabled = [
        {
            "id": r["id"],
            "name": r["name"],
            "url": r["url"],
            "enabled": True,
            "timeout": 8,
            "classes": r["classes"],
            "total": r["total"],
            "hits": r["searchHit"],      # 统一写 hits（Worker 端读 src.hits）
            "searchHits": r["searchHit"], # 保留旧名，兼容历史数据
            "ms": r["ms"],
            "searchMs": r["searchMs"],
            "error": "",
        }
        for r in results
        if r["alive"]
        and not r["adult"]
        and not r["netBlocked"]
        and (r["searchHit"] > 0 or r["searchHit"] == -1)
        and r["ms"] <= a.max_ms
    ]
    # 网络故障待复核清单（不进启用池，但明确记录，供境外节点优先复测）
    net_blocked = [r for r in results if r["netBlocked"]]

    json.dump(enabled, open(OUTPUT, "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    lines = [
        "# 源池巡检报告",
        "",
        f"- 巡检时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 探针词：{'/'.join(probe_words)}",
        f"- 候选源：{len(cands)}　启用：{len(enabled)}　本机网络故障待复核：{len(net_blocked)}",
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
            if r["adult"]:
                reason.append(
                    f"成人源（分类表 {int(r['adultRatio']*100)}% 为成人分类）"
                )
            if r["netBlocked"]:
                reason.append("本机网络故障，非源失效（需境外节点复核）")
            elif not r["alive"]:
                reason.append("接口不可用")
            if r["searchHit"] == 0 and not r["netBlocked"]:
                reason.append("搜索无命中")
            if r["ms"] > a.max_ms and r["alive"]:
                reason.append(f"响应 {r['ms']}ms 超过 {a.max_ms}ms")
            if r["error"] and not r["adult"] and not r["netBlocked"]:
                reason.append(r["error"])
            lines.append(f"- {r['name']}　{ '；'.join(reason) or '未通过判定' }")

    if net_blocked:
        lines += [
            "",
            "## ⚠ 本机网络故障（源大概率仍存活，需境外节点复核）",
            "",
            "本机代理链路故障导致不可测，不代表源失效。GitHub Actions 境外节点可正常访问。",
            "",
        ]
        for r in net_blocked:
            lines.append(f"- {r['name']}　{r['url']}　{r['error']}")

    open(REPORT, "w", encoding="utf-8").write("\n".join(lines) + "\n")

    print(f"\n巡检完成：启用 {len(enabled)} / {len(cands)}")
    if net_blocked:
        print(f"⚠ 本机网络故障待境外复核：{len(net_blocked)} 个（未计入启用，也未判死）")
    print(f"已写出：{os.path.basename(OUTPUT)}　{os.path.basename(REPORT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
