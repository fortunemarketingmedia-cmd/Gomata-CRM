import type { Express, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { asyncRoute } from '../http.js';
import { isManager } from '../security/permissions.js';
import { leadType, leadSource, workflowStatus, contactOutcome, lostReason, pipelineTransition, leadInput, publicLeadInput, leadBatchInput, publicLeadBatchInput, partnerLeadInput, digitalLeadInput, followupInput, directFollowupInput, importRow, cleanContact, businessDay, roleLabel, audit, selectLeadAssignee, responseSlaDueAt, simplePdf, addFollowup, stageLabel, finishSiteVisitForStage, syncSiteVisit, upsertPipelineReminder } from '../services/crm.js';
import type { SiteVisitSync } from '../services/crm.js';
import type { rateLimiters } from '../security/middleware.js';

export function registerPublicRoutes(app: Express, db: Db, limiters: ReturnType<typeof rateLimiters>) {
  app.get('/api/health', asyncRoute(async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  }));

  // A repeat enquiry from a known contact: log it on the existing lead and notify its owner.
  const recordRepeatEnquiry = async (existing: any, name: string, remark?: string | null) => {
    await transaction(db, async client => {
      const systemUserId = Number(existing.assigned_to || existing.created_by);
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DUPLICATE_MERGED',$3,$4)", [existing.id, systemUserId, `Repeat enquiry via QR form${name && name !== existing.name ? ` (submitted as ${name})` : ''}${remark ? `: ${remark}` : ''}`, { capturedVia: 'QR_CODE' }]);
      if (existing.assigned_to) await client.query('INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,$2,$3,$4,$5)', [existing.assigned_to, 'Repeat enquiry', `${existing.name} • ${existing.contact} • submitted the QR form again`, 'WALK_IN', `/gre/${existing.id}`]);
    });
  };

  // Public lead capture route for QR scanning from any device without authentication
  app.post('/api/public/leads', limiters.publicCapture, asyncRoute(async (req, res) => {
    const parsed = publicLeadInput.safeParse({ ...req.body, contact: cleanContact(String(req.body?.contact || '')) });
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    const existing = (await db.query<any>('SELECT * FROM leads WHERE contact=$1 AND archived_at IS NULL', [d.contact])).rows[0];
    if (existing) {
      // Never reveal anything about an existing customer to an anonymous caller.
      // Record the repeat visit on the existing lead and alert its owner instead.
      await recordRepeatEnquiry(existing, d.name, d.remark);
      return res.status(201).json({ success: true, lead: { name: d.name } });
    }

    const defaultAdmin = (await db.query<any>("SELECT id FROM users WHERE active=TRUE ORDER BY CASE role WHEN 'ADMIN' THEN 1 WHEN 'MANAGER' THEN 2 ELSE 3 END, id LIMIT 1")).rows[0];
    const systemUserId = defaultAdmin ? Number(defaultAdmin.id) : 1;
    const assignedTo=await selectLeadAssignee(db,null,d.leadSource);
    const slaDue=await responseSlaDueAt(db);
    const lead = await transaction(db, async client => {
      const result = await client.query<any>(
        `INSERT INTO leads(enquiry_date, enquiry_time, name, address, contact, reference_name, lead_type, lead_source, workflow_status, created_by, assigned_to,response_sla_due_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,$12) RETURNING *`,
        [d.enquiryDate, d.enquiryTime, d.name, d.address, d.contact, d.referenceName, 'WARM', d.leadSource, 'NEW', systemUserId, assignedTo,slaDue]
      );
      const item = result.rows[0];
      await client.query(
        "INSERT INTO lead_activities(lead_id, user_id, type, content, metadata) VALUES ($1, $2, 'CREATED', $3, $4)",
        [item.id, systemUserId, `Lead captured via QR Code scan${d.referenceName ? ` (Referred by: ${d.referenceName})` : ''}`, { source: d.leadSource, referenceName: d.referenceName, capturedVia: 'QR_CODE' }]
      );
      if (d.remark) {
        await client.query("INSERT INTO lead_activities(lead_id, user_id, type, content) VALUES ($1, $2, 'REMARK', $3)", [item.id, systemUserId, d.remark]);
      }
      await audit(client, systemUserId, 'LEAD_CREATED_VIA_QR', 'LEAD', item.id, { source: d.leadSource, referenceName: d.referenceName });

      // Notify managers & admins of new QR enquiry
      const admins = (await client.query<any>("SELECT id FROM users WHERE active=TRUE AND role IN ('ADMIN', 'MANAGER')")).rows;
      for (const admin of admins) {
        await client.query(
          "INSERT INTO notifications(user_id, title, message) VALUES ($1, $2, $3)",
          [admin.id, 'New QR Lead Enquiry', `${d.name} • ${d.contact} • New lead submitted via QR code`]
        );
      }
      if(!admins.some((admin:any)=>Number(admin.id)===assignedTo))await client.query('INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,$2,$3,$4,$5)',[assignedTo,'Guest arrived',`${d.name} • ${d.contact} • Assigned to you`,'WALK_IN',`/gre/${item.id}`]);
      return item;
    });

    res.status(201).json({ success: true, lead: { serial_no: lead.serial_no, name: lead.name } });
  }));

  app.post('/api/public/leads/batch', limiters.publicCapture, asyncRoute(async (req, res) => {
    const raw = Array.isArray(req.body?.leads) ? req.body.leads.map((lead: any) => ({ ...lead, contact: cleanContact(String(lead?.contact || '')) })) : [];
    const parsed = publicLeadBatchInput.safeParse({ leads: raw });
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const contacts = parsed.data.leads.map(lead => lead.contact);
    if (new Set(contacts).size !== contacts.length) return res.status(400).json({ error: 'Each lead must have a different contact number' });
    const existingRows = (await db.query<any>('SELECT * FROM leads WHERE contact=ANY($1::varchar[]) AND archived_at IS NULL', [contacts])).rows;
    const existingByContact = new Map(existingRows.map((row: any) => [row.contact, row]));
    for (const d of parsed.data.leads) {
      const existing = existingByContact.get(d.contact);
      if (existing) await recordRepeatEnquiry(existing, d.name, d.remark);
    }
    const fresh = parsed.data.leads.filter(d => !existingByContact.has(d.contact));
    const repeats = parsed.data.leads.filter(d => existingByContact.has(d.contact)).map(d => ({ name: d.name }));
    const defaultAdmin = (await db.query<any>("SELECT id FROM users WHERE active=TRUE ORDER BY CASE role WHEN 'ADMIN' THEN 1 WHEN 'MANAGER' THEN 2 ELSE 3 END, id LIMIT 1")).rows[0];
    const systemUserId = defaultAdmin ? Number(defaultAdmin.id) : 1;
    const created = await transaction(db, async client => {
      const leads: any[] = [];
      for (const d of fresh) {
        const assignedTo=await selectLeadAssignee(client,null,d.leadSource),slaDue=await responseSlaDueAt(client);
        const item = (await client.query<any>(`INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to,response_sla_due_at) VALUES ($1,$2,$3,$4,$5,$6,'WARM',$7,'NEW',$8,$9,$10) RETURNING *`, [d.enquiryDate,d.enquiryTime,d.name,d.address,d.contact,d.referenceName,d.leadSource,systemUserId,assignedTo,slaDue])).rows[0];
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[item.id,systemUserId,`Lead captured via QR Code scan (Referred by: ${d.referenceName})`,{source:d.leadSource,referenceName:d.referenceName,capturedVia:'QR_CODE',batchSize:parsed.data.leads.length}]);
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[item.id,systemUserId,d.remark]);
        await audit(client,systemUserId,'LEAD_CREATED_VIA_QR','LEAD',item.id,{source:d.leadSource,referenceName:d.referenceName,batchSize:parsed.data.leads.length});
        const admins=(await client.query<any>("SELECT id FROM users WHERE active=TRUE AND role IN ('ADMIN','MANAGER')")).rows;
        for(const admin of admins)await client.query('INSERT INTO notifications(user_id,title,message) VALUES ($1,$2,$3)',[admin.id,'New QR Lead Enquiry',`${d.name} • ${d.contact} • New lead submitted via QR code`]);
        if(!admins.some((admin:any)=>Number(admin.id)===assignedTo))await client.query('INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,$2,$3,$4,$5)',[assignedTo,'Guest arrived',`${d.name} • ${d.contact} • Assigned to you`,'WALK_IN',`/gre/${item.id}`]);
        leads.push({serial_no:item.serial_no,name:item.name});
      }
      return leads;
    });
    // Only references for leads created by this submission are returned.
    res.status(201).json({success:true,leads:[...created,...repeats]});
  }));

  const captureDigitalLead=async(raw:unknown,provider:string)=>{
    const parsed=digitalLeadInput.safeParse(raw);if(!parsed.success)throw Object.assign(new Error(parsed.error.issues[0]?.message||'Invalid lead data'),{status:400});
    const d=parsed.data,phone=cleanContact(d.phone),alternate=d.alternatePhone?cleanContact(d.alternatePhone):null,whatsapp=d.whatsappNumber?cleanContact(d.whatsappNumber):null;
    if(!/^\d{10,15}$/.test(phone))throw Object.assign(new Error('Enter a valid contact number'),{status:400});
    const admin=(await db.query<any>("SELECT id FROM users WHERE active=TRUE AND role='ADMIN' ORDER BY id LIMIT 1")).rows[0];if(!admin)throw Object.assign(new Error('Super Admin account is not configured'),{status:503});
    const projectId=d.campaignId?Number((await db.query<any>('SELECT project_id FROM campaigns WHERE id=$1',[d.campaignId])).rows[0]?.project_id||0):0;
    const assignedTo=await selectLeadAssignee(db,projectId||null,d.platform),slaDue=await responseSlaDueAt(db);const lockDays=Math.max(1,Number((await db.query<{value:string}>("SELECT value FROM settings WHERE key='partner_lead_lock_days'")).rows[0]?.value||60));
    return transaction(db,async client=>{
      const duplicate=(await client.query<any>(`SELECT * FROM leads WHERE archived_at IS NULL AND (contact=$1 OR alternate_phone=$1 OR ($2::varchar IS NOT NULL AND LOWER(email)=LOWER($2)) OR ($3::varchar IS NOT NULL AND meta_lead_id=$3) OR ($4::varchar IS NOT NULL AND whatsapp_number=$4)) ORDER BY id LIMIT 1`,[phone,d.email||null,d.metaLeadId||d.externalLeadId||null,whatsapp])).rows[0];
      let lead=duplicate;
      if(!lead){const now=businessDay();lead=(await client.query<any>(`INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to,alternate_phone,email,city,property_type,budget_min,budget_max,preferred_location,purchase_purpose,purchase_timeline,priority,lead_score,campaign_id,channel_partner_id,meta_lead_id,whatsapp_number,response_sla_due_at,partner_lock_until) VALUES ($1,$2,$3,'',$4,$5,'WARM',$6,'NEW',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'MEDIUM',20,$18,$19,$20,$21,$22,CASE WHEN $19::bigint IS NOT NULL THEN CURRENT_TIMESTAMP+make_interval(days=>$23::int) END) RETURNING *`,[now.date,new Date(Date.now()+330*60000).toISOString().slice(11,16),d.name,phone,d.campaignName||provider,d.platform,admin.id,assignedTo,alternate,d.email||null,d.city,d.propertyType||null,d.budgetMin??null,d.budgetMax??null,d.preferredLocation||null,d.purchasePurpose||null,d.purchaseTimeline||null,d.campaignId||null,d.channelPartnerId||null,d.metaLeadId||d.externalLeadId||null,whatsapp,slaDue,lockDays])).rows[0];await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'SOURCE_CAPTURED',$3,$4)",[lead.id,admin.id,`Lead captured from ${d.platform}`,{provider,campaignName:d.campaignName,adName:d.adName,assignedTo}]);}
      else {if(d.channelPartnerId&&lead.channel_partner_id&&Number(d.channelPartnerId)!==Number(lead.channel_partner_id)&&lead.partner_lock_until&&new Date(lead.partner_lock_until)>new Date())throw Object.assign(new Error('This customer is locked to another channel partner'),{status:409});await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DUPLICATE_MERGED',$3,$4)",[lead.id,admin.id,`Repeat enquiry captured from ${d.platform}`,{provider,campaignName:d.campaignName,externalLeadId:d.externalLeadId}]);}
      await client.query(`INSERT INTO lead_enquiries(lead_id,platform,campaign_id,campaign_name,ad_name,form_name,external_lead_id,landing_page_url,utm_source,utm_medium,utm_campaign,utm_content,raw_payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[lead.id,d.platform,d.campaignId||null,d.campaignName,d.adName,d.formName,d.externalLeadId||null,d.landingPageUrl,d.utmSource,d.utmMedium,d.utmCampaign,d.utmContent,raw]);
      if(d.message)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[lead.id,admin.id,d.message]);
      await client.query('INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,$2,$3,$4,$5)',[lead.assigned_to,duplicate?'Repeat lead enquiry':'New digital lead',`${d.name} • ${phone} • ${d.platform}`,'LEAD',`/gre/${lead.id}`]);
      return {lead,duplicate:Boolean(duplicate)};
    });
  };

  // Anonymous website capture: partner attribution is never accepted from the public
  // (it would lock the customer to a partner), and nothing about the lead is returned.
  app.post('/api/leads/capture',limiters.publicCapture,asyncRoute(async(req,res)=>{const body={...(req.body||{})};delete body.channelPartnerId;await captureDigitalLead(body,String(body.platform||'WEBSITE'));res.status(202).json({success:true});}));
  app.post('/api/webhooks/:provider',limiters.webhook,asyncRoute(async(req,res)=>{const provider=String(req.params.provider||'').toUpperCase();const account=(await db.query<any>('SELECT * FROM integration_accounts WHERE provider=$1 AND enabled=TRUE',[provider])).rows[0];if(!account)return res.status(404).json({error:'Integration is not enabled'});const supplied=req.get('x-webhook-secret')||'';if(!account.webhook_secret_hash||!bcrypt.compareSync(supplied,account.webhook_secret_hash))return res.status(401).json({error:'Invalid webhook secret'});const eventId=String(req.body?.eventId||req.body?.id||'').slice(0,200)||null;let event;try{event=(await db.query<any>('INSERT INTO webhook_events(provider,external_event_id,payload) VALUES ($1,$2,$3) RETURNING *',[provider,eventId,req.body])).rows[0];}catch(error:any){if(error?.code==='23505')return res.status(200).json({success:true,duplicate:true});throw error;}try{const result=await captureDigitalLead({...req.body,platform:req.body?.platform||provider},provider);await db.query("UPDATE webhook_events SET status=$1,processed_at=CURRENT_TIMESTAMP WHERE id=$2",[result.duplicate?'DUPLICATE':'PROCESSED',event.id]);await db.query("UPDATE integration_accounts SET status='CONNECTED',last_event_at=CURRENT_TIMESTAMP,last_error=NULL WHERE provider=$1",[provider]);res.status(202).json({success:true,leadId:result.lead.id,duplicate:result.duplicate});}catch(error:any){await db.query("UPDATE webhook_events SET status='FAILED',error=$1,processed_at=CURRENT_TIMESTAMP WHERE id=$2",[String(error.message).slice(0,500),event.id]);await db.query("UPDATE integration_accounts SET status='ERROR',last_error=$1 WHERE provider=$2",[String(error.message).slice(0,500),provider]);throw error;}}));
}
