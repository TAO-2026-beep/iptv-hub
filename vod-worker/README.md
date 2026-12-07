# 云端聚合层 —— 自持点播服务

> 目标：搜索结果的数量、速度、质量三项目标，全部由自己的仓库 + 自己的云端运行时掌控，不依赖任何人的 jar。

---

## 一、这套东西是什么

一个跑在 Cloudflare Workers 上的标准 CMS v10 接口服务。客户端只填一个 `type: 1` 的地址，**不需要 jar、不需要内置 JS 引擎、不需要任何人的解析器**。

所有源站解析逻辑在云端完成，服务端负责并发搜索、去重合并、结果缓存、源健康熔断、失效兜底。源码在你自己仓库，规则你自己改，改完推送就生效。

**双源层架构**：

- **CMS 层** —— 苹果CMS 采集站，分类/首页/搜索/详情齐全，是条目库主力
- **drpy 层** —— drpy2 规则转译成的适配器（92 个），只参与搜索，**搜索精度显著高于 CMS 层**（CMS 的 `?wd=` 是数据库 LIKE 模糊匹配，搜「杀破狼」会返回所有含「杀」字的条目，真正匹配的作品被挤出前 20）

两层的配比是刻意设计的：drpy 层占比上限 0.75，CMS 只做兜底。因为实测下来，drpy 层才是「搜得到且搜得准」的主力。

## 二、目录构成

**运行时代码**（`src/`）

- `index.js` —— 服务主逻辑（Cloudflare Workers，标准 Web API）
- `drpy-layer.mjs` —— drpy 第二源层：适配器清单、搜索、详情、Workers 版 MiniDom 解析引擎
- `drpy-replay.mjs` —— 重放执行器：把 `js:` 代码片段放进沙箱运行，支撑 23 个无法静态转译的详情源
- `transpile-drpy.mjs` —— drpy2 规则 → 适配器，输出声明式 / 重放 / 嗅探三种详情形态
- `selector.mjs` —— 选择器语义基准实现（对齐 hipy `htmlParser.py`，Node 侧用 cheerio）
- `budget.mjs` —— Cloudflare 子请求预算记账（单次调用 50 次硬上限）
- `limiter.mjs` —— 并发限流（分批并发，避免连接池排队与同 IP 限流）
- `cache.mjs` —— Cache API 封装（键合法性收口，见第七节）

**测试**（共 457 项，全部本地可跑）

- `test.mjs` —— 24 项集成测试（分类 / 首页 / 搜索 / 详情 / 容错）
- `test-selector.mjs` —— 31 项选择器语义（对齐 hipy 权威实现）
- `test-parity.mjs` —— 280 项双引擎一致性（Node cheerio ↔ Workers MiniDom 必须逐项相同）
- `test-drpy-layer.mjs` —— 21 项 drpy 层语义
- `test-filter.mjs` —— 84 项成人内容过滤回归
- `test-cache.mjs` —— 17 项 Cache API 行为回归（含 workerd 键校验语义模拟）

**工具与运维**

- `build-adapters.mjs` —— 从 drpy2 脚本转译出适配器并注入 bundle
- `check_sources.py` —— 源池巡检器，含**源级成人判定**
- `probe-drpy-cloud.mjs` —— drpy 适配器可达性探测（需境外 IP，产出带命中权重的启用清单）
- `deploy.sh` / `deploy.bat` / `deploy-login.sh` —— 一键部署
- `wrangler.toml` —— Cloudflare 部署配置
- `dist/worker-bundle.js` —— 单文件产物，可直接粘贴进 Cloudflare 控制台

## 三、本地验证（不需要部署）

```bash
cd worker
npm ci                 # 严格按 package-lock.json 安装
npm test               # 457 项全跑
npm run test:unit      # 仅单元测试
npm run test:integration
```

单独跑：

```bash
node test-selector.mjs      # 选择器语义
node test-parity.mjs        # 双引擎一致性
node test-filter.mjs        # 成人内容过滤
node test-cache.mjs         # 缓存层
node test.mjs               # 端到端
```

源池巡检与 drpy 探测：

```bash
python check_sources.py --probe 战狼2,庆余年,流浪地球 --timeout 15 --max-ms 6000
node probe-drpy-cloud.mjs --kw 战狼2,庆余年,流浪地球,三体 --conc 8
```

## 四、部署到 Cloudflare

