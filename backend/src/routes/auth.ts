import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { config } from '../config.js';
import { asyncRoute, badRequest, HttpError, parse } from '../http.js';
import {
  PARTNER_COOKIE, STAFF_COOKIE, clearCookieOptions, createPartnerSession, createSession, deletePartnerSession, deleteSession,
  revokePartnerSessions, revokeUserSessions, sessionCookieOptions, sha256
} from '../auth.js';
import { hashPassword, isKnownDefaultPassword, passwordSchema, randomToken, verifyPassword } from '../security/passwords.js';
import { ROLE_LABELS, isRole, permissionsFor } from '../security/permissions.js';
import { recordAudit } from '../services/audit.js';
import { mailConfigured } from '../services/mailer.js';
import { sendLoggedMail } from '../services/integrations.js';
import { notifyOnce } from '../services/workflow.js';
import { logger, errorFields } from '../logger.js';
import { projectAccessFor } from '../security/scope.js';
import type { rateLimiters } from '../security/middleware.js';

type Limiters = ReturnType<typeof rateLimiters>;
type AccountKind = 'staff' | 'partner';

const loginSchema = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) });
const emailSchema = z.object({ email: z.string().trim().email('Enter a valid email address').max(255) });
const resetSchema = z.object({ token: z.string().min(20).max(200), password: passwordSchema });
const changeSchema = z.object({ currentPassword: z.string().min(1, 'Enter your current password').max(200), newPassword: passwordSchema });

const ACCOUNT = {
  staff: { table: 'users', activeClause: 'active=TRUE', tokenColumn: 'user_id', entity: 'USER' },
  partner: { table: 'channel_partners', activeClause: "status='ACTIVE'", tokenColumn: 'partner_id', entity: 'CHANNEL_PARTNER' }
} as const;

const GENERIC_LOGIN_ERROR = 'Invalid email or password';
const LOCKED_LOGIN_ERROR = 'Too many failed sign-in attempts. This account is locked for a few minutes; try again later or reset your password.';

