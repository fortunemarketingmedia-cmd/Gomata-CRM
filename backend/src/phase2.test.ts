import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import pg from 'pg';
import bcrypt from 'bcryptjs';

import { migrate, type Db } from './db.js';
import { createApp } from './app.js';
import { setHttpClient } from './services/integrations.js';
import { expireHolds } from './services/inventory-state.js';
import { patchOf } from './validation.js';
import { z } from 'zod';

/**
 * Phase 2 workflow tests. Each test rebuilds the isolated gomata_crm_test
 * schema, so nothing here touches live data.
 */
const testDatabaseUrl = (() => {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL or TEST_DATABASE_URL is required for PostgreSQL tests');
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = '/gomata_crm_test';
  return url.toString();
})();
const isolatedTestUrl=new URL(testDatabaseUrl);
if(!['127.0.0.1','localhost','::1'].includes(isolatedTestUrl.hostname)||isolatedTestUrl.pathname!=='/gomata_crm_test')throw new Error('Refusing destructive test setup outside local gomata_crm_test');
const pool = new pg.Pool({ connectionString: testDatabaseUrl, max: 12 });
after(async () => { setHttpClient(null); await pool.end(); });

type Agent = ReturnType<typeof request.agent>;
const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

async function setup() {
  process.env.NODE_ENV = 'test';
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await migrate(pool);
  await pool.query("UPDATE licence_limits SET seat_limit=100");
  const app = createApp(pool);
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email: 'admin@gomatavision.com', password: 'Gomata@123' });
  assert.equal(res.status, 200);
  return { db: pool as Db, app, agent, admin: res.body.user };
}

async function staff(db: Db, app: any, role: string, email: string, projectIds: number[] = []) {
  const user = (await db.query<any>('INSERT INTO users(name,email,role,password_hash) VALUES ($1,$2,$3,$4) RETURNING id', [`${role} User`, email, role, bcrypt.hashSync('Staff@12345', 4)])).rows[0];
  for (const projectId of projectIds) await db.query('INSERT INTO user_project_access(user_id,project_id) VALUES ($1,$2)', [user.id, projectId]);
  const agent = request.agent(app);
  assert.equal((await agent.post('/api/auth/login').send({ email, password: 'Staff@12345' })).status, 200);
  return { id: Number(user.id), agent };
}

const lead = (contact: string, extra: Record<string, unknown> = {}) => ({
  name: 'Asha Kulkarni', address: 'Kothrud, Pune', contact, referenceName: 'Walk-in', leadType: 'HOT', leadSource: 'WALK_IN',
  workflowStatus: 'NEW', remark: 'Enquiry at site office', enquiryDate: istToday(), enquiryTime: '11:00', followupDate: '', followupTime: '', ...extra
});

/** Project + plot + WON lead, ready to book. */
async function bookable(db: Db, agent: Agent, contact = '9811100001', plot: Record<string, unknown> = {}) {
  const project = (await agent.post('/api/inventory/projects').send({ name: `Project ${contact}`, location: 'Pune' })).body.project;
  const createdPlot = (await agent.post('/api/inventory/plots').send({ projectId: project.id, plotNumber: `P-${contact.slice(-3)}`, area: 1200, basePrice: 1000000, minimumToken: 100000, ...plot })).body.plot;
  const created = (await agent.post('/api/leads').send(lead(contact))).body.lead;
  await db.query("UPDATE leads SET workflow_status='WON',status='CONVERTED' WHERE id=$1", [created.id]);
  return { project, plot: createdPlot, lead: created };
}

const book = (agent: Agent, plotId: number, leadId: number, extra: Record<string, unknown> = {}) =>
  agent.post(`/api/inventory/plots/${plotId}/bookings`).send({ leadId, quotedPrice: 1000000, tokenAmount: 100000, tokenMode: 'UPI', bookingDate: istToday(), steps: [{ key: 'TOKEN', label: 'Token received' }], ...extra });

