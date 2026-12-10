import type { DatabaseSync } from 'node:sqlite';

/** 近期开荒 / 新周目日历表（幂等）。服务器删除时级联删除；提交账号删除时置空。 */
export const LAUNCHES_DDL = `
CREATE TABLE IF NOT EXISTS server_launches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('new_season', 'major_update', 'event')),
  launch_date TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_launches_date ON server_launches(launch_date, id);
CREATE INDEX IF NOT EXISTS idx_server_launches_server ON server_launches(server_id, launch_date);
`;

/** 启动迁移写锁内调用（依赖 users 表，须在 migrateCommunity 之后）。 */
export function migrateLaunches(d: DatabaseSync) {
  d.exec(LAUNCHES_DDL);
}
