/**
 * 逐源诊断：定位哪些源在 node fetch 下失败、失败原因是什么
 */
const SOURCES = [
  { id: 'bdzy', name: '百度资源', url: 'https://api.apibdzy.com/api.php/provide/vod/' },
  { id: '360zy', name: '360资源', url: 'https://360zy.com/api.php/provide/vod/from/360zy/' },
  { id: 'mdzy', name: '魔都资源', url: 'https://www.mdzyapi.com/api.php/provide/vod/from/modum3u8/' },
];
const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

async function probe(src, query, label) {
  const t = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(src.url + query, { signal: ctrl.signal, headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' }, redirect: 'follow' });
    const text = await res.text();
    const ms = Date.now() - t;
    let n = 'n/a', code = 'n/a';
    try { const j = JSON.parse(text); n = Array.isArray(j.list) ? j.list.length : 'no-list'; code = j.code; }
    catch (e) { n = 'PARSE_FAIL:' + text.slice(0, 60).replace(/\s+/g, ' '); }
    console.log(`  ${src.id.padEnd(6)} ${label.padEnd(22)} ${String(res.status).padEnd(4)} ${String(ms).padStart(6)}ms code=${code} list=${n}`);
    return { ok: true, ms, n };
  } catch (e) {
    const ms = Date.now() - t;
    console.log(`  ${src.id.padEnd(6)} ${label.padEnd(22)} ERR   ${String(ms).padStart(6)}ms ${e.name}: ${String(e.message).slice(0, 70)}`);
    return { ok: false, ms, err: e.message };
  } finally { clearTimeout(timer); }
}

console.log('\n=== 分类列表 ac=list ===');
for (const s of SOURCES) await probe(s, '?ac=list', 'ac=list');

console.log('\n=== 分类第一页 ac=list&t=1 ===');
for (const s of SOURCES) await probe(s, '?ac=list&t=1&pg=1', 'ac=list&t=1&pg=1');

console.log('\n=== 搜索 搜索词=杀破狼 ===');
for (const s of SOURCES) await probe(s, '?wd=' + encodeURIComponent('杀破狼'), 'wd=杀破狼');

console.log('\n=== 搜索 变体 ac=videolist&wd= ===');
for (const s of SOURCES) await probe(s, '?ac=videolist&wd=' + encodeURIComponent('杀破狼'), 'ac=videolist&wd');

console.log('\n=== 搜索 变体 with pg ===');
for (const s of SOURCES) await probe(s, '?wd=' + encodeURIComponent('杀破狼') + '&pg=1', 'wd=..&pg=1');
