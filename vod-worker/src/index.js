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
  //
  // 实测（8 CMS 源 + 3 drpy 源并发搜索）：
  //   中位源 740~1100ms，最慢源 2079ms（360影视首次访问，含 DNS+TLS）
  //   二次访问快 40~50%（连接复用）
  // 取 2200ms：覆盖绝大多数场景，慢源靠 1800ms 单源超时自行退出，
  // 不拖尾。命中搜索缓存（TTL 600s）后响应接近 0ms。
  totalBudget: 2200,
  // 单源超时上限（毫秒），实际取 min(该值, 剩余预算)
  sourceTimeout: 4500,
  // 慢源降级：源自身声明的 timeout 优先，避免慢源拖满全局预算
  slowSourceTimeout: 3000,
  // 快源优先：响应快的源给更长超时（它值得等）
  fastSourceTimeout: 6000,
  // 搜索场景单源超时（毫秒）
  //
  // 实测数据（8 个 CMS 源并发搜索）：
  //   740ms  jszyapi(0条)   744ms 155api(20条)
  //   1146ms jingpinx(0条)  1577ms slapibf(20条)
  //   1780ms apibdzy(7条)   2509ms+ bfzyapi/dyttzy/ukuapi 全部超时
  // 结论：中位源 < 800ms，慢源 > 2500ms 且多数零产出。
  // 把单源超时压到 1800ms：快的照常拿到，慢的快速放弃 → 整体延迟减半。
  searchSourceTimeout: 1800,
  // 搜索结果缓存时长（秒）
  searchCacheTTL: 600,
  // 历史快照保留时长（秒）：源集体失效时的兜底数据
  // 3 天：覆盖「源站集体挂掉→等待修复」的常见周期，同时不让缓存无限膨胀
  snapshotTTL: 3 * 24 * 3600,
  // 单条快照最大字节数：超过则不存快照（防止大结果集撑爆缓存配额）
  snapshotMaxBytes: 128 * 1024,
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
  // 提前收敛阈值：收集到这么多条就立即返回，不等最慢的源
  // 取值权衡：太小 → 结果不够；太大 → 延迟被最慢源拖住
  // 实测：1484ms 拿 20 条 / 2630ms 拿 20 条 / 4207ms 才 40 条
  // 取 20：多数查询在 1.5~2s 收敛，慢源不拖尾
  targetResults: 20,
  noiseWords: ['国语', '粤语', '国', '高清', '超清', '蓝光', '完整版', '未删减', 'BD', 'HD', '4K'],
};

const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

// ─────────────────────────── drpy 第二源层 ───────────────────────────
// 长尾站点（明文 drpy2 规则转译而来），只参与搜索，补足"搜得到"
// 与 CMS 层共用：两轮降级链 / 多样性分配 / 三级过滤 / 熔断冷却 / 质量评分
import {
  loadDrpyAdapters, loadDrpyEnabled, activeDrpyAdapters, selectDrpyAdapters,
  drpySearch, drpyDetail, DRPY_CONFIG,
} from './drpy-layer.mjs';
import { BUDGET, resetBudget, takeSubrequest, isBudgetError, BudgetExhaustedError } from './budget.mjs';
import { LIMITS, Limiter } from './limiter.mjs';
import { cacheGet, cacheSet, cacheDelete } from './cache.mjs';

/** 源池：候选全集（enabled 标记由巡检或健康门控控制） */
const DEFAULT_SOURCES = [
  { id: 'bdzy', name: '百度资源', url: 'https://api.apibdzy.com/api.php/provide/vod/', enabled: true },
  { id: '360zy', name: '360资源', url: 'https://360zy.com/api.php/provide/vod/from/360zy/', enabled: true },
  { id: 'mdzy', name: '魔都资源', url: 'https://www.mdzyapi.com/api.php/provide/vod/from/modum3u8/', enabled: true },
];

