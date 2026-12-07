/**
 * drpy 搜索「重放执行器」
 *
 * ── 为什么需要 ──
 * 实测 176 个 drpy2 源里有 54 个（31%）的【搜索段】是 `js:` 代码片段，
 * 此前全部被转译器丢弃 → 搜索广度少掉近三分之一。
 * 这是搜索资产数量上不去的最大单一原因（对标饭太硬需要 25~32 个搜索通道）。
 *
 * ── 为什么能重放 ──
 * 这些片段的运行模式高度一致（实测标识符使用频次）：
 *   d(164) / input(131) / pdfh(109) / HOST(107) / pd(77) / request(68) / pdfa(67) / jsp(66)
 *
 *   1. request(input) 或 fetch('https://...') 拿数据
 *   2. pdfh / pdfa / pd 解析 HTML（或 JSON.parse 解析 JSON）
 *   3. d.push({title, desc, ...}) 收集结果
 *
 * 与详情层的重放（drpy-replay.mjs）完全同构 → 复用同一套沙箱思路：
 *   运行期先【异步】把片段要用的 URL 抓下来，
 *   再把片段原样放进沙箱执行，request()/fetch() 改为从预取池取数。
 *
 *   这样片段里的业务逻辑（字段映射、过滤、排序、分页）100% 保持原样，
 *   我们只替换了「怎么拿到数据」这一件事。
 *
 * ── 沙箱关键约束（踩过的坑）──
 *   1. new Function 的参数是【局部副本】→ 片段体末尾追加 return 把结果交回来
 *   2. `let d=[]` 必须改写成 `d = []`（d 是 drpy2 的全局结果数组）
 *   3. fetch() 必须返回【字符串】（引擎里是 JSON.parse(fetch(...))）
 *   4. 片段常声明 `pdfh=jsp.pdfh` → 沙箱必须提供 jsp 对象
 */

/**
 * 预取：把片段里【静态引用】的 URL 抓下来
 *
 * 注意：运行时才知道的 URL（片段改写 input 后再请求的）由「录制遍」捕获，
 * 不在这里猜 —— 猜的命中率极低（实测 25 个改写型源全靠录制遍才解决）。
 * 这里只负责片段里写死的 URL 字面量。
 */
