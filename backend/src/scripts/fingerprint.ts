import pg from 'pg';

export type TableFingerprint = { rows: number; checksum: string; columns?: string[] };
export type Fingerprint = Record<string, TableFingerprint>;

/**
 * Row count plus an order-independent MD5 of every row of every table in the
 * public schema. Two databases with equal fingerprints hold identical data.
 */
export async function fingerprint(connectionString: string, exclude: string[] = [], columnsFrom?: Fingerprint): Promise<Fingerprint> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const tables = (await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name"
    )).rows.map(row => row.table_name).filter(name => !exclude.includes(name));
    const result: Fingerprint = {};
    for (const table of tables) {
      const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
      // Hash only the columns of the reference snapshot, so columns added later by a migration do not count as changes.
      const columns = columnsFrom?.[table]?.columns || (await client.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position", [table]
      )).rows.map(row => row.column_name);
      const rowText = `ROW(${columns.map(column => `t.${quote(column)}`).join(',')})::text`;
      const row = (await client.query<{ rows: string; checksum: string | null }>(
        `SELECT COUNT(*)::bigint AS rows, md5(COALESCE(string_agg(md5(${rowText}), '' ORDER BY md5(${rowText})), '')) AS checksum FROM ${quote(table)} t`
      )).rows[0];
      result[table] = { rows: Number(row.rows), checksum: row.checksum || '', columns };
    }
    return result;
  } finally {
    await client.end();
  }
}

export function compareFingerprints(before: Fingerprint, after: Fingerprint) {
  const differences: string[] = [];
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[table], b = after[table];
    if (!a) differences.push(`${table}: only in second database (${b.rows} rows)`);
    else if (!b) differences.push(`${table}: missing from second database (${a.rows} rows)`);
    else if (a.rows !== b.rows || a.checksum !== b.checksum) differences.push(`${table}: ${a.rows} rows/${a.checksum.slice(0, 8)} → ${b.rows} rows/${b.checksum.slice(0, 8)}`);
  }
  return differences;
}
