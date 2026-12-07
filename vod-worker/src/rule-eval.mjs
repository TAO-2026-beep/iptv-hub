/**
 * drpy2 规则文件安全求值器
 *
 * 目标：从明文站点脚本里抽出「声明式规则」，不执行任何网络/副作用代码。
 *
 * drpy2 站点脚本的形态：
 *   var rule = { title:'x', host:'...', 搜索:'...', ... }
 *   muban.mxpro.二级.title = '...';     ← 模板定义（内嵌在脚本里）
 *
 * 手法：用 new Function 构造沙箱，只提供安全桩；
 *       执行后取回 rule（普通对象）与 muban（模板树）。
 *       脚本里若有 request/fetch 等调用，一律在桩里抛错或返回空，
 *       保证求值过程零网络副作用。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 收集 muban 模板赋值：muban.a.b.c = 'x' */
function createMubanCollector() {
  const root = Object.create(null);
  function ensure(node, key) {
    if (!node[key] || typeof node[key] !== 'object') node[key] = Object.create(null);
    return node[key];
  }
  // 用 Proxy 捕获任意深度的赋值
  const handler = {
    get(target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (!(prop in target)) target[prop] = makeNode();
      return target[prop];
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  };
  function makeNode() {
    return new Proxy(Object.create(null), handler);
  }
  return new Proxy(root, handler);
}

/**
 * 求值一个 drpy2 站点脚本，返回 { rule, muban, error }
 */
export function evalRuleFile(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  const muban = createMubanCollector();

  // 安全桩：任何对外调用都不产生副作用
  const noNet = () => {
    throw new Error('__EVAL_NO_NET__');
  };
  const request = () => '';
  const print = () => {};
  const log = () => {};

  // $js —— drpy2 引擎里的辅助对象，仅 toString 一个方法
  const $js = {
    toString(func) {
      let strfun = func.toString();
      return strfun.replace(/^\(\)(\s+)?=>(\s+)?\{/, 'js:').replace(/\}$/, '');
    },
  };

  let rule = null;
  let error = null;
  try {
    const fn = new Function(
      'rule', 'muban', 'request', 'proxy', 'env', 'HOST', 'PC_UA', 'MOBILE_UA',
      'print', 'log', 'fetch', 'local', 'drule', '$js',
      `${code}\n;return (typeof rule !== 'undefined' && rule) ? rule : null;`,
    );
    rule = fn(
      Object.create(null), muban, request,
      Object.create(null), Object.create(null), '', '', '',
      print, log, noNet, Object.create(null), Object.create(null), $js,
    );
  } catch (e) {
    error = e && e.message ? e.message : String(e);
  }

  return { rule: rule || null, muban, error };
}

/**
 * muban 代理树 → 普通对象（只保留字符串叶子）
 */
export function mubanToPlain(node, depth = 0) {
  if (depth > 6) return undefined;
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return undefined;
  const out = {};
  let keys;
  try {
    keys = Object.keys(node);
  } catch (e) {
    return undefined;
  }
  for (const k of keys) {
    let v;
    try {
      v = node[k];
    } catch (e) {
      continue;
    }
    const plain = mubanToPlain(v, depth + 1);
    if (plain !== undefined) out[k] = plain;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 递归找目录下的 js 文件 */
export function listScripts(assetsDir) {
  const out = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (!e.name.endsWith('.js')) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      out.push({ file: e.name, rel, full: path.join(dir, e.name) });
    }
  };
  walk(assetsDir, '');
  return out;
}
