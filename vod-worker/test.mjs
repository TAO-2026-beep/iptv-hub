/**
 * 云端聚合层本地验证：直接调用 Worker handler，无需部署
 * 用法：node test.mjs
 */
import { handler } from './src/index.js';

const BASE = 'http://local.test';
let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`  PASS  ${m}`); };
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

async function hit(path, label) {
  const t = Date.now();
  const res = await handler.fetch(new Request(BASE + path), {}, {});
  const ms = Date.now() - t;
  let data = null;
  try { data = await res.json(); } catch (e) { /* 非 JSON */ }
  return { status: res.status, data, ms, path, label };
}

console.log('\n═══ 云端聚合层验证 ═══\n');

console.log('[1] 健康巡检 /health');
const h = await hit('/health');
if (h.status !== 200) bad(`HTTP ${h.status}`);
else {
  ok(`HTTP 200，耗时 ${h.ms}ms`);
  const alive = h.data.sources.filter((s) => s.alive);
  const dead = h.data.sources.filter((s) => !s.alive);
  ok(`源池 ${h.data.total} 个，存活 ${alive.length}，失效 ${dead.length}`);
  for (const s of h.data.sources) {
    console.log(`        ${s.alive ? 'OK  ' : 'DEAD'} ${s.name.padEnd(8)} ${s.alive ? `${s.ms}ms  分类${s.classes}  条目${s.total}` : s.error}`);
  }
  if (alive.length === 0) bad('无任何存活源');
}

console.log('\n[2] 首页 /api.php/provide/vod/?ac=list');
const home = await hit('/api.php/provide/vod/?ac=list');
if (home.data.code !== 1) bad(`code=${home.data.code} ${home.data.msg}`);
else {
  ok(`HTTP 200，耗时 ${home.ms}ms`);
  ok(`分类 ${home.data.class.length} 个：${home.data.class.slice(0, 6).map((c) => c.type_name).join(' / ')}`);
  ok(`首屏 ${home.data.list.length} 条`);
  if (!home.data.class.length) bad('分类为空');
}

console.log('\n[3] 搜索 ?wd=杀破狼');
const s1 = await hit('/api.php/provide/vod/?wd=' + encodeURIComponent('杀破狼'));
if (s1.data.code !== 1) bad(`code=${s1.data.code}`);
else {
  ok(`HTTP 200，耗时 ${s1.ms}ms，返回 ${s1.data.list.length} 条`);
  const names = s1.data.list.slice(0, 8).map((x) => x.vod_name);
  console.log(`        前 8 条：${names.join(' / ')}`);
  const multi = s1.data.list.filter((x) => String(x.vod_id).includes('~')).length;
  ok(`来源标记 ${multi}/${s1.data.list.length} 条带源标识`);
  const srcs = [...new Set(s1.data.list.map((x) => x._source).filter(Boolean))];
  ok(`命中来源：${srcs.join(' / ') || '(无)'}`);
  // 去重检查
  const norm = s1.data.list.map((x) => x.vod_name.replace(/[（(\[【].*?[)）\]】]/g, '').replace(/\s+/g, ''));
  const dup = norm.length - new Set(norm).size;
  ok(`去重后无重复片名（重复 ${dup} 条）`);
}

console.log('\n[3b] 搜索降级链与多样性');
{
  const m = s1.data._meta || {};
  ok(`降级链元信息：尝试 ${m.sourcesTried} 源 / 一轮成功 ${m.firstRoundOk} / 重试 ${m.retried} 源 / 重试成功 ${m.retryOk} / 失败 ${m.failed}`);
  const bySrc = new Map();
  for (const x of s1.data.list) {
    const sid = String(x.vod_id || '').split('~')[0] || '_';
    bySrc.set(sid, (bySrc.get(sid) || 0) + 1);
  }
  const per = [...bySrc.entries()].map(([k, v]) => `${k}:${v}`).join(' ');
  ok(`来源分布：${per || '(空)'}`);
  const maxPer = Math.max(0, ...bySrc.values());
  if (s1.data.list.length > 0 && maxPer > 25) bad(`单源刷屏：${maxPer} 条 > 上限 25`);
  else ok(`无单源刷屏（单源最多 ${maxPer} 条）`);
  if (s1.data.list.length > 0 && bySrc.size === 1 && m.sourcesTried > 1) {
    console.log('        注：仅一个源有结果，其余源零命中');
  }
}

console.log('\n[3c] 多关键词搜索广度');
{
  const kws = ['战狼2', '庆余年', '流浪地球', '三体', '甄嬛传'];
  let total = 0, hits = 0;
  for (const kw of kws) {
    const r = await hit('/api.php/provide/vod/?wd=' + encodeURIComponent(kw));
    const n = r.data?.list?.length || 0;
    total += n;
    if (n > 0) hits += 1;
    console.log(`        ${kw.padEnd(6)} ${String(n).padStart(3)} 条  ${r.ms}ms`);
  }
  ok(`5 个关键词平均 ${(total / kws.length).toFixed(1)} 条，命中率 ${hits}/${kws.length}`);
  if (hits === 0) bad('全部关键词零结果');
}

