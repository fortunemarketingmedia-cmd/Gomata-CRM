import type { Express, Request } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { AuthUser } from '../auth.js';
import { seesAllLeads, accessibleLead, leadProjectScope, projectAccessFor } from '../security/scope.js';
import { parseUpload, sendDocument } from '../services/documents.js';
import { recordAudit } from '../services/audit.js';
import { transaction } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { can } from '../security/permissions.js';
import { leadType, leadSource, workflowStatus, lostReason, pipelineTransition, leadInput, leadBatchInput, followupInput, directFollowupInput, importRow, cleanContact, businessDay, roleLabel, audit, addFollowup, projectIdByName, selectLeadAssignee } from '../services/crm.js';
import { allowedTransitions, applyStageChange, cancelPendingReminders, notifyOnce } from '../services/workflow.js';
import { createDueNotifications } from '../jobs/reminders.js';
import { refreshPlotStatus } from '../services/inventory-state.js';
import { sendWhatsAppText } from '../services/integrations.js';

const LEAD_DETAIL_FIELDS = {
  alternatePhone: 'alternate_phone', email: 'email', city: 'city', propertyType: 'property_type', budgetMin: 'budget_min', budgetMax: 'budget_max',
  preferredLocation: 'preferred_location', purchasePurpose: 'purchase_purpose', purchaseTimeline: 'purchase_timeline', priority: 'priority',
  leadScore: 'lead_score', expectedDealValue: 'expected_deal_value', campaignId: 'campaign_id', channelPartnerId: 'channel_partner_id', whatsappNumber: 'whatsapp_number'
} as const;

