// 认领页“身份预期”标记：SSR 渲染与 /api/claim 共用的纯函数，无依赖，可在浏览器端导入。
// 只含 uid 与会话版本，不含邮箱或任何凭据；它不是授权依据（授权只认会话 cookie），只用于发现旧标签页已换号。

/** 可选请求头：缺省时接口行为不变；出现且与当前会话不符时返回 409 account_changed。 */
export const CLAIM_ACCOUNT_HEADER = 'x-claim-account';

/** 合法标记形如 u12v1099511627776（两段均为不含前导零的正整数）。 */
export const CLAIM_ACCOUNT_RE = /^u[1-9]\d{0,15}v[1-9]\d{0,15}$/;

export function claimAccountKey(user: { readonly id: number; readonly sessionVersion: number }): string {
  return `u${user.id}v${user.sessionVersion}`;
}
