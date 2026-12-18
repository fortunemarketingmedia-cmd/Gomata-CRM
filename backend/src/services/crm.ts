import { z } from 'zod';
import type { Db } from '../db.js';
import { labelCache, stageKey } from '../pipeline.js';
import { recordAudit } from './audit.js';

/**
 * Shared CRM domain helpers and input schemas used by several route modules
 * (moved unchanged from the former monolithic app.ts unless noted).
 */
export const leadType = z.enum(['HOT', 'WARM', 'COLD']);
export const leadSource = z.enum(['META','INSTAGRAM','FACEBOOK','WHATSAPP','WEBSITE','GOOGLE','CHANNEL_PARTNER','REFERRAL','WALK_IN','CALLING','MANUAL','OTHER']);
export const workflowStatus = stageKey;
export const contactOutcome = z.enum(['INTERESTED','CALL_LATER','NO_RESPONSE','SITE_VISIT_REQUESTED','NOT_INTERESTED','WRONG_NUMBER','OTHER']);
export const lostReason = z.enum(['PRICE_ISSUE','NOT_INTERESTED','PURCHASED_ELSEWHERE','LOCATION_ISSUE','BUDGET_ISSUE','NO_RESPONSE','POSTPONED_PURCHASE','OTHER']);
export const pipelineTransition = z.object({
  toStage: workflowStatus, remark: z.string().trim().min(1,'A remark is required for every stage change').max(1000),
  contactOutcome: contactOutcome.optional(), scheduledAt: z.string().datetime().optional(), projectName: z.string().trim().max(150).optional(),
  customerResponse: z.string().trim().max(1000).optional(), leadType: leadType.optional(), lostReason: lostReason.optional(), lostReasonDetail: z.string().trim().max(250).optional()
});
export const leadInput = z.object({
  name: z.string().trim().min(2).max(100), address: z.string().trim().max(500).default(''),
  contact: z.string().trim().regex(/^\+?[0-9]{10,15}$/, 'Enter a valid 10–15 digit contact number'), referenceName: z.string().trim().min(2, 'Reference / referred by is required').max(150),
  leadType: leadType.optional().default('WARM'),
  leadSource: leadSource.default('WALK_IN'), workflowStatus: z.literal('NEW').default('NEW'),
  remark: z.string().trim().min(1,'An initial remark is required').max(1000), enquiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  enquiryTime: z.string().regex(/^\d{2}:\d{2}$/), followupDate: z.literal('').optional(), followupTime: z.literal('').optional(),
  alternatePhone:z.string().trim().max(16).optional(),email:z.string().trim().email().optional().or(z.literal('')),city:z.string().trim().max(100).default(''),
  propertyType:z.string().trim().max(60).optional(),budgetMin:z.coerce.number().min(0).optional(),budgetMax:z.coerce.number().min(0).optional(),preferredLocation:z.string().trim().max(200).optional(),
  purchasePurpose:z.string().trim().max(30).optional(),purchaseTimeline:z.string().trim().max(40).optional(),priority:z.enum(['LOW','MEDIUM','HIGH','URGENT']).default('MEDIUM'),leadScore:z.coerce.number().int().min(0).max(100).default(0),expectedDealValue:z.coerce.number().min(0).optional(),campaignId:z.coerce.number().int().positive().optional(),channelPartnerId:z.coerce.number().int().positive().optional()
});
export const publicLeadInput = z.object({
  name: z.string().trim().min(2, 'Enter customer full name').max(100),
  contact: z.string().trim().regex(/^\+?[0-9]{10,15}$/, 'Enter a valid 10–15 digit contact number'),
  address: z.string().trim().max(500).default(''),
  referenceName: z.string().trim().min(2, 'Reference / referred by is required').max(150),
  leadSource: leadSource.default('OTHER'),
  remark: z.string().trim().min(1, 'An initial remark is required').max(1000),
  enquiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  enquiryTime: z.string().regex(/^\d{2}:\d{2}$/)
});
export const leadBatchInput = z.object({ leads: z.array(leadInput).min(1).max(20) });
export const publicLeadBatchInput = z.object({ leads: z.array(publicLeadInput).min(1).max(20) });
export const partnerLeadInput=z.object({
  name:z.string().trim().min(2).max(100),contact:z.string().trim().regex(/^\+?[0-9]{10,15}$/,'Enter a valid 10–15 digit contact number'),
  email:z.string().trim().email().optional().or(z.literal('')),address:z.string().trim().max(500).default(''),city:z.string().trim().max(100).default(''),
  propertyType:z.string().trim().max(60).default(''),budgetMin:z.coerce.number().min(0).optional(),budgetMax:z.coerce.number().min(0).optional(),
  preferredLocation:z.string().trim().max(200).default(''),purchasePurpose:z.string().trim().max(30).default(''),purchaseTimeline:z.string().trim().max(40).default(''),
  remark:z.string().trim().min(1,'Enquiry details are required').max(1000)
}).refine(value=>value.budgetMin===undefined||value.budgetMax===undefined||value.budgetMax>=value.budgetMin,{message:'Maximum budget cannot be lower than minimum budget'});
export const digitalLeadInput=z.object({
  name:z.string().trim().min(2).max(100),phone:z.string().trim().min(10).max(20),alternatePhone:z.string().trim().max(20).optional(),email:z.string().trim().email().optional(),city:z.string().trim().max(100).default(''),
  platform:leadSource.default('WEBSITE'),campaignId:z.coerce.number().int().positive().optional(),campaignName:z.string().trim().max(180).default(''),adName:z.string().trim().max(180).default(''),formName:z.string().trim().max(180).default(''),externalLeadId:z.string().trim().max(180).optional(),
  landingPageUrl:z.string().trim().max(600).default(''),utmSource:z.string().trim().max(180).default(''),utmMedium:z.string().trim().max(180).default(''),utmCampaign:z.string().trim().max(180).default(''),utmContent:z.string().trim().max(180).default(''),
  propertyType:z.string().trim().max(60).optional(),budgetMin:z.coerce.number().min(0).optional(),budgetMax:z.coerce.number().min(0).optional(),preferredLocation:z.string().trim().max(200).optional(),purchasePurpose:z.string().trim().max(30).optional(),purchaseTimeline:z.string().trim().max(40).optional(),message:z.string().trim().max(1500).default(''),metaLeadId:z.string().trim().max(180).optional(),whatsappNumber:z.string().trim().max(20).optional(),channelPartnerId:z.coerce.number().int().positive().optional()
});
export const followupInput = z.object({ scheduledAt: z.string().datetime(), remark: z.string().trim().min(1,'A reminder remark is required').max(1000) })
  .refine(v => new Date(v.scheduledAt).getTime() >= Date.now() - 60000, { message: 'Follow-up time must be in the future' });