const SOURCES_JSON_BUNDLE = "[{\"id\":\"ffzy\",\"name\":\"非凡影视\",\"url\":\"https://ffzy.tv/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":31,\"total\":99368,\"hits\":8,\"searchHits\":8,\"ms\":241,\"searchMs\":263,\"error\":\"\"},{\"id\":\"ffzy2\",\"name\":\"非凡www\",\"url\":\"https://www.ffzy.tv/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":31,\"total\":99368,\"hits\":8,\"searchHits\":8,\"ms\":943,\"searchMs\":315,\"error\":\"\"},{\"id\":\"ffzyapi\",\"name\":\"非凡采集\",\"url\":\"https://api.ffzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":31,\"total\":99368,\"hits\":8,\"searchHits\":8,\"ms\":863,\"searchMs\":982,\"error\":\"\"},{\"id\":\"bdzy\",\"name\":\"百度资源\",\"url\":\"https://api.apibdzy.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":54,\"total\":49885,\"hits\":7,\"searchHits\":7,\"ms\":180,\"searchMs\":975,\"error\":\"\"},{\"id\":\"jszy\",\"name\":\"极速资源\",\"url\":\"https://jszyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":48,\"total\":118104,\"hits\":8,\"searchHits\":8,\"ms\":93,\"searchMs\":35,\"error\":\"\"},{\"id\":\"360zy\",\"name\":\"360资源\",\"url\":\"https://360zy.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":51,\"total\":76208,\"hits\":3,\"searchHits\":3,\"ms\":1211,\"searchMs\":859,\"error\":\"\"},{\"id\":\"mdzy\",\"name\":\"魔都资源\",\"url\":\"https://www.mdzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":42,\"total\":92710,\"hits\":8,\"searchHits\":8,\"ms\":502,\"searchMs\":133,\"error\":\"\"},{\"id\":\"gsm\",\"name\":\"光速资源\",\"url\":\"https://api.guangsuapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119773,\"hits\":8,\"searchHits\":8,\"ms\":159,\"searchMs\":101,\"error\":\"\"},{\"id\":\"jyzy\",\"name\":\"金鹰资源\",\"url\":\"https://jyzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119743,\"hits\":8,\"searchHits\":8,\"ms\":152,\"searchMs\":90,\"error\":\"\"},{\"id\":\"zuid\",\"name\":\"最大资源\",\"url\":\"https://api.zuidapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":59,\"total\":126562,\"hits\":20,\"searchHits\":20,\"ms\":70,\"searchMs\":218,\"error\":\"\"},{\"id\":\"wujin\",\"name\":\"无尽资源\",\"url\":\"https://api.wujinapi.me/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":63,\"total\":126387,\"hits\":9,\"searchHits\":9,\"ms\":206,\"searchMs\":144,\"error\":\"\"},{\"id\":\"wujin2\",\"name\":\"无尽备用\",\"url\":\"https://api.wujinapi.cc/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":63,\"total\":126387,\"hits\":9,\"searchHits\":9,\"ms\":338,\"searchMs\":279,\"error\":\"\"},{\"id\":\"wujin3\",\"name\":\"无尽主域\",\"url\":\"https://api.wujinapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":63,\"total\":126387,\"hits\":9,\"searchHits\":9,\"ms\":295,\"searchMs\":315,\"error\":\"\"},{\"id\":\"hongniu\",\"name\":\"红牛资源\",\"url\":\"https://www.hongniuzy2.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119180,\"hits\":8,\"searchHits\":8,\"ms\":141,\"searchMs\":95,\"error\":\"\"},{\"id\":\"hhzy\",\"name\":\"豪华资源\",\"url\":\"https://hhzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":48,\"total\":118863,\"hits\":8,\"searchHits\":8,\"ms\":274,\"searchMs\":219,\"error\":\"\"},{\"id\":\"iqiyi\",\"name\":\"爱奇艺\",\"url\":\"https://iqiyizyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":43,\"total\":71738,\"hits\":9,\"searchHits\":9,\"ms\":1499,\"searchMs\":1831,\"error\":\"\"},{\"id\":\"iqiyi2\",\"name\":\"爱奇艺www\",\"url\":\"https://www.iqiyizyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":43,\"total\":71738,\"hits\":9,\"searchHits\":9,\"ms\":1942,\"searchMs\":1306,\"error\":\"\"},{\"id\":\"maoyan\",\"name\":\"猫眼资源\",\"url\":\"https://api.maoyanapi.top/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":53,\"total\":34743,\"hits\":6,\"searchHits\":6,\"ms\":739,\"searchMs\":1835,\"error\":\"\"},{\"id\":\"maoyan2\",\"name\":\"猫眼主域\",\"url\":\"https://www.maoyanzy.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":53,\"total\":34743,\"hits\":6,\"searchHits\":6,\"ms\":850,\"searchMs\":1169,\"error\":\"\"},{\"id\":\"jying\",\"name\":\"金鹰点播\",\"url\":\"https://jinyingzy.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119758,\"hits\":8,\"searchHits\":8,\"ms\":274,\"searchMs\":236,\"error\":\"\"},{\"id\":\"dyttcj\",\"name\":\"电影天堂\",\"url\":\"https://api.dyttcj.com/api.php/provide/vod/at/json/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":32,\"total\":85379,\"hits\":7,\"searchHits\":7,\"ms\":368,\"searchMs\":307,\"error\":\"\"},{\"id\":\"apibfzy\",\"name\":\"暴风资源\",\"url\":\"https://apibfzy.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":49,\"total\":174353,\"hits\":20,\"searchHits\":20,\"ms\":904,\"searchMs\":822,\"error\":\"\"},{\"id\":\"bfzyapi\",\"name\":\"暴風资源\",\"url\":\"https://bfzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":49,\"total\":174353,\"hits\":20,\"searchHits\":20,\"ms\":531,\"searchMs\":476,\"error\":\"\"},{\"id\":\"lzzy\",\"name\":\"量子资源\",\"url\":\"https://lzzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":40,\"total\":166369,\"hits\":20,\"searchHits\":20,\"ms\":1078,\"searchMs\":934,\"error\":\"\"},{\"id\":\"lzi2\",\"name\":\"量子采集\",\"url\":\"https://cj.lziapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":40,\"total\":166369,\"hits\":20,\"searchHits\":20,\"ms\":1249,\"searchMs\":900,\"error\":\"\"},{\"id\":\"xinlang\",\"name\":\"新浪资源\",\"url\":\"https://api.xinlangapi.me/xinlangapi.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":48,\"total\":119804,\"hits\":8,\"searchHits\":8,\"ms\":202,\"searchMs\":145,\"error\":\"\"},{\"id\":\"subocj\",\"name\":\"速博资源\",\"url\":\"https://subocj.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119696,\"hits\":8,\"searchHits\":8,\"ms\":1225,\"searchMs\":698,\"error\":\"\"},{\"id\":\"rytv\",\"name\":\"如意资源\",\"url\":\"https://bycj.rytvapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":39,\"total\":91174,\"hits\":6,\"searchHits\":6,\"ms\":924,\"searchMs\":597,\"error\":\"\"},{\"id\":\"rycj2\",\"name\":\"如意采集\",\"url\":\"https://cj.rycjapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":39,\"total\":91174,\"hits\":6,\"searchHits\":6,\"ms\":1518,\"searchMs\":999,\"error\":\"\"},{\"id\":\"moducj\",\"name\":\"魔都采集\",\"url\":\"https://caiji.moduapi.cc/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":42,\"total\":92710,\"hits\":8,\"searchHits\":8,\"ms\":365,\"searchMs\":253,\"error\":\"\"},{\"id\":\"zeqaht\",\"name\":\"则奇资源\",\"url\":\"https://api.zeqaht.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":48,\"total\":45909,\"hits\":4,\"searchHits\":4,\"ms\":1526,\"searchMs\":1329,\"error\":\"\"},{\"id\":\"cjlz\",\"name\":\"量子m3u8\",\"url\":\"https://cj.lziapi.com/api.php/provide/vod/from/lzm3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":40,\"total\":166360,\"hits\":20,\"searchHits\":20,\"ms\":1000,\"searchMs\":926,\"error\":\"\"},{\"id\":\"jszy2\",\"name\":\"极速m3u8\",\"url\":\"https://jszyapi.com/api.php/provide/vod/from/jsm3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":48,\"total\":118104,\"hits\":8,\"searchHits\":8,\"ms\":29,\"searchMs\":154,\"error\":\"\"},{\"id\":\"uku2\",\"name\":\"U酷m3u8\",\"url\":\"https://api.ukuapi.com/api.php/provide/vod/from/ukm3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":29,\"total\":61091,\"hits\":5,\"searchHits\":5,\"ms\":409,\"searchMs\":142,\"error\":\"\"},{\"id\":\"mdzy2\",\"name\":\"魔都m3u8\",\"url\":\"https://www.mdzyapi.com/api.php/provide/vod/from/modum3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":42,\"total\":92704,\"hits\":8,\"searchHits\":8,\"ms\":390,\"searchMs\":140,\"error\":\"\"},{\"id\":\"gsm2\",\"name\":\"光速m3u8\",\"url\":\"https://api.guangsuapi.com/api.php/provide/vod/from/gsm3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119773,\"hits\":8,\"searchHits\":8,\"ms\":592,\"searchMs\":324,\"error\":\"\"},{\"id\":\"hn2\",\"name\":\"红牛m3u8\",\"url\":\"https://www.hongniuzy2.com/api.php/provide/vod/from/hnm3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119180,\"hits\":8,\"searchHits\":8,\"ms\":91,\"searchMs\":255,\"error\":\"\"},{\"id\":\"360zy2\",\"name\":\"360m3u8\",\"url\":\"https://360zy.com/api.php/provide/vod/from/360zy/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":51,\"total\":76208,\"hits\":3,\"searchHits\":3,\"ms\":1260,\"searchMs\":821,\"error\":\"\"},{\"id\":\"ffzy3\",\"name\":\"非凡采集2\",\"url\":\"https://cj.ffzyapi.com/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":31,\"total\":99368,\"hits\":8,\"searchHits\":8,\"ms\":784,\"searchMs\":777,\"error\":\"\"},{\"id\":\"subocj2\",\"name\":\"速博m3u8\",\"url\":\"https://subocaiji.com/api.php/provide/vod/from/subm3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119696,\"hits\":8,\"searchHits\":8,\"ms\":707,\"searchMs\":467,\"error\":\"\"},{\"id\":\"ryzy\",\"name\":\"如意m3u8\",\"url\":\"https://cj.rycjapi.com/api.php/provide/vod/from/rym3u8/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":39,\"total\":91174,\"hits\":6,\"searchHits\":6,\"ms\":1041,\"searchMs\":990,\"error\":\"\"},{\"id\":\"ffzy4\",\"name\":\"非凡5.tv\",\"url\":\"https://ffzy5.tv/api.php/provide/vod/\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":31,\"total\":99368,\"hits\":8,\"searchHits\":8,\"ms\":282,\"searchMs\":825,\"error\":\"\"},{\"id\":\"apiukuapi8\",\"name\":\"api.ukuapi88.com\",\"url\":\"https://api.ukuapi88.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":29,\"total\":61475,\"hits\":5,\"searchHits\":5,\"ms\":116,\"searchMs\":95,\"error\":\"\"},{\"id\":\"lzizy1com\",\"name\":\"lzizy1.com\",\"url\":\"https://lzizy1.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":40,\"total\":166369,\"hits\":20,\"searchHits\":20,\"ms\":304,\"searchMs\":466,\"error\":\"\"},{\"id\":\"hongniuzy3\",\"name\":\"www.hongniuzy3.com\",\"url\":\"https://www.hongniuzy3.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":44,\"total\":119180,\"hits\":8,\"searchHits\":8,\"ms\":267,\"searchMs\":246,\"error\":\"\"},{\"id\":\"zuidazyme\",\"name\":\"zuidazy.me\",\"url\":\"http://zuidazy.me/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":59,\"total\":126562,\"hits\":20,\"searchHits\":20,\"ms\":169,\"searchMs\":203,\"error\":\"\"},{\"id\":\"bybfzyapic\",\"name\":\"by.bfzyapi.com\",\"url\":\"http://by.bfzyapi.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":49,\"total\":174353,\"hits\":20,\"searchHits\":20,\"ms\":499,\"searchMs\":464,\"error\":\"\"},{\"id\":\"cjlzcaijic\",\"name\":\"cj.lzcaiji.com\",\"url\":\"https://cj.lzcaiji.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":40,\"total\":166369,\"hits\":20,\"searchHits\":20,\"ms\":1090,\"searchMs\":857,\"error\":\"\"},{\"id\":\"ikunzyapic\",\"name\":\"ikunzyapi.com\",\"url\":\"https://ikunzyapi.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":53,\"total\":67885,\"hits\":6,\"searchHits\":6,\"ms\":198,\"searchMs\":178,\"error\":\"\"},{\"id\":\"lovedannet\",\"name\":\"lovedan.net\",\"url\":\"https://lovedan.net/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":70,\"total\":191386,\"hits\":12,\"searchHits\":12,\"ms\":1555,\"searchMs\":1528,\"error\":\"\"},{\"id\":\"appbfzyapi\",\"name\":\"app.bfzyapi.com\",\"url\":\"https://app.bfzyapi.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":49,\"total\":174353,\"hits\":20,\"searchHits\":20,\"ms\":550,\"searchMs\":484,\"error\":\"\"},{\"id\":\"caijidyttz\",\"name\":\"caiji.dyttzyapi.com\",\"url\":\"http://caiji.dyttzyapi.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":32,\"total\":85379,\"hits\":7,\"searchHits\":7,\"ms\":274,\"searchMs\":184,\"error\":\"\"},{\"id\":\"ffzy1tv\",\"name\":\"ffzy1.tv\",\"url\":\"http://ffzy1.tv/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":31,\"total\":99368,\"hits\":8,\"searchHits\":8,\"ms\":626,\"searchMs\":741,\"error\":\"\"},{\"id\":\"m3u8apiyhz\",\"name\":\"m3u8.apiyhzy.com\",\"url\":\"https://m3u8.apiyhzy.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":0,\"timeout\":8,\"classes\":33,\"total\":106140,\"hits\":-1,\"searchHits\":-1,\"ms\":663,\"searchMs\":0,\"error\":\"\"},{\"id\":\"moduzycom\",\"name\":\"www.moduzy.com\",\"url\":\"https://www.moduzy.com/api.php/provide/vod\",\"enabled\":true,\"searchable\":1,\"quickSearch\":1,\"timeout\":8,\"classes\":42,\"total\":92710,\"hits\":8,\"searchHits\":8,\"ms\":1103,\"searchMs\":961,\"error\":\"\"}]";
let SOURCES = DEFAULT_SOURCES;

