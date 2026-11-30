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
  totalBudget: 3000,
  // 单源超时上限（毫秒），实际取 min(该值, 剩余预算)
  sourceTimeout: 4500,
  // 慢源降级：源自身声明的 timeout 优先，避免慢源拖满全局预算
  slowSourceTimeout: 3000,
  // 快源优先：响应快的源给更长超时（它值得等）
  fastSourceTimeout: 6000,
  // 搜索结果缓存时长（秒）
  searchCacheTTL: 600,
  // 分类/首页缓存时长（秒）
  listCacheTTL: 1800,
  // 单次搜索每个源最多取多少条
  perSourceLimit: 50,
  // 健康门控：连续失败多少次判定失效并降权
  failThreshold: 3,
  // 失效源冷却时长（毫秒），期间不再尝试
  downCooldown: 30 * 60 * 1000,
  // 半开探测：冷却结束后允许一次试探性请求（stale-while-revalidate）
  halfOpenProbes: 1,
  // 质量分下限：低于此分的源不参与搜索（避免拖慢 + 拉低结果质量）
  minQualityScore: 20,
  // 搜索结果质量阈值：命中小于该条数的源，本次直接跳过
  minSearchHits: 1,
  // 单源搜索最多取多少条（防止某源刷屏挤掉其它源）
  perSourceCap: 25,
  // 硬上限：任何情况下总结果不超过
  maxResults: 200,
  noiseWords: ['国语', '粤语', '国', '高清', '超清', '蓝光', '完整版', '未删减', 'BD', 'HD', '4K'],
};

const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

/** 源池：候选全集（enabled 标记由巡检或健康门控控制） */
const DEFAULT_SOURCES = [
  { id: 'bdzy', name: '百度资源', url: 'https://api.apibdzy.com/api.php/provide/vod/', enabled: true },
  { id: '360zy', name: '360资源', url: 'https://360zy.com/api.php/provide/vod/from/360zy/', enabled: true },
  { id: 'mdzy', name: '魔都资源', url: 'https://www.mdzyapi.com/api.php/provide/vod/from/modum3u8/', enabled: true },
];

