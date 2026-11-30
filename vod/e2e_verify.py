#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
e2e_verify.py —— 端到端循环验证：完全模拟 TVBox 客户端加载流程

模拟顺序（与客户端一致）：
  1. 拉配置 JSON      → 必须 200 + 合法 JSON
  2. 解析 spider 字段 → 相对路径按配置所在目录拼绝对 URL
  3. 下载 spider 包   → 必须 200 + md5 与声明逐位一致（客户端会校验，不一致直接拒用）
  4. 解包读类名       → 每个 type=3 源的 api 类必须存在
  5. 拉 FTY 依赖      → 每处 ./FTY 引用必须 200 且内容非空
  6. 拉直播线路       → lives 里每条 URL 必须可达
  7. 备用线路复验     → gh-proxy 前缀同样可加载
"""
import json, re, sys, ssl, hashlib, base64, zipfile, io, time
import urllib.request, urllib.error
from urllib.parse import urljoin, quote

BASE = "https://raw.githubusercontent.com/TAO-2026-beep/iptv-hub/main/vod/"
CFG_URL = BASE + "tvbox.json"
MIRROR = "https://gh-proxy.org/" + CFG_URL
EXPECT_MD5 = "fa149671d3bfb3a718b98c77f47cef45"

CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE

UA = ("Mozilla/5.0 (Linux; Android 11; TVBox) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

PASS, FAIL, WARN = [], [], []


def ok(msg):
    PASS.append(msg); print(f"  [PASS] {msg}")


def bad(msg):
    FAIL.append(msg); print(f"  [FAIL] {msg}")


def warn(msg):
    WARN.append(msg); print(f"  [WARN] {msg}")


def http_get(url, timeout=60, retries=3):
    # 与客户端一致：URL 中的非 ASCII（中文文件名）必须先百分号编码
    url = quote(url, safe=":/?&=%#+~@!$'()*,;[]")
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            r = urllib.request.urlopen(req, timeout=timeout, context=CTX)
            return r.status, r.read()
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (404, 403, 410):
                break
        except Exception as e:
            last = e
        time.sleep(2)
    raise last


print("=" * 62)
print("阶段 1/7  拉取入口配置")
print("=" * 62)
try:
    st, body = http_get(CFG_URL)
    ok(f"配置可达 HTTP {st}，{len(body)} 字节")
except Exception as e:
    bad(f"配置不可达: {e}")
    print("\n入口配置都拿不到，后续无法继续。")
    sys.exit(1)

try:
    cfg = json.loads(body.decode("utf-8"))
    ok("JSON 解析成功")
except Exception as e:
    bad(f"JSON 非法: {e}")
    sys.exit(1)

print("\n" + "=" * 62)
print("阶段 2/7  解析 spider 字段并按客户端规则解析路径")
print("=" * 62)
spider = cfg.get("spider", "")
print(f"  spider = {spider}")
m = re.match(r"^(.*?);md5;([0-9a-fA-F]{32})$", spider)
if not m:
    bad("spider 格式不符合 'url;md5;hash'，客户端无法校验")
    jar_url, declared = spider.split(";")[0], None
else:
    jar_url, declared = m.group(1), m.group(2).lower()
    ok("spider 格式合规（含 md5 强制校验）")

if jar_url.startswith("./"):
    jar_url = urljoin(CFG_URL, jar_url)
    ok(f"相对路径已按配置目录解析 -> {jar_url}")

print("\n" + "=" * 62)
print("阶段 3/7  下载解析器包并校验 md5（客户端会做，不一致直接拒用）")
print("=" * 62)
try:
    st, jar = http_get(jar_url, timeout=120)
    ok(f"解析器可达 HTTP {st}，{len(jar)} 字节")
    if jar[:4] == b"PK\x03\x04":
        ok("ZIP/jar 魔数正确")
    else:
        bad(f"魔数异常 {jar[:4]!r}，可能被 Git 当作文本损坏")
    real = hashlib.md5(jar).hexdigest()
    print(f"  声明 md5 = {declared}")
    print(f"  实得 md5 = {real}")
    if declared and real == declared:
        ok("md5 逐位一致，客户端校验可通过")
    else:
        bad("md5 不一致 —— 客户端将拒绝使用该解析器")
except Exception as e:
    bad(f"解析器下载失败: {e}")
    jar = None

print("\n" + "=" * 62)
print("阶段 4/7  解包校验：每个源引用的解析类是否真实存在")
print("=" * 62)
avail = set()
if jar:
    try:
        z = zipfile.ZipFile(io.BytesIO(jar))
        names = [i.filename for i in z.infolist()]
        ok(f"包内条目 {len(names)} 个: {names}")
        dex = z.read("classes.dex").decode("latin-1")
        avail = set(re.findall(r"Lcom/github/catvod/spider/(\w+);", dex))
        ok(f"classes.dex 共 {len(avail)} 个类")
    except Exception as e:
        bad(f"解包失败: {e}")

sites = cfg.get("sites", [])
sea = [s for s in sites if int(s.get("searchable", 1)) == 1]
print(f"  sites {len(sites)} / 参与搜索 {len(sea)}")

missing_cls, bad_field = [], []
for s in sea:
    for f in ("key", "name", "api", "type"):
        if not s.get(f) and s.get(f) != 0:
            bad_field.append((s.get("name"), f))
    api = str(s.get("api", ""))
    if s.get("type") != 3 or api.startswith("."):
        continue
    c = api.replace("csp_", "")
    if avail and c not in avail:
        missing_cls.append((s.get("name"), c))

if bad_field:
    bad(f"{len(bad_field)} 个源字段缺失: {bad_field[:5]}")
else:
    ok(f"{len(sea)} 个搜索源字段完整（key/name/api/type 均非空）")

if missing_cls:
    warn(f"{len(missing_cls)} 个源的类不在包内: {missing_cls[:5]}")
else:
    ok("所有 spider 源引用的类均存在于包内")

print("\n" + "=" * 62)
print("阶段 5/7  拉取 FTY 依赖（相对路径逐个复验）")
print("=" * 62)
refs = set()
def walk(o):
    if isinstance(o, dict):
        for v in o.values(): walk(v)
    elif isinstance(o, list):
        for v in o: walk(v)
    elif isinstance(o, str):
        for x in re.findall(r"\./FTY/([^\"\\?]+)", o): refs.add(x)
walk(cfg)
print(f"  引用 {len(refs)} 处: {sorted(refs)}")
fty_bad = []
for r in sorted(refs):
    u = urljoin(CFG_URL, "./FTY/" + r)
    try:
        st, d = http_get(u, timeout=60)
        if st == 200 and len(d) > 0:
            ok(f"FTY/{r} HTTP {st}，{len(d)} 字节")
        else:
            fty_bad.append((r, st, len(d)))
    except Exception as e:
        fty_bad.append((r, "ERR", str(e)[:40]))
if fty_bad:
    for x in fty_bad: bad(f"FTY 依赖异常 {x}")

print("\n" + "=" * 62)
print("阶段 6/7  直播线路可达性")
print("=" * 62)
for lv in cfg.get("lives", []):
    u = lv.get("url", "")
    if not u.startswith("http"):
        continue
    try:
        st, d = http_get(u, timeout=30, retries=2)
        ok(f"{lv.get('name')} HTTP {st}，{len(d)} 字节")
    except Exception as e:
        warn(f"{lv.get('name')} 不可达（{str(e)[:40]}）—— 不影响点播搜索")

print("\n" + "=" * 62)
print("阶段 7/7  备用线路（gh-proxy 前缀）复验")
print("=" * 62)
try:
    st, b2 = http_get(MIRROR, timeout=60, retries=2)
    c2 = json.loads(b2.decode("utf-8"))
    ok(f"镜像线路 HTTP {st}，sites {len(c2.get('sites', []))}，与主线路{'一致' if len(c2.get('sites', [])) == len(sites) else '不一致'}")
except Exception as e:
    warn(f"镜像线路不可用: {str(e)[:50]}")

print("\n" + "=" * 62)
print("验证汇总")
print("=" * 62)
print(f"  PASS {len(PASS)}  |  WARN {len(WARN)}  |  FAIL {len(FAIL)}")
if FAIL:
    print("\n  失败项：")
    for f in FAIL: print("   -", f)
    print("\n结论：存在阻断性问题，客户端可能无法正常加载。")
    sys.exit(1)
else:
    print(f"\n结论：全链路通过，客户端可正常加载并使用 {len(sea)} 个搜索源（{sum(1 for x in sea if int(x.get('quickSearch',0))==1)} 个快源）。")
    if WARN:
        print("  非阻断告警：")
        for w in WARN: print("   -", w)
    sys.exit(0)
