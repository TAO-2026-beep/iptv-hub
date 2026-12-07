/**
 * drpy 详情「重放执行器」
 *
 * ── 为什么需要 ──
 * drpy2 源里有相当一部分的 `二级` 是 `js:` 代码片段（实测 23/92 个），
 * 其中包含搜索命中主力（360影视-官、奇珍异兽-官）。
 * 这些片段无法静态转译成声明式规则，但它们的运行模式高度一致：
 *
 *   1. 请求详情页或 JSON API
 *   2. JSON.parse / 解析 HTML
 *   3. 把字段映射成 VOD 对象 + 播放列表
 *
 * ── 怎么解决 ──
 * 「重放」而非「重写」：
 *   ① 静态扫出片段里出现的 URL 构造（含 fyid 替换），生成 URL 模板
 *   ② 运行期【异步】把这些 URL 全部预取到内存
 *   ③ 把片段原样放进沙箱执行，其中 request()/fetch() 改为从预取池取数
 *
 * 这样片段里的业务逻辑（字段映射、播放列表拼接、分页）100% 保持原样，
 * 我们只替换了「怎么拿到数据」这一件事。
 *
 * ── 约束 ──
 *   · 沙箱内禁止真实网络（片段里的 request/fetch 只读预取池）
 *   · 片段若在预取阶段需要额外 URL（如分页拉剧集），
 *     预取池缺失时会返回空串 → 片段里的 JSON.parse 会抛错 → 整个详情失败
 *     → 因此预取阶段要尽量把片段可能用到的 URL 都覆盖到
 */

// ─────────────────────────── URL 模板提取 ───────────────────────────

/**
 * 从 js 片段里提取 URL 构造
 *
 * 典型形态：
 *   let html = request(input);                       → 用 input 本身
 *   JSON.parse(request(listUrl)).data[qs]            → 片段内构造的 URL
 *   fetch(input, fetch_params)
 *
 * 提取策略：
 *   1. 扫出所有字符串字面量里的 http(s):// 片段
 *   2. 变量赋值形态（'let x = "https://..." + v'）→ 标记 {VAR}，运行时拼接
 *   3. input 本身（详情页地址）
 *
 * 注意：input 未必是 URL —— 某些源（如奇珍异兽）传的是纯 ID，
 *       真正的详情接口在 detailUrl 模板里，由调用方补入。
 */
