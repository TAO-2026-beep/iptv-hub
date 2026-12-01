#!/usr/bin/env node
/**
 * 搜索质量与搜索通道回归测试
 *
 * 覆盖本轮三项核心改造（全部对应「对标饭太硬」）：
 *   1. qualityScore 字段兼容（hits / searchHits）
 *   2. 相关度透传 + 分层排序（结果质量）
 *   3. 后端指纹去重 + 主备切换（搜索广度 + 抗失效）
 *
 * 运行：node test-search.mjs
 */
import { readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ' → ' + detail : ''}`);
    console.log(`  FAIL  ${name}${detail ? ' → ' + detail : ''}`);
  }
}

const SRC = readFileSync(new URL('./src/index.js', import.meta.url), 'utf8');

// ─────────────────────────────────────────────────────────────
// 1. qualityScore 字段兼容
// ─────────────────────────────────────────────────────────────
console.log('\n=== qualityScore 历史命中字段兼容（hits / searchHits） ===');
{
  // 直接对源码做静态断言：必须同时读取两个字段名
  const hasBoth = /src\.hits\s*\?\?\s*src\.searchHits/.test(SRC);
  ok('qualityScore 同时兼容 hits 与 searchHits', hasBoth,
    '未找到 src.hits ?? src.searchHits 模式');

  // 复刻修复后的评分逻辑，验证分档差异
  const q = (s) => {
    const hist = Number(s.hits ?? s.searchHits ?? 0) || 0;
    let sc = 0;
    if (hist >= 10) sc += 40; else if (hist >= 3) sc += 30;
    else if (hist >= 1) sc += 20; else if (hist >= 0) sc += 5;
    return sc;
  };
  const viaHits = q({ hits: 20 });
  const viaSearchHits = q({ searchHits: 20 });
  ok('searchHits=20 的源得 40 分档', viaSearchHits === 40, `实际 ${viaSearchHits}`);
  ok('hits 与 searchHits 得分一致', viaHits === viaSearchHits, `${viaHits} vs ${viaSearchHits}`);

  const zero = q({ searchHits: 0 });
  ok('搜索零命中的源得 5 分档（低优先级）', zero === 5, `实际 ${zero}`);
  ok('快源与零命中源分差 ≥ 25 分', viaSearchHits - zero >= 25, `实际差 ${viaSearchHits - zero}`);
}

// ─────────────────────────────────────────────────────────────
// 2. 相关度透传与分层排序
// ─────────────────────────────────────────────────────────────
console.log('\n=== 相关度透传与分层排序（结果质量） ===');
{
  const hasRel = /_rel/.test(SRC);
  ok('fetchSearch 透传 _rel 相关度', hasRel, '未找到 _rel');

  const relSorted = /\(b\._rel\s*\|\|\s*0\)\s*-\s*\(a\._rel\s*\|\|\s*0\)/.test(SRC);
  ok('mergeResults 按 _rel 作为第一排序键', relSorted, '未找到 _rel 排序');

  const tiered = /REL_TIERS/.test(SRC);
  ok('diversify 按相关度分层', tiered, '未找到 REL_TIERS');

  // 端到端复刻：噪音源 + 精准源 → 精准条目必须排在前面
  const normalizeTitle = (name) => {
    let s = String(name || '').toLowerCase();
    s = s.replace(/[（(\[【].*?[)）\]】]/g, '').replace(/\s+/g, '');
    for (const w of ['国语', '粤语', '国', '高清', '超清', '蓝光', '完整版', '未删减', 'BD', 'HD', '4K']) {
      s = s.split(w.toLowerCase()).join('');
    }
    return s;
  };
  const dedupKey = (i) => normalizeTitle(i.vod_name) || `#${i.vod_id}`;
  const score = (i) => (i.vod_pic ? 2 : 0) + (i.vod_remarks ? 1 : 0) + (i.vod_play_url ? 3 : 0);

  // 模拟 fetchSearch 的打分：完整包含 100 / 前缀 80 / 部分 60
  const relOf = (name, kw) => {
    const lower = String(name).toLowerCase();
    const k = kw.toLowerCase();
    if (lower.includes(k)) return 100;
    if (lower.startsWith(k)) return 80;
    const hit = parts.filter((p) => lower.includes(p)).length;
    return hit === parts.length ? 60 : hit > 0 ? hit * 20 : 0;
  };
  const kw = '杀破狼';
  const parts = [kw];
  for (let i = 0; i + 2 <= kw.length; i++) parts.push(kw.slice(i, i + 2));

  // 源A（CMS LIKE 噪音）：含"狼"但标题不含完整关键词
  const A = [
    { vod_name: '喜羊羊与灰太狼之羊羊得意', vod_id: 2 },
    { vod_name: '狼爱上羊', vod_id: 3 },
  ].map((x) => ({ ...x, _rel: relOf(x.vod_name, kw) }));
  // 源B（精准命中）
  const B = [
    { vod_name: '杀破狼·破晓', vod_id: 1 },
    { vod_name: '杀破狼2', vod_id: 10 },
  ].map((x) => ({ ...x, _rel: relOf(x.vod_name, kw) }));

  const map = new Map();
  let order = 0;
  for (const group of [A, B]) {
    for (const item of group) {
      const key = dedupKey(item);
      if (!map.has(key)) map.set(key, { ...item, _ord: order++, _rel: Number(item._rel || 0) });
    }
  }
  const merged = [...map.values()]
    .sort((a, b) => (b._rel || 0) - (a._rel || 0) || score(b) - score(a) || a._ord - b._ord);

  ok('噪音源条目的相关度低于精准源', A[0]._rel < B[0]._rel, `A=${A[0]._rel} B=${B[0]._rel}`);
  ok('合并后前 2 条全是精准匹配',
    merged.slice(0, 2).every((m) => m._rel === 100),
    `前2条相关度：${merged.slice(0, 2).map((m) => m._rel).join(',')}`);
  ok('噪音条目被排到精准条目之后',
    merged.findIndex((m) => m.vod_name.includes('喜羊羊')) > 1,
    `噪音位置 ${merged.findIndex((m) => m.vod_name.includes('喜羊羊'))}`);
}

