/**
 * npm run db:restore -- --file <backup.dump> --target <new_database> [--replace]
 *
 * Restores a backup into a separate database and verifies it against the
 * fingerprint written by db:backup. It refuses to restore over the database
 * named by DATABASE_URL: restore into a new database, check it, then point
 * DATABASE_URL at it. --replace drops and recreates an existing *target*.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareFingerprints, fingerprint, type Fingerprint } from './fingerprint.js';
import { adminQuery, argument, databaseName, findBinary, flag, pgEnv, quoteIdent, requireUrl, run, serverMajorVersion, withDatabase } from './pg-tools.js';

export async function restoreBackup(file: string, target: string, replace = false) {
  const url = requireUrl();
  if (!fs.existsSync(file)) throw new Error(`Backup file not found: ${file}`);
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(target)) throw new Error('Target database name may contain only letters, digits and underscores.');
  if (target === databaseName(url)) throw new Error(`Refusing to restore over the live database "${target}". Restore into a new database and switch DATABASE_URL after verifying it.`);
  const checksumFile = `${file}.sha256`;
  if (fs.existsSync(checksumFile)) {
    const expected = fs.readFileSync(checksumFile, 'utf8').split(/\s+/)[0];
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (expected !== actual) throw new Error('Backup file checksum does not match its .sha256 file; the backup is corrupt or was modified.');
  }
  const exists = (await adminQuery(url, 'SELECT 1 FROM pg_database WHERE datname=$1', [target])).rows.length > 0;
  if (exists && !replace) throw new Error(`Database "${target}" already exists. Choose a new name or pass --replace.`);
  if (exists) await adminQuery(url, `DROP DATABASE ${quoteIdent(target)} WITH (FORCE)`);
  await adminQuery(url, `CREATE DATABASE ${quoteIdent(target)} OWNER ${quoteIdent(decodeURIComponent(url.username))}`);
  const targetUrl = withDatabase(url, target);
  const pgRestore = findBinary('pg_restore', await serverMajorVersion(url));
  run(pgRestore, ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${target}`, file], pgEnv(targetUrl));
  const restored = await fingerprint(targetUrl.toString());
  const fingerprintFile = `${file}.fingerprint.json`;
  const differences = fs.existsSync(fingerprintFile)
    ? compareFingerprints(JSON.parse(fs.readFileSync(fingerprintFile, 'utf8')) as Fingerprint, restored)
    : null;
  return { target, tables: Object.keys(restored).length, rows: Object.values(restored).reduce((sum, t) => sum + t.rows, 0), differences };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const file = argument('file'), target = argument('target');
  if (!file || !target) { console.error('Usage: npm run db:restore -- --file <backup.dump> --target <new_database> [--replace]'); process.exit(1); }
  restoreBackup(path.resolve(file), target, flag('replace'))
    .then(result => {
      console.log(`Restored ${result.tables} tables / ${result.rows} rows into "${result.target}".`);
      if (result.differences === null) console.log('No fingerprint file next to the backup; row-level verification skipped.');
      else if (result.differences.length) { console.error(`Verification FAILED:\n${result.differences.join('\n')}`); process.exit(2); }
      else console.log('Verification passed: every table matches the backup fingerprint.');
    })
    .catch(error => { console.error(error.message); process.exit(1); });
}
