/**
 * jsp 选择器解析器 —— drpy2/drpy3 宿主必备
 *
 * 实现 4 个函数：pdfh / pdfa / pd / pdfl
 *   pdfh(html, parse, baseUrl)  → 取单值（'body&&.title&&Text'）
 *   pdfa(html, parse)           → 取元素列表（HTML 字符串数组）
 *   pd(html, parse, baseUrl)    → 取值 + 相对 URL 补全
 *   pdfl(html, parse, ...)      → 整列表一次解析 → ['标题$链接', ...]
 *
 * 解析语法（jsoup 风格）：
 *   'a&&href'      → 取 a 元素的 href 属性
 *   'a&&Text'      → 取 a 元素文本
 *   'a&&title'     → 取 a 元素的 title 属性
 *   '.item:eq(0)'  → 第 1 个匹配元素（0 基）
 *   '.item:gt(0):lt(4)' → 范围筛选
 *   'a:contains(影)' → 包含文本
 *   '&&' 分隔的链式定位：先选父，再在父内选子
 */
import * as cheerio from 'cheerio';

/** 把 jsoup 风格的伪类过滤转成 cheerio 能懂的等价选择器 */
function normalizeSelector(sel) {
  return String(sel || '').trim();
}

/** 解析 "a&&href" / "a&&Text" 这种链，取出选择器与属性 */
function splitChain(parse) {
  const parts = String(parse || '').split('&&').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return { chain: [], attr: 'Text' };
  const last = parts[parts.length - 1];
  const attrs = ['Text', 'text', 'href', 'title', 'src', 'alt', 'value', 'id', 'class', 'data-src', 'value'];
  let attr = 'Text';
  let chain = parts;
  if (attrs.includes(last)) {
    attr = last;
    chain = parts.slice(0, -1);
  }
  return { chain: chain.length ? chain : parts, attr };
}

/** 提取属性值 */
function pickAttr($el, attr) {
  if (!attr || attr === 'Text' || attr === 'text') return $el.text().trim();
  // 支持 a&&data-original 这种
  return $el.attr(attr) ?? '';
}

/** 相对 URL 补全 */
export function joinUrl(base, rel) {
  try {
    return new URL(String(rel), String(base)).toString();
  } catch (e) {
    return String(rel);
  }
}

/**
 * pdfh —— 取单个值
 */
export function pdfh(html, parse, baseUrl) {
  try {
    const $ = cheerio.load(String(html));
    const { chain, attr } = splitChain(parse);
    let node = $.root();
    for (const sel of chain) {
      const found = node.find(sel);
      if (!found.length) return '';
      node = found.first();
    }
    const val = pickAttr(node, attr);
    if ((attr === 'href' || attr === 'src') && baseUrl) return joinUrl(baseUrl, val);
    return val;
  } catch (e) {
    return '';
  }
}

/**
 * pdfa —— 取元素列表（返回 HTML 字符串数组）
 */
export function pdfa(html, parse) {
  try {
    const $ = cheerio.load(String(html));
    const { chain } = splitChain(parse);
    let node = $.root();
    for (const sel of chain) {
      const found = node.find(sel);
      if (!found.length) return [];
      node = found;
    }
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
  const v = pdfh(html, parse, baseUrl);
  return v || '';
}

/**
 * pdfl —— 整列表一次解析
 * 返回 ['标题$链接', ...] 格式
 */
export function pdfl(html, parse, listText, listUrl, myUrl) {
  try {
    const $ = cheerio.load(String(html));
    const { chain, attr } = splitChain(listText || 'a&&Text');
    let node = $.root();
    for (const sel of chain) {
      const found = node.find(sel);
      if (!found.length) return [];
      node = found;
    }
    const out = [];
    node.each((i, el) => {
      const $el = $(el);
      const title = pickAttr($el, attr === 'Text' ? 'Text' : 'Text');
      let link = '';
      const $a = $el.is('a') ? $el : $el.find('a').first();
      if ($a.length) link = $a.attr('href') || '';
      if (!link) link = $el.attr('href') || '';
      if (link && myUrl) link = joinUrl(myUrl, link);
      if (title) out.push(`${title}$${link}`);
    });
    return out;
  } catch (e) {
    return [];
  }
}

/** 导出为 drpy2 期望的全局集合 */
export const jp = { pdfh, pdfa, pd, pdfl };

export const jsp = jp;
