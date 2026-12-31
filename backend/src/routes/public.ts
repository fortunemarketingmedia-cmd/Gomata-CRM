import type { Express } from 'express';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { asyncRoute } from '../http.js';
import { publicLeadInput, publicLeadBatchInput, cleanContact, audit, selectLeadAssignee, responseSlaDueAt } from '../services/crm.js';
import { findMatchingLead, lockContact, reviveArchivedLead, systemUserId, captureDigitalLead } from '../services/capture.js';
import { receiveWebhook, verifySubscription } from '../services/integrations.js';
import { notifyManagers, notifyOnce } from '../services/workflow.js';
import type { rateLimiters } from '../security/middleware.js';

export function registerPublicRoutes(app: Express, db: Db, limiters: ReturnType<typeof rateLimiters>) {
  app.get('/api/health', asyncRoute(async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  }));

  type QrLead = { name: string; contact: string; address: string; referenceName: string; leadSource: string; remark: string; enquiryDate: string; enquiryTime: string };

  /**
   * One QR submission. A known contact (including an archived one, which is
   * restored) becomes a repeat enquiry on that lead and its owner is told;
   * nothing about the existing customer is revealed to the anonymous caller.
   */
  const captureQrLead = async (client: Db, d: QrLead, batchSize?: number) => {
    await lockContact(client, d.contact);
    const actor = await systemUserId(client);
    let existing = await findMatchingLead(client, { phone: d.contact });
    if (existing) {
      if (existing.archived_at) existing = await reviveArchivedLead(client, existing, actor, 'QR form');
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DUPLICATE_MERGED',$3,$4)", [existing.id, actor, `Repeat enquiry via QR form${d.name && d.name !== existing.name ? ` (submitted as ${d.name})` : ''}${d.remark ? `: ${d.remark}` : ''}`, { capturedVia: 'QR_CODE' }]);
      await notifyOnce(client, Number(existing.assigned_to), 'WALK_IN', 'Repeat enquiry', `${existing.name} • ${existing.contact} • submitted the QR form again`, `/gre/${existing.id}`);
      return { name: d.name };
    }
    const assignedTo = await selectLeadAssignee(client, null, d.leadSource);
    const slaDue = await responseSlaDueAt(client);
    const item = (await client.query<any>(`INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to,response_sla_due_at) VALUES ($1,$2,$3,$4,$5,$6,'WARM',$7,'NEW',$8,$9,$10) RETURNING *`,
      [d.enquiryDate, d.enquiryTime, d.name, d.address, d.contact, d.referenceName, d.leadSource, actor, assignedTo, slaDue])).rows[0];
    await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)", [item.id, actor, `Lead captured via QR Code scan${d.referenceName ? ` (Referred by: ${d.referenceName})` : ''}`, { source: d.leadSource, referenceName: d.referenceName, capturedVia: 'QR_CODE', batchSize, assignedTo }]);
    if (d.remark) await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)", [item.id, actor, d.remark]);
    await audit(client, actor, 'LEAD_CREATED_VIA_QR', 'LEAD', item.id, { source: d.leadSource, referenceName: d.referenceName, batchSize });
    await notifyManagers(client, 'WALK_IN', 'New QR Lead Enquiry', `${d.name} • ${d.contact} • New lead submitted via QR code`, `/gre/${item.id}`);
    const isManager = (await client.query("SELECT 1 FROM users WHERE id=$1 AND role IN ('SUPER_ADMIN','ADMIN')", [assignedTo])).rows[0];
    if (!isManager) await notifyOnce(client, assignedTo, 'WALK_IN', 'Guest arrived', `${d.name} • ${d.contact} • Assigned to you`, `/gre/${item.id}`);
    return { serial_no: item.serial_no, name: item.name };
  };

  // Public lead capture route for QR scanning from any device without authentication
  app.post('/api/public/leads', limiters.publicCapture, asyncRoute(async (req, res) => {
    const parsed = publicLeadInput.safeParse({ ...req.body, contact: cleanContact(String(req.body?.contact || '')) });
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const lead = await transaction(db, client => captureQrLead(client, parsed.data));
    res.status(201).json({ success: true, lead });
  }));

  app.post('/api/public/leads/batch', limiters.publicCapture, asyncRoute(async (req, res) => {
    const raw = Array.isArray(req.body?.leads) ? req.body.leads.map((lead: any) => ({ ...lead, contact: cleanContact(String(lead?.contact || '')) })) : [];
    const parsed = publicLeadBatchInput.safeParse({ leads: raw });
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const contacts = parsed.data.leads.map(lead => lead.contact);
    if (new Set(contacts).size !== contacts.length) return res.status(400).json({ error: 'Each lead must have a different contact number' });
    // Lock numbers in a fixed order so two overlapping batches cannot deadlock.
    const ordered = [...parsed.data.leads].sort((a, b) => a.contact.localeCompare(b.contact));
    const leads = await transaction(db, async client => { const out: any[] = []; for (const d of ordered) out.push(await captureQrLead(client, d, parsed.data.leads.length)); return out; });
    res.status(201).json({ success: true, leads });
  }));

  // Anonymous website capture: partner attribution is never accepted from the public
  // (it would lock the customer to a partner), and nothing about the lead is returned.
  app.post('/api/leads/capture', limiters.publicCapture, asyncRoute(async (req, res) => {
    const body = { ...(req.body || {}) };
    delete body.channelPartnerId;
    await captureDigitalLead(db, body, String(body.platform || 'WEBSITE'));
    res.status(202).json({ success: true });
  }));

  // Meta and WhatsApp subscription handshake.
  app.get('/api/webhooks/:provider', limiters.webhook, asyncRoute(async (req, res) => {
    const challenge = await verifySubscription(db, String(req.params.provider || '').toUpperCase(), req.query as Record<string, unknown>).catch(() => null);
    if (challenge === null) return res.status(403).json({ error: 'Verification failed' });
    res.type('text/plain').send(challenge);
  }));

  app.post('/api/webhooks/:provider', limiters.webhook, asyncRoute(async (req, res) => {
    const provider = String(req.params.provider || '').toUpperCase();
    const results = await receiveWebhook(db, provider, req.body, { signature: req.get('x-hub-signature-256'), secret: req.get('x-webhook-secret') }, (req as any).rawBody);
    // Providers retry on any non-2xx, so a stored-but-failed event is still acknowledged; the CRM retries it itself.
    const first = results[0];
    res.status(provider === 'WEBSITE' && first?.status === 'FAILED' ? 422 : 200).json({ success: results.every(r => r.status !== 'FAILED'), events: results, ...(first?.leadId ? { leadId: first.leadId } : {}), duplicate: results.length === 1 ? Boolean(first?.duplicate) : undefined });
  }));
}
