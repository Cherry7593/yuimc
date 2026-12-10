import type { DatabaseSync } from 'node:sqlite';
import { REPORT_REASONS } from '../components/report.ts';

const reportsTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
      id INTEGER PRIMARY KEY, server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK(reason IN (${REPORT_REASONS.map(r => `'${r}'`).join(',')})),
      detail TEXT NOT NULL CHECK(length(detail) BETWEEN 4 AND 300),
      reporter_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, ip_hash TEXT NOT NULL CHECK(length(ip_hash)>0),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed')),
      admin_note TEXT CHECK(admin_note IS NULL OR length(admin_note) BETWEEN 1 AND 500),
      created_at INTEGER NOT NULL, resolved_at INTEGER,
      CHECK((status='open')=(resolved_at IS NULL))
    );`;
const REPORT_INDEXES = `
    CREATE UNIQUE INDEX IF NOT EXISTS reports_open_ip ON server_reports(server_id,ip_hash) WHERE status='open';
    CREATE UNIQUE INDEX IF NOT EXISTS reports_open_user ON server_reports(server_id,reporter_user_id) WHERE status='open' AND reporter_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS reports_queue ON server_reports(status,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS reports_recent ON server_reports(created_at DESC,id DESC);`;
const REPORTS_DDL = `${reportsTable('server_reports')}${REPORT_INDEXES}`;
const REPORT_COLUMNS = 'id,server_id,reason,detail,reporter_user_id,ip_hash,status,admin_note,created_at,resolved_at';

/**
 * 旧库的 server_reports 带着旧的 reason CHECK 枚举（SQLite 不能改约束）：按官方「建新表 → 复制 → 删旧 → 改名」重建，
 * 保留全部历史举报（含 id）。幂等：表定义已包含当前每个原因时什么都不做。调用方持有写锁。
 */
function migrateReportReasons(d: DatabaseSync) {
  const sql = String(d.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='server_reports'").get()?.sql ?? '');
  if (!sql || REPORT_REASONS.every(r => sql.includes(`'${r}'`))) return;
  d.exec(`DROP TABLE IF EXISTS server_reports_migrating;
    ${reportsTable('server_reports_migrating')}
    INSERT INTO server_reports_migrating(${REPORT_COLUMNS}) SELECT ${REPORT_COLUMNS} FROM server_reports;
    DROP TABLE server_reports;
    ALTER TABLE server_reports_migrating RENAME TO server_reports;
    ${REPORT_INDEXES}`);
}

/** Called under the startup migration write lock; legacy listings remain unbound. */
export function migrateCommunity(d: DatabaseSync) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE CHECK(email=lower(trim(email))),
      nickname TEXT NOT NULL CHECK(length(nickname) BETWEEN 2 AND 24), session_version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS user_identities (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, provider_uid TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(provider,provider_uid)
    );
    CREATE TABLE IF NOT EXISTS email_login_codes (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), consumed_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS email_codes_recent ON email_login_codes(email,created_at);
    CREATE INDEX IF NOT EXISTS email_codes_cleanup ON email_login_codes(created_at);
    CREATE TABLE IF NOT EXISTS server_likes (
      server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, PRIMARY KEY(server_id,user_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS server_reviews (
      id INTEGER PRIMARY KEY, server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, rating INTEGER NOT NULL CHECK(typeof(rating)='integer' AND rating BETWEEN 1 AND 5),
      content TEXT NOT NULL CHECK(length(content) BETWEEN 5 AND 500), status TEXT NOT NULL DEFAULT 'visible' CHECK(status IN ('visible','hidden')),
      owner_reply TEXT CHECK(length(owner_reply) BETWEEN 1 AND 500), owner_replied_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(server_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS reviews_public ON server_reviews(server_id,status,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS reviews_admin ON server_reviews(updated_at DESC,id DESC);
    ${REPORTS_DDL}
    CREATE TABLE IF NOT EXISTS review_helpful (
      review_id INTEGER NOT NULL REFERENCES server_reviews(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, PRIMARY KEY(review_id,user_id)
    ) WITHOUT ROWID;
  `);
  migrateReportReasons(d);
  const cols = new Set(d.prepare('PRAGMA table_info(servers)').all().map(col => col.name));
  if (!cols.has('owner_user_id')) {
    d.exec('ALTER TABLE servers ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  }
  // 登录投稿时的会话账号（仅后台可见）；旧投稿与游客投稿为 NULL。不是服主身份，过审时管理员显式勾选才绑定为服主。
  if (!cols.has('submitted_by_user_id')) {
    d.exec('ALTER TABLE servers ADD COLUMN submitted_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  }
}
