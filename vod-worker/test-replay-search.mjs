#!/usr/bin/env node
/**
 * 搜索重放执行器回归测试
 *
 * 覆盖 drpy 搜索侧 js: 片段重放的三条关键约束：
 *   1. setResult 语义（片段的正规收尾方式）
 *   2. 沙箱局部变量副本问题（d / list 交回）
 *   3. 归一化字段别名映射
 *
 * 运行：node test-replay-search.mjs
 */
import { readFileSync } from 'node:fs';
import { runSearchReplay, normalizeSearchItems } from './src/drpy-search-replay.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; failures.push(`${name}${detail ? ' → ' + detail : ''}`); console.log(`  FAIL  ${name}${detail ? ' → ' + detail : ''}`); }
}

// 极简 jsp（测试用）：片段只需要能跑通，不需要真实解析能力
const jsp = {
  pdfh: (h, p) => {
    const m = String(h).match(new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    return m ? m[0] : '';
  },
  pdfa: () => [],
  pd: (h, p) => String(h).includes(String(p)) ? String(p) : '',
  pjfh: (j, p) => {
    try { return String(p).replace(/^\$\./, '').split('.').reduce((o, k) => (o == null ? o : o[k]), j) ?? ''; }
    catch (e) { return ''; }
  },
  pjfa: () => [],
  pj: (j, p) => String(j),
};

console.log('\n=== 沙箱基础能力 ===');
{
  // setResult 注入
  const r = runSearchReplay(`
    let d = [];
    d.push({ title: '测试片', url: 'http://x/1', desc: '备注', img: 'http://x/p.jpg' });
    setResult(d);
  `, { input: 'http://h/s?wd=1', pool: {}, HOST: 'http://h', wd: '测试', jsp });
  ok('setResult 被正确注入（不再 "not defined"）', r.ok, r.error);
  ok('setResult 结果被正确回收', r.ok && r.list.length === 1, `实际 ${r.list.length} 条`);
  ok('setResult 结果含标题', r.ok && r.list[0] && r.list[0].vod_name === '测试片',
    r.ok && r.list[0] ? r.list[0].vod_name : '无');
  ok('setResult 结果含链接', r.ok && r.list[0] && r.list[0].vod_id === 'http://x/1',
    r.ok && r.list[0] ? r.list[0].vod_id : '无');
  ok('setResult 结果含图片', r.ok && r.list[0] && r.list[0].vod_pic === 'http://x/p.jpg',
    r.ok && r.list[0] ? r.list[0].vod_pic : '无');
}

console.log('\n=== 局部变量副本约束 ===');
{
  // let d = [] 必须改写成对沙箱 d 的赋值，且结果要能交回来
  const r = runSearchReplay(`
    let d = [];
    d.push({ title: 'A', url: 'u1' });
    d.push({ title: 'B', url: 'u2' });
  `, { input: 'http://h/s', pool: {}, HOST: 'http://h', wd: 'A', jsp });
  ok('let d=[] 片段可执行（无 "already been declared"）', r.ok, r.error);
  ok('d 数组结果被交回', r.ok && r.list.length === 2, `实际 ${r.list.length} 条`);

  // list 变量形态
  const r2 = runSearchReplay(`
    var list = [];
    list.push({ title: 'C', url: 'u3' });
  `, { input: 'http://h/s', pool: {}, HOST: 'http://h', wd: 'C', jsp });
  ok('list 变量形态可回收', r2.ok && r2.list.length === 1, r2.error || `实际 ${r2.list.length}`);
}

console.log('\n=== request/fetch 只读预取池 ===');
{
  const r = runSearchReplay(`
    let d = [];
    var j = JSON.parse(request('http://h/api?q=1'));
    d.push({ title: j.data[0].name, url: j.data[0].id });
  `, {
    input: 'http://h/api?q=1',
    pool: { 'http://h/api?q=1': JSON.stringify({ data: [{ name: '池中片', id: 7 }] }) },
    HOST: 'http://h', wd: '片', jsp,
  });
  ok('request 命中预取池并解析 JSON', r.ok && r.list.length === 1, r.error || `实际 ${r.list.length}`);
  ok('池中数据正确进入结果', r.ok && r.list[0] && r.list[0].vod_name === '池中片',
    r.ok && r.list[0] ? r.list[0].vod_name : '无');

  // 池未命中 → 返回空串 → JSON.parse 抛错 → 该源失败（不是静默返回错数据）
  const r2 = runSearchReplay(`
    let d = [];
    var j = JSON.parse(request('http://h/missing'));
    d.push({ title: j.x, url: 'z' });
  `, { input: 'http://h/s', pool: {}, HOST: 'http://h', wd: 'x', jsp });
  ok('池未命中时如实报错（不静默返回错数据）', !r2.ok && /JSON/.test(r2.error || ''),
    r2.error || 'ok=' + r2.ok);
}

console.log('\n=== 字段归一化别名 ===');
{
  const items = normalizeSearchItems([
    { title: 'A', url: 'u1', desc: 'd1', img: 'p1' },
    { name: 'B', vod_id: 'u2', remark: 'd2', pic: 'p2' },
    { vod_name: 'C', vod_pic: 'p3', vod_remarks: 'd3' },
    { title: '' },
    null,
  ]);
  ok('归一化保留 3 条有效项', items.length === 3, `实际 ${items.length}`);
  ok('title→vod_name', items[0] && items[0].vod_name === 'A');
  ok('name→vod_name', items[1] && items[1].vod_name === 'B');
  ok('vod_name 直通', items[2] && items[2].vod_name === 'C');
  ok('desc→vod_remarks', items[0] && items[0].vod_remarks === 'd1');
  ok('img→vod_pic', items[0] && items[0].vod_pic === 'p1');
  ok('空标题被丢弃', !items.some((x) => !x.vod_name));
}

console.log('\n=== 引擎辅助函数注入 ===');
{
  const r = runSearchReplay(`
    let d = [];
    d.push({ title: getHome(HOST) + '/x', url: 'u' });
    d.push({ title: urlDeal('http://v/x#frag'), url: 'u2' });
  `, { input: 'http://h/s', pool: {}, HOST: 'http://h.com', wd: 'x', jsp });
  ok('getHome 可用', r.ok && r.list[0] && r.list[0].vod_name === 'http://h.com/x',
    r.ok && r.list[0] ? r.list[0].vod_name : (r.error || '无'));
  ok('urlDeal 可用（去 #frag）', r.ok && r.list[1] && r.list[1].vod_name === 'http://v/x',
    r.ok && r.list[1] ? r.list[1].vod_name : (r.error || '无'));
}

console.log('\n=== 录制模式（record-then-replay）===');
{
  // 片段运行时改写 input 再请求 → 录制遍必须捕获到改写后的 URL
  const code = `
    let d = [];
    input = (HOST + '/' + input.split('/')[3]).replace('/search','').replace('text=','wd=');
    var j = JSON.parse(request(input));
    d.push({ title: j.list[0].n, url: 'u1' });
    setResult(d);
  `;
  const rec = runSearchReplay(code, {
    input: 'http://h/search?text=杀破狼&pg=1',
    pool: {}, HOST: 'http://h', wd: '杀破狼', jsp, record: true,
  });
  ok('录制遍不因空串抛错而崩溃', Array.isArray(rec.requested), 'requested 未返回');
  ok('录制遍捕获到改写后的 URL',
    rec.requested.some((u) => u.includes('wd=') && !u.includes('text=')),
    JSON.stringify(rec.requested));
  // 注意：片段里 replace('/search','') 会连路径一起替换掉
  //（'http://h' + '/' + 'search?text=x' → replace 后成 'http://h?wd=x'）
  // 这是片段自身的语义，录制必须【如实记录片段实际请求的 URL】，不做任何修正
  ok('录制的是片段实际请求的 URL（不做修正）',
    rec.requested.length === 1 && rec.requested[0] === 'http://h?wd=杀破狼&pg=1',
    JSON.stringify(rec.requested));

  // 执行遍：池里有该 URL → 正常出结果
  const wanted = rec.requested[0] || 'http://h/x?wd=杀破狼';
  const ex = runSearchReplay(code, {
    input: 'http://h/search?text=杀破狼&pg=1',
    pool: { [wanted]: JSON.stringify({ list: [{ n: '杀破狼2' }] }) },
    HOST: 'http://h', wd: '杀破狼', jsp,
  });
  ok('执行遍命中池后产出结果', ex.ok && ex.list.length === 1, ex.error || `实际 ${ex.list.length}`);
  ok('执行遍结果标题正确', ex.ok && ex.list[0] && ex.list[0].vod_name === '杀破狼2',
    ex.ok && ex.list[0] ? ex.list[0].vod_name : '无');
}

console.log('\n=== drpy2 引擎全局量补齐（2026-12-01） ===');
{
  // CI 境外探测实证：138 个适配器里 15 个纯粹因为缺这些全局量而失败
  //   rule_fetch_params is not defined  6 个
  //   KEY is not defined                 6 个
  //   rule / getHeaders / MOBILE_UA     各 1 个
  const RS = readFileSync(new URL('./src/drpy-search-replay.mjs', import.meta.url), 'utf8');
  const need = ['rule_fetch_params', 'KEY', 'RKEY', 'rule', 'getHeaders', 'MOBILE_UA', 'RULE_CK', 'setItem', 'getItem'];
  for (const n of need) {
    ok(`沙箱提供 ${n}`, new RegExp('sandbox\\.' + n + '\\s*=').test(RS) || new RegExp('\\b' + n + '\\s*:').test(RS));
  }
  // 关键：这些赋值必须在对象字面量之外（否则 TDZ 报错）
  const litEnd = RS.indexOf('const names = Object.keys(sandbox);');
  ok('全局量赋值在字面量之外（避免 TDZ）', litEnd > 0 && RS.lastIndexOf('sandbox.rule_fetch_params =') < litEnd);
  ok('沙箱对象字面量已闭合', /const sandbox = \{[\s\S]*?\n  \};/.test(RS));
}

console.log('\n=== drpy2 全局量第二轮补齐（MY_PAGE/post/getTime/KEY） ===');
{
  const RS = readFileSync(new URL('./src/drpy-search-replay.mjs', import.meta.url), 'utf8');
  for (const n of ['MY_PAGE', 'MY_CATE', 'MY_URL', 'post', 'posturl', 'getTime']) {
    ok(`沙箱提供 ${n}`, new RegExp('sandbox\\.' + n + '\\s*=').test(RS));
  }
  // KEY 必须传真实搜索词（之前传空串 → 片段请求错 URL → 源被判失败）
  ok('KEY 取 ctx.KEY 或回退 wd（不再传空串）',
    /sandbox\.KEY = ctx\.KEY \|\| wd \|\| ''/.test(RS));
  ok('KEY 不再是纯空串赋值', !/sandbox\.KEY = ctx\.KEY \|\| '';/.test(RS));

  // 行为验证：片段读 KEY 应拿到探针词
  const jspMod = await import('./src/drpy-layer.mjs');
  const r = runSearchReplay(
    `d.push({vod_name: KEY + '|' + MY_PAGE, vod_id: '1'});`,
    { input: '', pool: {}, HOST: 'https://x.com', wd: '杀破狼', jsp: jspMod.jsp, record: false },
  );
  ok('片段读 KEY 拿到真实关键词',
    r.ok && r.list.length === 1 && String(r.list[0].vod_name).includes('杀破狼'),
    JSON.stringify(r.list));
  ok('片段读 MY_PAGE 拿到 1',
    r.ok && r.list.length === 1 && String(r.list[0].vod_name).endsWith('|1'),
    JSON.stringify(r.list));
}

console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
}
process.exit(fail ? 1 : 0);
