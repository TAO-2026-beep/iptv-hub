/**
 * 云端聚合层 v2 —— 标准 CMS v10 接口输出
 *
 * v2 相对 v1 的修复：
 *   1. 缓存 key 用 URL 字符串（v1 用 Request 对象做 Map key，永不命中）
 *   2. 引入全局时间预算（默认 3.5s），任何单源都不得拖垮整体响应
 *   3. 分类合并后按源映射回原始 type_id（v1 直接用合并 id 查各源，查空）
 *   4. 源池外置 + 健康门控：失效源自动降权，不拖慢响应
 *
 * 运行环境：Cloudflare Workers（标准 Web API），兼容 Node 18+ 本地运行
 */

// ─────────────────────────── 配置 ───────────────────────────

const CONFIG = {
  // 整体时间预算（毫秒）：所有源并发拉取，超出即用已有结果返回
  totalBudget: 3500,
  // 单源超时上限（毫秒），实际取 min(该值, 剩余预算)
  sourceTimeout: 6000,
  // 搜索结果缓存时长（秒）
  searchCacheTTL: 600,
  // 分类/首页缓存时长（秒）
  listCacheTTL: 1800,
  // 单次搜索每个源最多取多少条
  perSourceLimit: 50,
  // 合并后最大条数
  maxResults: 300,
  // 健康门控：连续失败多少次判定失效并降权
  failThreshold: 3,
  // 失效源冷却时长（毫秒），期间不再尝试
  downCooldown: 30 * 60 * 1000,
  noiseWords: ['国语', '粤语', '国', '高清', '超清', '蓝光', '完整版', '未删减', 'BD', 'HD', '4K'],
};

const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

/** 源池：候选全集（enabled 标记由巡检或健康门控控制） */
const DEFAULT_SOURCES = [
  { id: 'bdzy', name: '百度资源', url: 'https://api.apibdzy.com/api.php/provide/vod/', enabled: true },
  { id: '360zy', name: '360资源', url: 'https://360zy.com/api.php/provide/vod/from/360zy/', enabled: true },
  { id: 'mdzy', name: '魔都资源', url: 'https://www.mdzyapi.com/api.php/provide/vod/from/modum3u8/', enabled: true },
];

let SOURCES = DEFAULT_SOURCES;

/** 运行时健康状态：内存级，Worker isolate 生命周期内有效 */
const healthState = new Map(); // id -> {fails, downUntil, avgMs}

// ─────────────────────────── 基础工具 ───────────────────────────

async function fetchWithTimeout(url, timeoutMs, extraHeaders = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(200, timeoutMs));
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', ...extraHeaders },
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`返回非 JSON：${text.slice(0, 40).replace(/\s+/g, ' ')}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function normalizeTitle(name) {
  if (!name) return '';
  let s = String(name).toLowerCase();
  s = s.replace(/[（(\[【].*?[)）\]】]/g, '');
  s = s.replace(/\s+/g, '');
  for (const w of CONFIG.noiseWords) s = s.split(w.toLowerCase()).join('');
  return s;
}

function dedupKey(item) {
  return normalizeTitle(item.vod_name) || `#${item.vod_id}`;
}

function score(item) {
  return (item.vod_pic ? 2 : 0) + (item.vod_remarks ? 1 : 0) + (item.vod_play_url ? 3 : 0);
}

/** 合并多源结果：去重 + 保留信息更全的一条 + 合并播放线路 */
function mergeResults(groups) {
  const map = new Map();
  let order = 0;
  for (const group of groups) {
    for (const item of group || []) {
      if (!item || !item.vod_name) continue;
      const key = dedupKey(item);
      if (!map.has(key)) {
        map.set(key, { ...item, _ord: order++ });
      } else {
        const prev = map.get(key);
        if (score(item) > score(prev)) {
          map.set(key, { ...item, _ord: prev._ord });
        }
        const cur = map.get(key);
        if (cur.vod_play_from && item.vod_play_from && cur.vod_play_from !== item.vod_play_from) {
          cur.vod_play_from = `${cur.vod_play_from}$${item.vod_play_from}`;
          cur.vod_play_url = `${cur.vod_play_url || ''}$${item.vod_play_url || ''}`;
        }
      }
    }
  }
  return [...map.values()].sort((a, b) => a._ord - b._ord).slice(0, CONFIG.maxResults);
}

