import { currentContext } from './context.js';
import { passwordSchema } from './security/passwords.js';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import type { Pool as PgPool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { runMigrations } from './migrations/index.js';

const { Pool, types } = pg;

types.setTypeParser(20, value => Number(value));
// DATE columns (booking, payment, refund, expense dates) are calendar days, not instants: keep them as
// 'YYYY-MM-DD' so they never shift by the server's or the browser's time zone.
types.setTypeParser(1082, value => value);

export interface Db {
  query<R extends QueryResultRow = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

export async function openDatabase(): Promise<PgPool> {
  const connectionString = process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error('DATABASE_URL is required. Add your PostgreSQL connection string to .env.');
  }

  return new Pool({
    connectionString,
    max: Number(process.env.DB_POOL_SIZE || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl:
      process.env.DATABASE_SSL === 'true'
        ? {
            rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false'
          }
        : undefined
  });
}

/**
 * Brings the schema up to date through versioned migrations (see
 * src/migrations) and creates the first administrator on an empty database.
 * Safe to call on every start-up: it never rewrites existing business data.
 */
export async function migrate(db: Db, log: (message: string) => void = () => {}) {
  const result = await runMigrations(db, log);
  await ensureInitialAdministrator(db, log);
  return result;
}

async function ensureInitialAdministrator(db: Db, log: (message: string) => void) {
  const count = Number((await db.query<{ count: string }>('SELECT COUNT(*) AS count FROM users')).rows[0].count);
  if (count) return;
  if (process.env.NODE_ENV === 'production') {
    const seed = passwordSchema.safeParse(process.env.SEED_ADMIN_PASSWORD ?? '');
    if (!process.env.SEED_ADMIN_PASSWORD || !seed.success) {
      throw new Error('SEED_ADMIN_PASSWORD must be set to a strong, non-default password for the first production launch.');
    }
  }
  const email = (process.env.SEED_ADMIN_EMAIL || 'admin@gomatavision.com').toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD || 'Gomata@123';
  await db.query(
    "INSERT INTO users(name,email,password_hash,role,password_changed_at) VALUES ($1,$2,$3,'SUPER_ADMIN',CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING",
    ['Gomata Administrator', email, await bcrypt.hash(password, 12)]
  );
  log(`Created the initial administrator account ${email}`);
}

export async function transaction<T>(db: Db, work: (client: Db) => Promise<T>): Promise<T> {
  const connect = (db as Db & { connect?: () => Promise<PoolClient> }).connect;

  if (!connect) return work(db);

  const client = await connect.call(db);

  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('gomata.licence_actor',$1,true)",[String(currentContext()?.userId||'')]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
