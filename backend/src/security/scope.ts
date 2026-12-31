import type { Db } from '../db.js';
import type { AuthUser } from '../auth.js';
import { notFound } from '../http.js';
import { can } from './permissions.js';

/**
 * Record-level access helpers shared by the route modules.
 *
 * Project access: administrators always see every project. Anyone else with
 * rows in user_project_access is limited to those projects; without rows they
 * keep workspace-wide project access (the behaviour before Phase 1).
 */
export async function projectAccessFor(db: Db, user: Pick<AuthUser, 'id' | 'role'>): Promise<number[] | null> {
  if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') return null;
  const rows = (await db.query<{ project_id: number }>('SELECT project_id FROM user_project_access WHERE user_id=$1 ORDER BY project_id', [user.id])).rows;
  return rows.length ? rows.map(row => Number(row.project_id)) : null;
}

/** Appends a project restriction to a WHERE clause; `column` is the project id column to test. */
export function projectClause(projectIds: number[] | null, column: string, values: unknown[]) {
  if (!projectIds) return '';
  values.push(projectIds);
  return ` AND ${column}=ANY($${values.length}::bigint[])`;
}

export function leadProjectScope(user:Pick<AuthUser,'id'|'role'>,alias='l') {
  if(user.role==='SUPER_ADMIN'||user.role==='ADMIN')return '';
  const id=Number(user.id);
  return ` AND (NOT EXISTS(SELECT 1 FROM user_project_access ua WHERE ua.user_id=${id}) OR ((NULLIF(${alias}.project_name,'') IS NULL AND ${alias}.campaign_id IS NULL) OR EXISTS(SELECT 1 FROM user_project_access ua JOIN realestate_projects rp ON rp.id=ua.project_id WHERE ua.user_id=${id} AND (LOWER(rp.name)=LOWER(${alias}.project_name) OR (NULLIF(${alias}.project_name,'') IS NULL AND rp.id=(SELECT project_id FROM campaigns WHERE id=${alias}.campaign_id))))))`;
}

export const seesAllLeads = (user: AuthUser) => can(user.role, 'leads.view_all');
export const seesAllBookings = (user: AuthUser) => can(user.role, 'bookings.view_all');

/** Loads a lead the user may work on, or throws 404 (existence is not revealed). */
export async function accessibleLead(db: Db, user: AuthUser, leadId: number | string, columns = 'l.*') {
  const all = seesAllLeads(user);
  const lead = (await db.query<any>(
    `SELECT ${columns} FROM leads l WHERE l.id=$1 AND l.archived_at IS NULL${all ? '' : ' AND l.assigned_to=$2'}${leadProjectScope(user)}`,
    all ? [leadId] : [leadId, user.id]
  )).rows[0];
  if (!lead) throw notFound('Lead not found');
  return lead;
}

/** Loads a booking the user may see: managers see all (within their projects); sales executives only their own leads' bookings. */
export async function accessibleBooking(db: Db, user: AuthUser, bookingId: number | string) {
  const values: unknown[] = [bookingId];
  let where = 'b.id=$1';
  if (!seesAllBookings(user)) { values.push(user.id); where += ` AND l.assigned_to=$${values.length}`; }
  where += projectClause(await projectAccessFor(db, user), 'pl.project_id', values);
  const booking = (await db.query<any>(
    `SELECT b.id,b.lead_id,b.plot_id,b.status,l.assigned_to,pl.project_id FROM plot_bookings b JOIN leads l ON l.id=b.lead_id JOIN plots pl ON pl.id=b.plot_id WHERE ${where}`,
    values
  )).rows[0];
  if (!booking) throw notFound('Booking not found');
  return booking;
}

/** Loads a plot inside the user's project access, or throws 404. */
export async function accessiblePlot(db: Db, user: AuthUser, plotId: number | string) {
  const values: unknown[] = [plotId];
  const where = `pl.id=$1${projectClause(await projectAccessFor(db, user), 'pl.project_id', values)}`;
  const plot = (await db.query<any>(`SELECT pl.* FROM plots pl WHERE ${where}`, values)).rows[0];
  if (!plot) throw notFound('Plot not found');
  return plot;
}