export const directFollowupInput = followupInput.and(z.object({
  leadId: z.coerce.number().int().positive().nullable().optional(),
  name: z.string().trim().max(100).default(''),
  contact: z.string().trim().max(20).default(''),
  leadType: leadType.default('WARM')
}));
export const importRow = z.object({name:z.string().trim().min(2).max(100),address:z.string().trim().max(500).default(''),contact:z.string().trim().regex(/^\+?[0-9]{10,15}$/),referenceName:z.string().trim().max(150).default(''),leadType:leadType.optional(),leadSource:leadSource.optional(),workflowStatus:z.literal('NEW').optional(),enquiryDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),enquiryTime:z.string().regex(/^\d{2}:\d{2}$/).optional(),remark:z.string().trim().max(1000).default('')});
export const cleanContact = (value: string) => { const digits=value.replace(/\D/g,''); if(digits.length===12&&digits.startsWith('91'))return digits.slice(2); if(digits.length===11&&digits.startsWith('0'))return digits.slice(1); return digits; };
export function businessDay(now = new Date()) { const local = new Date(now.getTime() + 330 * 60000); const date = local.toISOString().slice(0, 10); const [y,m,d] = date.split('-').map(Number); const start = new Date(Date.UTC(y,m-1,d)-330*60000); return { date, start, end: new Date(start.getTime()+86400000) }; }
export const roleLabel = (role:string) => ({ADMIN:'Administrator',MANAGER:'Manager',GRE_EXECUTIVE:'GRE Executive',SALES_EXECUTIVE:'Sales Executive'} as Record<string,string>)[role] || role;
/** Audit helper kept for the existing call sites; the actor comes from the request context (see services/audit.ts). */
export async function audit(db:Db,_userId:number,action:string,entityType:string,entityId:number,metadata:unknown={}){await recordAudit(db,action,entityType,entityId,metadata);}

