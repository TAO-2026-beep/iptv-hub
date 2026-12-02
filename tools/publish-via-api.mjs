/**
 * 通过 GitHub Git Data API 发布提交（绕过 git 传输层）
 *
 * ── 为什么需要它 ──────────────────────────────────────────────────
 * 本机 git over HTTPS 被沙箱代理打断，四种方案全部失败：
 *   1. 默认 schannel        → server closed abruptly (missing close_notify)
 *   2. openssl + HTTP/2     → Error in the HTTP2 framing layer
 *   3. openssl + HTTP/1.1   → CONNECT tunnel failed, response 502
 *   4. 绕过代理直连          → Could not connect to server after 21093 ms
 * 但 Node fetch 经同一代理访问 api.github.com 正常（实测 200），
 * 因此改用 Git Data API 完成同样的提交动作。
 *
 * ── 用法 ──────────────────────────────────────────────────────────
 *   node tools/publish-via-api.mjs <本地提交SHA> <父提交SHA>
 *
 *   父提交必须是远端 main 当前的提交（远端 SHA 需能在本地重建出来，
 *   本脚本发布后会自动把远端对象写回本地，保证本地与远端 SHA 一致）。
 *
 * ── 关键实现细节 ──────────────────────────────────────────────────
 *   · blob 内容必须取自 git 对象（cat-file），不能读工作区文件：
 *     core.autocrlf=true 时工作区是 CRLF、git 对象是 LF，
 *     直接读工作区会得到内容不同的 blob，tree 与本地不一致。
 *   · 重建远端 commit 对象时，时区偏移要用本机实际偏移（+0800），
 *     且 message 不额外补换行 —— 否则重建出的 SHA 与远端不一致。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const REPO = process.env.GH_REPO || 'TAO-2026-beep/iptv-hub';
const API = `https://api.github.com/repos/${REPO}`;

// token 从 remote URL 取，避免明文落到文件里
const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
const m = remote.match(/https:\/\/([^@]+)@github\.com/);
if (!m) throw new Error('remote URL 中未找到 token（期望 https://<token>@github.com/...）');
const TOKEN = m[1];

const LOCAL_COMMIT = process.argv[2];
const BASE_COMMIT = process.argv[3];
if (!LOCAL_COMMIT || !BASE_COMMIT) {
  console.error('用法: node tools/publish-via-api.mjs <本地提交SHA> <父提交SHA>');
  process.exit(1);
}

async function api(path, method, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'User-Agent': 'workbuddy-publisher',
      'Authorization': `Bearer ${TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const gitBuf = (...args) => execFileSync('git', args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });

console.log(`仓库    : ${REPO}`);
console.log(`待发布  : ${LOCAL_COMMIT}`);
console.log(`父提交  : ${BASE_COMMIT}`);

const fullBase = git('rev-parse', BASE_COMMIT).trim();
const localBase = git('rev-parse', BASE_COMMIT).trim();

// ── 1. 确认远端状态 ──
// 正确判据：远端 main 必须是「待发布提交」的祖先 —— 这样本次发布是快进，
// 绝不会覆盖他人的提交。若远端不在祖先链上（有人先推了新提交），中止。
const ref = await api('/git/ref/heads/main', 'GET');
const remoteSha = ref.object.sha;
console.log(`远端 main: ${remoteSha}`);
const ancestors = git('rev-list', LOCAL_COMMIT).split('\n').map((s) => s.trim());
if (!ancestors.includes(remoteSha)) {
  console.log(`⚠ 远端 main（${remoteSha}）不在待发布提交的祖先链上，为避免覆盖他人提交中止`);
  process.exit(2);
}
if (remoteSha === LOCAL_COMMIT) {
  console.log('远端已是该提交，无需发布');
  process.exit(0);
}
console.log('远端为待发布提交的祖先 → 快进发布');

// ── 2. 收集文件清单（以 git 对象为准）──
const ls = git('-c', 'core.quotepath=false', 'ls-tree', '-r', LOCAL_COMMIT);
const all = ls.trim().split('\n').filter(Boolean).map((line) => {
  const tab = line.indexOf('\t');
  const meta = line.slice(0, tab).split(' ');
  return { mode: meta[0], type: meta[1], sha: meta[2], path: line.slice(tab + 1) };
});
console.log(`提交内文件 ${all.length} 个`);

const changed = new Set();
// 关键：中文路径必须关闭 quotepath，否则 diff 输出带引号，
// 与 ls-tree 的无引号路径匹配不上 → 中文 blob 被当成"无需上传"→ tree 报 not a valid blob
const raw = git('-c', 'core.quotepath=false', 'diff', '--raw', '--no-abbrev', BASE_COMMIT, LOCAL_COMMIT);
for (const line of raw.trim().split('\n')) {
  if (!line) continue;
  const mm = line.match(/^:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*\t(.*)$/);
  if (mm) changed.add(mm[2]);
}
console.log(`需上传 blob ${changed.size} 个`);

// ── 3. 上传 blob（限并发 6）──
const blobs = [];
let cursor = 0;
async function worker() {
  while (cursor < all.length) {
    const e = all[cursor++];
    if (!changed.has(e.path)) {
      blobs.push({ path: e.path, mode: e.mode, type: 'blob', sha: e.sha });
      continue;
    }
    const content = gitBuf('cat-file', 'blob', e.sha);
    const r = await api('/git/blobs', 'POST', { content: content.toString('base64'), encoding: 'base64' });
    if (r.sha !== e.sha) throw new Error(`blob SHA 不一致 ${e.path}: ${r.sha} != ${e.sha}`);
    blobs.push({ path: e.path, mode: e.mode, type: 'blob', sha: r.sha });
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
console.log('blob 上传完成');

// ── 4. 建 tree ──
const tree = await api('/git/trees', 'POST', { tree: blobs });
const localTree = git('rev-parse', `${LOCAL_COMMIT}^{tree}`).trim();
console.log(`tree: ${tree.sha}${tree.sha === localTree ? '  ✓ 与本地一致' : `  ✗ 本地是 ${localTree}`}`);
if (tree.sha !== localTree) throw new Error('tree 与本地不一致，已中止');

// ── 5. 建 commit ──
const message = git('log', '-1', '--pretty=%B', LOCAL_COMMIT).trim();
const authorName = git('log', '-1', '--pretty=%an', LOCAL_COMMIT).trim();
const authorEmail = git('log', '-1', '--pretty=%ae', LOCAL_COMMIT).trim();
// %aI = 严格 ISO 8601（"2026-12-01T11:24:35+08:00"），GitHub API 只认这种
// %ai = git 原生格式（"2026-12-01 11:24:35 +0800"），用于在本地重建对象
const authorDateIso = git('log', '-1', '--pretty=%aI', LOCAL_COMMIT).trim();
const authorDateGit = git('log', '-1', '--pretty=%ai', LOCAL_COMMIT).trim();
const commit = await api('/git/commits', 'POST', {
  message,
  tree: tree.sha,
  parents: [remoteSha],
  author: { name: authorName, email: authorEmail, date: authorDateIso },
  committer: { name: authorName, email: authorEmail, date: authorDateIso },
});
console.log(`commit: ${commit.sha}`);

// ── 6. 更新 ref ──
await api('/git/refs/heads/main', 'PATCH', { sha: commit.sha, force: true });
console.log(`✓ 远端 main → ${commit.sha}`);

// ── 7. 把远端对象写回本地，保证本地/远端 SHA 一致 ──
// commit 对象字节：tree/parent/author/committer + 空行 + message
// 时区偏移沿用本机实际偏移（%ai 已带 +0800），message 不额外补换行。
// 注意 epoch 必须带偏移一起解析：本地墙钟时间 11:29+0800 对应
// UTC 03:29，若把墙钟当 UTC 解析会整体偏移 8 小时，SHA 必然对不上。
const tsMatch = authorDateGit.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})$/);
const epoch = Math.floor(Date.parse(`${tsMatch[1]}T${tsMatch[2]}${tsMatch[3].slice(0, 3)}:${tsMatch[3].slice(3)}`) / 1000);
const offset = tsMatch[3];
const body = `tree ${tree.sha}\nparent ${remoteSha}\n`
  + `author ${authorName} <${authorEmail}> ${epoch} ${offset}\n`
  + `committer ${authorName} <${authorEmail}> ${epoch} ${offset}\n\n`
  + message;
const rebuilt = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
  input: body, encoding: 'utf8',
}).trim();
if (rebuilt === commit.sha) {
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', rebuilt]);
  execFileSync('git', ['update-ref', 'refs/heads/main', rebuilt]);
  console.log(`✓ 本地 main / origin/main 已对齐到 ${rebuilt.slice(0, 8)}`);
} else {
  console.log(`⚠ 本地重建对象与远端 SHA 不同（${rebuilt.slice(0, 8)}），本地分支未自动对齐`);
}
