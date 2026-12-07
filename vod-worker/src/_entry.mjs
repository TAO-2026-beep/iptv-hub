/**
 * 单文件产物的入口包装 —— 仅供 esbuild 打包 dist/worker-bundle.js 使用
 *
 * 为什么需要它：Cloudflare 控制台的「粘贴代码」部署方式不接受 ESM import，
 * 必须打成单文件 IIFE。原 dist 是用一份已删除的 _entry.mjs 构建的，
 * 导致改了 src 之后 dist 无法重建（产物与源码漂移）。
 * 现在把入口固化进仓库，dist 变成可重复构建的产物。
 */
import { handler } from './index.js';

export default handler;
