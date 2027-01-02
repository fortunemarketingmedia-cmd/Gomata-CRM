import type { Express } from 'express';
import type { Db } from '../db.js';
import type { AuthUser } from '../auth.js';
import { asyncRoute } from '../http.js';
import { businessDay } from '../services/crm.js';
import { leadProjectScope } from '../security/scope.js';

const DAY_MS = 86_400_000;
const LIST_LIMIT = 8;

/**
 * Home screen of Employees, Receptionists and Salespersons. Everything here is
 * limited to the signed-in person: their own work, plus the enquiries they
 * registered (Receptionist) or the leads assigned to them (Salesperson).
 * The role sections are null for everyone else.
 */
export function registerPersonalDashboardRoutes(app: Express, db: Db) {
  app.get('/api/personal-dashboard', asyncRoute(async (req, res) => {
    const user = req.user!;
    const [work, reception, sales] = await Promise.all([
      workSection(db, user),
      user.role === 'RECEPTIONIST' ? receptionSection(db, user) : null,
      user.role === 'SALESPERSON' ? salesSection(db, user) : null
    ]);
    res.json({ ...work, reception, sales });
  }));
}

async function workSection(db: Db, user: AuthUser) {
  const day = businessDay();
  // Customer-linked items stay out: they are follow-ups and visits, which only the sales section shows.
  const tasks = (await db.query(
    `SELECT COUNT(*) FILTER(WHERE event_type='TASK' AND status IN ('PENDING','IN_PROGRESS'))::int open,
       COUNT(*) FILTER(WHERE event_type='TASK' AND status IN ('PENDING','IN_PROGRESS') AND starts_at<CURRENT_TIMESTAMP)::int overdue,
       COUNT(*) FILTER(WHERE event_type='TASK' AND status='COMPLETED' AND completed_at>=$2)::int completed_week,
       COUNT(*) FILTER(WHERE event_type='MEETING' AND status IN ('PENDING','IN_PROGRESS') AND starts_at>=$3 AND starts_at<$4)::int meetings_today
     FROM calendar_events WHERE assigned_to=$1 AND lead_id IS NULL`,
    [user.id, new Date(day.end.getTime() - 7 * DAY_MS), day.start, day.end]
  )).rows[0];
  const schedule = (await db.query(
    `SELECT id,event_type type,title,description,starts_at,status,priority,location FROM calendar_events
     WHERE assigned_to=$1 AND lead_id IS NULL AND status IN ('PENDING','IN_PROGRESS') AND starts_at<$2 AND (event_type='TASK' OR starts_at>=$3)
     ORDER BY starts_at LIMIT ${LIST_LIMIT}`,
    [user.id, new Date(day.end.getTime() + 7 * DAY_MS), day.start]
  )).rows;
  const updates = (await db.query(
    `SELECT w.id,w.remark,w.progress,w.created_at,e.title task_title,w.created_at>=$2 today
     FROM work_updates w LEFT JOIN calendar_events e ON e.id=w.event_id WHERE w.user_id=$1 ORDER BY w.id DESC LIMIT 4`,
    [user.id, day.start]
  )).rows;
  return { tasks, schedule, updates, updateSentToday: Boolean(updates[0]?.today) };
}

async function receptionSection(db: Db, user: AuthUser) {
  const day = businessDay();
  const counts = (await db.query(
    `SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE created_at>=$2)::int today,COUNT(*) FILTER(WHERE created_at>=$3)::int week
     FROM leads WHERE created_by=$1 AND archived_at IS NULL`,
    [user.id, day.start, new Date(day.end.getTime() - 7 * DAY_MS)]
  )).rows[0];
  const sources = (await db.query(
    `SELECT lead_source source,COUNT(*)::int count FROM leads WHERE created_by=$1 AND archived_at IS NULL GROUP BY 1 ORDER BY 2 DESC,1 LIMIT 5`, [user.id]
  )).rows;
  const recent = (await db.query(
    `SELECT l.id,l.serial_no,l.name,l.contact,l.lead_source,l.created_at,u.name assigned_name FROM leads l JOIN users u ON u.id=l.assigned_to
     WHERE l.created_by=$1 AND l.archived_at IS NULL ORDER BY l.id DESC LIMIT ${LIST_LIMIT}`, [user.id]
  )).rows;
  return { ...counts, sources, recent };
}

async function salesSection(db: Db, user: AuthUser) {
  const day = businessDay();
  const monthStart = new Date(`${day.date.slice(0, 7)}-01T00:00:00+05:30`);
  const own = `l.assigned_to=$1 AND l.archived_at IS NULL${leadProjectScope(user)}`;
  const leads = (await db.query(
    `SELECT COUNT(*) FILTER(WHERE l.workflow_status NOT IN ('WON','LOST'))::int active,
       COUNT(*) FILTER(WHERE l.workflow_status='NEW')::int not_contacted,
       COUNT(*) FILTER(WHERE l.created_at>=$2)::int month_leads,
       COUNT(*) FILTER(WHERE l.workflow_status='WON' AND l.pipeline_updated_at>=$2)::int month_won,
       COUNT(*) FILTER(WHERE l.workflow_status='LOST' AND l.pipeline_updated_at>=$2)::int month_lost,
       COUNT(*) FILTER(WHERE l.workflow_status='WON')::int won,
       COUNT(*) FILTER(WHERE l.workflow_status='LOST')::int lost
     FROM leads l WHERE ${own}`, [user.id, monthStart]
  )).rows[0];
  const actions = `f.assigned_to=$1 AND f.status='PENDING' AND (f.lead_id IS NULL OR (${own}))`;
  const followups = (await db.query(
    `SELECT COUNT(*) FILTER(WHERE f.scheduled_at>=$2 AND f.scheduled_at<$3)::int today,
       COUNT(*) FILTER(WHERE f.scheduled_at<CURRENT_TIMESTAMP)::int overdue,
       COUNT(*) FILTER(WHERE f.kind<>'FOLLOW_UP' AND f.scheduled_at>=CURRENT_TIMESTAMP AND f.scheduled_at<$4)::int visits_week
     FROM followups f LEFT JOIN leads l ON l.id=f.lead_id WHERE ${actions}`,
    [user.id, day.start, day.end, new Date(day.start.getTime() + 7 * DAY_MS)]
  )).rows[0];
  const next = (await db.query(
    `SELECT f.id,f.kind type,f.scheduled_at,f.remark,f.lead_id,COALESCE(l.name,f.contact_name) name,COALESCE(l.contact,f.contact_phone) contact,l.lead_type
     FROM followups f LEFT JOIN leads l ON l.id=f.lead_id WHERE ${actions} ORDER BY f.scheduled_at LIMIT ${LIST_LIMIT}`, [user.id]
  )).rows;
  const stages = (await db.query(
    `SELECT s.key,s.label,s.color,COUNT(l.id)::int count FROM pipeline_stages s LEFT JOIN leads l ON l.workflow_status=s.key AND ${own}
     WHERE s.active GROUP BY s.key,s.label,s.color,s.position ORDER BY s.position`, [user.id]
  )).rows;
  const requests = (await db.query(
    `SELECT r.id,r.status,r.decision_reason,r.created_at,l.name lead_name,p.plot_number FROM booking_requests r
     JOIN leads l ON l.id=r.lead_id JOIN plots p ON p.id=r.plot_id WHERE r.requested_by=$1 AND ${own} ORDER BY r.id DESC LIMIT 4`, [user.id]
  )).rows;
  return { ...leads, followups, next, stages, requests };
}
