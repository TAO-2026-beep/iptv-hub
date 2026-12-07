/**
 * drpy2 声明式规则 → 自持异步适配器（转译器）
 *
 * 背景：
 *   drpy2 引擎是同步语义（load2x 强制 syncReq），Cloudflare Workers 只能异步。
 *   → 只有「纯声明式规则」能自动转译成原生 async 适配器。
 *
 * 本文件把明文站点脚本转成一份 JSON 描述（IR）：
 *   { id, title, host, searchUrl, search: {...}, detail: {...}, kind }
 *
 * 转译规则（严格对齐 drpy2 引擎源码 lib_drpy2.min.js）：
 *   - 搜索字段按 ';' 切 5 段：列表 / 标题 / 图片 / 备注 / 链接
 *   - 段内 '&&' 是链式父子定位，末段是取值器（Text / Html / 属性名）
 *   - 'json:' 前缀走 JSONPath；'js:' 前缀是代码片段 → 不可自动转译
 *   - 搜索为 '*' 时回退用 rule.一级
 *   - 每段可为 '*'，回退到 rule.一级 的对应段（getPP）
 *
 * 输出是纯数据，不含任何可执行代码 → Worker 侧零求值风险。
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evalRuleFile, mubanToPlain, listScripts } from './rule-eval.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, '..', '_assets');

/**
 * 内置 muban 模板库（来自 drpy-core-lite.min.js，已导出为 JSON）
 * 12 个模板：mx / mxpro / mxone5 / 首图 / 首图2 / 默认 / vfed / 海螺3 / 海螺2 / 短视 / 短视2 / 采集1
 */
let CORE_MUBAN = null;
function coreMuban() {
  if (CORE_MUBAN === null) {
    const p = path.join(ASSETS, '_muban.json');
    try {
      CORE_MUBAN = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      CORE_MUBAN = {};
    }
  }
  return CORE_MUBAN;
}

/** 解析标签前缀 */
function parseTag(p0) {
  const raw = String(p0 || '').trim();
  if (raw.startsWith('json:')) return { tag: 'json', body: raw.slice(5) };
  if (raw.startsWith('jsp:')) return { tag: 'jsp', body: raw.slice(4) };
  if (raw.startsWith('jq:')) return { tag: 'jq', body: raw.slice(3) };
  return { tag: 'jsp', body: raw };
}

