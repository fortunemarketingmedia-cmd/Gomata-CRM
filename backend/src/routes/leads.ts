import type { Express, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { AuthUser } from '../auth.js';
import { seesAllLeads, accessibleLead } from '../security/scope.js';
import { parseUpload, sendDocument } from '../services/documents.js';
import { recordAudit } from '../services/audit.js';
import { transaction } from '../db.js';
import { asyncRoute } from '../http.js';
import { isManager } from '../security/permissions.js';
import { leadType, leadSource, workflowStatus, contactOutcome, lostReason, pipelineTransition, leadInput, publicLeadInput, leadBatchInput, publicLeadBatchInput, partnerLeadInput, digitalLeadInput, followupInput, directFollowupInput, importRow, cleanContact, businessDay, roleLabel, audit, selectLeadAssignee, responseSlaDueAt, simplePdf, addFollowup, stageLabel, finishSiteVisitForStage, syncSiteVisit, upsertPipelineReminder } from '../services/crm.js';
import type { SiteVisitSync } from '../services/crm.js';
import { buildTransitions, loadStages, stageLabels } from '../pipeline.js';
import { createDueNotifications } from '../jobs/reminders.js';

export function registerLeadRoutes(app: Express, db: Db) {
  // Someone outside a lead's ownership only learns that it exists and who handles it.
  const canSeeLead=(user:AuthUser,lead:any)=>seesAllLeads(user)||Number(lead.assigned_to)===Number(user.id);
  const restrictedLead=async(lead:any)=>({name:lead.name,lead_type:lead.lead_type,assigned_name:(await db.query<any>('SELECT name FROM users WHERE id=$1',[lead.assigned_to])).rows[0]?.name||null});

  app.get('/api/users/assignees',asyncRoute(async(_req,res)=>{const users=(await db.query('SELECT id,name,role FROM users WHERE active=TRUE ORDER BY name')).rows;res.json({users:users.map((user:any)=>({...user,role_label:roleLabel(user.role)}))});}));

  app.get('/api/pipeline',asyncRoute(async(req,res)=>{const values:unknown[]=[];const scope=isManager(req.user!.role)?'':' AND l.assigned_to=$1';if(!isManager(req.user!.role))values.push(req.user!.id);const leads=(await db.query(`
    SELECT l.*,u.name assigned_name,fs.next_followup
    FROM leads l JOIN users u ON u.id=l.assigned_to
    LEFT JOIN (SELECT lead_id,MIN(scheduled_at) next_followup FROM followups WHERE status='PENDING' GROUP BY lead_id) fs ON fs.lead_id=l.id
    WHERE l.archived_at IS NULL${scope}
    ORDER BY l.pipeline_updated_at DESC,l.created_at DESC`,values)).rows;const ids=new Set(leads.map((lead:any)=>Number(lead.id)));const activities=(await db.query<any>('SELECT lead_id,content FROM lead_activities ORDER BY created_at DESC,id DESC')).rows;const latest=new Map<number,string>();for(const activity of activities){const leadId=Number(activity.lead_id);if(ids.has(leadId)&&!latest.has(leadId))latest.set(leadId,activity.content);}res.json({leads:leads.map((lead:any)=>({...lead,latest_remark:latest.get(Number(lead.id))||null}))});
  }));

  app.post('/api/leads/:id/pipeline-transition',asyncRoute(async(req,res)=>{const parsed=pipelineTransition.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const input=parsed.data;const current=(await db.query<any>(`SELECT * FROM leads WHERE id=$1 AND archived_at IS NULL${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!current)return res.status(404).json({error:'Lead not found'});
    const from=String(current.workflow_status),to=input.toStage;await stageLabels(db);const allowed=buildTransitions(await loadStages(db));if(!allowed[from]?.includes(to))return res.status(400).json({error:`A lead cannot move directly from ${stageLabel(from)} to ${stageLabel(to)}`});
    if(to==='CONTACTED'&&!input.contactOutcome)return res.status(400).json({error:'Choose what happened when the customer was contacted'});
    if((to==='FOLLOW_UP'||to==='SITE_VISIT'||to==='OFFICE_VISIT')&&!input.scheduledAt)return res.status(400).json({error:'Choose the scheduled date and time'});
    if(input.scheduledAt&&new Date(input.scheduledAt).getTime()<Date.now()-60000)return res.status(400).json({error:'Scheduled date and time must be in the future'});
    if(to==='SITE_VISIT'&&!input.projectName)return res.status(400).json({error:'Project is required for a site visit'});
    if(to==='LOST'&&!input.lostReason)return res.status(400).json({error:'Choose a lost reason'});if(to==='LOST'&&input.lostReason==='OTHER'&&!input.lostReasonDetail)return res.status(400).json({error:'Describe the other lost reason'});
    await transaction(db,async client=>{
      const metadata={fromStage:from,toStage:to,contactOutcome:input.contactOutcome,scheduledAt:input.scheduledAt,projectName:input.projectName,leadType:input.leadType,lostReason:input.lostReason,lostReasonDetail:input.lostReasonDetail};
      await client.query(`UPDATE leads SET workflow_status=$1::varchar,status=$2,contact_outcome=COALESCE($3,contact_outcome),lost_reason=$4,lost_reason_detail=$5,project_name=COALESCE($6,project_name),site_visit_at=CASE WHEN $1::varchar='SITE_VISIT' THEN $7::timestamptz ELSE site_visit_at END,office_visit_at=CASE WHEN $1::varchar='OFFICE_VISIT' THEN $7::timestamptz ELSE office_visit_at END,lead_type=COALESCE($8,lead_type),first_contacted_at=CASE WHEN $1::varchar='CONTACTED' THEN COALESCE(first_contacted_at,CURRENT_TIMESTAMP) ELSE first_contacted_at END,pipeline_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$9`,[to,to==='WON'?'CONVERTED':to==='LOST'?'INACTIVE':'ACTIVE',input.contactOutcome||null,to==='LOST'?input.lostReason:null,to==='LOST'?input.lostReasonDetail||null:null,input.projectName||null,input.scheduledAt||null,input.leadType||null,current.id]);
      const stageContent = input.leadType && input.leadType !== current.lead_type
        ? `${stageLabel(from)} → ${stageLabel(to)} (${input.leadType}) — ${input.remark}`
        : `${stageLabel(from)} → ${stageLabel(to)} — ${input.remark}`;
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'STAGE_CHANGED',$3,$4)",[current.id,req.user!.id,stageContent,metadata]);
      if(input.leadType && input.leadType !== current.lead_type){
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'TYPE_CHANGED',$3,$4)",[current.id,req.user!.id,`Lead classified as ${input.leadType}`,{from:current.lead_type,to:input.leadType}]);
      }
      const leavingKind=from==='FOLLOW_UP'?'FOLLOW_UP':from==='SITE_VISIT'?'SITE_VISIT':from==='OFFICE_VISIT'?'OFFICE_VISIT':null;if(leavingKind&&to!==from){const cancelled=(await client.query<any>("UPDATE followups SET status='CANCELLED',updated_at=CURRENT_TIMESTAMP WHERE lead_id=$1 AND kind=$2 AND status='PENDING' RETURNING id",[current.id,leavingKind])).rows;for(const reminder of cancelled)await client.query('DELETE FROM notifications WHERE followup_id=$1',[reminder.id]);}if(to==='FOLLOW_UP'||to==='SITE_VISIT'||to==='OFFICE_VISIT')await upsertPipelineReminder(client,current.id,current.assigned_to,req.user!.id,to,input.scheduledAt!,input.remark);if(from==='SITE_VISIT'&&to!==from)await finishSiteVisitForStage(client,current.id,to);await audit(client,req.user!.id,'PIPELINE_STAGE_CHANGED','LEAD',current.id,metadata);
    });res.json({lead:(await db.query('SELECT * FROM leads WHERE id=$1',[current.id])).rows[0]});
  }));

  app.get('/api/leads/check-contact/:contact',asyncRoute(async(req,res)=>{const result=await db.query<any>('SELECT * FROM leads WHERE contact=$1 AND archived_at IS NULL',[cleanContact(req.params.contact)]);const lead=result.rows[0];if(!lead)return res.json({exists:false});if(!canSeeLead(req.user!,lead))return res.json({exists:true,restricted:true,lead:await restrictedLead(lead)});const history=(await db.query(`SELECT a.*,u.name user_name,u.role user_role FROM lead_activities a JOIN users u ON u.id=a.user_id WHERE lead_id=$1 ORDER BY a.created_at DESC LIMIT 10`,[lead.id])).rows;res.json({exists:true,lead,history});}));

  app.get('/api/leads',asyncRoute(async(req,res)=>{const where=['l.archived_at IS NULL'];const values:unknown[]=[new Date()];const add=(sql:string,value:unknown)=>{values.push(value);where.push(sql.replace('?',`$${values.length}`));};
    if(!isManager(req.user!.role))add('l.assigned_to=?',req.user!.id);
    const search=String(req.query.search||'').trim();if(search){values.push(`%${search}%`);const textAt=`$${values.length}`;const phone=cleanContact(search);if(phone){values.push(`%${phone}%`);where.push(`(l.name ILIKE ${textAt} OR l.contact LIKE $${values.length} OR l.address ILIKE ${textAt} OR l.reference_name ILIKE ${textAt})`);}else{where.push(`(l.name ILIKE ${textAt} OR l.address ILIKE ${textAt} OR l.reference_name ILIKE ${textAt})`);}}
    const type=String(req.query.type||'');if(['HOT','WARM','COLD'].includes(type))add('l.lead_type=?',type);
    const status=String(req.query.status||'');if(['ACTIVE','CONVERTED','INACTIVE'].includes(status))add('l.status=?',status);
    const workflow=String(req.query.workflow||'');if(/^[A-Z][A-Z0-9_]{1,39}$/.test(workflow))add('l.workflow_status=?',workflow);
    const source=String(req.query.source||'');if(leadSource.options.includes(source as any))add('l.lead_source=?',source);
    const assigned=Number(req.query.assignedTo||0);if(isManager(req.user!.role)&&Number.isInteger(assigned)&&assigned>0)add('l.assigned_to=?',assigned);
    const from=String(req.query.dateFrom||'');if(/^\d{4}-\d{2}-\d{2}$/.test(from))add('l.enquiry_date>=?',from);
    const to=String(req.query.dateTo||'');if(/^\d{4}-\d{2}-\d{2}$/.test(to))add('l.enquiry_date<=?',to);
    const followup=String(req.query.followup||'');
    if(followup==='overdue')where.push('COALESCE(fs.overdue_count,0)>0');
    if(followup==='scheduled')where.push('COALESCE(fs.pending_count,0)>0');
    if(followup==='none')where.push('COALESCE(fs.pending_count,0)=0');
    const sortMap:Record<string,string>={newest:'l.created_at DESC',oldest:'l.created_at ASC',name:'l.name ASC',followup:'next_followup ASC NULLS LAST'};const sort=sortMap[String(req.query.sort||'newest')]||sortMap.newest;
    const channelPartnerId=Number(req.query.channelPartnerId||0);if(isManager(req.user!.role)&&Number.isInteger(channelPartnerId)&&channelPartnerId>0)add('l.channel_partner_id=?',channelPartnerId);
    const rows=(await db.query(`SELECT l.*,u.name assigned_name,cp.name channel_partner_name,fs.next_followup FROM leads l JOIN users u ON u.id=l.assigned_to LEFT JOIN channel_partners cp ON cp.id=l.channel_partner_id LEFT JOIN (SELECT lead_id,MIN(CASE WHEN status='PENDING' THEN scheduled_at END) next_followup,SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) pending_count,SUM(CASE WHEN status='PENDING' AND scheduled_at<$1 THEN 1 ELSE 0 END) overdue_count FROM followups GROUP BY lead_id) fs ON fs.lead_id=l.id WHERE ${where.join(' AND ')} ORDER BY ${sort}`,values)).rows;res.json({leads:rows});
  }));

  app.post('/api/leads',asyncRoute(async(req,res)=>{const parsed=leadInput.safeParse({...req.body,contact:cleanContact(String(req.body?.contact||''))});if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    const existing=(await db.query<any>('SELECT * FROM leads WHERE contact=$1 AND archived_at IS NULL',[d.contact])).rows[0];if(existing)return res.status(409).json({error:'Existing Lead Found',...(canSeeLead(req.user!,existing)?{lead:existing}:{restricted:true,lead:await restrictedLead(existing)})});
    const assignedTo=req.user!.id;
    const lead=await transaction(db,async client=>{const result=await client.query<any>(`INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,[d.enquiryDate,d.enquiryTime,d.name,d.address,d.contact,d.referenceName,d.leadType,d.leadSource,d.workflowStatus,req.user!.id,assignedTo]);const item=result.rows[0];await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[item.id,req.user!.id,`Lead captured as ${d.leadType}${d.referenceName ? ` (Referred by: ${d.referenceName})` : ''}`,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName}]);if(d.remark)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[item.id,req.user!.id,d.remark]);if(d.followupDate&&d.followupTime)await addFollowup(client,item.id,assignedTo,req.user!.id,new Date(`${d.followupDate}T${d.followupTime}`).toISOString(),d.remark);await audit(client,req.user!.id,'LEAD_CREATED','LEAD',item.id,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName});return item;});res.status(201).json({lead});
  }));

  app.post('/api/leads/batch',asyncRoute(async(req,res)=>{
    const raw=Array.isArray(req.body?.leads)
      ? req.body.leads.map((item:any)=>({...item,contact:cleanContact(String(item?.contact||''))}))
      : [];
    const parsed=leadBatchInput.safeParse({leads:raw});
    if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const contacts=parsed.data.leads.map(item=>item.contact);
    if(new Set(contacts).size!==contacts.length)return res.status(400).json({error:'Each lead must have a different contact number'});
    const existing=(await db.query<any>('SELECT contact FROM leads WHERE contact=ANY($1::varchar[]) AND archived_at IS NULL LIMIT 1',[contacts])).rows[0];
    if(existing)return res.status(409).json({error:`Contact ${existing.contact} is already registered`});
    const assignedTo=req.user!.id;
    const leads=await transaction(db,async client=>{
      const created:any[]=[];
      for(const d of parsed.data.leads){
        const item=(await client.query<any>('INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *',[d.enquiryDate,d.enquiryTime,d.name,d.address,d.contact,d.referenceName,d.leadType,d.leadSource,d.workflowStatus,req.user!.id])).rows[0];
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[item.id,req.user!.id,`Lead captured as ${d.leadType} (Referred by: ${d.referenceName})`,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName,batchSize:parsed.data.leads.length}]);
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[item.id,req.user!.id,d.remark]);
        await audit(client,req.user!.id,'LEAD_CREATED','LEAD',item.id,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName,batchSize:parsed.data.leads.length});
        created.push(item);
      }
      return created;
    });
    res.status(201).json({leads});
  }));

  app.post('/api/leads/import',asyncRoute(async(req,res)=>{if(!isManager(req.user!.role))return res.status(403).json({error:'Only administrators and managers can import leads'});const request=z.object({rows:z.array(z.unknown()).min(1).max(500)}).safeParse(req.body);if(!request.success)return res.status(400).json({error:'Upload between 1 and 500 lead rows'});const defaults=Object.fromEntries((await db.query<{key:string;value:string}>("SELECT key,value FROM settings WHERE key IN ('default_lead_type','default_lead_source','default_workflow_status')")).rows.map(row=>[row.key,row.value]));const date=businessDay().date;const time=new Date(Date.now()+330*60000).toISOString().slice(11,16);const errors:Array<{row:number;error:string}>=[],duplicates:Array<{row:number;contact:string;name:string}>=[],valid:Array<{row:number;data:z.infer<typeof importRow>}>=[];
    for(const [index,raw] of request.data.rows.entries()){const candidate=typeof raw==='object'&&raw?{...(raw as Record<string,unknown>),contact:cleanContact(String((raw as any).contact||''))}:raw;const parsed=importRow.safeParse(candidate);if(!parsed.success)errors.push({row:index+2,error:parsed.error.issues[0]?.message||'Invalid row'});else valid.push({row:index+2,data:parsed.data});}
    let imported=0;await transaction(db,async client=>{for(const item of valid){const d=item.data;const existing=(await client.query<any>('SELECT name,contact FROM leads WHERE contact=$1 AND archived_at IS NULL',[d.contact])).rows[0];if(existing){duplicates.push({row:item.row,contact:d.contact,name:existing.name});continue;}const type=d.leadType||defaults.default_lead_type||'WARM',source=d.leadSource||defaults.default_lead_source||'WALK_IN',workflow=d.workflowStatus||defaults.default_workflow_status||'NEW';const result=(await client.query<any>('INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id',[d.enquiryDate||date,d.enquiryTime||time,d.name,d.address,d.contact,d.referenceName||'',type,source,workflow,req.user!.id])).rows[0];await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[result.id,req.user!.id,`Lead imported as ${type}`,{source,workflowStatus:workflow,importRow:item.row}]);if(d.remark)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[result.id,req.user!.id,d.remark]);await audit(client,req.user!.id,'LEAD_IMPORTED','LEAD',result.id,{row:item.row});imported++;}});res.json({imported,duplicates,errors,total:request.data.rows.length});
  }));

  app.get('/api/leads/:id',asyncRoute(async(req,res)=>{
    const lead=(await db.query<any>(`SELECT l.*,u.name assigned_name,c.name created_by_name,cp.name channel_partner_name FROM leads l JOIN users u ON u.id=l.assigned_to LEFT JOIN users c ON c.id=l.created_by LEFT JOIN channel_partners cp ON cp.id=l.channel_partner_id WHERE l.id=$1 AND l.archived_at IS NULL${isManager(req.user!.role)?'':' AND l.assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];
    if(!lead)return res.status(404).json({error:'Lead not found'});
    const activities=(await db.query('SELECT a.*,u.name user_name,u.role user_role FROM lead_activities a JOIN users u ON u.id=a.user_id WHERE lead_id=$1 ORDER BY a.created_at DESC,a.id DESC',[req.params.id])).rows;
    const followups=(await db.query('SELECT f.*,u.name assigned_name FROM followups f JOIN users u ON u.id=f.assigned_to WHERE lead_id=$1 ORDER BY scheduled_at DESC',[req.params.id])).rows;
    const bookings=(await db.query(`SELECT b.id,b.plot_id,b.status,b.quoted_price,b.token_amount,b.booking_date,pl.plot_number,p.name project_name,COALESCE(SUM(pay.amount),0)::numeric paid_amount FROM plot_bookings b JOIN plots pl ON pl.id=b.plot_id JOIN realestate_projects p ON p.id=pl.project_id LEFT JOIN booking_payments pay ON pay.booking_id=b.id WHERE b.lead_id=$1 GROUP BY b.id,pl.plot_number,p.name ORDER BY b.created_at DESC`,[req.params.id])).rows;
    const enquiries=(await db.query('SELECT e.*,c.name campaign_display_name FROM lead_enquiries e LEFT JOIN campaigns c ON c.id=e.campaign_id WHERE e.lead_id=$1 ORDER BY e.received_at DESC',[req.params.id])).rows;
    const messages=(await db.query('SELECT * FROM whatsapp_messages WHERE lead_id=$1 ORDER BY sent_at DESC',[req.params.id])).rows;
    const siteVisits=(await db.query('SELECT sv.*,p.name project_name,pl.plot_number FROM site_visits sv LEFT JOIN realestate_projects p ON p.id=sv.project_id LEFT JOIN plots pl ON pl.id=sv.plot_id WHERE sv.lead_id=$1 ORDER BY sv.scheduled_at DESC',[req.params.id])).rows;
    const documents=(await db.query('SELECT id,lead_id,document_type,file_name,mime_type,file_size,uploaded_by,created_at FROM lead_documents WHERE lead_id=$1 ORDER BY created_at DESC,id DESC',[req.params.id])).rows;
    res.json({lead,activities,followups,bookings,enquiries,messages,siteVisits,documents});
  }));

  app.post('/api/leads/:id/documents',asyncRoute(async(req,res)=>{const lead=(await db.query<any>(`SELECT id,assigned_to FROM leads WHERE id=$1 AND archived_at IS NULL${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!lead)return res.status(404).json({error:'Lead not found'});const upload=parseUpload(req.body);const parsed={data:upload};const buffer=upload.buffer;const item=await transaction(db,async client=>{const document=(await client.query<any>('INSERT INTO lead_documents(lead_id,document_type,file_name,mime_type,file_size,file_data,uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,lead_id,document_type,file_name,mime_type,file_size,created_at',[lead.id,parsed.data.documentType,parsed.data.fileName,parsed.data.mimeType,buffer.length,buffer,req.user!.id])).rows[0];await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DETAILS_UPDATED',$3,$4)",[lead.id,req.user!.id,`Customer document uploaded: ${parsed.data.fileName}`,{documentId:document.id,documentType:parsed.data.documentType}]);await audit(client,req.user!.id,'LEAD_DOCUMENT_UPLOADED','LEAD',Number(lead.id),{documentId:document.id,documentType:parsed.data.documentType});return document;});res.status(201).json({document:item});}));

  app.get('/api/leads/documents/:id/download',asyncRoute(async(req,res)=>{const item=(await db.query<any>(`SELECT d.*,l.assigned_to FROM lead_documents d JOIN leads l ON l.id=d.lead_id WHERE d.id=$1 AND l.archived_at IS NULL${isManager(req.user!.role)?'':' AND l.assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!item)return res.status(404).json({error:'Document not found'});await recordAudit(db,'LEAD_DOCUMENT_DOWNLOADED','LEAD',Number(item.lead_id),{documentId:item.id,documentType:item.document_type,inline:req.query.inline==='1'});sendDocument(req,res,item);}));

  app.post('/api/leads/:id/whatsapp',asyncRoute(async(req,res)=>{const parsed=z.object({message:z.string().trim().min(1).max(4000),mediaUrl:z.string().trim().url().optional(),mediaType:z.string().trim().max(80).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const lead=await accessibleLead(db,req.user!,String(req.params.id),'l.id,l.contact,l.whatsapp_number');const item=(await db.query<any>("INSERT INTO whatsapp_messages(lead_id,direction,message,media_url,media_type,delivery_status) VALUES ($1,'OUTGOING',$2,$3,$4,'QUEUED') RETURNING *",[lead.id,parsed.data.message,parsed.data.mediaUrl||null,parsed.data.mediaType||null])).rows[0];await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'WHATSAPP_MESSAGE',$3,$4)",[lead.id,req.user!.id,parsed.data.message,{messageId:item.id,status:'QUEUED'}]);res.status(201).json({message:item,notice:'Message queued. Connect WhatsApp Business in Settings to deliver automatically.'});}));

  app.patch('/api/leads/:id',asyncRoute(async(req,res)=>{
    const current=(await db.query<any>(`SELECT * FROM leads WHERE id=$1${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];
    if(!current)return res.status(404).json({error:'Lead not found'});
    const parsed=z.object({
      name:z.string().trim().min(2).max(100).optional(),
      contact:z.string().trim().regex(/^\+?[0-9]{10,15}$/,'Enter a valid 10–15 digit contact number').optional(),
      address:z.string().trim().max(500).optional(),
      referenceName:z.string().trim().max(150).optional(),
      leadType:leadType.optional(),
      leadSource:leadSource.optional(),
      workflowStatus:workflowStatus.optional(),
      assignedTo:z.coerce.number().int().positive().optional(),
      projectName:z.string().trim().max(150).optional(),
      enquiryDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      enquiryTime:z.string().regex(/^\d{2}:\d{2}$/).optional()
    }).safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const p=parsed.data;
    if(p.workflowStatus&&p.workflowStatus!==current.workflow_status)return res.status(400).json({error:'Move stages from the Sales Pipeline so required outcomes are recorded'});
    if(p.assignedTo&&!isManager(req.user!.role))return res.status(403).json({error:'Only administrators and managers can reassign leads'});
    const assignedTo=p.assignedTo??current.assigned_to;
    if(!(await db.query('SELECT id FROM users WHERE id=$1 AND active=TRUE',[assignedTo])).rows[0])return res.status(400).json({error:'Select a valid assigned executive'});

    let nextContact = current.contact;
    if (p.contact) {
      nextContact = cleanContact(p.contact);
      if (nextContact !== current.contact) {
        const conflict = (await db.query<any>('SELECT id FROM leads WHERE contact=$1 AND id<>$2 AND archived_at IS NULL', [nextContact, current.id])).rows[0];
        if (conflict) return res.status(409).json({ error: 'Another lead with this contact number already exists' });
      }
    }

    const next={
      name:p.name??current.name,
      contact:nextContact,
      address:p.address??current.address,
      reference_name:p.referenceName!==undefined?p.referenceName:current.reference_name,
      lead_type:p.leadType??current.lead_type,
      lead_source:p.leadSource??current.lead_source,
      workflow_status:p.workflowStatus??current.workflow_status,
      assigned_to:assignedTo,
      project_name:p.projectName!==undefined?p.projectName:current.project_name,
      enquiry_date:p.enquiryDate??current.enquiry_date,
      enquiry_time:p.enquiryTime??current.enquiry_time
    };

    const diffs:string[] = [];
    if(next.name!==current.name) diffs.push(`Name: "${current.name}" → "${next.name}"`);
    if(next.contact!==current.contact) diffs.push(`Contact: ${current.contact} → ${next.contact}`);
    if(next.address!==current.address) diffs.push(`Address updated`);
    if(next.reference_name!==current.reference_name) diffs.push(`Reference: "${current.reference_name||'None'}" → "${next.reference_name||'None'}"`);
    if(next.lead_type!==current.lead_type) diffs.push(`Classification: ${current.lead_type} → ${next.lead_type}`);
    if(next.lead_source!==current.lead_source) diffs.push(`Source: ${current.lead_source} → ${next.lead_source}`);
    if(next.assigned_to!==current.assigned_to) diffs.push(`Assigned executive updated`);
    if(next.project_name!==current.project_name) diffs.push(`Project: "${next.project_name||'None'}"`);
    if(next.enquiry_date!==current.enquiry_date||next.enquiry_time!==current.enquiry_time) diffs.push(`Enquiry schedule updated`);

    await transaction(db,async client=>{
      await client.query(
        `UPDATE leads SET name=$1,contact=$2,address=$3,reference_name=$4,lead_type=$5,lead_source=$6,workflow_status=$7,assigned_to=$8,status=$9,project_name=$10,enquiry_date=$11,enquiry_time=$12,updated_at=CURRENT_TIMESTAMP WHERE id=$13`,
        [next.name,next.contact,next.address,next.reference_name,next.lead_type,next.lead_source,next.workflow_status,next.assigned_to,next.workflow_status==='WON'?'CONVERTED':next.workflow_status==='LOST'?'INACTIVE':'ACTIVE',next.project_name,next.enquiry_date,next.enquiry_time,req.params.id]
      );
      const activityContent = diffs.length ? `Lead details updated by ${req.user!.name}: ${diffs.join(', ')}` : 'Lead details updated';
      await client.query(
        'INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,$3,$4,$5)',
        [req.params.id,req.user!.id,next.lead_type!==current.lead_type&&diffs.length===1?'TYPE_CHANGED':'DETAILS_UPDATED',activityContent,{diffs,before:current,after:next}]
      );
      await audit(client,req.user!.id,'LEAD_UPDATED','LEAD',Number(req.params.id),{diffs,before:current,after:next});
    });

    res.json({lead:(await db.query('SELECT * FROM leads WHERE id=$1',[req.params.id])).rows[0]});
  }));

  app.delete('/api/leads/:id',asyncRoute(async(req,res)=>{if(!isManager(req.user!.role))return res.status(403).json({error:'Only administrators and managers can delete leads'});const lead=(await db.query<any>('SELECT id,name,archived_at FROM leads WHERE id=$1',[req.params.id])).rows[0];if(!lead||lead.archived_at)return res.status(404).json({error:'Lead not found'});const booking=(await db.query('SELECT id FROM plot_bookings WHERE lead_id=$1 AND status<>\'CANCELLED\' LIMIT 1',[req.params.id])).rows[0];if(booking)return res.status(409).json({error:'This lead has an active booking. Cancel the booking before deleting the lead.'});await transaction(db,async client=>{await client.query('UPDATE leads SET archived_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1',[req.params.id]);const followups=(await client.query<any>("UPDATE followups SET status='CANCELLED',updated_at=CURRENT_TIMESTAMP WHERE lead_id=$1 AND status='PENDING' RETURNING id",[req.params.id])).rows;for(const followup of followups)await client.query('UPDATE notifications SET is_read=TRUE WHERE followup_id=$1',[followup.id]);await audit(client,req.user!.id,'LEAD_DELETED','LEAD',Number(req.params.id),{name:lead.name});});res.status(204).end();}));

  app.post('/api/leads/:id/remarks',asyncRoute(async(req,res)=>{const parsed=z.object({remark:z.string().trim().min(1).max(1000)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Remark is required'});const result=await db.query(`INSERT INTO lead_activities(lead_id,user_id,type,content) SELECT id,$2,'REMARK',$3 FROM leads WHERE id=$1${isManager(req.user!.role)?'':' AND assigned_to=$2'} RETURNING id`,[req.params.id,req.user!.id,parsed.data.remark]);if(!result.rows[0])return res.status(404).json({error:'Lead not found'});await audit(db,req.user!.id,'REMARK_ADDED','LEAD',Number(req.params.id));res.status(201).json({id:result.rows[0].id});}));
  app.post('/api/leads/:id/followups',asyncRoute(async(req,res)=>{const parsed=followupInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const lead=(await db.query<any>(`SELECT id,assigned_to,workflow_status FROM leads WHERE id=$1${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!lead)return res.status(404).json({error:'Lead not found'});if(!['CONTACTED','FOLLOW_UP'].includes(lead.workflow_status))return res.status(400).json({error:'Follow-ups can only be scheduled after the lead has been contacted'});const item=await transaction(db,async client=>{if(lead.workflow_status==='CONTACTED'){await client.query("UPDATE leads SET workflow_status='FOLLOW_UP',pipeline_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1",[lead.id]);await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'STAGE_CHANGED',$3,$4)",[lead.id,req.user!.id,`Contacted → Follow-up — ${parsed.data.remark}`,{fromStage:'CONTACTED',toStage:'FOLLOW_UP',scheduledAt:parsed.data.scheduledAt}]);}const followup=await upsertPipelineReminder(client,Number(req.params.id),lead.assigned_to,req.user!.id,'FOLLOW_UP',parsed.data.scheduledAt,parsed.data.remark);await audit(client,req.user!.id,'FOLLOWUP_SCHEDULED','FOLLOWUP',followup.id,{leadId:Number(req.params.id),scheduledAt:parsed.data.scheduledAt});return followup;});res.status(201).json({followup:item});}));

  app.post('/api/followups',asyncRoute(async(req,res)=>{
    const parsed=directFollowupInput.safeParse({...req.body,contact:cleanContact(String(req.body?.contact||''))});
    if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const d=parsed.data;
    let lead:any=null;
    if(d.leadId){
      lead=(await db.query<any>(`SELECT id,assigned_to,name,contact,lead_type FROM leads WHERE id=$1 AND archived_at IS NULL${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[d.leadId]:[d.leadId,req.user!.id])).rows[0];
      if(!lead)return res.status(404).json({error:'Select a valid existing lead'});
    }else{
      if(d.name.length<2)return res.status(400).json({error:'Enter the contact name'});
      if(!/^\+?[0-9]{10,15}$/.test(d.contact))return res.status(400).json({error:'Enter a valid 10–15 digit contact number'});
    }
    const assignedTo=lead?.assigned_to||req.user!.id;
    const item=await transaction(db,async client=>{
      const followup=(await client.query<any>('INSERT INTO followups(lead_id,contact_name,contact_phone,standalone_lead_type,assigned_to,scheduled_at,remark,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[lead?.id||null,lead?.name||d.name,lead?.contact||d.contact,lead?.lead_type||d.leadType,assignedTo,d.scheduledAt,d.remark,req.user!.id])).rows[0];
      if(lead)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_SCHEDULED',$3,$4)",[lead.id,req.user!.id,d.remark,{scheduledAt:d.scheduledAt,assignedTo,source:'FOLLOWUPS_PAGE'}]);
      await audit(client,req.user!.id,'FOLLOWUP_SCHEDULED','FOLLOWUP',followup.id,{leadId:lead?.id||null,standalone:!lead,scheduledAt:d.scheduledAt});
      return followup;
    });
    res.status(201).json({followup:item});
  }));

  app.get('/api/followups',asyncRoute(async(req,res)=>{await createDueNotifications(db,req.user!.id);const scope=String(req.query.scope||'today');const day=businessDay();const own=!isManager(req.user!.role);const params:unknown[]=own?[req.user!.id]:[];const position=()=>`$${params.length+1}`;let clause:string;if(scope==='upcoming'){const at=position();params.push(day.end);clause=`f.status='PENDING' AND f.scheduled_at>=${at}`;}else if(scope==='overdue'){const now=position();params.push(new Date());clause=`f.status='PENDING' AND f.scheduled_at<${now}`;}else if(scope==='completed'){clause="f.status='COMPLETED'";}else{const start=position();params.push(day.start);const end=position();params.push(day.end);clause=`f.status='PENDING' AND f.scheduled_at>=${start} AND f.scheduled_at<${end}`;}const ownerClause=own?'f.assigned_to=$1 AND ':'';const rows=(await db.query(`SELECT f.*,COALESCE(l.name,f.contact_name) name,COALESCE(l.contact,f.contact_phone) contact,COALESCE(l.lead_type,f.standalone_lead_type) lead_type,l.workflow_status,l.serial_no,u.name assigned_name,(l.id IS NULL) standalone FROM followups f LEFT JOIN leads l ON l.id=f.lead_id JOIN users u ON u.id=f.assigned_to WHERE ${ownerClause}${clause} ORDER BY f.scheduled_at`,params)).rows;res.json({followups:rows});}));

  app.use('/api/followups/:id/complete',(req,res,next)=>{
    if(req.method==='POST'&&req.body?.nextStage)return res.status(400).json({error:'Use the follow-up action endpoint when choosing a next pipeline stage'});
    next();
  });
  app.post('/api/followups/:id/complete',asyncRoute(async(req,res)=>{const parsed=z.object({remark:z.string().trim().min(1,'An outcome remark is required').max(1000),leadType:leadType.optional(),nextStage:workflowStatus.optional(),scheduledAt:z.string().datetime().optional(),projectName:z.string().trim().max(150).optional(),lostReason:lostReason.optional(),lostReasonDetail:z.string().trim().max(250).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const item=(await db.query<any>(`SELECT * FROM followups WHERE id=$1 AND status='PENDING'${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!item)return res.status(404).json({error:'Pending follow-up not found'});const current=(await db.query<any>('SELECT * FROM leads WHERE id=$1 AND archived_at IS NULL',[item.lead_id])).rows[0];if(!current)return res.status(404).json({error:'Lead not found'});const next=parsed.data.nextStage;const allowed:Record<string,string[]>={FOLLOW_UP:['FOLLOW_UP','SITE_VISIT','OFFICE_VISIT','LOST'],SITE_VISIT:['FOLLOW_UP','SITE_VISIT','OFFICE_VISIT','WON','LOST'],OFFICE_VISIT:['FOLLOW_UP','SITE_VISIT','OFFICE_VISIT','WON','LOST']};await stageLabels(db);const activeStages=await loadStages(db);const customKeys=new Set(activeStages.filter(stage=>!stage.is_system).map(stage=>stage.key));const activeKeys=new Set(activeStages.map(stage=>stage.key));const transitions=buildTransitions(activeStages);const validNext=(from:string,to:string)=>Boolean((allowed[from]?.includes(to)&&activeKeys.has(to))||((customKeys.has(from)||customKeys.has(to))&&transitions[from]?.includes(to)));
    if(next&&!validNext(current.workflow_status,next))return res.status(400).json({error:`Choose a valid next action after ${stageLabel(current.workflow_status)}`});if(next&&['FOLLOW_UP','SITE_VISIT','OFFICE_VISIT'].includes(next)&&!parsed.data.scheduledAt)return res.status(400).json({error:'Choose the next action date and time'});if(parsed.data.scheduledAt&&new Date(parsed.data.scheduledAt).getTime()<Date.now()-60000)return res.status(400).json({error:'Next action time must be in the future'});if(next==='SITE_VISIT'&&!parsed.data.projectName)return res.status(400).json({error:'Project is required for a site visit'});if(next==='LOST'&&!parsed.data.lostReason)return res.status(400).json({error:'Choose a lost reason'});if(next==='LOST'&&parsed.data.lostReason==='OTHER'&&!parsed.data.lostReasonDetail)return res.status(400).json({error:'Describe the other lost reason'});await transaction(db,async client=>{await client.query("UPDATE followups SET status='COMPLETED',completed_at=CURRENT_TIMESTAMP,completion_remark=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2",[parsed.data.remark,item.id]);await client.query('UPDATE notifications SET is_read=TRUE WHERE followup_id=$1',[item.id]);await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'FOLLOWUP_COMPLETED',$3)",[item.lead_id,req.user!.id,parsed.data.remark]);if(parsed.data.leadType&&current.lead_type!==parsed.data.leadType){await client.query('UPDATE leads SET lead_type=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2',[parsed.data.leadType,item.lead_id]);await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'TYPE_CHANGED',$3)",[item.lead_id,req.user!.id,`Lead type changed from ${current.lead_type} to ${parsed.data.leadType}`]);}if(next){const metadata={fromStage:current.workflow_status,toStage:next,scheduledAt:parsed.data.scheduledAt,projectName:parsed.data.projectName,lostReason:parsed.data.lostReason,lostReasonDetail:parsed.data.lostReasonDetail,completedFollowupId:item.id};await client.query(`UPDATE leads SET workflow_status=$1,status=$2,lost_reason=$3,lost_reason_detail=$4,project_name=COALESCE($5,project_name),site_visit_at=CASE WHEN $1='SITE_VISIT' THEN $6::timestamptz ELSE site_visit_at END,office_visit_at=CASE WHEN $1='OFFICE_VISIT' THEN $6::timestamptz ELSE office_visit_at END,pipeline_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$7`,[next,next==='WON'?'CONVERTED':next==='LOST'?'INACTIVE':'ACTIVE',next==='LOST'?parsed.data.lostReason:null,next==='LOST'?parsed.data.lostReasonDetail||null:null,parsed.data.projectName||null,parsed.data.scheduledAt||null,item.lead_id]);await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'STAGE_CHANGED',$3,$4)",[item.lead_id,req.user!.id,`${stageLabel(current.workflow_status)} → ${stageLabel(next)} — ${parsed.data.remark}`,metadata]);if(['FOLLOW_UP','SITE_VISIT','OFFICE_VISIT'].includes(next))await upsertPipelineReminder(client,item.lead_id,current.assigned_to,req.user!.id,next as 'FOLLOW_UP'|'SITE_VISIT'|'OFFICE_VISIT',parsed.data.scheduledAt!,parsed.data.remark);}await audit(client,req.user!.id,'FOLLOWUP_COMPLETED','FOLLOWUP',item.id,{leadId:item.lead_id,nextStage:next,scheduledAt:parsed.data.scheduledAt});});res.json({success:true});}));
  app.post('/api/followups/:id/reschedule',asyncRoute(async(req,res)=>{const parsed=followupInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const item=(await db.query<any>(`SELECT * FROM followups WHERE id=$1 AND status='PENDING'${isManager(req.user!.role)?'':' AND assigned_to=$2'}`,isManager(req.user!.role)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!item)return res.status(404).json({error:'Pending follow-up not found'});await transaction(db,async client=>{await client.query('UPDATE followups SET scheduled_at=$1,remark=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$3',[parsed.data.scheduledAt,parsed.data.remark,item.id]);await client.query('DELETE FROM notifications WHERE followup_id=$1',[item.id]);if(item.lead_id)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_RESCHEDULED',$3,$4)",[item.lead_id,req.user!.id,parsed.data.remark||'Follow-up rescheduled',{scheduledAt:parsed.data.scheduledAt}]);await audit(client,req.user!.id,'FOLLOWUP_RESCHEDULED','FOLLOWUP',item.id,{leadId:item.lead_id,standalone:!item.lead_id,scheduledAt:parsed.data.scheduledAt});});res.json({success:true});}));

}
