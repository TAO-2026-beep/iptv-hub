/**
 * Cloudflare Cache API 行为回归测试
 *
 * ── 为什么必须有这个文件 ──────────────────────────────────────────
 * Cloudflare 的 Cache API 只接受 **http(s) scheme** 的键。早期版本直接把
 * 业务键（'adult:list' / 'search:杀破狼'）传给 caches.default.put()，
 * workerd 会抛 `TypeError: Invalid URL`，而外层 `catch {}` 静默吞掉 →
 * 云端缓存 100% 失效，每次请求都重新打全部源站，且线上没有任何报错。
 *
 * 本地 Node 环境没有 `caches` 全局对象，所以这个 bug 在本地测试里
 * 永远测不到 —— 典型的「本地全绿、线上空转」。
 *
 * 本文件的 mock 严格复刻 workerd 的键校验语义（只接受 http/https），
 * 使得「裸键被拒」这一事实能在本地被断言，从而真正防住回归。
 *
 * 参考：Cloudflare 官方文档 Cache API
 *   https://developers.cloudflare.com/workers/runtime-apis/cache/
 * workerd 实测（unstorage#872）：
 *   "unstorage://...:test" → TypeError: Invalid URL
 *   "https://cache.internal/test" → ok
 */

import { cacheKey, cacheGet, cacheSet, cacheDelete, clearMemCache, isValidCacheUrl } from './src/cache.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(`${name}${extra ? ' → ' + extra : ''}`); console.log(`  FAIL  ${name}${extra ? ' → ' + extra : ''}`); }
}

// ────────────────────────────────────────────────────────────────────
// 严格模拟 workerd 的 Cache API
// ────────────────────────────────────────────────────────────────────
const store = new Map();       // 规范化 URL → { body, exp }
let putCalls = 0;
let matchCalls = 0;