test('partial updates never apply schema defaults (Zod 4 regression)', () => {
  const schema = z.object({ name: z.string(), status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'), notes: z.string().default('') });
  assert.deepEqual(patchOf(schema).parse({ name: 'x' }), { name: 'x' });
  assert.equal(schema.partial().parse({ name: 'x' }).status, 'ACTIVE', 'plain .partial() still applies defaults, which is why patchOf exists');
});

test('leads: archive with reason, restore, repeat enquiry restores archived contact, reassignment moves reminders', async () => {
  const { db, app, agent } = await setup();
  const exec = await staff(db, app, 'SALESPERSON', 'exec@gomatavision.com');
  const created = (await agent.post('/api/leads').send(lead('9822200001'))).body.lead;
  assert.equal((await agent.post(`/api/leads/${created.id}/pipeline-transition`).send({ toStage: 'CONTACTED', remark: 'Answered', contactOutcome: 'INTERESTED' })).status, 200);
  const followup = await agent.post(`/api/leads/${created.id}/followups`).send({ scheduledAt: new Date(Date.now() + 3 * 3600000).toISOString(), remark: 'Call back' });
  assert.equal(followup.status, 201);
  // A second follow-up request reschedules instead of duplicating.
  assert.equal((await agent.post(`/api/leads/${created.id}/followups`).send({ scheduledAt: new Date(Date.now() + 5 * 3600000).toISOString(), remark: 'Call later' })).status, 201);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM followups WHERE lead_id=$1 AND status='PENDING'", [created.id])).rows[0].c), 1);

  const assigned = await agent.post(`/api/leads/${created.id}/assign`).send({ assignedTo: exec.id, reason: 'Territory' });
  assert.equal(assigned.status, 200);
  assert.equal(Number((await db.query("SELECT assigned_to FROM followups WHERE lead_id=$1 AND status='PENDING'", [created.id])).rows[0].assigned_to), exec.id);
  assert.equal((await exec.agent.get(`/api/leads/${created.id}`)).status, 200);
  assert.equal((await exec.agent.post(`/api/leads/${created.id}/assign`).send({ assignedTo: exec.id })).status, 403, 'executives cannot reassign');

  assert.equal((await agent.delete(`/api/leads/${created.id}`).send({ reason: 'Wrong number' })).status, 204);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM followups WHERE lead_id=$1 AND status='PENDING'", [created.id])).rows[0].c), 0, 'archiving cancels reminders');
  assert.equal((await agent.get('/api/leads')).body.leads.length, 0);
  assert.equal((await agent.get('/api/leads?archived=1')).body.leads.length, 1);
  const dup = await agent.post('/api/leads').send(lead('9822200001'));
  assert.equal(dup.status, 409);
  assert.equal(dup.body.archived, true);

  assert.equal((await agent.post(`/api/leads/${created.id}/restore`).send({})).status, 200);
  assert.equal((await agent.get('/api/leads')).body.leads.length, 1);
  await agent.delete(`/api/leads/${created.id}`).send({ reason: 'Archive again' });

  // A website enquiry from the archived contact restores the lead rather than creating a second one.
  const capture = await request(app).post('/api/leads/capture').send({ name: 'Asha K', phone: '9822200001', platform: 'WEBSITE', message: 'Still interested' });
  assert.ok([200, 201, 202].includes(capture.status), `capture status ${capture.status}`);
  assert.equal(Number((await db.query('SELECT COUNT(*) c FROM leads WHERE contact=$1', ['9822200001'])).rows[0].c), 1);
  assert.equal((await db.query('SELECT archived_at FROM leads WHERE id=$1', [created.id])).rows[0].archived_at, null);
});

test('leads: pagination, server CSV export is formula-safe, bulk assignment respects project access', async () => {
  const { db, app, agent } = await setup();
  const project = (await agent.post('/api/inventory/projects').send({ name: 'Green Acres', location: 'Pune' })).body.project;
  const elsewhere = (await agent.post('/api/inventory/projects').send({ name: 'Hill Top', location: 'Nashik' })).body.project;
  const inside = await staff(db, app, 'SALESPERSON', 'inside@gomatavision.com', [project.id]);
  // Staff with no project rows may work on every project (Phase 1 rule), so this one is limited to another project.
  const outside = await staff(db, app, 'SALESPERSON', 'outside@gomatavision.com', [elsewhere.id]);
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) ids.push((await agent.post('/api/leads').send(lead(`98333000${i}0`, { name: i === 0 ? '=HYPERLINK("x")' : `Lead ${i}`, projectName: 'Green Acres' }))).body.lead.id);
  const page = await agent.get('/api/leads?page=2&pageSize=2');
  assert.equal(page.body.total, 5);
  assert.equal(page.body.pages, 3);
  assert.equal(page.body.leads.length, 2);
  const csv = await agent.get('/api/leads/export');
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.ok(csv.text.includes(`'=HYPERLINK`), 'formula cells are neutralised');
  const refused = await agent.post('/api/leads/bulk-assign').send({ leadIds: ids, assignedTo: outside.id });
  assert.equal(refused.body.moved, 0, 'no access to the project');
  assert.equal(refused.body.skipped.length, 5);
  assert.equal((await agent.post('/api/leads/bulk-assign').send({ leadIds: ids, assignedTo: inside.id })).status, 200);
  assert.equal((await inside.agent.get('/api/leads')).body.leads.length, 5);
  assert.equal((await outside.agent.get('/api/leads')).body.leads.length, 0);
});

test('auto-assignment skips unavailable staff and staff without project access', async () => {
  const { db, app, agent } = await setup();
  const project = (await agent.post('/api/inventory/projects').send({ name: 'River View', location: 'Pune' })).body.project;
  const away = await staff(db, app, 'SALESPERSON', 'away@gomatavision.com', [project.id]);
  const ready = await staff(db, app, 'SALESPERSON', 'ready@gomatavision.com', [project.id]);
  const elsewhere = (await agent.post('/api/inventory/projects').send({ name: 'Hill Top', location: 'Nashik' })).body.project;
  await staff(db, app, 'SALESPERSON', 'noaccess@gomatavision.com', [elsewhere.id]);
  assert.equal((await agent.patch(`/api/staff/${away.id}`).send({ acceptingLeads: false })).status, 200);
  for (let i = 0; i < 3; i++) {
    const created = await agent.post('/api/leads').send(lead(`98444000${i}1`, { projectName: 'River View', autoAssign: true }));
    assert.equal(created.status, 201);
    assert.equal(Number(created.body.lead.assigned_to), ready.id);
  }
});

test('pipeline: invalid transitions refused, closing a lead cancels its reminders and open visits', async () => {
  const { db, agent } = await setup();
  const created = (await agent.post('/api/leads').send(lead('9855500001', { projectName: 'Any' }))).body.lead;
  assert.equal((await agent.post(`/api/leads/${created.id}/pipeline-transition`).send({ toStage: 'NEGOTIATION', remark: 'skip' })).status, 400, 'cannot jump from New to Negotiation');
  assert.equal((await agent.post(`/api/leads/${created.id}/pipeline-transition`).send({ toStage: 'CONTACTED', remark: 'ok', contactOutcome: 'INTERESTED' })).status, 200);
  const visit = await agent.post('/api/site-visits').send({ leadId: created.id, scheduledAt: new Date(Date.now() + 86400000).toISOString(), notes: 'Site tour' });
  assert.equal(visit.status, 201);
  // Scheduling again reschedules the same visit; no duplicate reminder.
  assert.equal((await agent.post('/api/site-visits').send({ leadId: created.id, scheduledAt: new Date(Date.now() + 2 * 86400000).toISOString() })).status, 201);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM site_visits WHERE lead_id=$1 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED')", [created.id])).rows[0].c), 1);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM followups WHERE lead_id=$1 AND status='PENDING'", [created.id])).rows[0].c), 1);
  assert.equal((await agent.post(`/api/leads/${created.id}/pipeline-transition`).send({ toStage: 'LOST', remark: 'Budget', lostReason: 'BUDGET_ISSUE' })).status, 200);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM followups WHERE lead_id=$1 AND status='PENDING'", [created.id])).rows[0].c), 0);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM site_visits WHERE lead_id=$1 AND status IN ('SCHEDULED','CONFIRMED','RESCHEDULED')", [created.id])).rows[0].c), 0);
});

