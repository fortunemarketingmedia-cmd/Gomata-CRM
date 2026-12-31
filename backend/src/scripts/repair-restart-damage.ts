/**
 * npm run db:repair-restart-damage            dry run (default): report only
 * npm run db:repair-restart-damage -- --apply  restore the affected leads
 *
 * Before Phase 1 every server start rewrote two lead fields:
 *  - leads in the "Visit Done" stage (SITE_VISIT_COMPLETED) were moved back to
 *    "Site Visit" (SITE_VISIT);
 *  - lead sources other than Walk-in / Website / Calling / Other were set to OTHER.
 * The original values survive in each lead's activity history. This script
 * finds leads whose current value disagrees with that history and, only with
 * --apply, restores it in one transaction with an audit and activity entry.
 * Take a backup first (npm run db:backup).
 */
import { openDatabase, transaction } from '../db.js';

const apply = process.argv.includes('--apply');
const db = await openDatabase();
try {
  const stages = (await db.query<{ id: number; name: string; current: string; recorded: string }>(`
    SELECT l.id,l.name,l.workflow_status current,a.metadata->>'toStage' recorded
    FROM leads l
    JOIN LATERAL (SELECT metadata FROM lead_activities WHERE lead_id=l.id AND type='STAGE_CHANGED' ORDER BY created_at DESC,id DESC LIMIT 1) a ON TRUE
    WHERE l.archived_at IS NULL AND l.workflow_status='SITE_VISIT' AND a.metadata->>'toStage'='SITE_VISIT_COMPLETED'
    ORDER BY l.id`)).rows;
  const sources = (await db.query<{ id: number; name: string; current: string; recorded: string }>(`
    SELECT l.id,l.name,l.lead_source current,a.metadata->>'source' recorded
    FROM leads l
    JOIN LATERAL (SELECT metadata FROM lead_activities WHERE lead_id=l.id AND type IN ('CREATED','SOURCE_CAPTURED') ORDER BY created_at,id LIMIT 1) a ON TRUE
    WHERE l.archived_at IS NULL AND l.lead_source='OTHER'
      AND a.metadata->>'source' IN ('META','INSTAGRAM','FACEBOOK','WHATSAPP','GOOGLE','CHANNEL_PARTNER','REFERRAL','MANUAL')
    ORDER BY l.id`)).rows;
  console.log(`Stage reverted by restarts (Site Visit → should be Visit Done): ${stages.length}`);
  for (const row of stages) console.log(`  lead #${row.id}`);
  console.log(`Source overwritten by restarts (OTHER → original): ${sources.length}`);
  for (const row of sources) console.log(`  lead #${row.id}: ${row.recorded}`);
  if (!apply) {
    console.log('\nDry run only. Re-run with --apply (after npm run db:backup) to restore these values.');
  } else if (stages.length || sources.length) {
    const admin = (await db.query<{ id: number }>("SELECT id FROM users WHERE role='SUPER_ADMIN' AND active ORDER BY id LIMIT 1")).rows[0];
    if (!admin) throw new Error('An active administrator is required to attribute the repair.');
    await transaction(db, async client => {
      for (const row of stages) {
        await client.query("UPDATE leads SET workflow_status='SITE_VISIT_COMPLETED',updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND workflow_status='SITE_VISIT'", [row.id]);
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DETAILS_UPDATED',$3,$4)", [row.id, admin.id, 'Stage restored to Visit Done (it had been reset by a server restart)', { repair: 'restart-damage', field: 'workflow_status', from: 'SITE_VISIT', to: 'SITE_VISIT_COMPLETED' }]);
      }
      for (const row of sources) {
        await client.query("UPDATE leads SET lead_source=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND lead_source='OTHER'", [row.recorded, row.id]);
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DETAILS_UPDATED',$3,$4)", [row.id, admin.id, `Lead source restored to ${row.recorded} (it had been reset by a server restart)`, { repair: 'restart-damage', field: 'lead_source', from: 'OTHER', to: row.recorded }]);
      }
      await client.query("INSERT INTO audit_logs(user_id,action,entity_type,entity_id,metadata,actor_type) VALUES ($1,'RESTART_DAMAGE_REPAIRED','LEAD',NULL,$2,'SYSTEM')", [admin.id, { stages: stages.map(r => r.id), sources: sources.map(r => ({ id: r.id, source: r.recorded })) }]);
    });
    console.log(`\nRestored ${stages.length} stage(s) and ${sources.length} source(s).`);
  } else {
    console.log('\nNothing to repair.');
  }
} finally {
  await db.end();
}
