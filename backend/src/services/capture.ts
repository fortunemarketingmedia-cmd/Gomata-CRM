import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { HttpError } from '../http.js';
import { businessDay, cleanContact, digitalLeadInput, responseSlaDueAt, selectLeadAssignee } from './crm.js';
import { notifyOnce } from './workflow.js';

/**
 * Inbound lead capture shared by the website form, QR form, partner portal
 * and provider webhooks (Meta, Google, WhatsApp).
 *
 * Duplicate rules: a submission matches an existing lead by contact number,
 * alternate number, e-mail, provider lead id or WhatsApp number. A match is
 * logged as a repeat enquiry on that lead (its owner is told) instead of a
 * new lead. An archived match is restored, so a returning customer is never
 * rejected. Submissions for the same number are serialised with an advisory
 * lock, so two simultaneous posts cannot both create a lead.
 */
export async function lockContact(client: Db, phone: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gomata-lead-contact:' || $1))", [phone]);
}

export async function findMatchingLead(client: Db, match: { phone: string; email?: string | null; externalId?: string | null; whatsapp?: string | null }) {
  return (await client.query<any>(`SELECT * FROM leads WHERE contact=$1 OR alternate_phone=$1
      OR ($2::varchar IS NOT NULL AND LOWER(email)=LOWER($2)) OR ($3::varchar IS NOT NULL AND meta_lead_id=$3) OR ($4::varchar IS NOT NULL AND whatsapp_number=$4)
    ORDER BY (archived_at IS NULL) DESC,(contact=$1) DESC,id LIMIT 1`, [match.phone, match.email || null, match.externalId || null, match.whatsapp || null])).rows[0] || null;
}

export async function systemUserId(client: Db) {
  const row = (await client.query<any>("SELECT id FROM users WHERE active=TRUE ORDER BY CASE role WHEN 'SUPER_ADMIN' THEN 1 WHEN 'ADMIN' THEN 2 ELSE 3 END,id LIMIT 1")).rows[0];
  if (!row) throw new HttpError(503, 'No active CRM user is configured to receive leads');
  return Number(row.id);
}

/** Brings an archived lead back when the customer enquires again. */
export async function reviveArchivedLead(client: Db, lead: any, actorId: number, via: string, projectId?: number | null) {
  let assignedTo = Number(lead.assigned_to);
  if (!(await client.query('SELECT 1 FROM users WHERE id=$1 AND active=TRUE', [assignedTo])).rows[0]) assignedTo = await selectLeadAssignee(client, projectId || null, lead.lead_source);
  await client.query('UPDATE leads SET archived_at=NULL,archived_by=NULL,archive_reason=DEFAULT,assigned_to=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1', [lead.id, assignedTo]);
  await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'RESTORED',$3,$4)", [lead.id, actorId, `Archived lead restored: the customer enquired again via ${via}`, { archivedAt: lead.archived_at, archiveReason: lead.archive_reason, via, assignedTo }]);
  return { ...lead, archived_at: null, assigned_to: assignedTo };
}

export type CaptureResult = { lead: any; duplicate: boolean; restored: boolean };

