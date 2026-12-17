import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

/**
 * Helpers shared by the backup / restore / verification scripts.
 * Credentials are passed to pg_dump and pg_restore through PG* environment
 * variables, never on the command line, so they do not appear in `ps` output.
 */

export function requireUrl(name = 'DATABASE_URL') {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run the script through npm so backend/.env is loaded.`);
  return new URL(value);
}

export const databaseName = (url: URL) => decodeURIComponent(url.pathname.replace(/^\//, ''));

export function withDatabase(url: URL, database: string) {
  const copy = new URL(url.toString());
  copy.pathname = `/${encodeURIComponent(database)}`;
  return copy;
}

export function pgEnv(url: URL): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: databaseName(url),
    PGSSLMODE: process.env.DATABASE_SSL === 'true' ? 'require' : (process.env.PGSSLMODE || 'prefer')
  };
}

export async function serverMajorVersion(url: URL) {
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const row = (await client.query<{ server_version_num: string }>('SHOW server_version_num')).rows[0];
    return Math.floor(Number(row.server_version_num) / 10000);
  } finally {
    await client.end();
  }
}

const clientMajor = (binary: string) => {
  const output = execFileSync(binary, ['--version'], { encoding: 'utf8' });
  return Number(output.match(/(\d+)(?:\.\d+)?/)?.[1] || 0);
};

/** Finds a pg_dump / pg_restore whose major version is at least the server's. */
export function findBinary(tool: 'pg_dump' | 'pg_restore', serverMajor: number) {
  const candidates = [
    process.env.PG_BIN_DIR && path.join(process.env.PG_BIN_DIR, tool),
    `/opt/homebrew/opt/postgresql@${serverMajor}/bin/${tool}`,
    `/usr/local/opt/postgresql@${serverMajor}/bin/${tool}`,
    `/usr/lib/postgresql/${serverMajor}/bin/${tool}`,
    `C:\\Program Files\\PostgreSQL\\${serverMajor}\\bin\\${tool}.exe`,
    tool
  ].filter(Boolean) as string[];
  const tried: string[] = [];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !fs.existsSync(candidate)) continue;
    try {
      const major = clientMajor(candidate);
      tried.push(`${candidate} (v${major})`);
      if (major >= serverMajor) return candidate;
    } catch {
      // not installed at this location
    }
  }
  throw new Error(`No ${tool} with major version >= ${serverMajor} was found. Tried: ${tried.join(', ') || 'none'}. Set PG_BIN_DIR to the PostgreSQL ${serverMajor} bin directory.`);
}

export function run(binary: string, args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync(binary, args, { env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${path.basename(binary)} failed: ${(result.stderr || result.stdout || '').trim()}`);
  return result.stdout;
}

/**
 * Runs CREATE/DROP DATABASE. Uses DATABASE_ADMIN_URL when set (a maintenance
 * role with CREATEDB, e.g. the local postgres superuser), otherwise the
 * application role from DATABASE_URL.
 */
export async function adminQuery(url: URL, sql: string, values: unknown[] = []) {
  const admin = process.env.DATABASE_ADMIN_URL ? new URL(process.env.DATABASE_ADMIN_URL) : withDatabase(url, 'postgres');
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    return await client.query(sql, values);
  } finally {
    await client.end();
  }
}

export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

export function argument(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
export const flag = (name: string) => process.argv.includes(`--${name}`);