const SOURCES_JSON_BUNDLE = "[{\"id\": \"155api\", \"name\": \"155\", \"url\": \"https://155api.com/api.php/provide/vod/\", \"enabled\": true, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 12, \"classes\": 24, \"total\": 194793, \"searchHits\": 20, \"ms\": 2281, \"searchMs\": 3403, \"error\": \"\"}, {\"id\": \"www\", \"name\": \"精品下\", \"url\": \"http://www.jingpinx.com/api.php/provide/vod/\", \"enabled\": true, \"searchable\": 1, \"quickSearch\": 1, \"timeout\": 6, \"classes\": 29, \"total\": 69557, \"searchHits\": 1, \"ms\": 705, \"searchMs\": 1061, \"error\": \"\"}, {\"id\": \"ffzy\", \"name\": \"非凡2\", \"url\": \"https://ffzy.tv/api.php/provide/vod/\", \"enabled\": true, \"searchable\": 1, \"quickSearch\": 1, \"timeout\": 6, \"classes\": 31, \"total\": 99360, \"searchHits\": 1, \"ms\": 956, \"searchMs\": 1387, \"error\": \"\"}, {\"id\": \"leshiapi\", \"name\": \"乐视\", \"url\": \"https://leshiapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 26, \"searchMs\": 0, \"error\": \"URLError: <urlopen error [Errno 11001] getaddrinfo failed>\"}, {\"id\": \"api\", \"name\": \"快帆采集\", \"url\": \"https://api.kuaifan.tv/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 98, \"searchMs\": 0, \"error\": \"URLError: <urlopen error [Errno 11001] getaddrinfo failed>\"}, {\"id\": \"lbapiby\", \"name\": \"AIvin\", \"url\": \"http://lbapiby.com/api.php/provide/vod/at/xml/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 140, \"searchMs\": 0, \"error\": \"HTTP 502\"}, {\"id\": \"haiwaikan\", \"name\": \"海外看采集\", \"url\": \"https://haiwaikan.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 372, \"searchMs\": 0, \"error\": \"URLError: <urlopen error [WinError 10054] 远程主机强迫关闭了一个现有的连接。>\"}, {\"id\": \"zy\", \"name\": \"影视  金蝉\", \"url\": \"https://zy.jinchancaiji.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 617, \"searchMs\": 0, \"error\": \"URLError: <urlopen error [SSL: TLSV1_ALERT_INTERNAL_ERROR] tlsv1 alert\"}, {\"id\": \"apiyutu\", \"name\": \"玉兔资源\", \"url\": \"https://apiyutu.com/api.php/provide/vod/at/xml/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 757, \"searchMs\": 0, \"error\": \"non-JSON\"}, {\"id\": \"wolongzyw\", \"name\": \"影视  卧龙资源\", \"url\": \"https://wolongzyw.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 762, \"searchMs\": 0, \"error\": \"non-JSON\"}, {\"id\": \"fhapi9\", \"name\": \"废柴\", \"url\": \"http://fhapi9.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 32, \"total\": 239945, \"searchHits\": 0, \"ms\": 798, \"searchMs\": 1237, \"error\": \"\"}, {\"id\": \"jkunzyapi\", \"name\": \"jkun\", \"url\": \"https://jkunzyapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 1235, \"searchMs\": 0, \"error\": \"URLError: <urlopen error [WinError 10054] 远程主机强迫关闭了一个现有的连接。>\"}, {\"id\": \"jszyapi\", \"name\": \"影视  极速\", \"url\": \"https://jszyapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 11, \"classes\": 48, \"total\": 118052, \"searchHits\": 0, \"ms\": 1305, \"searchMs\": 3245, \"error\": \"HTTP 403\"}, {\"id\": \"vnzyz\", \"name\": \"越南\", \"url\": \"https://vnzyz.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 6, \"classes\": 21, \"total\": 13101, \"searchHits\": 0, \"ms\": 1368, \"searchMs\": 602, \"error\": \"\"}, {\"id\": \"vs\", \"name\": \"影视  小绵阳\", \"url\": \"https://vs.okcdn100.top/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 10, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 2858, \"searchMs\": 0, \"error\": \"HTTP 404\"}, {\"id\": \"api2\", \"name\": \"百度采集\", \"url\": \"https://api.apibdzy.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 54, \"total\": 49879, \"searchHits\": 0, \"ms\": 4253, \"searchMs\": 12317, \"error\": \"URLError: <urlopen error _ssl.c:1015: The handshake operation timed ou\"}, {\"id\": \"tyyszy\", \"name\": \"影视  天涯\", \"url\": \"http://tyyszy.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 14852, \"searchMs\": 0, \"error\": \"TimeoutError: timed out\"}, {\"id\": \"slapibf\", \"name\": \"森林\", \"url\": \"https://slapibf.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 16359, \"searchMs\": 0, \"error\": \"TimeoutError: The read operation timed out\"}, {\"id\": \"api3\", \"name\": \"滴滴\", \"url\": \"https://api.ddapi.cc/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 17568, \"searchMs\": 0, \"error\": \"TimeoutError: The read operation timed out\"}, {\"id\": \"caiji\", \"name\": \"影视  电影天堂\", \"url\": \"http://caiji.dyttzyapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24020, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}, {\"id\": \"api4\", \"name\": \"影视  尤酷\", \"url\": \"https://api.ukuapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24031, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}, {\"id\": \"suoniapi\", \"name\": \"索尼采集\", \"url\": \"https://suoniapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24033, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}, {\"id\": \"bfzyapi\", \"name\": \"暴風采集\", \"url\": \"https://bfzyapi.com/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24034, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}, {\"id\": \"madouse\", \"name\": \"魔法\", \"url\": \"http://madouse.la/api.php/provide/vod/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24035, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}, {\"id\": \"cj\", \"name\": \"量子采集\", \"url\": \"https://cj.lziapi.com/api.php/provide/vod/at/xml/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24036, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}, {\"id\": \"cj2\", \"name\": \"非凡采集\", \"url\": \"http://cj.ffzyapi.com/api.php/provide/vod/at/xml/\", \"enabled\": false, \"searchable\": 1, \"quickSearch\": 0, \"timeout\": 20, \"classes\": 0, \"total\": 0, \"searchHits\": 0, \"ms\": 24066, \"searchMs\": 0, \"error\": \"URLError: <urlopen error timed out>\"}]";
let SOURCES = DEFAULT_SOURCES;

/** 运行时判定为成人站的源（分类表确认后拉黑，整源排除） */
const adultSources = new Set();

/**
 * 载入源池：优先 env.SOURCES_JSON，其次打包进来的 sources.json
 * 源池条目带巡检统计（hits/total/ms），用于质量评分
 */
