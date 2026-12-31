import type { Db } from '../db.js';
import { HttpError } from '../http.js';
import { buildTransitions, loadStages, stageLabels } from '../pipeline.js';
import { audit, finishSiteVisitForStage, stageLabel, upsertPipelineReminder, type SiteVisitSync } from './crm.js';

/**
 * One place for every lead stage change (pipeline board, follow-up outcome,
 * site visit outcome, booking cancellation). Before Phase 2 three endpoints
 * each had their own transition table and side effects, so the same move
 * could be allowed in one screen and refused in another, and reminders or
 * site visits were left behind.
 *
 * Rules:
 *  - Allowed moves come only from pipeline.buildTransitions (the configured
 *    pipeline). A scheduled stage may always be re-scheduled in place.
 *  - FOLLOW_UP / SITE_VISIT / OFFICE_VISIT need a future date and time and
 *    keep exactly one pending reminder of that kind.
 *  - SITE_VISIT needs a project. LOST needs a reason (and detail for OTHER).
 *  - Leaving a scheduled stage cancels its pending reminder; leaving
 *    SITE_VISIT closes the open visit (completed only for "Visit Done").
 *  - Closing a lead (WON / LOST) cancels every pending reminder of the lead.
 */
export type StageChange = {
  to: string;
  remark: string;
  scheduledAt?: string;
  projectName?: string;
  contactOutcome?: string;
  leadType?: string;
  lostReason?: string;
  lostReasonDetail?: string;
  completedFollowupId?: number;
  siteVisit?: SiteVisitSync;
  /** Moves made by the system (booking cancellation) skip the transition table. */
  system?: boolean;
};

const SCHEDULED = new Set(['FOLLOW_UP', 'SITE_VISIT', 'OFFICE_VISIT']);
const REMINDER_KIND: Record<string, 'FOLLOW_UP' | 'SITE_VISIT' | 'OFFICE_VISIT'> = { FOLLOW_UP: 'FOLLOW_UP', SITE_VISIT: 'SITE_VISIT', OFFICE_VISIT: 'OFFICE_VISIT' };

export async function allowedTransitions(db: Db) {
  await stageLabels(db);
  const stages = await loadStages(db);
  const transitions = buildTransitions(stages);
  for (const key of SCHEDULED) if (transitions[key] && !transitions[key].includes(key)) transitions[key].push(key);
  return transitions;
}

/** Returns an error message, or null when the move is valid. */
export async function validateStageChange(db: Db, lead: { workflow_status: string; project_name?: string | null }, change: StageChange): Promise<string | null> {
  const from = String(lead.workflow_status), to = change.to;
  if (!change.system) {
    const allowed = await allowedTransitions(db);
    if (!allowed[from]?.includes(to)) return `A lead cannot move directly from ${stageLabel(from)} to ${stageLabel(to)}`;
  }
  if (to === 'CONTACTED' && !change.contactOutcome && !change.system) return 'Choose what happened when the customer was contacted';
  if (SCHEDULED.has(to) && !change.scheduledAt) return 'Choose the scheduled date and time';
  if (change.scheduledAt && new Date(change.scheduledAt).getTime() < Date.now() - 60000) return 'Scheduled date and time must be in the future';
  if (to === 'SITE_VISIT' && !change.system && !change.projectName && !lead.project_name) return 'Project is required for a site visit';
  if (to === 'LOST' && !change.lostReason) return 'Choose a lost reason';
  if (to === 'LOST' && change.lostReason === 'OTHER' && !change.lostReasonDetail) return 'Describe the other lost reason';
  return null;
}

export async function cancelPendingReminders(client: Db, leadId: number, kind?: string) {
  const rows = (await client.query<{ id: number }>(
    `UPDATE followups SET status='CANCELLED',updated_at=CURRENT_TIMESTAMP WHERE lead_id=$1 AND status='PENDING'${kind ? ' AND kind=$2' : ''} RETURNING id`,
    kind ? [leadId, kind] : [leadId]
  )).rows;
  if (rows.length) await client.query('DELETE FROM notifications WHERE followup_id=ANY($1::bigint[]) AND is_read=FALSE', [rows.map(row => row.id)]);
  return rows.length;
}

/**
 * Applies a validated stage change inside the caller's transaction. The lead
 * row is locked first so two people moving the same lead cannot interleave.
 */
