#!/usr/bin/env node
/**
 * 搜索链路端到端实测（本地）
 *
 * 用真实源跑完整搜索，输出：
 *   - 耗时、结果数、通道数、去重省了多少
 *   - 结果质量：前 N 条的精确匹配率、跨源分布
 *   - 子请求用量
 *
 * 用法：node e2e-search.mjs [关键词...]
 */
import fs from 'node:fs';

const SOURCES = JSON.parse(fs.readFileSync(new URL('./sources.json', import.meta.url), 'utf8'));
const WORDS = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['杀破狼', '庆余年', '流浪地球', '三体', '甄嬛传'];

const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

async function getJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' },
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error('返回非 JSON'); }
  } finally { clearTimeout(timer); }
}

// 后端指纹（与 Worker 侧一致）
function fp(s) {
  const c = Number(s.classes || 0), t = Number(s.total || 0);
  if (!c && !t) return null;
  return `${c}#${t}`;
}
function group(list) {
  const m = new Map();
  for (const s of list) {
    const k = fp(s);
    if (!k) { m.set(`solo:${s.id}`, [s]); continue; }
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(s);
  }
  const out = [];
  for (const arr of m.values()) {
    arr.sort((a, b) => (a.ms || 9999) - (b.ms || 9999));
    out.push({ primary: arr[0], backups: arr.slice(1) });
  }
  return out;
}

// 相关度（与 Worker 侧一致）
function relOf(name, kw) {
  const lower = String(name).toLowerCase();
  const k = kw.toLowerCase();
  if (lower.includes(k)) return 100;
  if (lower.startsWith(k)) return 80;
  const parts = [k];
  for (let i = 0; i + 2 <= k.length; i++) parts.push(k.slice(i, i + 2));
  const hit = parts.filter((p) => lower.includes(p)).length;
  return hit === parts.length ? 60 : hit > 0 ? hit * 20 : 0;
}
function splitKeyword(kw) {
  const out = [kw];
  if (kw.length >= 2) for (let i = 0; i + 2 <= kw.length; i++) out.push(kw.slice(i, i + 2));
  return [...new Set(out)];
}
const relOf2 = (name, kw) => {
  const lower = String(name).toLowerCase();
  const k = kw.toLowerCase();
  if (lower.includes(k)) return 100;
  if (lower.startsWith(k)) return 80;
  const parts = splitKeyword(k);
  const hit = parts.filter((p) => lower.includes(p)).length;
  return hit === parts.length ? 60 : hit > 0 ? hit * 20 : 0;
};

const channels = group(SOURCES);
console.log(`源池 ${SOURCES.length} 个 → 独立搜索通道 ${channels.length} 个（去重省 ${SOURCES.length - channels.length} 个子请求名额）\n`);

for (const wd of WORDS) {
  const t0 = Date.now();
  let used = 0;
  const results = await Promise.all(channels.map(async (ch) => {
    const attempts = [ch.primary, ...ch.backups];
    for (const src of attempts) {
      try {
        used += 1;
        const d = await getJson(`${src.url}?wd=${encodeURIComponent(wd)}`, 2500);
        const list = (d.list || []).filter((x) => x && x.vod_name);
        return { src, list };
      } catch (e) { /* 试下一个域名 */ }
    }
    return null;
  }));
  const ok = results.filter(Boolean);
  const elapsed = Date.now() - t0;

  // 去重合并
  const map = new Map();
  let ord = 0;
  for (const r of ok) {
    for (const it of r.list) {
      const rel = relOf2(it.vod_name, wd);
      if (rel <= 0) continue;
      const key = String(it.vod_name).replace(/[（(\[【].*?[)）\]】]/g, '').replace(/\s+/g, '');
      if (!map.has(key)) map.set(key, { ...it, _rel: rel, _ord: ord++, _src: r.src.name });
    }
  }
  const merged = [...map.values()]
    .sort((a, b) => b._rel - a._rel || (b.vod_pic ? 1 : 0) - (a.vod_pic ? 1 : 0) || a._ord - b._ord);

  const exact = merged.filter((m) => m._rel === 100).length;
  const top5exact = merged.slice(0, 5).filter((m) => m._rel === 100).length;
  const srcDist = new Set(merged.map((m) => m._src)).size;

  console.log(`【${wd}】${elapsed}ms  通道 ${channels.length} → 成功 ${ok.length}  子请求 ${used}`);
  console.log(`  结果 ${merged.length} 条 | 精确命中 ${exact} 条 | 前5条精确 ${top5exact}/5 | 覆盖 ${srcDist} 个源`);
  console.log(`  前5：`);
  for (const m of merged.slice(0, 5)) {
    console.log(`    [rel${m._rel}] ${String(m.vod_name).slice(0, 28).padEnd(30)} ← ${m._src}`);
  }
  console.log('');
}
