/**
 * Workers 侧 MiniDom 选择器语义验证
 *
 * 与 Node 侧（cheerio）的 test-selector.mjs 用例一一对应，
 * 确保云端与本地的解析结果一致。
 */
import { pdfh, pdfa, pd, pjfh, pjfa, joinUrl } from './src/drpy-layer.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) pass++;
  else {
    fail++;
    failures.push(`${name}${extra ? ' → ' + extra : ''}`);
  }
}
function eq(name, got, want) {
  ok(name, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

// ---------- hipy test_demo ----------
const demo = `
<html>
  <head><title>China</title></head>
  <body>
    <ul id="container">
      <li class="li1">五星啊</li>
      <li class="li2">红旗</li>
      <li class="li3">迎风飘扬啊</li>
    </ul>
  </body>
</html>`;

eq('pdfa li 基础', pdfa(demo, 'li').length, 3);
eq('pdfa li:eq(0)', pdfa(demo, 'li:eq(0)').length, 1);
eq('pdfa li:gt(0)', pdfa(demo, 'li:gt(0)').length, 2);
eq('pdfa li:lt(1)', pdfa(demo, 'li:lt(1)').length, 1);
eq('pdfa li:contains', pdfa(demo, "li:contains('五星')").length, 1);
eq('pdfa li:not(:contains)', pdfa(demo, "li:not(:contains('五星'))").length, 2);
eq('pdfa ul#container>li', pdfa(demo, 'ul li').length, 3);

// ---------- 真实规则选择器 ----------
const vod = `<div class="stui-vodlist__media">
  <ul>
    <li>
      <a href="/vod/123.html" title="杀破狼" data-original="/img/1.jpg">
        <div class="pic-text"><span>HD</span><span>2023</span></div>
      </a>
    </li>
    <li>
      <a href="/vod/456.html" title="庆余年" data-original="/img/2.jpg">
        <div class="pic-text"><span>HD</span><span>2024</span></div>
      </a>
    </li>
  </ul>
</div>`;

const list = pdfa(vod, '.stui-vodlist__media li');
eq('规则 列表数', list.length, 2);

const item = list[0];
eq('规则 标题(a&&title)', pdfh(item, 'a&&title'), '杀破狼');
eq('规则 图片(a&&data-original)', pdfh(item, 'a&&data-original'), '/img/1.jpg');
// pyquery 的 text_content() 不加分隔符 → "HD2023"（与 cheerio 一致）
eq('规则 备注(.pic-text&&Text)', pdfh(item, '.pic-text&&Text'), 'HD2023');
eq('规则 链接(a&&href)', pdfh(item, 'a&&href'), '/vod/123.html');

eq('pd 补全相对链接', pd(item, 'a&&href', 'https://www.cs1369.com'), 'https://www.cs1369.com/vod/123.html');
const absItem = '<a href="https://other.com/v/9.html">x</a>';
eq('pd 绝对链接原样', pd(absItem, 'a&&href', 'https://x.com'), 'https://other.com/v/9.html');
eq('magnet 不补全', joinUrl('https://x.com', 'magnet:?xt=urn:btih:abc'), 'magnet:?xt=urn:btih:abc');

// style url()
const styleHtml = `<div class="w"><span style="background:url(/bg.jpg) no-repeat"></span></div>`;
eq('style url 抽取', pdfh(styleHtml, '.w&&span&&style'), '/bg.jpg');

// ---------- JSON ----------
const json = {
  list: [
    { name: '杀破狼', pic: '/1.jpg', id: 101 },
    { name: '庆余年', pic: '/2.jpg', id: 102 },
  ],
  data: { longData: { rows: [{ titleTxt: 'A片', cat_id: 1, en_id: 9 }] } },
};
eq('JSON 取列表', pjfa(json, 'list').length, 2);
eq('JSON 取单值', pjfh(json, 'list[0].name'), '杀破狼');
eq('JSON 深层路径', pjfh(json, 'data.longData.rows[0].titleTxt'), 'A片');
eq('JSON || 回退', pjfh(json, 'list[0].titleTxt||name'), '杀破狼');
eq('JSON 缺失返回空', pjfh(json, 'list[0].nope'), '');

console.log('=== Workers MiniDom 语义验证 ===');
console.log(`PASS ${pass}  FAIL ${fail}`);
if (failures.length) {
  console.log('\n失败用例：');
  failures.forEach((f) => console.log('  ✗', f));
}
process.exit(fail ? 1 : 0);