export function extractUrlTemplates(code, inputUrl, detailUrlTemplate) {
  const tpl = new Set();
  const push = (u) => {
    const s = String(u || '').trim();
    if (!s) return;
    tpl.add(s);
  };

  // 1) 片段里的绝对 URL 字面量
  const re = /['"`](https?:\/\/[^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    push(m[1]);
  }

  // 2) 变量赋值形态：let listUrl = "https://..." + 变量 + "...";
  //    拼接里通常含 albumId / qs / period 等运行时才知道的值。
  //    这类无法静态还原 → 标记 {VAR}，靠片段自身容错
  const assignRe = /(\w+)\s*=\s*(['"`])(https?:\/\/[^'"`]+)\2\s*\+/g;
  while ((m = assignRe.exec(code)) !== null) {
    tpl.add(m[3] + '{VAR}');
  }

  // 3) detailUrl 模板（把 fyid 换成实际 ID）
  if (detailUrlTemplate) {
    push(String(detailUrlTemplate).replace(/fyid/g, 'fyid'));
  }

  // 4) input 本身（详情页地址）—— 仅当它像 URL
  if (inputUrl && /^https?:\/\//i.test(inputUrl)) {
    push(inputUrl);
  }

  return [...tpl];
}

/**
 * 第二阶段预取：用「详情数据里抽出的 ID」构造播放列表 URL
 *
 * 背景：奇珍异兽这类源的播放列表 URL 形如
 *   https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid={albumId}&size=200&page=1
 * 其中 albumId 来自详情 JSON（预取后才拿到），
 * 片段运行时才拼接 → 静态扫不出来。
 *
 * 解法：先解析详情 JSON，按「已知字段名 → URL 模板」的常见组合再预取一轮。
 * 覆盖实测的主流形态：
 *   albumId  → avlistinfo?aid=
 *   sourceId → svlistinfo?cid=6&sourceid=
 */
export function deriveListUrls(detailBody, code) {
  const out = [];
  let json;
  try {
    json = JSON.parse(detailBody);
  } catch (e) {
    return out;
  }
  const data = (json && json.data) || json || {};
  if (!data || typeof data !== 'object') return out;

  const albumId = data.albumId || data.album_id || (data.album && data.album.albumId);
  const sourceId = data.sourceId || data.source_id;

  if (albumId && /avlistinfo/.test(code)) {
    out.push(`https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=${albumId}&size=200&page=1`);
  }
  if (sourceId && /svlistinfo/.test(code)) {
    out.push(`https://pcw-api.iqiyi.com/album/source/svlistinfo?cid=6&sourceid=${sourceId}&timelist=`);
  }
  return out;
}

// ─────────────────────────── 沙箱执行 ───────────────────────────

/**
 * 构造沙箱并执行片段
 *
 * 提供的全局：
 *   request(url)      → 从预取池取文本（未命中则返回 ''）
 *   fetch(url, opts)  → 返回一个假 Response，text() 取预取池
 *   JSON / Math / Date / parseInt / encodeURIComponent / decodeURIComponent
 *   VOD / d / input / print / log
 *   urljoin2 / buildUrl  → 基础实现
 *
 * 片段执行后从全局 VOD / d 读取结果
 */
export function runReplay(code, context) {
  const { url, pool, vars } = context;

  // 预取池：精确匹配 + 归一化匹配（去掉查询串顺序差异）
  const norm = (u) => String(u || '').replace(/\s+/g, '');
  const poolNorm = new Map();
  for (const k of Object.keys(pool || {})) poolNorm.set(norm(k), pool[k]);

  const lookup = (u) => {
    const raw = String(u == null ? '' : u);
    if (pool && Object.prototype.hasOwnProperty.call(pool, raw)) return pool[raw];
    const n = norm(raw);
    if (poolNorm.has(n)) return poolNorm.get(n);
    // 尝试按 base+path 匹配（忽略查询串）
    const noQuery = n.split('?')[0];
    for (const k of poolNorm.keys()) {
      if (k.split('?')[0] === noQuery) return poolNorm.get(k);
    }
    return '';
  };

  // 变量名加 __ 前缀：片段里常声明 d / html / json 等局部变量，
  // 直接放进沙箱会触发 "Identifier 'd' has already been declared"
  //
  // 但 d 是 drpy2 的【全局】结果数组（片段里 `d.push(...)` 收集播放列表），
  // 必须让片段的 d 指向沙箱的 d —— 所以下面用预处理把 `let d=[]` 改写成赋值。
  const sandbox = {
    input: url,
    VOD: {},
    d: [],
    print: () => {},
    log: () => {},
    JSON,
    Math,
    Date,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    Promise,
    // drpy2 的 urljoin2 / buildUrl
    urljoin2: (a, b) => {
      try { return new URL(b, a).href; } catch (e) { return String(b || ''); }
    },
    buildUrl: (base, params) => {
      try {
        const u = new URL(base);
        for (const k of Object.keys(params || {})) u.searchParams.set(k, params[k]);
        return u.href;
      } catch (e) { return String(base || ''); }
    },
    // 片段里的 request / fetch 只读预取池
    //
    // 关键：drpy2 引擎里 fetch(url) 返回的是【响应体字符串】，
    // 片段常直接写 `JSON.parse(fetch(input, fetch_params))`。
    // 所以这里的 fetch 必须返回字符串，不能返回 Response 对象。
    request: (u) => lookup(u),
    fetch: (u) => lookup(u),
    fetchText: (u) => lookup(u),
    // urlDeal：drpy2 引擎的播放地址清洗函数（去 VIP 标记与多余参数）
    urlDeal: (vipUrl) => {
      if (!vipUrl) return '';
      const s = String(vipUrl);
      if (!/miguvideo/.test(s)) return s.split('#')[0].split('?')[0];
      return s;
    },
    // 是否正版：引擎里的辅助判断，缺省视为正版（保留原地址）
    是否正版: () => false,
    fetch_params: { headers: { 'User-Agent': 'Mozilla/5.0' } },
  };

  // 注入片段里需要的额外变量（如 albumId / qs / period）
  for (const k of Object.keys(vars || {})) {
    if (!(k in sandbox)) sandbox[k] = vars[k];
  }

  const names = Object.keys(sandbox);
  const vals = names.map((k) => sandbox[k]);
  let fn;
  try {
    // 片段体包一层块作用域：片段里的 let/const 声明不会污染沙箱全局
    // 但 `let d=[]` 必须改写成对全局 d 的赋值（d 是 drpy2 的全局结果数组）
    //
    // 关键：new Function 的参数是【局部副本】，
    // 片段里 `VOD = {...}` 改的是局部变量，沙箱对象拿不到。
    // → 片段体末尾追加 return，把局部变量交回来。
    const safeCode = code
      .replace(/\blet\s+d\s*=\s*\[\s*\]/g, 'd = []')
      .replace(/\bvar\s+d\s*=\s*\[\s*\]/g, 'd = []')
      .replace(/\bconst\s+d\s*=\s*\[\s*\]/g, 'd = []');
    // eslint-disable-next-line no-new-func
    fn = new Function(...names, `"use strict";\n{\n${safeCode}\n}\nreturn { VOD: (typeof VOD !== 'undefined' ? VOD : null), d: (typeof d !== 'undefined' ? d : null) };`);
  } catch (e) {
    return { ok: false, error: `片段编译失败: ${e.message}` };
  }

  let ret = null;
  try {
    ret = fn(...vals);
  } catch (e) {
    return { ok: false, error: `片段执行失败: ${e && e.message ? e.message : String(e)}` };
  }

  // 片段可能把结果放进 d（drpy2 的惯例），也可能在 VOD 里
  const retVod = ret && ret.VOD;
  const retD = ret && Array.isArray(ret.d) ? ret.d : [];
  const outVod = (retVod && typeof retVod === 'object') ? retVod : (sandbox.VOD || {});
  return { ok: true, VOD: outVod, d: retD, sandbox };
}

// ─────────────────────────── 结果归一化 ───────────────────────────

/**
 * 把片段产出的 VOD / d 归一化成 CMS 详情对象
 *
 * drpy2 的片段有两种产出：
 *   a) 设置全局 VOD（含 vod_play_from / vod_play_url）
 *   b) 返回 d 数组（每项 { playUrl, ... }）
 */
export function normalizeReplayResult(result, seed, url) {
  const VOD = result.VOD || {};
  const d = Array.isArray(result.d) ? result.d : [];

  const name = VOD.vod_name || (seed && seed.vod_name) || '';
  if (!name && !d.length) return null;

  // 播放列表：优先用 VOD 自带的，其次用 d 数组
  let playFrom = VOD.vod_play_from || '';
  let playUrl = VOD.vod_play_url || '';

  if (!playUrl && d.length) {
    const from = [];
    const urls = [];
    for (const item of d) {
      if (!item) continue;
      const pu = item.playUrl || item.url || item.play_url || '';
      if (!pu) continue;
      from.push(String(item.shortTitle || item.title || item.name || '在线播放'));
      urls.push(`${item.period || item.name || '第' + (urls.length + 1) + '集'}$${pu}`);
    }
    if (urls.length) {
      playFrom = from.join('$$$');
      playUrl = urls.join('#');
    }
  }

  return {
    vod_id: url,
    vod_name: name,
    vod_pic: VOD.vod_pic || (seed && seed.vod_pic) || '',
    type_name: VOD.type_name || '',
    vod_year: VOD.vod_year || '',
    vod_area: VOD.vod_area || '',
    vod_remarks: VOD.vod_remarks || '',
    vod_actor: VOD.vod_actor || '',
    vod_director: VOD.vod_director || '',
    vod_content: VOD.vod_content || '',
    vod_play_from: playFrom,
    vod_play_url: playUrl,
  };
}