/**
 * Automatic lead assignment.
 *  1. Project assignment rules (project_sales_assignments, highest priority first).
 *  2. Otherwise the executive with the fewest open leads (walk-ins prefer GRE).
 * Only active staff who are accepting new leads (users.accepting_leads) and who
 * can work the lead's project (no user_project_access rows, or a row for it)
 * are eligible. Falls back to an administrator/manager so a lead is never lost.
 */
export async function selectLeadAssignee(db:Db,projectId?:number|null,source?:string){
  const projectOk=`(NOT EXISTS (SELECT 1 FROM user_project_access a WHERE a.user_id=u.id) OR $1::bigint IS NULL OR EXISTS (SELECT 1 FROM user_project_access a WHERE a.user_id=u.id AND a.project_id=$1::bigint))`;
  if(projectId){
    const mapped=(await db.query<any>(`SELECT u.id FROM project_sales_assignments psa JOIN users u ON u.id=psa.user_id AND u.active=TRUE AND u.accepting_leads=TRUE
      LEFT JOIN leads l ON l.assigned_to=u.id AND l.archived_at IS NULL AND l.workflow_status NOT IN ('WON','LOST')
      WHERE psa.project_id=$1 AND ${projectOk} GROUP BY u.id,psa.priority ORDER BY psa.priority DESC,COUNT(l.id),u.id LIMIT 1`,[projectId])).rows[0];
    if(mapped)return Number(mapped.id);
  }
  const preferred=source==='WALK_IN'?"('GRE_EXECUTIVE','SALES_EXECUTIVE')":"('SALES_EXECUTIVE','GRE_EXECUTIVE')";
  const executive=(await db.query<any>(`SELECT u.id FROM users u LEFT JOIN leads l ON l.assigned_to=u.id AND l.archived_at IS NULL AND l.workflow_status NOT IN ('WON','LOST')
    WHERE u.active=TRUE AND u.accepting_leads=TRUE AND u.role IN ${preferred} AND ${projectOk} GROUP BY u.id ORDER BY COUNT(l.id),MIN(u.created_at),u.id LIMIT 1`,[projectId||null])).rows[0];
  if(executive)return Number(executive.id);
  const fallback=(await db.query<any>("SELECT id FROM users WHERE active=TRUE AND role IN ('ADMIN','MANAGER') ORDER BY accepting_leads DESC,CASE role WHEN 'ADMIN' THEN 1 ELSE 2 END,id LIMIT 1")).rows[0]
    ||(await db.query<any>('SELECT id FROM users WHERE active=TRUE ORDER BY id LIMIT 1')).rows[0];
  if(!fallback)throw Object.assign(new Error('No active CRM user is available for lead assignment'),{status:503});
  return Number(fallback.id);
}

/** Resolves a project name (as stored on leads.project_name) to its id. */
export async function projectIdByName(db:Db,name?:string|null){if(!name)return null;const row=(await db.query<any>('SELECT id FROM realestate_projects WHERE LOWER(name)=LOWER($1) LIMIT 1',[name])).rows[0];return row?Number(row.id):null;}

export async function responseSlaDueAt(db:Db){
  const row=(await db.query<{value:string}>("SELECT value FROM settings WHERE key='lead_response_sla_minutes'")).rows[0];
  return new Date(Date.now()+Math.max(5,Number(row?.value||30))*60000);
}