/** 合并分类表：同名分类归并，记录每个源对应的原始 type_id */
function mergeClasses(groups) {
  const map = new Map();
  let autoId = 1;
  for (const group of groups) {
    for (const c of group || []) {
      if (!c || !c.type_name) continue;
      const name = String(c.type_name).trim();
      if (!map.has(name)) {
        map.set(name, { type_id: autoId++, type_name: name, srcMap: {} });
      }
    }
  }
  return [...map.values()];
}

/** 为合并分类补上各源原始 type_id 映射 */
function attachTypeMap(merged, classGroups, srcIds) {
  classGroups.forEach((group, gi) => {
    const srcId = srcIds[gi];
    for (const c of group || []) {
      if (!c || !c.type_name) continue;
      const name = String(c.type_name).trim();
      const target = merged.find((m) => m.type_name === name);
      if (target) target.srcMap[srcId] = c.type_id;
    }
  });
  return merged;
}

// ─────────────────────────── 源访问层 ───────────────────────────

function sourceState(id) {
  if (!healthState.has(id)) healthState.set(id, { fails: 0, downUntil: 0, avgMs: 0 });
  return healthState.get(id);
}

function isDown(src) {
  const st = sourceState(src.id);
  if (st.downUntil > Date.now()) return true;
  if (st.downUntil && st.downUntil <= Date.now()) {
    // 冷却结束，重置计数，允许重新尝试
    st.downUntil = 0;
    st.fails = 0;
  }
  return false;
}

function markResult(src, ms, ok) {
  const st = sourceState(src.id);
  if (ok) {
    st.fails = 0;
    st.avgMs = st.avgMs ? Math.round(st.avgMs * 0.7 + ms * 0.3) : ms;
  } else {
    st.fails += 1;
    if (st.fails >= CONFIG.failThreshold) {
      st.downUntil = Date.now() + CONFIG.downCooldown;
    }
  }
}

/** 并发访问，遵守全局 deadline；单源超时或失败不影响其它源 */
async function fanOut(sourceList, taskPerSource, deadline) {
  const started = Date.now();
  const settled = await Promise.allSettled(
    sourceList.map(async (s) => {
      const remain = deadline - Date.now();
      if (remain <= 100) throw new Error('超出时间预算');
      const t0 = Date.now();
      try {
        const data = await taskPerSource(s, Math.min(CONFIG.sourceTimeout, remain));
        markResult(s, Date.now() - t0, true);
        return { source: s, data };
      } catch (e) {
        markResult(s, Date.now() - t0, false);
        throw e;
      }
    }),
  );
  const ok = [];
  const failed = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') ok.push(r.value);
    else failed.push({ source: sourceList[i], error: String(r.reason && r.reason.message ? r.reason.message : r.reason) });
  });
  return { ok, failed, elapsed: Date.now() - started };
}

async function fetchClasses(src, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list`, timeout);
  return Array.isArray(d.class) ? d.class : [];
}

/** 首页数据：一次请求同时拿到分类表和该站首页推荐列表 */
async function fetchHome(src, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list`, timeout);
  return {
    classes: Array.isArray(d.class) ? d.class : [],
    list: Array.isArray(d.list) ? d.list.slice(0, 30) : [],
  };
}

async function fetchList(src, typeId, page, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list&t=${typeId}&pg=${page}`, timeout);
  return Array.isArray(d.list) ? d.list : [];
}

async function fetchSearch(src, wd, timeout) {
  const d = await fetchWithTimeout(`${src.url}?wd=${encodeURIComponent(wd)}`, timeout);
  return Array.isArray(d.list) ? d.list.slice(0, CONFIG.perSourceLimit) : [];
}

async function fetchDetail(src, id, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=detail&ids=${encodeURIComponent(id)}`, timeout);
  return Array.isArray(d.list) && d.list.length ? d.list[0] : null;
}

// ─────────────────────────── 缓存层（key 用字符串，v1 的 bug 修复点） ───────────────────────────

const memCache = new Map();

async function cacheGet(key) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const res = await caches.default.match(key);
      if (res) return await res.json();
    }
  } catch (e) { /* 回退到内存缓存 */ }
  const hit = memCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.data;
  return null;
}

async function cacheSet(key, data, ttl) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      await caches.default.put(
        key,
        new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
        }),
      );
    }
  } catch (e) { /* 忽略 */ }
  memCache.set(key, { data, exp: Date.now() + ttl * 1000 });
}

// ─────────────────────────── 主处理器 ───────────────────────────

