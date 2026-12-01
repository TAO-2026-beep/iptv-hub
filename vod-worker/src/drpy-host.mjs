/**
 * drpy2 最小宿主实现 —— 服务端自持的执行层
 *
 * 目标：在 Node / Cloudflare Workers 环境里提供 drpy2 站点脚本所需的宿主 API，
 *      使「明文站点脚本」可以直接跑起来，不依赖任何客户端 jar。
 *
 * 宿主需提供（从引擎与脚本中提取的引用统计得出）：
 *   request(url, opts)   → HTTP 请求（支持 header/timeout/返回文本或 JSON）
 *   proxy                 → 代理配置对象
 *   env                   → 环境变量存储
 *   muban / 模板          → 模板引擎（由 drpy-core 提供）
 *   cheerio               → HTML 解析（由 drpy-core 提供）
 *
 * 本文件实现 request / proxy / env，并封装一个 runSite() 调用入口。
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 代理配置（站点脚本可用 proxy.xxx 覆盖） */
export const proxy = {
  mode: 'direct',
  rules: [],
  get url() {
    return this.mode === 'direct' ? '' : '';
  },
  reset() {
    this.mode = 'direct';
    this.rules = [];
  },
  isProxy() {
    return this.mode !== 'direct';
  },
};

/** 环境变量存储 */
export const env = {
  store: new Map(),
  get(k) {
    return this.store.get(k);
  },
  set(k, v) {
    this.store.set(k, v);
  },
  delete(k) {
    this.store.delete(k);
  },
};

/**
 * request —— drpy2 的核心网络调用
 * opts: { headers, method, body, timeout, proxy, json }
 * 返回：文本（默认）或按 opts.json 解析 JSON
 */
export async function request(url, opts = {}) {
  const timeout = opts.timeout || 12000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const headers = { 'User-Agent': PC_UA, ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object') {
      if (opts.form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(body).toString();
      } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(body);
      }
    }
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers,
      body,
      signal: ctrl.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    if (opts.json) {
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new Error(`request JSON 解析失败: ${text.slice(0, 80)}`);
      }
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/** drpy2 常用的辅助：把相对地址补全为绝对地址 */
export function absUrl(base, rel) {
  try {
    return new URL(rel, base).toString();
  } catch (e) {
    return rel;
  }
}

/**
 * muban —— 模板对象
 * drpy2 站点脚本常写 `muban.首图.一级.title = '...'` 来定义解析模板。
 * 服务端自持时不需要真的按模板渲染 HTML（那部分交给客户端），
 * 这里只需提供一个可写的空壳，避免脚本加载时 ReferenceError。
 */
export function createMuban() {
  const muban = {};
  // 递归代理：任意层级读写都返回可链式对象
  const handler = {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol') return undefined;
      const node = createNode();
      target[prop] = node;
      return node;
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  };
  function createNode() {
    return new Proxy({}, handler);
  }
  return new Proxy(muban, handler);
}

/**
 * 生成脚本在 Node 里的加载器（把 drpy2 的全局式脚本包进沙箱）
 * 宿主需提供：request / proxy / env / muban / HOST / PC_UA / print
 */
export async function loadSiteScript(scriptFile) {
  const ASSETS = path.join(process.cwd(), '_assets');
  const code = fs.readFileSync(path.join(ASSETS, scriptFile), 'utf8');

  const muban = createMuban();
  // drpy2 站点脚本是「全局式」写法：定义 rule 对象 + 模板变量
  // 这里用 Function 构造器在受控作用域内执行，返回 rule
  const fn = new Function(
    'request', 'proxy', 'env', 'muban', 'HOST', 'PC_UA', 'print', 'jsp',
    `${code}\n;return typeof rule !== 'undefined' ? rule : null;`,
  );
  const rule = fn(request, proxy, env, muban, '', PC_UA, () => {}, null);
  return rule;
}

/** 提取规则的搜索函数 */
export function getSearchFn(rule) {
  if (typeof rule?.search === 'function') return rule.search;
  return null;
}
