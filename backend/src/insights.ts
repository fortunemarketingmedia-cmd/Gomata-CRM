import type { Express, NextFunction, Request, Response } from 'express';
import type { Db } from './db.js';
import { loadStages } from './pipeline.js';

/**
 * Dashboard insights: period-over-period KPIs, a 12-month overview series and
 * the breakdowns used by the dashboard cards. Executives only see their own
 * leads; administrators and managers see the whole workspace.
 */

const PERIODS = { today: 1, week: 7, month: 30, year: 365 } as const;
type Period = keyof typeof PERIODS | 'all';

const asyncRoute = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => void fn(req, res, next).catch(next);
const isManager = (role?: string) => role === 'SUPER_ADMIN' || role === 'ADMIN';

function ranges(period: Period) {
  const now = new Date();
  if (period === 'all') {
    return { from: new Date(0), to: now, prevFrom: new Date(0), prevTo: new Date(0) };
  }
  const days = PERIODS[period];
  const from = new Date(now.getTime() - days * 86400000);
  return { from, to: now, prevFrom: new Date(from.getTime() - days * 86400000), prevTo: from };
}

export function registerInsightRoutes(app: Express, db: Db) {
  app.get('/api/dashboard/insights', asyncRoute(async (req, res) => {
    const requested = String(req.query.period || 'month');
    const period: Period = requested in PERIODS || requested === 'all' ? requested as Period : 'month';
    const { from, to, prevFrom, prevTo } = ranges(period);
    const manager = isManager(req.user!.role);
    const own = manager ? '' : ' AND l.assigned_to=$5';
    const base: unknown[] = [from, to, prevFrom, prevTo];
    if (!manager) base.push(req.user!.id);

    const kpi = (await db.query<any>(`
      SELECT
        COUNT(*) FILTER (WHERE l.created_at>=$1 AND l.created_at<$2)::int leads,
        COUNT(*) FILTER (WHERE l.created_at>=$3 AND l.created_at<$4)::int leads_prev,
        COUNT(*) FILTER (WHERE l.first_contacted_at>=$1 AND l.first_contacted_at<$2)::int contacted,
        COUNT(*) FILTER (WHERE l.first_contacted_at>=$3 AND l.first_contacted_at<$4)::int contacted_prev,
        COUNT(*) FILTER (WHERE l.workflow_status='WON' AND l.pipeline_updated_at>=$1 AND l.pipeline_updated_at<$2)::int won,
        COUNT(*) FILTER (WHERE l.workflow_status='WON' AND l.pipeline_updated_at>=$3 AND l.pipeline_updated_at<$4)::int won_prev,
        COUNT(*) FILTER (WHERE l.workflow_status NOT IN ('WON','LOST'))::int open_pipeline,
        COALESCE(SUM(l.expected_deal_value) FILTER (WHERE l.workflow_status NOT IN ('WON','LOST')),0)::float pipeline_value
      FROM leads l WHERE l.archived_at IS NULL${own}`, base)).rows[0];

    const visits = (await db.query<any>(`
      SELECT
        COUNT(*) FILTER (WHERE v.scheduled_at>=$1 AND v.scheduled_at<$2)::int visits,
        COUNT(*) FILTER (WHERE v.scheduled_at>=$3 AND v.scheduled_at<$4)::int visits_prev
      FROM site_visits v JOIN leads l ON l.id=v.lead_id
      WHERE v.status<>'CANCELLED' AND l.archived_at IS NULL${own}`, base)).rows[0];

    const bookings = (await db.query<any>(`
      SELECT
        COUNT(*) FILTER (WHERE b.booking_date>=$1::date AND b.booking_date<=$2::date)::int bookings,
        COUNT(*) FILTER (WHERE b.booking_date>=$3::date AND b.booking_date<$4::date)::int bookings_prev,
        COALESCE(SUM(b.quoted_price) FILTER (WHERE b.booking_date>=$1::date AND b.booking_date<=$2::date),0)::float value,
        COALESCE(SUM(b.quoted_price) FILTER (WHERE b.booking_date>=$3::date AND b.booking_date<$4::date),0)::float value_prev
      FROM plot_bookings b JOIN leads l ON l.id=b.lead_id
      WHERE b.status<>'CANCELLED'${own}`, base)).rows[0];

    const metric = (value: number, previous: number) => ({
      value,
      previous,
      change: value - previous,
      changePct: previous ? Math.round(((value - previous) / previous) * 1000) / 10 : value ? 100 : 0
    });

    // 12-month overview for the current calendar year.
    const yearParams: unknown[] = manager ? [] : [req.user!.id];
    const ownYear = manager ? '' : ' AND l.assigned_to=$1';
    const monthly = (await db.query<any>(`
      WITH months AS (SELECT generate_series(1,12) m)
      SELECT m AS month,
        (SELECT COUNT(*) FROM leads l WHERE l.archived_at IS NULL AND EXTRACT(YEAR FROM l.created_at)=EXTRACT(YEAR FROM CURRENT_DATE) AND EXTRACT(MONTH FROM l.created_at)=m${ownYear})::int leads,
        (SELECT COUNT(*) FROM leads l WHERE l.archived_at IS NULL AND EXTRACT(YEAR FROM l.first_contacted_at)=EXTRACT(YEAR FROM CURRENT_DATE) AND EXTRACT(MONTH FROM l.first_contacted_at)=m${ownYear})::int contacted,
        (SELECT COUNT(*) FROM site_visits v JOIN leads l ON l.id=v.lead_id WHERE v.status<>'CANCELLED' AND EXTRACT(YEAR FROM v.scheduled_at)=EXTRACT(YEAR FROM CURRENT_DATE) AND EXTRACT(MONTH FROM v.scheduled_at)=m${ownYear})::int visits,
        (SELECT COUNT(*) FROM leads l WHERE l.archived_at IS NULL AND l.workflow_status='WON' AND EXTRACT(YEAR FROM l.pipeline_updated_at)=EXTRACT(YEAR FROM CURRENT_DATE) AND EXTRACT(MONTH FROM l.pipeline_updated_at)=m${ownYear})::int won,
        (SELECT COUNT(*) FROM plot_bookings b JOIN leads l ON l.id=b.lead_id WHERE b.status<>'CANCELLED' AND EXTRACT(YEAR FROM b.booking_date)=EXTRACT(YEAR FROM CURRENT_DATE) AND EXTRACT(MONTH FROM b.booking_date)=m${ownYear})::int bookings
      FROM months ORDER BY m`, yearParams)).rows;

    const sources = (await db.query<any>(`
      SELECT l.lead_source source,
        COUNT(*) FILTER (WHERE l.created_at>=$1 AND l.created_at<$2)::int count,
        COUNT(*) FILTER (WHERE l.created_at>=$3 AND l.created_at<$4)::int previous
      FROM leads l WHERE l.archived_at IS NULL${own}
      GROUP BY l.lead_source ORDER BY 2 DESC, 3 DESC LIMIT 6`, base)).rows;

    const weekParams: unknown[] = manager ? [] : [req.user!.id];
    const weekly = (await db.query<any>(`
      WITH days AS (SELECT generate_series(CURRENT_DATE-6, CURRENT_DATE, INTERVAL '1 day')::date d)
      SELECT d AS day,
        (SELECT COUNT(*) FROM leads l WHERE l.archived_at IS NULL AND l.created_at::date=d AND l.lead_type='HOT'${ownYear})::int hot,
        (SELECT COUNT(*) FROM leads l WHERE l.archived_at IS NULL AND l.created_at::date=d AND l.lead_type<>'HOT'${ownYear})::int other
      FROM days ORDER BY d`, weekParams)).rows;

    const projects = (await db.query<any>(`
      SELECT COALESCE(NULLIF(l.project_name,''),'Unassigned') name, COUNT(*)::int leads, COALESCE(SUM(l.expected_deal_value),0)::float value
      FROM leads l WHERE l.archived_at IS NULL${manager ? '' : ' AND l.assigned_to=$1'}
      GROUP BY 1 ORDER BY 2 DESC LIMIT 4`, manager ? [] : [req.user!.id])).rows;

    const stageCounts = new Map((await db.query<any>(`
      SELECT l.workflow_status stage, COUNT(*)::int count FROM leads l WHERE l.archived_at IS NULL${manager ? '' : ' AND l.assigned_to=$1'} GROUP BY 1`,
      manager ? [] : [req.user!.id])).rows.map(row => [row.stage, Number(row.count)]));
    const funnel = (await loadStages(db)).map(stage => ({ key: stage.key, label: stage.label, color: stage.color, count: stageCounts.get(stage.key) || 0 }));

    const team = manager ? (await db.query<any>(`
      SELECT u.id, u.name, COUNT(l.id)::int leads, COUNT(l.id) FILTER (WHERE l.workflow_status='WON')::int won
      FROM users u LEFT JOIN leads l ON l.assigned_to=u.id AND l.archived_at IS NULL
      WHERE u.active IS NOT FALSE GROUP BY u.id ORDER BY 3 DESC LIMIT 8`)).rows : [];

    res.json({
      period,
      range: { from, to },
      kpis: {
        leads: metric(kpi.leads, kpi.leads_prev),
        contacted: metric(kpi.contacted, kpi.contacted_prev),
        visits: metric(visits.visits, visits.visits_prev),
        won: metric(kpi.won, kpi.won_prev),
        booked: { ...metric(bookings.value, bookings.value_prev), count: bookings.bookings }
      },
      pipeline: { open: kpi.open_pipeline, value: kpi.pipeline_value },
      monthly,
      sources,
      weekly,
      projects,
      funnel,
      team
    });
  }));
}