export const handler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Max-Age': '86400',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    try {
      if (env && env.SOURCES_JSON) {
        try {
          const parsed = JSON.parse(env.SOURCES_JSON);
          if (Array.isArray(parsed) && parsed.length) SOURCES = parsed;
        } catch (e) { /* 用内置默认 */ }
      }

      if (path === '/health' || path === '/api/health') return json(await healthReport(), cors);
      if (path === '/' || path === '/api') return json(infoPage(), cors);
      if (path.startsWith('/api.php/provide/vod')) return json(await handleCms(url), cors);

      return json({ code: 0, msg: 'not found', list: [], class: [] }, cors);
    } catch (e) {
      return json({ code: 0, msg: `server error: ${String(e && e.message ? e.message : e)}`, list: [], class: [] }, cors);
    }
  },
};

function json(obj, cors = {}) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors },
  });
}

/** 分类元数据（含各源原始 type_id 映射），独立缓存避免重复请求 */
async function getClassMeta(sources) {
  const cached = await cacheGet('classmap');
  if (cached) return cached;
  const res = await fanOut(sources, (s, to) => fetchClasses(s, to), Date.now() + 1500);
  const groups = res.ok.map((o) => o.data);
  const srcIds = res.ok.map((o) => o.source.id);
  const merged = attachTypeMap(mergeClasses(groups), groups, srcIds);
  const meta = { groups, srcIds, merged };
  await cacheSet('classmap', meta, CONFIG.listCacheTTL);
  return meta;
}

/** 当前可用源（跳过处于冷却期的失效源） */
function activeSources() {
  const enabled = SOURCES.filter((s) => s.enabled !== false);
  const up = enabled.filter((s) => !isDown(s));
  return up.length ? up : enabled; // 全部失效时仍然尝试，避免彻底无结果
}

async function handleCms(url) {
  const p = url.searchParams;
  const wd = p.get('wd');
  const ids = p.get('ids');
  const t = p.get('t');
  const pg = p.get('pg') || '1';
  const sources = activeSources();

  // ── 详情：ids 内嵌源标识，路由回原源取数据 ──
  if (ids) {
    const parts = String(ids).split(',').map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const pid of parts) {
      const idx = pid.indexOf('~');
      const srcId = idx > 0 ? pid.slice(0, idx) : null;
      const realId = idx > 0 ? pid.slice(idx + 1) : pid;
      const src = srcId ? sources.find((s) => s.id === srcId) : sources[0];
      if (!src) continue;
      try {
        const item = await fetchDetail(src, realId, CONFIG.sourceTimeout);
        if (item) out.push({ ...item, vod_id: `${src.id}~${item.vod_id}`, _source: src.name });
      } catch (e) { /* 单条失败忽略 */ }
    }
    if (!out.length) return { code: 0, msg: 'not found', page: 1, pagecount: 0, limit: 0, total: 0, list: [] };
    return { code: 1, msg: '数据列表', page: 1, pagecount: 1, limit: out.length, total: out.length, list: out };
  }

  // ── 搜索 ──
  if (wd) {
    const key = `search:${wd}`;
    const cached = await cacheGet(key);
    if (cached) return cached;

    const deadline = Date.now() + CONFIG.totalBudget;
    const { ok } = await fanOut(sources, (s, t) => fetchSearch(s, wd, t), deadline);
    const merged = mergeResults(ok.map((o) => o.data));
    const list = stampSource(merged, ok);
    const res = { code: 1, msg: '数据列表', page: 1, pagecount: 1, limit: list.length, total: list.length, list };
    await cacheSet(key, res, CONFIG.searchCacheTTL);
    return res;
  }

  // ── 分类列表 ──
  if (t) {
    const key = `list:${t}:${pg}`;
    const cached = await cacheGet(key);
    if (cached) return cached;

    const deadline = Date.now() + CONFIG.totalBudget;
    // 分类映射（独立缓存，命中则零额外请求）
    const meta = await getClassMeta(sources);
    const classGroups = meta.groups;
    const mergedClasses = meta.merged;
    const target = mergedClasses.find((c) => String(c.type_id) === String(t));

    const listRes = await fanOut(
      sources,
      (s, to) => {
        const raw = target && target.srcMap[s.id] !== undefined ? target.srcMap[s.id] : t;
        return fetchList(s, raw, pg, to);
      },
      deadline,
    );
    let merged = mergeResults(listRes.ok.map((o) => o.data));

    // 兜底：映射后的分类在某些源为空（各站分类体系不同），回退用该源首个分类重试
    if (!merged.length) {
      const fbRes = await fanOut(
        sources,
        (s, to) => {
          const first = (classGroups[meta.srcIds.indexOf(s.id)] || [])[0];
          return fetchList(s, first ? first.type_id : 1, pg, to);
        },
        Date.now() + 1500,
      );
      merged = mergeResults(fbRes.ok.map((o) => o.data));
    }

    const list = stampSource(merged, listRes.ok.length ? listRes.ok : []);
    const res = {
      code: 1, msg: '数据列表', page: Number(pg), pagecount: 1,
      limit: list.length, total: list.length, list,
      class: mergedClasses.map((c) => ({ type_id: c.type_id, type_name: c.type_name })),
    };
    await cacheSet(key, res, CONFIG.listCacheTTL);
    return res;
  }

  // ── 首页：一次请求拿到「分类 + 各站首页推荐」，合并后首屏条数 = 各源之和 ──
  const key = 'home';
  const cached = await cacheGet(key);
  if (cached) return cached;

  const deadline = Date.now() + CONFIG.totalBudget;
  const homeRes = await fanOut(sources, (s, to) => fetchHome(s, to), deadline);
  const classGroups = homeRes.ok.map((o) => o.data.classes);
  const srcIds = homeRes.ok.map((o) => o.source.id);
  const mergedClasses = attachTypeMap(mergeClasses(classGroups), classGroups, srcIds);
  await cacheSet('classmap', { groups: classGroups, srcIds, merged: mergedClasses }, CONFIG.listCacheTTL);
  const merged = mergeResults(homeRes.ok.map((o) => o.data.list));
  const list = stampSource(merged, homeRes.ok.map((o) => ({ source: o.source, data: o.data.list })));
  const res = {
    code: 1, msg: '数据列表', page: 1, pagecount: 1,
    limit: list.length, total: list.length, list,
    class: mergedClasses.map((c) => ({ type_id: c.type_id, type_name: c.type_name })),
  };
  await cacheSet(key, res, CONFIG.listCacheTTL);
  return res;
}

