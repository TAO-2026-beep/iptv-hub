#!/usr/bin/env node
/**
 * 拉取 CI 境外节点巡检的权威源池数据
 * 用法：node fetch-ci-pool.mjs
 */
const TOKEN = process.env.GH_TOKEN || '';
const REPO = 'TAO-2026-beep/iptv-hub';

async function main() {
  const hdr = { 'User-Agent': 'wb', ...(TOKEN ? { Authorization: 'token ' + TOKEN } : {}) };
  // 走 GitHub API 取文件内容（raw.githubusercontent 在本机被网络拦截）
  const api = 'https://api.github.com/repos/' + REPO + '/contents/vod-worker/';
  const getJson = async (name) => {
    const r = await fetch(api + name, { headers: hdr });
    if (!r.ok) throw new Error(name + ' HTTP ' + r.status);
    const j = await r.json();
    return JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
  };

  const S = await getJson('sources.json');
  console.log('=== CI 境外节点巡检：CMS 源池 ===');
  console.log(`启用源 ${S.length} 个`);

  const g = {};
  for (const s of S) {
    const k = `${s.classes}#${s.total}`;
    (g[k] = g[k] || []).push(s.name);
  }
  const ch = Object.keys(g).length;
  console.log(`独立搜索通道 ${ch} 个（去重省 ${S.length - ch} 个子请求名额）`);
  console.log(ch >= 25 && ch <= 40 ? '✓ 落在对标区间 25~32（可略高）' : `⚠ 通道数 ${ch}，目标 25~32`);

  console.log('\n--- 同后端多域名（去重后只打主源，其余为故障转移备胎）---');
  for (const k in g) {
    if (g[k].length > 1) console.log(`  x${g[k].length}: ${g[k].join(' | ')}`);
  }

  const hits = S.map((s) => s.hits || 0);
  const hitPos = hits.filter((h) => h > 0).length;
  const unk = hits.filter((h) => h === -1).length;
  const zero = hits.filter((h) => h === 0).length;
  const ms = S.map((s) => s.ms || 0).sort((a, b) => a - b);
  const med = ms.length ? ms[Math.floor(ms.length / 2)] : 0;
  const fast = ms.filter((m) => m > 0 && m < 1500).length;

  console.log('\n--- 能力分布 ---');
  console.log(`搜索有命中  ${hitPos} 个`);
  console.log(`搜索不可测  ${unk} 个（限流/网络，境外节点应少）`);
  console.log(`搜索零命中  ${zero} 个`);
  console.log(`快源(<1500ms) ${fast} 个 → 占比 ${Math.round((fast / Math.max(1, ms.filter((m) => m > 0).length)) * 100)}%（对标饭太硬 78%）`);
  console.log(`响应中位数 ${med}ms  最快 ${ms[0]}ms`);

  console.log('\n--- 按搜索命中排序 top20 ---');
  S.slice().sort((a, b) => (b.hits || 0) - (a.hits || 0)).slice(0, 20).forEach((s) => {
    console.log(`  hits=${String(s.hits).padStart(3)} ${String(s.ms).padStart(5)}ms ${String(s.name).padEnd(12)} ${s.url}`);
  });

  // drpy 层
  const D = await getJson('drpy_enabled.json');
  console.log(`\n=== drpy 层：启用 ${D.length} 个 ===`);
  for (const d of D) console.log(`  hits=${String(d.hits).padStart(3)} ${String(d.ms).padStart(5)}ms ${d.id}`);

  const P = await getJson('drpy_pool.json');
  console.log(`\ndrpy 探测：总 ${P.total} 个，有命中 ${P.alive} 个`);
  if (P.kindDist) console.log('失败原因分布：', JSON.stringify(P.kindDist));

  // 成人零泄漏
  const bad = S.filter((s) => /成人|色情|无码|有码|三级/.test(s.name || ''));
  console.log(`\n成人源混入检查：${bad.length === 0 ? '✓ 零混入' : '✗ ' + bad.map((b) => b.name).join(',')}`);
}

main().catch((e) => console.log('ERR', e.message));