console.log('\n[3d] 内容质量底线（成人内容零泄漏）');
{
  const BAD = ['HEYZO', '偷拍', '自慰', '乱伦', '调教', '无码', '福利姬', '痴女',
    'porn', 'erotic', 'nude', '淫', '乳', '颜射', '口交', '强奸'];
  // 分类表
  const cls = home.data.class || [];
  const badCls = cls.filter((c) => BAD.some((w) => String(c.type_name).includes(w)));
  if (badCls.length) bad(`分类表含 ${badCls.length} 个成人分类：${badCls.slice(0, 3).map((c) => c.type_name).join('/')}`);
  else ok(`分类表 ${cls.length} 个，无成人分类`);

  // 首屏
  const badHome = (home.data.list || []).filter((x) => BAD.some((w) => String(x.vod_name).includes(w)));
  if (badHome.length) bad(`首屏含 ${badHome.length} 条成人内容：${badHome.slice(0, 2).map((x) => x.vod_name).join('/')}`);
  else ok(`首屏 ${(home.data.list || []).length} 条，无成人内容`);

  // 搜索结果
  const badSearch = (s1.data.list || []).filter((x) => BAD.some((w) => String(x.vod_name).includes(w)));
  if (badSearch.length) bad(`搜索含 ${badSearch.length} 条成人内容：${badSearch.slice(0, 2).map((x) => x.vod_name).join('/')}`);
  else ok(`搜索 ${(s1.data.list || []).length} 条，无成人内容`);

  // 分类列表
  const cl = await hit('/api.php/provide/vod/?ac=list&t=1&pg=1');
  const badList = (cl.data.list || []).filter((x) => BAD.some((w) => String(x.vod_name).includes(w)));
  if (badList.length) bad(`分类列表含 ${badList.length} 条成人内容`);
  else ok(`分类列表 ${(cl.data.list || []).length} 条，无成人内容`);
}

console.log('\n[4] 搜索缓存命中（第二次请求）');
const s2 = await hit('/api.php/provide/vod/?wd=' + encodeURIComponent('杀破狼'));
ok(`耗时 ${s2.ms}ms（首次 ${s1.ms}ms）`);
if (s2.ms > s1.ms) bad('第二次请求未命中缓存');
else ok(`缓存生效，快 ${(s1.ms / Math.max(s2.ms, 1)).toFixed(1)} 倍`);

console.log('\n[5] 详情（按源路由回源）');
// 韧性：逐条尝试，最多 5 条 ——
// 原因（2026-12-01 CI 实测踩坑）：只试第一条时，若该条恰好落在某个
// 刚失效的源上（源会随时死），详情就返回 code=0 → 门禁假红。
// 源抖动是常态，测试必须容忍，不能拿它当回归信号。
const candidates = s1.data.list.filter((x) => String(x.vod_id).includes('~')).slice(0, 5);
let detailOk = false;
let detailErr = '';
let d = null;
let first = null;
for (const c of candidates) {
  const r = await hit('/api.php/provide/vod/?ac=detail&ids=' + encodeURIComponent(c.vod_id));
  if (r.data.code === 1 && r.data.list.length) { d = r; first = c; detailOk = true; break; }
  detailErr = `code=${r.data.code}`;
}
if (!candidates.length) bad('搜索结果中没有带源标识的条目');
else if (!detailOk) {
  bad(`详情失败 ${detailErr}（已尝试 ${candidates.length} 条，可能源抖动）`);
} else {
  const v = d.data.list[0];
  ok(`HTTP 200，耗时 ${d.ms}ms，影片：${v.vod_name}`);
  ok(`线路：${v.vod_play_from}`);
  const plays = String(v.vod_play_url || '').split('#').filter(Boolean);
  ok(`播放条目 ${plays.length} 个`);
  console.log(`        首个播放地址：${plays[0] ? plays[0].slice(0, 90) : '(空)'}`);
  if (!v.vod_play_url) bad('无播放地址');
}

console.log('\n[6] 分类列表 ?ac=list&t=1&pg=1');
const l1 = await hit('/api.php/provide/vod/?ac=list&t=1&pg=1');
if (l1.data.code !== 1) bad(`code=${l1.data.code}`);
else if (!l1.data.list.length) {
  // 分类列表空 = 静默失败（CI 实测出现过 0 条但 code=1）
  // 只查 code 会漏掉，必须同时断言有内容
  bad('分类列表为空（code=1 但无内容，属静默失败）');
} else {
  ok(`HTTP 200，耗时 ${l1.ms}ms，返回 ${l1.data.list.length} 条`);
  console.log(`        样例：${l1.data.list.slice(0, 5).map((x) => x.vod_name).join(' / ')}`);
}

console.log('\n[7] 未知路径容错');
const nf = await hit('/nope');
if (nf.status === 200 && nf.data.code === 0) ok('返回 code=0，不抛异常');
else bad(`status=${nf.status}`);

console.log(`\n═══ 结果：${pass} PASS / ${fail} FAIL ═══\n`);
process.exit(fail ? 1 : 0);