### 方式 A：一键脚本（推荐，最快）

1. 复制 `.env.example` 为 `.env`，填入两个值：
   - `CLOUDFLARE_API_TOKEN` —— Cloudflare 控制台 → My Profile → API Tokens → Create Token，模板选 "Edit Cloudflare Workers"，再补一项 Account → Account Settings → Read
   - `CLOUDFLARE_ACCOUNT_ID` —— Cloudflare 控制台 → Workers & Pages 页面右侧直接复制
2. 双击 `deploy.bat`（或在 Git Bash 里跑 `bash deploy.sh`）

脚本会自动读取 `sources.json` 与 `drpy_enabled.json`、安装依赖、调用 wrangler 发布。成功后会打印接口地址。

### 方式 B：浏览器授权（不想配密钥）

运行 `bash deploy-login.sh`，浏览器弹出后点 Allow 即可，凭据存在本机 `~/.wrangler`。

### 方式 C：完全自动化（推荐长期用这个）

在仓库 Settings → Secrets and variables → Actions 里加三个 secret：

- `CLOUDFLARE_API_TOKEN` —— 同上
- `CLOUDFLARE_ACCOUNT_ID` —— 同上
- `CLOUDFLARE_SUBDOMAIN` —— 你的 workers.dev 子域，可选

配好后 `.github/workflows/vod-cloud.yml` 自动完成：**测试门禁 → 每日巡检 → 提交源清单 → 重新部署 → 线上验证**。你不需要手动做任何事。

工作流的作业链是 `test → check → drpy-probe → deploy → verify`，**测试不过就不会部署**；缺部署密钥时会显式告警并写进作业摘要，不会让绿灯被误读成「已部署」。

### 方式 D：完全不装工具

把 `dist/worker-bundle.js` 的全部内容粘贴进 Cloudflare 控制台（Workers & Pages → 你的 Worker → 编辑代码 → 部署），再在「变量和机密」里加：

- `SOURCES_JSON` —— `sources.json` 的完整内容（一个 JSON 数组）
- `DRPY_ENABLED` —— `drpy_enabled.json` 的完整内容

部署后拿到地址，形如 `https://vod-cloud.<你的子域>.workers.dev`。

## 五、客户端配置

接口地址（客户端填这个，`type: 1`）：

```
https://vod-cloud.<你的子域>.workers.dev/api.php/provide/vod/
```

末尾斜杠不能少。生成的客户端配置里 `spider` 字段是**空字符串**——客户端不会去下载任何解析器包。

## 六、接口速查

- 首页：`/api.php/provide/vod/?ac=list` —— 合并后的分类表与首屏推荐
- 搜索：`/api.php/provide/vod/?wd=关键词` —— 两层并发搜，去重合并
- 分类：`/api.php/provide/vod/?ac=list&t=1&pg=1` —— 各源同一分类合并
- 详情：`/api.php/provide/vod/?ac=detail&ids=源id~影片id` —— 按源路由回原站取
- 健康：`/health` —— 每个源的存活状态、耗时、分类数、条目数、搜索探针命中数

`ids` 里的 `源id~影片id` 是聚合层给每个条目打的来源标记（drpy 层为 `drpy_<适配器id>~<详情页URL>`），详情请求据此路由回原站。这是多源聚合必须的一环，否则客户端拿到 ID 不知道该问谁。

## 七、性能与抗失效设计

**时间预算**

- 全局时间预算 2200ms，单源超时压到 1800ms
- **提前收敛**：收集够 20 条立刻返回，不等最慢的源；未发起的批次根本不发起（惰性启动），避免在途请求占用连接池
- 实测：杀破狼 1876ms/8 条、庆余年 1821ms/21 条、流浪地球 1494ms/13 条、三体 1601ms/18 条、甄嬛传 1858ms/12 条、盗墓笔记 1564ms/25 条，平均约 1700ms

**子请求预算**

Cloudflare 免费版单次调用最多 50 个子请求，超限整次请求 500。`budget.mjs` 显式记账，用量超出即抛专用错误（不计入熔断失败次数），实测单次搜索只用 9~18 次。

**并发限流**

分批并发（CMS 5 / drpy 6 / 源级体检 3），批内并发、批间串行。早期版本全量并发导致约 20 个在途请求打满连接池，全部排队超时，结果从 22 条掉到 4 条。

**缓存层**

