import type { Db } from '../db.js';
import { HttpError } from '../http.js';

/**
 * Money rules for bookings, payments, refunds and partner commissions.
 * Amounts are NUMERIC in PostgreSQL; arithmetic that decides anything is done
 * in SQL or on integer paise here, never on floating-point rupees.
 */
export const paise = (value: unknown) => Math.round(Number(value || 0) * 100);
export const rupees = (value: number) => (value / 100).toFixed(2);

export async function bookingTotals(client: Db, bookingId: number) {
  const row = (await client.query<any>(`
    SELECT b.quoted_price,b.token_amount,b.status,
      COALESCE((SELECT SUM(amount) FROM booking_payments WHERE booking_id=b.id AND status='RECORDED'),0)::numeric received,
      COALESCE((SELECT SUM(amount) FROM booking_payments WHERE booking_id=b.id AND status='REVERSED'),0)::numeric reversed,
      COALESCE((SELECT SUM(amount) FROM booking_refunds WHERE booking_id=b.id),0)::numeric refunded
    FROM plot_bookings b WHERE b.id=$1`, [bookingId])).rows[0];
  if (!row) throw new HttpError(404, 'Booking not found');
  const agreement = paise(row.quoted_price), received = paise(row.received), refunded = paise(row.refunded);
  const net = received - refunded;
  return { agreement, token: paise(row.token_amount), received, reversed: paise(row.reversed), refunded, net, balance: Math.max(0, agreement - net), status: String(row.status) };
}

export function totalsForClient(t: Awaited<ReturnType<typeof bookingTotals>>) {
  return { agreement_value: rupees(t.agreement), received_amount: rupees(t.received), reversed_amount: rupees(t.reversed), refunded_amount: rupees(t.refunded), net_received: rupees(t.net), outstanding_balance: rupees(t.balance) };
}

