import type { Express } from 'express';
import { z } from 'zod';
import { patchOf } from '../validation.js';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { asyncRoute, badRequest, HttpError } from '../http.js';
import { can, isManager } from '../security/permissions.js';
import { audit, businessDay, simplePdf } from '../services/crm.js';
import { accessibleBooking, accessibleLead, accessiblePlot, projectAccessFor, projectClause, seesAllBookings, seesAllLeads } from '../security/scope.js';
import { recordAudit } from '../services/audit.js';
import { parseUpload, sendDocument } from '../services/documents.js';
import { expireHolds, refreshPlotStatus } from '../services/inventory-state.js';
import { bookingEvent, bookingTotals, cancelCommissions, commissionEligibility, commissionEvent, generateCommission, paise, recheckCommissions, rupees, syncBookingStatus, totalsForClient } from '../services/finance.js';
import { applyStageChange, notifyManagers, notifyOnce } from '../services/workflow.js';

export function registerInventoryRoutes(app: Express, db: Db) {
  // Real-estate projects, plot inventory, closed-lead onboarding and collections.
  const projectInput=z.object({name:z.string().trim().min(2).max(180),location:z.string().trim().max(300).default(''),description:z.string().trim().max(1500).default(''),active:z.boolean().default(true),assignmentUserIds:z.array(z.coerce.number().int().positive()).default([])});
  const plotInput=z.object({projectId:z.coerce.number().int().positive(),plotNumber:z.string().trim().min(1).max(80),phase:z.string().trim().max(80).default(''),tower:z.string().trim().max(80).default(''),wing:z.string().trim().max(80).default(''),floor:z.string().trim().max(80).default(''),area:z.coerce.number().positive(),areaUnit:z.enum(['SQ_FT','SQ_M','SQ_YD','ACRE']).default('SQ_FT'),facing:z.string().trim().max(40).default(''),basePrice:z.coerce.number().min(0),minimumToken:z.coerce.number().min(0).default(0),maxInvestors:z.coerce.number().int().min(1).max(100).default(1),status:z.enum(['AVAILABLE','PARTIAL','RESERVED','SOLD','BLOCKED']).default('AVAILABLE'),notes:z.string().trim().max(1500).default('')});
  app.get('/api/inventory/projects',asyncRoute(async(req,res)=>{const values:unknown[]=[];const scope=projectClause(await projectAccessFor(db,req.user!),'p.id',values);const projects=(await db.query(`SELECT p.*,COUNT(DISTINCT pl.id)::int plot_count,COUNT(DISTINCT pl.id) FILTER(WHERE pl.status='AVAILABLE')::int available_count,COALESCE((SELECT array_agg(psa.user_id ORDER BY psa.priority DESC,psa.user_id) FROM project_sales_assignments psa WHERE psa.project_id=p.id),'{}') assigned_user_ids FROM realestate_projects p LEFT JOIN plots pl ON pl.project_id=p.id WHERE TRUE${scope} GROUP BY p.id ORDER BY p.active DESC,p.name`,values)).rows;res.json({projects});}));
  app.post('/api/inventory/projects',asyncRoute(async(req,res)=>{if(!isManager(req.user!.role))return res.status(403).json({error:'Only administrators and managers can create projects'});const parsed=projectInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;const item=await transaction(db,async client=>{const project=(await client.query<any>('INSERT INTO realestate_projects(name,location,description,active,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *',[d.name,d.location,d.description,d.active,req.user!.id])).rows[0];for(const [index,userId] of d.assignmentUserIds.entries())await client.query('INSERT INTO project_sales_assignments(project_id,user_id,priority) VALUES ($1,$2,$3)',[project.id,userId,d.assignmentUserIds.length-index]);await recordAudit(client,'PROJECT_CREATED','PROJECT',Number(project.id),{name:d.name,active:d.active,assignmentUserIds:d.assignmentUserIds});return project;});res.status(201).json({project:item});}));
  app.patch('/api/inventory/projects/:id',asyncRoute(async(req,res)=>{if(!isManager(req.user!.role))return res.status(403).json({error:'Only administrators and managers can edit projects'});const parsed=patchOf(projectInput).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;const item=await transaction(db,async client=>{const project=(await client.query<any>('UPDATE realestate_projects SET name=COALESCE($1,name),location=COALESCE($2,location),description=COALESCE($3,description),active=COALESCE($4,active),updated_at=CURRENT_TIMESTAMP WHERE id=$5 RETURNING *',[d.name,d.location,d.description,d.active,req.params.id])).rows[0];if(project&&d.assignmentUserIds){await client.query('DELETE FROM project_sales_assignments WHERE project_id=$1',[req.params.id]);for(const [index,userId] of d.assignmentUserIds.entries())await client.query('INSERT INTO project_sales_assignments(project_id,user_id,priority) VALUES ($1,$2,$3)',[req.params.id,userId,d.assignmentUserIds.length-index]);}return project;});if(!item)return res.status(404).json({error:'Project not found'});await recordAudit(db,'PROJECT_UPDATED','PROJECT',Number(item.id),d);res.json({project:item});}));
  const plotStatusInput=(status?:string)=>status==='BLOCKED'||status==='SOLD'?status:null;

  app.get('/api/inventory/plots',asyncRoute(async(req,res)=>{await expireHolds(db);const values:any[]=[];let filter=' WHERE TRUE';const projectId=Number(req.query.projectId||0);if(projectId){values.push(projectId);filter+=` AND pl.project_id=$${values.length}`;}const status=String(req.query.status||'');if(['AVAILABLE','PARTIAL','RESERVED','SOLD','BLOCKED'].includes(status)){values.push(status);filter+=` AND pl.status=$${values.length}`;}filter+=projectClause(await projectAccessFor(db,req.user!),'pl.project_id',values);
    const plots=(await db.query(`SELECT pl.*,p.name project_name,COUNT(b.id) FILTER(WHERE b.status<>'CANCELLED')::int investor_count,COALESCE(SUM(b.ownership_percent) FILTER(WHERE b.status<>'CANCELLED'),0)::numeric allocated_percent,COALESCE(SUM(b.quoted_price) FILTER(WHERE b.status<>'CANCELLED'),0)::numeric allocated_value,h.held_until,h.lead_id held_for_lead_id,hl.name held_for_name FROM plots pl JOIN realestate_projects p ON p.id=pl.project_id LEFT JOIN plot_bookings b ON b.plot_id=pl.id LEFT JOIN plot_holds h ON h.plot_id=pl.id AND h.status='ACTIVE' AND h.held_until>CURRENT_TIMESTAMP LEFT JOIN leads hl ON hl.id=h.lead_id${filter} GROUP BY pl.id,p.name,h.held_until,h.lead_id,hl.name ORDER BY p.name,pl.phase,pl.tower,pl.floor,pl.plot_number`,values)).rows;res.json({plots:isManager(req.user!.role)?plots:plots.map(p=>({...p,allocated_value:undefined,held_for_name:undefined,held_for_lead_id:undefined}))});}));

  app.post('/api/inventory/plots',asyncRoute(async(req,res)=>{const parsed=plotInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    const item=await transaction(db,async client=>{if(!(await client.query('SELECT 1 FROM realestate_projects WHERE id=$1',[d.projectId])).rows[0])throw new HttpError(400,'Select a valid project');const plot=(await client.query<any>("INSERT INTO plots(project_id,plot_number,phase,tower,wing,floor,area,area_unit,facing,base_price,minimum_token,max_investors,status,status_override,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13,'AVAILABLE'),$13,$14) RETURNING *",[d.projectId,d.plotNumber,d.phase,d.tower,d.wing,d.floor,d.area,d.areaUnit,d.facing,d.basePrice,d.minimumToken,d.maxInvestors,plotStatusInput(d.status),d.notes])).rows[0];await recordAudit(client,'PLOT_CREATED','PLOT',Number(plot.id),{projectId:d.projectId,plotNumber:d.plotNumber,basePrice:d.basePrice,status:plot.status});return plot;});
    res.status(201).json({plot:item});}));

  /**
   * Editing a plot. Status is derived from bookings and holds; a manager can
   * only pin a plot as BLOCKED or SOLD (status_override) or clear that pin by
   * choosing any other status.
   */
  app.patch('/api/inventory/plots/:id',asyncRoute(async(req,res)=>{const parsed=patchOf(plotInput).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;await accessiblePlot(db,req.user!,String(req.params.id));
    const item=await transaction(db,async client=>{const before=(await client.query<any>('SELECT * FROM plots WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!before)throw new HttpError(404,'Plot not found');
      if(d.projectId&&Number(d.projectId)!==Number(before.project_id)&&(await client.query("SELECT 1 FROM plot_bookings WHERE plot_id=$1 AND status<>'CANCELLED'",[before.id])).rows[0])throw new HttpError(409,'A plot with active bookings cannot be moved to another project');
      const override=d.status===undefined?before.status_override:plotStatusInput(d.status);
      if(override==='SOLD'&&!(await client.query("SELECT 1 FROM plot_bookings WHERE plot_id=$1 AND status<>'CANCELLED'",[before.id])).rows[0]&&before.status_override!=='SOLD')throw new HttpError(409,'A plot can be marked sold only when it has a booking');
      await client.query('UPDATE plots SET project_id=COALESCE($1,project_id),plot_number=COALESCE($2,plot_number),phase=COALESCE($3,phase),tower=COALESCE($4,tower),wing=COALESCE($5,wing),floor=COALESCE($6,floor),area=COALESCE($7,area),area_unit=COALESCE($8,area_unit),facing=COALESCE($9,facing),base_price=COALESCE($10,base_price),minimum_token=COALESCE($11,minimum_token),max_investors=COALESCE($12,max_investors),status_override=$13,notes=COALESCE($14,notes),updated_at=CURRENT_TIMESTAMP WHERE id=$15',[d.projectId,d.plotNumber,d.phase,d.tower,d.wing,d.floor,d.area,d.areaUnit,d.facing,d.basePrice,d.minimumToken,d.maxInvestors,override,d.notes,req.params.id]);
      await refreshPlotStatus(client,Number(before.id));const after=(await client.query<any>('SELECT * FROM plots WHERE id=$1',[before.id])).rows[0];
      await recordAudit(client,'PLOT_UPDATED','PLOT',Number(before.id),{changes:d,before:{status:before.status,status_override:before.status_override,base_price:before.base_price,max_investors:before.max_investors},after:{status:after.status,status_override:after.status_override}});return after;});
    res.json({plot:item});}));

  /**
   * Temporary hold. One active hold per plot (unique index); a fully
   * allocated or pinned plot cannot be held. Hours default to and are capped
   * by the hold_default_hours / hold_max_hours settings.
   */
  app.post('/api/inventory/plots/:id/hold',asyncRoute(async(req,res)=>{const settings=Object.fromEntries((await db.query<{key:string;value:string}>("SELECT key,value FROM settings WHERE key IN ('hold_default_hours','hold_max_hours')")).rows.map(r=>[r.key,Number(r.value)]));const maxHours=Math.min(720,settings.hold_max_hours||720);
    const parsed=z.object({leadId:z.coerce.number().int().positive().nullable().optional(),hours:z.coerce.number().min(1).max(maxHours,`A hold can last at most ${maxHours} hours`).optional(),reason:z.string().trim().max(500).default('')}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;const hours=d.hours||settings.hold_default_hours||48;
    await accessiblePlot(db,req.user!,String(req.params.id));let lead:any=null;if(d.leadId){lead=await accessibleLead(db,req.user!,d.leadId,'l.id,l.name,l.workflow_status');if(lead.workflow_status==='LOST')return res.status(409).json({error:'Reopen the lead before holding a plot for it'});}
    const hold=await transaction(db,async client=>{await expireHolds(client);const plot=(await client.query<any>('SELECT * FROM plots WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];await refreshPlotStatus(client,Number(plot.id));const status=(await client.query<any>('SELECT status FROM plots WHERE id=$1',[plot.id])).rows[0].status;
      if(plot.status_override)throw new HttpError(409,`This unit is marked ${plot.status_override.toLowerCase()} and cannot be held`);if(status==='SOLD'||status==='RESERVED')throw new HttpError(409,'This unit is already fully allocated');
      const existing=(await client.query<any>("SELECT h.*,l.name lead_name FROM plot_holds h LEFT JOIN leads l ON l.id=h.lead_id WHERE h.plot_id=$1 AND h.status='ACTIVE'",[plot.id])).rows[0];if(existing)throw new HttpError(409,`This unit is already held${isManager(req.user!.role)&&existing.lead_name?` for ${existing.lead_name}`:''} until ${new Date(existing.held_until).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})}. Release that hold first.`);
      const item=(await client.query<any>('INSERT INTO plot_holds(plot_id,lead_id,held_until,reason,created_by) VALUES ($1,$2,CURRENT_TIMESTAMP+($3::numeric*INTERVAL \'1 hour\'),$4,$5) RETURNING *',[plot.id,d.leadId||null,hours,d.reason,req.user!.id])).rows[0];
      await refreshPlotStatus(client,Number(plot.id));
      if(lead)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DETAILS_UPDATED',$3,$4)",[lead.id,req.user!.id,`Plot ${plot.plot_number} held for ${hours} hours${d.reason?` — ${d.reason}`:''}`,{holdId:item.id,plotId:plot.id,heldUntil:item.held_until}]);
      await recordAudit(client,'PLOT_HELD','PLOT',Number(plot.id),{holdId:item.id,leadId:d.leadId||null,hours,reason:d.reason});return item;});
    res.status(201).json({hold});}));

  app.delete('/api/inventory/plots/:id/hold',asyncRoute(async(req,res)=>{await accessiblePlot(db,req.user!,String(req.params.id));const reason=String(req.body?.reason||req.query.reason||'').trim().slice(0,500)||'Released manually';
    await transaction(db,async client=>{const hold=(await client.query<any>("SELECT h.*,l.assigned_to FROM plot_holds h LEFT JOIN leads l ON l.id=h.lead_id WHERE h.plot_id=$1 AND h.status='ACTIVE' FOR UPDATE OF h",[req.params.id])).rows[0];if(!hold)throw new HttpError(404,'This unit has no active hold');
      if(!can(req.user!.role,'inventory.manage')&&Number(hold.created_by)!==req.user!.id&&Number(hold.assigned_to)!==req.user!.id)throw new HttpError(403,'Only the person who placed the hold, the lead owner or a manager can release it');
      await client.query("UPDATE plot_holds SET status='RELEASED',released_at=CURRENT_TIMESTAMP,released_by=$2,release_reason=$3 WHERE id=$1",[hold.id,req.user!.id,reason]);await refreshPlotStatus(client,Number(req.params.id));
      if(hold.lead_id)await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'DETAILS_UPDATED',$3,$4)",[hold.lead_id,req.user!.id,`Plot hold released — ${reason}`,{holdId:hold.id,plotId:Number(req.params.id)}]);
      await recordAudit(client,'PLOT_HOLD_RELEASED','PLOT',Number(req.params.id),{holdId:hold.id,reason});});
    res.status(204).end();}));

  app.get('/api/inventory/plots/:id',asyncRoute(async(req,res)=>{await expireHolds(db);await accessiblePlot(db,req.user!,String(req.params.id));const plot=(await db.query<any>(`SELECT pl.*,p.name project_name,p.location project_location,h.id hold_id,h.held_until,h.reason hold_reason,h.lead_id held_for_lead_id,hl.name held_for_name,hu.name held_by_name,h.created_by held_by,COALESCE((SELECT SUM(ownership_percent) FROM plot_bookings WHERE plot_id=pl.id AND status<>'CANCELLED'),0)::numeric allocated_percent,(SELECT COUNT(*) FROM plot_bookings WHERE plot_id=pl.id AND status<>'CANCELLED')::int investor_count FROM plots pl JOIN realestate_projects p ON p.id=pl.project_id LEFT JOIN plot_holds h ON h.plot_id=pl.id AND h.status='ACTIVE' AND h.held_until>CURRENT_TIMESTAMP LEFT JOIN leads hl ON hl.id=h.lead_id LEFT JOIN users hu ON hu.id=h.created_by WHERE pl.id=$1`,[req.params.id])).rows[0];if(!plot)return res.status(404).json({error:'Plot not found'});
    const all=seesAllBookings(req.user!);const bookings=(await db.query<any>(`SELECT b.*,l.serial_no,${netPaidSql('b')} paid_amount FROM plot_bookings b JOIN leads l ON l.id=b.lead_id WHERE b.plot_id=$1${all?'':' AND l.assigned_to=$2'} ORDER BY b.created_at DESC`,all?[req.params.id]:[req.params.id,req.user!.id])).rows;
    const holds=(await db.query<any>('SELECT h.*,l.name lead_name,u.name created_by_name,r.name released_by_name FROM plot_holds h LEFT JOIN leads l ON l.id=h.lead_id JOIN users u ON u.id=h.created_by LEFT JOIN users r ON r.id=h.released_by WHERE h.plot_id=$1 ORDER BY h.created_at DESC LIMIT 20',[req.params.id])).rows;
    res.json({plot:isManager(req.user!.role)||Number(plot.held_by)===req.user!.id?plot:{...plot,held_for_name:undefined,held_for_lead_id:undefined,hold_reason:undefined,held_by_name:undefined},bookings:can(req.user!.role,'bookings.view')?bookings:[],holds:isManager(req.user!.role)?holds:holds.filter(h=>Number(h.created_by)===req.user!.id)});}));

  app.get('/api/inventory/payment-plans',asyncRoute(async(req,res)=>{const projectId=Number(req.query.projectId||0);const values:unknown[]=[projectId];const scope=projectClause(await projectAccessFor(db,req.user!),'pp.project_id',values);const plans=(await db.query<any>(`SELECT pp.*,COALESCE(json_agg(pm ORDER BY pm.sequence) FILTER(WHERE pm.id IS NOT NULL),'[]') milestones FROM payment_plans pp LEFT JOIN payment_plan_milestones pm ON pm.payment_plan_id=pp.id WHERE ($1::bigint=0 OR pp.project_id=$1) AND pp.active=TRUE ${scope} GROUP BY pp.id ORDER BY pp.name`,values)).rows;res.json({plans});}));
  app.post('/api/inventory/payment-plans',asyncRoute(async(req,res)=>{const parsed=z.object({projectId:z.coerce.number().int().positive(),name:z.string().trim().min(2).max(150),description:z.string().trim().max(800).default(''),milestones:z.array(z.object({label:z.string().trim().min(2).max(120),percentage:z.coerce.number().positive().max(100),dueDays:z.coerce.number().int().min(0).max(3650).default(0)})).min(1)}).refine(v=>Math.abs(v.milestones.reduce((sum,m)=>sum+m.percentage,0)-100)<0.01,{message:'Payment plan milestone percentages must total 100'}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const plan=await transaction(db,async client=>{const item=(await client.query<any>('INSERT INTO payment_plans(project_id,name,description,created_by) VALUES ($1,$2,$3,$4) RETURNING *',[parsed.data.projectId,parsed.data.name,parsed.data.description,req.user!.id])).rows[0];for(const [index,m] of parsed.data.milestones.entries())await client.query('INSERT INTO payment_plan_milestones(payment_plan_id,label,percentage,due_days,sequence) VALUES ($1,$2,$3,$4,$5)',[item.id,m.label,m.percentage,m.dueDays,index+1]);await recordAudit(client,'PAYMENT_PLAN_CREATED','PROJECT',parsed.data.projectId,{planId:item.id,name:parsed.data.name,milestones:parsed.data.milestones.length});return item;});res.status(201).json({plan});}));
  app.get('/api/inventory/eligible-leads',asyncRoute(async(req,res)=>{const all=seesAllLeads(req.user!);const leads=(await db.query(`SELECT id,serial_no,name,contact,project_name,channel_partner_id,campaign_id FROM leads WHERE workflow_status='WON' AND archived_at IS NULL${all?'':' AND assigned_to=$1'} ORDER BY name`,all?[]:[req.user!.id])).rows;res.json({leads});}));

  const bookingInput=z.object({leadId:z.coerce.number().int().positive(),quotedPrice:z.coerce.number().positive('Agreement value must be more than zero'),tokenAmount:z.coerce.number().min(0).default(0),tokenMode:z.enum(PAYMENT_MODES).default('OTHER'),tokenReference:z.string().trim().max(120).default(''),ownershipPercent:z.coerce.number().positive().max(100).optional(),bookingDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),notes:z.string().trim().max(1500).default(''),campaignId:z.coerce.number().int().positive().nullable().optional(),channelPartnerId:z.coerce.number().int().positive().nullable().optional(),paymentPlanId:z.coerce.number().int().positive().nullable().optional(),steps:z.array(z.object({key:z.string().trim().min(1).max(40),label:z.string().trim().min(2).max(120),targetAmount:z.coerce.number().min(0).nullable().optional(),dueDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()})).default([])}).refine(v=>Boolean(v.paymentPlanId)||v.steps.length>0,{message:'Choose a payment plan or at least one onboarding step'}).refine(v=>v.tokenAmount<=v.quotedPrice,{message:'Token amount cannot be more than the agreement value'});

  /**
   * Onboards a closed-won lead onto a plot. Plot and lead rows are locked so
   * simultaneous bookings serialise; the allocation trigger is the final
   * guard against over-allocation. A plot held for another customer cannot
   * be booked until the hold is released or expires.
   */
  const createBooking=async(client:Db,actor:import('../auth.js').AuthUser,plotId:number|string,d:z.infer<typeof bookingInput>)=>{
    await accessiblePlot(client,actor,plotId);
    if(d.bookingDate>businessDay().date)throw new HttpError(400,'Booking date cannot be in the future');
      await expireHolds(client);
      const plot=(await client.query<any>('SELECT * FROM plots WHERE id=$1 FOR UPDATE',[plotId])).rows[0];
      if(plot.status_override)throw new HttpError(409,`This unit is marked ${String(plot.status_override).toLowerCase()} and cannot be booked`);
      const all=seesAllLeads(actor);const lead=(await client.query<any>(`SELECT * FROM leads WHERE id=$1 AND archived_at IS NULL${all?'':' AND assigned_to=$2'} FOR UPDATE`,all?[d.leadId]:[d.leadId,actor.id])).rows[0];
      if(!lead||lead.workflow_status!=='WON')throw new HttpError(400,'Only a closed-won lead can be onboarded');
      const hold=(await client.query<any>("SELECT h.*,l.name lead_name FROM plot_holds h LEFT JOIN leads l ON l.id=h.lead_id WHERE h.plot_id=$1 AND h.status='ACTIVE'",[plot.id])).rows[0];
      if(hold&&hold.lead_id&&Number(hold.lead_id)!==Number(lead.id))throw new HttpError(409,`This unit is held for ${hold.lead_name||'another customer'} until ${new Date(hold.held_until).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})}`);
      if((await client.query("SELECT 1 FROM plot_bookings WHERE plot_id=$1 AND lead_id=$2 AND status<>'CANCELLED'",[plot.id,lead.id])).rows[0])throw new HttpError(409,'This customer already has an active booking on this unit');
      const used=(await client.query<any>("SELECT COUNT(*)::int count,COALESCE(SUM(ownership_percent),0)::numeric share FROM plot_bookings WHERE plot_id=$1 AND status<>'CANCELLED'",[plot.id])).rows[0];
      if(used.count>=Number(plot.max_investors))throw new HttpError(409,'All investor slots for this plot are already allocated');
      const remaining=Math.max(0,100-Number(used.share));
      const ownership=d.ownershipPercent??Math.min(remaining,Math.round(100000/Number(plot.max_investors))/1000);
      if(ownership<=0||ownership>remaining+0.0005)throw new HttpError(409,`Only ${remaining.toFixed(3).replace(/\.?0+$/,'')}% ownership of this unit is still available`);
      if(d.paymentPlanId&&!(await client.query('SELECT 1 FROM payment_plans WHERE id=$1 AND project_id=$2 AND active=TRUE',[d.paymentPlanId,plot.project_id])).rows[0])throw new HttpError(400,'Choose a payment plan of this project');
      // Partner attribution follows the lead; a different partner is refused while the lead is locked to its partner.
      let partnerId=lead.channel_partner_id?Number(lead.channel_partner_id):null;
      if(d.channelPartnerId&&Number(d.channelPartnerId)!==partnerId){if(partnerId&&lead.partner_lock_until&&new Date(lead.partner_lock_until)>new Date())throw new HttpError(409,'This customer is attributed to another channel partner');partnerId=Number(d.channelPartnerId);}
      if(partnerId&&!(await client.query("SELECT 1 FROM channel_partners WHERE id=$1 AND status='ACTIVE'",[partnerId])).rows[0])throw new HttpError(409,'The channel partner for this customer is not active, so no commission can be generated. Activate the partner or remove the attribution.');
      const campaignId=d.campaignId||lead.campaign_id||null;
      const item=(await client.query<any>(`INSERT INTO plot_bookings(plot_id,lead_id,customer_name,customer_contact,quoted_price,token_amount,ownership_percent,booking_date,status,notes,created_by,campaign_id,channel_partner_id,payment_plan_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'TOKEN_PENDING',$9,$10,$11,$12,$13) RETURNING *`,[plot.id,lead.id,lead.name,lead.contact,d.quotedPrice,d.tokenAmount,ownership,d.bookingDate,d.notes,actor.id,campaignId,partnerId,d.paymentPlanId||null])).rows[0];
      await bookingEvent(client,Number(item.id),actor.id,'CREATED',{to:'TOKEN_PENDING',amount:d.quotedPrice,data:{plotId:plot.id,leadId:lead.id,ownershipPercent:ownership,tokenAmount:d.tokenAmount,paymentPlanId:d.paymentPlanId||null,channelPartnerId:partnerId}});
      let steps=d.steps;if(d.paymentPlanId){const milestones=(await client.query<any>('SELECT * FROM payment_plan_milestones WHERE payment_plan_id=$1 ORDER BY sequence',[d.paymentPlanId])).rows;if(!milestones.length)throw new HttpError(400,'Payment plan has no milestones');steps=milestones.map((m:any)=>({key:`PLAN_${m.id}`,label:m.label,targetAmount:Math.round(d.quotedPrice*Number(m.percentage))/100,dueDate:new Date(new Date(`${d.bookingDate}T00:00:00Z`).getTime()+Number(m.due_days)*86400000).toISOString().slice(0,10)}));}
      const stepIds:Record<string,number>={};for(const [i,s] of steps.entries()){const step=(await client.query<any>('INSERT INTO booking_steps(booking_id,step_key,label,sequence,target_amount,due_date,status) VALUES ($1,$2,$3,$4,$5,$6,\'PENDING\') RETURNING id',[item.id,s.key,s.label,i+1,s.targetAmount??null,s.dueDate??null])).rows[0];stepIds[s.key]=Number(step.id);}
      if(d.tokenAmount>0){const tokenStep=stepIds.TOKEN||null;const pay=(await client.query<any>("INSERT INTO booking_payments(booking_id,step_id,amount,paid_at,mode,reference,notes,received_by) VALUES ($1,$2,$3,$4,$5,$6,'Booking token amount',$7) RETURNING id",[item.id,tokenStep,d.tokenAmount,d.bookingDate,d.tokenMode,d.tokenReference,actor.id])).rows[0];if(tokenStep)await syncStep(client,tokenStep);await bookingEvent(client,Number(item.id),actor.id,'PAYMENT_RECORDED',{amount:d.tokenAmount,data:{paymentId:pay.id,mode:d.tokenMode,token:true}});}
      await syncBookingStatus(client,Number(item.id),actor.id);
      if(partnerId)await generateCommission(client,Number(item.id),partnerId,d.quotedPrice,actor.id);
      if(hold)await client.query("UPDATE plot_holds SET status='CONVERTED',released_at=CURRENT_TIMESTAMP,released_by=$2,release_reason='Converted to booking' WHERE id=$1",[hold.id,actor.id]);
      await refreshPlotStatus(client,Number(plot.id));
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'BOOKING_CREATED',$3,$4)",[lead.id,actor.id,`Booking created for plot ${plot.plot_number} (${ownership}% share)`,{bookingId:item.id,plotId:plot.id,quotedPrice:d.quotedPrice,paymentPlanId:d.paymentPlanId||null}]);
      await audit(client,actor.id,'PLOT_CLIENT_ONBOARDED','PLOT',Number(plot.id),{bookingId:item.id,leadId:lead.id,quotedPrice:d.quotedPrice,tokenAmount:d.tokenAmount,ownershipPercent:ownership,channelPartnerId:partnerId,paymentPlanId:d.paymentPlanId||null});
      return (await client.query('SELECT * FROM plot_bookings WHERE id=$1',[item.id])).rows[0];
  };
  app.post('/api/inventory/plots/:id/bookings',asyncRoute(async(req,res)=>{
    const parsed=bookingInput.safeParse(req.body);if(!parsed.success)throw new HttpError(400,parsed.error.issues[0].message);const d=parsed.data;
    const booking=await transaction(db,c=>createBooking(c,req.user!,String(req.params.id),d));
    res.status(201).json({booking});
  }));
  app.post('/api/inventory/plots/:id/booking-requests',asyncRoute(async(req,res)=>{
    const parsed=bookingInput.safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,parsed.error.issues[0].message);
    const d=parsed.data;
    if(d.tokenAmount>0)throw new HttpError(400,'Only an administrator may record a token payment');
    const row=await transaction(db,async c=>{
      const p=await accessiblePlot(c,req.user!,String(req.params.id));
      const lead=(await c.query("SELECT id FROM leads WHERE id=$1 AND assigned_to=$2 AND archived_at IS NULL AND workflow_status='WON'",[d.leadId,req.user!.id])).rows[0];
      if(!lead)throw new HttpError(404,'Eligible lead not found');
      const item=(await c.query('INSERT INTO booking_requests(plot_id,lead_id,requested_by,payload) VALUES($1,$2,$3,$4) RETURNING *',[p.id,d.leadId,req.user!.id,JSON.stringify(d)])).rows[0];
      await c.query("INSERT INTO notifications(user_id,title,message,notification_type,action_url) SELECT id,'Booking request pending','A salesperson submitted a booking request','BOOKING_REQUEST','/booking-requests' FROM users WHERE active AND role IN ('ADMIN','SUPER_ADMIN')");
      await recordAudit(c,'BOOKING_REQUESTED','BOOKING_REQUEST',item.id,{plotId:p.id,leadId:d.leadId});
      return item;
    });res.status(201).json({request:row});
  }));
  app.get('/api/inventory/booking-requests',asyncRoute(async(req,res)=>{
    const values:unknown[]=[];
    let where='TRUE';
    if(!isManager(req.user!.role)){values.push(req.user!.id);where+=' AND r.requested_by=$1 AND l.assigned_to=$1';}
    where+=projectClause(await projectAccessFor(db,req.user!),'p.project_id',values);
    const rows=(await db.query(`SELECT r.*,l.name lead_name,p.plot_number,u.name requested_by_name FROM booking_requests r JOIN leads l ON l.id=r.lead_id JOIN plots p ON p.id=r.plot_id JOIN users u ON u.id=r.requested_by WHERE ${where} ORDER BY r.id DESC LIMIT 200`,values)).rows;
    res.json({requests:rows});
  }));
  app.post('/api/inventory/booking-requests/:id/decision',asyncRoute(async(req,res)=>{
    const input=z.object({approve:z.boolean(),reason:z.string().trim().min(1).max(1000)}).safeParse(req.body);
    if(!input.success)throw new HttpError(400,'Provide a decision and reason');
    const row=await transaction(db,async c=>{
      const r=(await c.query('SELECT * FROM booking_requests WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
      if(!r)throw new HttpError(404,'Booking request not found');
      await accessiblePlot(c,req.user!,r.plot_id);
      if(r.status!=='PENDING')throw new HttpError(409,'Request already decided');
      let bookingId=null;
      if(input.data.approve){
        const lead=(await c.query("SELECT id FROM leads WHERE id=$1 AND assigned_to=$2 AND archived_at IS NULL AND workflow_status='WON' FOR UPDATE",[r.lead_id,r.requested_by])).rows[0];
        if(!lead)throw new HttpError(409,'Lead ownership or status has changed');
        const b=await createBooking(c,req.user!,r.plot_id,bookingInput.parse(r.payload));bookingId=b.id;
      }
      const result=(await c.query('UPDATE booking_requests SET status=$1,decided_by=$2,decided_at=CURRENT_TIMESTAMP,decision_reason=$3,booking_id=$4 WHERE id=$5 RETURNING *',[input.data.approve?'APPROVED':'REJECTED',req.user!.id,input.data.reason,bookingId,r.id])).rows[0];
      await c.query("INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES($1,'Booking request decided',$2,'BOOKING_REQUEST','/booking-requests')",[r.requested_by,result.status]);
      await recordAudit(c,'BOOKING_REQUEST_DECIDED','BOOKING_REQUEST',r.id,{status:result.status,reason:input.data.reason,bookingId});
      return result;
    });res.json({request:row});
  }));
  app.get('/api/inventory/bookings/:id',asyncRoute(async(req,res)=>{await accessibleBooking(db,req.user!,String(req.params.id));const booking=(await db.query<any>(`SELECT b.*,pl.plot_number,pl.area,pl.area_unit,pl.max_investors,p.name project_name,l.serial_no,l.assigned_to,cp.name channel_partner_name,cb.name cancelled_by_name,${netPaidSql('b')} paid_amount FROM plot_bookings b JOIN plots pl ON pl.id=b.plot_id JOIN realestate_projects p ON p.id=pl.project_id JOIN leads l ON l.id=b.lead_id LEFT JOIN channel_partners cp ON cp.id=b.channel_partner_id LEFT JOIN users cb ON cb.id=b.cancelled_by WHERE b.id=$1`,[req.params.id])).rows[0];if(!booking)return res.status(404).json({error:'Booking not found'});
    const totals=totalsForClient(await bookingTotals(db,Number(booking.id)));
    const steps=(await db.query(`SELECT s.*,COALESCE((SELECT SUM(amount) FROM booking_payments WHERE step_id=s.id AND status='RECORDED'),0)::numeric paid_amount FROM booking_steps s WHERE booking_id=$1 ORDER BY sequence`,[req.params.id])).rows;
    const payments=(await db.query('SELECT pay.*,u.name received_by_name,s.label step_label,ru.name reversed_by_name FROM booking_payments pay JOIN users u ON u.id=pay.received_by LEFT JOIN booking_steps s ON s.id=pay.step_id LEFT JOIN users ru ON ru.id=pay.reversed_by WHERE pay.booking_id=$1 ORDER BY pay.paid_at DESC,pay.id DESC',[req.params.id])).rows;
    const refunds=(await db.query('SELECT r.*,u.name created_by_name FROM booking_refunds r JOIN users u ON u.id=r.created_by WHERE r.booking_id=$1 ORDER BY r.refunded_at DESC,r.id DESC',[req.params.id])).rows;
    const events=(await db.query('SELECT e.*,u.name user_name FROM booking_events e LEFT JOIN users u ON u.id=e.user_id WHERE e.booking_id=$1 ORDER BY e.created_at DESC,e.id DESC',[req.params.id])).rows;
    const documents=(await db.query('SELECT id,booking_id,document_type,file_name,mime_type,file_size,uploaded_by,created_at FROM booking_documents WHERE booking_id=$1 ORDER BY created_at DESC',[req.params.id])).rows;
    const commissions=can(req.user!.role,'partners.view')?(await db.query('SELECT c.*,cp.name partner_name FROM commissions c JOIN channel_partners cp ON cp.id=c.partner_id WHERE c.booking_id=$1',[req.params.id])).rows:[];
    const eligibility=await commissionEligibility(db,Number(booking.id));
    res.json({booking:{...booking,...totals},totals,steps,payments,refunds,events,documents,commissions,commissionEligibility:eligibility,permissions:{manage:can(req.user!.role,'bookings.manage'),reverse:can(req.user!.role,'payments.reverse'),record:can(req.user!.role,'payments.record')}});}));

  /**
   * Commercial edits. Status is never set by hand: it follows payments, and
   * cancellation has its own audited endpoint. Price, token and ownership
   * changes need a reason and are kept in the booking history.
   */
  app.patch('/api/inventory/bookings/:id',asyncRoute(async(req,res)=>{const parsed=z.object({quotedPrice:z.coerce.number().positive().optional(),tokenAmount:z.coerce.number().min(0).optional(),ownershipPercent:z.coerce.number().positive().max(100).optional(),status:z.string().optional(),notes:z.string().trim().max(1500).optional(),reason:z.string().trim().max(1000).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;await accessibleBooking(db,req.user!,String(req.params.id));
    const item=await transaction(db,async client=>{const before=(await client.query<any>('SELECT * FROM plot_bookings WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!before)throw new HttpError(404,'Booking not found');
      if(d.status&&d.status!==before.status)throw new HttpError(400,d.status==='CANCELLED'?'Use Cancel booking so inventory, payments and commissions are handled':'Booking status follows the payments received and cannot be set by hand');
      if(before.status==='CANCELLED'&&(d.quotedPrice!==undefined||d.tokenAmount!==undefined||d.ownershipPercent!==undefined))throw new HttpError(409,'A cancelled booking cannot be changed');
      const financial=(d.quotedPrice!==undefined&&paise(d.quotedPrice)!==paise(before.quoted_price))||(d.tokenAmount!==undefined&&paise(d.tokenAmount)!==paise(before.token_amount))||(d.ownershipPercent!==undefined&&Number(d.ownershipPercent)!==Number(before.ownership_percent));
      if(financial&&(!d.reason||d.reason.length<5))throw new HttpError(400,'Give a reason (at least 5 characters) for changing the price, token or ownership share');
      const totals=await bookingTotals(client,Number(before.id));const quoted=d.quotedPrice??Number(before.quoted_price),token=d.tokenAmount??Number(before.token_amount);
      if(paise(quoted)<totals.net)throw new HttpError(409,`Agreement value cannot be lower than the INR ${rupees(totals.net)} already received`);
      if(paise(token)>paise(quoted))throw new HttpError(400,'Token amount cannot be more than the agreement value');
      await client.query('UPDATE plot_bookings SET quoted_price=$1,token_amount=$2,ownership_percent=COALESCE($3,ownership_percent),notes=COALESCE($4,notes),updated_at=CURRENT_TIMESTAMP WHERE id=$5',[quoted,token,d.ownershipPercent,d.notes,before.id]);
      if(financial){await bookingEvent(client,Number(before.id),req.user!.id,'TERMS_CHANGED',{amount:quoted,reason:d.reason,data:{before:{quotedPrice:before.quoted_price,tokenAmount:before.token_amount,ownershipPercent:before.ownership_percent},after:{quotedPrice:quoted,tokenAmount:token,ownershipPercent:d.ownershipPercent??before.ownership_percent}}});
        await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'BOOKING_UPDATED',$3,$4)",[before.lead_id,req.user!.id,`Booking terms changed — ${d.reason}`,{bookingId:before.id}]);
        // An unpaid percentage commission follows the new agreement value.
        if(d.quotedPrice!==undefined){const rows=(await client.query<any>("SELECT * FROM commissions WHERE booking_id=$1 AND status IN ('GENERATED','APPROVED') AND rate_type='PERCENT' FOR UPDATE",[before.id])).rows;for(const c of rows){const amount=rupees(Math.round(paise(quoted)*Number(c.rate_value)/100));await client.query('UPDATE commissions SET amount=$2,base_amount=$3,updated_at=CURRENT_TIMESTAMP WHERE id=$1',[c.id,amount,quoted]);await commissionEvent(client,Number(c.id),req.user!.id,'RECALCULATED',c.status,c.status,{amount,reason:`Agreement value changed: ${d.reason}`});}}
        await syncBookingStatus(client,Number(before.id),req.user!.id);await recheckCommissions(client,Number(before.id),req.user!.id);await refreshPlotStatus(client,Number(before.plot_id));}
      await recordAudit(client,'BOOKING_UPDATED','BOOKING',Number(before.id),{before:{quoted_price:before.quoted_price,token_amount:before.token_amount,ownership_percent:before.ownership_percent,status:before.status},changes:d});
      return (await client.query('SELECT * FROM plot_bookings WHERE id=$1',[before.id])).rows[0];});
    res.json({booking:item});}));

  /**
   * Cancels a booking: mandatory reason and explicit confirmation. Releases
   * the investor slot (plot status recomputed), skips open milestones,
   * cancels unpaid commissions and flags paid ones for recovery, optionally
   * records a refund (never more than the net received) and moves the lead
   * back to Negotiation when it has no other live booking. Nothing financial
   * is deleted.
   */
  app.post('/api/inventory/bookings/:id/cancel',asyncRoute(async(req,res)=>{const parsed=z.object({reason:z.string().trim().min(5,'Give a cancellation reason of at least 5 characters').max(1000),confirm:z.literal(true,{message:'Confirm the cancellation'}),refund:z.object({amount:z.coerce.number().positive(),mode:z.enum(PAYMENT_MODES),reference:z.string().trim().max(120).default(''),refundedAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;await accessibleBooking(db,req.user!,String(req.params.id));
    const result=await transaction(db,async client=>{const booking=(await client.query<any>('SELECT b.*,pl.plot_number FROM plot_bookings b JOIN plots pl ON pl.id=b.plot_id WHERE b.id=$1 FOR UPDATE OF b',[req.params.id])).rows[0];if(!booking)throw new HttpError(404,'Booking not found');if(booking.status==='CANCELLED')throw new HttpError(409,'This booking is already cancelled');
      await client.query("UPDATE plot_bookings SET status='CANCELLED',cancelled_at=CURRENT_TIMESTAMP,cancelled_by=$2,cancellation_reason=$3,updated_at=CURRENT_TIMESTAMP WHERE id=$1",[booking.id,req.user!.id,d.reason]);
      await client.query("UPDATE booking_steps SET status='SKIPPED',notes=TRIM(BOTH ' ' FROM notes||' Booking cancelled') WHERE booking_id=$1 AND status='PENDING'",[booking.id]);
      await bookingEvent(client,Number(booking.id),req.user!.id,'CANCELLED',{from:booking.status,to:'CANCELLED',reason:d.reason});
      const totals=await bookingTotals(client,Number(booking.id));let refund:any=null;
      if(d.refund){if(paise(d.refund.amount)>totals.net)throw new HttpError(409,`Refund cannot be more than the INR ${rupees(totals.net)} received`);refund=(await client.query<any>('INSERT INTO booking_refunds(booking_id,amount,refunded_at,mode,reference,reason,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',[booking.id,d.refund.amount,d.refund.refundedAt,d.refund.mode,d.refund.reference,d.reason,req.user!.id])).rows[0];await bookingEvent(client,Number(booking.id),req.user!.id,'REFUND_RECORDED',{amount:d.refund.amount,reason:d.reason,data:{refundId:refund.id,mode:d.refund.mode,reference:d.refund.reference}});await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'REFUND_RECORDED',$3,$4)",[booking.lead_id,req.user!.id,`Refund of INR ${Number(d.refund.amount).toLocaleString('en-IN')} recorded`,{bookingId:booking.id,refundId:refund.id}]);}
      const commissions=await cancelCommissions(client,Number(booking.id),req.user!.id,d.reason);
      const plotStatus=await refreshPlotStatus(client,Number(booking.plot_id));
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'BOOKING_CANCELLED',$3,$4)",[booking.lead_id,req.user!.id,`Booking for plot ${booking.plot_number} cancelled — ${d.reason}`,{bookingId:booking.id,refundId:refund?.id||null,commissions}]);
      const lead=(await client.query<any>('SELECT * FROM leads WHERE id=$1',[booking.lead_id])).rows[0];let leadStage=lead.workflow_status;
      if(lead.workflow_status==='WON'&&!lead.archived_at&&!(await client.query("SELECT 1 FROM plot_bookings WHERE lead_id=$1 AND status<>'CANCELLED'",[lead.id])).rows[0]){const stages=(await client.query<any>("SELECT key FROM pipeline_stages WHERE active AND key NOT IN ('NEW','WON','LOST') ORDER BY CASE key WHEN 'NEGOTIATION' THEN 0 ELSE 1 END,position LIMIT 1")).rows[0];if(stages){await applyStageChange(client,req.user!.id,Number(lead.id),{to:stages.key,remark:`Booking cancelled: ${d.reason}`,system:true,scheduledAt:['FOLLOW_UP','SITE_VISIT','OFFICE_VISIT'].includes(stages.key)?new Date(Date.now()+86400000).toISOString():undefined});leadStage=stages.key;}}
      if(Number(lead.assigned_to)!==req.user!.id)await notifyOnce(client,Number(lead.assigned_to),'BOOKING','Booking cancelled',`${booking.customer_name} • plot ${booking.plot_number} • ${d.reason}`,`/inventory/bookings/${booking.id}`);
      if(commissions.recovery)await notifyManagers(client,'COMMISSION','Commission recovery needed',`A paid partner commission on ${booking.customer_name}'s cancelled booking must be recovered`,'/channel-partners');
      await recordAudit(client,'BOOKING_CANCELLED','BOOKING',Number(booking.id),{reason:d.reason,previousStatus:booking.status,refund:refund?{id:refund.id,amount:refund.amount}:null,commissions,plotStatus,leadStage});
      return {plotStatus,leadStage,commissions,refund};});
    res.json({success:true,...result});}));

  app.post('/api/inventory/bookings/:id/refunds',asyncRoute(async(req,res)=>{const parsed=z.object({amount:z.coerce.number().positive(),mode:z.enum(PAYMENT_MODES),reference:z.string().trim().max(120).default(''),refundedAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),reason:z.string().trim().min(5,'Give a refund reason of at least 5 characters').max(1000)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;await accessibleBooking(db,req.user!,String(req.params.id));if(d.refundedAt>businessDay().date)return res.status(400).json({error:'Refund date cannot be in the future'});
    const refund=await transaction(db,async client=>{const booking=(await client.query<any>('SELECT * FROM plot_bookings WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];const totals=await bookingTotals(client,Number(booking.id));if(paise(d.amount)>totals.net)throw new HttpError(409,`Refund cannot be more than the INR ${rupees(totals.net)} received`);
      const item=(await client.query<any>('INSERT INTO booking_refunds(booking_id,amount,refunded_at,mode,reference,reason,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',[booking.id,d.amount,d.refundedAt,d.mode,d.reference,d.reason,req.user!.id])).rows[0];
      await bookingEvent(client,Number(booking.id),req.user!.id,'REFUND_RECORDED',{amount:d.amount,reason:d.reason,data:{refundId:item.id,mode:d.mode,reference:d.reference}});
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'REFUND_RECORDED',$3,$4)",[booking.lead_id,req.user!.id,`Refund of INR ${Number(d.amount).toLocaleString('en-IN')} recorded — ${d.reason}`,{bookingId:booking.id,refundId:item.id}]);
      await syncBookingStatus(client,Number(booking.id),req.user!.id);await recheckCommissions(client,Number(booking.id),req.user!.id);await refreshPlotStatus(client,Number(booking.plot_id));
      await recordAudit(client,'REFUND_RECORDED','BOOKING',Number(booking.id),{refundId:item.id,amount:d.amount,mode:d.mode,reason:d.reason});return item;});
    res.status(201).json({refund});}));

  app.patch('/api/inventory/booking-steps/:id',asyncRoute(async(req,res)=>{const parsed=z.object({status:z.enum(['PENDING','COMPLETED','SKIPPED']),notes:z.string().trim().max(800).default(''),dueDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),targetAmount:z.coerce.number().min(0).nullable().optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;const current=(await db.query<any>('SELECT s.booking_id,b.status booking_status FROM booking_steps s JOIN plot_bookings b ON b.id=s.booking_id WHERE s.id=$1',[req.params.id])).rows[0];if(!current)return res.status(404).json({error:'Booking step not found'});await accessibleBooking(db,req.user!,current.booking_id);if(current.booking_status==='CANCELLED')return res.status(409).json({error:'Steps of a cancelled booking cannot be changed'});
    const item=await transaction(db,async client=>{const step=(await client.query<any>('UPDATE booking_steps SET status=$1,notes=$2,due_date=COALESCE($3,due_date),target_amount=COALESCE($4,target_amount),completed_at=CASE WHEN $1=\'COMPLETED\' THEN COALESCE(completed_at,CURRENT_TIMESTAMP) ELSE NULL END WHERE id=$5 RETURNING *',[d.status,d.notes,d.dueDate,d.targetAmount,req.params.id])).rows[0];await bookingEvent(client,Number(step.booking_id),req.user!.id,'STEP_UPDATED',{to:d.status,data:{stepId:step.id,label:step.label,dueDate:d.dueDate,targetAmount:d.targetAmount}});await recordAudit(client,'BOOKING_STEP_UPDATED','BOOKING',Number(step.booking_id),{stepId:step.id,status:d.status,dueDate:d.dueDate,targetAmount:d.targetAmount});return step;});
    res.json({step:item});}));

  /**
   * Records a customer payment. The booking row is locked so concurrent
   * payments serialise; a payment may not exceed the outstanding balance, a
   * repeated Idempotency-Key returns the original payment, and the same
   * mode + reference cannot be recorded twice on a booking.
   */
  app.post('/api/inventory/bookings/:id/payments',asyncRoute(async(req,res)=>{const parsed=paymentInput.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;const key=(req.get('idempotency-key')||d.idempotencyKey||'').trim().slice(0,80)||null;const booking=await accessibleBooking(db,req.user!,String(req.params.id));
    if(d.paidAt>businessDay().date)return res.status(400).json({error:'Payment date cannot be in the future'});
    const result=await transaction(db,async client=>{const locked=(await client.query<any>('SELECT * FROM plot_bookings WHERE id=$1 FOR UPDATE',[booking.id])).rows[0];
      if(key){const existing=(await client.query<any>('SELECT * FROM booking_payments WHERE booking_id=$1 AND idempotency_key=$2',[booking.id,key])).rows[0];if(existing)return {payment:existing,replayed:true};}
      if(locked.status==='CANCELLED')throw new HttpError(409,'Payments cannot be recorded against a cancelled booking');
      const totals=await bookingTotals(client,Number(booking.id));if(paise(d.amount)>totals.balance)throw new HttpError(409,totals.balance===0?'This booking is already fully paid':`Amount is more than the outstanding balance of INR ${rupees(totals.balance)}`);
      if(d.stepId){const step=(await client.query<any>('SELECT * FROM booking_steps WHERE id=$1 AND booking_id=$2',[d.stepId,booking.id])).rows[0];if(!step)throw badRequest('That milestone does not belong to this booking');if(step.status==='SKIPPED')throw badRequest('That milestone was skipped');}
      if(d.reference&&(await client.query("SELECT 1 FROM booking_payments WHERE booking_id=$1 AND mode=$2 AND LOWER(reference)=LOWER($3) AND status='RECORDED'",[booking.id,d.mode,d.reference])).rows[0])throw new HttpError(409,`A ${d.mode.replace('_',' ').toLowerCase()} payment with reference ${d.reference} is already recorded on this booking`);
      const item=(await client.query<any>('INSERT INTO booking_payments(booking_id,step_id,amount,paid_at,mode,reference,notes,received_by,idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[booking.id,d.stepId||null,d.amount,d.paidAt,d.mode,d.reference,d.notes,req.user!.id,key])).rows[0];
      if(d.stepId)await syncStep(client,d.stepId);
      await bookingEvent(client,Number(booking.id),req.user!.id,'PAYMENT_RECORDED',{amount:d.amount,data:{paymentId:item.id,mode:d.mode,reference:d.reference,stepId:d.stepId||null}});
      const status=await syncBookingStatus(client,Number(booking.id),req.user!.id);if(status==='COMPLETED')await refreshPlotStatus(client,Number(locked.plot_id));
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'PAYMENT_RECORDED',$3,$4)",[locked.lead_id,req.user!.id,`Payment of INR ${Number(d.amount).toLocaleString('en-IN')} received (${d.mode.replace('_',' ').toLowerCase()})`,{bookingId:booking.id,paymentId:item.id}]);
      await recordAudit(client,'PAYMENT_RECORDED','BOOKING',Number(booking.id),{paymentId:item.id,amount:d.amount,mode:d.mode,paidAt:d.paidAt,stepId:d.stepId||null});
      return {payment:item,replayed:false};});
    res.status(result.replayed?200:201).json(result);}));

  /**
   * Reverses (and optionally corrects) a recorded payment. Payments are never
   * edited or deleted: the original stays, marked REVERSED with who, when and
   * why, and a correction is a new payment linked to it.
   */
  app.post('/api/inventory/payments/:id/reverse',asyncRoute(async(req,res)=>{const parsed=z.object({reason:z.string().trim().min(5,'Give a reason of at least 5 characters').max(1000),replacement:paymentInput.omit({idempotencyKey:true}).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0]?.message});const d=parsed.data;
    const original=(await db.query<any>('SELECT booking_id FROM booking_payments WHERE id=$1',[req.params.id])).rows[0];if(!original)return res.status(404).json({error:'Payment not found'});await accessibleBooking(db,req.user!,original.booking_id);
    if(d.replacement&&d.replacement.paidAt>businessDay().date)return res.status(400).json({error:'Payment date cannot be in the future'});
    const result=await transaction(db,async client=>{const booking=(await client.query<any>('SELECT * FROM plot_bookings WHERE id=$1 FOR UPDATE',[original.booking_id])).rows[0];const payment=(await client.query<any>('SELECT * FROM booking_payments WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
      if(payment.status==='REVERSED')throw new HttpError(409,'This payment has already been reversed');
      const before=await bookingTotals(client,Number(booking.id));if(before.net-paise(payment.amount)<0)throw new HttpError(409,'Reversing this payment would leave refunds larger than the money received. Review the refunds first.');
      if(d.replacement&&booking.status==='CANCELLED')throw new HttpError(409,'A cancelled booking cannot take a corrected payment');
      await client.query("UPDATE booking_payments SET status='REVERSED',reversed_at=CURRENT_TIMESTAMP,reversed_by=$2,reversal_reason=$3 WHERE id=$1",[payment.id,req.user!.id,d.reason]);
      if(payment.step_id)await syncStep(client,Number(payment.step_id));
      await bookingEvent(client,Number(booking.id),req.user!.id,'PAYMENT_REVERSED',{amount:payment.amount,reason:d.reason,data:{paymentId:payment.id}});
      let replacement:any=null;
      if(d.replacement){const r=d.replacement;const after=await bookingTotals(client,Number(booking.id));if(paise(r.amount)>after.balance)throw new HttpError(409,`Corrected amount is more than the outstanding balance of INR ${rupees(after.balance)}`);if(r.stepId&&!(await client.query('SELECT 1 FROM booking_steps WHERE id=$1 AND booking_id=$2',[r.stepId,booking.id])).rows[0])throw badRequest('That milestone does not belong to this booking');
        replacement=(await client.query<any>('INSERT INTO booking_payments(booking_id,step_id,amount,paid_at,mode,reference,notes,received_by,replaces_payment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[booking.id,r.stepId||null,r.amount,r.paidAt,r.mode,r.reference,r.notes||`Correction of receipt GV-${String(payment.id).padStart(6,'0')}`,req.user!.id,payment.id])).rows[0];
        if(r.stepId)await syncStep(client,r.stepId);await bookingEvent(client,Number(booking.id),req.user!.id,'PAYMENT_CORRECTED',{amount:r.amount,reason:d.reason,data:{paymentId:replacement.id,replacesPaymentId:payment.id}});}
      await syncBookingStatus(client,Number(booking.id),req.user!.id);await recheckCommissions(client,Number(booking.id),req.user!.id);await refreshPlotStatus(client,Number(booking.plot_id));
      await client.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'PAYMENT_REVERSED',$3,$4)",[booking.lead_id,req.user!.id,`Payment of INR ${Number(payment.amount).toLocaleString('en-IN')} reversed${replacement?` and corrected to INR ${Number(replacement.amount).toLocaleString('en-IN')}`:''} — ${d.reason}`,{bookingId:booking.id,paymentId:payment.id,replacementId:replacement?.id||null}]);
      if(Number(payment.received_by)!==req.user!.id)await notifyOnce(client,Number(payment.received_by),'PAYMENT','Payment reversed',`Receipt GV-${String(payment.id).padStart(6,'0')} for ${booking.customer_name} was reversed: ${d.reason}`,`/inventory/bookings/${booking.id}`);
      await recordAudit(client,'PAYMENT_REVERSED','BOOKING',Number(booking.id),{paymentId:payment.id,amount:payment.amount,reason:d.reason,replacement:replacement?{id:replacement.id,amount:replacement.amount}:null});
      return {payment:(await client.query('SELECT * FROM booking_payments WHERE id=$1',[payment.id])).rows[0],replacement};});
    res.json(result);}));

  app.post('/api/inventory/bookings/:id/documents',asyncRoute(async(req,res)=>{await accessibleBooking(db,req.user!,String(req.params.id));const upload=parseUpload(req.body);const item=await transaction(db,async client=>{const doc=(await client.query<any>('INSERT INTO booking_documents(booking_id,document_type,file_name,mime_type,file_size,file_data,uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,document_type,file_name,mime_type,file_size,created_at',[req.params.id,upload.documentType,upload.fileName,upload.mimeType,upload.buffer.length,upload.buffer,req.user!.id])).rows[0];await bookingEvent(client,Number(req.params.id),req.user!.id,'DOCUMENT_UPLOADED',{data:{documentId:doc.id,documentType:doc.document_type,fileName:doc.file_name}});await recordAudit(client,'BOOKING_DOCUMENT_UPLOADED','BOOKING',Number(req.params.id),{documentId:doc.id,documentType:doc.document_type});return doc;});res.status(201).json({document:item});}));
  app.get('/api/inventory/documents/:id/download',asyncRoute(async(req,res)=>{const item=(await db.query<any>('SELECT * FROM booking_documents WHERE id=$1',[req.params.id])).rows[0];if(!item)return res.status(404).json({error:'Document not found'});await accessibleBooking(db,req.user!,item.booking_id);await recordAudit(db,'BOOKING_DOCUMENT_DOWNLOADED','BOOKING',Number(item.booking_id),{documentId:item.id,documentType:item.document_type,inline:req.query.inline==='1'});sendDocument(req,res,item);}));

  const inr=(value:unknown)=>`INR ${Number(value||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
  const dateText=(value:unknown)=>value instanceof Date?new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata'}).format(value):String(value||'').slice(0,10);
  const companyName=async()=>(await db.query<{value:string}>("SELECT value FROM settings WHERE key='company_name'")).rows[0]?.value||'Gomata Vision';

  app.get('/api/inventory/payments/:id/receipt',asyncRoute(async(req,res)=>{const row=(await db.query<any>(`SELECT pay.*,b.customer_name,b.customer_contact,b.quoted_price,pl.plot_number,p.name project_name,u.name received_by_name,s.label step_label,ru.name reversed_by_name FROM booking_payments pay JOIN plot_bookings b ON b.id=pay.booking_id JOIN plots pl ON pl.id=b.plot_id JOIN realestate_projects p ON p.id=pl.project_id JOIN users u ON u.id=pay.received_by LEFT JOIN booking_steps s ON s.id=pay.step_id LEFT JOIN users ru ON ru.id=pay.reversed_by WHERE pay.id=$1`,[req.params.id])).rows[0];if(!row)return res.status(404).json({error:'Payment not found'});await accessibleBooking(db,req.user!,row.booking_id);
    // Balance as at this receipt: recorded payments up to and including it, less refunds made by then.
    const upTo=(await db.query<any>(`SELECT COALESCE(SUM(amount),0)::numeric total FROM booking_payments WHERE booking_id=$1 AND status='RECORDED' AND (paid_at<$2 OR (paid_at=$2 AND id<=$3))`,[row.booking_id,row.paid_at,row.id])).rows[0].total;
    const lines=[await companyName(),row.status==='REVERSED'?'PAYMENT RECEIPT - REVERSED':'PAYMENT RECEIPT',`Receipt No: GV-${String(row.id).padStart(6,'0')}`,`Date: ${dateText(row.paid_at)}`,`Received from: ${row.customer_name}`,`Contact: ${row.customer_contact}`,`Project / Unit: ${row.project_name} / ${row.plot_number}`,`Amount: ${inr(row.amount)}`,`Payment mode: ${String(row.mode).replace('_',' ')}`,`Reference: ${row.reference||'-'}`,`Towards: ${row.step_label||'Booking amount'}`,`Agreement value: ${inr(row.quoted_price)}`,`Total received to date: ${inr(upTo)}`,`Balance after this receipt: ${inr(Math.max(0,Number(row.quoted_price)-Number(upTo)))}`,`Received by: ${row.received_by_name}`];
    if(row.replaces_payment_id)lines.push(`Corrects receipt: GV-${String(row.replaces_payment_id).padStart(6,'0')}`);
    if(row.status==='REVERSED')lines.push(`REVERSED on ${dateText(row.reversed_at)} by ${row.reversed_by_name||'-'}`,`Reason: ${String(row.reversal_reason).slice(0,90)}`,'This receipt is void.');
    await recordAudit(db,'RECEIPT_DOWNLOADED','BOOKING',Number(row.booking_id),{paymentId:row.id});
    res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition',`attachment; filename="receipt-GV-${String(row.id).padStart(6,'0')}.pdf"`);res.send(simplePdf(lines));}));

  app.get('/api/inventory/bookings/:id/demand-notice',asyncRoute(async(req,res)=>{await accessibleBooking(db,req.user!,String(req.params.id));const row=(await db.query<any>(`SELECT b.*,pl.plot_number,p.name project_name FROM plot_bookings b JOIN plots pl ON pl.id=b.plot_id JOIN realestate_projects p ON p.id=pl.project_id WHERE b.id=$1`,[req.params.id])).rows[0];if(!row)return res.status(404).json({error:'Booking not found'});if(row.status==='CANCELLED')return res.status(409).json({error:'No demand notice is issued for a cancelled booking'});
    const totals=await bookingTotals(db,Number(row.id));if(totals.balance===0)return res.status(409).json({error:'This booking is fully paid; there is nothing to demand'});
    const due=(await db.query<any>(`SELECT s.label,s.target_amount,s.due_date,COALESCE((SELECT SUM(amount) FROM booking_payments WHERE step_id=s.id AND status='RECORDED'),0)::numeric paid FROM booking_steps s WHERE s.booking_id=$1 AND s.status='PENDING' ORDER BY s.due_date NULLS LAST,s.sequence LIMIT 1`,[req.params.id])).rows[0];
    const milestoneDue=due?.target_amount!=null?Math.min(totals.balance,Math.max(0,paise(due.target_amount)-paise(due.paid))):totals.balance;
    const lines=[await companyName(),'PAYMENT DEMAND NOTICE',`Date: ${businessDay().date}`,`Customer: ${row.customer_name}`,`Contact: ${row.customer_contact}`,`Project / Unit: ${row.project_name} / ${row.plot_number}`,`Agreement value: ${inr(row.quoted_price)}`,`Amount received (net of refunds): ${inr(rupees(totals.net))}`,`Outstanding balance: ${inr(rupees(totals.balance))}`,`Next milestone: ${due?.label||'Outstanding balance'}`,`Amount now due: ${inr(rupees(milestoneDue))}`,`Due date: ${due?.due_date?dateText(due.due_date):'As per agreement'}`];
    await recordAudit(db,'DEMAND_NOTICE_DOWNLOADED','BOOKING',Number(row.id),{balance:rupees(totals.balance)});
    res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition',`attachment; filename="demand-notice-${row.id}.pdf"`);res.send(simplePdf(lines));}));
}

const PAYMENT_MODES=['CASH','CHEQUE','BANK_TRANSFER','UPI','CARD','OTHER'] as const;
const paymentInput=z.object({stepId:z.coerce.number().int().positive().nullable().optional(),amount:z.coerce.number().positive('Amount must be more than zero').max(1e13).refine(v=>Math.abs(v*100-Math.round(v*100))<1e-6,{message:'Amount can have at most two decimal places'}),paidAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),mode:z.enum(PAYMENT_MODES),reference:z.string().trim().max(120).default(''),notes:z.string().trim().max(500).default(''),idempotencyKey:z.string().trim().max(80).optional()});
const netPaidSql=(alias:string)=>`(COALESCE((SELECT SUM(amount) FROM booking_payments WHERE booking_id=${alias}.id AND status='RECORDED'),0)-COALESCE((SELECT SUM(amount) FROM booking_refunds WHERE booking_id=${alias}.id),0))::numeric`;

/** A milestone with a target is complete once recorded payments against it cover the target. */
async function syncStep(client:Db,stepId:number){const step=(await client.query<any>(`SELECT s.*,COALESCE((SELECT SUM(amount) FROM booking_payments WHERE step_id=s.id AND status='RECORDED'),0)::numeric paid FROM booking_steps s WHERE s.id=$1`,[stepId])).rows[0];if(!step||step.status==='SKIPPED')return;const complete=step.target_amount==null?paise(step.paid)>0:paise(step.paid)>=paise(step.target_amount);if(complete&&step.status!=='COMPLETED')await client.query("UPDATE booking_steps SET status='COMPLETED',completed_at=CURRENT_TIMESTAMP WHERE id=$1",[stepId]);else if(!complete&&step.status==='COMPLETED'&&paise(step.paid)>=0&&step.target_amount!=null)await client.query("UPDATE booking_steps SET status='PENDING',completed_at=NULL WHERE id=$1",[stepId]);}