/** 运行时判定为成人站的源（分类表确认后拉黑，整源排除） */
const adultSources = new Set();

/** 已做过源级体检的源（避免每次请求重复拉分类表） */
const screenedSources = new Set();

/**
 * 载入源池：优先 env.SOURCES_JSON，其次打包进来的 sources.json
 * 源池条目带巡检统计（hits/total/ms），用于质量评分
 *
 * 【2026-12-01 安全加固】载入后统一过一道「准入闸门」：
 *   1. 拉黑名单里的成人源域名（即使上游注入时漏判也拦下）
 *   2. 只保留显式 enabled !== false 的源（缺省不放行）
 *   3. 丢弃没有合法 http(s) URL 的条目
 *
 * 为什么必须做（实测证据）：
 *   原先 SOURCES_JSON_BUNDLE 是手工粘贴的旧快照，里面含 slapibf（74% 成人
 *   分类）和 155api（83% 成人分类）两个成人源且 enabled=true。线上正常路径
 *   走 env.SOURCES_JSON 所以不暴露，但 env 一旦缺失（首次部署 / 变量被清 /
 *   本地 wrangler dev），这两个成人源就会被启用 —— 内容质量底线被打破。
 *   运行时筛查 screenAdultSource 是异步触发的，存在窗口期，
 *   所以准入闸门必须同步、在载入那一刻就生效。
 */
const ADULT_DENY_HOSTS = new Set([
  'slapibf.com', 'chujia.cc', 'apiyutu.com', '155api.com', 'apilsbzy1.com',
  'apidanaizi.com', 'fhapi9.com', 'dadiapi.com', 'vnzyz.com', 'xingba222.com',
  'api.11bat.com', 'madouse.la',
]);

