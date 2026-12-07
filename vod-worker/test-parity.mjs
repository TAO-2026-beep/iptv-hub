/**
 * 双引擎交叉一致性验证 —— Node(cheerio) vs Workers(MiniDom)
 *
 * 同一份 HTML + 同一组选择器，两个引擎必须给出完全一致的解析结果。
 * 这是"本地验证通过 → 云端行为一致"的关键保障。
 */
import { pdfh as pdfhNode, pdfa as pdfaNode, pd as pdNode } from './src/selector.mjs';
import { pdfh as pdfhW, pdfa as pdfaW, pd as pdW } from './src/drpy-layer.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function cmp(name, a, b) {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  if (sa === sb) pass++;
  else {
    fail++;
    failures.push(`${name}\n     node=${sa}\n     mini=${sb}`);
  }
}

const PAGES = [
  {
    name: '标准影视列表',
    html: `<div class="stui-vodlist__media"><ul>
      <li><a href="/vod/1.html" title="杀破狼" data-original="/i/1.jpg"><div class="pic-text"><span>HD</span><span>2023</span></div></a></li>
      <li><a href="/vod/2.html" title="庆余年" data-original="/i/2.jpg"><div class="pic-text"><span>HD</span><span>2024</span></div></a></li>
    </ul></div>`,
    sels: ['.stui-vodlist__media li', '.stui-vodlist__media&&li', 'li', '.pic-text'],
  },
  {
    name: '单元素链式',
    html: `<div class="box"><ul><li class="a">A<span data-src="/x.jpg">s</span></li><li class="b">B</li></ul></div>`,
    sels: ['.box li', '.box&&li:eq(0)', '.box&&li:eq(1)', 'li:gt(0)', 'li:lt(1)'],
  },
  {
    name: '属性与伪类',
    html: `<ul id="c"><li class="l1" data-x="1">五星啊</li><li class="l2">红旗</li><li class="l3">迎风飘扬啊</li></ul>`,
    sels: ['li', 'li:eq(0)', 'li:eq(1)', 'li:gt(0)', 'li:lt(2)', "li:contains('五星')", "li:not(:contains('五星'))", 'ul#c li'],
  },
  {
    name: '带 style 的背景图',
    html: `<div class="w"><span style="background:url(/bg.jpg) no-repeat"></span></div>`,
    sels: ['.w span', '.w&&span'],
  },
  {
    name: '嵌套多层',
    html: `<div class="a"><div class="b"><div class="c"><p>deep</p></div></div></div>`,
    sels: ['.a .b .c', '.a&&.b&&.c', '.a .c', 'p'],
  },
  {
    name: '多属性与空元素',
    html: `<ul><li title="t1" class="x y">v1</li><li title="t2"></li><li class="z">v3</li></ul>`,
    sels: ['li', 'li:empty', 'li[title]', 'li.x', 'li:eq(2)'],
  },
];

const VALUERS = ['Text', 'href', 'title', 'data-original', 'src', 'data-src', 'style', 'class'];

for (const page of PAGES) {
  for (const sel of page.sels) {
    cmp(`pdfa [${page.name}] ${sel}`, pdfaNode(page.html, sel), pdfaW(page.html, sel));
    // 取首元素后做各种取值
    const itemsN = pdfaNode(page.html, sel);
    const itemsW = pdfaW(page.html, sel);
    if (itemsN.length && itemsW.length) {
      for (const v of VALUERS) {
        cmp(
          `pdfh [${page.name}] ${sel}&&${v}`,
          pdfhNode(itemsN[0], `${sel}&&${v}`),
          pdfhW(itemsW[0], `${sel}&&${v}`),
        );
      }
      cmp(
        `pd [${page.name}] ${sel}&&href`,
        pdNode(itemsN[0], `${sel}&&href`, 'https://base.example.com/x/'),
        pdW(itemsW[0], `${sel}&&href`, 'https://base.example.com/x/'),
      );
    }
  }
}

console.log('=== 双引擎交叉一致性 ===');
console.log(`PASS ${pass}  FAIL ${fail}`);
if (failures.length) {
  console.log('\n不一致用例：');
  failures.slice(0, 20).forEach((f) => console.log('  ✗', f));
}
process.exit(fail ? 1 : 0);