test('site visits: no-show needs a reason and returns the lead to follow-up; closed visits cannot change', async () => {
  const { db, agent } = await setup();
  const created = (await agent.post('/api/leads').send(lead('9866600001'))).body.lead;
  const visit = (await agent.post('/api/site-visits').send({ leadId: created.id, scheduledAt: new Date(Date.now() + 3600000).toISOString() })).body.visit;
  assert.equal((await agent.patch(`/api/site-visits/${visit.id}`).send({ status: 'NO_SHOW' })).status, 400);
  assert.equal((await agent.patch(`/api/site-visits/${visit.id}`).send({ status: 'NO_SHOW', reason: 'Customer did not arrive' })).status, 200);
  const detail = (await agent.get(`/api/leads/${created.id}`)).body;
  assert.equal(detail.lead.workflow_status, 'FOLLOW_UP');
  assert.equal(detail.followups.filter((f: any) => f.status === 'PENDING').length, 1);
  assert.equal((await agent.patch(`/api/site-visits/${visit.id}`).send({ status: 'COMPLETED' })).status, 409);
  assert.equal((await agent.patch(`/api/site-visits/${visit.id}`).send({ feedback: 'Will call next week' })).status, 200, 'feedback can still be added');
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM audit_logs WHERE action='SITE_VISIT_UPDATED'")).rows[0].c), 2);
});

test('inventory: holds block other leads, expire, and are released with a reason', async () => {
  const { db, agent } = await setup();
  const { plot, lead: owner } = await bookable(db, agent, '9877700001');
  const other = (await agent.post('/api/leads').send(lead('9877700002'))).body.lead;
  await db.query("UPDATE leads SET workflow_status='WON',status='CONVERTED' WHERE id=$1", [other.id]);
  const hold = await agent.post(`/api/inventory/plots/${plot.id}/hold`).send({ leadId: owner.id, hours: 24, reason: 'Customer deciding' });
  assert.equal(hold.status, 201);
  assert.equal((await agent.post(`/api/inventory/plots/${plot.id}/hold`).send({ leadId: other.id, hours: 24, reason: 'Second' })).status, 409);
  assert.equal((await agent.get(`/api/inventory/plots/${plot.id}`)).body.plot.status, 'BLOCKED');
  assert.equal((await book(agent, plot.id, other.id)).status, 409, 'held for another lead');
  await db.query("UPDATE plot_holds SET held_until=CURRENT_TIMESTAMP-interval '1 minute' WHERE plot_id=$1", [plot.id]);
  await expireHolds(db);
  assert.equal((await agent.get(`/api/inventory/plots/${plot.id}`)).body.plot.status, 'AVAILABLE');
  assert.equal((await db.query('SELECT status FROM plot_holds WHERE plot_id=$1', [plot.id])).rows[0].status, 'EXPIRED');
  assert.equal((await agent.post(`/api/inventory/plots/${plot.id}/hold`).send({ leadId: other.id, hours: 24, reason: 'Now free' })).status, 201);
  assert.equal((await agent.delete(`/api/inventory/plots/${plot.id}/hold`).send({ reason: 'Customer withdrew' })).status, 204);
  assert.equal((await db.query("SELECT release_reason FROM plot_holds WHERE plot_id=$1 AND status='RELEASED'", [plot.id])).rows[0].release_reason, 'Customer withdrew');
});