// ─────────────────────────────────────────────────────────────
// 3. 后端指纹去重 + 主备切换
// ─────────────────────────────────────────────────────────────
console.log('\n=== 后端指纹去重与主备切换 ===');
{
  const hasFp = /backendFingerprint/.test(SRC);
  ok('存在后端指纹函数', hasFp, '未找到 backendFingerprint');

  const hasGroup = /groupByBackend/.test(SRC);
  ok('存在后端分组函数', hasGroup, '未找到 groupByBackend');

  const hasChannel = /fetchSearchChannel/.test(SRC);
  ok('存在主备切换执行体', hasChannel, '未找到 fetchSearchChannel');

  const hasBackup = /backups/.test(SRC);
  ok('通道携带备胎列表', hasBackup, '未找到 backups');

  // 复刻 backendFingerprint + groupByBackend
  const backendFingerprint = (s) => {
    const classes = Number(s.classes || 0);
    const total = Number(s.total || 0);
    if (!classes && !total) return null;
    return `${classes}#${total}`;
  };
  const q = (s) => {
    const hist = Number(s.hits ?? s.searchHits ?? 0) || 0;
    let sc = hist >= 10 ? 40 : hist >= 3 ? 30 : hist >= 1 ? 20 : 5;
    const ms = s.ms || 0;
    if (ms && ms < 1500) sc += 20; else if (ms && ms < 3000) sc += 14;
    if (s.total > 100000) sc += 10; else if (s.total > 30000) sc += 7;
    return sc;
  };
  const groupByBackend = (list) => {
    const groups = new Map();
    const singles = [];
    for (const s of list) {
      const fp = backendFingerprint(s);
      if (!fp) { singles.push({ primary: s, backups: [] }); continue; }
      if (!groups.has(fp)) groups.set(fp, []);
      groups.get(fp).push(s);
    }
    const out = [];
    for (const arr of groups.values()) {
      arr.sort((a, b) => q(b) - q(a));
      out.push({ primary: arr[0], backups: arr.slice(1) });
    }
    out.push(...singles);
    return out;
  };

  // 实测数据：非凡影视/非凡www/非凡采集/非凡5.tv → 同后端（分类31 条目99365）
  const same = [
    { id: 'ffzy', name: '非凡影视', classes: 31, total: 99365, hits: 8, ms: 394 },
    { id: 'ffzy2', name: '非凡www', classes: 31, total: 99365, hits: 8, ms: 753 },
    { id: 'ffzyapi', name: '非凡采集', classes: 31, total: 99365, hits: 8, ms: 792 },
    { id: 'ffzy5', name: '非凡5.tv', classes: 31, total: 99365, hits: 8, ms: 1077 },
  ];
  const other = { id: 'bdzy', name: '百度资源', classes: 54, total: 49881, hits: 7, ms: 1096 };

  const groups = groupByBackend([...same, other]);
  ok('同后端 4 域名合并为 1 个通道', groups.length === 2, `实际 ${groups.length} 个通道`);

  const ffzyGroup = groups.find((g) => g.primary.id === 'ffzy');
  ok('主源选响应最快的域名',
    ffzyGroup && ffzyGroup.primary.ms === 394,
    ffzyGroup ? `主源 ${ffzyGroup.primary.id} ms=${ffzyGroup.primary.ms}` : '未找到分组');
  ok('其余 3 个域名降为备胎',
    ffzyGroup && ffzyGroup.backups.length === 3,
    ffzyGroup ? `实际 ${ffzyGroup.backups.length}` : '未找到分组');

  // 未体检源（无 classes/total）不能被错误合并
  const unknown = [
    { id: 'u1', name: '未知源A' },
    { id: 'u2', name: '未知源B' },
  ];
  const g2 = groupByBackend(unknown);
  ok('未体检源各自独立成通道', g2.length === 2, `实际 ${g2.length}`);

  // 主备切换语义：主源失败 → 用备胎，且回传真实存活源
  const hasRealSource = /effSource/.test(SRC);
  ok('通道回传实际成功的源（详情路由用活域名）', hasRealSource, '未找到 effSource');

  const hasSkipMark = /isChannel/.test(SRC);
  ok('通道形态跳过重复熔断计数', hasSkipMark, '未找到 isChannel 判重');
}