export async function bookingEvent(client: Db, bookingId: number, userId: number | null, eventType: string, details: { from?: string | null; to?: string | null; amount?: number | string | null; reason?: string; data?: Record<string, unknown> } = {}) {
  await client.query('INSERT INTO booking_events(booking_id,event_type,from_status,to_status,amount,reason,details,user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [bookingId, eventType, details.from ?? null, details.to ?? null, details.amount ?? null, details.reason || '', details.data || {}, userId]);
}

/**
 * Keeps a live booking's status in step with what has actually been paid:
 *   nothing received → TOKEN_PENDING, something received → ACTIVE,
 *   agreement value fully received → COMPLETED (and back if a payment is reversed).
 * Cancelled bookings are never touched.
 */
export async function syncBookingStatus(client: Db, bookingId: number, userId: number | null) {
  const t = await bookingTotals(client, bookingId);
  if (t.status === 'CANCELLED') return t.status;
  const next = t.agreement > 0 && t.net >= t.agreement ? 'COMPLETED' : t.net > 0 ? 'ACTIVE' : 'TOKEN_PENDING';
  if (next !== t.status) {
    await client.query(`UPDATE plot_bookings SET status=$1::varchar,fully_paid_at=CASE WHEN $1::varchar='COMPLETED' THEN COALESCE(fully_paid_at,CURRENT_TIMESTAMP) ELSE NULL END,updated_at=CURRENT_TIMESTAMP WHERE id=$2`, [next, bookingId]);
    await bookingEvent(client, bookingId, userId, 'STATUS_CHANGED', { from: t.status, to: next, reason: next === 'COMPLETED' ? 'Agreement value fully received' : 'Payments changed' });
  }
  return next;
}

export async function commissionEvent(client: Db, commissionId: number, userId: number | null, eventType: string, from: string | null, to: string | null, details: { amount?: number | string | null; reason?: string; reference?: string } = {}) {
  await client.query('INSERT INTO commission_events(commission_id,from_status,to_status,event_type,amount,reason,reference,user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [commissionId, from, to, eventType, details.amount ?? null, details.reason || '', details.reference || '', userId]);
}

/**
 * Commission eligibility: the booking is not cancelled and the net amount
 * received (payments minus reversals and refunds) covers the booking token
 * (or is above zero when no token was agreed).
 */
export async function commissionEligibility(client: Db, bookingId: number) {
  const t = await bookingTotals(client, bookingId);
  const eligible = t.status !== 'CANCELLED' && t.net > 0 && t.net >= t.token;
  return { eligible, reason: eligible ? '' : t.status === 'CANCELLED' ? 'The booking is cancelled' : `Net receipts (INR ${rupees(t.net)}) do not yet cover the booking token (INR ${rupees(t.token)})` };
}

/** After a payment is reversed: an approved but unpaid commission that is no longer eligible goes back to GENERATED. */
export async function recheckCommissions(client: Db, bookingId: number, userId: number | null) {
  const { eligible, reason } = await commissionEligibility(client, bookingId);
  if (eligible) return;
  const rows = (await client.query<any>("UPDATE commissions SET status='GENERATED',approved_at=NULL,approved_by=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id=$1 AND status='APPROVED' RETURNING id,amount", [bookingId])).rows;
  for (const row of rows) await commissionEvent(client, Number(row.id), userId, 'APPROVAL_WITHDRAWN', 'APPROVED', 'GENERATED', { amount: row.amount, reason });
}

/**
 * Generates the partner commission for a booking (once: commissions are
 * unique per partner and booking). The rate comes from the partner's slab for
 * this booking count, else the partner's default rate.
 */
export async function generateCommission(client: Db, bookingId: number, partnerId: number, quotedPrice: number | string, userId: number) {
  const bookingNumber = Number((await client.query<any>("SELECT COUNT(*)::int count FROM plot_bookings WHERE channel_partner_id=$1 AND status<>'CANCELLED'", [partnerId])).rows[0].count);
  const slab = (await client.query<any>('SELECT commission_type,commission_value FROM commission_slabs WHERE partner_id=$1 AND min_bookings<=$2 AND (max_bookings IS NULL OR max_bookings>=$2) ORDER BY min_bookings DESC LIMIT 1', [partnerId, bookingNumber])).rows[0];
  const rate = slab || (await client.query<any>('SELECT commission_type,commission_value FROM channel_partners WHERE id=$1', [partnerId])).rows[0];
  if (!rate) return null;
  const base = paise(quotedPrice);
  const amount = rate.commission_type === 'PERCENT' ? Math.round(base * Number(rate.commission_value) / 100) : paise(rate.commission_value);
  const row = (await client.query<any>(`INSERT INTO commissions(partner_id,booking_id,amount,base_amount,rate_type,rate_value) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT(partner_id,booking_id) DO NOTHING RETURNING *`, [partnerId, bookingId, rupees(amount), rupees(base), rate.commission_type, rate.commission_value])).rows[0];
  if (row) await commissionEvent(client, Number(row.id), userId, 'GENERATED', null, 'GENERATED', { amount: row.amount, reason: `${rate.commission_type === 'PERCENT' ? `${rate.commission_value}% of` : 'Fixed amount on'} agreement value INR ${rupees(base)}${slab ? ` (slab for booking #${bookingNumber})` : ''}` });
  return row || null;
}

/** A cancelled booking cancels unpaid commissions; a paid one is kept and marked for recovery. */
export async function cancelCommissions(client: Db, bookingId: number, userId: number, reason: string) {
  const rows = (await client.query<any>('SELECT * FROM commissions WHERE booking_id=$1 FOR UPDATE', [bookingId])).rows;
  const result = { cancelled: 0, recovery: 0 };
  for (const row of rows) {
    if (row.status === 'GENERATED' || row.status === 'APPROVED') {
      await client.query("UPDATE commissions SET status='CANCELLED',cancelled_at=CURRENT_TIMESTAMP,cancellation_reason=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1", [row.id, reason]);
      await commissionEvent(client, Number(row.id), userId, 'CANCELLED', row.status, 'CANCELLED', { amount: row.amount, reason });
      result.cancelled++;
    } else if (row.status === 'PAID' && row.recovery_status === 'NONE') {
      await client.query("UPDATE commissions SET recovery_status='PENDING',notes=TRIM(BOTH ' ' FROM notes||' Booking cancelled: '||$2),updated_at=CURRENT_TIMESTAMP WHERE id=$1", [row.id, reason]);
      await commissionEvent(client, Number(row.id), userId, 'RECOVERY_PENDING', 'PAID', 'PAID', { amount: row.amount, reason: `Booking cancelled after payout: ${reason}` });
      result.recovery++;
    }
  }
  return result;
}
