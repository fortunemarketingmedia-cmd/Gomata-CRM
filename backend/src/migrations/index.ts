import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Db } from '../db.js';
import type { Migration } from './types.js';
import { migration001 } from './001_baseline.js';
import { migration002 } from './002_phase1_security.js';
import { migration004 } from './004_licences.js';
import { migration003 } from './003_phase2_workflows.js';
import { migration005 } from './005_retire_super_admin.js';

/**
 * Ordered list of every migration. Append new migrations here; never edit or
 * reorder an existing entry once it has been applied anywhere.
 */
export const migrations: Migration[] = [migration001, migration002, migration003, migration004, migration005];

/** Arbitrary constant shared by every process that may run migrations. */
const MIGRATION_LOCK_KEY = 72_031_001;

export const migrationChecksum = (migration: Migration) =>
  crypto.createHash('sha256').update(migration.statements.join('\n;\n')).digest('hex');

export type MigrationResult = { applied: string[]; skipped: string[] };

type Connectable = Db & { connect?: () => Promise<PoolClient> };

/**
 * Applies pending migrations exactly once, in order, each inside its own
 * transaction. A PostgreSQL advisory lock serialises concurrent start-ups, and
 * applied migrations are verified by checksum so an edited migration is
 * detected instead of silently diverging between environments.
 */
export async function runMigrations(db: Db, log: (message: string) => void = () => {}): Promise<MigrationResult> {
  const pool = db as Connectable;
  const client: Db & { release?: () => void } = pool.connect ? await pool.connect() : db;
  const result: MigrationResult = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(20) PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      checksum CHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      execution_ms INTEGER NOT NULL DEFAULT 0
    )`);
    const applied = new Map(
      (await client.query<{ version: string; checksum: string }>('SELECT version,checksum FROM schema_migrations')).rows
        .map(row => [row.version, row.checksum])
    );
    for (const migration of migrations) {
      const checksum = migrationChecksum(migration);
      const existing = applied.get(migration.version);
      if (existing) {
        if (existing !== checksum && process.env.MIGRATIONS_IGNORE_CHECKSUM !== 'true') {
          throw new Error(`Migration ${migration.version}_${migration.name} was modified after it was applied (checksum mismatch). Restore the original file and add a new migration instead.`);
        }
        result.skipped.push(migration.version);
        continue;
      }
      const started = Date.now();
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL lock_timeout = '30s'");
        if (migration.version === '004') {
          // Both admin mappings end as Admin once 005 has run, so only the GRE choice still needs an explicit decision.
          await client.query("SELECT set_config('gomata.legacy_gre_role',$1,true),set_config('gomata.legacy_admin_mapping',$2,true)", [process.env.LEGACY_GRE_ROLE || '',process.env.LEGACY_ADMIN_MAPPING || 'ALL']);
        }
        for (const statement of migration.statements) await client.query(statement);
        await client.query(
          'INSERT INTO schema_migrations(version,name,checksum,execution_ms) VALUES ($1,$2,$3,$4)',
          [migration.version, migration.name, checksum, Date.now() - started]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw Object.assign(error as Error, { message: `Migration ${migration.version}_${migration.name} failed: ${(error as Error).message}` });
      }
      result.applied.push(migration.version);
      log(`Applied migration ${migration.version}_${migration.name} in ${Date.now() - started} ms`);
    }
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release?.();
  }
}
