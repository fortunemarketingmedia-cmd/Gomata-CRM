import type { Migration } from './types.js';

/**
 * 003 — Phase 2 business workflows.
 *
 * Additive and data-preserving: new tables start empty, new columns default
 * safely and no existing business value is rewritten. Where a legacy row needs
 * a value in a new column (ownership share of an existing booking, a manual
 * status override for a plot sold outside the CRM) it is derived from the row
 * itself, so plot and booking statuses stay exactly as they were.
 *
 * Integrity added at database level (application checks give friendly
 * messages; these are the backstop under concurrency):
 *  - a plot never carries more active bookings than investor slots, nor more
 *    than 100 % ownership (row lock on the plot serialises concurrent bookings);
 *  - one active booking per lead and plot, one active hold per plot;
 *  - booking payments, refunds and booking history are append-only; a payment
 *    can only change from RECORDED to REVERSED, with its reversal details.
 *
 * Custom SQLSTATE GV409 marks business-rule conflicts (HTTP 409 in the API).
 */
export const migration003: Migration = {
  version: '003',
  name: 'phase2_workflows',
  statements: [
    // Generic append-only guard (audit_logs keeps its own function from 002).
    `CREATE OR REPLACE FUNCTION gomata_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       RAISE EXCEPTION '% is append-only (% blocked)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'GV409';
     END $$`,

    // ---------------------------------------------------------------- staff
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS accepting_leads BOOLEAN NOT NULL DEFAULT TRUE`,

    // ---------------------------------------------------------------- leads
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS archived_by BIGINT REFERENCES users(id) ON DELETE SET NULL`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS archive_reason VARCHAR(500) NOT NULL DEFAULT ''`,
    `CREATE INDEX IF NOT EXISTS idx_leads_archived ON leads(archived_at) WHERE archived_at IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_leads_whatsapp ON leads(whatsapp_number) WHERE whatsapp_number IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_leads_meta_lead ON leads(meta_lead_id) WHERE meta_lead_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_leads_updated ON leads(updated_at DESC)`,
    `ALTER TABLE lead_activities DROP CONSTRAINT IF EXISTS lead_activities_type_check`,
    `ALTER TABLE lead_activities ADD CONSTRAINT lead_activities_type_check CHECK(type IN (
       'CREATED','REMARK','TYPE_CHANGED','DETAILS_UPDATED','STAGE_CHANGED','FOLLOWUP_SCHEDULED','FOLLOWUP_COMPLETED','FOLLOWUP_RESCHEDULED',
       'SOURCE_CAPTURED','WHATSAPP_MESSAGE','SITE_VISIT_UPDATED','BOOKING_CREATED','DUPLICATE_MERGED',
       'ASSIGNMENT_CHANGED','ARCHIVED','RESTORED','BOOKING_CANCELLED','BOOKING_UPDATED','PAYMENT_RECORDED','PAYMENT_REVERSED','REFUND_RECORDED','DOCUMENT_UPLOADED'))`,

    // ------------------------------------------------------------ inventory
    // A manual status that the booking-derived status must not overwrite:
    // BLOCKED (withdrawn from sale) or SOLD (sold outside the CRM).
    `ALTER TABLE plots ADD COLUMN IF NOT EXISTS status_override VARCHAR(10) CHECK(status_override IN ('BLOCKED','SOLD'))`,
    `UPDATE plots pl SET status_override='SOLD' WHERE pl.status='SOLD' AND pl.status_override IS NULL
       AND NOT EXISTS(SELECT 1 FROM plot_bookings b WHERE b.plot_id=pl.id AND b.status<>'CANCELLED')`,
    `UPDATE plots pl SET status_override='BLOCKED' WHERE pl.status='BLOCKED' AND pl.status_override IS NULL
       AND NOT EXISTS(SELECT 1 FROM plot_holds h WHERE h.plot_id=pl.id AND h.status='ACTIVE' AND h.held_until>CURRENT_TIMESTAMP)`,
    `ALTER TABLE plot_holds ADD COLUMN IF NOT EXISTS released_by BIGINT REFERENCES users(id) ON DELETE SET NULL`,
    `ALTER TABLE plot_holds ADD COLUMN IF NOT EXISTS release_reason VARCHAR(500) NOT NULL DEFAULT ''`,
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM plot_holds WHERE status='ACTIVE' GROUP BY plot_id HAVING COUNT(*) > 1) THEN
         CREATE UNIQUE INDEX IF NOT EXISTS idx_plot_holds_one_active ON plot_holds(plot_id) WHERE status='ACTIVE';
       ELSE
         RAISE WARNING 'plot_holds has several active holds on one plot; idx_plot_holds_one_active was not created';
       END IF;
     END $$`,

    // ------------------------------------------------------------- bookings
    `ALTER TABLE plot_bookings ADD COLUMN IF NOT EXISTS ownership_percent NUMERIC(6,3)`,
    `UPDATE plot_bookings b SET ownership_percent=ROUND(100.0/GREATEST(1,pl.max_investors),3) FROM plots pl WHERE pl.id=b.plot_id AND b.ownership_percent IS NULL`,
    `ALTER TABLE plot_bookings ALTER COLUMN ownership_percent SET DEFAULT 100`,
    `ALTER TABLE plot_bookings ALTER COLUMN ownership_percent SET NOT NULL`,
    `ALTER TABLE plot_bookings DROP CONSTRAINT IF EXISTS plot_bookings_ownership_check`,
    `ALTER TABLE plot_bookings ADD CONSTRAINT plot_bookings_ownership_check CHECK(ownership_percent > 0 AND ownership_percent <= 100)`,
    `ALTER TABLE plot_bookings ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`,
    `ALTER TABLE plot_bookings ADD COLUMN IF NOT EXISTS cancelled_by BIGINT REFERENCES users(id) ON DELETE SET NULL`,
    `ALTER TABLE plot_bookings ADD COLUMN IF NOT EXISTS cancellation_reason VARCHAR(1000) NOT NULL DEFAULT ''`,
    `ALTER TABLE plot_bookings ADD COLUMN IF NOT EXISTS fully_paid_at TIMESTAMPTZ`,
    // A cancelled booking no longer blocks the same customer from booking the plot again.
    `ALTER TABLE plot_bookings DROP CONSTRAINT IF EXISTS plot_bookings_plot_id_lead_id_key`,
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM plot_bookings WHERE status<>'CANCELLED' GROUP BY plot_id, lead_id HAVING COUNT(*) > 1) THEN
         CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_one_active_per_lead_plot ON plot_bookings(plot_id, lead_id) WHERE status<>'CANCELLED';
       ELSE
         RAISE WARNING 'plot_bookings has duplicate active bookings; idx_bookings_one_active_per_lead_plot was not created';
       END IF;
     END $$`,
    `CREATE OR REPLACE FUNCTION gomata_check_plot_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE cap INTEGER; used INTEGER; share NUMERIC;
     BEGIN
       IF NEW.status = 'CANCELLED' THEN RETURN NEW; END IF;
       SELECT max_investors INTO cap FROM plots WHERE id = NEW.plot_id FOR UPDATE;
       SELECT COUNT(*), COALESCE(SUM(ownership_percent), 0) INTO used, share
         FROM plot_bookings WHERE plot_id = NEW.plot_id AND status <> 'CANCELLED' AND id <> NEW.id;
       IF used + 1 > cap THEN
         RAISE EXCEPTION 'All investor slots for this unit are already allocated' USING ERRCODE = 'GV409';
       END IF;
       IF share + NEW.ownership_percent > 100.0005 THEN
         RAISE EXCEPTION 'Only % %% ownership of this unit is still available', GREATEST(0, 100 - share) USING ERRCODE = 'GV409';
       END IF;
       RETURN NEW;
     END $$`,
    `DROP TRIGGER IF EXISTS plot_bookings_allocation ON plot_bookings`,
    `CREATE TRIGGER plot_bookings_allocation BEFORE INSERT OR UPDATE OF status, ownership_percent, plot_id ON plot_bookings
       FOR EACH ROW EXECUTE FUNCTION gomata_check_plot_allocation()`,
    `CREATE OR REPLACE FUNCTION gomata_check_plot_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE used INTEGER;
     BEGIN
       SELECT COUNT(*) INTO used FROM plot_bookings WHERE plot_id = NEW.id AND status <> 'CANCELLED';
       IF used > NEW.max_investors THEN
         RAISE EXCEPTION 'This unit already has % active investors; maximum investors cannot be lower', used USING ERRCODE = 'GV409';
       END IF;
       RETURN NEW;
     END $$`,
    `DROP TRIGGER IF EXISTS plots_capacity ON plots`,
    `CREATE TRIGGER plots_capacity BEFORE UPDATE OF max_investors ON plots FOR EACH ROW EXECUTE FUNCTION gomata_check_plot_capacity()`,

    // Booking history: every change to a booking, append-only.
    `CREATE TABLE IF NOT EXISTS booking_events (
       id BIGSERIAL PRIMARY KEY,
       booking_id BIGINT NOT NULL REFERENCES plot_bookings(id),
       event_type VARCHAR(40) NOT NULL,
       from_status VARCHAR(16),
       to_status VARCHAR(16),
       amount NUMERIC(16,2),
       reason VARCHAR(1000) NOT NULL DEFAULT '',
       details JSONB NOT NULL DEFAULT '{}'::jsonb,
       user_id BIGINT REFERENCES users(id),
       created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_booking_events_booking ON booking_events(booking_id, created_at)`,
    `DROP TRIGGER IF EXISTS booking_events_append_only ON booking_events`,
    `CREATE TRIGGER booking_events_append_only BEFORE UPDATE OR DELETE ON booking_events FOR EACH ROW EXECUTE FUNCTION gomata_append_only()`,
    `INSERT INTO booking_events(booking_id,event_type,to_status,amount,reason,details,user_id,created_at)
       SELECT b.id,'CREATED',b.status,b.quoted_price,'Recorded before booking history was introduced',jsonb_build_object('legacy',true),b.created_by,b.created_at
       FROM plot_bookings b WHERE NOT EXISTS(SELECT 1 FROM booking_events e WHERE e.booking_id=b.id)`,

    // ------------------------------------------------------------- payments
    `ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS status VARCHAR(10) NOT NULL DEFAULT 'RECORDED'`,
    `ALTER TABLE booking_payments DROP CONSTRAINT IF EXISTS booking_payments_status_check`,
    `ALTER TABLE booking_payments ADD CONSTRAINT booking_payments_status_check CHECK(status IN ('RECORDED','REVERSED'))`,
    `ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ`,
    `ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS reversed_by BIGINT REFERENCES users(id)`,
    `ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS reversal_reason VARCHAR(1000) NOT NULL DEFAULT ''`,
    `ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS replaces_payment_id BIGINT REFERENCES booking_payments(id)`,
    `ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(80)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_idempotency ON booking_payments(booking_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM booking_payments WHERE reference<>'' AND status='RECORDED' GROUP BY booking_id, mode, reference HAVING COUNT(*) > 1) THEN
         CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_unique_reference ON booking_payments(booking_id, mode, LOWER(reference)) WHERE reference<>'' AND status='RECORDED';
       ELSE
         RAISE WARNING 'booking_payments has repeated references; idx_payments_unique_reference was not created';
       END IF;
     END $$`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_correction ON booking_payments(replaces_payment_id) WHERE replaces_payment_id IS NOT NULL AND status='RECORDED'`,
    `CREATE OR REPLACE FUNCTION gomata_booking_payments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF TG_OP = 'DELETE' THEN
         RAISE EXCEPTION 'Payments cannot be deleted; record a reversal instead' USING ERRCODE = 'GV409';
       END IF;
       IF NEW.booking_id <> OLD.booking_id OR NEW.amount <> OLD.amount OR NEW.paid_at <> OLD.paid_at OR NEW.mode <> OLD.mode
          OR NEW.reference <> OLD.reference OR NEW.received_by <> OLD.received_by OR NEW.created_at <> OLD.created_at
          OR NEW.notes <> OLD.notes OR NEW.replaces_payment_id IS DISTINCT FROM OLD.replaces_payment_id
          OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
         RAISE EXCEPTION 'Recorded payments cannot be edited; reverse and re-record them' USING ERRCODE = 'GV409';
       END IF;
       IF OLD.status = 'REVERSED' AND (NEW.status <> 'REVERSED' OR NEW.reversed_at IS DISTINCT FROM OLD.reversed_at
          OR NEW.reversal_reason <> OLD.reversal_reason OR NEW.reversed_by IS DISTINCT FROM OLD.reversed_by) THEN
         RAISE EXCEPTION 'A reversed payment cannot be changed' USING ERRCODE = 'GV409';
       END IF;
       IF NEW.status = 'REVERSED' AND OLD.status = 'RECORDED' AND (NEW.reversed_at IS NULL OR LENGTH(TRIM(NEW.reversal_reason)) < 3) THEN
         RAISE EXCEPTION 'A payment reversal needs a reason' USING ERRCODE = 'GV409';
       END IF;
       RETURN NEW;
     END $$`,
    `DROP TRIGGER IF EXISTS booking_payments_guard ON booking_payments`,
    `CREATE TRIGGER booking_payments_guard BEFORE UPDATE OR DELETE ON booking_payments FOR EACH ROW EXECUTE FUNCTION gomata_booking_payments_guard()`,

    `CREATE TABLE IF NOT EXISTS booking_refunds (
       id BIGSERIAL PRIMARY KEY,
       booking_id BIGINT NOT NULL REFERENCES plot_bookings(id),
       amount NUMERIC(16,2) NOT NULL CHECK(amount > 0),
       refunded_at DATE NOT NULL,
       mode VARCHAR(30) NOT NULL CHECK(mode IN ('CASH','CHEQUE','BANK_TRANSFER','UPI','CARD','OTHER')),
       reference VARCHAR(120) NOT NULL DEFAULT '',
       reason VARCHAR(1000) NOT NULL,
       created_by BIGINT NOT NULL REFERENCES users(id),
       created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_refunds_booking ON booking_refunds(booking_id)`,
    `DROP TRIGGER IF EXISTS booking_refunds_append_only ON booking_refunds`,
    `CREATE TRIGGER booking_refunds_append_only BEFORE UPDATE OR DELETE ON booking_refunds FOR EACH ROW EXECUTE FUNCTION gomata_append_only()`,

    // ---------------------------------------------------------- commissions
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS base_amount NUMERIC(16,2)`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS rate_type VARCHAR(15)`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS rate_value NUMERIC(16,2)`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS approved_by BIGINT REFERENCES users(id)`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS paid_by BIGINT REFERENCES users(id)`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS cancellation_reason VARCHAR(1000) NOT NULL DEFAULT ''`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS recovery_status VARCHAR(12) NOT NULL DEFAULT 'NONE'`,
    `ALTER TABLE commissions DROP CONSTRAINT IF EXISTS commissions_recovery_status_check`,
    `ALTER TABLE commissions ADD CONSTRAINT commissions_recovery_status_check CHECK(recovery_status IN ('NONE','PENDING','RECOVERED','WAIVED'))`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS recovery_reference VARCHAR(120) NOT NULL DEFAULT ''`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS recovered_at TIMESTAMPTZ`,
    `ALTER TABLE commissions ADD COLUMN IF NOT EXISTS notes VARCHAR(1000) NOT NULL DEFAULT ''`,
    `CREATE INDEX IF NOT EXISTS idx_commissions_partner ON commissions(partner_id, status)`,
    `CREATE TABLE IF NOT EXISTS commission_events (
       id BIGSERIAL PRIMARY KEY,
       commission_id BIGINT NOT NULL REFERENCES commissions(id),
       from_status VARCHAR(12),
       to_status VARCHAR(12),
       event_type VARCHAR(30) NOT NULL,
       amount NUMERIC(16,2),
       reason VARCHAR(1000) NOT NULL DEFAULT '',
       reference VARCHAR(120) NOT NULL DEFAULT '',
       user_id BIGINT REFERENCES users(id),
       created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_commission_events ON commission_events(commission_id, created_at)`,
    `DROP TRIGGER IF EXISTS commission_events_append_only ON commission_events`,
    `CREATE TRIGGER commission_events_append_only BEFORE UPDATE OR DELETE ON commission_events FOR EACH ROW EXECUTE FUNCTION gomata_append_only()`,

    // ------------------------------------------------------------ campaigns
    `CREATE TABLE IF NOT EXISTS campaign_expenses (
       id BIGSERIAL PRIMARY KEY,
       campaign_id BIGINT NOT NULL REFERENCES campaigns(id),
       amount NUMERIC(16,2) NOT NULL CHECK(amount > 0),
       spent_on DATE NOT NULL,
       description VARCHAR(300) NOT NULL DEFAULT '',
       reference VARCHAR(120) NOT NULL DEFAULT '',
       created_by BIGINT NOT NULL REFERENCES users(id),
       created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_expenses ON campaign_expenses(campaign_id, spent_on)`,
    `DROP TRIGGER IF EXISTS campaign_expenses_append_only ON campaign_expenses`,
    `CREATE TRIGGER campaign_expenses_append_only BEFORE UPDATE OR DELETE ON campaign_expenses FOR EACH ROW EXECUTE FUNCTION gomata_append_only()`,

    // --------------------------------------------------------- integrations
    `ALTER TABLE integration_accounts DROP CONSTRAINT IF EXISTS integration_accounts_status_check`,
    `ALTER TABLE integration_accounts ADD CONSTRAINT integration_accounts_status_check CHECK(status IN ('DISCONNECTED','CONFIGURED','CONNECTED','ERROR'))`,
    // "Connected" used to be set the moment a provider was switched on; only a verified event or API check may claim it.
    `UPDATE integration_accounts SET status='CONFIGURED' WHERE status='CONNECTED' AND last_event_at IS NULL`,
    `ALTER TABLE integration_accounts ADD COLUMN IF NOT EXISTS secrets_encrypted TEXT`,
    `ALTER TABLE integration_accounts ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ`,
    `ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ`,
    `ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ`,
    `ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS lead_id BIGINT REFERENCES leads(id) ON DELETE SET NULL`,
    `ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS signature_valid BOOLEAN`,
    `ALTER TABLE webhook_events DROP CONSTRAINT IF EXISTS webhook_events_status_check`,
    `ALTER TABLE webhook_events ADD CONSTRAINT webhook_events_status_check CHECK(status IN ('RECEIVED','PROCESSED','DUPLICATE','FAILED','IGNORED'))`,
    `CREATE INDEX IF NOT EXISTS idx_webhook_events_provider ON webhook_events(provider, received_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_webhook_events_retry ON webhook_events(next_retry_at) WHERE status='FAILED' AND next_retry_at IS NOT NULL`,
    `ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS error VARCHAR(500)`,
    `ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS template_name VARCHAR(120)`,
    `ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS to_number VARCHAR(20)`,
    `ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sent_by BIGINT REFERENCES users(id) ON DELETE SET NULL`,
    `ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ`,
    `CREATE TABLE IF NOT EXISTS email_log (
       id BIGSERIAL PRIMARY KEY,
       recipient VARCHAR(255) NOT NULL,
       subject VARCHAR(200) NOT NULL,
       category VARCHAR(30) NOT NULL DEFAULT 'GENERAL',
       status VARCHAR(10) NOT NULL CHECK(status IN ('SENT','FAILED','SKIPPED')),
       error VARCHAR(500),
       created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_email_log_created ON email_log(created_at DESC)`,

    // -------------------------------------------------------- notifications
    `CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id) WHERE is_read=FALSE`,

    // ------------------------------------------------------------- settings
    `INSERT INTO settings(key,value) VALUES
       ('hold_default_hours','48'),('hold_max_hours','720'),('notify_email_on_assignment','false')
     ON CONFLICT(key) DO NOTHING`
  ]
};
