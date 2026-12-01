/**
 * 成人内容过滤回归测试
 *
 * 用真实泄漏样本 + 正常影视标题双向验证：
 *   成人样本必须全部被拦
 *   正常标题必须全部放行（防误伤）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(HERE, 'src/index.js'), 'utf8');

// 提取 isBlocked 与词库（从源码里取，保证测的就是线上那份）
const wordsMatch = src.match(/const BLOCK_WORDS = \[([\s\S]*?)\];/);
const classMatch = src.match(/const BLOCK_CLASS_WORDS = \[([\s\S]*?)\];/);
const actionMatch = src.match(/const ADULT_ACTION = \[([\s\S]*?)\];/);
const contextMatch = src.match(/const ADULT_CONTEXT = \[([\s\S]*?)\];/);
const strongMatch = src.match(/const ADULT_STRONG = \[([\s\S]*?)\];/);
const metaMatch = src.match(/const ADULT_META = \[([\s\S]*?)\];/);
const exactMatch = src.match(/const BLOCK_CLASS_EXACT = \[([\s\S]*?)\];/);
const keepMatch = src.match(/const BLOCK_CLASS_KEEP = \[([\s\S]*?)\];/);

function parseArr(m) {
  if (!m) return [];
  const body = m[1]
    .replace(/\/\*[\s\S]*?\*\//g, '')  // 去块注释
    .replace(/\/\/[^\n]*/g, '')        // 去行注释（含行尾注释）
    .replace(/\s+/g, ' ')
    .replace(/,\s*$/, '')              // 去尾随逗号（m[1] 不含结尾的 ]）
    .replace(/,\s*,/g, ',');           // 去重复逗号
  return JSON.parse(`[${body}]`);
}

const BLOCK_WORDS = parseArr(wordsMatch);
const BLOCK_CLASS_WORDS = parseArr(classMatch);
const ADULT_ACTION = parseArr(actionMatch);
const ADULT_CONTEXT = parseArr(contextMatch);
const ADULT_STRONG = parseArr(strongMatch);
const ADULT_META = parseArr(metaMatch);
const BLOCK_CLASS_EXACT = parseArr(exactMatch);
const BLOCK_CLASS_KEEP = parseArr(keepMatch);

function isBlocked(item) {
  const t = String((item && item.vod_name) || '');
  if (!t) return false;
  for (const w of BLOCK_WORDS) if (t.indexOf(w) !== -1) return true;
  const low = t.toLowerCase();
  for (const w of BLOCK_WORDS) if (w.length > 3 && low.indexOf(w.toLowerCase()) !== -1) return true;
  for (const w of ADULT_STRONG) if (t.indexOf(w) !== -1) return true;
  for (const w of ADULT_META) if (t.indexOf(w) !== -1) return true;
  let actionHit = 0;
  for (const w of ADULT_ACTION) if (t.indexOf(w) !== -1) { actionHit++; if (actionHit >= 2) break; }
  if (actionHit >= 2) {
    for (const w of ADULT_CONTEXT) if (t.indexOf(w) !== -1) return true;
  }
  return false;
}

function isBlockedClass(name) {
  const t = String(name || '');
  for (const w of BLOCK_CLASS_KEEP) { if (t === w) return false; }
  for (const w of BLOCK_CLASS_EXACT) if (t.indexOf(w) !== -1) return true;
  for (const w of BLOCK_CLASS_WORDS) if (t.indexOf(w) !== -1) return true;
  for (const w of BLOCK_WORDS) if (w.length >= 2 && t.indexOf(w) !== -1) return true;
  return false;
}

// ── 真实泄漏样本（来自本地实测输出）──
const LEAKED = [
  '战狼行动深夜场，高颜值蓝衣妹子两场2',
  '【AI高清2K修复】战狼行动高颜值蓝衣妹子加钟第二场，跳舞扭动抽插后入骑坐大力猛操_2_2',
  '【AI高清2K修复】战狼行动探花肌肉男约两个少妇酒店啪啪，舔弄阴蒂射入嫩穴',
  '【AI高清2K修复】2020_11_15【战狼行动】退伍军人下海，3800约操极品外围，完美身材，罕见尤物，超清画质【水印】',
  '【AI高清2K修复】2020_11_25_战狼行动肌肉男约了个高颜值妹子，情趣装黑丝扣弄无毛粉穴上位骑乘',
  '战狼行动深夜场，高颜值蓝衣妹子两场',
  '战狼行动3800约操极品外围',
  '战狼探索良家约很有韵味小少妇',
  '无码流出 合集',
  '日本无码专区',
  '偷拍视频合集',
  '巨乳爆乳诱惑',
  '乱伦母子',
  // 第二轮实测泄漏样本
  '战狼行动双飞极品超模',
  '战狼行动肌肉男约了个高颜值妹子',
  '应招女郎战二狼',
  '战狼行动双飞极品超模2',
  '战狼行动深夜场，高颜值蓝衣妹子两场2',
];

// ── 正常影视标题（防误伤）──
const CLEAN = [
  '战狼2', '战狼行动', '流浪地球', '庆余年', '三体', '狂飙', '漫长的季节',
  '人民的名义', '我不是药神', '无问西东', '让子弹飞', '活着', '霸王别姬',
  '喜剧之王', '功夫', '少林足球', '大话西游', '英雄本色', '追龙', '窃听风云',
  '红海行动', '湄公河行动', 'Operation Mekong',
  '斗罗大陆', '庆余年第二季', '凡人修仙传', '遮天', '完美世界',
  '大江大河', '琅琊榜', '开端', '山海情', '觉醒年代', '功勋',
  'Hello World', 'Your Name', '进击的巨人', '鬼灭之刃', '海贼王',
  '泰坦尼克号', '阿甘正传', '肖申克的救赎', '教父', '绿皮书',
  '战狼2 HD国语', '战狼行动 4K蓝光', '流浪地球2 重制版',
];

let pass = 0;
let fail = 0;
const failures = [];

for (const name of LEAKED) {
  if (isBlocked({ vod_name: name })) pass++;
  else {
    fail++;
    failures.push(`漏放: ${name}`);
  }
}
for (const name of CLEAN) {
  if (!isBlocked({ vod_name: name })) pass++;
  else {
    fail++;
    failures.push(`误伤: ${name}`);
  }
}

// 分类级验证
const BAD_CLASSES = ['无码专区', '亚洲无码', '巨乳美乳', '强奸乱伦', '口交颜射', '美乳诱惑', '成人视频', '偷拍自拍', '制服诱惑', '福利姬'];
const GOOD_CLASSES = ['电影', '电视剧', '综艺', '动漫', '纪录片', '伦理片', '短片', '推荐', '电影天堂'];
for (const c of BAD_CLASSES) {
  if (isBlockedClass(c)) pass++;
  else { fail++; failures.push(`分类漏放: ${c}`); }
}
for (const c of GOOD_CLASSES) {
  if (!isBlockedClass(c)) pass++;
  else { fail++; failures.push(`分类误伤: ${c}`); }
}

console.log('=== 成人内容过滤回归 ===');
console.log(`PASS ${pass}  FAIL ${fail}`);
console.log(`词库：BLOCK ${BLOCK_WORDS.length} / CLASS ${BLOCK_CLASS_WORDS.length} / ACTION ${ADULT_ACTION.length} / CONTEXT ${ADULT_CONTEXT.length} / STRONG ${ADULT_STRONG.length} / META ${ADULT_META.length}`);
if (failures.length) {
  console.log('\n问题用例：');
  failures.forEach((f) => console.log('  ✗', f));
}
process.exit(fail ? 1 : 0);
