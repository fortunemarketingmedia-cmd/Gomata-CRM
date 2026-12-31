import type { Express } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { seesAllLeads, leadProjectScope, accessibleLead, accessiblePlot, projectAccessFor } from '../security/scope.js';
import { audit } from '../services/crm.js';
import { applyStageChange, cancelPendingReminders } from '../services/workflow.js';

const ACTIVE = ['SCHEDULED', 'CONFIRMED', 'RESCHEDULED'];

/**
 * Site visits follow the lead's pipeline stage:
 *  - scheduling a visit moves any open lead to Site Visit (closed leads must
 *    be reopened first) and keeps one pending visit reminder;
 *  - confirming only marks the visit;
 *  - rescheduling moves the visit, its reminder and the lead's visit time;
 *  - completing moves a lead that is at Site Visit to Visit Done (a lead
 *    already further on is not moved back);
 *  - cancelling or a no-show needs a reason and puts a lead at Site Visit
 *    back to Follow-up with a follow-up reminder (default: in 24 hours).
 * Completed, cancelled and no-show visits are closed: only their feedback
 * can still be added.
 */
export function registerSiteVisitRoutes(app: Express, db: Db) {
  const visitInput=z.object({leadId:z.coerce.number().int().positive(),projectId:z.coerce.number().int().positive().nullable().optional(),plotId:z.coerce.number().int().positive().nullable().optional(),scheduledAt:z.string().datetime(),notes:z.string().trim().max(1200).default(''),status:z.string().optional()});
  const visitPatch=z.object({projectId:z.coerce.number().int().positive().nullable().optional(),plotId:z.coerce.number().int().positive().nullable().optional(),scheduledAt:z.string().datetime().optional(),status:z.enum(['SCHEDULED','CONFIRMED','COMPLETED','CANCELLED','NO_SHOW','RESCHEDULED']).optional(),notes:z.string().trim().max(1200).optional(),feedback:z.string().trim().max(1200).optional(),customerInterest:z.enum(['HIGH','MEDIUM','LOW','NONE']).nullable().optional(),nextAction:z.string().trim().max(500).optional(),reason:z.string().trim().max(500).optional(),nextFollowupAt:z.string().datetime().optional()});

  app.get('/api/site-visits',asyncRoute(async(req,res)=>{const values:unknown[]=[];let where='l.archived_at IS NULL';const status=String(req.query.status||'');if(['SCHEDULED','CONFIRMED','COMPLETED','CANCELLED','NO_SHOW','RESCHEDULED'].includes(status)){values.push(status);where+=` AND sv.status=$${values.length}`;}if(!seesAllLeads(req.user!)){values.push(req.user!.id);where+=` AND l.assigned_to=$${values.length}`;}
    where+=leadProjectScope(req.user!);const visits=(await db.query(`SELECT sv.*,l.name lead_name,l.contact,l.serial_no,l.workflow_status,u.name assigned_name,COALESCE(p.name,l.project_name) project_name,pl.plot_number FROM site_visits sv JOIN leads l ON l.id=sv.lead_id JOIN users u ON u.id=l.assigned_to LEFT JOIN realestate_projects p ON p.id=sv.project_id LEFT JOIN plots pl ON pl.id=sv.plot_id WHERE ${where} ORDER BY sv.scheduled_at DESC`,values)).rows;res.json({visits});}));

  app.post('/api/site-visits',asyncRoute(async(req,res)=>{const parsed=visitInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    const visit=await transaction(db,async client=>{const all=seesAllLeads(req.user!);const lead=(await client.query<any>(`SELECT * FROM leads WHERE id=$1 AND archived_at IS NULL${all?'':' AND assigned_to=$2'} FOR UPDATE`,all?[d.leadId]:[d.leadId,req.user!.id])).rows[0];if(!lead)throw new HttpError(404,'Lead not found');
      await accessibleLead(client,req.user!,d.leadId);if(d.plotId)await accessiblePlot(client,req.user!,d.plotId);const allowed=await projectAccessFor(client,req.user!);if(d.projectId&&allowed&&!allowed.includes(d.projectId))throw new HttpError(403,'Project access denied');let projectName:string|undefined;if(d.projectId){const project=(await client.query<any>('SELECT name FROM realestate_projects WHERE id=$1',[d.projectId])).rows[0];if(!project)throw new HttpError(400,'Select a valid project');projectName=project.name;}
      if(d.plotId&&!(await client.query('SELECT 1 FROM plots WHERE id=$1 AND ($2::bigint IS NULL OR project_id=$2)',[d.plotId,d.projectId||null])).rows[0])throw new HttpError(400,'That plot does not belong to the selected project');
      // Booking a visit is itself proof of contact, so any open lead may go straight to Site Visit; closed leads must be reopened first.
      if(lead.workflow_status==='WON'||lead.workflow_status==='LOST')throw new HttpError(409,'Reopen this lead from the Sales Pipeline before scheduling a visit');
      const remark=d.notes||'Site visit scheduled';
      await applyStageChange(client,req.user!.id,Number(lead.id),{to:'SITE_VISIT',remark,scheduledAt:d.scheduledAt,projectName,siteVisit:{projectId:d.projectId||undefined,plotId:d.plotId||null,status:lead.workflow_status==='SITE_VISIT'?'RESCHEDULED':'SCHEDULED'},system:true});
      const item=(await client.query<any>(`SELECT * FROM site_visits WHERE lead_id=$1 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED') ORDER BY updated_at DESC,id DESC LIMIT 1`,[lead.id])).rows[0];
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'SITE_VISIT_UPDATED',$3,$4)",[lead.id,req.user!.id,lead.workflow_status==='SITE_VISIT'?'Site visit rescheduled':'Site visit scheduled',{visitId:item.id,scheduledAt:d.scheduledAt}]);
      await audit(client,req.user!.id,'SITE_VISIT_SCHEDULED','SITE_VISIT',item.id,{leadId:lead.id,scheduledAt:d.scheduledAt});return item;});
    res.status(201).json({visit});}));

  app.patch('/api/site-visits/:id',asyncRoute(async(req,res)=>{const parsed=visitPatch.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    const visit=await transaction(db,async client=>{const all=seesAllLeads(req.user!);const current=(await client.query<any>(`SELECT sv.*,l.assigned_to,l.workflow_status,l.archived_at FROM site_visits sv JOIN leads l ON l.id=sv.lead_id WHERE sv.id=$1${all?'':' AND l.assigned_to=$2'} FOR UPDATE OF sv`,all?[req.params.id]:[req.params.id,req.user!.id])).rows[0];if(!current||current.archived_at)throw new HttpError(404,'Site visit not found');
      await accessibleLead(client,req.user!,current.lead_id);if(d.plotId)await accessiblePlot(client,req.user!,d.plotId);const allowed=await projectAccessFor(client,req.user!);if(d.projectId&&allowed&&!allowed.includes(d.projectId))throw new HttpError(403,'Project access denied');const open=ACTIVE.includes(current.status);const nextStatus=d.status&&d.status!==current.status?d.status:null;
      // The visit form sends the current time back unchanged; only a real change counts as a reschedule.
      const moved=d.scheduledAt&&new Date(d.scheduledAt).getTime()!==new Date(current.scheduled_at).getTime()?d.scheduledAt:null;
      if(!open&&(nextStatus||moved))throw new HttpError(409,`This visit is already ${String(current.status).toLowerCase().replace('_',' ')}; schedule a new visit instead`);
      if(moved&&new Date(moved).getTime()<Date.now()-60000)throw new HttpError(400,'Scheduled date and time must be in the future');
      if((nextStatus==='CANCELLED'||nextStatus==='NO_SHOW')&&!(d.reason||d.feedback||d.notes))throw new HttpError(400,nextStatus==='CANCELLED'?'Give a reason for cancelling the visit':'Add a note about the no-show');
      const status=nextStatus==='RESCHEDULED'||(moved&&!nextStatus)?'RESCHEDULED':nextStatus||current.status;
      const item=(await client.query<any>('UPDATE site_visits SET scheduled_at=COALESCE($1,scheduled_at),status=$2,notes=COALESCE($3,notes),feedback=COALESCE($4,feedback),customer_interest=COALESCE($5,customer_interest),next_action=COALESCE($6,next_action),project_id=COALESCE($7,project_id),plot_id=COALESCE($8,plot_id),updated_at=CURRENT_TIMESTAMP WHERE id=$9 RETURNING *',[moved,status,d.notes,d.feedback,d.customerInterest,d.nextAction,d.projectId,d.plotId,current.id])).rows[0];
      const leadId=Number(item.lead_id);
      if(moved){await client.query('UPDATE leads SET site_visit_at=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2',[moved,leadId]);const reminders=(await client.query<any>("UPDATE followups SET scheduled_at=$1,remark=COALESCE($2,remark),updated_at=CURRENT_TIMESTAMP WHERE lead_id=$3 AND kind='SITE_VISIT' AND status='PENDING' RETURNING id",[moved,d.notes||null,leadId])).rows;if(reminders.length)await client.query('DELETE FROM notifications WHERE followup_id=ANY($1::bigint[]) AND is_read=FALSE',[reminders.map(r=>r.id)]);}
      if(nextStatus==='COMPLETED'){
        await client.query("UPDATE followups SET status='COMPLETED',completed_at=CURRENT_TIMESTAMP,completion_remark=COALESCE(NULLIF($1,''),'Site visit completed'),updated_at=CURRENT_TIMESTAMP WHERE lead_id=$2 AND kind='SITE_VISIT' AND status='PENDING'",[d.feedback||item.feedback,leadId]);
        await client.query("UPDATE notifications SET is_read=TRUE WHERE followup_id IN (SELECT id FROM followups WHERE lead_id=$1 AND kind='SITE_VISIT')",[leadId]);
        if(current.workflow_status==='SITE_VISIT')await applyStageChange(client,req.user!.id,leadId,{to:'SITE_VISIT_COMPLETED',remark:d.feedback||'Site visit completed',system:true});
      }else if(nextStatus==='CANCELLED'||nextStatus==='NO_SHOW'){
        const why=d.reason||d.feedback||d.notes||'';
        await cancelPendingReminders(client,leadId,'SITE_VISIT');
        if(current.workflow_status==='SITE_VISIT'){const followupAt=d.nextFollowupAt&&new Date(d.nextFollowupAt).getTime()>Date.now()?d.nextFollowupAt:new Date(Date.now()+86400000).toISOString();await applyStageChange(client,req.user!.id,leadId,{to:'FOLLOW_UP',remark:`Site visit ${nextStatus==='NO_SHOW'?'no-show':'cancelled'}: ${why}`,scheduledAt:followupAt,system:true});}
      }
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'SITE_VISIT_UPDATED',$3,$4)",[leadId,req.user!.id,`Site visit ${nextStatus?`marked ${nextStatus.toLowerCase().replace('_',' ')}`:moved?'rescheduled':'updated'}${d.reason?` — ${d.reason}`:''}`,{visitId:item.id,scheduledAt:item.scheduled_at,status:item.status,feedback:d.feedback,customerInterest:d.customerInterest}]);
      await audit(client,req.user!.id,'SITE_VISIT_UPDATED','SITE_VISIT',item.id,{leadId,from:current.status,to:item.status,scheduledAt:moved,reason:d.reason});
      return item;});
    res.json({visit});}));
}
