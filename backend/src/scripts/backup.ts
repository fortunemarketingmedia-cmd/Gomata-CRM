/**
 * npm run db:backup [-- --out <directory>]
 *
 * Writes a compressed pg_dump (custom format) of DATABASE_URL, a SHA-256
 * checksum file and a data fingerprint used by db:restore to prove that a
 * restore reproduced every row.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint } from './fingerprint.js';
import { argument, databaseName, findBinary, pgEnv, requireUrl, run, serverMajorVersion } from './pg-tools.js';

export async function createBackup(outDir?: string) {
  const url = requireUrl();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const directory = path.resolve(outDir || process.env.BACKUP_DIR || path.resolve(here, '../../../backups'));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  const file = path.join(directory, `${databaseName(url)}-${stamp}.dump`);
  const pgDump = findBinary('pg_dump', await serverMajorVersion(url));
  run(pgDump, ['--format=custom', '--no-owner', '--no-privileges', `--file=${file}`], pgEnv(url));
  fs.chmodSync(file, 0o600);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`, { mode: 0o600 });
  fs.writeFileSync(`${file}.fingerprint.json`, JSON.stringify(await fingerprint(url.toString()), null, 2), { mode: 0o600 });
  return { file, sha256, bytes: fs.statSync(file).size };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  createBackup(argument('out'))
    .then(result => console.log(`Backup written: ${result.file}\nSize: ${result.bytes} bytes\nSHA-256: ${result.sha256}`))
    .catch(error => { console.error(error.message); process.exit(1); });
}