/** workerd 键校验：非 http/https 一律抛 TypeError: Invalid URL */
function assertCacheKey(input) {
  const s = typeof input === 'string' ? input : (input && input.url);
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new TypeError(`Invalid URL: ${s}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new TypeError(`Invalid URL: ${s}`);
  }
  return u.toString();
}

globalThis.caches = {
  default: {
    async put(request, response) {
      putCalls++;
      const key = assertCacheKey(request);
      if (response.status === 206) throw new Error('206 不可缓存');
      const cc = response.headers.get('Cache-Control') || '';
      if (/no-store/.test(cc)) throw new Error('413: Cache-Control 禁止缓存');
      const m = /max-age=(\d+)/.exec(cc);
      const ttl = m ? Number(m[1]) : 0;
      const body = await response.text();
      if (body.length > 512 * 1024) throw new Error('413: 响应过大');
      store.set(key, { body, exp: Date.now() + ttl * 1000 });
    },
    async match(request) {
      matchCalls++;
      const key = assertCacheKey(request);
      const hit = store.get(key);
      if (!hit) return undefined;
      if (hit.exp <= Date.now()) { store.delete(key); return undefined; }
      return new Response(hit.body, { headers: { 'Content-Type': 'application/json' } });
    },
    async delete(request) {
      const key = assertCacheKey(request);
      return store.delete(key);
    },
  },
};

console.log('=== Cloudflare Cache API 键合法性收口 ===');

// [1] 业务键经 cacheKey 转换后必须是合法 http(s) URL
{
  const keys = ['adult:list', 'search:杀破狼', 'health:state', 'classmap', 'snap:search:三体', 'list:1:1'];
  let allOk = true;
  const bad = [];
  for (const k of keys) {
    const u = cacheKey(k);
    if (!isValidCacheUrl(u) || !/^https:\/\//.test(u)) { allOk = false; bad.push(`${k}→${u}`); }
    // 模拟 workerd 校验
    try { assertCacheKey(u); } catch (e) { allOk = false; bad.push(`${k}: ${e.message}`); }
  }
  ok('全部业务键转换为合法 https URL', allOk, bad.join('; '));
}

// [2] 反向验证：裸业务键确实会被 workerd 拒绝（证明原 bug 真实存在）
{
  let rejected = 0;
  const samples = ['adult:list', 'search:杀破狼', 'health:state', 'classmap'];
  for (const s of samples) {
    try { assertCacheKey(s); } catch { rejected++; }
  }
  ok('裸业务键被 workerd 语义拒绝（4/4）', rejected === 4, `仅 ${rejected}/4 被拒`);
}

// [3] 键唯一性：不同业务键不得碰撞
{
  const ks = new Set(['adult:list', 'adult:list2', 'search:a', 'snap:search:a'].map(cacheKey));
  ok('不同业务键映射到不同缓存键', ks.size === 4, `实际 ${ks.size}`);
}

console.log('\n=== 缓存读写语义 ===');

// [4] round-trip
{
  await cacheSet('adult:list', { ids: ['a', 'b'] }, 600);
  const got = await cacheGet('adult:list');
  ok('写入后可读回（对象）', got && Array.isArray(got.ids) && got.ids.length === 2, JSON.stringify(got));
}

// [5] 确实落到了 Cache API（而不是只进内存回退）
{
  const before = putCalls;
  await cacheSet('classmap', { groups: [1, 2, 3] }, 600);
  ok('调用了 Cache API put', putCalls > before, `putCalls=${putCalls}`);
  const hit = store.get(cacheKey('classmap'));
  ok('缓存条目真实存在于 Cache API', !!hit, 'store 中查不到');
}

// [6] TTL 过期后不再命中
{
  await cacheSet('ttl-test', { v: 1 }, 1);
  ok('TTL 内可命中', !!(await cacheGet('ttl-test')));
  await new Promise((r) => setTimeout(r, 1200));
  const after = await cacheGet('ttl-test');
  // 内存回退也已过期 → 应为 null
  ok('TTL 过期后不再命中', after === null, JSON.stringify(after));
}

// [7] 跨「实例重建」可见（Cloudflare 缓存是数据中心级共享的）
{
  await cacheSet('cross-instance', { v: 'ok' }, 600);
  clearMemCache();                       // 模拟 isolate 内存被清空
  const got = await cacheGet('cross-instance');
  ok('清空内存后仍可从 Cache API 取回', got && got.v === 'ok', JSON.stringify(got));
}

// [8] 删除
{
  await cacheSet('del-test', { v: 1 }, 600);
  await cacheDelete('del-test');
  ok('删除后不可命中', (await cacheGet('del-test')) === null);
}

console.log('\n=== 熔断状态持久化（跨 isolate 重建） ===');

// [9] 端到端：源连续失败 → 熔断 → 落盘 → 新模块实例恢复 → 坏源被跳过
{
  // 独立模块实例：用 query 让 ESM 重新执行模块体，得到全新的 healthState
  const instA = await import('./src/index.js?inst=A');
  const instB = await import('./src/index.js?inst=B');

  const SRC = [{
    id: 't_down', name: '测试源', url: 'https://mock.test/api.php/provide/vod/',
    enabled: true, hits: 20, total: 100000, ms: 100,
  }];
  const env = { SOURCES_JSON: JSON.stringify(SRC), DRPY_ENABLED: '[]' };

  let calls = 0;
  const realFetch = globalThis.fetch;
  // 只统计「搜索请求」（含 wd=），排除源级体检请求（?ac=list）
  globalThis.fetch = async (url) => {
    if (String(url).includes('wd=')) calls++;
    throw new Error('模拟源站宕机');
  };

  const waits = [];
  const ctx = { waitUntil: (p) => { waits.push(p); return p; } };
  const req = (wd) => new Request(`https://worker.test/api.php/provide/vod/?wd=${encodeURIComponent(wd)}`);

  // 连续 3 次失败 → 达到 failThreshold(3) → 熔断
  for (let i = 0; i < 3; i++) {
    const res = await instA.handler.fetch(req('熔断测试'), env, ctx);
    if (res.status !== 200) { ok('失败请求应返回 200', false, `status=${res.status}`); break; }
  }
  await Promise.all(waits);   // 等熔断状态落盘

  const callsBeforeB = calls;
  const resB = await instB.handler.fetch(req('熔断测试'), env, ctx);
  const bodyB = await resB.json();

  globalThis.fetch = realFetch;

  const skipped = calls === callsBeforeB;
  ok('新实例恢复熔断状态后不再重打坏源', skipped, `实例B 期间新发起 ${calls - callsBeforeB} 次请求`);
  ok('坏源被排除后结果为空', !bodyB.list || bodyB.list.length === 0, `实际 ${bodyB.list ? bodyB.list.length : 0} 条`);
}

console.log('\n=== 搜索快照兜底（源集体失效时） ===');

// [10] 正常搜索 → 写快照 → 源全挂 → 返回历史快照
{
  const inst = await import('./src/index.js?inst=C');
  const SRC = [{
    id: 't_snap', name: '快照源', url: 'https://mock.test/api.php/provide/vod/',
    enabled: true, hits: 20, total: 100000, ms: 100,
  }];
  const env = { SOURCES_JSON: JSON.stringify(SRC), DRPY_ENABLED: '[]' };

  const realFetch = globalThis.fetch;
  let mode = 'ok';
  globalThis.fetch = async (url) => {
    if (mode === 'down') throw new Error('模拟源站集体宕机');
    const u = String(url);
    const wd = decodeURIComponent((u.split('wd=')[1] || '').split('&')[0]);
    return new Response(JSON.stringify({
      code: 1,
      list: [
        { vod_id: 1, vod_name: `${wd} 第一部`, vod_pic: 'http://pic/1.jpg', type_id: 1, type_name: '电影' },
        { vod_id: 2, vod_name: `${wd} 第二部`, vod_pic: 'http://pic/2.jpg', type_id: 1, type_name: '电影' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const req = (wd) => new Request(`https://worker.test/api.php/provide/vod/?wd=${encodeURIComponent(wd)}`);

  // 第一步：源正常 → 拿到结果并写快照
  const r1 = await inst.handler.fetch(req('快照测试'), env, { waitUntil: () => {} });
  const b1 = await r1.json();
  ok('源正常时返回结果', b1.list && b1.list.length === 2, `实际 ${b1.list ? b1.list.length : 0} 条`);
  ok('快照已写入 Cache API', store.has(cacheKey('snap:search:快照测试')), 'snap 键不存在');

  // 第二步：清掉短期缓存（模拟 searchCacheTTL 已过），源全部宕机
  // Cache API 与内存回退层都要清，否则内存层会掩盖「短期缓存已过期」
  store.delete(cacheKey('search:快照测试'));
  clearMemCache();
  mode = 'down';
  const r2 = await inst.handler.fetch(req('快照测试'), env, { waitUntil: () => {} });
  const b2 = await r2.json();

  globalThis.fetch = realFetch;

  ok('源全挂时回退到历史快照', b2._fallback === 'snapshot', JSON.stringify({ fallback: b2._fallback, n: b2.list ? b2.list.length : 0 }));
  ok('快照内容完整返回', b2.list && b2.list.length === 2, `实际 ${b2.list ? b2.list.length : 0} 条`);
}

console.log('\n=== 死代码检查：不得再有裸键直连 ===');
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./src/index.js', import.meta.url), 'utf8');
  const direct = /caches\s*\.\s*default\s*\.\s*(put|match|delete)\s*\(\s*[^`'"]/g;
  const hits = src.match(direct);
  ok('index.js 无裸键直连 Cache API', !hits || hits.length === 0, `发现 ${hits ? hits.length : 0} 处`);
}

console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
