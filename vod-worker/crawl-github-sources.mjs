#!/usr/bin/env node
/**
 * GitHub 公开配置批量挖源工具 —— 核心资产获取的入口
 *
 * 为什么需要这个工具（2026-12-01 实测）：
 *   手工在单个仓库里翻找效率极低 —— 上一轮只挖到 22 个新域名，
 *   且绝大多数是成人站或不可达。
 *   换成本工具的批量抓取后：46 个仓库 → 357 个 CMS 域名，
 *   其中 13 个成人源（硬剔除）、244 个本机不可达（交境外节点复核）、
 *   5 个本机实测通过（含 2 个全新独立内容库）。
 *
 * 用法：
 *   node crawl-github-sources.mjs                 # 用内置仓库清单抓取
 *   node crawl-github-sources.mjs --out new.json   # 指定输出
 *   node crawl-github-sources.mjs --repo owner/name --path file.json
 *
 * 产出：new_cms.json  [{host, url, repo}]，可直接并入 sources.candidates.json
 *
 * 注意：抓取只负责「找到」，不负责「判定」——
 *   成人判定必须拉分类表逐条核对（域名和名称完全看不出问题）；
 *   可用性判定必须由 CI 境外节点做（本机代理会挡住大部分源）。
 */

import fs from 'node:fs';

const TOKEN = fs.readFileSync('../../_gh_token.txt', 'utf8').trim();
const H = { Authorization: 'Bearer ' + TOKEN, 'User-Agent': 'node', Accept: 'application/vnd.github+json' };

// 已知集合内的域名（跳过，避免重复劳动）
const KNOWN = new Set([...existingHosts(),
  'ffzy.tv', 'www.ffzy.tv', 'ffzy5.tv', 'api.ffzyapi.com', 'cj.ffzyapi.com',
  'api.wujinapi.me', 'api.wujinapi.cc', 'api.wujinapi.com',
  'api.apibdzy.com', 'jszyapi.com', '360zy.com', 'www.mdzyapi.com', 'caiji.moduapi.cc',
  'api.guangsuapi.com', 'jyzyapi.com', 'www.hongniuzy2.com', 'jinyingzy.com', 'subocj.com',
  'hhzyapi.com', 'api.xinlangapi.me', 'iqiyizyapi.com', 'www.iqiyizyapi.com',
  'api.maoyanapi.top', 'www.maoyanzy.com', 'api.zuidapi.com', 'apibfzy.com', 'lzzyapi.com',
  'api.dyttcj.com', 'bycj.rytvapi.com', 'api.zeqaht.com', 'api.ttyys.com', 'bfzyapi.com',
  'cj.lziapi.com', 'kkzy.me', 'caiji.qhzyapi.com', 'www.feisuzyapi.com', 'www.394tv.com',
  'xzcjz.com', 'zy.hls.one', 'zy.jinchancaiji.com', 'www.siwazyw.tv', 'lbapi9.com',
  'kudouzy.com', 'hw8.live', 'kuaikan-api.com', 'suoniapi.com', 'api.ukuapi.com',
  'subocaiji.com', 'cjhwba.com', 'ckzy.me', 'a.uezy.pw', 'api.dyttcj.com',
  'api.ffzyapi.com', 'api.guangsuapi.com', 'api.hongguoapi.com', 'api.xiguaapi.com',
  'api.xingchenapi.com', 'api.juyuanapi.com', 'api.maoyanzy.com', 'api.naifeizy.com',
  'api.leitingapi.com', 'api.tianmeizy.com', 'juziapi.com', 'haiwaikan.com',
  'naixxzy.com', '8day.icu', 'to.to-long.com', 'www.caoliuzyw.com',
]);

const EXTRA = [];
const FILES = [
  ['FreeDTV/FreeD', 'box.json'],
  ['xiongjian83/TvBox', '19.json'],
  ['franksun1211/TVBOX', 'sun.json'],
  ['franksun1211/TVBOX', 'fuli.json'],
  ['franksun1211/TVBOX', 'FZL.json'],
  ['franksun1211/TVBOX', 'cj.json'],
  ['liu673cn/box', 'm.json'],
  ['xiongjian83/TvBox', 'X.json'],
  ['1771245847/TvBox', 'cyys.json'],
  ['1771245847/TvBox', 'uzys.json'],
  ['a736240087/tvbox', '2.json'],
  ['a736240087/tvbox', '1.json'],
  ['ne7359/tvurl', '0825.json'],
  ['ne7359/tvurl', '9918.json'],
  ['c120487/00', 'vip.json'],
  ['alantang1977/pg', 'py.json'],
  ['cnnbgo/tvbox', '2.json'],
  ['cnnbgo/tvbox', 'x.json'],
  ['cnnbgo/tvbox', 'zh/x.json'],
  ['yw88075/tvbox', 'yw.json'],
  ['qaz1371041/tvbox', '18.json'],
  ['dxawi/0', '0.json'],
  ['gxnas/TvBox', '9kg.json'],
  ['lmlmi/xxxx', '888.json'],
  ['jyoketsu/tv', 'm.json'],
  ['hd9211/Tvbox1', 'duocang1.json'],
  ['wangshaojie/LibreTV-App', 'sources/latest.json'],
  ['n3rddd/N3RD', 'JN/dr_py/json/采集.json'],
  ['YuanHsing/freed', 'TVBox/meow2.json'],
  ['xlc520/MaoTV', 'mao/220411.json'],
  ['xlc520/MaoTV', 'mao/220412.json'],
  ['shidahuilang/shuyuan-bak', 'UZ.json'],
  ['kzlz2/tvbox', '1.json'],
  ['tlswch/httxcgb_TVBox', '1.json'],
  ['kwkuafu/adrian', '1.json'],
  ['yiwu369/6758', '1.json'],
  ['yohaa0/yscang', '1.json'],
  ['hutiang/MyTvBox', '1.json'],
  ['xiaolinshao/linshao', '1.json'],
  ['lisb0910/tv', '1.json'],
  ['loikeo/loikeo.github.io', '1.json'],
  ['clchen1102/files', '1.json'],
  ['tramper666/gggwang_a', '1.json'],
  ['kenv0804/TVB', '1.json'],
];

