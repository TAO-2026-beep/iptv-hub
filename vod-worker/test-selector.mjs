/**
 * 选择器引擎语义验证 —— 对齐 hipy htmlParser.py 的行为
 *
 * 用例取自 hipy 官方 test_demo + 真实 drpy2 规则里的选择器。
 */
import { pdfh, pdfa, pd, pjfh, pjfa, joinUrl } from './src/selector.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    pass++;
  } else {
    fail++;
    failures.push(`${name}${extra ? ' → ' + extra : ''}`);
  }
}

function eq(name, got, want) {
  ok(name, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

// ---------- hipy test_demo 的 HTML ----------
const demo = `
<html>
  <head>
    我爱我的祖国
    <title>China</title>
  </head>
  <body>
    <ul id="container">
      <li class="li1">五星啊</li>
      <li class="li2">红旗</li>
      <li class="li3">迎风飘扬啊</li>
    </ul>
  </body>
</html>`;

eq('pdfa li:contains', pdfa(demo, "li:contains('五星')").length, 1);
eq('pdfa li:not(:contains)', pdfa(demo, "li:not(:contains('五星'))").length, 2);
eq('pdfa li:contains 红', pdfa(demo, "li:contains('红')").length, 1);
eq('pdfa li:contains 啊', pdfa(demo, "li:contains('啊')").length, 2);
eq('pdfa li 基础', pdfa(demo, 'li').length, 3);
eq('pdfa li:eq(0)', pdfa(demo, 'li:eq(0)').length, 1);
eq('pdfa li:gt(0)', pdfa(demo, 'li:gt(0)').length, 2);
eq('pdfa li:lt(1)', pdfa(demo, 'li:lt(1)').length, 1);

// body&&Text → 整页文本
const bodyText = pdfh(demo, 'body&&Text');
ok('pdfh body&&Text 含五星啊', bodyText.includes('五星啊'), bodyText);
ok('pdfh body&&Text 换行已替空格', !bodyText.includes('\n'), JSON.stringify(bodyText));

// ---------- 链式父子定位 ----------
const page = `<div class="box"><ul><li class="a">A<span data-src="/x.jpg">s</span></li>
<li class="b">B</li></ul></div>`;

eq('链式 父->子->属性', pdfh(page, '.box&&li:eq(0)&&span&&data-src'), '/x.jpg');
eq('链式 Text', pdfh(page, '.box&&li:eq(0)&&Text'), 'As');
eq('链式 取末元素', pdfh(page, '.box&&li:eq(1)&&Text'), 'B');
eq('链式 属性回退 ||', pdfh(page, '.box&&li:eq(0)&&span&&data-src||src'), '/x.jpg');

// ---------- 真实 drpy2 规则选择器 ----------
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
ok('规则 列表是 HTML 串', typeof list[0] === 'string' && list[0].includes('杀破狼'), String(list[0]).slice(0, 60));

const item = list[0];
eq('规则 标题(a&&title)', pdfh(item, 'a&&title'), '杀破狼');
eq('规则 图片(a&&data-original)', pdfh(item, 'a&&data-original'), '/img/1.jpg');
// pyquery 的 text_content() 不加分隔符 → "HD2023"（非 "HD 2023"）
eq('规则 备注(.pic-text&&Text)', pdfh(item, '.pic-text&&Text'), 'HD2023');
eq('规则 链接(a&&href)', pdfh(item, 'a&&href'), '/vod/123.html');

// URL 补全：URLJOIN_ATTR 命中 href → 相对地址补全、绝对地址截断到 http
eq('pd 补全相对链接', pd(item, 'a&&href', 'https://www.cs1369.com'), 'https://www.cs1369.com/vod/123.html');
eq('pdfh 传 baseUrl 补全', pdfh(item, 'a&&href', 'https://www.cs1369.com'), 'https://www.cs1369.com/vod/123.html');
const absItem = '<a href="https://other.com/v/9.html">x</a>';
eq('pd 绝对链接原样保留', pd(absItem, 'a&&href', 'https://www.cs1369.com'), 'https://other.com/v/9.html');

// 特殊协议不补全
eq('magnet 不补全', joinUrl('https://x.com', 'magnet:?xt=urn:btih:abc'), 'magnet:?xt=urn:btih:abc');

// style url() 抽取
const styleHtml = `<div class="w"><span style="background:url(/bg.jpg) no-repeat"></span></div>`;
eq('style url 抽取', pdfh(styleHtml, '.w&&span&&style'), '/bg.jpg');

// ---------- JSON 模式 ----------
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

// ---------- 自动补 :eq(0) 语义 ----------
// Python: 链式解析中，非末段自动补 :eq(0)（取第一个），末段取全部
const multi = `<div><ul><li>1</li><li>2</li></ul><ul><li>3</li><li>4</li></ul></div>`;
eq('多父时取第一个父', pdfa(multi, 'ul&&li').length, 2);

// ---------- 输出 ----------
console.log('=== 选择器引擎语义验证 ===');
console.log(`PASS ${pass}  FAIL ${fail}`);
if (failures.length) {
  console.log('\n失败用例：');
  failures.forEach((f) => console.log('  ✗', f));
}
process.exit(fail ? 1 : 0);
