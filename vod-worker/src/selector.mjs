/**
 * drpy 选择器引擎 —— 严格对齐 hipy htmlParser.py 的语义
 *
 * 语义基准：hipy-server/app/t4/base/htmlParser.py（作者 DaShenHan&道长）
 * 该文件是 drpy2 生态里 pdfh/pdfa/pd 的事实标准实现。
 *
 * 关键规则（与 Python 版一一对应）：
 *  1. NOADD_INDEX 正则命中的选择器不自动补 :eq(0)
 *     ':eq|:lt|:gt|:first|:last|:not|:even|:odd|:has|:contains|:matches|:empty|^body$|^#'
 *  2. parseHikerToJq：含 '&&' 时按 '&&' 切段，
 *     除最后一段外每段自动补 ':eq(0)'（末段保持原样，以取全部匹配）
 *  3. 段内以空格分隔的多个选择器 → 逐段在上一段结果内继续查找（父→子链）
 *  4. pdfh 的取值器：
 *     - 'Text' → 元素文本（squash_space=True，换行替空格）
 *     - 'Html' → innerHTML（unescape）
 *     - 其他 → 属性名，支持 'attr1||attr2' 回退链
 *  5. style 属性里的 url(...) 会被抽取
 *  6. URLJOIN_ATTR 命中的属性 + 相对地址 → joinUrl(base_url, 值)
 *  7. 特殊协议（ftp/magnet/thunder/ws）不做 URL 拼接
 */
import * as cheerio from 'cheerio';
import { JSONPath } from 'jsonpath-plus';

/** 不自动补 :eq(0) 的选择器特征 */
const NOADD_INDEX = /:eq|:lt|:gt|:first|:last|:not|:even|:odd|:has|:contains|:matches|:empty|^body$|^#/;
/** 需要自动 urljoin 的属性 */
const URLJOIN_ATTR = /(url|src|href|-original|-src|-play|-url|style)$|^(data-|url-|src-)/;
/** 不走 urlJoin 的特殊协议 */
const SPECIAL_URL = /^(ftp|magnet|thunder|ws):/;

/** 相对 URL 补全（语义 = urllib.parse.urljoin / WHATWG URL） */
export function joinUrl(fromPath, nowPath) {
  const base = String(fromPath || '');
  const rel = String(nowPath || '');
  if (!rel) return base;
  if (SPECIAL_URL.test(rel)) return rel;
  try {
    return new URL(rel, base).toString();
  } catch (e) {
    // base 不合法时的退化：纯相对路径拼接
    try {
      return new URL(rel).toString();
    } catch (e2) {
      return rel;
    }
  }
}

/**
 * squash_space 文本提取（对齐 pyquery text(squash_space=True)）
 *
 * 版本兼容：cheerio 1.0.0-rc.12 提供静态导出 `cheerio.text(el)`，
 * 但 1.x 正式版（1.2.0 起）**移除了全部静态导出**（text/html/xml/root
 * 均变为 undefined）。这里优先用实例方法 el.text()（两版都稳定），
 * 静态方法仅作旧版回退。
 *
 * 踩坑记录：曾直接用 cheerio.text(el)，CI 装到 cheerio 1.2.0 后
 * 抛 TypeError 被上层 catch 吞掉 → 所有 Text 取值静默返回空字符串，
 * 本地（rc.12）却全绿。Text 取值是 drpy 规则最高频的取值器，
 * 一旦失效，标题/备注全为空且无任何报错。
 */