export function registerLeadRoutes(app: Express, db: Db) {
  // Someone outside a lead's ownership only learns that it exists and who handles it.
  const canSeeLead=(user:AuthUser,lead:any)=>seesAllLeads(user)||Number(lead.assigned_to)===Number(user.id);

  /** Loads an open lead the caller may work on (row-locked inside a transaction), or 404. */
  const ownLead=async(client:Db,user:AuthUser,id:unknown,lock=false)=>{const all=seesAllLeads(user);const lead=(await client.query<any>(`SELECT l.* FROM leads l WHERE id=$1 AND archived_at IS NULL${all?'':' AND assigned_to=$2'}${leadProjectScope(user)}${lock?' FOR UPDATE':''}`,all?[id]:[id,user.id])).rows[0];if(!lead)throw new HttpError(404,'Lead not found');return lead;};
  const duplicateResponse=async(user:AuthUser,existing:any)=>{
    if(existing.archived_at)return {status:409,body:{error:can(user.role,'leads.delete')?'An archived lead already uses this contact number. Restore it instead of creating a new lead.':'This contact number belongs to an archived lead. Ask a manager to restore it.',archived:true,...(can(user.role,'leads.delete')?{lead:{id:existing.id,name:existing.name,serial_no:existing.serial_no,archived_at:existing.archived_at}}:{})}};
    return {status:409,body:{error:'Existing Lead Found',...(canSeeLead(user,existing)&&user.role!=='RECEPTIONIST'?{lead:existing}:{restricted:true})}};
  };
  /** Checks that `userId` is an active user who may work the lead's project. */
  const assertProject=async(client:Db,user:AuthUser,name?:string|null)=>{
    if(!name)return;const allowed=await projectAccessFor(client,user);
    if(allowed){const id=await projectIdByName(client,name);if(!id||!allowed.includes(id))throw new HttpError(403,'Project is outside your assigned access');}
  };
  const assertAssignable=async(client:Db,userId:number,projectName?:string|null)=>{
    const user=(await client.query<any>('SELECT id,name,active,role FROM users WHERE id=$1',[userId])).rows[0];
    if(!user?.active||!['SALESPERSON','ADMIN'].includes(user.role))throw new HttpError(400,'Select a valid assigned executive');
    const projectId=await projectIdByName(client,projectName);
    if(projectId){const rows=(await client.query<any>('SELECT project_id FROM user_project_access WHERE user_id=$1',[userId])).rows;if(rows.length&&!rows.some(row=>Number(row.project_id)===projectId))throw new HttpError(400,`${user.name} does not have access to project ${projectName}`);}
    return user;
  };
  /** Moves a lead (and its pending reminders) to another executive and tells them. */
  const reassign=async(client:Db,actor:AuthUser,lead:any,assignedTo:number,reason?:string)=>{
    if(Number(lead.assigned_to)===assignedTo)return false;
    const target=await assertAssignable(client,assignedTo,lead.project_name);
    const previous=(await client.query<any>('SELECT name FROM users WHERE id=$1',[lead.assigned_to])).rows[0]?.name||'Unassigned';
    await client.query('UPDATE leads SET assigned_to=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2',[assignedTo,lead.id]);
    const moved=(await client.query<any>("UPDATE followups SET assigned_to=$1,updated_at=CURRENT_TIMESTAMP WHERE lead_id=$2 AND status='PENDING' RETURNING id",[assignedTo,lead.id])).rows;
    if(moved.length)await client.query('DELETE FROM notifications WHERE followup_id=ANY($1::bigint[]) AND is_read=FALSE',[moved.map(row=>row.id)]);
    await client.query("UPDATE calendar_events SET assigned_to=$1,updated_at=CURRENT_TIMESTAMP WHERE lead_id=$2 AND assigned_to=$3 AND status IN ('PENDING','IN_PROGRESS')",[assignedTo,lead.id,lead.assigned_to]);
    await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'ASSIGNMENT_CHANGED',$3,$4)",[lead.id,actor.id,`Reassigned from ${previous} to ${target.name}${reason?` — ${reason}`:''}`,{from:Number(lead.assigned_to),to:assignedTo,reason:reason||null,movedReminders:moved.length}]);
    if(assignedTo!==actor.id)await notifyOnce(client,assignedTo,'ASSIGNMENT','Lead assigned to you',`${lead.name} • ${lead.contact} • assigned by ${actor.name}`,`/gre/${lead.id}`);
    await audit(client,actor.id,'LEAD_REASSIGNED','LEAD',Number(lead.id),{from:Number(lead.assigned_to),to:assignedTo,reason:reason||null,movedReminders:moved.length});
    return true;
  };

  app.get('/api/users/assignees',asyncRoute(async(req,res)=>{const users=(await db.query("SELECT id,name,role,accepting_leads FROM users WHERE active=TRUE AND ($1::boolean OR id=$2) ORDER BY name",[can(req.user!.role,'calendar.assign_others'),req.user!.id])).rows;res.json({users:users.map((user:any)=>({...user,role_label:roleLabel(user.role)}))});}));

  app.get('/api/pipeline',asyncRoute(async(req,res)=>{const all=seesAllLeads(req.user!);const values:unknown[]=all?[]:[req.user!.id];const leads=(await db.query(`
    SELECT l.*,u.name assigned_name,fs.next_followup,la.content latest_remark
    FROM leads l JOIN users u ON u.id=l.assigned_to
    LEFT JOIN (SELECT lead_id,MIN(scheduled_at) next_followup FROM followups WHERE status='PENDING' GROUP BY lead_id) fs ON fs.lead_id=l.id
    LEFT JOIN LATERAL (SELECT content FROM lead_activities a WHERE a.lead_id=l.id ORDER BY a.created_at DESC,a.id DESC LIMIT 1) la ON TRUE
    WHERE l.archived_at IS NULL${all?'':' AND l.assigned_to=$1'}${leadProjectScope(req.user!)}
    ORDER BY l.pipeline_updated_at DESC,l.created_at DESC`,values)).rows;res.json({leads});
  }));

  app.post('/api/leads/:id/pipeline-transition',asyncRoute(async(req,res)=>{const parsed=pipelineTransition.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const input=parsed.data;
    const lead=await transaction(db,async client=>{const current=await ownLead(client,req.user!,req.params.id,true);await assertProject(client,req.user!,input.projectName);await applyStageChange(client,req.user!.id,Number(current.id),{to:input.toStage,remark:input.remark,scheduledAt:input.scheduledAt,projectName:input.projectName,contactOutcome:input.contactOutcome,leadType:input.leadType,lostReason:input.lostReason,lostReasonDetail:input.lostReasonDetail});return (await client.query('SELECT * FROM leads WHERE id=$1',[current.id])).rows[0];});
    res.json({lead});
  }));

  app.get('/api/leads/check-contact/:contact',asyncRoute(async(req,res)=>{const lead=(await db.query<any>('SELECT * FROM leads WHERE contact=$1',[cleanContact(req.params.contact)])).rows[0];if(!lead)return res.json({exists:false});if(lead.archived_at)return res.json({exists:true,archived:true,...(can(req.user!.role,'leads.delete')?{lead:{id:lead.id,name:lead.name,serial_no:lead.serial_no,archived_at:lead.archived_at}}:{})});if(!canSeeLead(req.user!,lead)||req.user!.role==='RECEPTIONIST')return res.json({exists:true,restricted:true});const history=(await db.query(`SELECT a.*,u.name user_name,u.role user_role FROM lead_activities a JOIN users u ON u.id=a.user_id WHERE lead_id=$1 ORDER BY a.created_at DESC LIMIT 10`,[lead.id])).rows;res.json({exists:true,lead,history});}));

  /**
   * Shared filter for the lead list and the CSV export. Executives only ever
   * see their own leads; archived leads are listed only for `leads.delete`.
   */
  const leadFilter=(req:Request)=>{const archived=req.query.archived==='1'&&can(req.user!.role,'leads.delete');const where=[archived?'l.archived_at IS NOT NULL':'l.archived_at IS NULL'];const values:unknown[]=[new Date()];const add=(sql:string,value:unknown)=>{values.push(value);where.push(sql.replace('?',`$${values.length}`));};
    if(!seesAllLeads(req.user!)){add('l.assigned_to=?',req.user!.id);const scope=leadProjectScope(req.user!);if(scope)where.push(scope.slice(5));}
    const search=String(req.query.search||'').trim().slice(0,100);if(search){values.push(`%${search}%`);const textAt=`$${values.length}`;const phone=cleanContact(search);if(phone){values.push(`%${phone}%`);where.push(`(l.name ILIKE ${textAt} OR l.contact LIKE $${values.length} OR l.alternate_phone LIKE $${values.length} OR l.email ILIKE ${textAt} OR l.address ILIKE ${textAt} OR l.reference_name ILIKE ${textAt})`);}else{where.push(`(l.name ILIKE ${textAt} OR l.email ILIKE ${textAt} OR l.address ILIKE ${textAt} OR l.reference_name ILIKE ${textAt} OR l.project_name ILIKE ${textAt})`);}}
    const type=String(req.query.type||'');if(['HOT','WARM','COLD'].includes(type))add('l.lead_type=?',type);
    const status=String(req.query.status||'');if(['ACTIVE','CONVERTED','INACTIVE'].includes(status))add('l.status=?',status);
    const workflow=String(req.query.workflow||'');if(/^[A-Z][A-Z0-9_]{1,39}$/.test(workflow))add('l.workflow_status=?',workflow);
    const source=String(req.query.source||'');if(leadSource.options.includes(source as any))add('l.lead_source=?',source);
    const priority=String(req.query.priority||'');if(['LOW','MEDIUM','HIGH','URGENT'].includes(priority))add('l.priority=?',priority);
    const project=String(req.query.project||'').trim();if(project)add('LOWER(l.project_name)=LOWER(?)',project.slice(0,150));
    const assigned=Number(req.query.assignedTo||0);if(seesAllLeads(req.user!)&&Number.isInteger(assigned)&&assigned>0)add('l.assigned_to=?',assigned);
    const from=String(req.query.dateFrom||'');if(/^\d{4}-\d{2}-\d{2}$/.test(from))add('l.enquiry_date>=?',from);
    const to=String(req.query.dateTo||'');if(/^\d{4}-\d{2}-\d{2}$/.test(to))add('l.enquiry_date<=?',to);
    const followup=String(req.query.followup||'');
    if(followup==='overdue')where.push('COALESCE(fs.overdue_count,0)>0');
    if(followup==='scheduled')where.push('COALESCE(fs.pending_count,0)>0');
    if(followup==='none')where.push('COALESCE(fs.pending_count,0)=0');
    const channelPartnerId=Number(req.query.channelPartnerId||0);if(seesAllLeads(req.user!)&&Number.isInteger(channelPartnerId)&&channelPartnerId>0)add('l.channel_partner_id=?',channelPartnerId);
    const campaignId=Number(req.query.campaignId||0);if(Number.isInteger(campaignId)&&campaignId>0)add('l.campaign_id=?',campaignId);
    const sortMap:Record<string,string>={newest:'l.created_at DESC,l.id DESC',oldest:'l.created_at ASC,l.id ASC',name:'l.name ASC,l.id ASC',followup:'next_followup ASC NULLS LAST,l.id DESC',updated:'l.updated_at DESC,l.id DESC',score:'l.lead_score DESC,l.id DESC',archived:'l.archived_at DESC,l.id DESC'};
    const sort=sortMap[String(req.query.sort||(archived?'archived':'newest'))]||sortMap.newest;
    const from_=`FROM leads l JOIN users u ON u.id=l.assigned_to LEFT JOIN users ab ON ab.id=l.archived_by LEFT JOIN channel_partners cp ON cp.id=l.channel_partner_id LEFT JOIN (SELECT lead_id,MIN(CASE WHEN status='PENDING' THEN scheduled_at END) next_followup,SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) pending_count,SUM(CASE WHEN status='PENDING' AND scheduled_at<$1 THEN 1 ELSE 0 END) overdue_count FROM followups GROUP BY lead_id) fs ON fs.lead_id=l.id WHERE ${where.join(' AND ')}`;
    return {from:from_,values,sort};
  };

  /** Pagination is opt-in (?page=) so existing screens that need every lead keep working. */
  app.get('/api/leads',asyncRoute(async(req,res)=>{const {from,values,sort}=leadFilter(req);const select=`SELECT l.*,u.name assigned_name,ab.name archived_by_name,cp.name channel_partner_name,fs.next_followup ${from} ORDER BY ${sort}`;
    if(req.query.page===undefined){res.json({leads:(await db.query(select,values)).rows});return;}
    const page=Math.max(1,Math.floor(Number(req.query.page)||1)),pageSize=Math.min(200,Math.max(1,Math.floor(Number(req.query.pageSize)||25)));
    const total=Number((await db.query<{count:string}>(`SELECT COUNT(*) count ${from}`,values)).rows[0].count);
    const rows=(await db.query(`${select} LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`,values)).rows;
    res.json({leads:rows,total,page,pageSize,pages:Math.max(1,Math.ceil(total/pageSize))});
  }));

  /** Server-side CSV of every lead matching the filters (not just the visible page). */
  app.get('/api/leads/export',asyncRoute(async(req,res)=>{const {from,values,sort}=leadFilter(req);const rows=(await db.query<any>(`SELECT l.*,u.name assigned_name,cp.name channel_partner_name,fs.next_followup ${from} ORDER BY ${sort} LIMIT 20000`,values)).rows;
    const safe=(value:unknown)=>{let text=value instanceof Date?value.toISOString():String(value??'');if(/^[=+\-@\t\r]/.test(text))text=`'${text}`;return `"${text.replace(/"/g,'""')}"`;};
    const header=['Sr. No.','Enquiry Date','Enquiry Time','Name','Contact','Alternate Phone','Email','City','Address','Reference','Lead Type','Lead Source','Stage','Status','Priority','Project','Budget Min','Budget Max','Assigned Executive','Channel Partner','Next Follow-up','Created At','Archived At'];
    const lines=rows.map(l=>[l.serial_no,String(l.enquiry_date instanceof Date?l.enquiry_date.toISOString().slice(0,10):l.enquiry_date),String(l.enquiry_time||'').slice(0,5),l.name,l.contact,l.alternate_phone||'',l.email||'',l.city||'',l.address||'',l.reference_name||'',l.lead_type,l.lead_source,l.workflow_status,l.status,l.priority,l.project_name||'',l.budget_min??'',l.budget_max??'',l.assigned_name||'',l.channel_partner_name||'',l.next_followup||'',l.created_at,l.archived_at||'']);
    await recordAudit(db,'LEADS_EXPORTED','LEAD',null,{count:rows.length,filters:req.query});
    res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="leads-${businessDay().date}.csv"`);
    res.send('﻿'+[header,...lines].map(row=>row.map(safe).join(',')).join('\r\n'));
  }));

  app.post('/api/leads',asyncRoute(async(req,res)=>{const parsed=leadInput.extend({assignedTo:z.coerce.number().int().positive().optional(),autoAssign:z.boolean().optional(),projectName:z.string().trim().max(150).optional()}).safeParse({...req.body,contact:cleanContact(String(req.body?.contact||''))});if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    if(d.budgetMin!==undefined&&d.budgetMax!==undefined&&d.budgetMax<d.budgetMin)return res.status(400).json({error:'Maximum budget cannot be lower than minimum budget'});
    const existing=(await db.query<any>('SELECT * FROM leads WHERE contact=$1',[d.contact])).rows[0];if(existing){const dup=await duplicateResponse(req.user!,existing);return res.status(dup.status).json(dup.body);}
    if(d.autoAssign&&req.user!.role!=='RECEPTIONIST'){if(!can(req.user!.role,'leads.assign'))return res.status(403).json({error:'You cannot assign leads to other executives'});}
    const lead=await transaction(db,async client=>{
      // Phase 1 rule kept: a manually captured lead belongs to whoever captured it unless auto-assignment is requested.
      await assertProject(client,req.user!,d.projectName);const assignedTo=(d.autoAssign||req.user!.role==='RECEPTIONIST')?await selectLeadAssignee(client,await projectIdByName(client,d.projectName),d.leadSource):req.user!.id;
      if(assignedTo!==req.user!.id)await assertAssignable(client,assignedTo,d.projectName);
      if(d.campaignId&&!(await client.query('SELECT 1 FROM campaigns WHERE id=$1',[d.campaignId])).rows[0])throw new HttpError(400,'Select a valid campaign');
      if(d.channelPartnerId&&!(await client.query("SELECT 1 FROM channel_partners WHERE id=$1 AND status='ACTIVE'",[d.channelPartnerId])).rows[0])throw new HttpError(400,'Select an active channel partner');
      const lockDays=d.channelPartnerId?Math.max(1,Number((await client.query<{value:string}>("SELECT value FROM settings WHERE key='partner_lead_lock_days'")).rows[0]?.value||60)):0;
      const result=await client.query<any>(`INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to,alternate_phone,email,city,property_type,budget_min,budget_max,preferred_location,purchase_purpose,purchase_timeline,priority,lead_score,expected_deal_value,campaign_id,channel_partner_id,project_name,partner_lock_until)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,CASE WHEN $25::bigint IS NULL THEN NULL ELSE CURRENT_TIMESTAMP+($27::int||' days')::interval END) RETURNING *`,
        [d.enquiryDate,d.enquiryTime,d.name,d.address,d.contact,d.referenceName,d.leadType,d.leadSource,d.workflowStatus,req.user!.id,assignedTo,d.alternatePhone?cleanContact(d.alternatePhone):null,d.email||null,d.city,d.propertyType||null,d.budgetMin??null,d.budgetMax??null,d.preferredLocation||null,d.purchasePurpose||null,d.purchaseTimeline||null,d.priority,d.leadScore,d.expectedDealValue??null,d.campaignId||null,d.channelPartnerId||null,d.projectName||null,lockDays]);
      const item=result.rows[0];
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[item.id,req.user!.id,`Lead captured as ${d.leadType}${d.referenceName?` (Referred by: ${d.referenceName})`:''}`,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName,autoAssigned:Boolean(d.autoAssign)}]);
      if(d.remark)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[item.id,req.user!.id,d.remark]);
      if(d.followupDate&&d.followupTime)await addFollowup(client,item.id,assignedTo,req.user!.id,new Date(`${d.followupDate}T${d.followupTime}`).toISOString(),d.remark);
      if(assignedTo!==req.user!.id)await notifyOnce(client,assignedTo,'ASSIGNMENT','Lead assigned to you',`${item.name} • ${item.contact} • assigned by ${req.user!.name}`,`/gre/${item.id}`);
      await audit(client,req.user!.id,'LEAD_CREATED','LEAD',item.id,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName});
      return item;
    });res.status(201).json({lead});
  }));

  app.post('/api/leads/batch',asyncRoute(async(req,res)=>{
    const raw=Array.isArray(req.body?.leads)?req.body.leads.map((item:any)=>({...item,contact:cleanContact(String(item?.contact||''))})):[];
    const parsed=leadBatchInput.safeParse({leads:raw});
    if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const contacts=parsed.data.leads.map(item=>item.contact);
    if(new Set(contacts).size!==contacts.length)return res.status(400).json({error:'Each lead must have a different contact number'});
    const existing=(await db.query<any>('SELECT contact,archived_at FROM leads WHERE contact=ANY($1::varchar[]) LIMIT 1',[contacts])).rows[0];
    if(existing)return res.status(409).json({error:existing.archived_at?`Contact ${existing.contact} belongs to an archived lead`:`Contact ${existing.contact} is already registered`});
    const leads=await transaction(db,async client=>{
      const created:any[]=[];
      for(const d of parsed.data.leads){
        const assignedTo=req.user!.role==='RECEPTIONIST'?await selectLeadAssignee(client,null,d.leadSource):req.user!.id;
        const item=(await client.query<any>('INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to,email,city,priority,lead_score) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$15,$11,$12,$13,$14) RETURNING *',[d.enquiryDate,d.enquiryTime,d.name,d.address,d.contact,d.referenceName,d.leadType,d.leadSource,d.workflowStatus,req.user!.id,d.email||null,d.city,d.priority,d.leadScore,assignedTo])).rows[0];
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[item.id,req.user!.id,`Lead captured as ${d.leadType} (Referred by: ${d.referenceName})`,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName,batchSize:parsed.data.leads.length}]);
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[item.id,req.user!.id,d.remark]);
        await audit(client,req.user!.id,'LEAD_CREATED','LEAD',item.id,{source:d.leadSource,workflowStatus:d.workflowStatus,assignedTo,referenceName:d.referenceName,batchSize:parsed.data.leads.length});
        created.push(item);
      }
      return created;
    });
    res.status(201).json({leads});
  }));

  app.post('/api/leads/import',asyncRoute(async(req,res)=>{const request=z.object({rows:z.array(z.unknown()).min(1).max(500)}).safeParse(req.body);if(!request.success)return res.status(400).json({error:'Upload between 1 and 500 lead rows'});const defaults=Object.fromEntries((await db.query<{key:string;value:string}>("SELECT key,value FROM settings WHERE key IN ('default_lead_type','default_lead_source','default_workflow_status')")).rows.map(row=>[row.key,row.value]));const date=businessDay().date;const time=new Date(Date.now()+330*60000).toISOString().slice(11,16);const errors:Array<{row:number;error:string}>=[],duplicates:Array<{row:number;contact:string;name:string;archived?:boolean}>=[],valid:Array<{row:number;data:z.infer<typeof importRow>}>=[];
    for(const [index,raw] of request.data.rows.entries()){const candidate=typeof raw==='object'&&raw?{...(raw as Record<string,unknown>),contact:cleanContact(String((raw as any).contact||''))}:raw;const parsed=importRow.safeParse(candidate);if(!parsed.success)errors.push({row:index+2,error:parsed.error.issues[0]?.message||'Invalid row'});else valid.push({row:index+2,data:parsed.data});}
    const seen=new Set<string>();let imported=0;await transaction(db,async client=>{for(const item of valid){const d=item.data;if(seen.has(d.contact)){duplicates.push({row:item.row,contact:d.contact,name:d.name});continue;}seen.add(d.contact);const existing=(await client.query<any>('SELECT name,contact,archived_at FROM leads WHERE contact=$1',[d.contact])).rows[0];if(existing){duplicates.push({row:item.row,contact:d.contact,name:existing.name,archived:Boolean(existing.archived_at)});continue;}const type=d.leadType||defaults.default_lead_type||'WARM',source=d.leadSource||defaults.default_lead_source||'WALK_IN',workflow=d.workflowStatus||defaults.default_workflow_status||'NEW';const result=(await client.query<any>('INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,created_by,assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id',[d.enquiryDate||date,d.enquiryTime||time,d.name,d.address,d.contact,d.referenceName||'',type,source,workflow,req.user!.id])).rows[0];await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'CREATED',$3,$4)",[result.id,req.user!.id,`Lead imported as ${type}`,{source,workflowStatus:workflow,importRow:item.row}]);if(d.remark)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3)",[result.id,req.user!.id,d.remark]);await audit(client,req.user!.id,'LEAD_IMPORTED','LEAD',result.id,{row:item.row});imported++;}});res.json({imported,duplicates,errors,total:request.data.rows.length});
  }));

  /** Bulk reassignment from the lead list (managers). Every lead is checked individually. */
  app.post('/api/leads/bulk-assign',asyncRoute(async(req,res)=>{const parsed=z.object({leadIds:z.array(z.coerce.number().int().positive()).min(1).max(500),assignedTo:z.coerce.number().int().positive(),reason:z.string().trim().max(500).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    const result=await transaction(db,async client=>{let moved=0;const skipped:Array<{id:number;error:string}>=[];for(const id of [...new Set(d.leadIds)]){const lead=(await client.query<any>('SELECT * FROM leads WHERE id=$1 AND archived_at IS NULL FOR UPDATE',[id])).rows[0];if(!lead){skipped.push({id,error:'Lead not found'});continue;}try{if(await reassign(client,req.user!,lead,d.assignedTo,d.reason))moved++;}catch(error:any){if(error instanceof HttpError&&error.status===400&&/does not have access/.test(error.message)){skipped.push({id,error:error.message});continue;}throw error;}}return {moved,skipped};});
    res.json(result);
  }));

  app.post('/api/leads/:id/assign',asyncRoute(async(req,res)=>{const parsed=z.object({assignedTo:z.coerce.number().int().positive(),reason:z.string().trim().max(500).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const lead=await transaction(db,async client=>{const current=(await client.query<any>('SELECT * FROM leads WHERE id=$1 AND archived_at IS NULL FOR UPDATE',[req.params.id])).rows[0];if(!current)throw new HttpError(404,'Lead not found');await reassign(client,req.user!,current,parsed.data.assignedTo,parsed.data.reason);return (await client.query('SELECT * FROM leads WHERE id=$1',[current.id])).rows[0];});
    res.json({lead});
  }));

  app.post('/api/leads/:id/restore',asyncRoute(async(req,res)=>{const parsed=z.object({reason:z.string().trim().max(500).optional(),assignedTo:z.coerce.number().int().positive().optional()}).safeParse(req.body||{});if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const lead=await transaction(db,async client=>{const current=(await client.query<any>('SELECT * FROM leads WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!current)throw new HttpError(404,'Lead not found');if(!current.archived_at)throw new HttpError(409,'This lead is not archived');
      let assignedTo=Number(current.assigned_to);if(parsed.data.assignedTo)assignedTo=parsed.data.assignedTo;else if(!(await client.query('SELECT 1 FROM users WHERE id=$1 AND active=TRUE',[assignedTo])).rows[0])assignedTo=req.user!.id;
      await assertAssignable(client,assignedTo,current.project_name);
      await client.query('UPDATE leads SET archived_at=NULL,archived_by=NULL,archive_reason=DEFAULT,assigned_to=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1',[current.id,assignedTo]);
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'RESTORED',$3,$4)",[current.id,req.user!.id,`Lead restored${parsed.data.reason?` — ${parsed.data.reason}`:''}`,{archivedAt:current.archived_at,archiveReason:current.archive_reason,assignedTo}]);
      if(assignedTo!==req.user!.id)await notifyOnce(client,assignedTo,'ASSIGNMENT','Restored lead assigned to you',`${current.name} • ${current.contact}`,`/gre/${current.id}`);
      await audit(client,req.user!.id,'LEAD_RESTORED','LEAD',Number(current.id),{reason:parsed.data.reason||null,assignedTo});
      return (await client.query('SELECT * FROM leads WHERE id=$1',[current.id])).rows[0];});
    res.json({lead});
  }));

  app.get('/api/leads/:id',asyncRoute(async(req,res)=>{
    const all=seesAllLeads(req.user!);
    const lead=(await db.query<any>(`SELECT l.*,u.name assigned_name,c.name created_by_name,cp.name channel_partner_name,cm.name campaign_name FROM leads l JOIN users u ON u.id=l.assigned_to LEFT JOIN users c ON c.id=l.created_by LEFT JOIN channel_partners cp ON cp.id=l.channel_partner_id LEFT JOIN campaigns cm ON cm.id=l.campaign_id WHERE l.id=$1 AND l.archived_at IS NULL${all?'':' AND l.assigned_to=$2'}${leadProjectScope(req.user!)}`,all?[req.params.id]:[req.params.id,req.user!.id])).rows[0];
    if(!lead)return res.status(404).json({error:'Lead not found'});
    const activities=(await db.query('SELECT a.*,u.name user_name,u.role user_role FROM lead_activities a JOIN users u ON u.id=a.user_id WHERE lead_id=$1 ORDER BY a.created_at DESC,a.id DESC',[req.params.id])).rows;
    const followups=(await db.query('SELECT f.*,u.name assigned_name FROM followups f JOIN users u ON u.id=f.assigned_to WHERE lead_id=$1 ORDER BY scheduled_at DESC',[req.params.id])).rows;
    const bookings=can(req.user!.role,'bookings.view')?(await db.query(`SELECT b.id,b.plot_id,b.status,b.quoted_price,b.token_amount,b.booking_date,b.ownership_percent,b.cancellation_reason,pl.plot_number,p.name project_name,COALESCE((SELECT SUM(pay.amount) FROM booking_payments pay WHERE pay.booking_id=b.id AND pay.status='RECORDED'),0)::numeric-COALESCE((SELECT SUM(r.amount) FROM booking_refunds r WHERE r.booking_id=b.id),0)::numeric paid_amount FROM plot_bookings b JOIN plots pl ON pl.id=b.plot_id JOIN realestate_projects p ON p.id=pl.project_id WHERE b.lead_id=$1 ORDER BY b.created_at DESC`,[req.params.id])).rows:[];
    const enquiries=(await db.query('SELECT e.*,c.name campaign_display_name FROM lead_enquiries e LEFT JOIN campaigns c ON c.id=e.campaign_id WHERE e.lead_id=$1 ORDER BY e.received_at DESC',[req.params.id])).rows;
    const messages=(await db.query('SELECT * FROM whatsapp_messages WHERE lead_id=$1 ORDER BY sent_at DESC',[req.params.id])).rows;
    const siteVisits=(await db.query('SELECT sv.*,p.name project_name,pl.plot_number FROM site_visits sv LEFT JOIN realestate_projects p ON p.id=sv.project_id LEFT JOIN plots pl ON pl.id=sv.plot_id WHERE sv.lead_id=$1 ORDER BY sv.scheduled_at DESC',[req.params.id])).rows;
    const documents=(await db.query('SELECT id,lead_id,document_type,file_name,mime_type,file_size,uploaded_by,created_at FROM lead_documents WHERE lead_id=$1 ORDER BY created_at DESC,id DESC',[req.params.id])).rows;
    const holds=(await db.query("SELECT h.*,pl.plot_number,p.name project_name FROM plot_holds h JOIN plots pl ON pl.id=h.plot_id JOIN realestate_projects p ON p.id=pl.project_id WHERE h.lead_id=$1 ORDER BY h.created_at DESC",[req.params.id])).rows;
    res.json({lead,activities,followups,bookings,enquiries,messages,siteVisits,documents,holds});
  }));

  app.post('/api/leads/:id/documents',asyncRoute(async(req,res)=>{const lead=await ownLead(db,req.user!,req.params.id);const upload=parseUpload(req.body);const item=await transaction(db,async client=>{const document=(await client.query<any>('INSERT INTO lead_documents(lead_id,document_type,file_name,mime_type,file_size,file_data,uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,lead_id,document_type,file_name,mime_type,file_size,created_at',[lead.id,upload.documentType,upload.fileName,upload.mimeType,upload.buffer.length,upload.buffer,req.user!.id])).rows[0];await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DOCUMENT_UPLOADED',$3,$4)",[lead.id,req.user!.id,`Customer document uploaded: ${upload.fileName}`,{documentId:document.id,documentType:upload.documentType}]);await audit(client,req.user!.id,'LEAD_DOCUMENT_UPLOADED','LEAD',Number(lead.id),{documentId:document.id,documentType:upload.documentType});return document;});res.status(201).json({document:item});}));

  app.get('/api/leads/documents/:id/download',asyncRoute(async(req,res)=>{const all=seesAllLeads(req.user!);const item=(await db.query<any>(`SELECT d.*,l.assigned_to FROM lead_documents d JOIN leads l ON l.id=d.lead_id WHERE d.id=$1 AND l.archived_at IS NULL${all?'':' AND l.assigned_to=$2'}`,all?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!item)return res.status(404).json({error:'Document not found'});await accessibleLead(db,req.user!,item.lead_id);await recordAudit(db,'LEAD_DOCUMENT_DOWNLOADED','LEAD',Number(item.lead_id),{documentId:item.id,documentType:item.document_type,inline:req.query.inline==='1'});sendDocument(req,res,item);}));

  /**
   * Sends a WhatsApp message through the configured WhatsApp Business Cloud
   * API. Without a connected account the message is stored as NOT_SENT and
   * the response says so: delivery is never simulated.
   */
  app.post('/api/leads/:id/whatsapp',asyncRoute(async(req,res)=>{const parsed=z.object({message:z.string().trim().min(1).max(4000)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const lead=await accessibleLead(db,req.user!,String(req.params.id),'l.id,l.name,l.contact,l.whatsapp_number');
    const result=await sendWhatsAppText(db,{leadId:Number(lead.id),to:lead.whatsapp_number||lead.contact,message:parsed.data.message,sentBy:req.user!.id});
    await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'WHATSAPP_MESSAGE',$3,$4)",[lead.id,req.user!.id,parsed.data.message,{messageId:result.message.id,status:result.message.delivery_status}]);
    res.status(result.sent?201:200).json({message:result.message,sent:result.sent,notice:result.notice});
  }));

  app.patch('/api/leads/:id',asyncRoute(async(req,res)=>{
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
      enquiryTime:z.string().regex(/^\d{2}:\d{2}$/).optional(),
      alternatePhone:z.string().trim().max(16).nullable().optional(),
      email:z.string().trim().email().or(z.literal('')).nullable().optional(),
      city:z.string().trim().max(100).optional(),
      propertyType:z.string().trim().max(60).nullable().optional(),
      budgetMin:z.coerce.number().min(0).nullable().optional(),
      budgetMax:z.coerce.number().min(0).nullable().optional(),
      preferredLocation:z.string().trim().max(200).nullable().optional(),
      purchasePurpose:z.string().trim().max(30).nullable().optional(),
      purchaseTimeline:z.string().trim().max(40).nullable().optional(),
      priority:z.enum(['LOW','MEDIUM','HIGH','URGENT']).optional(),
      leadScore:z.coerce.number().int().min(0).max(100).optional(),
      expectedDealValue:z.coerce.number().min(0).nullable().optional(),
      campaignId:z.coerce.number().int().positive().nullable().optional(),
      whatsappNumber:z.string().trim().max(20).nullable().optional()
    }).safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const p=parsed.data;
    if(p.assignedTo!==undefined&&!can(req.user!.role,'leads.assign'))return res.status(403).json({error:'You cannot reassign leads'});
    const lead=await transaction(db,async client=>{
      const current=await ownLead(client,req.user!,req.params.id,true);
      if(p.workflowStatus&&p.workflowStatus!==current.workflow_status)throw new HttpError(400,'Move stages from the Sales Pipeline so required outcomes are recorded');
      let nextContact=current.contact;
      if(p.contact){nextContact=cleanContact(p.contact);if(nextContact!==current.contact&&(await client.query('SELECT id FROM leads WHERE contact=$1 AND id<>$2',[nextContact,current.id])).rows[0])throw new HttpError(409,'Another lead (possibly archived) already uses this contact number');}
      const budgetMin=p.budgetMin!==undefined?p.budgetMin:current.budget_min,budgetMax=p.budgetMax!==undefined?p.budgetMax:current.budget_max;
      if(budgetMin!=null&&budgetMax!=null&&Number(budgetMax)<Number(budgetMin))throw new HttpError(400,'Maximum budget cannot be lower than minimum budget');
      if(p.campaignId&&!(await client.query('SELECT 1 FROM campaigns WHERE id=$1',[p.campaignId])).rows[0])throw new HttpError(400,'Select a valid campaign');
      await assertProject(client,req.user!,p.projectName);const next:Record<string,any>={name:p.name??current.name,contact:nextContact,address:p.address??current.address,reference_name:p.referenceName!==undefined?p.referenceName:current.reference_name,lead_type:p.leadType??current.lead_type,lead_source:p.leadSource??current.lead_source,project_name:p.projectName!==undefined?(p.projectName||null):current.project_name,enquiry_date:p.enquiryDate??current.enquiry_date,enquiry_time:p.enquiryTime??current.enquiry_time};
      for(const [key,column] of Object.entries(LEAD_DETAIL_FIELDS)){if(key==='channelPartnerId')continue;const value=(p as any)[key];next[column]=value!==undefined?(value===''?null:(key==='alternatePhone'||key==='whatsappNumber')&&value?cleanContact(value):value):current[column];}
      const labels:Record<string,string>={name:'Name',contact:'Contact',address:'Address',reference_name:'Reference',lead_type:'Classification',lead_source:'Source',project_name:'Project',enquiry_date:'Enquiry date',enquiry_time:'Enquiry time',alternate_phone:'Alternate phone',email:'Email',city:'City',property_type:'Property type',budget_min:'Budget min',budget_max:'Budget max',preferred_location:'Preferred location',purchase_purpose:'Purpose',purchase_timeline:'Timeline',priority:'Priority',lead_score:'Score',expected_deal_value:'Expected deal value',campaign_id:'Campaign',whatsapp_number:'WhatsApp number'};
      const same=(a:any,b:any)=>String(a instanceof Date?a.toISOString().slice(0,10):a??'')===String(b instanceof Date?b.toISOString().slice(0,10):b??'');
      const changed=Object.keys(next).filter(column=>!same(next[column],current[column]));
      const diffs=changed.map(column=>column==='address'?'Address updated':`${labels[column]||column}: "${current[column]??'None'}" → "${next[column]??'None'}"`);
      if(changed.length){const sets=changed.map((column,index)=>`${column}=$${index+1}`).join(',');await client.query(`UPDATE leads SET ${sets},updated_at=CURRENT_TIMESTAMP WHERE id=$${changed.length+1}`,[...changed.map(column=>next[column]),current.id]);
        await client.query('INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,$3,$4,$5)',[current.id,req.user!.id,changed.length===1&&changed[0]==='lead_type'?'TYPE_CHANGED':'DETAILS_UPDATED',`Lead details updated by ${req.user!.name}: ${diffs.join(', ')}`,{diffs,before:Object.fromEntries(changed.map(c=>[c,current[c]])),after:Object.fromEntries(changed.map(c=>[c,next[c]]))}]);
        await audit(client,req.user!.id,'LEAD_UPDATED','LEAD',Number(current.id),{diffs});}
      if(p.assignedTo!==undefined)await reassign(client,req.user!,{...current,project_name:next.project_name},p.assignedTo);
      return (await client.query('SELECT * FROM leads WHERE id=$1',[current.id])).rows[0];
    });
    res.json({lead});
  }));

  /**
   * Archive ("delete") keeps the lead and its history. Pending reminders and
   * open site visits are cancelled and the lead's active plot holds released.
   */
  app.delete('/api/leads/:id',asyncRoute(async(req,res)=>{const reason=String(req.body?.reason||req.query.reason||'').trim().slice(0,500);
    await transaction(db,async client=>{const lead=(await client.query<any>('SELECT id,name,archived_at FROM leads WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!lead||lead.archived_at)throw new HttpError(404,'Lead not found');
      if((await client.query("SELECT 1 FROM plot_bookings WHERE lead_id=$1 AND status<>'CANCELLED' LIMIT 1",[lead.id])).rows[0])throw new HttpError(409,'This lead has an active booking. Cancel the booking before archiving the lead.');
      await client.query('UPDATE leads SET archived_at=CURRENT_TIMESTAMP,archived_by=$2,archive_reason=$3,updated_at=CURRENT_TIMESTAMP WHERE id=$1',[lead.id,req.user!.id,reason]);
      const reminders=await cancelPendingReminders(client,Number(lead.id));
      const visits=(await client.query("UPDATE site_visits SET status='CANCELLED',updated_at=CURRENT_TIMESTAMP WHERE lead_id=$1 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED') RETURNING id",[lead.id])).rowCount||0;
      const holds=(await client.query<any>("UPDATE plot_holds SET status='RELEASED',released_at=CURRENT_TIMESTAMP,released_by=$2,release_reason='Lead archived' WHERE lead_id=$1 AND status='ACTIVE' RETURNING plot_id",[lead.id,req.user!.id])).rows;
      for(const hold of holds)await refreshPlotStatus(client,Number(hold.plot_id));
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'ARCHIVED',$3,$4)",[lead.id,req.user!.id,`Lead archived${reason?` — ${reason}`:''}`,{reason:reason||null,cancelledReminders:reminders,cancelledVisits:visits,releasedHolds:holds.length}]);
      await audit(client,req.user!.id,'LEAD_DELETED','LEAD',Number(lead.id),{name:lead.name,reason:reason||null,cancelledReminders:reminders,cancelledVisits:visits,releasedHolds:holds.length});
    });res.status(204).end();}));

  app.post('/api/leads/:id/calls',asyncRoute(async(req,res)=>{
    const parsed=z.object({outcome:z.enum(['INTERESTED','CALL_LATER','NO_RESPONSE','SITE_VISIT_REQUESTED','NOT_INTERESTED','WRONG_NUMBER','OTHER']),remark:z.string().trim().min(1).max(1000)}).safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,'Choose a call outcome and enter a remark');
    const lead=await ownLead(db,req.user!,req.params.id);
    const item=await transaction(db,async c=>{
      const row=(await c.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES($1,$2,'REMARK',$3,$4) RETURNING *",[lead.id,req.user!.id,'Call: '+parsed.data.outcome.toLowerCase().replace(/_/g,' ')+' — '+parsed.data.remark,{kind:'CALL',outcome:parsed.data.outcome}])).rows[0];
      await recordAudit(c,'CALL_RECORDED','LEAD',lead.id,{outcome:parsed.data.outcome});
      // The first call is the first contact: a new lead moves to Contacted, which also stops the response reminder.
      if(lead.workflow_status==='NEW'&&(await allowedTransitions(c)).NEW?.includes('CONTACTED'))await applyStageChange(c,req.user!.id,Number(lead.id),{to:'CONTACTED',remark:'Call recorded',contactOutcome:parsed.data.outcome});
      else await c.query('UPDATE leads SET last_contact_at=CURRENT_TIMESTAMP,first_contacted_at=COALESCE(first_contacted_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE id=$1',[lead.id]);
      return row;
    });res.status(201).json({activity:item});
  }));
  app.post('/api/leads/:id/remarks',asyncRoute(async(req,res)=>{const parsed=z.object({remark:z.string().trim().min(1).max(1000)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Remark is required'});const lead=await ownLead(db,req.user!,req.params.id);const id=await transaction(db,async client=>{const row=(await client.query<any>("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'REMARK',$3) RETURNING id",[lead.id,req.user!.id,parsed.data.remark])).rows[0];await client.query('UPDATE leads SET last_contact_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1',[lead.id]);await audit(client,req.user!.id,'REMARK_ADDED','LEAD',Number(lead.id));return row.id;});res.status(201).json({id});}));

  /** Schedules the next follow-up for a lead; a contacted lead moves to Follow-up. */
  app.post('/api/leads/:id/followups',asyncRoute(async(req,res)=>{const parsed=followupInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const item=await transaction(db,async client=>{const lead=await ownLead(client,req.user!,req.params.id,true);if(!['CONTACTED','FOLLOW_UP'].includes(lead.workflow_status))throw new HttpError(400,'Follow-ups can only be scheduled after the lead has been contacted');
      const result=await applyStageChange(client,req.user!.id,Number(lead.id),{to:'FOLLOW_UP',remark:parsed.data.remark,scheduledAt:parsed.data.scheduledAt});
      await audit(client,req.user!.id,'FOLLOWUP_SCHEDULED','FOLLOWUP',result.reminder.id,{leadId:Number(lead.id),scheduledAt:parsed.data.scheduledAt});return result.reminder;});
    res.status(201).json({followup:item});
  }));

  app.post('/api/followups',asyncRoute(async(req,res)=>{
    const parsed=directFollowupInput.safeParse({...req.body,contact:cleanContact(String(req.body?.contact||''))});
    if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    const d=parsed.data;
    let lead:any=null;
    if(d.leadId){lead=await ownLead(db,req.user!,d.leadId).catch(()=>null);if(!lead)return res.status(404).json({error:'Select a valid existing lead'});if(['WON','LOST'].includes(lead.workflow_status))return res.status(400).json({error:'Reopen the lead from the Sales Pipeline before scheduling a follow-up'});}
    else{if(d.name.length<2)return res.status(400).json({error:'Enter the contact name'});if(!/^\+?[0-9]{10,15}$/.test(d.contact))return res.status(400).json({error:'Enter a valid 10–15 digit contact number'});}
    const assignedTo=lead?.assigned_to||req.user!.id;
    const item=await transaction(db,async client=>{
      // One pending follow-up per lead: a second request re-schedules it instead of duplicating reminders.
      const pending=lead?(await client.query<any>("SELECT * FROM followups WHERE lead_id=$1 AND kind='FOLLOW_UP' AND status='PENDING' ORDER BY created_at DESC LIMIT 1 FOR UPDATE",[lead.id])).rows[0]:null;
      let followup:any;
      if(pending){followup=(await client.query<any>('UPDATE followups SET scheduled_at=$1,remark=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$3 RETURNING *',[d.scheduledAt,d.remark,pending.id])).rows[0];await client.query('DELETE FROM notifications WHERE followup_id=$1 AND is_read=FALSE',[pending.id]);await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_RESCHEDULED',$3,$4)",[lead.id,req.user!.id,d.remark,{scheduledAt:d.scheduledAt,previousScheduledAt:pending.scheduled_at,source:'FOLLOWUPS_PAGE'}]);}
      else{followup=(await client.query<any>('INSERT INTO followups(lead_id,contact_name,contact_phone,standalone_lead_type,assigned_to,scheduled_at,remark,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[lead?.id||null,lead?.name||d.name,lead?.contact||d.contact,lead?.lead_type||d.leadType,assignedTo,d.scheduledAt,d.remark,req.user!.id])).rows[0];if(lead)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_SCHEDULED',$3,$4)",[lead.id,req.user!.id,d.remark,{scheduledAt:d.scheduledAt,assignedTo,source:'FOLLOWUPS_PAGE'}]);}
      await audit(client,req.user!.id,'FOLLOWUP_SCHEDULED','FOLLOWUP',followup.id,{leadId:lead?.id||null,standalone:!lead,scheduledAt:d.scheduledAt,rescheduled:Boolean(pending)});
      return followup;
    });
    res.status(201).json({followup:item});
  }));

  app.get('/api/followups',asyncRoute(async(req,res)=>{await createDueNotifications(db,req.user!.id);const scope=String(req.query.scope||'today');const day=businessDay();const own=!seesAllLeads(req.user!);const params:unknown[]=own?[req.user!.id]:[];const position=()=>`$${params.length+1}`;let clause:string;if(scope==='upcoming'){const at=position();params.push(day.end);clause=`f.status='PENDING' AND f.scheduled_at>=${at}`;}else if(scope==='overdue'){const now=position();params.push(new Date());clause=`f.status='PENDING' AND f.scheduled_at<${now}`;}else if(scope==='completed'){clause="f.status='COMPLETED'";}else{const start=position();params.push(day.start);const end=position();params.push(day.end);clause=`f.status='PENDING' AND f.scheduled_at>=${start} AND f.scheduled_at<${end}`;}const ownerClause=own?'f.assigned_to=$1 AND ':'';const rows=(await db.query(`SELECT f.*,COALESCE(l.name,f.contact_name) name,COALESCE(l.contact,f.contact_phone) contact,COALESCE(l.lead_type,f.standalone_lead_type) lead_type,l.workflow_status,l.serial_no,u.name assigned_name,(l.id IS NULL) standalone FROM followups f LEFT JOIN leads l ON l.id=f.lead_id JOIN users u ON u.id=f.assigned_to WHERE ${ownerClause}${clause} AND (l.id IS NULL OR l.archived_at IS NULL)${own?' AND (l.id IS NULL OR (l.assigned_to='+Number(req.user!.id)+leadProjectScope(req.user!)+'))':''} ORDER BY f.scheduled_at${scope==='completed'?' DESC LIMIT 500':''}`,params)).rows;res.json({followups:rows});}));

  /**
   * Completing a follow-up. `/complete` records the outcome only; `/action`
   * (registered with the activity routes) may also move the lead. Both share
   * completeFollowup so the rules are identical.
   */
  app.post('/api/followups/:id/complete',asyncRoute(async(req,res)=>{if(req.body?.nextStage)return res.status(400).json({error:'Use the follow-up action endpoint when choosing a next pipeline stage'});const parsed=followupOutcome.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});await completeFollowup(db,req.user!,String(req.params.id),parsed.data);res.json({success:true});}));
  app.post('/api/followups/:id/reschedule',asyncRoute(async(req,res)=>{const parsed=followupInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});
    await transaction(db,async client=>{const item=(await client.query<any>(`SELECT f.* FROM followups f LEFT JOIN leads l ON l.id=f.lead_id WHERE f.id=$1 AND f.status='PENDING' AND (l.id IS NULL OR l.archived_at IS NULL)${seesAllLeads(req.user!)?'':' AND f.assigned_to=$2'} FOR UPDATE OF f`,seesAllLeads(req.user!)?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!item)throw new HttpError(404,'Pending follow-up not found');if(item.lead_id)await accessibleLead(client,req.user!,item.lead_id);
      await client.query('UPDATE followups SET scheduled_at=$1,remark=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$3',[parsed.data.scheduledAt,parsed.data.remark,item.id]);await client.query('DELETE FROM notifications WHERE followup_id=$1 AND is_read=FALSE',[item.id]);
      if(item.lead_id){await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_RESCHEDULED',$3,$4)",[item.lead_id,req.user!.id,parsed.data.remark||'Follow-up rescheduled',{scheduledAt:parsed.data.scheduledAt,previousScheduledAt:item.scheduled_at,kind:item.kind}]);
        if(item.kind==='SITE_VISIT'){await client.query("UPDATE site_visits SET scheduled_at=$1,status='RESCHEDULED',updated_at=CURRENT_TIMESTAMP WHERE id=(SELECT id FROM site_visits WHERE lead_id=$2 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED') ORDER BY updated_at DESC,id DESC LIMIT 1)",[parsed.data.scheduledAt,item.lead_id]);await client.query('UPDATE leads SET site_visit_at=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2',[parsed.data.scheduledAt,item.lead_id]);}
        if(item.kind==='OFFICE_VISIT')await client.query('UPDATE leads SET office_visit_at=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2',[parsed.data.scheduledAt,item.lead_id]);}
      await audit(client,req.user!.id,'FOLLOWUP_RESCHEDULED','FOLLOWUP',item.id,{leadId:item.lead_id,standalone:!item.lead_id,scheduledAt:parsed.data.scheduledAt});});
    res.json({success:true});
  }));
}

export const followupOutcome=z.object({remark:z.string().trim().min(1,'An outcome remark is required').max(1000),leadType:leadType.optional(),nextStage:workflowStatus.optional(),scheduledAt:z.string().datetime().optional(),projectName:z.string().trim().max(150).optional(),lostReason:lostReason.optional(),lostReasonDetail:z.string().trim().max(250).optional()});

/** Completes a pending follow-up and optionally moves the lead through the shared stage rules. */
export async function completeFollowup(db:Db,user:AuthUser,id:string,input:z.infer<typeof followupOutcome>){
  await transaction(db,async client=>{
    const all=seesAllLeads(user);
    const item=(await client.query<any>(`SELECT * FROM followups WHERE id=$1 AND status='PENDING'${all?'':' AND assigned_to=$2'} FOR UPDATE`,all?[id]:[id,user.id])).rows[0];
    if(!item)throw new HttpError(404,'Pending follow-up not found');if(item.lead_id)await accessibleLead(client,user,item.lead_id);
    const allowed=await projectAccessFor(client,user);if(input.projectName&&allowed){const project=await projectIdByName(client,input.projectName);if(!project||!allowed.includes(project))throw new HttpError(403,'Project access denied');}
    const next=input.nextStage;
    if(input.scheduledAt&&new Date(input.scheduledAt).getTime()<Date.now()-60000)throw new HttpError(400,'Next action time must be in the future');
    await client.query("UPDATE followups SET status='COMPLETED',completed_at=CURRENT_TIMESTAMP,completion_remark=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2",[input.remark,item.id]);
    await client.query('UPDATE notifications SET is_read=TRUE WHERE followup_id=$1',[item.id]);
    if(!item.lead_id){
      if(next&&next!=='FOLLOW_UP')throw new HttpError(400,'A standalone follow-up can only be completed or scheduled again');
      if(next==='FOLLOW_UP'&&!input.scheduledAt)throw new HttpError(400,'Choose the next follow-up date and time');
      if(next==='FOLLOW_UP')await client.query('INSERT INTO followups(lead_id,contact_name,contact_phone,standalone_lead_type,assigned_to,scheduled_at,remark,created_by) VALUES (NULL,$1,$2,$3,$4,$5,$6,$7)',[item.contact_name,item.contact_phone,input.leadType||item.standalone_lead_type,item.assigned_to,input.scheduledAt,input.remark,user.id]);
      await audit(client,user.id,'FOLLOWUP_COMPLETED','FOLLOWUP',item.id,{standalone:true,nextStage:next,scheduledAt:input.scheduledAt});
      return;
    }
    const lead=(await client.query<any>('SELECT * FROM leads WHERE id=$1 FOR UPDATE',[item.lead_id])).rows[0];
    if(!lead||lead.archived_at)throw new HttpError(404,'Lead not found');
    await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_COMPLETED',$3,$4)",[item.lead_id,user.id,input.remark,{followupId:item.id,kind:item.kind}]);
    await client.query('UPDATE leads SET last_contact_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1',[item.lead_id]);
    if(next){await applyStageChange(client,user.id,Number(item.lead_id),{to:next,remark:input.remark,scheduledAt:input.scheduledAt,projectName:input.projectName,leadType:input.leadType,lostReason:input.lostReason,lostReasonDetail:input.lostReasonDetail,completedFollowupId:Number(item.id)});}
    else if(input.leadType&&input.leadType!==lead.lead_type){await client.query('UPDATE leads SET lead_type=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2',[input.leadType,item.lead_id]);await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content) VALUES ($1,$2,'TYPE_CHANGED',$3)",[item.lead_id,user.id,`Lead type changed from ${lead.lead_type} to ${input.leadType}`]);}
    await audit(client,user.id,'FOLLOWUP_COMPLETED','FOLLOWUP',item.id,{leadId:item.lead_id,nextStage:next,scheduledAt:input.scheduledAt});
  });
}