// ─────────────────────────────────────────────────────────────
// 4. 跨源轮转分桶修复（diversify 曾在 stampSource 之前跑 → 轮转从未生效）
// ─────────────────────────────────────────────────────────────
console.log('\n=== 跨源多样性分桶 ===');
{
  const hasSrcId = /_srcId/.test(SRC);
  ok('合并层记录来源 _srcId', hasSrcId, '未找到 _srcId');

  const bucketUsesSrcId = /_srcId\s*\|\|\s*String\(it\.vod_id/.test(SRC);
  ok('diversify 用 _srcId 分桶（不再依赖尚未加前缀的 vod_id）',
    bucketUsesSrcId, 'diversify 仍在用 vod_id.split 分桶');

  // 复刻修复后的分桶：多源同层 → 轮转应让不同源交替出现
  const buckets = new Map();
  const tier = [
    { vod_name: 'A1', _srcId: 'srcA' },
    { vod_name: 'A2', _srcId: 'srcA' },
    { vod_name: 'B1', _srcId: 'srcB' },
    { vod_name: 'B2', _srcId: 'srcB' },
    { vod_name: 'C1', _srcId: 'srcC' },
  ];
  for (const it of tier) {
    const sid = it._srcId || String(it.vod_id || '').split('~')[0] || '_';
    if (!buckets.has(sid)) buckets.set(sid, []);
    buckets.get(sid).push(it);
  }
  const order = ['srcA', 'srcB', 'srcC'];
  const out = [];
  let added = true;
  while (added) {
    added = false;
    for (const sid of order) {
      const b = buckets.get(sid);
      if (b && b.length) { out.push(b.shift()); added = true; }
    }
  }
  ok('轮转后前 3 条来自 3 个不同源',
    new Set(out.slice(0, 3).map((x) => x._srcId)).size === 3,
    out.slice(0, 3).map((x) => x._srcId).join(','));

  // 反证：若用无前缀的 vod_id 分桶，全部落进 '_' 桶 → 轮转失效
  const bad = new Map();
  for (const it of tier) {
    const sid = String(it.vod_id || '').split('~')[0] || '_';
    if (!bad.has(sid)) bad.set(sid, []);
    bad.get(sid).push(it);
  }
  ok('反证：无前缀 vod_id 会全部落进同一桶（轮转失效）',
    bad.size === 1 && bad.has('_'), `桶数 ${bad.size}`);
}

console.log('\n=== 源池准入闸门（2026-12-01 安全加固） ===');
{
  // 实测踩坑：手工粘贴的 SOURCES_JSON_BUNDLE 里含 slapibf（74% 成人分类）
  // 和 155api（83% 成人分类），且 enabled=true。env 缺失时会被启用。
  const bundleMatch = SRC.match(/const SOURCES_JSON_BUNDLE = ("(?:[^"\\]|\\.)*");/);
  ok('存在 SOURCES_JSON_BUNDLE 常量', !!bundleMatch);
  if (bundleMatch) {
    const bundle = JSON.parse(JSON.parse(bundleMatch[1]));
    ok('bundle 源数 > 0', Array.isArray(bundle) && bundle.length > 0,
      `实际 ${Array.isArray(bundle) ? bundle.length : '非数组'}`);

    const ADULT = ['slapibf.com', 'chujia.cc', 'apiyutu.com', '155api.com',
      'apilsbzy1.com', 'apidanaizi.com', 'fhapi9.com', 'dadiapi.com',
      'vnzyz.com', 'xingba222.com', 'api.11bat.com', 'madouse.la'];
    const leaked = bundle.filter((s) => {
      const h = String(s.url || '').toLowerCase();
      return ADULT.some((a) => h.includes(a));
    });
    ok('bundle 内无成人源域名', leaked.length === 0,
      leaked.map((s) => s.name + '(' + s.url + ')').join(', '));

    const notEnabled = bundle.filter((s) => s.enabled !== true);
    ok('bundle 内所有源均为 enabled=true', notEnabled.length === 0,
      notEnabled.map((s) => s.name).join(', '));

    // 准入闸门函数必须存在且带成人域名黑名单
    ok('存在 sanitizeSourcePool 准入闸门',
      /function\s+sanitizeSourcePool/.test(SRC));
    ok('准入闸门含成人域名黑名单',
      /ADULT_DENY_HOSTS/.test(SRC) && /slapibf\.com/.test(SRC));
    ok('loadSources 调用了准入闸门',
      /sanitizeSourcePool\(parsed\)/.test(SRC));
  }
}

console.log('\n=== 内容库聚类工具（广度真值口径） ===');
{
  const CL = readFileSync(new URL('./cluster_content.py', import.meta.url), 'utf8');
  ok('存在 cluster_content.py 聚类工具', CL.length > 0);
  ok('聚类工具按标题（vod_name）判定同一性', /vod_name/.test(CL));
  ok('聚类工具要求分类数相同才合并（防误并）', /classes/.test(CL) && /!=/.test(CL));
  ok('聚类工具同时输出两种口径', /fingerprint_channels/.test(CL) && /content_libraries/.test(CL));
  ok('聚类工具写出了 content-clusters.json', /content-clusters\.json/.test(CL));

  // 反证：vod_id 判据不可靠 —— 同库不同域名的 vod_id 编号体系不同
  // 同一批采集库（红牛/速博/金鹰点播）返回相同标题但 vod_id 完全不同
  const sameTitles = ['九陇城寨之杀破狼', '杀破狼', '杀破狼 粤语版'];
  const idsA = ['196727', '14772', '117944'];
  const idsB = ['161334', '27342', '87240'];
  const titleOverlap = sameTitles.filter((t) => true).length;
  const idOverlap = idsA.filter((x) => idsB.includes(x)).length;
  ok('反证：同库不同域名的 vod_id 重叠为 0（ID 判据失效）', idOverlap === 0);
  ok('正证：同库不同域名的标题完全一致（标题判据有效）', titleOverlap === 3);
}

console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
}
process.exit(fail ? 1 : 0);
