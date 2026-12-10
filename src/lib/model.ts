import type { CharityProfile } from '../components/charity-profile.ts';

export type Run = { text: string; color?: string; bold?: boolean; italic?: boolean };
export const LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja'] as const;
export const EDITIONS = ['java', 'bedrock', 'crossplay'] as const;
export type Edition = (typeof EDITIONS)[number];

const JAVA_PORT = 25565;
export const DEFAULT_PORTS = { java: JAVA_PORT, bedrock: 19132, crossplay: JAVA_PORT } as const satisfies Record<Edition, number>;
export const PROBE_INTERVAL_MS = 5 * 60_000;

export type Status = 'approved' | 'pending' | 'rejected' | 'archived';
export const REGIONS = ['cn', 'global'] as const;
export const AUTH_MODES = ['online', 'littleskin', 'offline'] as const;
export interface ProbeTarget { address: string; port: number; edition: Edition }
/** 公益体检档案四列（可空：未标注即 null，见 components/charity-profile.ts）。 */
export interface Server extends ProbeTarget, CharityProfile {
  id: number; slug: string; name: string;
  region: (typeof REGIONS)[number]; locale: string; auth_mode: (typeof AUTH_MODES)[number];
  version_range: string; tags: string[]; summary: string; description: string;
  website_url: string; qq_group: string; kook_url: string; status: Status; featured: number; verified_owner: number;
  /** 1 = 公开面隐藏地址（见 address-privacy.ts）；探针与后台仍用真实地址。 */
  hide_address: number;
  owner_user_id?: number | null;
  /** 登录投稿的账号；仅内部/后台读取，公开投影（getServer、listLiveServers）不含此字段。 */
  submitted_by_user_id?: number | null;
  contact: string; ip_hash: string; review_note: string;
  last_online: number | null; consecutive_failures: number; last_players_online: number | null; last_players_max: number | null;
  last_latency_ms: number | null; last_version: string | null; last_motd_json: Run[];
  last_icon_data_url: string | null; last_checked_at: number | null;
  uptime_24h: number | null; uptime_7d: number | null; peak_24h: number | null;
  created_at: number; updated_at: number;
}
export interface ProbeReading {
  online: boolean; playersOnline: number | null; playersMax: number | null;
  latencyMs: number | null; version: string | null; motd: Run[]; icon: string | null;
}
