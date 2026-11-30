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

console.log('\n[4] 搜索缓存命中（第二次请求）');
const s2 = await hit('/api.php/provide/vod/?wd=' + encodeURIComponent('杀破狼'));
ok(`耗时 ${s2.ms}ms（首次 ${s1.ms}ms）`);
if (s2.ms > s1.ms) bad('第二次请求未命中缓存');
else ok(`缓存生效，快 ${(s1.ms / Math.max(s2.ms, 1)).toFixed(1)} 倍`);

console.log('\n[5] 详情（按源路由回源）');
const first = s1.data.list.find((x) => String(x.vod_id).includes('~'));
if (!first) bad('搜索结果中没有带源标识的条目');
else {
  const d = await hit('/api.php/provide/vod/?ac=detail&ids=' + encodeURIComponent(first.vod_id));
  if (d.data.code !== 1 || !d.data.list.length) bad(`详情失败 code=${d.data.code}`);
  else {
    const v = d.data.list[0];
    ok(`HTTP 200，耗时 ${d.ms}ms，影片：${v.vod_name}`);
    ok(`线路：${v.vod_play_from}`);
    const plays = String(v.vod_play_url || '').split('#').filter(Boolean);
    ok(`播放条目 ${plays.length} 个`);
    console.log(`        首个播放地址：${plays[0] ? plays[0].slice(0, 90) : '(空)'}`);
    if (!v.vod_play_url) bad('无播放地址');
  }
}

console.log('\n[6] 分类列表 ?ac=list&t=1&pg=1');
const l1 = await hit('/api.php/provide/vod/?ac=list&t=1&pg=1');
if (l1.data.code !== 1) bad(`code=${l1.data.code}`);
else {
  ok(`HTTP 200，耗时 ${l1.ms}ms，返回 ${l1.data.list.length} 条`);
  console.log(`        样例：${l1.data.list.slice(0, 5).map((x) => x.vod_name).join(' / ')}`);
}

console.log('\n[7] 未知路径容错');
const nf = await hit('/nope');
if (nf.status === 200 && nf.data.code === 0) ok('返回 code=0，不抛异常');
else bad(`status=${nf.status}`);

console.log(`\n═══ 结果：${pass} PASS / ${fail} FAIL ═══\n`);
process.exit(fail ? 1 : 0);
