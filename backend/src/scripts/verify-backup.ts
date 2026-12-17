/**
 * npm run db:verify-backup
 *
 * End-to-end drill: back up DATABASE_URL, restore it into a temporary
 * database, compare every table row-for-row, then drop the temporary database.
 */
import { createBackup } from './backup.js';
import { restoreBackup } from './restore.js';
import { adminQuery, databaseName, quoteIdent, requireUrl } from './pg-tools.js';

const url = requireUrl();
const temporary = `${databaseName(url)}_restore_check_${Date.now()}`;
try {
  const backup = await createBackup();
  console.log(`1. Backup written: ${backup.file} (${backup.bytes} bytes, sha256 ${backup.sha256.slice(0, 16)}…)`);
  const result = await restoreBackup(backup.file, temporary);
  console.log(`2. Restored ${result.tables} tables / ${result.rows} rows into temporary database ${temporary}`);
  if (result.differences?.length) throw new Error(`Restore differs from source:\n${result.differences.join('\n')}`);
  console.log('3. Verification passed: restored data is identical to the source database.');
} catch (error) {
  console.error(`Backup verification FAILED: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await adminQuery(url, `DROP DATABASE IF EXISTS ${quoteIdent(temporary)} WITH (FORCE)`).catch(() => undefined);
  console.log(`4. Temporary database ${temporary} removed.`);
}
