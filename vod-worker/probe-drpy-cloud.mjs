/**
 * drpy 适配器探测器（云端版）
 *
 * 在 GitHub Actions（境外 IP）上运行，产出：
 *   drpy_pool.json    —— 完整探测记录
 *   drpy_enabled.json —— 启用清单（只有搜索有命中的源才启用）
 *
 * 本地运行（国内 IP）会显著低估结果，仅用于开发自测。
 *
 * 用法：
 *   node probe-drpy-cloud.mjs                     # 用默认关键词
 *   node probe-drpy-cloud.mjs --kw 战狼2 --out .  # 指定关键词与输出目录
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDrpyAdapters, drpySearch, DRPY_CONFIG } from './src/drpy-layer.mjs';
import { setUnlimited } from './src/budget.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 探测器不在 Cloudflare 上跑，不受 50 次子请求限制约束
// 否则探测到第 46 个源后全部被误判为「预算耗尽」
setUnlimited(true);

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const KEYWORDS = arg('kw', '战狼2,庆余年,流浪地球').split(',').map((s) => s.trim()).filter(Boolean);
const CONCURRENCY = Number(arg('conc', 8));
const TIMEOUT = Number(arg('timeout', 12000));
const OUT_DIR = arg('out', HERE);
const MIN_HITS = Number(arg('min', 1));
const RETRIES = Number(arg('retries', 2));

/**
 * 错误分类：区分「网络故障」与「源真失效」
 *
 * 为什么必须区分（实测）：
 *   本机 92 个适配器只有 4 个可达，失败原因里 29 个是 "fetch failed"、
 *   11 个是 "This operation was aborted" —— 这些是网络层失败，
 *   不是源站不提供搜索。若把它们当「源已死」剔除，搜索广度会被
 *   严重低估（对标饭太硬需要 25~32 个搜索资产）。
 *
 *   分类口径：
 *     net        网络/超时/连接层失败 → 可重试，不判死
 *     ratelimit  403/429 → 限流，不判死
 *     harddead   404/410/451 → 源真没了
 *     parse      返回格式不对 → 规则失效（转译问题），不判死但需人工看
 */
function classifyError(msg) {
  const m = String(msg || '');
  if (/\b(404|410|451)\b/.test(m)) return 'harddead';
  if (/\b(403|429)\b/.test(m)) return 'ratelimit';
  if (/fetch failed|aborted|timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network/i.test(m)) return 'net';
  if (/JSON|解析失败|非 JSON|Unexpected token/i.test(m)) return 'parse';
  return 'other';
}

