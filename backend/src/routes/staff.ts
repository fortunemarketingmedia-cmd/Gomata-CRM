import type { Express } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { asyncRoute, badRequest, HttpError, notFound, parse } from '../http.js';
import { revokeUserSessions } from '../auth.js';
import { hashPassword, passwordSchema, randomToken } from '../security/passwords.js';
import { ROLES, ROLE_LABELS, type Role } from '../security/permissions.js';
import { recordAudit } from '../services/audit.js';
import { mailConfigured, sendMail } from '../services/mailer.js';
import { issuePasswordToken } from './auth.js';
import { config } from '../config.js';

const phone = z.string().trim().max(20).refine(value => !value || /^\+?[0-9]{10,15}$/.test(value.replace(/[\s-]/g, '')), 'Enter a valid 10–15 digit phone number').default('');
const projectIds = z.array(z.coerce.number().int().positive()).max(200).default([]);
const createSchema = z.object({
  name: z.string().trim().min(2, 'Enter the full name').max(100),
  email: z.string().trim().toLowerCase().email('Enter a valid email address').max(255),
  phone,
  role: z.enum(ROLES),
  password: passwordSchema.optional().or(z.literal('')),
  projectIds
});
const updateSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  email: z.string().trim().toLowerCase().email('Enter a valid email address').max(255).optional(),
  phone: phone.optional(),
  role: z.enum(ROLES).optional(),
  projectIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
  acceptingLeads: z.boolean().optional()
});

const STAFF_COLUMNS = `u.id,u.name,u.email,u.phone,u.role,u.active,u.created_at,u.updated_at,u.last_login_at,u.deactivated_at,u.locked_until,u.password_changed_at,u.accepting_leads,
  COALESCE((SELECT array_agg(a.project_id ORDER BY a.project_id) FROM user_project_access a WHERE a.user_id=u.id),'{}') project_ids,
  (SELECT COUNT(*) FROM leads l WHERE l.assigned_to=u.id AND l.archived_at IS NULL AND l.workflow_status NOT IN ('WON','LOST'))::int open_leads,
  (SELECT COUNT(*) FROM sessions s WHERE s.user_id=u.id AND s.expires_at>CURRENT_TIMESTAMP)::int active_sessions`;

const present = (row: any) => ({ ...row, role_label: ROLE_LABELS[row.role as Role] || row.role, project_ids: (row.project_ids || []).map(Number) });

async function loadStaff(db: Db, id: number | string) {
  const row = (await db.query(`SELECT ${STAFF_COLUMNS} FROM users u WHERE u.id=$1`, [id])).rows[0];
  if (!row) throw notFound('Staff member not found');
  return present(row);
}

async function assertProjectsExist(db: Db, ids: number[]) {
  if (!ids.length) return;
  const found = Number((await db.query<{ count: number }>('SELECT COUNT(*)::int count FROM realestate_projects WHERE id=ANY($1::bigint[])', [ids])).rows[0].count);
  if (found !== new Set(ids).size) throw badRequest('One or more selected projects do not exist');
}

async function setProjects(db: Db, userId: number, ids: number[], grantedBy: number) {
  await db.query('DELETE FROM user_project_access WHERE user_id=$1', [userId]);
  for (const projectId of new Set(ids)) {
    await db.query('INSERT INTO user_project_access(user_id,project_id,granted_by) VALUES ($1,$2,$3)', [userId, projectId, grantedBy]);
  }
}

async function activeAdminCount(db: Db, excludingId?: number) {
  return Number((await db.query<{ count: number }>("SELECT COUNT(*)::int count FROM users WHERE role='SUPER_ADMIN' AND active=TRUE AND id<>$1", [excludingId || 0])).rows[0].count);
}

/**
 * Staff administration. Every change is audited; any change to a person's
 * role, project access, password or active state signs them out everywhere.
 */
