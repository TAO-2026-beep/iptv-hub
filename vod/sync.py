#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sync.py —— 每日同步 + 完整性校验（供 GitHub Actions 调用）

做三件事：
  1. 抓饭太硬线上接口（含反爬解码），与本地 tvbox.json 对比 sites 差异
  2. 校验 spider jar 可达性与 md5 一致性
  3. 校验 ./FTY 引用完整性（配置引用的文件是否都在库里）

有变化则重新生成 tvbox.json，退出码 0；无变化也退出 0（CI 用 CHANGED 标记）
"""
import json, re, os, sys, hashlib, base64, urllib.request, ssl, socket
from urllib.parse import urlparse, unquote

BASE = os.path.dirname(os.path.abspath(__file__))
JAR = os.path.join(BASE, "jar", "fan.txt")
CFG = os.path.join(BASE, "tvbox.json")
FTY = os.path.join(BASE, "FTY")

ONLINE = ["http://www.xn--sss604efuw.net/tv", "http://xn--sss604efuw.net/tv"]

# 完全自托管：jar 与 FTY 都随仓库分发，配置内全部走相对路径
# 上游官方镜像仅作为"本地 jar 丢失时"的补下载源
SPIDER_BASE = "https://raw.githubusercontent.com/qist/tvbox/master/jar/fan.txt"
SPIDER_MIRROR = "https://gh-proxy.org/" + SPIDER_BASE

# 本地覆盖规则：这些源的解析类在包内不存在（已实测确认），强制不参与搜索，
# 避免占用搜索并发槽位、拖慢整体返回。上游若修复了类，可从此列表移除。
FORCE_NOSEARCH = {"csp_XPathGuard"}


def apply_local_patch(cfg):
    n = 0
    for s in cfg.get("sites", []):
        if str(s.get("api")) in FORCE_NOSEARCH and int(s.get("searchable", 1)) != 0:
            s["searchable"] = 0
            s["quickSearch"] = 0
            n += 1
    if n:
        print(f"[=] 本地规则：{n} 个源已移出搜索队列")
    return cfg


def fetch(u, timeout=30):
    ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(u, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": "http://www.xn--sss604efuw.net/"})
    return urllib.request.urlopen(req, timeout=timeout, context=ctx).read()


def unwrap(b):
    if b.startswith((b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1", b"\x89PNG", b"GIF87a", b"GIF89a", b"BM")):
        m = re.search(r"[A-Za-z0-9+/=]{50,}", b.decode("latin-1"))
        if not m:
            raise ValueError("no base64 in image")
        b = base64.b64decode(m.group(0))
    t = b.decode("utf-8", "replace")
    return re.sub(r"^\s*//.*$", "", t, flags=re.MULTILINE).strip()


def normalize(t):
    t = re.sub(r"https?://[^/\"]+/https?://raw\.githubusercontent\.com/fantaiying7/EXT/(?:refs/heads/)?main", "./FTY", t)
    t = re.sub(r"https?://raw\.githubusercontent\.com/fantaiying7/EXT/(?:refs/heads/)?main", "./FTY", t)
    return t


def main():
    changed = False

    # --- 1. 抓线上 ---
    raw = None
    for u in ONLINE:
        try:
            t = unwrap(fetch(u))
            if '"sites"' in t:
                raw = t; print(f"[+] 线上抓取成功: {u}"); break
        except Exception as e:
            print(f"[!] {u} 失败: {e}")
    if raw is None:
        print("[x] 线上不可达，本次跳过同步（保留现有配置）")
        return 0

    online = json.loads(normalize(raw))
    apply_local_patch(online)          # 对比前先应用本地规则，保证与本地状态可比
    online_sites = {s["key"]: s for s in online.get("sites", [])}

    # --- 2. 对比 ---
    old = json.load(open(CFG, encoding="utf-8")) if os.path.exists(CFG) else {"sites": []}
    old_sites = {s["key"]: s for s in old.get("sites", [])}

    add = [k for k in online_sites if k not in old_sites]
    rm = [k for k in old_sites if k not in online_sites]
    mod = [k for k in online_sites if k in old_sites and online_sites[k] != old_sites[k]]

    print(f"[=] 线上 {len(online_sites)} 源 / 本地 {len(old_sites)} 源")
    print(f"[=] 新增 {len(add)} | 移除 {len(rm)} | 变更 {len(mod)}")
    for k in add[:10]:
        print(f"    + {online_sites[k].get('name')}")
    for k in rm[:10]:
        print(f"    - {old_sites[k].get('name')}")

    # --- 3. 校验 jar ---
    sp = online.get("spider", "")
    m = re.search(r"^(.*?);md5;([0-9a-fA-F]{32})", sp)
    if m and os.path.exists(JAR):
        local_md5 = hashlib.md5(open(JAR, "rb").read()).hexdigest()
        print(f"[=] 本地 jar md5 {local_md5}")
        if m.group(2).lower() != local_md5:
            print("[!] jar 已过期，重新下载")
            try:
                open(JAR, "wb").write(fetch(m.group(1), 60))
                print(f"[+] jar 已更新，新 md5 {hashlib.md5(open(JAR,'rb').read()).hexdigest()}")
                changed = True
            except Exception as e:
                print(f"[x] jar 下载失败: {e}")

    # --- 4. 校验 FTY 引用 ---
    have = set(os.listdir(FTY)) if os.path.isdir(FTY) else set()
    refs, missing = set(), []
    def walk(o):
        if isinstance(o, dict):
            for v in o.values(): walk(v)
        elif isinstance(o, list):
            for v in o: walk(v)
        elif isinstance(o, str):
            for x in re.findall(r"\./FTY/([^\"\\?]+)", o): refs.add(x)
    walk(online)
    for r in refs:
        if r not in have and unquote(r) not in have:
            missing.append(r)
    print(f"[=] FTY 引用 {len(refs)} 个，缺失 {len(missing)} 个 {missing[:5]}")

    # --- 5. 落地 ---
    if add or rm or mod or changed:
        md5 = None
        if os.path.exists(JAR):
            md5 = hashlib.md5(open(JAR, "rb").read()).hexdigest()
        elif m:
            md5 = m.group(2).lower()
        if md5:
            online["spider"] = f"./jar/fan.txt;md5;{md5}"
        if os.path.exists(os.path.join(BASE, "my_lives.json")):
            online["lives"] = json.load(open(os.path.join(BASE, "my_lives.json"), encoding="utf-8"))
        apply_local_patch(online)
        json.dump(online, open(CFG, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
        print("[+] tvbox.json 已更新")
        print("CHANGED=1")
    else:
        print("[=] 无变化")
        print("CHANGED=0")
    return 0


if __name__ == "__main__":
    sys.exit(main())
