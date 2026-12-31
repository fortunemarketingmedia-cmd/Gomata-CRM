import type { Migration } from './types.js';

/**
 * 002 — Phase 1 security, staff administration and integrity.
 *
 * Additive only: new columns default safely, new tables start empty and no
 * existing row is changed. Indexes that would fail on legacy duplicate data
 * are created conditionally and raise a WARNING instead of aborting start-up.
 */
export const migration002: Migration = {
  version: '002',
  name: 'phase1_security_and_integrity',
  statements: [
    // Staff accounts: login throttling, lifecycle and provenance.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by BIGINT REFERENCES users(id) ON DELETE SET NULL`,
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM users GROUP BY LOWER(email) HAVING COUNT(*) > 1) THEN
         CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users(LOWER(email));
       ELSE
         RAISE WARNING 'users contains e-mail addresses that differ only by case; idx_users_email_lower was not created';
       END IF;
     END $$`,

    // Channel partner accounts: same throttling fields.
    `ALTER TABLE channel_partners ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ`,
    `ALTER TABLE channel_partners ADD COLUMN IF NOT EXISTS failed_login_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE channel_partners ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`,
    `ALTER TABLE channel_partners ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ`,

    // Session metadata so administrators can see and revoke sessions.
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64) NOT NULL DEFAULT ''`,
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent VARCHAR(300) NOT NULL DEFAULT ''`,
    `ALTER TABLE channel_partner_sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE channel_partner_sessions ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64) NOT NULL DEFAULT ''`,
    `ALTER TABLE channel_partner_sessions ADD COLUMN IF NOT EXISTS user_agent VARCHAR(300) NOT NULL DEFAULT ''`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_partner_sessions_partner ON channel_partner_sessions(partner_id, expires_at)`,

    // Single-use, expiring password reset / account setup tokens (only a SHA-256 hash is stored).
    `CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
      partner_id BIGINT REFERENCES channel_partners(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      purpose VARCHAR(10) NOT NULL DEFAULT 'RESET' CHECK(purpose IN ('RESET','SETUP')),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      requested_ip VARCHAR(64) NOT NULL DEFAULT '',
      created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK((user_id IS NULL) <> (partner_id IS NULL))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_reset_tokens_user ON password_reset_tokens(user_id) WHERE used_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_reset_tokens_partner ON password_reset_tokens(partner_id) WHERE used_at IS NULL`,

    // Project-level access. A non-administrator with no rows keeps workspace-wide project access.
    `CREATE TABLE IF NOT EXISTS user_project_access (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id BIGINT NOT NULL REFERENCES realestate_projects(id) ON DELETE CASCADE,
      granted_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
      granted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(user_id, project_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_project_access_project ON user_project_access(project_id)`,

    // Audit trail: who (staff, partner, system, public), from where, and append-only.
    `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_type VARCHAR(10) NOT NULL DEFAULT 'USER'`,
    `ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_actor_type_check`,
    `ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_actor_type_check CHECK(actor_type IN ('USER','PARTNER','SYSTEM','PUBLIC'))`,
    `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS partner_id BIGINT`,
    `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64) NOT NULL DEFAULT ''`,
    `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS user_agent VARCHAR(300) NOT NULL DEFAULT ''`,
    `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS request_id VARCHAR(64) NOT NULL DEFAULT ''`,
    `CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action, created_at DESC)`,
    `CREATE OR REPLACE FUNCTION gomata_audit_logs_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       RAISE EXCEPTION 'audit_logs is append-only (% blocked)', TG_OP;
     END $$`,
    `DROP TRIGGER IF EXISTS audit_logs_append_only ON audit_logs`,
    `CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION gomata_audit_logs_append_only()`,

    // Indexes on foreign keys and hot filters that the API queries constantly.
    `CREATE INDEX IF NOT EXISTS idx_followups_lead ON followups(lead_id, kind, status)`,
    `CREATE INDEX IF NOT EXISTS idx_followups_assignee ON followups(assigned_to, status, scheduled_at)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_payments_booking ON booking_payments(booking_id, paid_at)`,
    `CREATE INDEX IF NOT EXISTS idx_booking_documents_booking ON booking_documents(booking_id)`,
    `CREATE INDEX IF NOT EXISTS idx_partner_documents_partner ON channel_partner_documents(partner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_commissions_booking ON commissions(booking_id)`,
    `CREATE INDEX IF NOT EXISTS idx_site_visits_lead ON site_visits(lead_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_leads_partner ON leads(channel_partner_id) WHERE channel_partner_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_bookings_partner ON plot_bookings(channel_partner_id) WHERE channel_partner_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_bookings_created_by ON plot_bookings(created_by)`,

    // At most one pending reminder per lead and stage kind (the API already upserts this way).
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM followups WHERE lead_id IS NOT NULL AND status='PENDING' GROUP BY lead_id, kind HAVING COUNT(*) > 1) THEN
         CREATE UNIQUE INDEX IF NOT EXISTS idx_followups_one_pending ON followups(lead_id, kind) WHERE lead_id IS NOT NULL AND status='PENDING';
       ELSE
         RAISE WARNING 'followups has duplicate pending reminders for the same lead and kind; idx_followups_one_pending was not created';
       END IF;
     END $$`,

    // Payment modes were only validated by the API; enforce them for new rows (NOT VALID leaves legacy rows untouched).
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='booking_payments_mode_check') THEN
         ALTER TABLE booking_payments ADD CONSTRAINT booking_payments_mode_check CHECK(mode IN ('CASH','CHEQUE','BANK_TRANSFER','UPI','CARD','OTHER')) NOT VALID;
       END IF;
     END $$`
  ]
};