async function loadSources(env) {
  if (env && env.SOURCES_JSON) {
    try {
      const parsed = JSON.parse(env.SOURCES_JSON);
      if (Array.isArray(parsed) && parsed.length) {
        SOURCES = parsed;
        return;
      }
    } catch (e) { /* 用默认 */ }
  }
  try {
    if (typeof SOURCES_JSON_BUNDLE !== 'undefined' && SOURCES_JSON_BUNDLE) {
      const parsed = JSON.parse(SOURCES_JSON_BUNDLE);
      if (Array.isArray(parsed) && parsed.length) {
        SOURCES = parsed;
        return;
      }
    }
  } catch (e) { /* 用默认 */ }
}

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

/** 内容过滤词库：拦截成人/软色情条目 */
const BLOCK_WORDS = ["HEYZO", "carib", "1PON", "10MUSUME", "PACOPACOMAMA", "KIN8", "S-Cute", "LUXU", "MIDE", "MIMI", "SISYPHER", "AVOP", "porn", "sex tape", "erotic", "nude", "hentai", "blowjob", "creampie", "anal", "dildo", "camgirl", "偷拍", "自慰", "淫", "乱伦", "调教", "强制", "无码", "福利姬", "约炮", "性爱", "做爱", "性交", "裸聊", "情色", "三级片", "成人视频", "情欲", "痴女", "御姐", "女优", "磁力猫"];
const BLOCK_CLASS_WORDS = ["偷拍自拍", "成人", "情色", "福利"];
function isBlocked(item) {
  const t = String((item && item.vod_name) || "");
  if (!t) return false;
  for (const w of BLOCK_WORDS) if (t.indexOf(w) !== -1) return true;
  const low = t.toLowerCase();
  for (const w of BLOCK_WORDS) if (w.length > 3 && low.indexOf(w.toLowerCase()) !== -1) return true;
  return false;
}
function isBlockedClass(name) {
  const t = String(name || "");
  for (const w of BLOCK_CLASS_WORDS) if (t.indexOf(w) !== -1) return true;
  return classifyQuality(t) === "adult";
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
      if (isBlocked(item)) continue;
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
      if (isBlockedClass(c.type_name)) continue;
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
      if (isBlockedClass(c.type_name)) continue;
      const name = String(c.type_name).trim();
      const target = merged.find((m) => m.type_name === name);
      if (target) target.srcMap[srcId] = c.type_id;
    }
  });
  return merged;
}

// ─────────────────────────── 源访问层 ───────────────────────────

/**
 * 源质量评分（0~100）
 * 组成：接口活着(30) + 搜索能出结果(40) + 响应快(20) + 条目库大(10)
 * 数据来源：sources.json 里巡检写入的历史统计 + 运行时健康状态
 * 作用：低分源自动退出搜索队列，不拖慢响应、不拉低结果质量
 */
function qualityScore(src) {
  const st = sourceState(src.id);
  const hist = src.hits || 0;
  const total = src.total || 0;
  const ms = src.ms || 0;

  let score = 0;
  // 运行时活着
  if (st.fails === 0 && (st.lastOk || 0) > 0) score += 30;
  else if (st.fails === 0) score += 20;
  // 搜索有产出
  if (hist >= 10) score += 40;
  else if (hist >= 3) score += 30;
  else if (hist >= 1) score += 20;
  else if (hist >= 0) score += 5;
  // 响应速度
  const eff = ms || st.avgMs || 0;
  if (eff && eff < 1500) score += 20;
  else if (eff && eff < 3000) score += 14;
  else if (eff && eff < 6000) score += 8;
  // 内容体量
  if (total > 100000) score += 10;
  else if (total > 30000) score += 7;
  else if (total > 0) score += 4;
  return score;
}

/**
 * 源级成人判定
 * 一个源如果分类表里成人分类占比过高，就整体判定为成人站，整源排除。
 * 这比逐条过滤更彻底 —— 成人站的正片条目质量也不可信。
 */
function sourceIsAdult(classes) {
  const list = Array.isArray(classes) ? classes : [];
  if (!list.length) return false;
  const names = list.map((c) => String((c && c.type_name) || ""));
  let adult = 0;
  for (const n of names) if (isBlockedClass(n)) adult += 1;
  // 成人分类占比超过 1/4，或前 6 个分类里出现 2 个以上成人类 → 判为成人站
  const head = names.slice(0, 6);
  let headAdult = 0;
  for (const n of head) if (isBlockedClass(n)) headAdult += 1;
  return adult / list.length > 0.25 || headAdult >= 2;
}