async function main() {
  // 载入适配器
  const adaptersFile = path.join(HERE, 'drpy_adapters.json');
  const raw = fs.readFileSync(adaptersFile, 'utf8');
  loadDrpyAdapters({ DRPY_ADAPTERS_JSON: raw });
  const adapters = loadDrpyAdapters({ DRPY_ADAPTERS_JSON: raw });
  console.log(`drpy 适配器 ${adapters.length} 个，关键词：${KEYWORDS.join('/')}，并发 ${CONCURRENCY}，重试 ${RETRIES}`);

  const results = [];
  let idx = 0;

  async function worker() {
    while (idx < adapters.length) {
      const a = adapters[idx++];
      let best = { ok: false, list: [], ms: 0, error: '' };
      let hitKw = '';
      let lastErr = '';
      for (const kw of KEYWORDS) {
        // 网络类失败重试：并发打满时大量请求被连接层掐断，
        // 单次失败不能代表源不可用（实测 29 个 "fetch failed" 多数是这类）
        let r = { ok: false, list: [], ms: 0, error: '' };
        for (let attempt = 0; attempt <= RETRIES; attempt++) {
          r = await drpySearch(a, kw, TIMEOUT);
          if (r.ok) break;
          const kind = classifyError(r.error);
          // 非网络类失败不重试（重试也救不回来）
          if (kind !== 'net' && kind !== 'ratelimit') break;
          if (attempt < RETRIES) await new Promise((s) => setTimeout(s, 400 * (attempt + 1)));
        }
        if (r.ok && r.list && r.list.length > (best.list || []).length) {
          best = r;
          hitKw = kw;
        }
        // 记录错误原因：否则失败信息全丢，探测报告变成一片空白
        if (!r.ok && r.error) lastErr = r.error;
        if (r.ok && r.list && r.list.length > 0) break;
      }
      // 全部关键词都失败 → 用最后一次错误
      if (!best.ok && lastErr) best.error = lastErr;
      const list = best.list || [];
      const rec = {
        id: a.id,
        title: a.title,
        host: a.host,
        mode: a.search.mode,
        hits: list.length,
        ms: best.ms || 0,
        error: best.error || '',
        errKind: best.error ? classifyError(best.error) : (list.length ? 'ok' : ''),
        keyword: hitKw,
        // 质量抽样：名称是否含关键词（判断是不是真搜到了）
        matched: hitKw ? list.filter((x) => String(x.vod_name || '').includes(hitKw)).length : 0,
        sample: list.slice(0, 2).map((x) => ({
          n: x.vod_name,
          p: (x.vod_pic || '').slice(0, 70),
          id: (x.vod_id || '').slice(0, 90),
        })),
      };
      results.push(rec);
      const flag = rec.hits > 0 ? 'OK ' : rec.error ? 'ERR' : '-- ';
      console.log(
        `${flag} ${String(rec.hits).padStart(3)} ${String(rec.ms).padStart(5)}ms hit=${String(rec.matched).padStart(3)} ${rec.title.padEnd(16)} ${rec.errKind.padEnd(9)} ${rec.error || ''}`,
      );
    }
  }

  const ws = [];
  for (let i = 0; i < CONCURRENCY; i++) ws.push(worker());
  await Promise.all(ws);

  const alive = results.filter((r) => r.hits >= MIN_HITS);
  // 启用清单带权重：Worker 端按 hits 择优挑选（受 50 子请求硬限制）
  const enabled = alive
    .slice()
    .sort((a, b) => b.hits - a.hits)
    .map((r) => ({ id: r.id, hits: r.hits, ms: r.ms, matched: r.matched }));

  // 失败原因分布：一眼看出「网络故障」占比（占比高说明探测环境有问题，不是源的问题）
  const kindDist = {};
  for (const r of results) {
    const k = r.errKind || (r.hits > 0 ? 'ok' : 'unknown');
    kindDist[k] = (kindDist[k] || 0) + 1;
  }

  console.log('\n=== drpy 探测汇总 ===');
  console.log(`适配器总数    ${results.length}`);
  console.log(`可达          ${results.filter((r) => !r.error).length}`);
  console.log(`有搜索命中    ${alive.length}`);
  console.log(`失败原因分布  ${JSON.stringify(kindDist)}`);
  const netFail = (kindDist.net || 0) + (kindDist.ratelimit || 0);
  if (netFail) {
    console.log(`⚠ 网络/限流类失败 ${netFail} 个 —— 探测环境有干扰，不代表源失效（CI 境外节点应显著更低）`);
  }
  if (alive.length) {
    console.log(`平均延迟      ${Math.round(alive.reduce((s, r) => s + r.ms, 0) / alive.length)}ms`);
    console.log('\n--- 启用清单 ---');
    alive
      .sort((a, b) => b.hits - a.hits)
      .forEach((r) => console.log(`  ${String(r.hits).padStart(3)} ${String(r.ms).padStart(5)}ms ${r.title} (${r.mode}) ${r.host}`));
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'drpy_pool.json'), JSON.stringify({
    probedAt: new Date().toISOString(),
    keywords: KEYWORDS,
    total: results.length,
    alive: alive.length,
    kindDist,
    all: results,
  }, null, 1), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'drpy_enabled.json'), JSON.stringify(enabled, null, 1), 'utf8');
  console.log(`\n已写入 drpy_pool.json / drpy_enabled.json（启用 ${enabled.length} 个）→ ${OUT_DIR}`);
}

main();