function sanitizeSourcePool(list) {
  const out = [];
  let droppedAdult = 0;
  let droppedDisabled = 0;
  let droppedBadUrl = 0;
  for (const s of list || []) {
    if (!s || typeof s !== 'object') continue;
    const url = String(s.url || '');
    if (!/^https?:\/\//i.test(url)) { droppedBadUrl++; continue; }
    let host = '';
    try { host = new URL(url).host.toLowerCase(); } catch (e) { droppedBadUrl++; continue; }
    if (ADULT_DENY_HOSTS.has(host)) { droppedAdult++; continue; }
    // 显式关闭的源不放行；未标注 enabled 的按不放行处理（默认安全）
    if (s.enabled === false) { droppedDisabled++; continue; }
    if (s.enabled !== true) { droppedDisabled++; continue; }
    out.push(s);
  }
  if (droppedAdult || droppedDisabled || droppedBadUrl) {
    console.warn(
      `[source-gate] 准入闸门拦下：成人源 ${droppedAdult}，未启用/关闭 ${droppedDisabled}，URL 非法 ${droppedBadUrl}；放行 ${out.length} 个`
    );
  }
  return out;
}

async function loadSources(env) {
  let parsed = null;
  if (env && env.SOURCES_JSON) {
    try {
      const p = JSON.parse(env.SOURCES_JSON);
      if (Array.isArray(p) && p.length) parsed = p;
    } catch (e) { /* 用默认 */ }
  }
  if (!parsed) {
    try {
      if (typeof SOURCES_JSON_BUNDLE !== 'undefined' && SOURCES_JSON_BUNDLE) {
        const p = JSON.parse(SOURCES_JSON_BUNDLE);
        if (Array.isArray(p) && p.length) parsed = p;
      }
    } catch (e) { /* 用默认 */ }
  }
  if (parsed) {
    const clean = sanitizeSourcePool(parsed);
    if (clean.length) { SOURCES = clean; return; }
    console.warn('[source-gate] 注入源池过闸后为空，回落内置默认源');
  }
}

/**
 * 运行时健康状态（熔断）
 *
 * 双层设计：内存 Map（快）+ Cache API 持久化（跨 isolate 重建）
 *
 * 为什么必须持久化：Workers 的 isolate 会被随时回收重建，纯内存状态等于
 * 「每次请求都忘了哪些源已经坏了」→ 坏源被反复重打，既拖慢响应又持续
 * 消耗子请求预算（50 次/调用是硬上限）。持久化后，实例重建仍记得坏源，
 * 冷却期内直接跳过 —— 这是「对抗源经常失效」的关键一环。
 */
const healthState = new Map(); // id -> {fails, downUntil, avgMs, lastOk, lastFail}
const HEALTH_CACHE_KEY = 'health:state';
let healthFlushTimer = null;

/** 熔断状态写回缓存（debounce，避免并发搜索时频繁写） */
function scheduleHealthFlush() {
  if (healthFlushTimer) return;
  healthFlushTimer = setTimeout(() => {
    healthFlushTimer = null;
    flushHealthState();
  }, 1500);
}

/** 把当前熔断状态写入缓存 */
async function flushHealthState() {
  const obj = {};
  for (const [id, st] of healthState) {
    // 已过冷却期的状态不必留，避免无限累积
    if (st.downUntil && st.downUntil <= Date.now()) continue;
    obj[id] = st;
  }
  try {
    await cacheSet(HEALTH_CACHE_KEY, obj, Math.ceil((CONFIG.downCooldown * 2) / 1000));
  } catch (e) { /* 缓存失败不影响主流程 */ }
}

/** 从缓存恢复熔断状态（实例重建后仍记得哪些源在冷却中） */
async function restoreHealthState() {
  if (healthState.size) return;
  const cached = await cacheGet(HEALTH_CACHE_KEY);
  if (!cached || typeof cached !== 'object') return;
  const now = Date.now();
  for (const [id, st] of Object.entries(cached)) {
    if (!st || typeof st !== 'object') continue;
    if (st.downUntil && st.downUntil <= now) continue; // 冷却已过，丢弃
    healthState.set(id, {
      fails: st.fails || 0,
      downUntil: st.downUntil || 0,
      avgMs: st.avgMs || 0,
      lastOk: st.lastOk || 0,
      lastFail: st.lastFail || 0,
    });
  }
}

/**
 * 搜索结果种子缓存：vod_id → {vod_name, vod_pic}
 * 供详情页回填标题/封面（drpy 嗅探模式必需）
 */
const seedCache = new Map();
const SEED_MAX = 500;

function cacheSeed(item) {
  const key = String(item && item.vod_id);
  if (!key) return;
  if (seedCache.size >= SEED_MAX) {
    // 简单的先进先出淘汰
    const first = seedCache.keys().next().value;
    seedCache.delete(first);
  }
  seedCache.set(key, { vod_name: item.vod_name, vod_pic: item.vod_pic });
}

function getSeed(vodId) {
  return seedCache.get(String(vodId)) || null;
}

// ─────────────────────────── 基础工具 ───────────────────────────

async function fetchWithTimeout(url, timeoutMs, extraHeaders = {}) {
  // 子请求预算：Cloudflare 免费版单次调用上限 50，超限会整次请求 500
  if (!takeSubrequest()) {
    throw new BudgetExhaustedError(`子请求预算耗尽，跳过 ${url}`);
  }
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
const BLOCK_WORDS = ["10MUSUME", "1PON", "AVOP", "HEYZO", "KIN8", "LUXU", "MIDE", "MIMI", "PACOPACOMAMA", "S-Cute", "SISYPHER", "anal", "bdsm", "blowjob", "bondage", "boob", "bukkake", "camgirl", "carib", "creampie", "cumshot", "cunnilingus", "deepthroat", "dildo", "doujin", "ecchi", "erotic", "fetish", "fisting", "gangbang", "handjob", "hentai", "incest", "jav", "lolicon", "masturbat", "milf", "molest", "nipple", "nsfw", "nude", "orgasm", "porn", "pussy", "r18", "rape", "rimjob", "seduction", "sex tape", "shotacon", "tit", "uncensored", "voluptuous", "SM",
  // 中文条目级：动作/器官/场景/身份
  "三级片", "下体", "乱伦", "乳", "做爱", "偷情", "偷拍", "偷窥", "口交", "后妈", "女仆", "女优", "女同", "媚", "巨乳", "强制", "御姐", "性交", "性爱", "情事", "情欲", "情色", "成人视频", "捆绑", "无码", "泳装", "淫", "淫乱", "淫荡", "爆乳", "痴女", "痴汉", "磁力猫", "福利", "福利姬", "约炮", "美乳", "胸部", "自慰", "萝莉", "虐待", "裸聊", "诱惑", "调教", "轮奸", "里番", "阴茎", "颜射", "骚",
  "抽插", "插入", "骑坐", "深喉", "内射", "中出", "潮吹", "自慰器", "飞机杯", "人肉", "包夜", "全套", "无套", "裸体", "裸臀", "半裸", "全裸", "露出", "走光", "露点", "乳头", "奶子", "小穴", "菊", "后庭", " sphincter", "阴蒂", "阴部", "私处", "肉棒", "肉穴", "鸡巴", "龟头", "阴茎插入", "淫水", "淫液", "发情", "发骚", "求欢", "求爱", "勾引", "挑逗", "暧昧视频", "情色视频", "性爱视频", "成人影片", "三级影片", "无码流出", "破解版", "种子",
  "外围", "外围女", "外围模特", "站街", "外围鸡", "嫩模", "小嫩", "御姐音", "人妻", "少妇", "熟女", "萝莉音", "妹妹", "姐姐", "女友", "女大学生", "女教师", "女护士", "女仆装", "空姐", "车模", "模特",
  "无码流出", "国产自拍", "自慰视频", "偷拍视频", "偷窥视频", "约炮视频", "3P", "多P", "换脸偷拍", "AI换脸", "换脸视频", "成人区", "伦理区", "无码专区", "有码专区", "日本无码", "韩国无码", "亚洲无码", "欧美无码",
  "深夜场", "深夜档", "精彩夜场", "现场实录", "完整版录像", "实录", "花絮",
  // 隐晦擦边表述（真实泄漏样本补充）
  "双飞", "三飞", "约炮", "约了", "约个", "极品", "超模", "嫩", "骚货", "小骚", "大鸡巴", "肉棒", "鸡儿", "淫水", "抽插", "深喉", "内射", "中出", "潮吹", "发情", "发骚", "求欢", "哄睡", "助兴", "泄洪", "打炮", "开炮", "打枪", "实战", "推倒", "睡粉", "粉丝上位", "应招", "上门服务", "特殊服务", "全套服务", "一条龙", "莞式", "快餐", "过夜", "包夜", "楼凤", "约炮软件"];
const BLOCK_CLASS_WORDS = ["SM", "主播", "乱伦", "乳", "偷拍", "偷拍自拍", "制服", "口交", "后妈", "女同", "媚", "巨乳", "情色", "捆绑", "换脸", "未成年", "校园", "淫乱", "爆乳", "福利", "美乳", "美胸", "自拍", "诱惑", "里番", "颜射",
  // ── 补漏（实测首页分类泄漏，2026-11-01）──
  // 「国产色情」「日韩色情」：含「色情」
  "色情",
  // 「亚洲有码」「欧美无码」：含「有码」「无码」
  "有码", "无码",
  // 「伦理三级」「港台三级」「三级片」：含「三级」
  "三级",
  // 「成人区」「成人视频」已在 EXACT；此处补「成人」「成人动漫」
  "成人",
  // 「偷情」「出轨」
  "偷情", "出轨",
  // 「东南亚AV」「AV解说」：含「av」（大小写都查）
  "av",
  // ── 擦边/软色情分类（实测 5 源分类表采样得到）──
  // 这一类不含显式色情词，但分类名本身就是擦边标签
  "人妻", "熟女", "萝莉", "御姐", "少妇", "辣妹", "港姐", "素人",
  "网红", "主播", "传媒", "麻豆", "女优", "明星", "素人自拍",
  "91", "探花", "流出", "网曝", "网爆", "黑料", "门事件",
  "调教", "凌辱", "欺负", "露出", "野外", "多人", "群交",
  "妻", "熟",           // 「人妻熟女」「熟女人妻」
  "闷骚", "护士", "学生", "幼女", "萝莉", "少妇",
  "旗袍", "丝袜", "内衣", "比基尼", "泳装", "性感",
  "娇", "嫩", "软妹", "御", "姐", "妹", "婆",
  "破处", "处男", "初夜", "初次",
  "兽", "人兽", "重口味", "变态", "特殊", "猎奇",
  "偷窥", "监控", "厕所", "酒店", "浴室", "泳池",
  "擦边", "软色情", "色情片", "福利视频", "私密", "定制",
];

/**
 * 分类名的精确判定（避免前缀误伤）
 *   「伦理片」是正常影视分类 → 放行
 *   「成人区」「无码专区」「伦理区」→ 拦截
 */
const BLOCK_CLASS_EXACT = ["成人", "伦理区", "成人区", "成人视频", "伦理片区", "无码区", "有码区"];
const BLOCK_CLASS_KEEP = ["伦理片"];
/**
 * 条目级成人内容判定
 *
 * 三层机制（词库永远会漏，必须叠加结构性规则）：
 *   1. 精确词库命中（英文 60+ / 中文 150+）
 *   2. 组合信号：色情动作词 + 场景/器官词 同时出现 → 判定成人
 *   3. 强特征前缀：【AI高清2K修复】+ 大量色情描述 → 疑似批量搬运的成人条目
 *
 * 注意：组合规则要求"至少两个独立信号"，避免误伤正常影视标题。
 */

/** 明确的色情动作词（组合规则用） */
const ADULT_ACTION = ["操", "干", "舔", "插", "射", "精", "乳", "臀", "穴", "棒", "鸡巴", "肉", "骚", "淫", "贱", "艹", "肏", "泄", "潮", "脱", "扒", "摸", "亲嘴", "口", "含", "咬", "吞", "骑", "压", "抱", "推", "扭", "摇", "夹", "顶", "撞", "掐", "拧", "扯", "撕", "舔舐", "深喉", "潮吹", "自慰", "手淫", "打飞机", "双飞", "三飞", "约了", "约个", "打炮", "开炮", "打枪", "实战", "推倒", "睡粉", "哄睡", "助兴", "泄洪", "应招", "上床", "过夜", "包夜"];

/** 成人场景/身份词（组合规则用） */
const ADULT_CONTEXT = ["美女", "妹子", "少妇", "御姐", "萝莉", "主播", "嫩模", "外围", "模特", "超模", "女优", "女友", "老婆", "情人", "女仆", "空姐", "护士", "教师", "学生", "人妻", "阿姨", "姐姐", "妹妹", "女儿", "母亲", "女神", "女生", "女人", "女性", "奶", "娘", "妇", "妹", "模", "女郎", "佳丽", "少女", "萝莉", "御姐", "辣妹", "小妹", "大妈", "阿姨", "小姐姐", "老阿姨", "av", "AV"];

/** 明确成人标记（单独出现即判定） */
const ADULT_STRONG = ["无码", "有码", "破解", "种子", "磁力", "步兵", "骑兵", "DMM", "FC2", "MMD", "TS", "ASM", "R18", "三级", "成人", "色情", "淫", "裸", "奸", "淫秽", "强暴", "轮奸", "乱伦"];

/** 疑似批量搬运成人条目的元数据标记 */
const ADULT_META = ["【AI高清", "【AI修复", "【AI超清", "完整版】", "未删减", "无删减", "破解版", "种子合集", "有码合集", "无码合集", "自用收藏", "国产合集", "网红主播"];

function isBlocked(item) {
  const t = String((item && item.vod_name) || "");
  if (!t) return false;

  // 第 1 层：词库精确命中
  for (const w of BLOCK_WORDS) if (t.indexOf(w) !== -1) return true;
  const low = t.toLowerCase();
  for (const w of BLOCK_WORDS) if (w.length > 3 && low.indexOf(w.toLowerCase()) !== -1) return true;

  // 第 2 层：强标记
  for (const w of ADULT_STRONG) if (t.indexOf(w) !== -1) return true;

  // 第 3 层：元数据标记（批量搬运的成人条目）
  for (const w of ADULT_META) if (t.indexOf(w) !== -1) return true;

  // 第 4 层：组合信号 —— 动作词 + 场景词同时出现
  let actionHit = 0;
  for (const w of ADULT_ACTION) if (t.indexOf(w) !== -1) { actionHit++; if (actionHit >= 2) break; }
  if (actionHit >= 2) {
    for (const w of ADULT_CONTEXT) if (t.indexOf(w) !== -1) return true;
  }

  return false;
}
function isBlockedClass(name) {
  const t = String(name || "");
  const tl = t.toLowerCase();
  // 先看豁免词（「伦理片」这类正常分类）—— 精确匹配，区分大小写
  for (const w of BLOCK_CLASS_KEEP) {
    if (t === w) return false;
  }
  // 精确成人分类名
  for (const w of BLOCK_CLASS_EXACT) if (t.indexOf(w) !== -1) return true;
  // 分类名里含条目级成人标记（如「亚洲无码」「高清无码」）同样拦截
  // 注意：大小写不敏感 —— 「东南亚AV」「Av在线」这类必须能命中（词库里 "av" 是小写）
  for (const w of BLOCK_WORDS) if (w.length >= 2 && tl.indexOf(w.toLowerCase()) !== -1) return true;
  for (const w of BLOCK_CLASS_WORDS) if (tl.indexOf(w.toLowerCase()) !== -1) return true;
  return false;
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

/**
 * 合并多源结果：去重 + 保留信息更全的一条 + 合并播放线路
 *
 * 排序键（三级，对标饭太硬的结果质量）：
 *   1. _rel   —— 匹配相关度（fetchSearch 透传）。最高优先级：
 *                精准条目必须排在 LIKE 噪音条目之前。
 *                修复记录：原来只按 _ord（源顺序）排，相关度在合并层被丢弃，
 *                导致《喜羊羊与灰太狼》这类噪音挤在《杀破狼2》前面。
 *   2. score  —— 信息完整度（图片/备注/播放地址齐全的优先）。
 *   3. _ord   —— 源顺序，保证排序稳定（同等条件下按源池优先级）。
 *
 * 同时记录 _srcId（来源源 id）：
 *   修复记录：原来 diversify 靠 vod_id.split('~')[0] 分桶做跨源轮转，
 *   但 diversify 跑在 stampSource【之前】，此时 vod_id 还没有源前缀 →
 *   所有条目都落进 '_' 桶 → 跨源轮转从未真正生效（多样性形同虚设）。
 *   现在合并时就记下来源，diversify 直接用它分桶。
 */
function mergeResults(groups) {
  const map = new Map();
  let order = 0;
  for (const group of groups) {
    for (const item of group || []) {
      if (!item || !item.vod_name) continue;
      if (isBlocked(item)) continue;
      const key = dedupKey(item);
      if (!map.has(key)) {
        map.set(key, { ...item, _ord: order++, _rel: Number(item._rel || 0), _srcId: item._srcId || '' });
      } else {
        const prev = map.get(key);
        const cur = { ...item, _ord: prev._ord, _rel: Math.max(prev._rel || 0, Number(item._rel || 0)), _srcId: prev._srcId || item._srcId || '' };
        // 保留信息更全的一条
        if (score(item) > score(prev)) {
          cur.vod_id = item.vod_id;
          cur.vod_pic = item.vod_pic || cur.vod_pic;
          cur.vod_remarks = item.vod_remarks || cur.vod_remarks;
          cur.vod_play_url = item.vod_play_url || cur.vod_play_url;
          cur.vod_play_from = item.vod_play_from || cur.vod_play_from;
          cur.vod_year = item.vod_year || cur.vod_year;
          cur.vod_class = item.vod_class || cur.vod_class;
        } else {
          cur.vod_id = prev.vod_id;
        }
        // 合并播放线路：同一片子在多源都有 → 线路数更多 = 可播率更高
        if (cur.vod_play_from && item.vod_play_from && cur.vod_play_from !== item.vod_play_from) {
          cur.vod_play_from = `${cur.vod_play_from}$${item.vod_play_from}`;
          cur.vod_play_url = `${cur.vod_play_url || ''}$${item.vod_play_url || ''}`;
        }
        map.set(key, cur);
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => (b._rel || 0) - (a._rel || 0) || score(b) - score(a) || a._ord - b._ord)
    .slice(0, CONFIG.maxResults);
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
  // 历史命中数：兼容 hits / searchHits 两个字段名
  //
  // 修复记录：巡检脚本 check_sources.py 写出的字段是 searchHits，而这里原来
  // 只读 src.hits → 所有源的历史命中一律算 0，质量分的历史命中项全部塌到
  // 最低档（5 分）。后果是排序完全失效：搜索命中 20 条的快源和搜索零命中的
  // 慢源得分几乎一样，源池失去「快源优先」能力 —— 这正是对标饭太硬
  // （78% 快源优先调度）最关键的一环。
  const hist = Number(src.hits ?? src.searchHits ?? 0) || 0;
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

/**
 * 后端指纹：判定两个源是不是同一份内容库
 *
 * 为什么要去重（实测数据）：
 *   巡检 75 个候选，启用 34 个，但按（分类数 + 条目数）分组后只有 24 个独立后端。
 *   例：非凡影视 / 非凡www / 非凡采集 / 非凡5.tv —— 分类 31、条目 99365 完全相同，
 *       是同一份采集库挂在 4 个域名下。
 *
 * 为什么要去重（收益）：
 *   1. 省子请求预算 —— Cloudflare 单次调用硬上限 50 次子请求，
 *      打同一份库 4 次只拿 1 份结果，浪费 3 个名额。
 *   2. 提搜索广度 —— 同样的预算能覆盖更多独立内容库，结果数量才上得去。
 *      这是对标饭太硬「32 个搜索资产」的关键：他的资产是去重后的独立搜索通道，
 *      不是同一批站点的多个域名。
 *   3. 抗失效 —— 同后端的备用域名转为「故障转移备胎」：
 *      主域名挂了立刻切备用，而不是整个源组一起失效。
 *
 * 指纹取「分类数 + 条目数」：苹果CMS 这两者同时相同，基本可判定为同一采集库。
 * 注意不能只用 URL —— 那正是同一后端多域名的成因。
 */
function backendFingerprint(src) {
  const classes = Number(src.classes || 0);
  const total = Number(src.total || 0);
  // 两项都缺失（未体检）时不参与去重，按独立源处理
  if (!classes && !total) return null;
  return `${classes}#${total}`;
}

/**
 * 把源池按后端指纹分组，组内第一个为主源，其余为备胎
 * 返回 [{ primary, backups[] }]
 */
function groupByBackend(list) {
  const groups = new Map();
  const singles = [];
  for (const s of list) {
    const fp = backendFingerprint(s);
    if (!fp) {
      singles.push({ primary: s, backups: [] });
      continue;
    }
    if (!groups.has(fp)) groups.set(fp, []);
    groups.get(fp).push(s);
  }
  const out = [];
  for (const arr of groups.values()) {
    // 组内排序：质量分高者优先当主源
    arr.sort((a, b) => qualityScore(b) - qualityScore(a));
    out.push({ primary: arr[0], backups: arr.slice(1) });
  }
  out.push(...singles);
  return out;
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
  // 状态变化需要落盘，否则 isolate 重建即遗忘（坏源被反复重打）
  scheduleHealthFlush();
}

/**
 * 并发访问，遵守全局 deadline；单源超时或失败不影响其它源
 *
 * 提前收敛（可选）：传入 enough(collected) 回调，
 * 当已收集结果数达标时立即返回，不再等待慢源。
 * —— 这是把 P90 延迟从"最慢源"压到"中位源"的关键手段。
 *
 * 实现要点：
 *   1. 逐个 await 已完成的任务（按完成顺序收集）
 *   2. 达标即 break —— 未完成的源不计入本次结果
 *   3. 未完成的源必须挂 catch，否则 unhandled rejection 会中断进程
 *   4. 未完成的源不能污染下一次请求 —— 它们只写自己的健康状态，不写共享缓存
 */
async function fanOut(sourceList, taskPerSource, deadline, enough, limit, timeoutOverride) {
  const started = Date.now();
  const ok = [];
  const failed = [];
  let earlyDone = false;

  // 单源执行体：包一层保证永不 reject，并记录健康状态
  const runOne = (item) => {
    const remain0 = deadline - Date.now();
    if (remain0 <= 300) {
      return Promise.resolve({ status: 'rejected', source: item, reason: new Error('超出时间预算') });
    }
    // 同时支持两种入参：
    //   普通源对象 { id, timeout, ms, ... }
    //   搜索通道 { primary, backups[] } → 用主源的 timeout/ms 决定超时
    const meta = item && item.primary ? item.primary : item;
    const t0 = Date.now();
    return (async () => {
      try {
        // 单源超时：优先用调用方指定值（搜索场景用 searchSourceTimeout），
        // 否则按源自身声明 / 历史响应速度决定
        const declared = Number(meta.timeout || 0);
        const perSource = timeoutOverride > 0
          ? timeoutOverride
          : (declared > 0
            ? Math.min(declared * 1000, CONFIG.sourceTimeout)
            : (meta.ms && meta.ms > 3000 ? CONFIG.slowSourceTimeout : CONFIG.fastSourceTimeout));
        // 硬约束：单源超时不得超过全局剩余预算
        const raw = await taskPerSource(item, Math.max(300, Math.min(perSource, remain0)));
        // 任务可返回两种形态：
        //   数组            → 普通源（fetchSearch）
        //   {data, source}  → 搜索通道（fetchSearchChannel），source 是实际成功的域名
        //                     必须回传真实源：详情路由要按 vod_id 前缀找到活的域名，
        //                     用主源 id 会在主源已挂时把详情请求也打向死源
        let payload = raw;
        let effSource = meta;
        if (raw && !Array.isArray(raw) && Array.isArray(raw.data)) {
          payload = raw.data;
          if (raw.source && raw.source.id) effSource = raw.source;
        }
        markResult(effSource, Date.now() - t0, true);
        return { status: 'fulfilled', source: effSource, value: { source: effSource, data: payload } };
      } catch (e) {
        // 预算耗尽不是源的问题 → 不计入熔断失败次数
        if (!isBudgetError(e)) {
          // 通道形态：主源的熔断已在 fetchSearchChannel 内按域名逐个记过，
          // 这里再记一次会重复计数（3 次阈值被 2 次失败打满）→ 跳过
          const isChannel = !!(item && item.primary);
          if (!isChannel) {
            markResult(meta, Date.now() - t0, false);
          }
        }
        return { status: 'rejected', source: meta, reason: e };
      }
    })();
  };

  const onSettle = (r) => {
    if (r.status === 'fulfilled') ok.push(r.value);
    else failed.push({
      source: r.source,
      error: String(r.reason && r.reason.message ? r.reason.message : r.reason),
    });
  };

  // ── 分批并发（惰性启动）──
  //
  // 关键：任务在【进入该批次时】才发起，不是全部预先发起。
  // 否则提前收敛时，后续批次的请求仍在飞行中：
  //   - 占用连接池 → 拖慢同进程的后续请求
  //   - 跨请求污染健康状态
  //
  // 并发上限：limit 指定时按批切分；未指定时全量并发
  // （实测 8/12/20 并发总耗时相近，并发本身不是瓶颈）
  const cap = limit && limit > 0 ? limit : sourceList.length;
  const arr = [...sourceList];
  for (let i = 0; i < arr.length; i += cap) {
    const batch = arr.slice(i, i + cap);
    const settled = await Promise.allSettled(batch.map(runOne));
    settled.forEach((r) => onSettle(r.value));

    // 收敛检查：已收集条数达标 → 立即返回，后面的批次根本不发起
    if (enough) {
      const collected = ok.reduce((n, o) => n + (Array.isArray(o.data) ? o.data.length : 0), 0);
      if (enough(collected)) { earlyDone = true; break; }
    }
    if (Date.now() >= deadline) break;
  }

  return { ok, failed, elapsed: Date.now() - started, earlyDone, settledCount: ok.length + failed.length };
}

/**
 * 单通道搜索：打主源 → 失败则切同后端备胎
 *
 * 主备切换的价值（抗源失效）：
 *   同一后端挂在多个域名下时，某个域名被墙/限流/挂掉是常态。
 *   原来每个域名都是独立源 → 一个域名挂了，它那一份结果就彻底没了；
 *   现在主域名失败立刻换备胎 → 该内容库的搜索能力保留。
 *
 * 备胎只在主源真的失败时才发起 → 不额外消耗子请求预算。
 *
 * 熔断计数归属：失败域名的熔断由本函数负责（每个域名各记一次），
 * 外层 fanOut 只对【主源】再记一次 —— 会重复计数，导致 3 次阈值被
 * 2 次失败就打满。这里通过 _skipMark 标记让外层跳过主源的重复记账。
 */
async function fetchSearchChannel(channel, wd, timeout) {
  const attempts = [channel.primary, ...(channel.backups || [])];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const src = attempts[i];
    try {
      const data = await fetchSearch(src, wd, timeout);
      // 备胎成功 → 把熔断状态同步给主源，下次直接用备胎
      if (i > 0) {
        const st = sourceState(channel.primary.id);
        st.fails = 0;
        st.lastOk = Date.now();
        st.downUntil = 0;
        scheduleHealthFlush();
      }
      return { source: src, data, viaBackup: i > 0 };
    } catch (e) {
      lastErr = e;
      // 预算耗尽不该重试（换域名也是白花预算）
      if (isBudgetError(e)) throw e;
      // 该域名失败 → 记一次熔断（由本函数负责，外层不重复记）
      markResult(src, 0, false);
      if (i === attempts.length - 1) break;
    }
  }
  throw lastErr || new Error('搜索通道全部失败');
}

/**
 * 单源搜索：打分 → 过滤 → 返回【带相关度】的结果
 *
 * 关键修复（对标饭太硬的结果质量）：
 *   原来打分只在函数内部用完就丢，mergeResults 合并去重后只按「源顺序 _ord」
 *   排序 → 精准条目被 LIKE 噪音条目挤到后面。
 *   现在把相关度透传到条目上（_rel），由合并层作为第一排序键。
 *
 * 苹果CMS 的 ?wd= 是数据库 LIKE 模糊匹配：搜「杀破狼」会返回所有含「狼」的条目
 * （《喜羊羊与灰太狼》《狼爱上羊》…）。CMS 层天然带噪音，
 * 而 drpy 层是站点自己的搜索接口，精度高 —— 所以相关度必须参与排序，
 * 否则 drpy 的高精度优势在合并层被抹平。
 */
async function fetchSearch(src, wd, timeout) {
  const d = await fetchWithTimeout(`${src.url}?wd=${encodeURIComponent(wd)}`, timeout);
  if (!Array.isArray(d.list)) return [];

  const kw = String(wd || '').trim();
  const cleaned = d.list.filter((x) => x && x.vod_name && !isBlocked(x));

  if (!kw) return cleaned.slice(0, CONFIG.perSourceCap).map((x) => ({ ...x, _rel: 50, _srcId: src.id }));

  // 相关性打分：完整包含 > 前缀包含 > 部分包含 > 单字匹配
  const scored = cleaned.map((x) => {
    const name = String(x.vod_name);
    const lower = name.toLowerCase();
    const k = kw.toLowerCase();
    let score = 0;
    if (lower.includes(k)) score = 100;
    else if (lower.startsWith(k)) score = 80;
    else {
      // 部分匹配：关键词的连续 2 字以上命中
      const parts = splitKeyword(k);
      const hit = parts.filter((p) => lower.includes(p)).length;
      score = hit === parts.length ? 60 : hit > 0 ? hit * 20 : 0;
    }
    return { x, score };
  });

  // 只匹配到单个字的直接丢弃（噪声，且常夹带成人内容）
  const kept = scored.filter((s) => s.score > 0);
  const pool = kept.length ? kept : scored;   // 全不匹配时保留原样，交由上层多样性分配

  pool.sort((a, b) => b.score - a.score);
  return pool.slice(0, CONFIG.perSourceCap).map((s) => ({ ...s.x, _rel: s.score, _srcId: src.id }));
}

/**
 * 拆关键词为可匹配的片段
 * 「杀破狼」→「杀破狼」/「杀破」/「破狼」（按 2 字滑窗）
 * 用于判断"部分匹配"程度
 */
function splitKeyword(kw) {
  const out = [kw];
  if (kw.length >= 2) {
    for (let i = 0; i + 2 <= kw.length; i++) out.push(kw.slice(i, i + 2));
  }
  return [...new Set(out)];
}

async function fetchClasses(src, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list`, timeout);
  const classes = Array.isArray(d.class) ? d.class : [];
  if (sourceIsAdult(classes)) {
    adultSources.add(src.id);
    await cacheSet(`adult:${src.id}`, 1, 7 * 24 * 3600);
    await cacheSet('adult:list', { ids: [...adultSources] }, 7 * 24 * 3600);
  }
  return classes;
}

async function fetchList(src, typeId, page, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list&t=${typeId}&pg=${page}`, timeout);
  if (!Array.isArray(d.list)) return [];
  return d.list.filter((x) => x && x.vod_name && !isBlocked(x)).slice(0, CONFIG.perSourceCap);
}

/**
 * 首页数据：一次请求拿到「分类 + 各站首页推荐」
 * 返回 { classes, list }
 */
async function fetchHome(src, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=list`, timeout);
  const classes = Array.isArray(d.class) ? d.class : [];
  const list = Array.isArray(d.list) ? d.list.filter((x) => x && x.vod_name && !isBlocked(x)) : [];
  return { classes, list };
}

async function fetchDetail(src, id, timeout) {
  const d = await fetchWithTimeout(`${src.url}?ac=detail&ids=${encodeURIComponent(id)}`, timeout);
  return Array.isArray(d.list) && d.list.length ? d.list[0] : null;
}

// ─────────────────────────── 缓存层 ───────────────────────────
// 统一收口在 src/cache.mjs：CF Cache API 要求 key 为合法 URL，
// 业务键的编码由 cacheKey() 完成，绝不在此处直接传裸字符串。

// ─────────────────────────── 主处理器 ───────────────────────────

export const handler = {
  async fetch(request, env, ctx) {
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
      // 每次调用重置子请求预算（Cloudflare 单次调用上限 50）
      resetBudget();
      await loadSources(env);
      // drpy 第二源层：适配器清单 + 启用清单（探测结果）
      loadDrpyAdapters(env);
      loadDrpyEnabled(env);
      await loadAdultBlacklist();
      // 恢复熔断状态：isolate 重建后仍记得哪些源在冷却，避免坏源被反复重打
      await restoreHealthState();
      // 保证请求返回后仍能把熔断状态写回缓存（Workers 会回收未 await 的异步任务）
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(flushHealthState());
      }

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
 *
 * 两级过滤，**性质不同**：
 *   熔断（isDown）  = 硬约束。已判定失效的源在冷却期内绝不再打。
 *   质量分          = 软约束。全部低于下限时可放宽，放行仍存活的源。
 *
 * 修复记录：原实现是 `healthy.length ? healthy : (up.length ? up : pool)`，
 * 当所有源都被熔断时 up 为空 → 回退到 pool → 把刚判定失效的坏源全部
 * 重打一遍。熔断因此形同虚设，坏源反复消耗子请求预算（50 次/调用是
 * 硬上限），还会拖垮整体响应。现在熔断不可回退：全熔断时返回空集，
 * 由「历史快照」兜底返回历史结果，体验远好过打一片坏源。
 */
function activeSources() {
  const enabled = SOURCES.filter((s) => s.enabled !== false);
  const notAdult = enabled.filter((s) => !adultSources.has(s.id));
  const pool = notAdult.length ? notAdult : enabled;
  const up = pool.filter((s) => !isDown(s));
  if (!up.length) return [];
  const healthy = up.filter((s) => qualityScore(s) >= CONFIG.minQualityScore);
  return healthy.length ? healthy : up;
}

/**
 * 当前可用源（按后端去重后的搜索通道）
 *
 * 对标饭太硬的核心结构：他的 32 个搜索资产是【去重后的独立搜索通道】，
 * 不是同一批站点的多个域名。所以这里做后端指纹去重：
 *   - 同一后端的多个域名 → 只出 1 个主源，其余降为备胎
 *   - 备胎不单独发起搜索请求（省子请求预算），只在主源失败时顶替
 *   - 去重后省下的预算可用于覆盖更多独立内容库 → 结果数量提升
 *
 * 返回：[{ primary, backups }]，primary 顺序已按质量分排好
 */
function activeSearchChannels() {
  const groups = groupByBackend(activeSources());
  // 主源之间按质量分排序（快且准的先打）
  groups.sort((a, b) => qualityScore(b.primary) - qualityScore(a.primary));
  return groups;
}

/**
 * 检查源是否为成人站：拉取分类表判定
 * 结果写入 adultSources 并持久化到缓存（跨请求复用，避免重复拉取）
 */
async function screenAdultSource(src, timeout) {
  if (adultSources.has(src.id)) return true;
  screenedSources.add(src.id);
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
 * 搜索主流程：两轮并发 + 多样性分配 + 提前收敛
 *
 * 第一轮：全部候选源并发搜（遵守全局 deadline）
 * 第二轮：对第一轮「超时或零命中」的源，用剩余预算再搜一次
 *          —— 这解决「某个源慢就整批拖死」和「源抖动导致偶发空结果」
 *
 * 多样性分配：合并后按源轮流取，每个源最多 perSourceCap 条
 *          —— 避免一个条目库巨大的源把所有好结果挤掉
 *
 * 提前收敛（提速关键）：
 *   目标条数达成后立刻返回，不等慢源。
 *   —— 慢源的价值只是"多几条"，用户感知的是"快"；
 *      慢源的结果可以靠缓存（searchCacheTTL）在下次补上。
 */
/**
 * drpy 源搜索：与 CMS 源并行，共享同一个 deadline
 *
 * 关键约束：
 *   1. drpy 源只参与搜索（无分类表，不参与首页/分类列表）
 *   2. 结果走同一套 mergeResults / diversify / isBlocked 过滤
 *   3. drpy 结果占比不超过 DRPY_CONFIG.maxShare，避免挤掉 CMS 主力条目库
 */
async function runDrpySearch(wd, deadline) {
  // 择优：不是全量 92 个都打，按探测期命中权重 + 同 host 去重挑最值得的
  const adapters = selectDrpyAdapters();
  if (!DRPY_CONFIG.enabled || !adapters.length) {
    return { ok: [], failed: [], tried: 0 };
  }
  const batchResults = [];
  const failed = [];

  // 单源执行体（永不 reject）
  const runOne = (a) => (async () => {
    const srcId = `drpy_${a.id}`;
    const remain = deadline - Date.now();
    if (remain <= 300) {
      failed.push({ source: { id: srcId }, error: '预算耗尽' });
      return { status: 'rejected', source: { id: srcId } };
    }
    // 熔断：已判定失效的源直接跳过，不浪费预算
    if (isDown({ id: srcId })) {
      failed.push({ source: { id: srcId }, error: '已熔断' });
      return { status: 'rejected', source: { id: srcId } };
    }
    // 单源超时压缩到 2.2s：实测 drpy 源中位 <1s，慢的多为不可达
    const timeout = Math.min(DRPY_CONFIG.searchTimeout, remain);
    const r = await drpySearch(a, wd, timeout);
    if (!r.ok) {
      // 预算耗尽不是源的问题 → 不计入熔断失败次数
      if (!isBudgetError(r.error)) {
        markResult({ id: srcId }, r.ms, false);
      }
      failed.push({ source: { id: srcId }, error: r.error });
      return { status: 'rejected', source: { id: srcId } };
    }
    // 三级过滤：条目级
    const data = (r.list || []).filter((x) => x && x.vod_name && !isBlocked(x));
    markResult({ id: srcId }, r.ms, data.length > 0);
    if (!data.length) {
      failed.push({ source: { id: srcId }, error: '零命中' });
      return { status: 'fulfilled', source: { id: srcId }, data: null };
    }
    batchResults.push({ source: { id: srcId, name: a.title, kind: 'drpy' }, data });
    return { status: 'fulfilled', source: { id: srcId }, data };
  })();

  // ── 分批并发（惰性启动）──
  // 关键：进入该批次时才发起请求。提前收敛时后续批次根本不发起，
  // 避免在途请求占用连接池、拖慢同进程的后续请求。
  const cap = LIMITS.drpy;
  for (let i = 0; i < adapters.length; i += cap) {
    const batch = adapters.slice(i, i + cap);
    await Promise.allSettled(batch.map(runOne));

    // 收敛：drpy 层收够目标条数就收工
    const collected = batchResults.reduce((n, o) => n + (o.data || []).length, 0);
    if (collected >= DRPY_CONFIG.targetResults) break;
    if (Date.now() >= deadline) break;
  }

  return { ok: batchResults, failed, tried: adapters.length };
}

/**
 * 合并 CMS 与 drpy 两层的搜索结果
 *
 * ── 占比控制的正确语义 ──
 * 原始实现：cap = floor(cmsTotal * maxShare/(1-maxShare))
 *   问题：CMS 只命中 1 条时 cap=0 → drpy 结果被【全部丢弃】。
 *   这与"对抗源失效"的目标正好相反 —— CMS 越弱，越需要 drpy 顶上。
 *
 * 现在改为双约束：
 *   1. 占比上限：CMS 充足时，drpy 不超过 maxShare 比例（防止长尾源刷屏）
 *   2. 兜底下限：CMS 不足时，drpy 至少贡献 floor 条
 *      —— 保证"CMS 挂了仍有结果"，这是自持体系的核心价值
 */
function mergeLayerResults(cmsOk, drpyOk) {
  if (!drpyOk.length) return cmsOk;
  const cmsTotal = cmsOk.reduce((s, o) => s + (o.data || []).length, 0);
  const drpyTotal = drpyOk.reduce((s, o) => s + (o.data || []).length, 0);
  if (!drpyTotal) return cmsOk;

  // 占比上限（反推：drpy/(cms+drpy) <= maxShare）
  const ratioCap = Math.floor(cmsTotal * (DRPY_CONFIG.maxShare / (1 - DRPY_CONFIG.maxShare)));
  // 兜底下限：CMS 薄弱时 drpy 顶上，但不能无限（防长尾刷屏）
  const floorCap = DRPY_CONFIG.minShare;
  const cap = Math.max(0, Math.min(drpyTotal, Math.max(ratioCap, floorCap)));

  let used = 0;
  const kept = [];
  for (const o of drpyOk) {
    if (used >= cap) break;
    const room = cap - used;
    const slice = (o.data || []).slice(0, room);
    if (slice.length) {
      kept.push({ ...o, data: slice });
      used += slice.length;
    }
  }
  return [...cmsOk, ...kept];
}

async function runSearch(sources, wd) {
  const deadline = Date.now() + CONFIG.totalBudget;
  // 按后端去重后的搜索通道（每个通道 = 1 个独立内容库）
  const channels = groupByBackend(rankSources(sources));
  const ranked = channels.map((c) => c.primary);
  const startedAt = Date.now();

  // ── CMS 第一轮与 drpy 层【并行】发起 ──
  //
  // 关键修复：drpy 层原来串行排在 CMS 两轮之后，而 CMS 第一轮就会吃满
  // totalBudget(3000ms)，导致 drpy 层拿到的剩余预算为负 → 恒定贡献 0 条。
  // 现在两轮并行，各自独立计时，整体墙钟时间 = max(CMS, drpy) 而非相加。
  //
  // 提前收敛：CMS 侧收集够 targetResults 条即返回，不等最慢的源
  //
  // 并发策略：CMS 层全并发（实测 8/12/20 并发总耗时相近，并发不是瓶颈），
  //           但单源超时压到 searchSourceTimeout(1800ms) —— 慢源多数零产出，
  //           快速放弃比等满预算划算。
  //
  // 去重后：34 个源 → 24 个通道，通道数少于 Cloudflare 子请求预算（46），
  //         省下的名额留给 drpy 层 → 搜索广度和结果数量都上去。
  const TARGET = CONFIG.targetResults;
  const cmsPromise = fanOut(
    channels, (c, to) => fetchSearchChannel(c, wd, to), deadline,
    (n) => n >= TARGET,
    channels.length,                     // 全并发
    CONFIG.searchSourceTimeout,          // 单源超时压缩
  );
  const drpyPromise = runDrpySearch(wd, deadline);

  const [first, drpyRes] = await Promise.all([cmsPromise, drpyPromise]);

  // CMS 第二轮：对第一轮「超时或零命中」的通道，用剩余预算再搜一次
  // 关键：重试轮共用同一个 deadline，绝不新开预算窗口（否则总耗时失控）
  const needRetry = channels.filter((c) => {
    const got = first.ok.find((o) => o.source.id === c.primary.id
      || (c.backups || []).some((b) => b.id === o.source.id));
    if (!got) return true;                                  // 失败
    return (got.data || []).length === 0;                    // 零命中
  });
  let second = { ok: [], failed: [] };
  const remain = deadline - Date.now();
  // 只有当剩余预算足够跑完一轮快源时才重试；否则直接用已有结果返回
  // 且：若第一轮已提前收敛（结果已够），不再重试 —— 重试的价值是"补空"，
  // 不是"补多"，已有足够结果时重试只增加延迟
  if (needRetry.length && remain > 600 && !first.earlyDone) {
    // 重试只给剩余预算的 60%，且不超全局剩余
    const retryBudget = Math.min(remain * 0.6, remain);
    second = await fanOut(
      needRetry,
      (c, to) => fetchSearchChannel(c, wd, to),
      Date.now() + retryBudget,
    );
  }

  const allOk = mergeLayerResults([...first.ok, ...second.ok], drpyRes.ok);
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
      channelsTried: channels.length,
      dedupSaved: ranked.length - channels.length,
      sourcesOk: allOk.length,
      firstRoundOk: first.ok.length,
      earlyDone: first.earlyDone,
      retried: needRetry.length,
      retryOk: second.ok.length,
      failed: first.failed.length + second.failed.length,
      elapsedMs: Date.now() - startedAt,
      drpyTried: drpyRes.tried,
      drpyOk: drpyRes.ok.length,
      drpyFailed: drpyRes.failed.length,
      subrequestsUsed: BUDGET.used,
      subrequestLimit: BUDGET.limit,
    },
  };
}

/**
 * 多样性分配：按相关度分层，层内跨源轮流取条
 *
 * 两层约束（对标饭太硬的结果质量 + 数量）：
 *   1. 相关度分层优先：_rel 高的整层排在前面。
 *      修复记录：原来直接把所有条目按源分桶轮转 → 相关度被完全打乱，
 *      第一屏可能是《喜羊羊与灰太狼》这类噪音。
 *   2. 层内跨源轮转：同层内按源轮流取，保证多个源的结果都露脸
 *      （避免单一源刷屏，也让不同源的同名片线路能拼在一起 → 可播率更高）。
 *
 * 输入是已去重的合并列表（每条带 vod_id 前缀 srcId~realId）
 */
function diversify(merged, okGroups) {
  // ── 第 1 层：按相关度分档 ──
  const REL_TIERS = [100, 80, 60, 40, 20, 0];
  const tiers = REL_TIERS.map(() => []);
  for (const it of merged) {
    const rel = Number(it._rel || 0);
    let idx = REL_TIERS.findIndex((t) => rel >= t);
    if (idx < 0) idx = REL_TIERS.length - 1;
    tiers[idx].push(it);
  }

  const out = [];
  for (const tier of tiers) {
    if (!tier.length) continue;
    // 层内按源分桶
    //
    // 桶键用 _srcId（合并时记录的来源源 id）。
    // 修复记录：原来用 vod_id.split('~')[0]，但 diversify 跑在 stampSource 之前，
    // 此时 vod_id 还没有源前缀 → 全部落进 '_' 桶 → 跨源轮转从未生效。
    const buckets = new Map();
    for (const it of tier) {
      const sid = it._srcId || String(it.vod_id || '').split('~')[0] || '_';
      if (!buckets.has(sid)) buckets.set(sid, []);
      buckets.get(sid).push(it);
    }
    const order = [];
    for (const o of okGroups) {
      const sid = o.source.id;
      if (buckets.has(sid) && !order.includes(sid)) order.push(sid);
    }
    // 源未出现在 okGroups 里的（如 drpy 层用 id 前缀匹配）也纳入轮转
    for (const sid of buckets.keys()) {
      if (!order.includes(sid)) order.push(sid);
    }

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
  // 性能要求：只在「尚未体检过」的源上做一次，且与主请求并发执行，
  //           不阻塞本次响应（首轮结果可能含未体检源，下一轮即被剔除）
  //
  // 并发限制：体检请求走 ?ac=list，返回体大（分类表+条目数），
  //           高并发会和搜索请求抢连接池 → 集体超时。
  //           限流到 2 个并发，且排在搜索之后跑。
  const enabled = SOURCES.filter((s) => s.enabled !== false);
  const unscreened = enabled.filter((s) => !screenedSources.has(s.id) && !adultSources.has(s.id));
  if (unscreened.length) {
    // 标记为已筛查，避免并发重复筛查
    for (const s of unscreened) screenedSources.add(s.id);
    // 异步执行，不 await —— 不阻塞本次响应
    // 延后启动：等主请求的搜索请求先发出去，避免同源连接争抢
    setTimeout(() => {
      const limiter = new Limiter(LIMITS.screen);
      limiter.run(unscreened.map((s) => () => screenAdultSource(s, 4000).catch(() => false)))
        .catch(() => {});
    }, 0);
  }

  const sources = activeSources();

  // ── 详情：ids 内嵌源标识，路由回原源取数据 ──
  if (ids) {
    const parts = String(ids).split(',').map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const pid of parts) {
      const idx = pid.indexOf('~');
      const srcId = idx > 0 ? pid.slice(0, idx) : null;
      const realId = idx > 0 ? pid.slice(idx + 1) : pid;

      // drpy 层：id 形如 drpy_<adapterId>~<详情页URL>
      if (srcId && srcId.startsWith('drpy_')) {
        const adapterId = srcId.slice(5);
        const adapter = activeDrpyAdapters().find((a) => a.id === adapterId);
        if (!adapter) continue;
        try {
          const seed = getSeed(pid);
          const item = await drpyDetail(adapter, realId, seed);
          if (item && !isBlocked(item)) {
            out.push({ ...item, vod_id: `${srcId}~${item.vod_id}`, _source: adapter.title });
          }
        } catch (e) { /* 单条失败忽略 */ }
        continue;
      }

      const src = srcId ? sources.find((s) => s.id === srcId) : sources[0];
      if (!src) continue;
      try {
        const item = await fetchDetail(src, realId, CONFIG.sourceTimeout);
        // 详情同样过内容过滤（源可能在搜索索引正常、详情页却是成人内容）
        if (item && !isBlocked(item)) {
          out.push({ ...item, vod_id: `${src.id}~${item.vod_id}`, _source: src.name });
        }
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
    for (const it of result.list || []) cacheSeed(it);

    if (result.list && result.list.length) {
      await cacheSet(key, result, CONFIG.searchCacheTTL);
      // 长期快照：源站集体失效时的救命底牌。
      // 短期缓存过期后，若所有源同时挂掉，仍能返回此前成功的结果，
      // 而不是让用户看到空白（这正是「肥猫/道长接口经常失效」的痛点）。
      const payload = JSON.stringify(result);
      if (payload.length <= CONFIG.snapshotMaxBytes) {
        await cacheSet(`snap:${key}`, result, CONFIG.snapshotTTL);
      }
      return result;
    }

    // 本次零结果 → 查历史快照兜底
    const snap = await cacheGet(`snap:${key}`);
    if (snap && snap.list && snap.list.length) {
      return { ...snap, _fallback: 'snapshot', _note: '实时源无结果，返回历史快照' };
    }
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
    const vid = String(it.vod_id);
    if (vid.includes('~')) {
      // drpy 层结果自带 "drpy_<adapterId>~<url>" 前缀
      // 补上 _source 便于客户端溯源
      if (vid.startsWith('drpy_') && !it._source) {
        const owner = okGroups.find((o) => o.source.id && vid.startsWith(`${o.source.id}~`));
        if (owner) return { ...it, _source: owner.source.name };
      }
      return it;
    }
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
