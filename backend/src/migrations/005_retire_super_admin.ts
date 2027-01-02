import type { Migration } from './types.js';

/**
 * Retires the Super Admin role: every Super Admin becomes an Admin, and Admin
 * holds the licence, integration, security and audit controls.
 *
 * Nothing is deleted from the business records. The seats move to the Admin
 * licence, and the append-only licence_history keeps a RELEASED SUPER_ADMIN row
 * per converted account, so the former holders stay identifiable if the role
 * is ever brought back.
 */
export const migration005: Migration = {
  version: '005', name: 'retire_super_admin', statements: [
    // The guard that protected the last Super Admin now protects the last Admin.
    `CREATE OR REPLACE FUNCTION enforce_staff_licence() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE actor BIGINT; BEGIN
      actor := NULLIF(current_setting('gomata.licence_actor',true),'')::bigint;
      PERFORM pg_advisory_xact_lock(72031010);
      IF TG_OP='UPDATE' AND OLD.active AND (NOT NEW.active OR OLD.role<>NEW.role) THEN
        IF OLD.role='ADMIN' AND (SELECT allocated FROM licence_limits WHERE role=OLD.role)<=1 THEN RAISE EXCEPTION 'At least one active Admin is required' USING ERRCODE='GV409'; END IF;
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
    `UPDATE licence_limits SET seat_limit=seat_limit+(SELECT seat_limit FROM licence_limits WHERE role='SUPER_ADMIN'),updated_at=CURRENT_TIMESTAMP WHERE role='ADMIN'`,
    `UPDATE users SET role='ADMIN',updated_at=CURRENT_TIMESTAMP WHERE role='SUPER_ADMIN'`,
    `DELETE FROM licence_limits WHERE role='SUPER_ADMIN'`,
    `ALTER TABLE licence_limits DROP CONSTRAINT IF EXISTS licence_limits_role_check`,
    `ALTER TABLE licence_limits ADD CONSTRAINT licence_limits_role_check CHECK(role IN ('ADMIN','EMPLOYEE','RECEPTIONIST','SALESPERSON'))`,
    `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`,
    `ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('ADMIN','EMPLOYEE','RECEPTIONIST','SALESPERSON'))`
  ]
};