/** 搜索字段是否可自动转译 */
function isDeclarative(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  if (s.startsWith('js:')) return false;          // 代码片段
  if (/\$\{/.test(s)) return false;                  // 模板变量
  return true;
}

/** 把 5 段搜索定义规整成结构化描述 */
function compileSearch(field, yiji) {
  if (!isDeclarative(field)) return null;
  const s = field.trim();
  const { tag, body } = parseTag(s);

  // JSON 模式：字段是 JSONPath 列表（不是 ';' 分段）
  if (tag === 'json') {
    // json 模式的 5 段是 ';' 分隔的 jsonpath，取值器在每段内部
    const parts = s.slice(5).split(';');
    if (parts.length < 5) {
      // 允许不足 5 段（补空）
      while (parts.length < 5) parts.push('');
    }
    return {
      mode: 'json',
      list: parts[0].trim(),
      title: parts[1].trim(),
      pic: parts[2].trim(),
      remark: parts[3].trim(),
      link: parts[4].trim(),
      raw: s,
    };
  }

  // HTML 模式：';' 分 5 段
  const parts = s.split(';');
  if (parts.length < 5) return null;
  const seg = (i) => {
    const v = parts[i].trim();
    if (v === '*') {
      // getPP 回退：取 rule.一级 的第 i 段
      if (yiji && yiji.length > i) return yiji[i].trim();
      return '';
    }
    return v;
  };
  const list = seg(0);
  if (!list || list === '*') return null;
  if (list.startsWith('js:')) return null;

  return {
    mode: 'html',
    list,
    title: seg(1),
    pic: seg(2),
    remark: seg(3),
    link: seg(4),
    raw: s,
  };
}

/** 链接段支持 'a+b' 多线路 */
function compileLink(link) {
  if (!link) return [];
  return link.split('+').map((s) => s.trim()).filter(Boolean);
}

/** 从 rule 里取 '一级'，规整成数组 */
function splitYiJi(rule) {
  const v = rule && rule['一级'];
  if (typeof v !== 'string' || !v.trim()) return null;
  if (v.trim().startsWith('js:')) return null;
  return v.split(';');
}

/**
 * 从 rule 里取 '二级'（用于详情页）
 *
 * 引擎的二级字段语义（lib_drpy2.min.js detailParse）：
 *   title      → ';' 分段：片名;类型;年份;地区;主演;导演
 *   img        → 图片选择器
 *   desc       → ';' 分段
 *   content    → 简介
 *   tabs       → 线路标签选择器（';' 后半段是每线路的标题覆盖选择器）
 *   tab_text   → 线路标题取值器
 *   lists      → 选集列表选择器，'#id' 会被替换成线路序号、'#idv' 替换成线路名
 *   list_text  → 选集标题取值器（默认 'a&&Text'）
 *   list_url   → 选集链接取值器（默认 'a&&href'）
 *
 * 含 js: 片段的字段不可自动转译 → 整个详情置空（该源只做搜索）
 */
/**
 * 详情规则编译
 *
 * 三种形态：
 *   1. 二级 = '*'         → 嗅探模式（只有链接，没有解析规则）
 *   2. 二级 = 对象        → 声明式（title/img/desc/... + lists/list_text/list_url）
 *   3. 二级 = js: 片段    → 【重放模式】
 *
 * ── 重放模式（新增）──
 * 声明式转译无法覆盖「js: 代码片段」形态的二级规则，实测 23/92 个源属此类，
 * 其中包含搜索命中主力（360影视-官、奇珍异兽-官）—— 没有它们详情就不可用。
 *
 * 这些片段的运行模式高度一致：
 *   1. fetch/请求详情页或 API
 *   2. JSON.parse / 解析 HTML
 *   3. 把字段映射成 VOD 对象 + 播放列表
 *
 * 于是可以「重放」：
 *   运行期先【异步】把片段要用的 URL 全部抓下来，
 *   再把片段放进沙箱执行，其中的 request()/fetch() 改为从预取池取数。
 *
 * 于是这里保留 js 片段源码 + URL 模板，由运行期的 drpy-layer 决定怎么执行。
 */
function compileDetail(rule) {
  const d = rule && rule['二级'];
  // 二级 = '*' → 没有二级解析，只有链接直接嗅探播放
  if (d === '*') return { sniff: true };
  if (!d) return null;

  // ── 形态 3：整个二级是 js: 片段 ──
  if (typeof d === 'string') {
    const t = d.trim();
    if (t.startsWith('js:')) {
      return { replay: t.slice(3).trim() };
    }
    return null;
  }

  if (typeof d !== 'object') return null;

  // ── 形态 3b：字段级 js 片段（title/img/... 里混了 js:）──
  const jsFields = [];
  for (const k of ['title', 'img', 'desc', 'content', 'tabs', 'tab_text', 'lists', 'list_text', 'list_url']) {
    const v = d[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (v.trim().startsWith('js:')) {
      jsFields.push({ field: k, code: v.trim().slice(3).trim() });
      continue;
    }
  }
  if (jsFields.length) {
    // 整个二级被包成 js 片段的，走重放；字段级片段暂不支持（数量少）
    const whole = Object.values(d).find((v) => typeof v === 'string' && v.trim().startsWith('js:'));
    if (whole) return { replay: whole.trim().slice(3).trim() };
  }

  // ── 形态 2：声明式 ──
  const out = {};
  for (const k of ['title', 'img', 'desc', 'content', 'tabs', 'tab_text', 'lists', 'list_text', 'list_url']) {
    const v = d[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (v.trim().startsWith('js:')) continue;   // 代码片段 → 跳过
    out[k] = v.trim();
  }
  // 列表是详情页的核心：没有 lists 就没有可播放地址
  if (!out.lists) return null;
  if (!out.list_text) out.list_text = 'a&&Text';
  if (!out.list_url) out.list_url = 'a&&href';
  return Object.keys(out).length ? out : null;
}

/** 清洗名称 */
function cleanName(s) {
  return String(s || '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 生成唯一 id */
function slug(title, host, used) {
  let base = cleanName(title)
    .replace(/[^0-9A-Za-z\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18);
  if (!base) {
    try {
      base = new URL(host).hostname.replace(/[^0-9A-Za-z.]+/g, '-').slice(0, 18);
    } catch (e) {
      base = 'src';
    }
  }
  let id = base || 'src';
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

/** 是否是明显不适合的源（网盘/磁力/资源站等） */
function isExcluded(rule, title, host) {
  const t = `${title} ${host} ${rule?.url || ''}`;
  return /pan\.|t\.me|github|aliyundrive|baidu|weiyun|magnet|torrent|磁力|网盘|资源/i.test(t);
}

/**
 * 复刻 drpy2 init() 的模板继承：
 *   1. muban = core-lite 内置模板库 + 脚本内 muban.xxx 覆盖（脚本赋值优先）
 *   2. rule = Object.assign(muban[rule.模板], rule)  ← 模板作底、脚本字段覆盖
 *      （浅合并：二级 等对象字段整体替换，不做深合并）
 */
function applyMuban(rule, scriptMuban) {
  const muban = { ...coreMuban() };
  const local = mubanToPlain(scriptMuban) || {};
  for (const k of Object.keys(local)) {
    // 脚本内 muban.<name> 覆盖同名模板（整体替换，与 Object.assign 一致）
    muban[k] = local[k];
  }
  const tplName = typeof rule['模板'] === 'string' ? rule['模板'] : null;
  if (!tplName || !Object.prototype.hasOwnProperty.call(muban, tplName)) {
    return { rule, usedTemplate: null };
  }
  const merged = Object.assign({}, muban[tplName], rule);
  return { rule: merged, usedTemplate: tplName };
}

/**
 * 主转译入口
 * @returns {{adapters:Array, stats:Object}}
 */
export function transpileAll(assetsDir = ASSETS) {
  const files = listScripts(assetsDir).filter((f) => f.file.startsWith('js_') && f.file.endsWith('.js'));
  const adapters = [];
  const stats = {
    total: files.length,
    evalFail: 0,
    excluded: 0,
    noHost: 0,
    noSearch: 0,
    jsFragment: 0,
    jsReplay: 0,          // 搜索段为 js: 片段、走重放模式的源
    jsonMode: 0,
    htmlMode: 0,
    withDetail: 0,
    fromTemplate: 0,
  };
  const used = new Set();

  for (const f of files) {
    const { rule: rawRule, muban, error } = evalRuleFile(f.full);
    if (error || !rawRule) {
      stats.evalFail++;
      continue;
    }

    // 模板继承（对齐引擎 init）
    const { rule, usedTemplate } = applyMuban(rawRule, muban);

    const title = rule.title || f.file.replace(/^js_js_/, '').replace(/\.js$/, '');
    const host = rule.host || '';
    if (!host) {
      stats.noHost++;
      continue;
    }
    if (isExcluded(rule, title, host)) {
      stats.excluded++;
      continue;
    }

    const yiji = splitYiJi(rule);
    // 搜索字段为 '*' 时回退用 rule.一级
    const searchField = rule['搜索'];
    const effSearch = (typeof searchField === 'string' && searchField.trim() && searchField.trim() !== '*')
      ? searchField
      : (yiji ? yiji.join(';') : null);
    if (!effSearch) {
      stats.noSearch++;
      continue;
    }

    // ── 搜索段是 js: 代码片段 → 重放模式（不再丢弃）──
    //
    // 实测 44/176 个源（25%）的搜索列表段是 js: 片段，此前全部被丢弃
    // → 搜索广度少四分之一，这是最大的单一缺口。
    //
    // 这些片段形态高度一致：
    //   1. request(input) / fetch('https://...') 拿数据
    //   2. pdfh/pdfa/pd 解析，或 JSON.parse
    //   3. d.push({title, desc, ...}) 收集结果
    //
    // 与详情层的重放完全同构 → 复用同一套沙箱（drpy-replay.mjs），
    // 片段业务逻辑 100% 保持原样，只替换「怎么拿数据」。
    if (!isDeclarative(effSearch)) {
      const t = String(effSearch).trim();
      if (!t.startsWith('js:')) {
        stats.jsFragment++;
        continue;
      }
      const code = t.slice(3).trim();
      if (!code) {
        stats.jsFragment++;
        continue;
      }
      stats.jsReplay++;
      const detail = compileDetail(rule);
      if (detail) stats.withDetail++;
      if (usedTemplate) stats.fromTemplate++;
      const id = slug(rule.title || title, host, used);
      adapters.push({
        id,
        title: cleanName(rule.title || title),
        host: String(host).replace(/\/+$/, ''),
        searchUrl: String(rule.searchUrl || '').trim(),
        search: { mode: 'replay', code, list: '', title: '', pic: '', remark: '', link: '', raw: t },
        links: [],
        detailUrl: String(rule.detailUrl || '').trim(),
        detail,
        timeout: Number(rule.timeout) > 0 ? Number(rule.timeout) : 8000,
        encoding: rule['搜索编码'] || rule.encoding || '',
        source: 'drpy2',
        file: f.rel,
      });
      continue;
    }

    const compiled = compileSearch(effSearch, yiji);
    if (!compiled) {
      stats.jsFragment++;
      continue;
    }
    if (compiled.mode === 'json') stats.jsonMode++;
    else stats.htmlMode++;

    const detail = compileDetail(rule);
    if (detail) stats.withDetail++;
    if (usedTemplate) stats.fromTemplate++;

    const id = slug(rule.title || title, host, used);

    adapters.push({
      id,
      title: cleanName(rule.title || title),
      host: String(host).replace(/\/+$/, ''),
      searchUrl: String(rule.searchUrl || '').trim(),
      search: compiled,
      links: compileLink(compiled.link),
      detailUrl: String(rule.detailUrl || '').trim(),
      detail,
      timeout: Number(rule.timeout) > 0 ? Number(rule.timeout) : 8000,
      encoding: rule['搜索编码'] || rule.encoding || '',
      source: 'drpy2',
      file: f.rel,
    });
  }

  return { adapters, stats };
}
