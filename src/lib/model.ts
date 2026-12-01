export type Run = { text: string; color?: string; bold?: boolean; italic?: boolean };
export type Edition = 'java' | 'bedrock' | 'crossplay';
export type Status = 'approved' | 'pending' | 'rejected' | 'archived';
export interface Server {
  id: number; slug: string; name: string; address: string; port: number; edition: Edition;
  region: 'cn' | 'global'; locale: string; auth_mode: 'online' | 'littleskin' | 'offline';
  version_range: string; tags: string[]; summary: string; description: string;
  website_url: string; qq_group: string; kook_url: string; status: Status; featured: number; verified_owner: number;
  contact: string; ip_hash: string; review_note: string;
  last_online: number | null; last_players_online: number | null; last_players_max: number | null;
  last_latency_ms: number | null; last_version: string | null; last_motd_json: Run[];
  last_icon_data_url: string | null; last_checked_at: number | null;
  uptime_24h: number | null; uptime_7d: number | null; peak_24h: number | null;
  created_at: number; updated_at: number;
}
export interface Sample {
  server_id: number; sampled_at: number; online: number;
  players_online: number | null; players_max: number | null; latency_ms: number | null;
}
export interface ProbeReading {
  online: boolean; playersOnline: number | null; playersMax: number | null;
  latencyMs: number | null; version: string | null; motd: Run[]; icon: string | null;
}