test('inventory: multiple investors share a plot without exceeding 100% ownership; simultaneous bookings cannot over-allocate', async () => {
  const { db, agent } = await setup();
  const { plot, lead: a } = await bookable(db, agent, '9888800001', { maxInvestors: 4 });
  const leads = [a];
  for (const contact of ['9888800002', '9888800003', '9888800004']) {
    const l = (await agent.post('/api/leads').send(lead(contact))).body.lead;
    await db.query("UPDATE leads SET workflow_status='WON',status='CONVERTED' WHERE id=$1", [l.id]);
    leads.push(l);
  }
  assert.equal((await book(agent, plot.id, a.id, { ownershipPercent: 50 })).status, 201);
  assert.equal((await agent.get(`/api/inventory/plots/${plot.id}`)).body.plot.status, 'PARTIAL');
  assert.equal((await book(agent, plot.id, a.id, { ownershipPercent: 10 })).status, 409, 'same lead cannot book the same plot twice');
  // Three investors race for the remaining 50% at 30% each: at most one can win.
  const results = await Promise.all(leads.slice(1).map(l => book(agent, plot.id, l.id, { ownershipPercent: 30 })));
  assert.equal(results.filter(r => r.status === 201).length, 1, results.map(r => `${r.status}:${r.body.error}`).join(', '));
  const total = Number((await db.query("SELECT SUM(ownership_percent) s FROM plot_bookings WHERE plot_id=$1 AND status<>'CANCELLED'", [plot.id])).rows[0].s);
  assert.equal(total, 80);
  const loser = leads.slice(1).find((_, i) => results[i].status !== 201)!;
  assert.equal((await book(agent, plot.id, loser.id, { ownershipPercent: 25 })).status, 409, 'only 20% is left');
  assert.equal((await book(agent, plot.id, loser.id, { ownershipPercent: 20 })).status, 201);
  assert.equal((await agent.get(`/api/inventory/plots/${plot.id}`)).body.plot.status, 'RESERVED');
  // Database constraint backs the API: a direct insert past 100% fails.
  await assert.rejects(db.query("INSERT INTO plot_bookings(plot_id,lead_id,customer_name,quoted_price,booking_date,created_by,ownership_percent) SELECT $1,id,'x',1,CURRENT_DATE,1,5 FROM leads WHERE contact='9888800001'", [plot.id]));
});

test('payments: balance cap, idempotency, duplicate references, concurrent payments, reversal with replacement', async () => {
  const { db, agent } = await setup();
  const { plot, lead: l } = await bookable(db, agent, '9899900001');
  const booking = (await book(agent, plot.id, l.id, { tokenReference: 'UPI-TOKEN-1' })).body.booking;
  assert.equal(booking.status, 'ACTIVE');
  const pay = (amount: number, extra: Record<string, unknown> = {}, key?: string) => {
    const r = agent.post(`/api/inventory/bookings/${booking.id}/payments`);
    if (key) r.set('Idempotency-Key', key);
    return r.send({ amount, paidAt: istToday(), mode: 'BANK_TRANSFER', ...extra });
  };
  assert.equal((await pay(950000)).status, 409, 'more than the 9,00,000 balance');
  assert.equal((await pay(10.005)).status, 400, 'at most two decimals');
  const first = await pay(200000, { reference: 'NEFT-1' }, 'key-1');
  assert.equal(first.status, 201);
  const replay = await pay(200000, { reference: 'NEFT-1' }, 'key-1');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal((await pay(1000, { reference: 'NEFT-1' })).status, 409, 'duplicate reference');
  // Two payments of 4,00,000 race for a 7,00,000 balance: only one may be recorded.
  const racing = await Promise.all([pay(400000, { reference: 'R-1' }), pay(400000, { reference: 'R-2' })]);
  assert.equal(racing.filter(r => r.status === 201).length, 1, racing.map(r => r.status).join(','));
  let detail = (await agent.get(`/api/inventory/bookings/${booking.id}`)).body;
  assert.equal(Number(detail.booking.net_received), 700000);
  assert.equal(Number(detail.booking.outstanding_balance), 300000);

  const wrong = detail.payments.find((p: any) => p.reference === 'NEFT-1');
  assert.equal((await agent.post(`/api/inventory/payments/${wrong.id}/reverse`).send({ reason: 'x' })).status, 400, 'reason required');
  const reversed = await agent.post(`/api/inventory/payments/${wrong.id}/reverse`).send({ reason: 'Amount entered wrongly', replacement: { amount: 250000, paidAt: istToday(), mode: 'BANK_TRANSFER', reference: 'NEFT-1-CORRECTED' } });
  assert.equal(reversed.status, 200, reversed.body.error);
  assert.equal((await agent.post(`/api/inventory/payments/${wrong.id}/reverse`).send({ reason: 'Again please' })).status, 409, 'already reversed');
  detail = (await agent.get(`/api/inventory/bookings/${booking.id}`)).body;
  assert.equal(Number(detail.booking.net_received), 750000);
  assert.equal(detail.payments.length, 4, 'reversed payment kept for history');
  await assert.rejects(db.query('DELETE FROM booking_payments WHERE id=$1', [wrong.id]), 'payments cannot be deleted');
  // Pay the rest: booking completes and the plot is sold.
  assert.equal((await pay(250000, { reference: 'FINAL' })).status, 201);
  assert.equal((await agent.get(`/api/inventory/bookings/${booking.id}`)).body.booking.status, 'COMPLETED');
  assert.equal((await agent.get(`/api/inventory/plots/${plot.id}`)).body.plot.status, 'SOLD');
  const receipt = await agent.get(`/api/inventory/payments/${wrong.id}/receipt`);
  assert.equal(receipt.status, 200);
  assert.match(receipt.headers['content-type'], /pdf/);
  assert.equal((await agent.get(`/api/inventory/bookings/${booking.id}/demand-notice`)).status, 409, 'nothing due on a fully paid booking');
});

