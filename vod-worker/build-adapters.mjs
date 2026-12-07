/**
 * 生成 Worker 可消费的适配器清单（纯 JSON，无可执行代码）
 *
 * 产物：drpy_adapters.json
 *   { generatedAt, count, adapters: [ {id,title,host,searchUrl,search:{mode,list,title,pic,remark,link}, timeout, encoding} ] }
 *
 * 同时注入 src/drpy-layer.mjs 的 __DRPY_ADAPTERS_BUNDLE__ 占位符
 *   —— 不注入的话，Cloudflare 部署后 DRPY_ADAPTERS=[]，drpy 层是死代码。
 *   （env.DRPY_ADAPTERS_JSON 仍可覆盖，但 CI 部署路径不依赖它）
 *
 * Worker 侧只读这份 JSON，不带任何源脚本 → 云端零求值风险、体积小（~50KB）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transpileAll } from './src/transpile-drpy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const { adapters, stats } = transpileAll();

// 只保留运行必需的字段
const slim = adapters.map((a) => ({
  id: a.id,
  title: a.title,
  host: a.host,
  searchUrl: a.searchUrl,
  search: {
    mode: a.search.mode,
    list: a.search.list,
    title: a.search.title,
    pic: a.search.pic,
    remark: a.search.remark,
    link: a.search.link,
    // 重放模式：搜索段是 js: 片段时保留源码
    // （不含 code 的重放适配器无法执行，会静默变成死代码）
    ...(a.search.mode === 'replay' ? { code: a.search.code } : {}),
  },
  timeout: a.timeout,
  encoding: a.encoding,
  detailUrl: a.detailUrl,
  detail: a.detail || null,
}));

const out = {
  generatedAt: new Date().toISOString(),
  count: slim.length,
  stats,
  adapters: slim,
};

const dest = path.join(HERE, 'drpy_adapters.json');
fs.writeFileSync(dest, JSON.stringify(out, null, 1), 'utf8');
console.log(`已生成 ${dest}`);
console.log(`  适配器 ${slim.length} 个（html ${stats.htmlMode} / json ${stats.jsonMode}）`);
console.log(`  体积 ${(fs.statSync(dest).size / 1024).toFixed(1)} KB`);

// ── 注入 bundle 到 drpy-layer.mjs ──
//
// 用 Base64 而不是 JSON 字符串字面量：
//   适配器里含 js: 代码片段（带换行、单双引号混合、中文注释），
//   直接内联成 JS 字面量会被转义规则击穿（实测 SyntaxError）。
//   Base64 只含 [A-Za-z0-9+/=]，零转义风险。
//
// 整行正则替换 → 幂等：重复构建结果一致。
const layerPath = path.join(HERE, 'src', 'drpy-layer.mjs');
const layerSrc = fs.readFileSync(layerPath, 'utf8');
const bundleB64 = Buffer.from(JSON.stringify(out), 'utf8').toString('base64');

const BUNDLE_RE = /^const DRPY_ADAPTERS_BUNDLE_B64 = .*;$/m;
if (!BUNDLE_RE.test(layerSrc)) {
  console.error('✗ drpy-layer.mjs 中找不到 "const DRPY_ADAPTERS_BUNDLE_B64 = ...;" 声明行，请人工确认。');
  process.exit(1);
}
const injected = layerSrc.replace(
  BUNDLE_RE,
  `const DRPY_ADAPTERS_BUNDLE_B64 = ${JSON.stringify(bundleB64)};`,
);
fs.writeFileSync(layerPath, injected, 'utf8');
const kb = (Buffer.byteLength(bundleB64, 'utf8') / 1024).toFixed(1);
console.log(`已注入 bundle 到 src/drpy-layer.mjs（base64 ${kb} KB，${slim.length} 个适配器）`);
