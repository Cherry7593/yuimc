/**
 * 信息纠错 / 举报：前台表单、后台列表与 API 共用的纯常量 / 纯函数（无 DOM、无数据库）。
 *
 * 契约：
 * - POST /api/reports { slug, reason, detail, hp? }（游客与登录用户均可）→ 201 { ok:true }
 *     · 400 { error:'invalid_input', fields?:{ reason?, detail? } } · 404 · 409 duplicate · 429
 * - POST /api/admin/reports { reportId, status:'resolved'|'dismissed', note? }（guardAdmin）；只能从 open 结案，不可重开。
 * - 后台 SSR：adminReports(filter, page) → AdminReportRow[]（每页 REPORT_PAGE_SIZE 条），reportCounts() → Record<ReportStatus, number>。
 */

// 顺序即表单与后台展示顺序；新增原因时 community-schema.ts 会自动重建 server_reports 的 CHECK 约束。
export const REPORT_REASONS = ['p2w', 'offline', 'contact', 'info', 'abuse', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const REPORT_REASON_LABEL: Record<ReportReason, string> = {
  p2w: '涉嫌卖数值 / 非公益服',
  offline: '地址失效 / 已关服',
  contact: '联系方式失效',
  info: '介绍、版本等信息有误',
  abuse: '违规、诈骗或恶意内容',
  other: '其他',
};
export const isReportReason = (v: unknown): v is ReportReason => REPORT_REASONS.includes(v as ReportReason);

/** 说明必填：去首尾空格后 REPORT_DETAIL_MIN–REPORT_DETAIL_MAX 个 Unicode 码点。 */
export const REPORT_DETAIL_MIN = 4;
export const REPORT_DETAIL_MAX = 300;
export const REPORT_NOTE_MAX = 500;

export const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export type ReportFilter = ReportStatus | 'all';
export const REPORT_STATUS_LABEL: Record<ReportStatus, string> = { open: '待处理', resolved: '已处理', dismissed: '已忽略' };
export const isReportStatus = (v: unknown): v is ReportStatus => REPORT_STATUSES.includes(v as ReportStatus);

export const REPORT_PAGE_SIZE = 20;

/** 后台列表行；reporter 为 null 表示游客提交。时间戳为毫秒。 */
export interface AdminReportRow {
  id: number;
  server_id: number;
  server_name: string;
  server_slug: string;
  server_status: string;
  /** 被举报服务器当前是否仍在公开目录（approved 且符合中文正版公益准入）。 */
  server_public: boolean;
  reason: ReportReason;
  detail: string;
  status: ReportStatus;
  reporter: string | null;
  created_at: number;
  handled_at: number | null;
  admin_note: string | null;
}

/** 后台筛选：缺省 / 非法值为待处理。 */
export function parseReportFilter(raw: string | null | undefined): ReportFilter {
  const v = (raw ?? '').trim();
  return v === 'all' || isReportStatus(v) ? v : 'open';
}

export function adminReportsHref(filter: ReportFilter = 'open', page = 1): string {
  const q = new URLSearchParams({ view: 'reports' });
  if (filter !== 'open') q.set('rstatus', filter);
  if (page > 1) q.set('rpage', String(Math.floor(page)));
  return `/admin?${q}`;
}

export type ReportFieldError = 'invalid' | 'required' | 'too_short' | 'too_long';
export type ReportFieldErrors = Partial<Record<'reason' | 'detail', ReportFieldError>>;

/** 与服务端一致的校验；返回空对象表示通过。 */
export function validateReportDraft(reason: unknown, detail: unknown): ReportFieldErrors {
  const errors: ReportFieldErrors = {};
  if (!isReportReason(reason)) errors.reason = reason ? 'invalid' : 'required';
  if (typeof detail !== 'string') errors.detail = detail == null ? 'required' : 'invalid';
  else {
    const n = [...detail.trim()].length;
    if (!n) errors.detail = 'required';
    else if (n < REPORT_DETAIL_MIN) errors.detail = 'too_short';
    else if (n > REPORT_DETAIL_MAX) errors.detail = 'too_long';
  }
  return errors;
}

export function reportFieldMessage(field: string, code: unknown): string {
  if (field === 'reason') return '请选择问题类型。';
  if (field === 'note') return `处理备注最多 ${REPORT_NOTE_MAX} 个字。`;
  if (field === 'detail') return code === 'too_long' ? `说明最多 ${REPORT_DETAIL_MAX} 个字。` : `请写明具体情况（至少 ${REPORT_DETAIL_MIN} 个字）。`;
  return '请检查填写内容。';
}
