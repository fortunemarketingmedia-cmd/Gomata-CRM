import type { Db } from '../db.js';
import { currentContext } from '../context.js';
import { redact } from '../logger.js';

/**
 * Appends an audit record. The actor (staff user, channel partner, system or
 * anonymous public caller), IP address, user agent and request id come from
 * the request context. Sensitive values in metadata are redacted. audit_logs
 * is append-only at the database level (trigger from migration 002).
 */
export async function recordAudit(
  db: Db,
  action: string,
  entityType: string,
  entityId: number | null,
  metadata: unknown = {},
  actor: { userId?: number | null; partnerId?: number | null; actorType?: 'USER' | 'PARTNER' | 'SYSTEM' | 'PUBLIC' } = {}
) {
  const context = currentContext();
  const userId = actor.userId !== undefined ? actor.userId : context?.userId ?? null;
  const partnerId = actor.partnerId !== undefined ? actor.partnerId : context?.partnerId ?? null;
  const actorType = actor.actorType || (userId ? 'USER' : partnerId ? 'PARTNER' : context ? context.actorType : 'SYSTEM');
  await db.query(
    'INSERT INTO audit_logs(user_id,partner_id,actor_type,action,entity_type,entity_id,metadata,ip_address,user_agent,request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [userId, partnerId, actorType, action.slice(0, 60), entityType.slice(0, 30), entityId, redact(metadata ?? {}), (context?.ip || '').slice(0, 64), (context?.userAgent || '').slice(0, 300), context?.requestId || '']
  );
}