export function simplePdf(lines:string[]){
  const escape=(value:string)=>value.replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)').replace(/[^\x20-\x7E]/g,' ');
  const content=['BT','/F1 12 Tf','50 790 Td',...lines.flatMap((line,index)=>index?[`0 -22 Td`,`(${escape(line)}) Tj`]:[`(${escape(line)}) Tj`]),'ET'].join('\n');
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let pdf='%PDF-1.4\n';const offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`;}
  const xref=Buffer.byteLength(pdf);pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n ').join('\n')}\ntrailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

export async function addFollowup(db:Db,leadId:number,assignedTo:number,createdBy:number,scheduledAt:string,remark:string){const item=(await db.query<any>('INSERT INTO followups(lead_id,assigned_to,scheduled_at,remark,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *',[leadId,assignedTo,scheduledAt,remark,createdBy])).rows[0];await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_SCHEDULED',$3,$4)",[leadId,createdBy,remark||'Follow-up scheduled',{scheduledAt,assignedTo}]);return item;}

export function stageLabel(value:string){return labelCache[value]||({NEW:'New Lead',CONTACTED:'Contacted',QUALIFIED:'Qualified',FOLLOW_UP:'Follow-up',SITE_VISIT:'Site Visit',SITE_VISIT_COMPLETED:'Visit Completed',OFFICE_VISIT:'Office Visit',NEGOTIATION:'Negotiation',BOOKING_PENDING:'Booking Pending',WON:'Closed Won',LOST:'Closed Lost'} as Record<string,string>)[value]||value;}

export type SiteVisitSync={projectId?:number|null;plotId?:number|null;status?:'SCHEDULED'|'CONFIRMED'|'COMPLETED'|'CANCELLED'|'NO_SHOW'|'RESCHEDULED';feedback?:string;customerInterest?:'HIGH'|'MEDIUM'|'LOW'|'NONE'|null;nextAction?:string};
export async function finishSiteVisitForStage(db:Db,leadId:number,nextStage:string){await db.query("UPDATE site_visits SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=(SELECT id FROM site_visits WHERE lead_id=$2 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED') ORDER BY updated_at DESC,id DESC LIMIT 1)",[nextStage==='SITE_VISIT_COMPLETED'?'COMPLETED':'CANCELLED',leadId]);}
export async function syncSiteVisit(db:Db,leadId:number,createdBy:number,scheduledAt:string,notes:string,details:SiteVisitSync={}){const current=(await db.query<any>("SELECT * FROM site_visits WHERE lead_id=$1 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED') ORDER BY updated_at DESC,id DESC LIMIT 1",[leadId])).rows[0];let projectId=details.projectId;if(projectId===undefined){const lead=(await db.query<any>('SELECT project_name FROM leads WHERE id=$1',[leadId])).rows[0];projectId=lead?.project_name?(await db.query<any>('SELECT id FROM realestate_projects WHERE LOWER(name)=LOWER($1) LIMIT 1',[lead.project_name])).rows[0]?.id||null:null;}if(current)return(await db.query<any>('UPDATE site_visits SET scheduled_at=$1,notes=$2,project_id=COALESCE($3,project_id),plot_id=COALESCE($4,plot_id),status=COALESCE($5,status),feedback=COALESCE($6,feedback),customer_interest=COALESCE($7,customer_interest),next_action=COALESCE($8,next_action),updated_at=CURRENT_TIMESTAMP WHERE id=$9 RETURNING *',[scheduledAt,notes,projectId,details.plotId,details.status,details.feedback,details.customerInterest,details.nextAction,current.id])).rows[0];return(await db.query<any>('INSERT INTO site_visits(lead_id,project_id,plot_id,scheduled_at,status,notes,feedback,customer_interest,next_action,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',[leadId,projectId||null,details.plotId||null,scheduledAt,details.status||'SCHEDULED',notes,details.feedback||'',details.customerInterest||null,details.nextAction||'',createdBy])).rows[0];}
export async function upsertPipelineReminder(db:Db,leadId:number,assignedTo:number,createdBy:number,kind:'FOLLOW_UP'|'SITE_VISIT'|'OFFICE_VISIT',scheduledAt:string,remark:string,siteVisit:SiteVisitSync={}){const pending=(await db.query<any>("SELECT id,scheduled_at FROM followups WHERE lead_id=$1 AND kind=$2 AND status='PENDING' ORDER BY created_at DESC LIMIT 1",[leadId,kind])).rows[0];if(pending){await db.query('UPDATE followups SET scheduled_at=$1,remark=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$3',[scheduledAt,remark,pending.id]);await db.query('DELETE FROM notifications WHERE followup_id=$1',[pending.id]);await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_RESCHEDULED',$3,$4)",[leadId,createdBy,remark,{scheduledAt,kind,previousScheduledAt:pending.scheduled_at}]);if(kind==='SITE_VISIT')await syncSiteVisit(db,leadId,createdBy,scheduledAt,remark,siteVisit);return pending;}const item=(await db.query<any>('INSERT INTO followups(lead_id,assigned_to,scheduled_at,remark,created_by,kind) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',[leadId,assignedTo,scheduledAt,remark,createdBy,kind])).rows[0];await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'FOLLOWUP_SCHEDULED',$3,$4)",[leadId,createdBy,remark,{scheduledAt,assignedTo,kind}]);if(kind==='SITE_VISIT')await syncSiteVisit(db,leadId,createdBy,scheduledAt,remark,siteVisit);return item;}