test('bookings: cancellation needs reason and confirmation, releases the plot, cancels or recovers commissions, keeps history', async () => {
  const { db, agent } = await setup();
  const { plot, lead: l } = await bookable(db, agent, '9810000001');
  const partner = (await agent.post('/api/channel-partners').send({ name: 'Prime Realty', phone: '9810000099', commissionType: 'PERCENT', commissionValue: 2 })).body.partner;
  await db.query("UPDATE channel_partners SET verification_status='VERIFIED' WHERE id=$1", [partner.id]);
  await db.query('UPDATE leads SET channel_partner_id=$1 WHERE id=$2', [partner.id, l.id]);
  const booking = (await book(agent, plot.id, l.id, { channelPartnerId: partner.id })).body.booking;
  const commission = (await db.query('SELECT * FROM commissions WHERE booking_id=$1', [booking.id])).rows[0];
  assert.equal(Number(commission.amount), 20000);
  assert.equal((await agent.patch(`/api/commissions/${commission.id}`).send({ status: 'APPROVED' })).status, 200);
  assert.equal((await agent.patch(`/api/commissions/${commission.id}`).send({ status: 'PAID', reference: 'UTR-77' })).status, 200);
  assert.equal((await agent.post(`/api/inventory/bookings/${booking.id}/cancel`).send({ reason: 'Customer withdrew' })).status, 400, 'confirmation required');
  assert.equal((await agent.post(`/api/inventory/bookings/${booking.id}/cancel`).send({ reason: 'no', confirm: true })).status, 400, 'reason required');
  assert.equal((await agent.post(`/api/inventory/bookings/${booking.id}/cancel`).send({ reason: 'Customer withdrew', confirm: true, refund: { amount: 200000, mode: 'BANK_TRANSFER', refundedAt: istToday() } })).status, 409, 'refund above amount received');
  const cancelled = await agent.post(`/api/inventory/bookings/${booking.id}/cancel`).send({ reason: 'Customer withdrew', confirm: true, refund: { amount: 90000, mode: 'BANK_TRANSFER', reference: 'RF-1', refundedAt: istToday() } });
  assert.equal(cancelled.status, 200, cancelled.body.error);
  assert.equal((await agent.get(`/api/inventory/plots/${plot.id}`)).body.plot.status, 'AVAILABLE');
  const after = (await db.query('SELECT * FROM commissions WHERE id=$1', [commission.id])).rows[0];
  assert.equal(after.status, 'PAID');
  assert.equal(after.recovery_status, 'PENDING');
  assert.equal((await agent.patch(`/api/commissions/${commission.id}`).send({ recoveryStatus: 'RECOVERED', reference: 'ADJ-1' })).status, 200);
  const detail = (await agent.get(`/api/inventory/bookings/${booking.id}`)).body;
  assert.equal(detail.booking.status, 'CANCELLED');
  assert.equal(Number(detail.booking.net_received), 10000);
  assert.ok(detail.events.some((e: any) => e.event_type === 'CANCELLED'));
  assert.equal((await db.query('SELECT workflow_status FROM leads WHERE id=$1', [l.id])).rows[0].workflow_status, 'NEGOTIATION');
  assert.equal((await agent.post(`/api/inventory/bookings/${booking.id}/payments`).send({ amount: 1000, paidAt: istToday(), mode: 'CASH' })).status, 409, 'no payments on a cancelled booking');
  const events = (await agent.get(`/api/commissions/${commission.id}/events`)).body.events.map((e: any) => e.event_type);
  for (const type of ['APPROVED', 'PAID', 'RECOVERED']) assert.ok(events.includes(type), `${type} in ${events}`);
});

