import type { Migration } from './types.js';

export const migration004: Migration = {
  version: '004', name: 'staff_licences_and_workflows', statements: [
    `DO $$ BEGIN
      IF EXISTS(SELECT 1 FROM users) AND (COALESCE(current_setting('gomata.legacy_gre_role',true),'') NOT IN ('SALESPERSON','RECEPTIONIST')
        OR COALESCE(current_setting('gomata.legacy_admin_mapping',true),'') NOT IN ('ALL','OLDEST')) THEN
        RAISE EXCEPTION 'Existing accounts require explicit LEGACY_GRE_ROLE and LEGACY_ADMIN_MAPPING migration choices';
      END IF;
    END $$`,
    `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`,
    `CREATE TABLE licence_migration_history (user_id BIGINT PRIMARY KEY REFERENCES users(id), old_role VARCHAR(20) NOT NULL, new_role VARCHAR(20) NOT NULL, migrated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `INSERT INTO licence_migration_history(user_id,old_role,new_role)
       SELECT id,role,CASE role WHEN 'ADMIN' THEN CASE WHEN current_setting('gomata.legacy_admin_mapping',true)='OLDEST' AND id<>(SELECT MIN(id) FROM users WHERE role='ADMIN' AND active) THEN 'ADMIN' ELSE 'SUPER_ADMIN' END WHEN 'MANAGER' THEN 'ADMIN' WHEN 'GRE_EXECUTIVE' THEN current_setting('gomata.legacy_gre_role',true) WHEN 'SALES_EXECUTIVE' THEN 'SALESPERSON' ELSE role END FROM users`,
    `UPDATE users u SET role=h.new_role FROM licence_migration_history h WHERE h.user_id=u.id`,
    `DO $$ BEGIN IF EXISTS(SELECT 1 FROM users) AND NOT EXISTS(SELECT 1 FROM users WHERE role='SUPER_ADMIN' AND active) THEN RAISE EXCEPTION 'Migration requires at least one active legacy Administrator'; END IF; END $$`,
    `ALTER TABLE users ALTER COLUMN role SET DEFAULT 'EMPLOYEE'`,
    `ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('SUPER_ADMIN','ADMIN','EMPLOYEE','RECEPTIONIST','SALESPERSON'))`,
    `DELETE FROM sessions`,
    `CREATE TABLE licence_limits (role VARCHAR(20) PRIMARY KEY CHECK(role IN ('SUPER_ADMIN','ADMIN','EMPLOYEE','RECEPTIONIST','SALESPERSON')), seat_limit INTEGER NOT NULL CHECK(seat_limit>=0), allocated INTEGER NOT NULL DEFAULT 0 CHECK(allocated>=0 AND allocated<=seat_limit), updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `INSERT INTO licence_limits(role,seat_limit,allocated) SELECT r,GREATEST(COUNT(u.id)::int,CASE WHEN r='SUPER_ADMIN' THEN 1 ELSE 0 END),COUNT(u.id)::int FROM unnest(ARRAY['SUPER_ADMIN','ADMIN','EMPLOYEE','RECEPTIONIST','SALESPERSON']) r LEFT JOIN users u ON u.role=r AND u.active GROUP BY r`,
    `CREATE TABLE licence_history (id BIGSERIAL PRIMARY KEY,user_id BIGINT REFERENCES users(id),role VARCHAR(20) NOT NULL,action VARCHAR(20) NOT NULL CHECK(action IN ('ALLOCATED','RELEASED','LIMIT_CHANGED')),actor_id BIGINT REFERENCES users(id),old_limit INTEGER,new_limit INTEGER,created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `INSERT INTO licence_history(user_id,role,action) SELECT id,role,'ALLOCATED' FROM users WHERE active`,
    `CREATE FUNCTION enforce_staff_licence() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE actor BIGINT; BEGIN
      actor := NULLIF(current_setting('gomata.licence_actor',true),'')::bigint;
      PERFORM pg_advisory_xact_lock(72031010);
      IF TG_OP='UPDATE' AND OLD.active AND (NOT NEW.active OR OLD.role<>NEW.role) THEN
        IF OLD.role='SUPER_ADMIN' AND (SELECT allocated FROM licence_limits WHERE role=OLD.role)<=1 THEN RAISE EXCEPTION 'At least one active Super Admin is required' USING ERRCODE='GV409'; END IF;
        UPDATE licence_limits SET allocated=allocated-1 WHERE role=OLD.role;
        INSERT INTO licence_history(user_id,role,action,actor_id) VALUES(OLD.id,OLD.role,'RELEASED',actor);
      END IF;
      IF NEW.active AND (TG_OP='INSERT' OR NOT OLD.active OR OLD.role<>NEW.role) THEN
        UPDATE licence_limits SET allocated=allocated+1 WHERE role=NEW.role AND allocated<seat_limit;
        IF NOT FOUND THEN RAISE EXCEPTION 'No available licence for %',NEW.role USING ERRCODE='GV409'; END IF;
        INSERT INTO licence_history(user_id,role,action,actor_id) VALUES(NEW.id,NEW.role,'ALLOCATED',actor);
      END IF;
      RETURN NEW;
    END $$`,
    `CREATE TRIGGER staff_licence_guard AFTER INSERT OR UPDATE OF role,active ON users FOR EACH ROW EXECUTE FUNCTION enforce_staff_licence()`,
    `CREATE FUNCTION prevent_staff_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Deactivate staff instead of deleting accounts' USING ERRCODE='GV409'; END $$`,
    `CREATE TRIGGER staff_delete_guard BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION prevent_staff_delete()`,
    `CREATE FUNCTION protect_licence_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Licence history is append-only' USING ERRCODE='GV409'; END $$`,
    `CREATE TRIGGER licence_history_immutable BEFORE UPDATE OR DELETE ON licence_history FOR EACH ROW EXECUTE FUNCTION protect_licence_history()`,
    `CREATE TABLE booking_requests(id BIGSERIAL PRIMARY KEY,plot_id BIGINT NOT NULL REFERENCES plots(id),lead_id BIGINT NOT NULL REFERENCES leads(id),requested_by BIGINT NOT NULL REFERENCES users(id),payload JSONB NOT NULL,status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED')),decided_by BIGINT REFERENCES users(id),decided_at TIMESTAMPTZ,decision_reason TEXT NOT NULL DEFAULT '',booking_id BIGINT REFERENCES plot_bookings(id),created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE UNIQUE INDEX booking_request_pending_unique ON booking_requests(plot_id,lead_id) WHERE status='PENDING'`,
    `CREATE TABLE work_updates(id BIGSERIAL PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id),event_id BIGINT REFERENCES calendar_events(id) ON DELETE SET NULL,remark VARCHAR(2000) NOT NULL,progress INTEGER CHECK(progress BETWEEN 0 AND 100),created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE work_update_documents(id BIGSERIAL PRIMARY KEY,update_id BIGINT NOT NULL REFERENCES work_updates(id),file_name VARCHAR(255) NOT NULL,mime_type VARCHAR(100) NOT NULL,file_data BYTEA NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`
  ]
};
