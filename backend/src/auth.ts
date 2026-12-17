import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Db } from './db.js';
import { config } from './config.js';
import { currentContext } from './context.js';

export type UserRole = 'ADMIN' | 'MANAGER' | 'GRE_EXECUTIVE' | 'SALES_EXECUTIVE';
export type AuthUser = { id: number; name: string; email: string; phone: string; role: UserRole };
export type PartnerAuth = { id: number; name: string; company: string; email: string; verification_status: string };
// eslint-disable-next-line @typescript-eslint/no-namespace -- Express request augmentation must use its namespace
declare global { namespace Express { interface Request { user?: AuthUser; partner?: PartnerAuth; sessionTokenHash?: string } } }

export const STAFF_COOKIE = 'gomata_session';
export const PARTNER_COOKIE = 'gomata_partner_session';
export const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60_000;

export const sessionCookieOptions = (expires: Date) => ({
  httpOnly: true,
  sameSite: 'strict' as const,
  secure: config.isProduction,
  expires,
  path: '/'
});
export const clearCookieOptions = () => ({ httpOnly: true, sameSite: 'strict' as const, secure: config.isProduction, path: '/' });

const clientMeta = () => {
  const context = currentContext();
  return [(context?.ip || '').slice(0, 64), (context?.userAgent || '').slice(0, 300)];
};

/** Issues a fresh random session token; only its SHA-256 hash is stored. */
export async function createSession(db: Db, userId: number) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + config.sessionDays * 86400000);
  await db.query('DELETE FROM sessions WHERE expires_at<=CURRENT_TIMESTAMP');
  await db.query('INSERT INTO sessions(user_id,token_hash,expires_at,ip_address,user_agent) VALUES ($1,$2,$3,$4,$5)', [userId, sha256(token), expires, ...clientMeta()]);
  return { token, expires };
}

export async function deleteSession(db: Db, token?: string) {
  if (token) await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(token)]);
}

/** Signs a staff member out everywhere (optionally keeping the current session). Returns the number revoked. */
export async function revokeUserSessions(db: Db, userId: number, keepTokenHash?: string) {
  const result = keepTokenHash
    ? await db.query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [userId, keepTokenHash])
    : await db.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
  return result.rowCount || 0;
}

export async function createPartnerSession(db: Db, partnerId: number) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + config.sessionDays * 86400000);
  await db.query('DELETE FROM channel_partner_sessions WHERE expires_at<=CURRENT_TIMESTAMP');
  await db.query('INSERT INTO channel_partner_sessions(partner_id,token_hash,expires_at,ip_address,user_agent) VALUES ($1,$2,$3,$4,$5)', [partnerId, sha256(token), expires, ...clientMeta()]);
  return { token, expires };
}

export async function deletePartnerSession(db: Db, token?: string) {
  if (token) await db.query('DELETE FROM channel_partner_sessions WHERE token_hash=$1', [sha256(token)]);
}

export async function revokePartnerSessions(db: Db, partnerId: number, keepTokenHash?: string) {
  const result = keepTokenHash
    ? await db.query('DELETE FROM channel_partner_sessions WHERE partner_id=$1 AND token_hash<>$2', [partnerId, keepTokenHash])
    : await db.query('DELETE FROM channel_partner_sessions WHERE partner_id=$1', [partnerId]);
  return result.rowCount || 0;
}

/**
 * Staff session check. The session must be unexpired, used within the idle
 * window, and belong to an active account; role is re-read on every request,
 * so role changes and deactivation take effect immediately.
 */
export function authMiddleware(db: Db) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = req.cookies?.[STAFF_COOKIE];
      if (!token) return res.status(401).json({ error: 'Authentication required' });
      const tokenHash = sha256(token);
      const result = await db.query<AuthUser & { last_seen_at: Date }>(`SELECT u.id,u.name,u.email,u.phone,u.role,s.last_seen_at FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.expires_at>CURRENT_TIMESTAMP AND s.last_seen_at>CURRENT_TIMESTAMP-make_interval(mins=>$2) AND u.active=TRUE`, [tokenHash, config.sessionIdleMinutes]);
      const row = result.rows[0];
      if (!row) {
        // Expired, idle or disabled: remove the server-side session as well.
        await db.query('DELETE FROM sessions WHERE token_hash=$1', [tokenHash]);
        res.clearCookie(STAFF_COOKIE, clearCookieOptions());
        return res.status(401).json({ error: 'Session expired. Please sign in again.' });
      }
      if (Date.now() - new Date(row.last_seen_at).getTime() > LAST_SEEN_WRITE_INTERVAL_MS) {
        await db.query('UPDATE sessions SET last_seen_at=CURRENT_TIMESTAMP WHERE token_hash=$1', [tokenHash]);
      }
      const { last_seen_at: _seen, ...user } = row;
      req.user = user;
      req.sessionTokenHash = tokenHash;
      const context = currentContext();
      if (context) { context.userId = user.id; context.actorType = 'USER'; }
      next();
    } catch (error) { next(error); }
  };
}

export function partnerAuthMiddleware(db: Db) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = req.cookies?.[PARTNER_COOKIE];
      if (!token) return res.status(401).json({ error: 'Partner authentication required' });
      const tokenHash = sha256(token);
      const result = await db.query<PartnerAuth & { last_seen_at: Date }>(`SELECT cp.id,cp.name,cp.company,cp.email,cp.verification_status,s.last_seen_at
        FROM channel_partner_sessions s JOIN channel_partners cp ON cp.id=s.partner_id
        WHERE s.token_hash=$1 AND s.expires_at>CURRENT_TIMESTAMP AND s.last_seen_at>CURRENT_TIMESTAMP-make_interval(mins=>$2) AND cp.status='ACTIVE'`, [tokenHash, config.sessionIdleMinutes]);
      const row = result.rows[0];
      if (!row) {
        await db.query('DELETE FROM channel_partner_sessions WHERE token_hash=$1', [tokenHash]);
        res.clearCookie(PARTNER_COOKIE, clearCookieOptions());
        return res.status(401).json({ error: 'Partner session expired. Please sign in again.' });
      }
      if (Date.now() - new Date(row.last_seen_at).getTime() > LAST_SEEN_WRITE_INTERVAL_MS) {
        await db.query('UPDATE channel_partner_sessions SET last_seen_at=CURRENT_TIMESTAMP WHERE token_hash=$1', [tokenHash]);
      }
      const { last_seen_at: _seen, ...partner } = row;
      req.partner = partner;
      req.sessionTokenHash = tokenHash;
      const context = currentContext();
      if (context) { context.partnerId = partner.id; context.actorType = 'PARTNER'; }
      next();
    } catch (error) { next(error); }
  };
}
