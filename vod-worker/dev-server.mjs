/**
 * 本地开发服务器：在 Node 18+ 上直接运行 Worker 代码，无需 wrangler
 * 用法：node dev-server.mjs  →  http://127.0.0.1:8787
 */
import http from 'node:http';
import { handler } from './src/index.js';

const PORT = process.env.PORT || 8787;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}:${PORT}`);
  const body = req.method === 'POST' ? await readBody(req) : undefined;
  const request = new Request(url.href, {
    method: req.method,
    headers: req.headers,
    body,
  });
  try {
    const out = await handler.fetch(request, process.env, {});
    res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
    res.end(await out.text());
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 0, msg: String(e && e.message ? e.message : e) }));
  }
});

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[dev-server] http://127.0.0.1:${PORT}`);
  console.log(`[dev-server] 健康检查 http://127.0.0.1:${PORT}/health`);
});