搜索缓存 600 秒，首页与分类缓存 1800 秒，历史快照 3 天。

> **关键教训**：Cloudflare Cache API 只接受 `http(s)` scheme 的键。早期版本直接传裸业务键（`'adult:list'`、`'search:杀破狼'`），workerd 抛 `TypeError: Invalid URL`，而外层 `catch {}` 静默吞掉 —— **云端缓存 100% 失效，每次请求都重打全部源站，且线上零报错**。Node 环境没有 `caches` 全局对象，本地永远测不到。现已统一收口到 `cache.mjs` 的 `cacheKey()`，并用 `test-cache.mjs` 模拟 workerd 键校验做回归。

**熔断与抗源失效**（这是「源经常失效」问题的正面回答）

- 连续失败 3 次 → 冷却 30 分钟，期间直接跳过该源
- **熔断状态持久化到 Cache API**：Worker 的 isolate 随时会被回收重建，纯内存状态等于「每次请求都忘了哪些源已经坏了」。持久化后实例重建仍记得坏源，冷却期内不再重打
- **熔断是硬约束，不回退**：早期版本在全部源被熔断时会回退到全量源池，等于把刚判定失效的坏源全部重打一遍，熔断形同虚设。现改为全熔断时返回空集
- **历史快照兜底**：源集体失效时返回 3 天内的历史搜索结果（响应带 `_fallback: 'snapshot'`），而不是让用户看到空白
- 成人源整源拉黑：分类表里成人/擦边分类占比 > 25% 的源整体排除（比逐条过滤更彻底）

**成人内容零泄漏**

- 分类词库 106 条，条目词库 244 条，判定大小写不敏感（否则「东南亚AV」这类会漏网）
- 三级过滤：分类表级 → 条目级 → 上下文级
- CI 里有「线上结果成人内容零泄漏」断言，构建期与运行期双重兜底

## 八、日常维护

源站会死，这是常态。维护动作只有一个：**巡检**。

`check_sources.py` 每天跑一遍全部候选源，对每个源测分类总量 + 搜索探针命中 + 响应耗时，判定规则是「活着 + 非成人源 + 搜索有命中 + 响应够快」，通过的进入启用清单，不通过的写进报告并注明原因。

`probe-drpy-cloud.mjs` 专门探测 drpy 适配器的可达性，产出带命中权重的启用清单。Worker 端按权重择优，受 50 子请求硬限制约束。

两者都在 GitHub Actions 里跑（境外 IP，能访问本机直连被限的源），巡检结果自动提交，Worker 随即按新清单重新部署。

> 本机跑巡检会严重低估可达源数：以「非凡影视」为例，本机测是 HTTP 403，境外节点实测 558ms 且搜索命中 8 条。**以 Actions 的结果为准。**

## 九、故障排查

- 搜索结果少 → 看 `/health` 哪个源 `searchHit` 是 0，那个源的搜索接口要么改了参数要么被限
- 搜索超时 → 某个源慢拖累整体，巡检报告里的 `ms` 会暴露；把该源从 `sources.json` 里去掉
- 分类页空白 → 各站分类体系不同，合并后某个 `type_id` 在部分源为空属正常，首页和搜索不受影响
- 客户端搜不到 → 确认填的是 `type: 1` 且地址以 `/api.php/provide/vod/` 结尾，末尾斜杠不能少
- 线上结果标题/备注全空 → 选择器 `Text` 取值失效，查 `selector.mjs` 与 cheerio 版本（历史踩坑见第七节缓存层那段同类问题）
- CI 绿灯但线上没更新 → 看 deploy 作业的告警，通常是缺 `CLOUDFLARE_API_TOKEN` secret

## 十、这套方案的边界

云端聚合解决不了两件事：

1. **需要私有 App 签名的源**（饭太硬的 49 个 Guard 类里有一半是这类）——这些只能逆向，服务端也一样做不了
2. **4K 弹幕源**（玩偶、光影、奶酪）——涉及播放器侧弹幕注入，不是 CMS 协议能承载的

这两块建议保留他的配置作为长尾补充，做法是双轨并存：主轨用云端聚合配置，辅轨用原配置，客户端随时切换。长期看，主轨覆盖度上来后，辅轨只承担长尾。

另一个边界要说清楚：Cloudflare 的缓存**不跨数据中心复制**，命中效果取决于用户所在的机房，境外用户与国内用户看到的缓存命中率会不同。
