#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_tvbox.py —— 以饭太硬（qist/tvbox）结构为骨架，生成本地/自托管的 TVBox 配置

作用：
  1. 读取线上接口（自动处理 JPEG+base64 反爬封装），或读取本地快照
  2. 把 spider 重写为自托管的相对路径（./jar/fan.txt;md5;...）
  3. 把 EXT 外链统一替换为 ./FTY 相对路径
  4. 直播线路（lives）继承你自己的配置，不覆盖
  5. 输出 tvbox.json

用法：
  python build_tvbox.py                     # 抓线上接口
  python build_tvbox.py --local fty.json    # 用本地快照
  python build_tvbox.py --lives my_lives.json
"""
import json, re, sys, os, base64, hashlib, urllib.request, ssl, argparse

BASE = os.path.dirname(os.path.abspath(__file__))
JAR = os.path.join(BASE, "jar", "fan.txt")

ONLINE_URLS = [
    "http://www.xn--sss604efuw.net/tv",   # www.饭太硬.net/tv
    "http://xn--sss604efuw.net/tv",
]
# 第三方解密网关（作者本人在 workflow 里同款用法）
DECRYPT_GW = "http://www.xn--sss604efuw.art/jm/jiemi.php?url=http%3A%2F%2Fwww.%E9%A5%AD%E5%A4%AA%E7%A1%AC.art%2Ftv"

# 本地覆盖规则：解析类不在包内（实测确认），强制移出搜索队列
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


def _fetch(url, timeout=30):
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    })
    return urllib.request.urlopen(req, timeout=timeout, context=ctx).read()


def unwrap(raw_bytes):
    """处理反爬：真实 JSON 可能被 base64 塞进 JPEG/PNG 里"""
    magic_img = (b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1", b"\x89PNG",
                 b"GIF87a", b"GIF89a", b"BM")
    if raw_bytes.startswith(magic_img):
        txt = raw_bytes.decode("latin-1")
        m = re.search(r"[A-Za-z0-9+/=]{50,}", txt)
        if not m:
            raise ValueError("图片中未找到 base64 数据")
        raw_bytes = base64.b64decode(m.group(0))
    text = raw_bytes.decode("utf-8", "replace")
    text = re.sub(r"^\s*//.*$", "", text, flags=re.MULTILINE).strip()
    return text


def fetch_online():
    last = None
    for u in ONLINE_URLS:
        try:
            t = unwrap(_fetch(u))
            if '"sites"' in t:
                print(f"[+] 直连成功: {u}")
                return t
        except Exception as e:
            last = e
            print(f"[!] 直连失败 {u}: {e}")
    try:
        t = unwrap(_fetch(DECRYPT_GW))
        if '"sites"' in t:
            print("[+] 解密网关成功")
            return t
    except Exception as e:
        last = e
        print(f"[!] 解密网关失败: {e}")
    raise SystemExit(f"全部渠道失败，最后错误: {last}")


def normalize(text):
    # EXT 外链（含各种 GitHub 代理壳）统一收敛到本地 ./FTY
    text = re.sub(
        r"https?://[^/\"]+/https?://raw\.githubusercontent\.com/fantaiying7/EXT/(?:refs/heads/)?main",
        "./FTY", text)
    text = re.sub(
        r"https?://raw\.githubusercontent\.com/fantaiying7/EXT/(?:refs/heads/)?main",
        "./FTY", text)
    return text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--local", help="本地 JSON 快照路径")
    ap.add_argument("--lives", help="自己的直播线路 JSON（会覆盖 lives 字段）")
    ap.add_argument("--spider-url", help="指定 spider 地址（如 GitHub 官方镜像），设置后不使用本地相对路径")
    ap.add_argument("--out", default="tvbox.json")
    a = ap.parse_args()

    if a.local:
        raw = open(a.local, encoding="utf-8").read()
        raw = re.sub(r"^\s*//.*$", "", raw, flags=re.MULTILINE)
        print(f"[+] 读取本地: {a.local}")
    else:
        raw = fetch_online()

    raw = normalize(raw)
    cfg = json.loads(raw)

    # --- spider 重写 ---
    if a.spider_url:
        base = a.spider_url.split(";md5;")[0]
        if os.path.exists(JAR):
            md5 = hashlib.md5(open(JAR, "rb").read()).hexdigest()
        else:
            md5 = re.search(r";md5;([0-9a-fA-F]{32})", a.spider_url).group(1)
        cfg["spider"] = f"{base};md5;{md5}"
        print(f"[+] spider -> {cfg['spider']}")
    elif os.path.exists(JAR):
        md5 = hashlib.md5(open(JAR, "rb").read()).hexdigest()
        cfg["spider"] = f"./jar/fan.txt;md5;{md5}"
        print(f"[+] spider -> ./jar/fan.txt (md5 {md5})")
    else:
        print("[!] 未找到 jar/fan.txt，spider 保持原样（客户端会去原站下载）")

    # --- 继承自己的直播线路 ---
    if a.lives:
        own = json.load(open(a.lives, encoding="utf-8"))
        lives = own.get("lives") if isinstance(own, dict) and "lives" in own else own
        if lives:
            cfg["lives"] = lives
            print(f"[+] lives 已替换为自己的线路，共 {len(lives)} 条")

    # --- 统计 ---
    apply_local_patch(cfg)
    ss = cfg.get("sites", [])
    sea = [s for s in ss if int(s.get("searchable", 1)) == 1]
    qs = [s for s in sea if int(s.get("quickSearch", 0)) == 1]
    to = [s for s in sea if s.get("timeout")]
    print(f"[=] sites {len(ss)} | 参与搜索 {len(sea)} | 快源 {len(qs)} | 设timeout {len(to)}")

    out = os.path.join(BASE, a.out)
    json.dump(cfg, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"[+] 已写出 {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
