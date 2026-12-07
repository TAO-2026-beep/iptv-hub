/**
 * Cloudflare Cache API 封装层
 *
 * ── 为什么单独抽一层（历史 bug 的教训）────────────────────────────
 * CF Cache API 的 `caches.default.put(request, response)` / `match(request)`
 * 要求 key 能被解析成**合法 URL**。早期版本直接把业务键传进去：
 *
 *     await caches.default.put('adult:list', res)   // ← TypeError
 *
 * 而外层有 `catch {}` 静默吞异常，于是：
 *   · 线上每次搜索都重新打全部源站（缓存 100% 失效，却毫无报错）
 *   · 成人源黑名单每次重新判定
 *   · 分类表每次重新拉取
 *
 * 本地测试因为 Node 环境没有 `caches` 全局对象，永远测不到这个问题 ——
 * 典型的「本地全绿、线上空转」。所以键的合法化必须收口在唯一入口，
 * 并且用本地 mock（test-cache.mjs）做强制回归。
 *
 * ── 键的构造 ───────────────────────────────────────────────────────
 * 业务键（'search:杀破狼' / 'adult:list' / 'health:state'）统一编码为
 *     https://cache.internal/<encodeURIComponent(key)>
 * 原因：CF Cache API 会按完整 URL 做 key（忽略 fragment，保留 query），
 * 百分号编码可保证任意业务键都落在同一 origin 下、互不冲突。
 */

const CACHE_ORIGIN = 'https://cache.internal';

/** 内存回退缓存（Node 本地 / Worker isolate 未启用 Cache API 时） */
const memCache = new Map();

/**
 * 内存缓存容量上限
 *
 * 缓存键里含用户搜索词（search:<关键词>），若无上限，恶意/高频搜索会把
 * isolate 内存吃满 → OOM。Workers isolate 内存有限（128MB），必须封顶。
 * 超限按插入顺序淘汰最早的（FIFO）。
 */
const MEM_MAX = 200;

function memSet(key, data, ttl) {
  if (memCache.size >= MEM_MAX) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  memCache.set(key, { data, exp: Date.now() + ttl * 1000 });
}

/**
 * 把业务键转成 CF Cache API 可接受的合法 URL key
 * @param {string} key 业务键
 * @returns {string} 合法绝对 URL
 */
export function cacheKey(key) {
  return `${CACHE_ORIGIN}/${encodeURIComponent(String(key))}`;
}

/**
 * 判断某个键经转换后是否是合法 URL（自检用，防止将来有人绕过 cacheKey）
 * @param {string} url
 */
export function isValidCacheUrl(url) {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读缓存：CF Cache API 优先，失败回退内存缓存
 * @param {string} key 业务键
 * @returns {Promise<any|null>}
 */
export async function cacheGet(key) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const res = await caches.default.match(cacheKey(key));
      if (res) return await res.json();
    }
  } catch (e) {
    // 缓存不可用不应影响主流程（源站仍是权威数据源）
    console.warn('[cache] match 失败:', e && e.message);
  }
  const hit = memCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.data;
  return null;
}

/**
 * 写缓存：CF Cache API 优先，同时写内存兜底
 * @param {string} key 业务键
 * @param {any} data 可 JSON 序列化的数据
 * @param {number} ttl 秒
 */
export async function cacheSet(key, data, ttl) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const body = JSON.stringify(data);
      await caches.default.put(
        cacheKey(key),
        new Response(body, {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': `public, max-age=${Math.max(1, Math.floor(ttl))}`,
          },
        }),
      );
    }
  } catch (e) {
    // 不静默：缓存失效会让每次请求都打源站，必须留痕便于排查
    console.warn('[cache] put 失败:', e && e.message);
  }
  memSet(key, data, ttl);
}

/**
 * 删缓存
 * @param {string} key 业务键
 */
export async function cacheDelete(key) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      await caches.default.delete(cacheKey(key));
    }
  } catch (e) {
    console.warn('[cache] delete 失败:', e && e.message);
  }
  memCache.delete(key);
}

/** 仅供测试：清空内存回退缓存 */
export function clearMemCache() {
  memCache.clear();
}
