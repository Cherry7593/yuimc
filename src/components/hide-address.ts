/**
 * 「隐藏直连 IP」开关共用文案与前端预检（投稿页 / 后台编辑 / 服主地址设置）。
 * 服务端规则相同：勾选后至少要有一个可公开的入口；失败返回 { fields: { hide_address: '<中文说明>' } }。
 */
export const HIDE_ADDRESS_LABEL = '隐藏直连 IP（改为加群获取）';
export const HIDE_ADDRESS_HINT = '公开页面、API 与徽章不再显示地址和端口，玩家需通过 QQ 群、KOOK 或官网获取。';
export const HIDE_ADDRESS_NEED_CONTACT = '请至少填写一个可公开的 QQ 群、KOOK 或官网入口';

export const CONTACT_FIELDS = ['qq_group', 'kook_url', 'website_url'] as const;
type Contacts = Partial<Record<(typeof CONTACT_FIELDS)[number], string>>;

/** 勾选隐藏却没有任何公开入口时返回错误文案。 */
export function hideAddressError(hide: boolean, c: Contacts): string | null {
  return hide && !CONTACT_FIELDS.some((k) => c[k]?.trim()) ? HIDE_ADDRESS_NEED_CONTACT : null;
}

/** 服务端字段值若已是中文说明（而非错误码），原样展示。 */
export const readableField = (v: unknown): string | null =>
  typeof v === 'string' && /[\u4e00-\u9fff]/.test(v) ? v : null;

/** 服主地址表单的字段错误码 → 中文。 */
const OWNER_FIELD_MSG: Record<string, string> = {
  'address:required': '请填写服务器地址',
  'address:invalid': '请输入有效的域名或 IPv4 地址，例如 play.example.com',
  'address:not_allowed': '仅支持公网域名或公网 IPv4 地址',
  'port:invalid': '端口应为 1025–65535 之间的整数',
  'port:not_allowed': '该端口不可用：需在 1025–65535 之间，且不是常见敏感端口',
  'port:conflict': '地址里的端口与端口栏不一致',
  'qq_group:invalid': 'QQ 群号应为 5–12 位数字',
  'kook_url:invalid': '请填写 kook.top 的邀请链接',
  'website_url:invalid': '请填写 http(s) 开头的公网网址',
  'hide_address:invalid': '隐藏设置无效，请刷新后重试',
};
export function ownerFieldMessage(field: string, code: unknown): string {
  return readableField(code) ?? OWNER_FIELD_MSG[`${field}:${code}`]
    ?? (code === 'too_long' ? '内容太长' : code === 'unknown_field' ? '不支持的字段，请刷新页面后重试' : '格式不正确');
}
