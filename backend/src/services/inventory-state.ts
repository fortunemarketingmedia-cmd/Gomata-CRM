import type { Db } from '../db.js';

/**
 * Plot availability is derived, never typed in by hand, so it cannot drift
 * from the bookings and holds that justify it. Precedence:
 *
 *   1. status_override (BLOCKED or SOLD) set by a manager
 *   2. fully allocated and every allocation COMPLETED       → SOLD
 *   3. fully allocated                                      → RESERVED
 *   4. an active, unexpired hold                            → BLOCKED
 *   5. partly allocated                                     → PARTIAL
 *   6. otherwise                                            → AVAILABLE
 *
 * "Fully allocated" means the investor slots (max_investors) are used up or
 * the ownership shares of active bookings add up to 100%. Cancelled bookings
 * never count. The allocation limits themselves are enforced by the
 * gomata_check_plot_allocation trigger (migration 003), so two simultaneous
 * bookings cannot over-allocate a plot even if both pass the API checks.
 */
export async function refreshPlotStatus(client: Db, plotId: number) {
  const row = (await client.query<any>(`
    SELECT pl.id,pl.status,pl.status_override,pl.max_investors,
      COUNT(b.id) FILTER (WHERE b.status<>'CANCELLED')::int allocations,
      COUNT(b.id) FILTER (WHERE b.status='COMPLETED')::int completed,
      COALESCE(SUM(b.ownership_percent) FILTER (WHERE b.status<>'CANCELLED'),0)::numeric owned,
      EXISTS(SELECT 1 FROM plot_holds h WHERE h.plot_id=pl.id AND h.status='ACTIVE' AND h.held_until>CURRENT_TIMESTAMP) held
    FROM plots pl LEFT JOIN plot_bookings b ON b.plot_id=pl.id WHERE pl.id=$1 GROUP BY pl.id`, [plotId])).rows[0];
  if (!row) return null;
  const full = row.allocations > 0 && (row.allocations >= Number(row.max_investors) || Number(row.owned) >= 99.995);
  const status = row.status_override
    || (full && row.completed === row.allocations ? 'SOLD'
      : full ? 'RESERVED'
      : row.held ? 'BLOCKED'
      : row.allocations > 0 ? 'PARTIAL'
      : 'AVAILABLE');
  if (status !== row.status) await client.query('UPDATE plots SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2', [status, plotId]);
  return status as string;
}

/** Marks lapsed holds EXPIRED and recomputes the affected plots. Safe to run repeatedly and concurrently. */
export async function expireHolds(client: Db) {
  const expired = (await client.query<{ plot_id: number; id: number; lead_id: number | null }>(
    "UPDATE plot_holds SET status='EXPIRED',released_at=CURRENT_TIMESTAMP,release_reason='Hold period ended' WHERE status='ACTIVE' AND held_until<=CURRENT_TIMESTAMP RETURNING id,plot_id,lead_id"
  )).rows;
  for (const hold of expired) {
    await refreshPlotStatus(client, Number(hold.plot_id));
    if (hold.lead_id) {
      const owner = (await client.query<any>('SELECT l.assigned_to,pl.plot_number FROM leads l JOIN plots pl ON pl.id=$2 WHERE l.id=$1', [hold.lead_id, hold.plot_id])).rows[0];
      if (owner) await client.query("INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,'Plot hold expired',$2,'HOLD_EXPIRED',$3) ON CONFLICT DO NOTHING", [owner.assigned_to, `The hold on plot ${owner.plot_number} has expired and the plot is available again`, `/inventory/plots/${hold.plot_id}`]);
    }
  }
  return expired.length;
}