function squashText(el) {
  let raw;
  if (el && typeof el.text === 'function') {
    raw = el.text();
  } else if (typeof cheerio.text === 'function') {
    raw = cheerio.text(el);
  } else {
    raw = '';
  }
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

/** 解转义（对齐 Python unescape） */
function unescapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

/**
 * 把 'a&&b&&Text' 这类链式解析转成 cheerio 可执行的分段
 *
 * 返回 { chain: [选择器...], option: 'Text'|属性名|null }
 *
 * 对齐 Python 版：
 *   if '&&' in parse: option = parse.split('&&')[-1]; parse = '&&'.join(parts[:-1])
 *   parse = parseHikerToJq(parse, first=True)
 *   parses = parse.split(' ')   ← 注意是空格分段
 *
 * 但 Python 版 split(' ') 会把 '&&' 段内的空格也切开（如 '.a .b&&Text'），
 * 所以这里保持原样的 '&&' 段边界，只在段内再按空格细分。
 */
function splitChain(parse) {
  const raw = String(parse == null ? '' : parse).trim();
  if (!raw) return { chain: [], option: null };

  let option = null;
  let body = raw;
  if (raw.includes('&&')) {
    const parts = raw.split('&&');
    option = parts[parts.length - 1].trim();
    body = parts.slice(0, -1).join('&&');
  }

  // parseHikerToJq：对 '&&' 分段逐段补 :eq(0)，末段不补
  let chain;
  if (body.includes('&&')) {
    const segs = body.split('&&');
    chain = segs.map((seg, i) => {
      const last = seg.trim().split(' ').pop() || '';
      if (!NOADD_INDEX.test(last)) {
        // 末段保持原样（要取全部匹配），其余补 :eq(0)
        return i === segs.length - 1 ? seg.trim() : `${seg.trim()}:eq(0)`;
      }
      return seg.trim();
    });
  } else {
    chain = [body.trim()];
  }

  // 段内空格 → 父子链（逐级收窄）
  const flat = [];
  for (const seg of chain) {
    const pieces = seg.split(' ').map((s) => s.trim()).filter(Boolean);
    for (const p of pieces) flat.push(p);
  }

  return { chain: flat, option };
}

/**
 * 在给定的 cheerio 根节点内，按链式选择器逐级收窄
 */
function applyChain($, root, chain) {
  let node = root;
  for (const sel of chain) {
    let found;
    try {
      found = node.find(sel);
    } catch (e) {
      return null;
    }
    if (!found || found.length === 0) return null;
    node = found;
  }
  return node;
}

/** 提取属性（含 '||' 回退链与 style url 抽取） */
function pickAttribute(node, option, baseUrl) {
  const opts = option.split('||').map((s) => s.trim()).filter(Boolean);
  let result = '';
  for (const opt of opts) {
    let v = node.attr(opt);
    if (v == null) v = '';
    // style 里的 url(...) 抽取
    if (/style/i.test(opt) && /url\(/i.test(v)) {
      const m = v.match(/url\((.*?)\)/);
      if (m) {
        v = m[1].replace(/^['"]|['"]$/g, '');
      }
    }
    if (v && baseUrl) {
      const needAdd = URLJOIN_ATTR.test(opt) && !SPECIAL_URL.test(v);
      if (needAdd) {
        if (/http/.test(v)) {
          v = v.slice(v.indexOf('http'));
        } else {
          v = joinUrl(baseUrl, v);
        }
      }
    }
    if (v) {
      result = v;
      break;
    }
  }
  return result;
}

/**
 * pdfh —— 取单值
 * @param {string} html
 * @param {string} parse  链式解析串
 * @param {string} [baseUrl] URL 补全基准
 */
export function pdfh(html, parse, baseUrl) {
  if (!html || !parse) return '';
  try {
    const $ = cheerio.load(String(html));
    const { chain, option } = splitChain(parse);

    // 特殊短语法
    const p = String(parse).trim();
    if (p === 'body&&Text' || p === 'Text') {
      return squashText($.root());
    }
    if (p === 'body&&Html' || p === 'Html') {
      return unescapeHtml($.html());
    }

    if (!chain.length) return '';
    const node = applyChain($, $.root(), chain);
    if (!node || node.length === 0) return '';

    if (option === null) {
      // 无取值器 → 返回 outerHtml
      return unescapeHtml($.html(node.first()));
    }
    if (option === 'Text') {
      return squashText(node.first());
    }
    if (option === 'Html' || option === 'html') {
      return unescapeHtml(node.first().html() || '');
    }
    return pickAttribute(node.first(), option, baseUrl);
  } catch (e) {
    return '';
  }
}

/**
 * pdfa —— 取元素列表（返回每个匹配元素的 HTML 字符串）
 */
export function pdfa(html, parse) {
  if (!html || !parse) return [];
  try {
    const $ = cheerio.load(String(html));
    const { chain } = splitChain(parse);
    if (!chain.length) return [];
    const node = applyChain($, $.root(), chain);
    if (!node) return [];
    const out = [];
    node.each((i, el) => {
      out.push($.html(el));
    });
    return out;
  } catch (e) {
    return [];
  }
}

/**
 * pd —— 取值 + URL 补全
 */
export function pd(html, parse, baseUrl) {
  return pdfh(html, parse, baseUrl) || '';
}

/**
 * 把 'a.b.c' 拆成 { parent, last }（last 为末段字段名）
 * '$.data.rows[0].titleTxt' → { parent:'$.data.rows[0]', last:'titleTxt' }
 */
function splitLastSegment(path) {
  let depth = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    const ch = path[i];
    if (ch === ']') depth++;
    else if (ch === '[') depth--;
    else if (ch === '.' && depth === 0) {
      return { parent: path.slice(0, i), last: path.slice(i + 1) };
    }
  }
  return { parent: '', last: path };
}

/**
 * 展开 '||' 分支为候选路径列表
 *
 * 语义：'||' 是同层级字段别名（titleTxt||titlealias），
 *       后续分支沿用首个分支的父路径，而不是各自独立解析。
 */
function expandBranches(parse) {
  const raw = String(parse).trim();
  if (!raw.includes('||')) return [raw];
  const parts = raw.split('||').map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 1) return [raw];

  const first = parts[0];
  const { parent, last } = splitLastSegment(first);
  const out = [];
  for (const p of parts) {
    // 含路径分隔符 → 视为独立路径；否则视为同层级字段别名
    if (p.includes('.') || p.includes('[') || p.startsWith('$') || p.startsWith('@')) {
      out.push(p);
    } else if (p === last) {
      out.push(first);
    } else {
      out.push(parent ? `${parent}.${p}` : p);
    }
  }
  return out;
}

/** 给路径补 '$.' 前缀 */
function withRoot(p) {
  if (!p) return p;
  if (p.startsWith('$') || p.startsWith('@')) return p;
  return `$.${p}`;
}

/**
 * pjfh —— JSONPath 取单值（对齐 core-lite 的 cheerio.jp）
 * 支持 '||' 回退（同层级字段别名）
 */
export function pjfh(json, parse) {
  if (!parse || !String(parse).trim()) return '';
  for (const branch of expandBranches(parse)) {
    const p = withRoot(branch);
    if (!p) continue;
    let ret;
    try {
      ret = JSONPath({ path: p, json, wrap: true });
    } catch (e) {
      continue;
    }
    let v = Array.isArray(ret) ? ret[0] : ret;
    if (v == null) v = '';
    if (typeof v !== 'string') v = String(v);
    if (v) return v;
  }
  return '';
}

/**
 * pjfa —— JSONPath 取列表
 */
export function pjfa(json, parse) {
  if (!parse || !String(parse).trim()) return [];
  for (const branch of expandBranches(parse)) {
    const p = withRoot(branch);
    if (!p) continue;
    let ret;
    try {
      ret = JSONPath({ path: p, json, wrap: true });
    } catch (e) {
      continue;
    }
    if (Array.isArray(ret) && Array.isArray(ret[0]) && ret.length === 1) {
      return ret[0] || [];
    }
    return ret || [];
  }
  return [];
}

/** JSON 模式下的 url 补全 */
export function pj(json, parse, baseUrl) {
  const v = pjfh(json, parse);
  return v ? joinUrl(baseUrl, v) : v;
}

export const jsp = { pdfh, pdfa, pd, pjfh, pjfa, pj };
export const jp = { pdfh, pdfa, pd, pjfh, pjfa, pj };
export { cheerio, JSONPath };
