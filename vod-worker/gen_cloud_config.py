#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成「云端自持」客户端配置

特点：
  - spider 字段留空：客户端不需要下载任何 jar
  - 只挂一个 type=1 的云端聚合源，解析、搜索、去重、缓存全在云端
  - 继承既有的直播线路与播放器解析，不动你已有的资产

用法：
  python gen_cloud_config.py --api-url https://vod-cloud.xxx.workers.dev/api.php/provide/vod/
  python gen_cloud_config.py --api-url ... --out tvbox-cloud.json
"""
import argparse
import json
import os

BASE = os.path.dirname(os.path.abspath(__file__))
TVBOX_SOURCE = os.path.dirname(BASE)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api-url", required=True, help="云端聚合接口地址（以 / 结尾）")
    ap.add_argument("--out", default=os.path.join(BASE, "tvbox-cloud.json"))
    ap.add_argument("--sources", default=os.path.join(BASE, "sources.json"))
    a = ap.parse_args()

    # 源清单（仅用于在配置里做数量标注，不影响客户端行为）
    src_count = 0
    if os.path.exists(a.sources):
        try:
            src_count = len(json.load(open(a.sources, encoding="utf-8")))
        except Exception:
            src_count = 0

    cfg = {
        # 无 jar：spider 留空，客户端不会去下载任何解析器包
        "spider": "",
        "wallpaper": "https://picsum.photos/1280/720",
        "sites": [
            {
                "key": "cloud_vod",
                "name": f"☁️云端聚合┃{src_count}源",
                "type": 1,
                "api": a.api_url,
                "searchable": 1,
                "quickSearch": 1,
                "changeable": 0,
                "timeout": 30,
            }
        ],
        "lives": [],
        "parses": [],
        "flags": ["youku", "qq", "iqiyi", "qiyi", "letv", "sohu", "tudou", "pptv", "mgtv", "wasu", "bilibili", "renrenmi"],
    }

    # 继承既有直播线路与解析配置（向上查找 tvbox.json，兼容本地与仓库两种布局）
    base = None
    for cand in [
        os.path.join(BASE, "tvbox.json"),
        os.path.join(os.path.dirname(BASE), "tvbox.json"),
        os.path.join(os.path.dirname(os.path.dirname(BASE)), "vod", "tvbox.json"),
    ]:
        if os.path.exists(cand):
            base = cand
            break
    if base:
        try:
            old = json.load(open(base, encoding="utf-8"))
            cfg["lives"] = old.get("lives", [])
            cfg["parses"] = old.get("parses", [])
            if old.get("wallpaper"):
                cfg["wallpaper"] = old["wallpaper"]
            print(f"[+] 继承既有配置：{base}")
        except Exception as e:
            print(f"[!] 读取既有配置失败（不影响生成）：{e}")
    else:
        print("[!] 未找到 tvbox.json，直播与解析段落为空")

    json.dump(cfg, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"[+] 已生成：{a.out}")
    print(f"    spider  : (空，零 jar 依赖)")
    print(f"    点播源  : 1 个 type=1 云端聚合（后端 {src_count} 个源）")
    print(f"    直播    : {len(cfg['lives'])} 条")
    print(f"    解析    : {len(cfg['parses'])} 条")
    print(f"    地址    : {a.api_url}")


if __name__ == "__main__":
    main()