export function registerStaffRoutes(app: Express, db: Db) {
  app.get('/api/staff', asyncRoute(async (req, res) => {
    const staff = (await db.query(`SELECT ${STAFF_COLUMNS} FROM users u ${req.user!.role === 'SUPER_ADMIN' ? '' : "WHERE u.role NOT IN ('SUPER_ADMIN','ADMIN')"} ORDER BY u.active DESC, u.name`)).rows.map(present);
    res.json({ staff, roles: ROLES.filter(role=>req.user!.role==='SUPER_ADMIN'||!['SUPER_ADMIN','ADMIN'].includes(role)).map(role => ({ value: role, label: ROLE_LABELS[role] })) });
  }));

  app.use('/api/staff/:id', asyncRoute(async (req,res,next) => {
    if(req.user!.role==='SUPER_ADMIN') return next();
    const target=(await db.query('SELECT role FROM users WHERE id=$1',[req.params.id])).rows[0];
    if(!target||['SUPER_ADMIN','ADMIN'].includes(target.role)) return res.status(404).json({error:'Staff member not found'});
    next();
  }));
  app.get('/api/staff/:id', asyncRoute(async (req, res) => res.json({ staff: await loadStaff(db, String(req.params.id)) })));

  app.post('/api/staff', asyncRoute(async (req, res) => {
    const input = parse(createSchema, req.body);
    if(req.user!.role!=='SUPER_ADMIN' && ['ADMIN','SUPER_ADMIN'].includes(input.role)) throw new HttpError(403,'Only a Super Admin can manage administrators');
    await assertProjectsExist(db, input.projectIds);
    if ((await db.query('SELECT 1 FROM users WHERE LOWER(email)=LOWER($1)', [input.email])).rows[0]) {
      throw new HttpError(409, 'A staff account with this email already exists', 'DUPLICATE');
    }
    const password = input.password || randomToken().token; // unusable until the setup link is used
    const created = await transaction(db, async client => {
      const user = (await client.query<{ id: number }>(
        'INSERT INTO users(name,email,phone,role,password_hash,password_changed_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [input.name, input.email, input.phone.replace(/[\s-]/g, ''), input.role, await hashPassword(password), input.password ? new Date() : null, req.user!.id]
      )).rows[0];
      await setProjects(client, user.id, input.projectIds, req.user!.id);
      const setup = input.password ? null : await issuePasswordToken(client, 'staff', user.id, 'SETUP', req.user!.id, req.ip || '');
      await recordAudit(client, 'STAFF_CREATED', 'USER', user.id, { name: input.name, email: input.email, role: input.role, projectIds: input.projectIds, setupLinkIssued: Boolean(setup) });
      return { id: user.id, setup };
    });
    if (created.setup && mailConfigured()) {
      await sendMail({
        to: input.email,
        subject: 'Your Gomata Vision CRM account',
        text: `Hello ${input.name},\n\nAn account has been created for you on Gomata Vision CRM (${ROLE_LABELS[input.role]}). Choose your password within ${config.setupTokenHours} hours:\n\n${created.setup.link}\n`
      });
    }
    res.status(201).json({
      staff: await loadStaff(db, created.id),
      ...(created.setup ? { setupLink: created.setup.link, setupExpiresAt: created.setup.expires, emailed: mailConfigured() } : {})
    });
  }));

  app.patch('/api/staff/:id', asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const input = parse(updateSchema, req.body);
    if(req.user!.role!=='SUPER_ADMIN' && input.role && ['ADMIN','SUPER_ADMIN'].includes(input.role)) throw new HttpError(403,'Only a Super Admin can manage administrators');
    const current = (await db.query<any>('SELECT * FROM users WHERE id=$1', [id])).rows[0];
    if (!current) throw notFound('Staff member not found');
    if (input.role && input.role !== current.role) {
      if (id === req.user!.id) throw badRequest('You cannot change your own role');
      if (current.role === 'SUPER_ADMIN' && current.active && (await activeAdminCount(db, id)) === 0) throw badRequest('At least one active administrator is required');
    }
    if (input.email && input.email !== current.email.toLowerCase()
      && (await db.query('SELECT 1 FROM users WHERE LOWER(email)=LOWER($1) AND id<>$2', [input.email, id])).rows[0]) {
      throw new HttpError(409, 'A staff account with this email already exists', 'DUPLICATE');
    }
    if (input.projectIds) await assertProjectsExist(db, input.projectIds);
    const before = await loadStaff(db, id);
    const roleChanged = Boolean(input.role && input.role !== current.role);
    const projectsChanged = Boolean(input.projectIds && [...new Set(input.projectIds)].sort().join(',') !== before.project_ids.slice().sort().join(','));
    const emailChanged = Boolean(input.email && input.email !== current.email.toLowerCase());
    const revoked = await transaction(db, async client => {
      const locked=(await client.query('SELECT role FROM users WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if(!locked|| (req.user!.role!=='SUPER_ADMIN'&&['ADMIN','SUPER_ADMIN'].includes(locked.role)))throw notFound('Staff member not found');
      await client.query(
        'UPDATE users SET name=COALESCE($1,name),email=COALESCE($2,email),phone=COALESCE($3,phone),role=COALESCE($4,role),accepting_leads=COALESCE($6,accepting_leads),updated_at=CURRENT_TIMESTAMP WHERE id=$5',
        [input.name ?? null, input.email ?? null, input.phone !== undefined ? input.phone.replace(/[\s-]/g, '') : null, input.role ?? null, id, input.acceptingLeads ?? null]
      );
      if (input.projectIds && projectsChanged) await setProjects(client, id, input.projectIds, req.user!.id);
      // Access changed: end existing sessions so the new rights apply from the next sign-in.
      const count = roleChanged || projectsChanged || emailChanged ? await revokeUserSessions(client, id) : 0;
      await recordAudit(client, 'STAFF_UPDATED', 'USER', id, {
        changes: Object.fromEntries(Object.entries({ name: input.name, email: input.email, phone: input.phone, role: input.role, projectIds: input.projectIds, accepting_leads: input.acceptingLeads })
          .filter(([key, value]) => value !== undefined && JSON.stringify(value) !== JSON.stringify(key === 'projectIds' ? before.project_ids : (before as any)[key]))),
        before: { name: before.name, email: before.email, phone: before.phone, role: before.role, projectIds: before.project_ids },
        sessionsRevoked: count
      });
      return count;
    });
    res.json({ staff: await loadStaff(db, id), sessionsRevoked: revoked });
  }));

  app.post('/api/staff/:id/deactivate', asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user!.id) throw badRequest('You cannot deactivate your own account');
    const current = (await db.query<any>('SELECT id,role,active FROM users WHERE id=$1', [id])).rows[0];
    if (!current) throw notFound('Staff member not found');
    if (!current.active) return res.json({ staff: await loadStaff(db, id), sessionsRevoked: 0 });
    if (current.role === 'SUPER_ADMIN' && (await activeAdminCount(db, id)) === 0) throw badRequest('At least one active administrator is required');
    const revoked = await transaction(db, async client => {
      const locked=(await client.query('SELECT role FROM users WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if(!locked|| (req.user!.role!=='SUPER_ADMIN'&&['ADMIN','SUPER_ADMIN'].includes(locked.role)))throw notFound('Staff member not found');
      await client.query('UPDATE users SET active=FALSE,deactivated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1', [id]);
      await client.query('DELETE FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL', [id]);
      const count = await revokeUserSessions(client, id);
      await recordAudit(client, 'STAFF_DEACTIVATED', 'USER', id, { sessionsRevoked: count });
      return count;
    });
    const staff = await loadStaff(db, id);
    res.json({ staff, sessionsRevoked: revoked, openLeads: staff.open_leads });
  }));

  app.post('/api/staff/:id/activate', asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const result = await transaction(db,client=>client.query('UPDATE users SET active=TRUE,deactivated_at=NULL,failed_login_count=0,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND active=FALSE', [id]));
    if (!result.rowCount && !(await db.query('SELECT 1 FROM users WHERE id=$1', [id])).rows[0]) throw notFound('Staff member not found');
    if (result.rowCount) await recordAudit(db, 'STAFF_ACTIVATED', 'USER', id);
    res.json({ staff: await loadStaff(db, id) });
  }));

  app.post('/api/staff/:id/reset-password', asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user!.id) throw badRequest('Use Account → Change password for your own account');
    const input = parse(z.object({ password: passwordSchema.optional().or(z.literal('')) }), req.body || {});
    const target = (await db.query<any>('SELECT id,name,email,active FROM users WHERE id=$1', [id])).rows[0];
    if (!target) throw notFound('Staff member not found');
    if (!target.active) throw badRequest('Activate the account before resetting its password');
    if (input.password) {
      const revoked = await transaction(db, async client => {
        await client.query('UPDATE users SET password_hash=$1,password_changed_at=CURRENT_TIMESTAMP,failed_login_count=0,locked_until=NULL WHERE id=$2', [await hashPassword(input.password!), id]);
        await client.query('DELETE FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL', [id]);
        const count = await revokeUserSessions(client, id);
        await recordAudit(client, 'STAFF_PASSWORD_SET_BY_ADMIN', 'USER', id, { sessionsRevoked: count });
        return count;
      });
      return res.json({ success: true, sessionsRevoked: revoked });
    }
    const reset = await issuePasswordToken(db, 'staff', id, 'RESET', req.user!.id, req.ip || '');
    await db.query('UPDATE users SET failed_login_count=0,locked_until=NULL WHERE id=$1', [id]);
    if (mailConfigured()) {
      await sendMail({ to: target.email, subject: 'Reset your Gomata Vision CRM password', text: `Hello ${target.name},\n\nAn administrator issued a password reset for your account. Open this link within ${config.resetTokenMinutes} minutes:\n\n${reset.link}\n` });
    }
    await recordAudit(db, 'STAFF_RESET_LINK_ISSUED', 'USER', id, { emailed: mailConfigured() });
    res.json({ success: true, resetLink: reset.link, expiresAt: reset.expires, emailed: mailConfigured() });
  }));

  app.post('/api/staff/:id/revoke-sessions', asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!(await db.query('SELECT 1 FROM users WHERE id=$1', [id])).rows[0]) throw notFound('Staff member not found');
    const revoked = await revokeUserSessions(db, id, id === req.user!.id ? req.sessionTokenHash : undefined);
    await recordAudit(db, 'STAFF_SESSIONS_REVOKED', 'USER', id, { sessionsRevoked: revoked });
    res.json({ success: true, sessionsRevoked: revoked });
  }));

  app.get('/api/audit-logs', asyncRoute(async (req, res) => {
    const query = parse(z.object({
      action: z.string().trim().max(60).optional(),
      entityType: z.string().trim().max(30).optional(),
      userId: z.coerce.number().int().positive().optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).max(100000).default(0)
    }), req.query);
    const values: unknown[] = [];
    const where: string[] = ['TRUE'];
    const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace('?', `$${values.length}`)); };
    if (query.action) add('a.action=?', query.action);
    if (query.entityType) add('a.entity_type=?', query.entityType);
    if (query.userId) add('a.user_id=?', query.userId);
    if (query.from) add("a.created_at>=(?::date AT TIME ZONE 'Asia/Kolkata')", query.from);
    if (query.to) add("a.created_at<((?::date+1) AT TIME ZONE 'Asia/Kolkata')", query.to);
    const filter = where.join(' AND ');
    const total = Number((await db.query<{ count: number }>(`SELECT COUNT(*)::int count FROM audit_logs a WHERE ${filter}`, values)).rows[0].count);
    const logs = (await db.query(
      `SELECT a.id,a.action,a.entity_type,a.entity_id,a.metadata,a.actor_type,a.ip_address,a.user_agent,a.request_id,a.created_at,
         a.user_id,u.name user_name,u.role user_role,a.partner_id,cp.name partner_name
       FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN channel_partners cp ON cp.id=a.partner_id
       WHERE ${filter} ORDER BY a.created_at DESC,a.id DESC LIMIT ${query.limit} OFFSET ${query.offset}`, values
    )).rows;
    const actions = (await db.query<{ action: string }>('SELECT DISTINCT action FROM audit_logs ORDER BY action')).rows.map(row => row.action);
    res.json({ logs, total, actions });
  }));
}
