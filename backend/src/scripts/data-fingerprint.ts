/**
 * npm run db:fingerprint -- --save <file.json>     record a fingerprint of DATABASE_URL
 * npm run db:fingerprint -- --compare <file.json>  compare DATABASE_URL against it
 *
 * Used to prove that restarts and migrations leave existing records untouched.
 * Volatile tables (sessions, notifications, migration bookkeeping) are
 * excluded unless --all is passed.
 */
import fs from 'node:fs';
import { compareFingerprints, fingerprint, type Fingerprint } from './fingerprint.js';
import { argument, flag, requireUrl } from './pg-tools.js';

const volatile = ['schema_migrations', 'sessions', 'channel_partner_sessions', 'notifications', 'password_reset_tokens'];
const url = requireUrl();
const save = argument('save'), compare = argument('compare');
const reference = compare ? JSON.parse(fs.readFileSync(compare, 'utf8')) as Fingerprint : undefined;
const current = await fingerprint(url.toString(), flag('all') ? [] : volatile, reference);
if (save) {
  fs.writeFileSync(save, JSON.stringify(current, null, 2));
  console.log(`Saved fingerprint of ${Object.keys(current).length} tables (${Object.values(current).reduce((n, t) => n + t.rows, 0)} rows) to ${save}`);
} else if (compare) {
  const before = reference!;
  const differences = compareFingerprints(before, current).filter(line => !/^\w+: only in second database \(0 rows\)$/.test(line));
  if (differences.length) { console.log(`DIFFERENCES (${differences.length}):\n${differences.join('\n')}`); process.exitCode = 2; }
  else console.log(`IDENTICAL: all ${Object.keys(before).length} tables match (${Object.values(before).reduce((n, t) => n + t.rows, 0)} rows).`);
} else {
  console.error('Usage: npm run db:fingerprint -- --save <file> | --compare <file> [--all]');
  process.exitCode = 1;
}
