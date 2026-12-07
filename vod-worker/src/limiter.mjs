/**
 * 并发限流器
 *
 * 为什么需要：
 *   一次搜索会同时打 8 个 CMS 源 + 最多 28 个 drpy 源 + N 个源级体检请求。
 *   全部并发打出去会：
 *     1. 触发 Node/undici 与 Cloudflare 的连接池上限 → 请求排队 → 集体超时
 *     2. 同一 IP 对目标站点瞬时并发过高 → 被限流（返回 403 / 429）
 *     3. 单个慢源占满连接，拖垮整个响应
 *
 * 策略：分批并发（batch），每批 limit 个，批内并发、批间串行。
 *   —— 实测比"全量并发"更快：排队等待的请求本来也拿不到结果，
 *      不如先跑前几个快的，把预算花在有效请求上。
 *
 * 用法：
 *   const limiter = new Limiter(6);
 *   await limiter.run(tasks);   // tasks: [() => Promise, ...]
 */
export class Limiter {
  /** @param {number} limit 每批并发数 */
  constructor(limit = 6) {
    this.limit = Math.max(1, limit | 0);
  }

  /**
   * 以受限并发执行一批任务
   * @param {Array<() => Promise<any>>} tasks
   * @returns {Promise<Array<{ok:boolean, value?:any, error?:any}>>}
   *   顺序与 tasks 一一对应，便于调用方按索引取回
   */
  async run(tasks) {
    const out = new Array(tasks.length);
    for (let i = 0; i < tasks.length; i += this.limit) {
      const batch = tasks.slice(i, i + this.limit);
      const settled = await Promise.allSettled(batch.map((fn) => fn()));
      settled.forEach((r, k) => {
        const idx = i + k;
        out[idx] = r.status === 'fulfilled'
          ? { ok: true, value: r.value }
          : { ok: false, error: r.reason };
      });
    }
    return out;
  }
}

/**
 * 全局搜索限流器
 *
 * 分档理由：
 *   - CMS 源少（8 个）但质量高 → 给 5 个并发，保证主力条目库尽快出结果
 *   - drpy 源多（最多 28 个）但质量参差 → 给 6 个并发，避免拖慢整体
 *   - 源级体检是可选优化 → 给 3 个并发，且不阻塞主请求
 *
 * 注意：并发数不是越大越好。实测中位源耗时 700~1500ms，
 * 并发过高会让目标站点把我们判定为爬虫。
 */
export const LIMITS = {
  cms: 5,
  drpy: 6,
  screen: 3,
};