export async function applyStageChange(client: Db, actorId: number, leadId: number, change: StageChange) {
  const current = (await client.query<any>('SELECT * FROM leads WHERE id=$1 FOR UPDATE', [leadId])).rows[0];
  if (!current || current.archived_at) throw new HttpError(404, 'Lead not found');
  const error = await validateStageChange(client, current, change);
  if (error) throw new HttpError(400, error);
  const from = String(current.workflow_status), to = change.to;
  const metadata = { fromStage: from, toStage: to, contactOutcome: change.contactOutcome, scheduledAt: change.scheduledAt, projectName: change.projectName, leadType: change.leadType, lostReason: change.lostReason, lostReasonDetail: change.lostReasonDetail, completedFollowupId: change.completedFollowupId, system: change.system || undefined };
  await client.query(
    `UPDATE leads SET workflow_status=$1::varchar,status=$2,contact_outcome=COALESCE($3,contact_outcome),
       lost_reason=$4,lost_reason_detail=$5,project_name=COALESCE($6,project_name),
       site_visit_at=CASE WHEN $1::varchar='SITE_VISIT' THEN $7::timestamptz ELSE site_visit_at END,
       office_visit_at=CASE WHEN $1::varchar='OFFICE_VISIT' THEN $7::timestamptz ELSE office_visit_at END,
       lead_type=COALESCE($8,lead_type),
       first_contacted_at=CASE WHEN $1::varchar='CONTACTED' THEN COALESCE(first_contacted_at,CURRENT_TIMESTAMP) ELSE first_contacted_at END,
       last_contact_at=CURRENT_TIMESTAMP,pipeline_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$9`,
    [to, to === 'WON' ? 'CONVERTED' : to === 'LOST' ? 'INACTIVE' : 'ACTIVE', change.contactOutcome || null, to === 'LOST' ? change.lostReason : null, to === 'LOST' ? change.lostReasonDetail || null : null, change.projectName || null, change.scheduledAt || null, change.leadType || null, leadId]
  );
  const typeChanged = Boolean(change.leadType && change.leadType !== current.lead_type);
  if (from !== to || !SCHEDULED.has(to)) {
    await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'STAGE_CHANGED',$3,$4)",
      [leadId, actorId, `${stageLabel(from)} → ${stageLabel(to)}${typeChanged ? ` (${change.leadType})` : ''} — ${change.remark}`, metadata]);
  }
  if (typeChanged) await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'TYPE_CHANGED',$3,$4)", [leadId, actorId, `Lead classified as ${change.leadType}`, { from: current.lead_type, to: change.leadType }]);
  // Side effects of leaving the previous stage.
  if (to === 'WON' || to === 'LOST') await cancelPendingReminders(client, leadId);
  else if (from !== to && REMINDER_KIND[from]) await cancelPendingReminders(client, leadId, REMINDER_KIND[from]);
  if (from === 'SITE_VISIT' && to !== 'SITE_VISIT') await finishSiteVisitForStage(client, leadId, to);
  if ((to === 'WON' || to === 'LOST') && from !== 'SITE_VISIT') await client.query("UPDATE site_visits SET status='CANCELLED',updated_at=CURRENT_TIMESTAMP WHERE lead_id=$1 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED')", [leadId]);
  // Entering (or re-scheduling) a scheduled stage keeps one pending reminder.
  let reminder: any = null;
  if (REMINDER_KIND[to]) reminder = await upsertPipelineReminder(client, leadId, current.assigned_to, actorId, REMINDER_KIND[to], change.scheduledAt!, change.remark, change.siteVisit || {});
  await audit(client, actorId, 'PIPELINE_STAGE_CHANGED', 'LEAD', leadId, metadata);
  return { from, to, lead: current, reminder };
}

/** Inserts a notification once: the same user, type and link are not repeated while unread. */
export async function notifyOnce(client: Db, userId: number, type: string, title: string, message: string, actionUrl: string | null) {
  const existing = (await client.query('SELECT id FROM notifications WHERE user_id=$1 AND notification_type=$2 AND action_url IS NOT DISTINCT FROM $3 AND title=$4 AND is_read=FALSE LIMIT 1', [userId, type, actionUrl, title])).rows[0];
  if (existing) return false;
  await client.query('INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [userId, title, message, type, actionUrl]);
  return true;
}

/** Notifies every active administrator and manager (deduplicated per link). */
export async function notifyManagers(client: Db, type: string, title: string, message: string, actionUrl: string | null) {
  const managers = (await client.query<{ id: number }>("SELECT id FROM users WHERE active=TRUE AND role IN ('SUPER_ADMIN','ADMIN')")).rows;
  for (const manager of managers) await notifyOnce(client, Number(manager.id), type, title, message, actionUrl);
}