/**
 * 成人分类名黑名单扩充（整类判定）
 * 前缀匹配，避免漏掉「无码专区」「麻豆传媒」「三级伦理」这类命名
 */
function classifyQuality(name) {
  const t = String(name || "");
  const adultHits = ["无码", "有码", "麻豆", "三级", "自拍", "制服诱惑",
    "萝莉", "熟女", "人妻", "主播", "AI换脸", "换脸", "偷拍", "福利",
    "成人", "情色", "色情", "淫", "媚", "诱惑", "丝袜", "御姐"];
  for (const w of adultHits) if (t.indexOf(w) !== -1) return "adult";
  const good = ["电影", "电视剧", "综艺", "动漫", "纪录片", "电影天堂", "伦理片"];
  for (const w of good) if (t.indexOf(w) !== -1) return "main";
  return "unknown";
}

/** 源按质量分排序，高分优先（快且稳的源先返回） */
function rankSources(list) {
  return [...list].sort((a, b) => qualityScore(b) - qualityScore(a));
}

function sourceState(id) {
  if (!healthState.has(id)) healthState.set(id, { fails: 0, downUntil: 0, avgMs: 0, lastOk: 0, lastFail: 0, halfOpen: false });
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
    st.lastOk = Date.now();
    st.avgMs = st.avgMs ? Math.round(st.avgMs * 0.7 + ms * 0.3) : ms;
  } else {
    st.fails += 1;
    st.lastFail = Date.now();
    if (st.fails >= CONFIG.failThreshold) {
      st.downUntil = Date.now() + CONFIG.downCooldown;
      st.halfOpen = false;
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
        // 慢源压缩超时，快源给足时间 —— 让整体响应不被单个慢源拖死
        const declared = Number(s.timeout || 0);
        const perSource = declared > 0
          ? declared * 1000
          : (s.ms && s.ms > 3000 ? CONFIG.slowSourceTimeout : CONFIG.fastSourceTimeout);
        const data = await taskPerSource(s, Math.min(perSource, CONFIG.sourceTimeout, remain));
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
  if (!Array.isArray(d.class)) return [];
  return d.class.filter((c) => c && c.type_name && !isBlockedClass(c.type_name));
}

/** 首页数据：一次请求同时拿到分类表和该站首页推荐列表 */
async function fetchHome(src, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list`, timeout);
  return {
    classes: (Array.isArray(d.class) ? d.class : []).filter((c) => c && !isBlockedClass(c.type_name)),
    list: (Array.isArray(d.list) ? d.list : []).filter((x) => x && x.vod_name && !isBlocked(x)).slice(0, 30),
  };
}

async function fetchList(src, typeId, page, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list&t=${typeId}&pg=${page}`, timeout);
  if (!Array.isArray(d.list)) return [];
  return d.list.filter((x) => x && x.vod_name && !isBlocked(x));
}

