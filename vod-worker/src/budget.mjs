/**
 * 子请求预算管理
 *
 * 背景：Cloudflare Workers 免费版单次调用最多 50 个子请求（subrequest）。
 *       超过会直接抛错，整个请求 500。
 *
 * 本 Worker 一次搜索要同时打：
 *   - CMS 层：约 8~10 个源
 *   - drpy 层：最多 28 个适配器
 *   - 详情层：1~2 个
 *   - 自身 / KV：1~2 个
 *
 * 所以必须显式记账：超预算的源直接跳过（而不是让整次请求崩掉）。
 * 被跳过的源标记为 'budget'，不计入熔断失败次数（源本身没问题，是预算问题）。
 */

/** Cloudflare 免费版硬上限 */
export const CF_SUBREQUEST_LIMIT = 50;

/** 安全余量：给自己 / KV / 重试留空间 */
const SAFETY_MARGIN = 4;

export const BUDGET = {
  /** 本次调用已用子请求数 */
  used: 0,
  /** 本次调用可用上限 */
  limit: CF_SUBREQUEST_LIMIT - SAFETY_MARGIN,
  /** 本次调用是否已耗尽 */
  exhausted: false,
  /** 无限制模式：探测器/迁移脚本用，不受 CF 50 次限制约束 */
  unlimited: false,
};

/** 每次新请求开始时重置预算（在 handler.fetch 入口调用） */
export function resetBudget(limit) {
  BUDGET.used = 0;
  BUDGET.exhausted = false;
  BUDGET.unlimited = false;
  if (typeof limit === 'number' && limit > 0) {
    BUDGET.limit = Math.min(limit, CF_SUBREQUEST_LIMIT - SAFETY_MARGIN);
  }
}

/**
 * 开启无限制模式
 *
 * 仅供离线探测器 / 转译校验脚本使用 —— 这些脚本不在 Cloudflare 上跑，
 * 没有 50 次子请求限制。若在此模式下打满，会把源误判为「预算耗尽」。
 */
export function setUnlimited(on) {
  BUDGET.unlimited = !!on;
  BUDGET.exhausted = false;
}

/**
 * 申请一个子请求名额
 * @returns {boolean} true=可以发起；false=预算已耗尽，调用方应跳过该源
 */
export function takeSubrequest() {
  if (BUDGET.unlimited) {
    BUDGET.used += 1;
    return true;
  }
  if (BUDGET.used >= BUDGET.limit) {
    BUDGET.exhausted = true;
    return false;
  }
  BUDGET.used += 1;
  return true;
}

/** 剩余可用的子请求名额 */
export function remainingBudget() {
  return Math.max(0, BUDGET.limit - BUDGET.used);
}

/**
 * 预算错误：源不是坏了，是没轮上
 * 用独立标识，便于调用方区分「源失效」与「预算耗尽」
 * —— 预算耗尽不计入熔断失败次数
 */
export class BudgetExhaustedError extends Error {
  constructor(msg) {
    super(msg || '子请求预算耗尽');
    this.name = 'BudgetExhaustedError';
    this.isBudgetError = true;
  }
}

/** 判断错误是否预算耗尽（跨 realm 安全：同时检查 duck-typing） */
export function isBudgetError(e) {
  return !!(e && (e.isBudgetError === true || e.name === 'BudgetExhaustedError'));
}