test('commissions: approval waits for the token, reversal of the token withdraws approval, one commission per booking', async () => {
  const { db, agent } = await setup();
  const { plot, lead: l } = await bookable(db, agent, '9820000001');
  const partner = (await agent.post('/api/channel-partners').send({ name: 'Slab Realty', phone: '9820000099', commissionType: 'PERCENT', commissionValue: 1 })).body.partner;
  await db.query('UPDATE leads SET channel_partner_id=$1 WHERE id=$2', [partner.id, l.id]);
  const booking = (await book(agent, plot.id, l.id, { tokenAmount: 0, channelPartnerId: partner.id })).body.booking;
  assert.equal(booking.status, 'TOKEN_PENDING');
  const commission = (await db.query('SELECT * FROM commissions WHERE booking_id=$1', [booking.id])).rows[0];
  assert.equal((await agent.patch(`/api/commissions/${commission.id}`).send({ status: 'APPROVED' })).status, 409, 'nothing received yet');
  const payment = (await agent.post(`/api/inventory/bookings/${booking.id}/payments`).send({ amount: 100000, paidAt: istToday(), mode: 'UPI', reference: 'TOK' })).body.payment;
  assert.equal((await agent.patch(`/api/commissions/${commission.id}`).send({ status: 'APPROVED' })).status, 200);
  assert.equal((await agent.post(`/api/inventory/payments/${payment.id}/reverse`).send({ reason: 'Cheque bounced' })).status, 200);
  assert.equal((await db.query('SELECT status FROM commissions WHERE id=$1', [commission.id])).rows[0].status, 'GENERATED');
  assert.equal((await agent.get(`/api/inventory/bookings/${booking.id}`)).body.booking.status, 'TOKEN_PENDING');
  await assert.rejects(db.query("INSERT INTO commissions(partner_id,booking_id,amount,status) VALUES ($1,$2,1,'GENERATED')", [partner.id, booking.id]), 'unique commission per booking');
});

test('partner portal: partners see only their own leads and commissions; existing customers cannot be claimed', async () => {
  const { db, app, agent } = await setup();
  const make = async (name: string, phone: string, email: string) => {
    const p = (await agent.post('/api/channel-partners').send({ name, phone, email, password: 'Partner@12345' })).body.partner;
    const a = request.agent(app);
    assert.equal((await a.post('/api/partner-auth/login').send({ email, password: 'Partner@12345' })).status, 200);
    return { id: p.id, agent: a };
  };
  const one = await make('One Realty', '9830000001', 'one@partner.test');
  const two = await make('Two Realty', '9830000002', 'two@partner.test');
  const submit = (p: { agent: Agent }, contact: string) => p.agent.post('/api/partner/leads').send({ name: 'Buyer', contact, city: 'Pune', remark: 'Interested in plots', address: '' });
  assert.equal((await submit(one, '9830000111')).status, 201);
  assert.equal((await submit(one, '9830000111')).status, 409);
  assert.equal((await submit(two, '9830000111')).status, 409, 'cannot claim another partner’s customer');
  await agent.post('/api/leads').send(lead('9830000222'));
  assert.equal((await submit(two, '9830000222')).status, 409, 'cannot claim an existing CRM customer');
  assert.equal((await one.agent.get('/api/partner/dashboard')).body.leads.length, 1);
  assert.equal((await two.agent.get('/api/partner/dashboard')).body.leads.length, 0);
  assert.equal((await one.agent.get('/api/leads')).status, 401, 'partner sessions cannot reach staff APIs');
  const lockedUntil = (await db.query("SELECT partner_lock_until FROM leads WHERE contact='9830000111'")).rows[0].partner_lock_until;
  assert.ok(lockedUntil && new Date(lockedUntil) > new Date());
});

test('campaigns: spend from expenses, CPL and ROI are not inflated by joins', async () => {
  const { db, agent } = await setup();
  const campaign = (await agent.post('/api/campaigns').send({ name: 'Diwali', platform: 'META', budget: 100000, status: 'ACTIVE' })).body.campaign;
  assert.equal((await agent.post(`/api/campaigns/${campaign.id}/expenses`).send({ amount: 20000, spentOn: istToday(), description: 'Week 1' })).status, 201);
  assert.equal((await agent.post(`/api/campaigns/${campaign.id}/expenses`).send({ amount: 5000, spentOn: '2999-01-01', description: 'Future' })).status, 400);
  const { plot, lead: l } = await bookable(db, agent, '9840000001');
  await db.query('UPDATE leads SET campaign_id=$1 WHERE id=$2', [campaign.id, l.id]);
  const second = (await agent.post('/api/leads').send(lead('9840000002'))).body.lead;
  await db.query('UPDATE leads SET campaign_id=$1 WHERE id=$2', [campaign.id, second.id]);
  const booking = (await book(agent, plot.id, l.id, { campaignId: campaign.id })).body.booking;
  await agent.post(`/api/inventory/bookings/${booking.id}/payments`).send({ amount: 100000, paidAt: istToday(), mode: 'UPI', reference: 'C1' });
  await agent.post(`/api/inventory/bookings/${booking.id}/payments`).send({ amount: 100000, paidAt: istToday(), mode: 'UPI', reference: 'C2' });
  const metrics = (await agent.get('/api/campaigns')).body.campaigns.find((c: any) => Number(c.id) === Number(campaign.id));
  assert.equal(Number(metrics.leads), 2);
  assert.equal(Number(metrics.spend), 20000);
  assert.equal(Number(metrics.cost_per_lead), 10000);
  assert.equal(Number(metrics.revenue), 1000000, 'revenue counted once despite several payments');
  assert.equal(Number(metrics.collected), 300000);
});

