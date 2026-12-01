/**
 * drpy 适配器运行时 —— 把转译后的声明式规则跑起来
 *
 * 关键点：Cloudflare Workers 只能异步，本运行时全程异步，
 *        不依赖 drpy2 引擎的同步 HTTP 桥（syncReq）。
 *
 * 对齐引擎行为（lib_drpy2.min.js searchParse）：
 *   url = searchUrl.replaceAll('**', wd)
 *   分页：[...] 形式 → 第 1 页取 [] 内内容，>1 页取 [] 前内容
 *   fypage → 页码；fypage 出现在 (…) 内 → 先求值再替换
 *   搜索字段按 ';' 切 5 段；段内 '&&' 是父子链
 *   链接段 'a+b' → 多线路，用 '$' 连接
 */
import { pdfh, pdfa, pd, pjfh, pjfa, joinUrl } from './selector.mjs';

/** UA：与 drpy2 引擎一致 */
export const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/95.0.4638.54 Safari/537.36';
export const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36';

const UA_BY_TOKEN = {
  PC_UA,
  MOBILE_UA,
  UC_UA: 'Mozilla/5.0 (Linux; U; Android 9; zh-CN; MI 9 Build/QKQ1.190828.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/57.0.2987.108 UCBrowser/12.5.5.1035 Mobile Safari/537.36',
  IOS_UA: 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1',
  UA: 'Mozilla/5.0',
};

/** 解析 headers 里的 "User-Agent": "MOBILE_UA" 之类的 token */
export function resolveHeaders(headers) {
  const out = { 'User-Agent': PC_UA };
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== 'string') continue;
    if (/^[\w_]+_UA$/.test(v) && UA_BY_TOKEN[v]) out[k] = UA_BY_TOKEN[v];
    else out[k] = v;
  }
  return out;
}

/**
 * 构造搜索 URL（对齐引擎 searchParse）
 */
export function buildSearchUrl(adapter, wd, pg = 1) {
  let url = String(adapter.searchUrl || '').replaceAll('**', wd);

  // [ ... ] 分页形式
  if (url.includes('[') && url.includes(']') && !url.includes('#')) {
    if (pg === 1) url = url.split('[')[1].split(']')[0];
    else url = url.split('[')[0];
  }

  // fypage → 页码
  if (/fypage/.test(url)) {
    if (url.includes('(') && url.includes(')')) {
      const m = url.match(/.*?\((.*)\)/);
      if (m) {
        const urlRep = m[1];
        let cntPage = urlRep.replaceAll('fypage', String(pg));
        let cntPg = cntPage;
        try {
          // eslint-disable-next-line no-new-func
          cntPg = String(new Function(`return (${cntPage})`)());
        } catch (e) {
          cntPg = cntPage;
        }
        url = url.replaceAll(urlRep, cntPg).replaceAll('(', '').replaceAll(')', '');
      }
    } else {
      url = url.replaceAll('fypage', String(pg));
    }
  }
  return url;
}

/**
 * 抓取 HTML（异步，带超时）
 */
export async function fetchHtml(url, { headers, timeout = 8000, encoding } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: headers || { 'User-Agent': PC_UA },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    if (encoding && encoding.toLowerCase() !== 'utf-8') {
      try {
        return new TextDecoder(encoding.toLowerCase()).decode(buf);
      } catch (e) {
        return new TextDecoder().decode(buf);
      }
    }
    return new TextDecoder('utf-8').decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从规则字段取 ';' 分段的第 i 段（带 '*' → 一级 回退）
 */
function pickSegment(field, fallback, i) {
  const v = String(field == null ? '' : field).trim();
  if (!v || v === '*') {
    const f = String(fallback == null ? '' : fallback).trim();
    if (!f) return '';
    const parts = f.split(';');
    return (parts[i] || '').trim();
  }
  return v;
}

/**
 * 执行一次 drpy 搜索
 *
 * @param {object} adapter  转译后的适配器
 * @param {string} wd       关键词
 * @param {object} opts     { page, timeout, fetchImpl }
 * @returns {Promise<{ok:boolean, list:Array, ms:number, url:string, error?:string}>}
 */
export async function drpySearch(adapter, wd, opts = {}) {
  const t0 = Date.now();
  const pg = opts.page || 1;
  const timeout = opts.timeout || adapter.timeout || 8000;

  try {
    const url = joinUrl(adapter.host, buildSearchUrl(adapter, wd, pg));
    const headers = resolveHeaders(adapter.headers);
    const html = await fetchHtml(url, { headers, timeout, encoding: adapter.encoding });

    const spec = adapter.search;
    const list = [];

    if (spec.mode === 'json') {
      let data;
      try {
        data = JSON.parse(html);
      } catch (e) {
        throw new Error(`JSON 解析失败: ${String(html).slice(0, 80)}`);
      }
      const items = pjfa(data, spec.list) || [];
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const title = pjfh(it, spec.title);
        if (!title) continue;
        const links = spec.link
          ? spec.link.split('+').map((p) => pjfh(it, p)).filter(Boolean)
          : [];
        list.push({
          vod_name: title.replace(/[\n\t]/g, '').trim(),
          vod_pic: spec.pic ? pjfh(it, spec.pic) : '',
          vod_remarks: spec.remark ? pjfh(it, spec.remark).replace(/[\n\t]/g, '').trim() : '',
          vod_id: links.join('$'),
        });
      }
    } else {
      const seg = (i) => pickSegment(spec[`p${i}`], spec.yiji, i);
      const listSel = spec.list;
      const titleSel = spec.title;
      const picSel = spec.pic;
      const remarkSel = spec.remark;
      const linkSel = spec.link;

      const items = pdfa(html, listSel);
      for (const it of items) {
        const title = pdfh(it, titleSel);
        if (!title) continue;
        const links = linkSel
          ? linkSel.split('+').map((p) => pd(it, p, url)).filter(Boolean)
          : [];
        list.push({
          vod_name: title.replace(/[\n\t]/g, '').trim(),
          vod_pic: picSel ? pd(it, picSel, url) : '',
          vod_remarks: remarkSel ? pdfh(it, remarkSel).replace(/[\n\t]/g, '').trim() : '',
          vod_id: links.join('$'),
        });
      }
    }

    return { ok: true, list, ms: Date.now() - t0, url };
  } catch (e) {
    return {
      ok: false,
      list: [],
      ms: Date.now() - t0,
      url: '',
      error: e && e.message ? e.message : String(e),
    };
  }
}
