/**
 * 构建单文件产物 dist/worker-bundle.js
 *
 * 用途：Cloudflare 控制台的「粘贴代码」部署方式（dist/worker-bundle.js）
 * 与 wrangler 部署（src/index.js）保持同一份逻辑，避免两条部署路径漂移。
 *
 * 为什么必须可重复构建：原 dist 是一次性手工产物（入口文件已删除），
 * 改了 src/index.js 后 dist 不会同步 —— 实测发现 dist 里还留着含成人源的
 * 旧 SOURCES_JSON_BUNDLE，用户走粘贴路径部署就会中招。
 *
 * 用法：node build-dist.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'dist', 'worker-bundle.js');

const r = await build({
  entryPoints: [path.join(HERE, 'src', '_entry.mjs')],
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  target: 'es2022',
  outfile: OUT,
  logLevel: 'info',
  minify: true,          // 粘贴部署受 CF 单文件 1MB 限制，必须留余量
  legalComments: 'none',
  keepNames: true,       // 保留函数/变量名 → 构建自检才能定位关键标识符
});

// 构建后自检：校验**构建输入**的源清单（压缩后常量名会被 mangle，
// 从产物里正则提取不可靠 —— 改为校验 src/index.js 里的常量源）
//
// 检查两件事：
//   1. src/index.js 的 SOURCES_JSON_BUNDLE 不含成人源、全部 enabled=true
//   2. 产物里确实包含准入闸门函数（证明用的是新代码，不是旧产物）
const indexSrc = fs.readFileSync(path.join(HERE, 'src', 'index.js'), 'utf8');
const m = indexSrc.match(/const SOURCES_JSON_BUNDLE = ("(?:[^"\\]|\\.)*");/);
if (!m) {
  console.error('✗ src/index.js 里找不到 SOURCES_JSON_BUNDLE');
  process.exit(1);
}
const bundle = JSON.parse(JSON.parse(m[1]));
const ADULT = ['slapibf.com', 'chujia.cc', 'apiyutu.com', '155api.com',
  'apilsbzy1.com', 'apidanaizi.com', 'fhapi9.com', 'dadiapi.com',
  'vnzyz.com', 'xingba222.com', 'api.11bat.com', 'madouse.la'];
const leaked = bundle.filter((s) => ADULT.some((h) => String(s.url || '').includes(h)));
if (leaked.length) {
  console.error('✗ 源清单含成人源：' + leaked.map((s) => s.name).join(', '));
  process.exit(1);
}
const notEnabled = bundle.filter((s) => s.enabled !== true);
if (notEnabled.length) {
  console.error('✗ 源清单含未启用源：' + notEnabled.map((s) => s.name).join(', '));
  process.exit(1);
}
const text = fs.readFileSync(OUT, 'utf8');
if (!text.includes('sanitizeSourcePool') && !text.includes('ADULT_DENY_HOSTS')) {
  console.error('✗ 构建产物缺准入闸门（sanitizeSourcePool / ADULT_DENY_HOSTS）');
  process.exit(1);
}
console.log(`  源清单 ${bundle.length} 个，成人源 0，未启用源 0`);
console.log(`✓ 已构建 ${path.relative(HERE, OUT)}（${(fs.statSync(OUT).size / 1024).toFixed(1)} KB），成人源检查通过`);