export async function captureDigitalLead(db: Db, raw: unknown, provider: string, options: { client?: Db } = {}): Promise<CaptureResult> {
  const parsed = digitalLeadInput.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message || 'Invalid lead data');
  const d = parsed.data, phone = cleanContact(d.phone), alternate = d.alternatePhone ? cleanContact(d.alternatePhone) : null, whatsapp = d.whatsappNumber ? cleanContact(d.whatsappNumber) : null;
  if (!/^\d{10,15}$/.test(phone)) throw new HttpError(400, 'Enter a valid contact number');
  const externalId = d.metaLeadId || d.externalLeadId || null;
  const run = async (client: Db): Promise<CaptureResult> => {
    await lockContact(client, phone);
    const actor = await systemUserId(client);
    if (d.campaignId && !(await client.query('SELECT 1 FROM campaigns WHERE id=$1', [d.campaignId])).rows[0]) d.campaignId = undefined;
    if (d.channelPartnerId && !(await client.query("SELECT 1 FROM channel_partners WHERE id=$1 AND status='ACTIVE'", [d.channelPartnerId])).rows[0]) throw new HttpError(409, 'The channel partner is not active');
    const projectId = d.campaignId ? Number((await client.query<any>('SELECT project_id FROM campaigns WHERE id=$1', [d.campaignId])).rows[0]?.project_id || 0) || null : null;
    let lead = await findMatchingLead(client, { phone, email: d.email, externalId, whatsapp });
    const duplicate = Boolean(lead);
    let restored = false;
    if (!lead) {
      const assignedTo = await selectLeadAssignee(client, projectId, d.platform), slaDue = await responseSlaDueAt(client);
      const lockDays = Math.max(1, Number((await client.query<{ value: string }>("SELECT value FROM settings WHERE key='partner_lead_lock_days'")).rows[0]?.value || 60));
      const now = businessDay();
      lead = (await client.query<any>(`INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to,alternate_phone,email,city,property_type,budget_min,budget_max,preferred_location,purchase_purpose,purchase_timeline,priority,lead_score,campaign_id,channel_partner_id,meta_lead_id,whatsapp_number,response_sla_due_at,partner_lock_until)
        VALUES ($1,$2,$3,'',$4,$5,'WARM',$6,'NEW',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'MEDIUM',20,$18,$19,$20,$21,$22,CASE WHEN $19::bigint IS NOT NULL THEN CURRENT_TIMESTAMP+make_interval(days=>$23::int) END) RETURNING *`,
        [now.date, new Date(Date.now() + 330 * 60000).toISOString().slice(11, 16), d.name, phone, d.campaignName || provider, d.platform, actor, assignedTo, alternate, d.email || null, d.city, d.propertyType || null, d.budgetMin ?? null, d.budgetMax ?? null, d.preferredLocation || null, d.purchasePurpose || null, d.purchaseTimeline || null, d.campaignId || null, d.channelPartnerId || null, externalId, whatsapp, slaDue, lockDays])).rows[0];
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'SOURCE_CAPTURED',$3,$4)", [lead.id, actor, `Lead captured from ${d.platform}`, { provider, campaignName: d.campaignName, adName: d.adName, formName: d.formName, assignedTo }]);
    } else {
      if (d.channelPartnerId && lead.channel_partner_id && Number(d.channelPartnerId) !== Number(lead.channel_partner_id) && lead.partner_lock_until && new Date(lead.partner_lock_until) > new Date()) throw new HttpError(409, 'This customer is locked to another channel partner');
      if (lead.archived_at) { lead = await reviveArchivedLead(client, lead, actor, d.platform, projectId); restored = true; }
      // Fill gaps the existing record does not have yet; never overwrite what staff entered.
      await client.query(`UPDATE leads SET email=COALESCE(email,$2),meta_lead_id=COALESCE(meta_lead_id,$3),whatsapp_number=COALESCE(whatsapp_number,$4),campaign_id=COALESCE(campaign_id,$5),
          channel_partner_id=COALESCE(channel_partner_id,$6),partner_lock_until=CASE WHEN channel_partner_id IS NULL AND $6::bigint IS NOT NULL THEN CURRENT_TIMESTAMP+INTERVAL '60 days' ELSE partner_lock_until END,updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
        [lead.id, d.email || null, externalId, whatsapp, d.campaignId || null, d.channelPartnerId || null]);
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DUPLICATE_MERGED',$3,$4)", [lead.id, actor, `Repeat enquiry captured from ${d.platform}${d.name && d.name !== lead.name ? ` (submitted as ${d.name})` : ''}`, { provider, campaignName: d.campaignName, externalLeadId: d.externalLeadId }]);
    }
    await client.query(`INSERT INTO lead_enquiries(lead_id,platform,campaign_id,campaign_name,ad_name,form_name,external_lead_id,landing_page_url,utm_source,utm_medium,utm_campaign,utm_content,raw_payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [lead.id, d.platform, d.campaignId || null, d.campaignName, d.adName, d.formName, d.externalLeadId || null, d.landingPageUrl, d.utmSource, d.utmMedium, d.utmCampaign, d.utmContent, raw]);
    if (d.message) await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)", [lead.id, actor, d.message]);
    await notifyOnce(client, Number(lead.assigned_to), 'LEAD', restored ? 'Archived lead enquired again' : duplicate ? 'Repeat lead enquiry' : 'New digital lead', `${d.name} • ${phone} • ${d.platform}`, `/gre/${lead.id}`);
    return { lead, duplicate, restored };
  };
  return options.client ? run(options.client) : transaction(db, run);
}
