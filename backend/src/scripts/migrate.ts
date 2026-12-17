/**
 * npm run db:migrate            apply pending migrations to DATABASE_URL
 * npm run db:migrate -- --status show applied and pending migrations only
 */
import { migrate, openDatabase } from '../db.js';
import { migrationChecksum, migrations } from '../migrations/index.js';

const db = await openDatabase();
try {
  if (process.argv.includes('--status')) {
    const table = (await db.query("SELECT to_regclass('public.schema_migrations') AS name")).rows[0].name;
    const applied = new Map(table ? (await db.query<{ version: string; checksum: string; applied_at: Date }>('SELECT version,checksum,applied_at FROM schema_migrations')).rows.map(row => [row.version, row]) : []);
    for (const migration of migrations) {
      const row = applied.get(migration.version);
      const state = !row ? 'PENDING' : row.checksum === migrationChecksum(migration) ? `applied ${row.applied_at.toISOString()}` : 'CHECKSUM MISMATCH';
      console.log(`${migration.version}_${migration.name}: ${state}`);
    }
  } else {
    const result = await migrate(db, console.log);
    console.log(`Migrations applied: ${result.applied.join(', ') || 'none'}; already applied: ${result.skipped.join(', ') || 'none'}`);
  }
} finally {
  await db.end();
}