test('integrations: website webhook needs the secret, duplicates are recognised, status only becomes connected after a real event', async () => {
  const { db, app, agent } = await setup();
  assert.equal((await request(app).post('/api/webhooks/WEBSITE').send({ name: 'x', phone: '9850000001' })).status, 404, 'disabled integration');
  const saved = await agent.put('/api/integrations/WEBSITE').send({ enabled: true, displayName: 'Website form', webhookSecret: 'website-secret-123' });
  assert.equal(saved.status, 200, saved.body.error);
  assert.equal(saved.body.integration.status, 'CONFIGURED');
  assert.equal((await request(app).post('/api/webhooks/WEBSITE').set('x-webhook-secret', 'wrong-secret').send({ name: 'x', phone: '9850000001' })).status, 401);
  const ok = await request(app).post('/api/webhooks/WEBSITE').set('x-webhook-secret', 'website-secret-123').send({ eventId: 'form-1', name: 'Web Buyer', phone: '9850000001', message: 'Call me' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const again = await request(app).post('/api/webhooks/WEBSITE').set('x-webhook-secret', 'website-secret-123').send({ eventId: 'form-1', name: 'Web Buyer', phone: '9850000001' });
  assert.equal(again.body.duplicate, true);
  assert.equal(Number((await db.query("SELECT COUNT(*) c FROM leads WHERE contact='9850000001'")).rows[0].c), 1);
  const list = (await agent.get('/api/integrations')).body.integrations.find((i: any) => i.provider === 'WEBSITE');
  assert.equal(list.status, 'CONNECTED');
  assert.equal(JSON.stringify(list).includes('website-secret-123'), false, 'secrets never returned');
});

test('integrations: Meta lead webhook verifies the signature, fetches the lead from Graph, and retries temporary failures', async () => {
  const { db, app, agent } = await setup();
  const appSecret = 'meta-app-secret-abc';
  assert.equal((await agent.put('/api/integrations/META').send({ enabled: true, displayName: 'Meta Lead Ads', secrets: { appSecret, verifyToken: 'verify-me-123', accessToken: 'page-token-xyz' } })).status, 200);
  assert.equal((await request(app).get('/api/webhooks/META?hub.mode=subscribe&hub.verify_token=verify-me-123&hub.challenge=42')).text, '42');
  assert.equal((await request(app).get('/api/webhooks/META?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42')).status, 403);
  let fail = true;
  const calls: string[] = [];
  setHttpClient(async url => {
    calls.push(url);
    if (fail) return { status: 500, json: { error: { message: 'Temporary Graph error' } } };
    return { status: 200, json: { id: 'L-1', platform: 'fb', field_data: [{ name: 'full_name', values: ['Meta Buyer'] }, { name: 'phone_number', values: ['+919860000001'] }, { name: 'budget', values: ['50 lakh'] }] } };
  });
  const body = JSON.stringify({ object: 'page', entry: [{ id: 'PAGE', changes: [{ field: 'leadgen', value: { leadgen_id: 'L-1', form_id: 'F-1' } }] }] });
  const sign = (secret: string) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.equal((await request(app).post('/api/webhooks/META').set('content-type', 'application/json').set('x-hub-signature-256', sign('wrong')).send(body)).status, 401);
  const first = await request(app).post('/api/webhooks/META').set('content-type', 'application/json').set('x-hub-signature-256', sign(appSecret)).send(body);
  assert.equal(first.status, 200);
  const event = (await db.query("SELECT * FROM webhook_events WHERE provider='META'")).rows[0];
  assert.equal(event.status, 'FAILED');
  assert.ok(event.next_retry_at, 'temporary failure scheduled for retry');
  assert.notEqual((await agent.get('/api/integrations')).body.integrations.find((i: any) => i.provider === 'META').status, 'CONNECTED');
  fail = false;
  const retried = await agent.post(`/api/integrations/events/${event.id}/retry`).send({});
  assert.equal(retried.status, 200);
  const created = (await db.query("SELECT * FROM leads WHERE contact LIKE '%9860000001'")).rows[0];
  assert.equal(created.name, 'Meta Buyer');
  assert.ok(calls.every(url => url.includes('/L-1?')));
  assert.equal((await agent.get('/api/integrations')).body.integrations.find((i: any) => i.provider === 'META').status, 'CONNECTED');
  setHttpClient(null);
});

test('integrations: WhatsApp messages are never shown as sent when the integration is not configured', async () => {
  const { db, agent } = await setup();
  const created = (await agent.post('/api/leads').send(lead('9870000001'))).body.lead;
  const res = await agent.post(`/api/leads/${created.id}/whatsapp`).send({ message: 'Hello from Gomata' });
  assert.ok([200, 201, 409, 503].includes(res.status), `${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.sent, false);
  const stored = (await db.query('SELECT delivery_status status,error FROM whatsapp_messages WHERE lead_id=$1', [created.id])).rows[0];
  assert.equal(stored.status, 'FAILED');
  assert.match(stored.error, /Not sent/);
});

test('password recovery answers identically for known and unknown addresses', async () => {
  const { app } = await setup();
  const time = async (email: string) => { const t = Date.now(); const r = await request(app).post('/api/auth/forgot-password').send({ email }); return { ms: Date.now() - t, body: r.body, status: r.status }; };
  const known = await time('admin@gomatavision.com');
  const unknown = await time('nobody@example.com');
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, unknown.body);
  assert.ok(known.ms >= 380 && unknown.ms >= 380, `${known.ms} / ${unknown.ms}`);
  assert.ok(Math.abs(known.ms - unknown.ms) < 400, `${known.ms} / ${unknown.ms}`);
});

test('notifications are not duplicated for the same unread event', async () => {
  const { db, agent, admin } = await setup();
  const { notifyOnce } = await import('./services/workflow.js');
  await notifyOnce(db, admin.id, 'LEAD', 'Hold expired', 'Plot P-1', '/inventory/plots/1');
  await notifyOnce(db, admin.id, 'LEAD', 'Hold expired', 'Plot P-1', '/inventory/plots/1');
  const list = (await agent.get('/api/notifications')).body;
  assert.equal(list.notifications.filter((n: any) => n.title === 'Hold expired').length, 1);
});

test('booking steps can be completed, skipped and reopened', async () => {
  const { db, agent } = await setup();
  const ready = await bookable(db, agent);
  const booking = await book(agent, ready.plot.id, ready.lead.id);
  assert.equal(booking.status, 201);
  const step = (await db.query('SELECT id FROM booking_steps ORDER BY id LIMIT 1')).rows[0];
  for (const status of ['COMPLETED', 'SKIPPED', 'PENDING', 'COMPLETED']) {
    const result = await agent.patch(`/api/inventory/booking-steps/${step.id}`).send({ status, notes: '' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.step.status, status);
    assert.equal(Boolean(result.body.step.completed_at), status === 'COMPLETED');
  }
});

test('the first recorded call moves a new lead to Contacted, so a follow-up can be scheduled', async () => {
  const { db, app, agent } = await setup();
  const seller = await staff(db, app, 'SALESPERSON', 'caller@example.com');
  const created = (await agent.post('/api/leads').send(lead('9811100077'))).body.lead;
  await db.query('UPDATE leads SET assigned_to=$1 WHERE id=$2', [seller.id, created.id]);
  const followup = { scheduledAt: new Date(Date.now() + 3600_000).toISOString(), remark: 'Call again' };
  assert.equal((await seller.agent.post(`/api/leads/${created.id}/followups`).send(followup)).status, 400);
  assert.equal((await seller.agent.post(`/api/leads/${created.id}/calls`).send({ outcome: 'CALL_LATER', remark: 'Busy now' })).status, 201);
  const row = (await db.query('SELECT workflow_status,contact_outcome,first_contacted_at,last_contact_at FROM leads WHERE id=$1', [created.id])).rows[0];
  assert.equal(row.workflow_status, 'CONTACTED');
  assert.equal(row.contact_outcome, 'CALL_LATER');
  assert.ok(row.first_contacted_at && row.last_contact_at);
  assert.equal((await seller.agent.post(`/api/leads/${created.id}/followups`).send(followup)).status, 201);
  // Later calls are kept in the history and never move the lead back.
  assert.equal((await seller.agent.post(`/api/leads/${created.id}/calls`).send({ outcome: 'INTERESTED', remark: 'Wants a visit' })).status, 201);
  assert.equal((await db.query('SELECT workflow_status FROM leads WHERE id=$1', [created.id])).rows[0].workflow_status, 'FOLLOW_UP');
});

test('the e-mail test reaches the e-mail check, and a receptionist gets only the enquiry form defaults', async () => {
  const { db, app, agent } = await setup();
  const result = await agent.post('/api/integrations/email/test').send({});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(typeof result.body.ok, 'boolean');
  const desk = await staff(db, app, 'RECEPTIONIST', 'desk@example.com');
  assert.equal((await desk.agent.get('/api/settings')).status, 403, 'workspace settings stay closed to reception');
  const defaults = (await desk.agent.get('/api/reception/enquiries')).body.formDefaults;
  assert.deepEqual(Object.keys(defaults).sort(), ['allow_backdated_entries', 'default_lead_source', 'default_lead_type']);
});
