# 云端聚合层 —— 自持点播服务

> 目标：搜索结果的数量、速度、质量三项目标，全部由自己的仓库 + 自己的云端运行时掌控，不依赖任何人的 jar。

---

## 一、这套东西是什么

一个跑在 Cloudflare Workers 上的标准 CMS v10 接口服务。客户端只填一个 `type: 1` 的地址，**不需要 jar、不需要内置 JS 引擎、不需要任何人的解析器**。

所有源站解析逻辑在云端完成，服务端负责并发搜索、去重合并、结果缓存、源健康熔断。源码在你自己仓库，规则你自己改，改完 `git push` 就生效。

## 二、目录构成

- `src/index.js` —— 服务主逻辑（Cloudflare Workers，标准 Web API）
- `dev-server.mjs` —— 本地开发服务器，Node 直接跑同一份代码，无需 wrangler
- `test.mjs` —— 16 项本地验证（接口、缓存、去重、路由、容错、耗时）
- `diagnose.mjs` —— 逐源诊断工具，排查某个源为什么不工作
- `check_sources.py` —— 源池巡检器，产出启用清单与巡检报告
- `sources.candidates.json` —— 候选源全集（15 个）
- `sources.json` —— 启用清单（由巡检自动生成，Worker 运行时读取）
- `sources-report.md` —— 巡检报告，含每个源未启用的原因
- `gen_cloud_config.py` —— 生成客户端配置
- `tvbox-cloud.json` —— 生成的客户端配置（spider 为空，零 jar 依赖）
- `wrangler.toml` —— Cloudflare 部署配置

## 三、本地验证（不需要部署）

```bash
cd worker
node test.mjs          # 16 项验证
node diagnose.mjs      # 逐源体检
python check_sources.py --probe 战狼2
```

`dev-server.mjs` 可以把服务跑在本机 `http://127.0.0.1:8787`，用客户端直接填这个地址测试。

## 四、部署到 Cloudflare（唯一需要你账号的一步）

前置：注册 Cloudflare（免费版够用），在 Workers & Pages 里创建一个 Worker，名称填 `vod-cloud`。

### 方式 A：网页控制台（最简单）

1. Cloudflare 控制台 → Workers & Pages → 创建 Worker → 名称 `vod-cloud` → 部署
2. 进入该 Worker → 设置 → 变量和机密 → 新增变量：
   - 名称 `SOURCES_JSON`
   - 值：把 `sources.json` 的内容整个粘贴进去（一个 JSON 数组）
3. Worker → 编辑代码 → 把 `src/index.js` 全文粘贴进在线编辑器 → 部署

### 方式 B：命令行（适合反复更新）

```bash
cd worker
npm i -g wrangler
wrangler login
wrangler deploy --name vod-cloud --var "SOURCES_JSON:$(cat sources.json | python -c 'import json,sys;print(json.dumps(json.load(sys.stdin)))')"
```

部署完成后拿到地址，形如 `https://vod-cloud.<你的子域>.workers.dev`。

### 方式 C：完全自动化（仓库自己管自己）

在仓库 Settings → Secrets and variables → Actions 里加三个机密：

- `CLOUDFLARE_API_TOKEN` —— Cloudflare 的 API Token（权限：Workers Scripts 编辑 + Account 设置读取）
- `CLOUDFLARE_ACCOUNT_ID` —— 账户 ID
- `CLOUDFLARE_SUBDOMAIN` —— 你的 workers.dev 子域，可选

配好后 `.github/workflows/vod-cloud.yml` 会自动完成：**每日巡检 → 提交源清单 → 重新部署 → 线上验证**。

## 五、客户端配置

```bash
python gen_cloud_config.py --api-url https://vod-cloud.<你的子域>.workers.dev/api.php/provide/vod/
```

生成的 `tvbox-cloud.json` 里 `spider` 字段是**空字符串**——客户端不会去下载任何解析器包。点播源只有一个 `type: 1` 的云端聚合源，直播线路继承你已有的 iptv-hub 自建线路。

把这个文件传到你的 GitHub，客户端填它的 raw 地址即可。

## 六、接口速查

- 首页：`/api.php/provide/vod/?ac=list` —— 返回合并后的分类表与首屏推荐
- 搜索：`/api.php/provide/vod/?wd=关键词` —— 并发搜全部源，去重合并
- 分类：`/api.php/provide/vod/?ac=list&t=1&pg=1` —— 各源同一分类合并
- 详情：`/api.php/provide/vod/?ac=detail&ids=源id~影片id` —— 按源路由回原站取
- 健康：`/health` —— 每个源的存活状态、耗时、分类数、条目数、搜索探针命中数

`ids` 里的 `源id~影片id` 是聚合层给每个条目打的来源标记，详情请求据此路由回原站。这是多源聚合必须的一环，否则客户端拿到 ID 不知道该问谁。

## 七、性能设计（实测数据）

- 全局时间预算 3500ms：任何单源都不得拖垮整体，超时即用已有结果返回
- 单源超时上限 6000ms，取 `min(单源上限, 剩余预算)`
- 搜索结果缓存 600 秒，首页与分类缓存 1800 秒
- 失效源熔断：连续失败 3 次冷却 30 分钟，期间自动跳过
- 实测：首屏 37 条 / 1106ms，搜索 1347ms，缓存命中 0ms

## 八、日常维护

源站会死，这是常态。维护动作只有一个：**巡检**。

`check_sources.py` 每天跑一遍全部候选源，对每个源测两项（分类总量 + 搜索探针命中），判定规则是「活着 + 搜索有命中 + 响应够快」，通过的进入启用清单，不通过的写进报告并注明原因。

在 GitHub Actions 里跑（境外 IP，能访问本机直连被限的源），巡检结果自动提交，Worker 随即按新清单重新部署。**你不需要手动做任何事。**

本机跑巡检时，因为国内 IP 限制，非凡、量子、光速、金鹰、U酷等源会超时或 403，报告会标出来——这不代表源失效，只代表本机不可达。以 Actions 的结果为准。

## 九、故障排查

- 搜索结果少 → 看 `/health` 哪个源 `searchHit` 是 0，那个源的搜索接口要么改了参数要么被限
- 搜索超时 → 某个源慢拖累整体，巡检报告里的 `ms` 会暴露；把该源从 `sources.json` 里去掉
- 分类页空白 → 各站分类体系不同，合并后某个 `type_id` 在部分源为空属正常，首页和搜索不受影响
- 客户端搜不到 → 确认填的是 `type: 1` 且地址以 `/api.php/provide/vod/` 结尾，末尾斜杠不能少

## 十、这套方案的边界

云端聚合解决的是「自主可控 + 搜索广度」，解决不了两件事：

1. **需要私有 App 签名的源**（饭太硬的 49 个 Guard 类里有一半是这类）——这些只能逆向，服务端也一样做不了
2. **4K 弹幕源**（玩偶、光影、奶酪）——涉及播放器侧弹幕注入，不是 CMS 协议能承载的

这两块建议保留他的配置作为长尾补充，做法是双轨并存：主轨用 `tvbox-cloud.json`，辅轨用原来的 `tvbox.json`，客户端随时切换。长期看，主轨覆盖度上来后，辅轨只承担长尾。