async function fetchSearch(src, wd, timeout) {
  const d = await fetchWithTimeout(`${src.url}?wd=${encodeURIComponent(wd)}`, timeout);
  if (!Array.isArray(d.list)) return [];
  return d.list.filter((x) => x && x.vod_name && !isBlocked(x)).slice(0, CONFIG.perSourceCap);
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
      await loadSources(env);
      await loadAdultBlacklist();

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

/**
 * 当前可用源
 * 过滤四类：已禁用 / 冷却中 / 运行时拉黑的成人站 / 质量分过低
 * 全部被排除时回退到「仅排除成人站」的集合，保证不至于彻底无结果
 */
function activeSources() {
  const enabled = SOURCES.filter((s) => s.enabled !== false);
  const notAdult = enabled.filter((s) => !adultSources.has(s.id));
  const pool = notAdult.length ? notAdult : enabled;
  const up = pool.filter((s) => !isDown(s));
  const healthy = up.filter((s) => qualityScore(s) >= CONFIG.minQualityScore);
  return healthy.length ? healthy : (up.length ? up : pool);
}

/**
 * 检查源是否为成人站：拉取分类表判定
 * 结果写入 adultSources 并持久化到缓存（跨请求复用，避免重复拉取）
 */
async function screenAdultSource(src, timeout) {
  if (adultSources.has(src.id)) return true;
  try {
    const d = await fetchWithTimeout(`${src.url}?ac=list`, timeout);
    const classes = Array.isArray(d.class) ? d.class : [];
    if (sourceIsAdult(classes)) {
      adultSources.add(src.id);
      await cacheSet(`adult:${src.id}`, 1, 7 * 24 * 3600);
      await cacheSet("adult:list", { ids: [...adultSources] }, 7 * 24 * 3600);
      return true;
    }
    return false;
  } catch (e) {
    return false; // 探测失败不误杀
  }
}

/** 从缓存恢复已拉黑的成人站 */
async function loadAdultBlacklist() {
  if (adultSources.size) return;
  const cached = await cacheGet("adult:list");
  if (cached && Array.isArray(cached.ids)) {
    for (const id of cached.ids) adultSources.add(id);
  }
}

/**
 * 搜索主流程：两轮并发 + 多样性分配
 *
 * 第一轮：全部候选源并发搜（遵守全局 deadline）
 * 第二轮：对第一轮「超时或零命中」的源，用剩余预算再搜一次
 *          —— 这解决「某个源慢就整批拖死」和「源抖动导致偶发空结果」
 *
 * 多样性分配：合并后按源轮流取，每个源最多 perSourceCap 条
 *          —— 避免一个条目库巨大的源把所有好结果挤掉
 */
async function runSearch(sources, wd) {
  const deadline = Date.now() + CONFIG.totalBudget;
  const ranked = rankSources(sources);

  const first = await fanOut(ranked, (s, to) => fetchSearch(s, wd, to), deadline);

  // 第一轮零命中或失败的源 → 用剩余预算重试一次
  const needRetry = ranked.filter((s) => {
    const got = first.ok.find((o) => o.source.id === s.id);
    if (!got) return true;                                  // 失败
    return (got.data || []).length === 0;                    // 零命中
  });
  let second = { ok: [], failed: [] };
  const remain = deadline - Date.now();
  if (needRetry.length && remain > 400) {
    second = await fanOut(
      needRetry,
      (s, to) => fetchSearch(s, wd, to),
      Date.now() + Math.min(remain, 2500),
    );
  }

  const allOk = [...first.ok, ...second.ok];
  const merged = mergeResults(allOk.map((o) => o.data));
  const list = stampSource(diversify(merged, allOk), allOk);

  return {
    code: 1,
    msg: '数据列表',
    page: 1,
    pagecount: 1,
    limit: list.length,
    total: list.length,
    list,
    _meta: {
      sourcesTried: ranked.length,
      sourcesOk: allOk.length,
      firstRoundOk: first.ok.length,
      retried: needRetry.length,
      retryOk: second.ok.length,
      failed: first.failed.length + second.failed.length,
      elapsedMs: CONFIG.totalBudget - remain,
    },
  };
}

/**
 * 多样性分配：按源轮流取条，保证多个源的结果都露脸
 * 输入是已去重的合并列表（每条带 vod_id 前缀 srcId~realId）
 */
function diversify(merged, okGroups) {
  const buckets = new Map();
  for (const it of merged) {
    const sid = String(it.vod_id || '').split('~')[0] || '_';
    if (!buckets.has(sid)) buckets.set(sid, []);
    buckets.get(sid).push(it);
  }
  const order = [];
  for (const o of okGroups) {
    const sid = o.source.id;
    if (buckets.has(sid) && !order.includes(sid)) order.push(sid);
  }
  const out = [];
  let round = 0;
  let added = true;
  while (added && out.length < CONFIG.maxResults) {
    added = false;
    for (const sid of order) {
      const b = buckets.get(sid);
      if (b && b.length) {
        out.push(b.shift());
        added = true;
        if (out.length >= CONFIG.maxResults) break;
      }
    }
    round += 1;
    if (round > CONFIG.perSourceCap + 5) break;
  }
  // 补齐剩余（某源条目多时仍可填满上限）
  for (const it of merged) {
    if (out.length >= CONFIG.maxResults) break;
    if (!out.includes(it)) out.push(it);
  }
  return out.slice(0, CONFIG.maxResults);
}

async function handleCms(url) {
  const p = url.searchParams;
  const wd = p.get('wd');
  const ids = p.get('ids');
  const t = p.get('t');
  const pg = p.get('pg') || '1';

  // 源级体检：分类表判定成人站，命中即整源拉黑
  const enabled = SOURCES.filter((s) => s.enabled !== false);
  await Promise.all(
    enabled.map((s) => screenAdultSource(s, 4000).catch(() => false)),
  );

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

  // ── 搜索：多轮降级 + 多样性分配 ──
  if (wd) {
    const key = `search:${wd}`;
    const cached = await cacheGet(key);
    if (cached) return cached;

    const result = await runSearch(sources, wd);
    await cacheSet(key, result, CONFIG.searchCacheTTL);
    return result;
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