/** 给合并结果打上源标识，便于详情路由与溯源 */
function stampSource(merged, okGroups) {
  return merged.map((it) => {
    if (String(it.vod_id).includes('~')) return it;
    const owner = okGroups.find((o) => (o.data || []).some((x) => dedupKey(x) === dedupKey(it)));
    if (!owner) return it;
    return { ...it, vod_id: `${owner.source.id}~${it.vod_id}`, _source: owner.source.name };
  });
}

// ─────────────────────────── 健康巡检 ───────────────────────────

async function healthReport() {
  const list = SOURCES.filter((s) => s.enabled !== false);
  const deadline = Date.now() + 12000;
  const { ok, failed, elapsed } = await fanOut(
    list,
    async (s, to) => {
      const t0 = Date.now();
      const d = await fetchWithTimeout(`${s.url}?ac=list`, to);
      return {
        classes: Array.isArray(d.class) ? d.class.length : 0,
        total: d.total || 0,
        ms: Date.now() - t0,
        probe: await fetchWithTimeout(`${s.url}?wd=${encodeURIComponent('战狼2')}`, to).then((x) => (Array.isArray(x.list) ? x.list.length : 0)).catch(() => 0),
      };
    },
    deadline,
  );
  const okMap = new Map(ok.map((o) => [o.source.id, o.data]));
  const failMap = new Map(failed.map((f) => [f.source.id, f.error]));
  const sources = list.map((s) => {
    if (okMap.has(s.id)) {
      const d = okMap.get(s.id);
      return { id: s.id, name: s.name, url: s.url, alive: true, ms: d.ms, classes: d.classes, total: d.total, searchHit: d.probe };
    }
    return { id: s.id, name: s.name, url: s.url, alive: false, error: failMap.get(s.id) || 'unknown' };
  });
  return {
    ok: sources.filter((s) => s.alive).length,
    total: sources.length,
    elapsed,
    checkedAt: new Date().toISOString(),
    note: 'searchHit 为探针词命中条数，0 表示该源搜索不可用',
    sources,
  };
}

function infoPage() {
  return {
    name: '云端聚合点播服务',
    version: '2.0.0',
    desc: '标准 CMS v10 接口输出，客户端 type=1 直连，零 jar 依赖',
    endpoints: {
      cms: '/api.php/provide/vod/?ac=list',
      search: '/api.php/provide/vod/?wd=关键词',
      detail: '/api.php/provide/vod/?ac=detail&ids=源id~影片id',
      health: '/health',
    },
    sources: SOURCES.filter((s) => s.enabled !== false).map((s) => ({ id: s.id, name: s.name, url: s.url })),
  };
}