export async function prefetchSearchUrls(code, host, wd, timeout, searchUrl) {
  const urls = new Set();

  // 1) 片段里的绝对 URL 字面量
  const re = /['"`](https?:\/\/[^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(code)) !== null) urls.add(m[1]);

  // 2) HOST 拼接的相对路径（片段里常见 request(HOST + '/xxx')）
  const relRe = /request\s*\(\s*HOST\s*\+\s*['"`]([^'"`]+)['"`]/g;
  while ((m = relRe.exec(code)) !== null) {
    try { urls.add(new URL(m[1], host).href); } catch (e) { /* 忽略 */ }
  }

  const pool = {};
  const fetchOne = async (u) => {
    if (!u || pool[u] !== undefined) return;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeout);
      try {
        // Referer 对齐 drpy2 引擎：getHome(url) = url 的 origin + /
        // 不带 Referer 时大量采集站返回 404 / HTML 错误页
        let referer = host;
        try { referer = `${new URL(u).origin}/`; } catch (e) { /* 用 host */ }
        const res = await fetch(u, {
          signal: ctrl.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/95.0.4638.54 Safari/537.36',
            Accept: 'text/html,application/json,*/*',
            Referer: referer,
          },
          redirect: 'follow',
        });
        pool[u] = res.ok ? await res.text() : '';
      } finally { clearTimeout(timer); }
    } catch (e) {
      pool[u] = '';
    }
  };

  await Promise.all([...urls].map(fetchOne));
  return pool;
}

/**
 * 在沙箱里执行搜索片段
 *
 * @param {string} code      片段源码（不含 js: 前缀）
 * @param {object} ctx
 *   - input  搜索请求 URL（片段里 request(input) 的入参）
 *   - pool   预取池：url → 响应体字符串
 *   - HOST   源站 host
 *   - wd     搜索关键词
 *   - jsp    选择器函数集（pdfh/pdfa/pd/pjfh/pjfa/pj）
 * @returns {object} { ok, list, error }
 */
/**
 * 在沙箱里执行搜索片段
 *
 * @param {string} code      片段源码（不含 js: 前缀）
 * @param {object} ctx
 *   - input  搜索请求 URL（片段里 request(input) 的入参）
 *   - pool   预取池：url → 响应体字符串
 *   - HOST   源站 host
 *   - wd     搜索关键词
 *   - jsp    选择器函数集（pdfh/pdfa/pd/pjfh/pjfa/pj）
 *   - record 录制模式：只记录片段请求了哪些 URL，返回空串
 * @returns {object} { ok, list, error, requested }
 */
export function runSearchReplay(code, ctx) {
  const { input, pool, HOST, wd, jsp, record } = ctx;

  const norm = (u) => String(u || '').replace(/\s+/g, '');
  const poolNorm = new Map();
  for (const k of Object.keys(pool || {})) poolNorm.set(norm(k), pool[k]);

  // 模糊索引：按「origin+path」和「origin+path+参数名集合」建索引
  //
  // 为什么需要：片段在运行时改写 URL（实测 17/25 个改写型），
  // 片段请求的 URL 与预取的 URL 常在【参数名或参数值】上不同
  // （如预取 ?text=杀破狼&pg=1，片段要 ?wd=杀破狼&page=1）。
  // 精确匹配必然落空 → JSON.parse('') → 整个源失败。
  // 模糊索引按「路径相同 + 参数名集合相同/相近」兜底命中。
  const byPath = new Map();     // origin+path → [{url, keys:Set, body}]
  for (const k of Object.keys(pool || {})) {
    if (!pool[k]) continue;
    try {
      const u = new URL(k);
      const pk = `${u.origin}${u.pathname}`;
      if (!byPath.has(pk)) byPath.set(pk, []);
      byPath.get(pk).push({ url: k, keys: new Set(u.searchParams.keys()), body: pool[k] });
    } catch (e) { /* 忽略非 URL 键 */ }
  }

  // 录制模式：片段请求了哪些 URL
  const requested = [];

  const lookup = (u) => {
    const raw = String(u == null ? '' : u);
    if (record) {
      if (raw && /^https?:\/\//i.test(raw)) requested.push(raw);
      return '';
    }
    if (pool && Object.prototype.hasOwnProperty.call(pool, raw)) return pool[raw];
    const n = norm(raw);
    if (poolNorm.has(n)) return poolNorm.get(n);

    // ① 按 base+path 匹配（忽略查询串）
    const noQuery = n.split('?')[0];
    for (const k of poolNorm.keys()) {
      if (k.split('?')[0] === noQuery) return poolNorm.get(k);
    }

    // ② 模糊匹配：同 origin+path，且【查询参数名有交集】
    try {
      const uu = new URL(raw);
      const cands = byPath.get(`${uu.origin}${uu.pathname}`);
      if (cands && cands.length) {
        const want = new Set(uu.searchParams.keys());
        // 参数名交集最大者胜出
        let best = null;
        let bestScore = -1;
        for (const c of cands) {
          let inter = 0;
          for (const k of want) if (c.keys.has(k)) inter += 1;
          if (inter > bestScore) { bestScore = inter; best = c; }
        }
        if (best && bestScore > 0) return best.body;
      }
    } catch (e) { /* 忽略 */ }

    return '';
  };

  // drpy2 的 fetch 返回响应体【字符串】（片段里写 JSON.parse(fetch(...))）
  const safeFetch = (u) => lookup(u);

  // setResult —— drpy2 引擎的结果设置函数
  //
  // 引擎语义（lib_drpy2.min.js）：
  //   setResult(d) { VODS = []; d.forEach(it => { obj = { vod_id: it.url||'', vod_name: it.title||'',
  //                     vod_remarks: it.desc||'', vod_content: it.content||'', vod_pic: it.pic_url||it.img||'' } ... }) }
  //
  // 片段里普遍是 `setResult(d)` 收尾（实测高频）。
  // 不注入它 → "setResult is not defined" → 该源搜索整体失败。
  const resultHolder = { list: [] };
  const setResult = (arr) => {
    if (!Array.isArray(arr)) return [];
    resultHolder.list = arr.map((it) => ({
      vod_id: it.url || it.id || '',
      vod_name: it.title || it.name || '',
      vod_remarks: it.desc || it.remark || '',
      vod_content: it.content || '',
      vod_pic: it.pic_url || it.img || it.pic || '',
    })).filter((x) => x.vod_name);
    return resultHolder.list;
  };

  // getHome —— 取 host（片段里拼图片绝对地址用）
  const getHome = (u) => {
    try { return new URL(String(u || '')).origin; } catch (e) { return String(u || ''); }
  };

  const sandbox = {
    input,
    HOST,
    wd,
    keyword: wd,
    VOD: {},
    d: [],
    // 结果数组：搜索片段往 d 里 push 搜索结果
    list: [],
    print: () => {},
    log: () => {},
    console: { log: () => {}, error: () => {}, warn: () => {} },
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
    URL,
    URLSearchParams,
    // 选择器函数集
    jsp,
    jp: jsp,
    pdfh: jsp.pdfh,
    pdfa: jsp.pdfa,
    pd: jsp.pd,
    pjfh: jsp.pjfh,
    pjfa: jsp.pjfa,
    pj: jsp.pj,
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
    request: safeFetch,
    fetch: safeFetch,
    fetchText: safeFetch,
    // 引擎辅助函数
    setResult,
    setResult2: setResult,
    getHome,
    urlDeal: (vipUrl) => {
      if (!vipUrl) return '';
      const s = String(vipUrl);
      if (!/miguvideo/.test(s)) return s.split('#')[0].split('?')[0];
      return s;
    },
    是否正版: () => false,
  };

    // ── drpy2 引擎全局量补齐（2026-12-01 实测：缺任一个都是 "xxx is not defined"）──
    //
    // 证据：CI 境外探测 138 个适配器，失败分布里
    //   rule_fetch_params is not defined  6 个
    //   KEY is not defined                 6 个
    //   rule / getHeaders / MOBILE_UA     各 1 个
    // → 共 15 个源纯粹因为缺这些全局量而失败，不是源失效。
    //
    // 语义（查 drpy2.mjs 与真实源确认，不是猜）：
    //   rule_fetch_params —— 请求参数对象 {headers, withHeaders, redirect}
    //                        源里典型用法：rule_fetch_params.headers.Cookie
    //   fetch_params      —— 同上，片段里另一种叫法
    //   rule              —— 规则对象（片段里读 rule.xxx）
    //   KEY / RKEY        —— 加密 key（片段用它做 sign / 解密）
    //   getHeaders        —— 取请求头
    //   MOBILE_UA         —— drpy2 的 UA 占位符（headers:{"User-Agent":"MOBILE_UA"}）
    //   RULE_CK           —— 存储 cookie 的键（setItem(RULE_CK, cookie)）
  // ── drpy2 引擎全局量补齐（2026-12-01 实测：缺任一个都是 "xxx is not defined"）──
  //
  // 证据：CI 境外探测 138 个适配器，两轮失败分布里
  //   第一轮：rule_fetch_params 6 / KEY 6 / rule / getHeaders / MOBILE_UA 各 1
  //   第二轮：MY_PAGE 3 / post 2 / getTime 1
  // → 共 18+ 个源纯粹因为缺这些全局量而失败，不是源失效。
  //
  // 语义（查 drpy2.mjs 与真实源确认，不是猜）：
  //   rule_fetch_params —— 请求参数对象 {headers, withHeaders, redirect}
  //                        源里典型用法：rule_fetch_params.headers.Cookie
  //   fetch_params      —— 同上，片段里另一种叫法
  //   KEY               —— 搜索关键词（片段里 `k=' + encodeURIComponent(KEY)`）
  //   RKEY              —— 加密 key
  //   rule              —— 规则对象（片段里读 rule.xxx）
  //   MY_PAGE           —— 当前页码（drpy2 引擎赋值 cateObj.pg）
  //   MY_CATE / MY_URL  —— 当前分类 / 当前 URL
  //   getHeaders        —— 取请求头
  //   MOBILE_UA         —— drpy2 的 UA 占位符（headers:{"User-Agent":"MOBILE_UA"}）
  //   RULE_CK           —— 存储 cookie 的键（setItem(RULE_CK, cookie)）
  //   post              —— POST 请求（片段里提交搜索表单）
  //   getTime           —— 通用工具（拼时间戳/签名）
  const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
  const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const defaultHeaders = { 'User-Agent': UA_MOBILE };
  const ruleFetchParams = {
    headers: { ...defaultHeaders },
    withHeaders: true,
    redirect: 0,
    timeout: 15000,
  };
  // 键值存储（drpy2 的 setItem/getItem）
  const store = new Map();

  sandbox.rule_fetch_params = ruleFetchParams;
  sandbox.fetch_params = ruleFetchParams;
  sandbox.rule = { ...(ctx.rule || {}) };
  // KEY 是搜索关键词 —— 之前传空串，片段拿不到关键词就请求了错的 URL
  sandbox.KEY = ctx.KEY || wd || '';
  sandbox.RKEY = ctx.RKEY || sandbox.KEY;
  sandbox.MY_PAGE = Number(ctx.MY_PAGE || 1);
  sandbox.MY_CATE = ctx.MY_CATE || '';
  sandbox.MY_URL = ctx.MY_URL || '';
  sandbox.getHeaders = () => ({ ...defaultHeaders });
  sandbox.MOBILE_UA = UA_MOBILE;
  sandbox.PC_UA = UA_DESKTOP;
  sandbox.USER_AGENT = UA_MOBILE;
  sandbox.RULE_CK = 'RULE_CK';
  // post(url, params) / posturl(url, body) —— drpy2 的 POST 请求
  //   posturl 的 body 是 JSON 字符串（源里典型用法：
  //     jo = posturl(url, json2)，随后 jo.data.list.forEach(...)）
  sandbox.post = (url) => safeFetch(url);
  sandbox.postWithTimeout = sandbox.post;
  sandbox.posturl = (url, body) => safeFetch(url);
  sandbox.getTime = () => Date.now();
  sandbox.setItem = (k, v) => { store.set(String(k), v); return v; };
  sandbox.getItem = (k) => (store.has(String(k)) ? store.get(String(k)) : '');
  sandbox.removeItem = (k) => { store.delete(String(k)); };

  const names = Object.keys(sandbox);
  const vals = names.map((k) => sandbox[k]);

  let fn;
  try {
    // let d = [] → d = []（d 是 drpy2 的全局结果数组，必须指向沙箱的）
    const safeCode = code
      .replace(/\blet\s+d\s*=\s*\[\s*\]/g, 'd = []')
      .replace(/\bvar\s+d\s*=\s*\[\s*\]/g, 'd = []')
      .replace(/\bconst\s+d\s*=\s*\[\s*\]/g, 'd = []');
    // eslint-disable-next-line no-new-func
    fn = new Function(...names, `"use strict";\n{\n${safeCode}\n}\nreturn { d: (typeof d !== 'undefined' ? d : null), list: (typeof list !== 'undefined' ? list : null) };`);
  } catch (e) {
    return { ok: false, list: [], error: `片段编译失败: ${e.message}` };
  }

  let ret = null;
  try {
    ret = fn(...vals);
  } catch (e) {
    // 录制模式：片段因为拿到空串而抛错是【预期行为】——
    // 它已经把自己要请求的 URL 记下来了（requested），下一遍再拿真实数据跑。
    if (record) {
      return { ok: false, list: [], error: '录制模式（预期）', requested };
    }
    return { ok: false, list: [], error: `片段执行失败: ${e && e.message ? e.message : String(e)}` };
  }

  // 结果来源优先级：setResult 的结果 > 片段的 d > 片段的 list
  //
  // 关键：必须挑【非空】的那个，不能只挑【存在的】那个。
  //   沙箱预置了 list: []（给片段用），片段里 `let d = []` 才是真正收集结果的
  //   → 若优先取「存在的 list」，会拿到空数组，真实结果全丢。
  //
  // drpy2 引擎的正规收尾是 setResult(d)，而 d 本身在片段里是局部变量
  // （new Function 的参数是局部副本）→ 靠 setResult / return 把结果交回来。
  const pick = (a, b) => (Array.isArray(a) && a.length ? a : null);
  const fromSetResult = pick(resultHolder.list);
  const fromD = pick(ret && ret.d);
  const fromList = pick(ret && ret.list);
  const raw = fromSetResult || fromD || fromList || (Array.isArray(sandbox.d) && sandbox.d.length ? sandbox.d : []);

  return { ok: true, list: normalizeSearchItems(raw), requested };
}

/**
 * 归一化片段产出的搜索条目 → CMS 标准字段
 *
 * 片段里字段名五花八门：title / name / vod_name / desc / img / pic ...
 * 这里按常见别名归一，取不到就留空（宁可字段少，不要错值）。
 */
export function normalizeSearchItems(items) {
  const out = [];
  const pick = (o, keys) => {
    for (const k of keys) {
      const v = o[k];
      if (v == null) continue;
      if (Array.isArray(v)) {
        if (!v.length) continue;
        return String(v[0]);
      }
      const s = String(v).trim();
      if (s) return s;
    }
    return '';
  };
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const name = pick(it, ['title', 'name', 'vod_name', 'vodName', 't', 'text']);
    if (!name) continue;
    const id = pick(it, ['id', 'vod_id', 'link', 'url', 'href', 'playUrl']);
    const pic = pick(it, ['img', 'pic', 'vod_pic', 'cover', 'image', 'poster']);
    const remark = pick(it, ['desc', 'remark', 'vod_remarks', 'note', 'type_name', 'year']);
    out.push({
      vod_name: name.replace(/[\n\t]/g, '').trim(),
      vod_id: id,
      vod_pic: pic,
      vod_remarks: remark.replace(/[\n\t]/g, '').trim(),
    });
  }
  return out;
}
