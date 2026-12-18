import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { config } from '../config.js';
import { errorFields, logger } from '../logger.js';
import { expireHolds } from '../services/inventory-state.js';
import { retryDueEvents } from '../services/integrations.js';

/** Advisory lock shared by every app instance so only one runs the global sweep at a time. */
const REMINDER_LOCK_KEY = 72_031_002;

/**
 * Creates due reminder notifications (follow-ups/visits, lead response SLA,
 * payment milestones, calendar items). Every insert is idempotent thanks to
 * unique indexes on notifications, so overlapping runs never duplicate rows.
 * With `userId`, only that user's reminders are generated (used by the
 * dashboard and notification endpoints for immediacy).
 */

export async function createDueNotifications(db: Db, userId?: number) {
  const setting = await db.query<{ value: string }>("SELECT value FROM settings WHERE key='reminder_minutes'");
  const reminder = Number(setting.rows[0]?.value || 15);
  const params: unknown[] = [new Date(Date.now() + reminder * 60000)];
  const userClause = userId ? ' AND f.assigned_to=$2' : '';
  if (userId) params.push(userId);
  await db.query(`INSERT INTO notifications(user_id,followup_id,title,message,notification_type,action_url)
    SELECT f.assigned_to,f.id,CASE WHEN f.kind='SITE_VISIT' THEN 'Site Visit Reminder' WHEN f.kind='OFFICE_VISIT' THEN 'Office Visit Reminder' ELSE 'Follow-up Reminder' END,
      COALESCE(l.name,f.contact_name) || ' • ' || COALESCE(l.contact,f.contact_phone) || CASE WHEN f.kind='SITE_VISIT' THEN ' • Site visit due' WHEN f.kind='OFFICE_VISIT' THEN ' • Office visit due' ELSE ' • Follow-up due' END,
      'FOLLOWUP',CASE WHEN l.id IS NULL THEN '/follow-ups' ELSE '/gre/'||l.id END
    FROM followups f LEFT JOIN leads l ON l.id=f.lead_id
    WHERE f.status='PENDING' AND f.scheduled_at<=$1 ${userClause}
    ON CONFLICT(user_id,followup_id) DO NOTHING`, params);

  const leadParams:unknown[]=[];
  const leadUserClause=userId?' AND l.assigned_to=$1':'';
  if(userId)leadParams.push(userId);
  await db.query(`INSERT INTO notifications(user_id,title,message,notification_type,action_url)
    SELECT l.assigned_to,'Lead response SLA overdue',l.name || ' • ' || l.contact || ' • No first contact recorded','SLA','/gre/'||l.id
    FROM leads l WHERE l.archived_at IS NULL AND l.first_contacted_at IS NULL AND l.response_sla_due_at IS NOT NULL AND l.response_sla_due_at<=CURRENT_TIMESTAMP${leadUserClause}
    ON CONFLICT DO NOTHING`,leadParams);
  await db.query(`UPDATE leads l SET response_sla_alerted_at=COALESCE(response_sla_alerted_at,CURRENT_TIMESTAMP)
    WHERE l.archived_at IS NULL AND l.first_contacted_at IS NULL AND l.response_sla_due_at<=CURRENT_TIMESTAMP${leadUserClause}`,leadParams);

  const paymentParams:unknown[]=[];
  const paymentUserClause=userId?' AND l.assigned_to=$1':'';
  if(userId)paymentParams.push(userId);
  await db.query(`INSERT INTO notifications(user_id,title,message,notification_type,action_url)
    SELECT l.assigned_to,'Payment milestone due',b.customer_name || ' • ' || p.name || ' / ' || pl.plot_number || ' • ' || s.label,'PAYMENT_DUE','/inventory/bookings/'||b.id||'?step='||s.id
    FROM booking_steps s JOIN plot_bookings b ON b.id=s.booking_id JOIN plots pl ON pl.id=b.plot_id JOIN realestate_projects p ON p.id=pl.project_id JOIN leads l ON l.id=b.lead_id
    WHERE s.status='PENDING' AND s.due_date IS NOT NULL AND s.due_date<=CURRENT_DATE+7 AND b.status<>'CANCELLED'${paymentUserClause}
    ON CONFLICT DO NOTHING`,paymentParams);

  const eventParams: unknown[] = [];
  const eventUserClause = userId ? ' AND e.assigned_to=$1' : '';
  if (userId) eventParams.push(userId);
  await db.query(`INSERT INTO notifications(user_id,event_id,title,message,notification_type,action_url)
    SELECT e.assigned_to,e.id,CASE e.event_type WHEN 'TASK' THEN 'Task due' WHEN 'MEETING' THEN 'Meeting reminder' ELSE 'Calendar reminder' END,e.title,'CALENDAR','/calendar'
    FROM calendar_events e WHERE e.status IN ('PENDING','IN_PROGRESS') AND e.starts_at-(e.reminder_minutes||' minutes')::interval<=CURRENT_TIMESTAMP${eventUserClause}
    ON CONFLICT(user_id,event_id) WHERE event_id IS NOT NULL DO NOTHING`, eventParams);
}

/**
 * One global sweep. Returns false when another instance holds the lock (the
 * sweep is skipped rather than run twice).
 */
export async function runReminderSweep(db: Db): Promise<boolean> {
  return transaction(db, async client => {
    const lock = (await client.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS locked', [REMINDER_LOCK_KEY])).rows[0];
    if (!lock?.locked) return false;
    await expireHolds(client);
    await createDueNotifications(client);
    return true;
  }).then(async ran => {
    // Webhook retries call provider APIs, so they run outside the sweep transaction.
    if (ran) await retryDueEvents(db).catch(error => logger.error('Webhook retry failed', errorFields(error)));
    return ran;
  });
}

/** Starts the background reminder job. A run never overlaps the previous one in the same process. */
export function startReminderScheduler(db: Db) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runReminderSweep(db); }
    catch (error) { logger.error('Reminder sweep failed', errorFields(error)); }
    finally { running = false; }
  };
  const timer = setInterval(() => void tick(), config.reminderIntervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
