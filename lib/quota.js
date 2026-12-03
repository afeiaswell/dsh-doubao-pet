/**
 * 火山引擎套餐额度（AFP）与控制面用量查询。
 *
 * 关键事实（已用两把 key × 4 种鉴权头 × 17 个路径实测）：
 *   - 数据面 `/api/v3/*` 只认 ARK API Key，**没有任何额度端点**，响应头也不带剩余额度
 *   - 额度接口 `GetAFPUsage` 在控制面，只认 **V4 签名（AK/SK 或 STS）**
 *   - 所以"只输入 API Key"读不到额度，"输入了也不准"不是 bug，是产品边界
 *
 * GetAFPUsage 返回四个窗口：5 小时 / 1 天 / 1 周 / 1 月，每个窗口有 Quota / Used / ResetTime。
 * 这比 `arkcli usage plan` 的三窗口更全，且不依赖任何浏览器登录态。
 */

import { callOpenApi } from './volc-sign.js';

const num = (v) => {
  const n = Number(String(v == null ? 0 : v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const WINDOW_LABELS = {
  AFPFiveHour: 'fiveHour',
  AFPDaily: 'daily',
  AFPWeekly: 'weekly',
  AFPMonthly: 'monthly',
};

function normalizeWindow(info) {
  if (!info) return null;
  const total = num(info.Quota);
  const used = num(info.Used);
  const resetMs = info.ResetTime == null ? null : num(info.ResetTime);
  return {
    used,
    total,
    percent: total > 0 ? Math.round((used / total) * 10000) / 100 : 0,
    resetAt: resetMs ? new Date(resetMs).toISOString() : null,
  };
}

/**
 * 查套餐额度。
 * @param {{accessKey:string, secretKey:string, sessionToken?:string}} creds
 * @returns {Promise<{available:true, planType:string|null, windows:object, source:'afp'}>}
 */
export async function fetchAfpUsage({ accessKey, secretKey, sessionToken = '' }) {
  const json = await callOpenApi({ accessKey, secretKey, action: 'GetAFPUsage', sessionToken });
  const data = (json && json.Result) || json || {};
  const windows = {};
  for (const [field, key] of Object.entries(WINDOW_LABELS)) {
    windows[key] = normalizeWindow(data[field]);
  }
  const anyWindow = Object.values(windows).some(Boolean);
  if (!anyWindow) {
    throw new Error('GetAFPUsage 返回里没有额度窗口（可能不是套餐账号）');
  }
  return {
    available: true,
    planType: data.PlanType || null,
    windows,
    source: 'afp',
  };
}

/**
 * 用量明细（按天/小时，可按模型、档位、时间过滤）。
 * @param {{accessKey:string, secretKey:string, interval?:'Day'|'Hour', filter?:object}} opts
 */
export async function fetchUsageDetails({ accessKey, secretKey, sessionToken = '', interval = 'Day', filter = undefined }) {
  const body = { QueryInterval: interval === 'Hour' ? 'Hour' : 'Day' };
  if (filter && typeof filter === 'object') body.Filter = filter;
  const json = await callOpenApi({ accessKey, secretKey, action: 'GetUsageDetails', body, sessionToken });
  const data = (json && json.Result) || json || {};
  const details = Array.isArray(data.Details) ? data.Details : [];
  return {
    available: true,
    interval: body.QueryInterval,
    details: details.map((d) => ({
      planType: d.PlanType || d.PlanTier || '',
      model: d.ModelName || d.Model || '',
      used: num(d.Usage != null ? d.Usage : d.AFPUsage),
      time: d.Time || d.Timestamp || '',
    })),
    source: 'afp',
  };
}

export { WINDOW_LABELS };