/** Creates a single-use reset/setup token, replacing any earlier unused token for the account. */
export async function issuePasswordToken(db: Db, kind: AccountKind, accountId: number, purpose: 'RESET' | 'SETUP', createdBy: number | null, ip = '') {
  const meta = ACCOUNT[kind];
  const { token, hash } = randomToken();
  const minutes = purpose === 'SETUP' ? config.setupTokenHours * 60 : config.resetTokenMinutes;
  const expires = new Date(Date.now() + minutes * 60_000);
  await db.query(`DELETE FROM password_reset_tokens WHERE ${meta.tokenColumn}=$1 AND used_at IS NULL`, [accountId]);
  await db.query(
    `INSERT INTO password_reset_tokens(${meta.tokenColumn},token_hash,purpose,expires_at,requested_ip,created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [accountId, hash, purpose, expires, ip.slice(0, 64), createdBy]
  );
  const link = kind === 'staff'
    ? `${config.publicUrl}/reset-password?token=${token}`
    : `${config.partnerPublicUrl}${config.partnerPublicUrl.includes('?') ? '&' : '?'}reset_token=${token}`;
  return { token, link, expires };
}

/**
 * Staff and channel partners share one sign-in page, so an email address may belong to only one of them.
 * Accounts that already share an address keep working: the password decides which one opens.
 */
export async function assertLoginEmailFree(db: Db, email: string, forKind: AccountKind) {
  const other = forKind === 'staff' ? 'channel_partners' : 'users';
  if ((await db.query(`SELECT 1 FROM ${other} WHERE LOWER(email)=LOWER($1)`, [email])).rows[0]) {
    throw new HttpError(409, `This email is already used by a ${forKind === 'staff' ? 'channel partner' : 'staff'} account. Use a different email.`, 'DUPLICATE');
  }
}

export function registerAuthRoutes(app: Express, db: Db, limiters: Limiters) {
  registerAccountRoutes(app, db, limiters, 'staff');
  registerAccountRoutes(app, db, limiters, 'partner');

  app.get('/api/auth/me', asyncRoute(async (req, res) => {
    res.json({
      user: { ...req.user, role_label: isRole(req.user!.role) ? ROLE_LABELS[req.user!.role] : req.user!.role },
      permissions: permissionsFor(req.user!.role),
      projectIds: await projectAccessFor(db, req.user!)
    });
  }));
  app.get('/api/partner-auth/me', (req, res) => res.json({ partner: req.partner }));
}

function registerAccountRoutes(app: Express, db: Db, limiters: Limiters, kind: AccountKind) {
  const meta = ACCOUNT[kind];
  const base = kind === 'staff' ? '/api/auth' : '/api/partner-auth';
  const cookie = kind === 'staff' ? STAFF_COOKIE : PARTNER_COOKIE;
  const accountId = (req: Request) => (kind === 'staff' ? req.user!.id : req.partner!.id);

  /**
   * The CRM sign-in page serves staff and channel partners, so /api/auth/login
   * checks both; /api/partner-auth/login stays partner-only. Every kind is
   * always verified (against a dummy hash when there is no account), so the
   * reply time does not reveal which kind of account an address has.
   */
  const loginKinds: AccountKind[] = kind === 'staff' ? ['staff', 'partner'] : ['partner'];
  app.post(`${base}/login`, limiters.login, asyncRoute(async (req: Request, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Enter a valid email and password' });
    const publicActor = { userId: null, partnerId: null, actorType: 'PUBLIC' as const };
    const candidates: Array<{ kind: AccountKind; account: any; usable: boolean; locked: boolean; passwordOk: boolean }> = [];
    for (const candidateKind of loginKinds) {
      const account = (await db.query<any>(`SELECT * FROM ${ACCOUNT[candidateKind].table} WHERE LOWER(email)=LOWER($1) ORDER BY id LIMIT 1`, [parsed.data.email])).rows[0];
      const usable = Boolean(account && (candidateKind === 'staff' ? account.active : account.status === 'ACTIVE'));
      const locked = Boolean(account?.locked_until && new Date(account.locked_until) > new Date());
      const passwordOk = await verifyPassword(parsed.data.password, usable && !locked ? account.password_hash : null);
      candidates.push({ kind: candidateKind, account, usable, locked, passwordOk: passwordOk && usable && !locked });
    }
    const match = candidates.find(candidate => candidate.passwordOk);
    if (!match) {
      for (const { kind: failedKind, account, usable, locked } of candidates) {
        if (!usable || locked) continue;
        await db.query(
          `UPDATE ${ACCOUNT[failedKind].table} SET failed_login_count=failed_login_count+1,
             locked_until=CASE WHEN failed_login_count+1>=$2 THEN CURRENT_TIMESTAMP+make_interval(mins=>$3) ELSE locked_until END
           WHERE id=$1`, [account.id, config.maxFailedLogins, config.lockoutMinutes]
        );
      }
      const known = candidates.find(candidate => candidate.account) || candidates[0];
      const locked = candidates.some(candidate => candidate.locked);
      await recordAudit(db, locked ? 'LOGIN_BLOCKED_LOCKED' : 'LOGIN_FAILED', ACCOUNT[known.kind].entity, known.account?.id ?? null, { email: parsed.data.email.toLowerCase(), kind: known.kind }, publicActor);
      return res.status(401).json({ error: locked ? LOCKED_LOGIN_ERROR : GENERIC_LOGIN_ERROR });
    }
    const { kind: matchedKind, account } = match;
    const matched = ACCOUNT[matchedKind];
    if (config.isProduction && isKnownDefaultPassword(parsed.data.password)) {
      // A default password must never open a production session, even on an account that still has one.
      await recordAudit(db, 'LOGIN_BLOCKED_DEFAULT_PASSWORD', matched.entity, account.id, { kind: matchedKind }, publicActor);
      return res.status(403).json({ error: 'This account still uses a default password. Use "Forgot password?" to set your own.' });
    }
    await db.query(`UPDATE ${matched.table} SET failed_login_count=0,locked_until=NULL,last_login_at=CURRENT_TIMESTAMP WHERE id=$1`, [account.id]);
    const session = matchedKind === 'staff' ? await createSession(db, account.id) : await createPartnerSession(db, account.id);
    res.cookie(matchedKind === 'staff' ? STAFF_COOKIE : PARTNER_COOKIE, session.token, sessionCookieOptions(session.expires));
    if (kind === 'staff') {
      // One browser, one signed-in account: end the other kind of session so the right dashboard opens.
      if (matchedKind === 'staff' && req.cookies?.[PARTNER_COOKIE]) { await deletePartnerSession(db, req.cookies[PARTNER_COOKIE]); res.clearCookie(PARTNER_COOKIE, clearCookieOptions()); }
      if (matchedKind === 'partner' && req.cookies?.[STAFF_COOKIE]) { await deleteSession(db, req.cookies[STAFF_COOKIE]); res.clearCookie(STAFF_COOKIE, clearCookieOptions()); }
    }
    await recordAudit(db, 'LOGIN', matched.entity, account.id, { kind: matchedKind }, matchedKind === 'staff' ? { userId: account.id, actorType: 'USER' } : { partnerId: account.id, actorType: 'PARTNER' });
    if (matchedKind === 'staff') {
      const user = { id: account.id, name: account.name, email: account.email, phone: account.phone, role: account.role };
      return res.json({ account: 'staff', user: { ...user, role_label: ROLE_LABELS[account.role as keyof typeof ROLE_LABELS] }, permissions: permissionsFor(account.role), projectIds: await projectAccessFor(db, user) });
    }
    res.json({ account: 'partner', partner: { id: account.id, name: account.name, company: account.company, email: account.email, verification_status: account.verification_status } });
  }));

  app.post(`${base}/logout`, asyncRoute(async (req, res) => {
    if (kind === 'staff') await deleteSession(db, req.cookies?.[cookie]); else await deletePartnerSession(db, req.cookies?.[cookie]);
    res.clearCookie(cookie, clearCookieOptions());
    await recordAudit(db, 'LOGOUT', meta.entity, accountId(req), { kind });
    res.status(204).end();
  }));

  app.post(`${base}/change-password`, asyncRoute(async (req, res) => {
    const input = parse(changeSchema, req.body);
    const id = accountId(req);
    const current = (await db.query<{ password_hash: string }>(`SELECT password_hash FROM ${meta.table} WHERE id=$1`, [id])).rows[0];
    if (!(await verifyPassword(input.currentPassword, current?.password_hash))) throw badRequest('Your current password is incorrect');
    if (await verifyPassword(input.newPassword, current.password_hash)) throw badRequest('Choose a password different from your current one');
    await db.query(`UPDATE ${meta.table} SET password_hash=$1,password_changed_at=CURRENT_TIMESTAMP,failed_login_count=0,locked_until=NULL WHERE id=$2`, [await hashPassword(input.newPassword), id]);
    const revoked = kind === 'staff' ? await revokeUserSessions(db, id, req.sessionTokenHash) : await revokePartnerSessions(db, id, req.sessionTokenHash);
    await recordAudit(db, 'PASSWORD_CHANGED', meta.entity, id, { otherSessionsRevoked: revoked });
    res.json({ success: true, otherSessionsRevoked: revoked });
  }));

  /**
   * Password recovery answers the same way, in about the same time, whether or
   * not the address belongs to an account: the database work is quick and the
   * reply is held to a fixed minimum, while the e-mail is sent after the reply
   * (delivery is recorded in the e-mail log) so SMTP latency cannot reveal
   * which addresses exist.
   */
  app.post(`${base}/forgot-password`, limiters.passwordReset, asyncRoute(async (req, res) => {
    const started = Date.now();
    const parsed = emailSchema.safeParse(req.body);
    const message = 'If an account exists for that email address, a password reset link has been sent. The link expires in '
      + `${config.resetTokenMinutes} minutes. If nothing arrives, contact your administrator.`;
    const deliveries: Array<() => Promise<unknown>> = [];
    for (const resetKind of parsed.success ? loginKinds : []) {
      const target = ACCOUNT[resetKind];
      const account = (await db.query<any>(`SELECT id,name,email FROM ${target.table} WHERE LOWER(email)=LOWER($1) AND ${target.activeClause} ORDER BY id LIMIT 1`, [parsed.data!.email])).rows[0];
      if (!account) continue;
      const { link } = await issuePasswordToken(db, resetKind, account.id, 'RESET', null, req.ip || '');
      if (mailConfigured()) {
        deliveries.push(() => sendLoggedMail(db, {
          to: account.email,
          subject: 'Reset your Gomata Vision CRM password',
          text: `Hello ${account.name},\n\nA password reset was requested for your Gomata Vision CRM account. Open this link within ${config.resetTokenMinutes} minutes to choose a new password:\n\n${link}\n\nIf you did not request this, ignore this e-mail; your password stays unchanged.`
        }, 'PASSWORD_RESET'));
      } else {
        // No e-mail delivery: tell administrators so they can issue a reset link from Staff management.
        const admins = (await db.query<{ id: number }>("SELECT id FROM users WHERE role='ADMIN' AND active=TRUE")).rows;
        for (const admin of admins) {
          await notifyOnce(db, admin.id, 'SECURITY', 'Password reset requested', `${account.name} (${resetKind === 'staff' ? 'staff' : 'channel partner'}) asked to reset their password. ${resetKind === 'staff' ? 'Issue a reset link from Settings.' : 'Set a new password from Channel Partners.'}`, resetKind === 'staff' ? `/settings#reset-staff-${account.id}` : '/channel-partners');
        }
      }
      await recordAudit(db, 'PASSWORD_RESET_REQUESTED', target.entity, account.id, { kind: resetKind, delivered: mailConfigured() ? 'queued' : false }, { userId: null, partnerId: null, actorType: 'PUBLIC' });
    }
    const wait = config.resetResponseMs - (Date.now() - started);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    res.json({ message });
    for (const deliver of deliveries) void deliver().catch(error => logger.error('Password reset e-mail failed', errorFields(error)));
  }));

  app.get(`${base}/reset-password/validate`, limiters.resetToken, asyncRoute(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = token ? (await db.query<{ purpose: string; name: string }>(
      `SELECT t.purpose,a.name FROM password_reset_tokens t JOIN ${meta.table} a ON a.id=t.${meta.tokenColumn}
       WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at>CURRENT_TIMESTAMP AND a.${meta.activeClause}`, [sha256(token)]
    )).rows[0] : undefined;
    res.json(row ? { valid: true, purpose: row.purpose, name: row.name } : { valid: false });
  }));

  app.post(`${base}/reset-password`, limiters.resetToken, asyncRoute(async (req, res) => {
    const input = parse(resetSchema, req.body);
    await transaction(db, async client => {
      const row = (await client.query<{ id: number; account_id: number; purpose: string }>(
        `SELECT t.id,t.${meta.tokenColumn} account_id,t.purpose FROM password_reset_tokens t JOIN ${meta.table} a ON a.id=t.${meta.tokenColumn}
         WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at>CURRENT_TIMESTAMP AND a.${meta.activeClause} FOR UPDATE OF t`, [sha256(input.token)]
      )).rows[0];
      if (!row) throw new HttpError(400, 'This reset link is invalid or has expired. Request a new one.', 'INVALID_TOKEN');
      await client.query('UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=$1', [row.id]);
      await client.query(`DELETE FROM password_reset_tokens WHERE ${meta.tokenColumn}=$1 AND used_at IS NULL`, [row.account_id]);
      await client.query(`UPDATE ${meta.table} SET password_hash=$1,password_changed_at=CURRENT_TIMESTAMP,failed_login_count=0,locked_until=NULL WHERE id=$2`, [await hashPassword(input.password), row.account_id]);
      if (kind === 'staff') await revokeUserSessions(client, row.account_id); else await revokePartnerSessions(client, row.account_id);
      await recordAudit(client, row.purpose === 'SETUP' ? 'ACCOUNT_SETUP_COMPLETED' : 'PASSWORD_RESET_COMPLETED', meta.entity, row.account_id, { kind, sessionsRevoked: true }, { userId: null, partnerId: null, actorType: 'PUBLIC' });
    });
    res.json({ success: true });
  }));
}
