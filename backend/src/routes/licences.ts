import type { Express } from 'express';
import { z } from 'zod';
import { transaction, type Db } from '../db.js';
import { asyncRoute, parse, HttpError } from '../http.js';
import { revokeUserSessions } from '../auth.js';
import { ROLES } from '../security/permissions.js';
import { recordAudit } from '../services/audit.js';
import { parseUpload, sendDocument, KYC_TYPES } from '../services/documents.js';

export function registerLicenceRoutes(app:Express,db:Db){
  app.get('/api/licences',asyncRoute(async(req,res)=>{
    const limits=(await db.query("SELECT role,seat_limit,allocated,seat_limit-allocated available FROM licence_limits ORDER BY role")).rows;
    res.json({limits: req.user!.role==='SUPER_ADMIN'?limits:limits.filter(x=>!['SUPER_ADMIN','ADMIN'].includes(x.role)),history:req.user!.role==='SUPER_ADMIN'?(await db.query('SELECT h.*,u.name user_name,a.name actor_name FROM licence_history h LEFT JOIN users u ON u.id=h.user_id LEFT JOIN users a ON a.id=h.actor_id ORDER BY h.id DESC LIMIT 200')).rows:[]});
  }));
  app.patch('/api/licences/:role',asyncRoute(async(req,res)=>{
    const role=parse(z.enum(ROLES),req.params.role),{limit}=parse(z.object({limit:z.number().int().min(0).max(100000)}),req.body);
    await transaction(db,async c=>{
      await c.query('SELECT pg_advisory_xact_lock(72031010)');
      const old=(await c.query('SELECT * FROM licence_limits WHERE role=$1 FOR UPDATE',[role])).rows[0];
      if(limit<old.allocated||(role==='SUPER_ADMIN'&&limit<1))throw new HttpError(409,'Limit cannot be below active allocations');
      await c.query('UPDATE licence_limits SET seat_limit=$1,updated_at=CURRENT_TIMESTAMP WHERE role=$2',[limit,role]);
      await c.query("INSERT INTO licence_history(role,action,actor_id,old_limit,new_limit) VALUES($1,'LIMIT_CHANGED',$2,$3,$4)",[role,req.user!.id,old.seat_limit,limit]);
      await recordAudit(c,'LICENCE_LIMIT_CHANGED','LICENCE',null,{role,old:old.seat_limit,limit});
    });res.json({success:true});
  }));
  app.post('/api/licences/transfer',asyncRoute(async(req,res)=>{
    const d=parse(z.object({fromId:z.coerce.number().int().positive(),toId:z.coerce.number().int().positive()}),req.body);
    if(d.fromId===d.toId||d.fromId===req.user!.id)throw new HttpError(400,'Select two different staff accounts');
    await transaction(db,async c=>{
      await c.query('SELECT pg_advisory_xact_lock(72031010)');
      const rows=(await c.query('SELECT id,role,active FROM users WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',[[d.fromId,d.toId]])).rows;
      const from=rows.find(r=>r.id===d.fromId),to=rows.find(r=>r.id===d.toId);
      if(!from?.active||!to||to.active||from.role!==to.role)throw new HttpError(409,'Select an active and inactive account of the same licence type');
      if(from.role==='SUPER_ADMIN'||(req.user!.role!=='SUPER_ADMIN'&&from.role==='ADMIN'))throw new HttpError(403,'This administrator licence cannot be transferred');
      await c.query('UPDATE users SET active=FALSE,deactivated_at=CURRENT_TIMESTAMP WHERE id=$1',[from.id]);
      await c.query('DELETE FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL',[from.id]);
      await revokeUserSessions(c,from.id);
      await c.query('UPDATE users SET active=TRUE,deactivated_at=NULL,locked_until=NULL,failed_login_count=0 WHERE id=$1',[to.id]);
      await recordAudit(c,'LICENCE_TRANSFERRED','USER',to.id,{fromId:from.id,toId:to.id,role:from.role});
    });res.json({success:true});
  }));
  app.get('/api/personal-dashboard',asyncRoute(async(req,res)=>{
    const id=req.user!.id;
    const tasks=(await db.query("SELECT COUNT(*) FILTER(WHERE status IN ('PENDING','IN_PROGRESS'))::int open,COUNT(*) FILTER(WHERE status='COMPLETED')::int completed,COUNT(*) FILTER(WHERE status IN ('PENDING','IN_PROGRESS') AND starts_at<CURRENT_TIMESTAMP)::int overdue FROM calendar_events WHERE assigned_to=$1 AND lead_id IS NULL",[id])).rows[0];
    const sales=req.user!.role==='SALESPERSON'?(await db.query("SELECT COUNT(*)::int leads,COUNT(*) FILTER(WHERE workflow_status='WON')::int won,COUNT(*) FILTER(WHERE workflow_status='LOST')::int lost FROM leads WHERE assigned_to=$1 AND archived_at IS NULL",[id])).rows[0]:null;
    const enquiries=req.user!.role==='RECEPTIONIST'?(await db.query("SELECT COUNT(*)::int total FROM leads WHERE created_by=$1 AND archived_at IS NULL",[id])).rows[0].total:null;
    res.json({tasks,sales,enquiries});
  }));
  app.get('/api/work-updates',asyncRoute(async(req,res)=>{
    const review=['ADMIN','SUPER_ADMIN'].includes(req.user!.role);
    const rows=(await db.query(`SELECT w.*,u.name user_name,e.title task_title,COALESCE((SELECT json_agg(json_build_object('id',d.id,'file_name',d.file_name)) FROM work_update_documents d WHERE d.update_id=w.id),'[]') attachments FROM work_updates w JOIN users u ON u.id=w.user_id LEFT JOIN calendar_events e ON e.id=w.event_id ${review?'':'WHERE w.user_id=$1'} ORDER BY w.id DESC LIMIT 200`,review?[]:[req.user!.id])).rows;
    res.json({updates:rows});
  }));
  app.post('/api/work-updates',asyncRoute(async(req,res)=>{
    const d=parse(z.object({remark:z.string().trim().min(1).max(2000),eventId:z.number().int().positive().optional(),progress:z.number().int().min(0).max(100).optional(),attachment:z.unknown().optional()}),req.body);
    const upload=d.attachment?parseUpload(d.attachment,KYC_TYPES):null;
    const item=await transaction(db,async c=>{
      if(d.eventId&&!(await c.query("SELECT id FROM calendar_events WHERE id=$1 AND assigned_to=$2 AND event_type='TASK'",[d.eventId,req.user!.id])).rowCount)throw new HttpError(404,'Task not found');
      const row=(await c.query('INSERT INTO work_updates(user_id,event_id,remark,progress) VALUES($1,$2,$3,$4) RETURNING *',[req.user!.id,d.eventId||null,d.remark,d.progress??null])).rows[0];
      if(upload)await c.query('INSERT INTO work_update_documents(update_id,file_name,mime_type,file_data) VALUES($1,$2,$3,$4)',[row.id,upload.fileName,upload.mimeType,upload.buffer]);
      await recordAudit(c,'WORK_UPDATE_CREATED','WORK_UPDATE',row.id,{eventId:d.eventId,progress:d.progress});
      return row;
    });res.status(201).json({update:item});
  }));
  app.get('/api/work-updates/documents/:id',asyncRoute(async(req,res)=>{
    const review=['ADMIN','SUPER_ADMIN'].includes(req.user!.role);
    const row=(await db.query(`SELECT d.* FROM work_update_documents d JOIN work_updates w ON w.id=d.update_id WHERE d.id=$1 ${review?'':'AND w.user_id=$2'}`,review?[req.params.id]:[req.params.id,req.user!.id])).rows[0];
    if(!row)throw new HttpError(404,'Document not found');sendDocument(req,res,row);
  }));
  app.get('/api/reception/enquiries',asyncRoute(async(req,res)=>{
    const rows=(await db.query('SELECT l.id,l.serial_no,l.name,l.contact,l.lead_source,l.enquiry_date,l.created_at,u.name assigned_name FROM leads l JOIN users u ON u.id=l.assigned_to WHERE l.created_by=$1 AND l.archived_at IS NULL ORDER BY l.id DESC LIMIT 200',[req.user!.id])).rows;
    res.json({enquiries:rows});
  }));
}