async function getFile(repo, path) {
  const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}`;
  const r = await fetch(url, { headers: H });
  if (!r.ok) return null;
  const j = await r.json();
  if (!j.content) return null;
  try { return Buffer.from(j.content, 'base64').toString('utf8'); } catch { return null; }
}

// 从现有候选池读取已知域名，避免重复劳动
function existingHosts() {
  const out = new Set();
  try {
    const p = new URL('./sources.candidates.json', import.meta.url);
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const c of j.candidates || []) {
      const m = String(c.url || '').match(/^https?:\/\/([^/]+)/);
      if (m) out.add(m[1].toLowerCase());
    }
  } catch (e) { /* 文件不存在则为空 */ }
  return out;
}

// 从配置文本里抽 CMS 接口 URL
function extractCmsUrls(text) {
  const out = new Set();
  const re = /https?:\/\/[^\s"'\\,]+api\.php\/provide\/vod[^\s"'\\,]*/g;
  let m;
  while ((m = re.exec(text))) {
    let u = m[0].replace(/[)\]}]+$/, '');
    out.add(u);
  }
  return [...out];
}

(async () => {
  const argv = process.argv.slice(2);
  const outPath = (() => {
    const i = argv.indexOf('--out');
    return i >= 0 ? argv[i + 1] : 'new_cms.json';
  })();
  const repoArg = (() => {
    const i = argv.indexOf('--repo');
    return i >= 0 ? argv[i + 1] : '';
  })();
  const pathArg = (() => {
    const i = argv.indexOf('--path');
    return i >= 0 ? argv[i + 1] : '';
  })();
  const fileList = repoArg && pathArg ? [[repoArg, pathArg], ...FILES] : FILES;

  const found = new Map(); // host -> { url, repo }
  for (const [repo, path] of fileList) {
    const txt = await getFile(repo, path);
    if (!txt) { console.error('  ! 读取失败', repo, path); continue; }
    const urls = extractCmsUrls(txt);
    for (const u of urls) {
      let host;
      try { host = new URL(u).host; } catch { continue; }
      if (KNOWN.has(host)) continue;
      if (!found.has(host)) found.set(host, { url: u, repo: repo + '/' + path });
    }
    console.error(`  ${repo}/${path} → ${urls.length} 个 CMS URL`);
  }

  // 域名家族归类：把 api.xxxapi.com / xxxzy.com 这类同族域名标记出来
  const families = new Map();
  for (const host of found.keys()) {
    let fam = host.replace(/^(www|api|cj|m|caiji)\./, '');
    fam = fam.replace(/\.(com|cn|net|org|cc|top|xyz|icu|me|tv|vip|site|fun|club|space|live|pro|work|wang|club)$/, '');
    if (!families.has(fam)) families.set(fam, []);
    families.get(fam).push(host);
  }

  const list = [...found.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  console.log(`\n=== 提取到 ${list.length} 个新 CMS 域名（已排除 ${KNOWN.size} 个已知）===\n`);
  for (const [host, info] of list) {
    let fam = host.replace(/^(www|api|cj|m|caiji)\./, '').replace(/\.(com|cn|net|org|cc|top|xyz|icu|me|tv|vip|site|fun|club|space|live|pro|work|wang|club)$/, '');
    const siblings = families.get(fam).length;
    console.log(`${host.padEnd(30)} ${siblings > 1 ? `族:${fam}(${siblings})` : ''}`);
    console.log(`   ${info.url}`);
    console.log(`   ← ${info.repo}`);
  }
  fs.writeFileSync(outPath, JSON.stringify(list.map(([h, i]) => ({ host: h, ...i })), null, 1));
  console.error(`\n已写出 ${outPath}（${list.length} 个）`);
})();
