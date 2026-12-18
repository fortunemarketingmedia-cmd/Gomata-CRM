/**
 * Phase 1 security and integrity tests: access policy coverage, the role
 * matrix with direct API bypass attempts, record-level restrictions, staff
 * lifecycle and session revocation, login lockout, password reset tokens,
 * public data leakage, audit logging, migrations on legacy data and the
 * reminder job.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import type { Express } from 'express';

import { migrate, type Db } from './db.js';
import { createApp } from './app.js';
import { findRule, policyRules } from './security/policy.js';
import { can, ROLES } from './security/permissions.js';
import { maskAadhaar, maskPan, presentPartner } from './security/masking.js';
import { parseUpload } from './services/documents.js';
import { passwordSchema } from './security/passwords.js';
import { setMailTransport, type Mail } from './services/mailer.js';
import { createDueNotifications, runReminderSweep } from './jobs/reminders.js';
import { runMigrations } from './migrations/index.js';

const testDatabaseUrl = (() => {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL or TEST_DATABASE_URL is required for PostgreSQL tests');
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = '/gomata_crm_test';
  return url.toString();
})();
const pool = new pg.Pool({ connectionString: testDatabaseUrl });
const db = pool as Db;
after(async () => { setMailTransport(null); await pool.end(); });

let app: Express;
const mails: Mail[] = [];
beforeEach(() => { mails.length = 0; setMailTransport(null); });

async function freshDatabase() {
  process.env.NODE_ENV = 'test';
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await migrate(pool);
  app = createApp(pool);
}

const PASSWORD = 'Strong-pass-2026';
async function addUser(name: string, email: string, role: string) {
  return Number((await db.query<{ id: number }>('INSERT INTO users(name,email,password_hash,role) VALUES ($1,$2,$3,$4) RETURNING id', [name, email, bcrypt.hashSync(PASSWORD, 4), role])).rows[0].id);
}
async function signIn(email: string, password = PASSWORD) {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/login').send({ email, password });
  assert.equal(response.status, 200, `login for ${email}: ${JSON.stringify(response.body)}`);
  return agent;
}
const admin = () => signIn('admin@gomatavision.com', 'Gomata@123');
const tokenFrom = (text: string) => /token=([A-Za-z0-9_-]+)/.exec(text)?.[1] || '';
const lead = (contact: string, extra: Record<string, unknown> = {}) => ({ name: 'Customer ' + contact.slice(-4), address: 'Pune', contact, referenceName: 'Walk-in desk', leadType: 'WARM', leadSource: 'WALK_IN', workflowStatus: 'NEW', enquiryDate: '2026-12-01', enquiryTime: '10:00', remark: 'Initial enquiry', ...extra });

/** Every route the app registers must have an explicit policy rule (deny by default). */
test('every registered API route has an access policy rule and no rule is stale', async () => {
  const probe = createApp(pool);
  const stack = (probe as any)._router.stack as any[];
  const routes = stack.filter(layer => layer.route).flatMap(layer => Object.keys(layer.route.methods).filter(method => method !== '_all').map(method => ({ method: method.toUpperCase(), path: String(layer.route.path) })));
  const apiRoutes = routes.filter(route => route.path.startsWith('/api/'));
  assert.ok(apiRoutes.length > 100, `expected the full route table, found ${apiRoutes.length}`);
  const sample = (path: string) => path.replace(/:[a-zA-Z]+/g, '1');
  const missing = apiRoutes.filter(route => !findRule(route.method, sample(route.path)));
  assert.deepEqual(missing, [], 'routes without a policy rule');
  const stale = policyRules.filter(rule => !apiRoutes.some(route => route.method === rule.method && rule.pattern.test(sample(route.path))));
  assert.deepEqual(stale.map(rule => `${rule.method} ${rule.path}`), [], 'policy rules for routes that do not exist');
  for (const rule of policyRules) {
    if (rule.access === 'public') assert.ok(/^\/api\/(health|auth\/(login|forgot-password|reset-password)|partner-auth\/(login|forgot-password|reset-password)|public\/|leads\/capture|webhooks\/)/.test(rule.path), `unexpected public route ${rule.method} ${rule.path}`);
  }
});

test('permission matrix, masking, password and upload helpers', () => {
  assert.equal(can('ADMIN', 'staff.manage'), true);
  assert.equal(can('MANAGER', 'staff.manage'), false);
  assert.equal(can('MANAGER', 'staff.view'), true);
  assert.equal(can('MANAGER', 'audit.view'), false);
  assert.equal(can('MANAGER', 'integrations.manage'), false);
  assert.equal(can('SALES_EXECUTIVE', 'payments.record'), true);
  assert.equal(can('SALES_EXECUTIVE', 'bookings.view_all'), false);
  assert.equal(can('GRE_EXECUTIVE', 'bookings.view'), false);
  assert.equal(can('GRE_EXECUTIVE', 'partners.view'), false);
  assert.equal(can('UNKNOWN', 'dashboard.view'), false);
  assert.deepEqual([...ROLES], ['ADMIN', 'MANAGER', 'GRE_EXECUTIVE', 'SALES_EXECUTIVE']);
  assert.equal(maskAadhaar('123456789012'), 'XXXX XXXX 9012');
  assert.equal(maskPan('ABCDE1234F'), 'ABCXXXX34F');
  const shown = presentPartner({ id: 1, password_hash: 'secret', aadhaar_number: '123456789012', pan_number: 'ABCDE1234F', failed_login_count: 2 });
  assert.equal('password_hash' in shown, false);
  assert.equal('failed_login_count' in shown, false);
  assert.equal(shown.aadhaar_number, 'XXXX XXXX 9012');
  assert.equal(shown.pan_number, 'ABCXXXX34F');
  assert.equal(shown.has_portal_access, true);
  assert.equal(presentPartner({ pan_number: 'ABCDE1234F' }, { fullPan: true }).pan_number, 'ABCDE1234F');
  const pdf = parseUpload({ documentType: 'KYC', fileName: '../../etc/x.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') });
  assert.equal(pdf.fileName, 'x.pdf');
  assert.throws(() => parseUpload({ documentType: 'KYC', fileName: 'a.html', mimeType: 'text/html', data: Buffer.from('<html>').toString('base64') }), /not allowed/);
  assert.throws(() => parseUpload({ documentType: 'KYC', fileName: 'a.png', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') }), /extension/);
  assert.throws(() => parseUpload({ documentType: 'KYC', fileName: 'a.pdf', mimeType: 'application/pdf', data: Buffer.from('MZ executable').toString('base64') }), /contents/);
});

test('roles are enforced on every module and direct API requests cannot bypass them', async () => {
  await freshDatabase();
  const adminAgent = await admin();
  await addUser('Manager', 'manager@example.com', 'MANAGER');
  await addUser('Reception', 'gre@example.com', 'GRE_EXECUTIVE');
  const salesA = await addUser('Sales A', 'sales.a@example.com', 'SALES_EXECUTIVE');
  await addUser('Sales B', 'sales.b@example.com', 'SALES_EXECUTIVE');
  const manager = await signIn('manager@example.com');
  const gre = await signIn('gre@example.com');
  const sellerA = await signIn('sales.a@example.com');
  const sellerB = await signIn('sales.b@example.com');

  // Data owned by Sales A: a won lead with a booking and a document.
  const ownLead = (await sellerA.post('/api/leads').send(lead('9811100001'))).body.lead;
  assert.equal(Number(ownLead.assigned_to), salesA);
  await db.query("UPDATE leads SET workflow_status='WON' WHERE id=$1", [ownLead.id]);
  const project = (await adminAgent.post('/api/inventory/projects').send({ name: 'Green Acres' })).body.project;
  const plot = (await adminAgent.post('/api/inventory/plots').send({ projectId: project.id, plotNumber: 'A-1', area: 1000, basePrice: 2500000 })).body.plot;
  const booking = await sellerA.post(`/api/inventory/plots/${plot.id}/bookings`).send({ leadId: ownLead.id, quotedPrice: 2500000, tokenAmount: 0, bookingDate: '2026-12-10', steps: [{ key: 'TOKEN', label: 'Token' }] });
  assert.equal(booking.status, 201, JSON.stringify(booking.body));
  const bookingId = booking.body.booking.id;
  const payment = await sellerA.post(`/api/inventory/bookings/${bookingId}/payments`).send({ amount: 100000, paidAt: '2026-12-11', mode: 'UPI' });
  assert.equal(payment.status, 201);
  const partner = (await adminAgent.post('/api/channel-partners').send({ name: 'Realty Partner', phone: '9822200001', email: 'partner@example.com', password: PASSWORD, aadhaarNumber: '123456789012', panNumber: 'ABCDE1234F' })).body.partner;

  // Unauthenticated access is refused; unknown routes are not routed at all.
  const anonymous = request(app);
  for (const path of ['/api/leads', '/api/staff', '/api/inventory/bookings/1', '/api/channel-partners', '/api/audit-logs']) assert.equal((await anonymous.get(path)).status, 401, path);
  assert.equal((await anonymous.get('/api/does-not-exist')).status, 404);
  assert.equal((await anonymous.post('/api/users').send({})).status, 404);

  // GRE: no staff, audit, integrations, campaigns, partner records, bookings, payments or KYC.
  const forbiddenForGre: Array<[string, string, unknown?]> = [
    ['get', '/api/staff'], ['post', '/api/staff', { name: 'X', email: 'x@example.com', role: 'ADMIN' }], ['get', '/api/audit-logs'],
    ['get', '/api/integrations'], ['put', '/api/integrations/META', { enabled: true, displayName: 'Meta' }],
    ['get', '/api/campaigns'], ['get', `/api/channel-partners/${partner.id}/documents`], ['patch', `/api/channel-partners/${partner.id}/verification`, { status: 'VERIFIED' }],
    ['patch', `/api/channel-partners/${partner.id}`, { name: 'Hacked' }], ['get', '/api/channel-partners/report'],
    ['get', `/api/inventory/bookings/${bookingId}`], ['post', `/api/inventory/bookings/${bookingId}/payments`, { amount: 1, paidAt: '2026-12-11', mode: 'CASH' }],
    ['post', `/api/inventory/plots/${plot.id}/bookings`, { leadId: ownLead.id, quotedPrice: 1, bookingDate: '2026-12-10', steps: [{ key: 'T', label: 'Token' }] }],
    ['get', `/api/inventory/payments/${payment.body.payment.id}/receipt`], ['get', `/api/inventory/bookings/${bookingId}/demand-notice`],
    ['post', `/api/inventory/plots/${plot.id}/hold`, {}], ['patch', '/api/settings', { company_name: 'X' }], ['post', '/api/pipeline-stages', { label: 'Hacked' }],
    ['delete', `/api/leads/${ownLead.id}`], ['post', '/api/leads/import', { rows: [] }]
  ];
  for (const [method, path, body] of forbiddenForGre) {
    const response = await (gre as any)[method](path).send(body ?? {});
    assert.equal(response.status, 403, `GRE ${method.toUpperCase()} ${path} → ${response.status}`);
  }
  const denied = Number((await db.query<{ count: number }>("SELECT COUNT(*)::int count FROM audit_logs WHERE action='ACCESS_DENIED'")).rows[0].count);
  assert.ok(denied >= forbiddenForGre.length, 'denied requests are audited');

  // GRE may pick a partner but only sees directory fields.
  const directory = await gre.get('/api/channel-partners');
  assert.equal(directory.status, 200);
  const entry = directory.body.partners.find((item: any) => item.id === partner.id);
  assert.deepEqual(Object.keys(entry).sort(), ['company', 'id', 'name', 'projects', 'status', 'verification_status']);

  // Sales B cannot reach Sales A's customer, booking, payments or documents, even by id.
  assert.equal((await sellerB.get(`/api/leads/${ownLead.id}`)).status, 404);
  assert.equal((await sellerB.patch(`/api/leads/${ownLead.id}`).send({ name: 'Changed' })).status, 404);
  assert.equal((await sellerB.post(`/api/leads/${ownLead.id}/whatsapp`).send({ message: 'Hi' })).status, 404);
  assert.equal((await sellerB.get(`/api/inventory/bookings/${bookingId}`)).status, 404);
  assert.equal((await sellerB.post(`/api/inventory/bookings/${bookingId}/payments`).send({ amount: 5, paidAt: '2026-12-11', mode: 'CASH' })).status, 404);
  assert.equal((await sellerB.get(`/api/inventory/payments/${payment.body.payment.id}/receipt`)).status, 404);
  assert.equal((await sellerB.get(`/api/inventory/bookings/${bookingId}/demand-notice`)).status, 404);
  assert.equal((await sellerB.post(`/api/inventory/bookings/${bookingId}/documents`).send({ documentType: 'KYC', fileName: 'a.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1').toString('base64') })).status, 404);
  const freePlot = (await adminAgent.post('/api/inventory/plots').send({ projectId: project.id, plotNumber: 'A-2', area: 900, basePrice: 2000000 })).body.plot;
  const stolenBooking = await sellerB.post(`/api/inventory/plots/${freePlot.id}/bookings`).send({ leadId: ownLead.id, quotedPrice: 1, bookingDate: '2026-12-10', steps: [{ key: 'T', label: 'Token' }] });
  assert.equal(stolenBooking.status, 400, 'cannot book another executive\'s customer');
  assert.equal((await sellerB.get('/api/inventory/eligible-leads')).body.leads.length, 0);
  assert.equal((await sellerB.get(`/api/inventory/plots/${plot.id}`)).body.bookings.length, 0);
  const collections = (await sellerB.get('/api/dashboard')).body;
  assert.equal(JSON.stringify(collections).includes('2500000'), false, 'company booking value is hidden from other sales executives');
  const duplicateCheck = await sellerB.get('/api/leads/check-contact/9811100001');
  assert.equal(duplicateCheck.body.exists, true);
  assert.equal(duplicateCheck.body.restricted, true);
  assert.equal(duplicateCheck.body.history, undefined);
  assert.deepEqual(Object.keys(duplicateCheck.body.lead).sort(), ['assigned_name', 'lead_type', 'name']);
  const duplicateCreate = await sellerB.post('/api/leads').send(lead('9811100001'));
  assert.equal(duplicateCreate.status, 409);
  assert.equal(duplicateCreate.body.lead.id, undefined);

  // Sales A keeps full access to their own records; a milestone from another booking is rejected.
  assert.equal((await sellerA.get(`/api/inventory/bookings/${bookingId}`)).status, 200);
  assert.equal((await sellerA.post(`/api/inventory/bookings/${bookingId}/payments`).send({ amount: 5, paidAt: '2026-12-11', mode: 'CASH', stepId: 999999 })).status, 400);
  assert.equal((await sellerA.patch(`/api/inventory/bookings/${bookingId}`).send({ status: 'CANCELLED' })).status, 403, 'only managers change booking status');

  // Managers: view staff but not manage it, no audit log, no integrations; full booking access.
  assert.equal((await manager.get('/api/staff')).status, 200);
  assert.equal((await manager.post('/api/staff').send({ name: 'New Admin', email: 'na@example.com', role: 'ADMIN' })).status, 403);
  assert.equal((await manager.post(`/api/staff/${salesA}/deactivate`)).status, 403);
  for (const [method, path] of [['patch', `/api/staff/${salesA}`], ['post', `/api/staff/${salesA}/activate`], ['post', `/api/staff/${salesA}/reset-password`], ['post', `/api/staff/${salesA}/revoke-sessions`]] as const) {
    assert.equal((await manager[method](path).send({ role: 'ADMIN' })).status, 403, `manager must not ${method.toUpperCase()} ${path}`);
  }
  const managerStaffView = JSON.stringify((await manager.get(`/api/staff/${salesA}`)).body);
  assert.doesNotMatch(managerStaffView, /password_hash|token_hash|\$2[aby]\$/, 'staff records never carry password or token hashes');
  assert.equal((await manager.get('/api/audit-logs')).status, 403);
  assert.equal((await manager.put('/api/integrations/META').send({ enabled: true, displayName: 'Meta Lead Ads' })).status, 403);
  assert.equal((await manager.get(`/api/inventory/bookings/${bookingId}`)).status, 200);
  const managerPartner = (await manager.get('/api/channel-partners')).body.partners.find((item: any) => item.id === partner.id);
  assert.equal(managerPartner.password_hash, undefined);
  assert.equal(managerPartner.aadhaar_number, 'XXXX XXXX 9012');
  assert.equal(managerPartner.pan_number, 'ABCDE1234F');

  // Project restriction: a sales executive limited to another project cannot open this plot.
  const other = (await adminAgent.post('/api/inventory/projects').send({ name: 'Other Project' })).body.project;
  assert.equal((await adminAgent.patch(`/api/staff/${salesA}`).send({ projectIds: [other.id] })).status, 200);
  assert.equal((await sellerA.get('/api/auth/me')).status, 401, 'changing project access signs the user out');
  const restricted = await signIn('sales.a@example.com');
  assert.deepEqual((await restricted.get('/api/auth/me')).body.projectIds, [Number(other.id)]);
  assert.equal((await restricted.get(`/api/inventory/plots/${plot.id}`)).status, 404);
  assert.equal((await restricted.get(`/api/inventory/bookings/${bookingId}`)).status, 404);
  assert.deepEqual((await restricted.get('/api/inventory/projects')).body.projects.map((item: any) => item.name), ['Other Project']);

  // Sensitive operations are audited with the acting user.
  const actions = (await db.query<{ action: string }>('SELECT DISTINCT action FROM audit_logs')).rows.map(row => row.action);
  for (const action of ['LOGIN', 'PLOT_CLIENT_ONBOARDED', 'PAYMENT_RECORDED', 'PARTNER_CREATED', 'PROJECT_CREATED', 'STAFF_UPDATED', 'ACCESS_DENIED']) assert.ok(actions.includes(action), `audit action ${action}`);
  const paymentAudit = (await db.query<any>("SELECT * FROM audit_logs WHERE action='PAYMENT_RECORDED' ORDER BY id LIMIT 1")).rows[0];
  assert.equal(Number(paymentAudit.user_id), salesA);
  assert.equal(paymentAudit.actor_type, 'USER');
  assert.ok(paymentAudit.request_id);
});

test('staff lifecycle: create with set-up link, edit, deactivate and reactivate revoke access immediately', async () => {
  await freshDatabase();
  const adminAgent = await admin();
  const created = await adminAgent.post('/api/staff').send({ name: 'New Executive', email: 'New.Exec@Example.com', role: 'SALES_EXECUTIVE' });
  assert.equal(created.status, 201);
  assert.equal(created.body.staff.email, 'new.exec@example.com');
  assert.equal(created.body.staff.password_hash, undefined);
  const token = tokenFrom(created.body.setupLink);
  assert.ok(token.length >= 32);
  assert.equal((await adminAgent.post('/api/staff').send({ name: 'Dup', email: 'new.exec@example.com', role: 'GRE_EXECUTIVE' })).status, 409);

  // The set-up link is checked, used once, and stored only as a hash.
  assert.equal((await db.query('SELECT 1 FROM password_reset_tokens WHERE token_hash=$1', [token])).rowCount, 0);
  const validate = await request(app).get(`/api/auth/reset-password/validate?token=${token}`);
  assert.deepEqual(validate.body, { valid: true, purpose: 'SETUP', name: 'New Executive' });
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token, password: 'short' })).status, 400);
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token, password: 'Welcome-2026-crm' })).status, 200);
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token, password: 'Another-2026-crm' })).status, 400, 'link is single use');
  const exec = await signIn('new.exec@example.com', 'Welcome-2026-crm');
  const id = created.body.staff.id;

  // Editing the role revokes sessions; the user's permissions follow the new role.
  assert.equal((await adminAgent.patch(`/api/staff/${id}`).send({ role: 'GRE_EXECUTIVE' })).status, 200);
  assert.equal((await exec.get('/api/leads')).status, 401);
  const asGre = await signIn('new.exec@example.com', 'Welcome-2026-crm');
  const me = (await asGre.get('/api/auth/me')).body;
  assert.equal(me.user.role, 'GRE_EXECUTIVE');
  assert.equal(me.permissions.includes('bookings.view'), false);

  // Deactivation signs out everywhere and blocks sign-in; reactivation restores it.
  assert.equal((await adminAgent.post(`/api/staff/${id}/deactivate`)).status, 200);
  assert.equal((await asGre.get('/api/leads')).status, 401);
  assert.equal((await request(app).post('/api/auth/login').send({ email: 'new.exec@example.com', password: 'Welcome-2026-crm' })).status, 401);
  assert.equal((await adminAgent.post(`/api/staff/${id}/activate`)).status, 200);
  await signIn('new.exec@example.com', 'Welcome-2026-crm');

  // Guard rails: no self-deactivation, no self role change, the last administrator stays.
  const adminId = (await adminAgent.get('/api/auth/me')).body.user.id;
  assert.equal((await adminAgent.post(`/api/staff/${adminId}/deactivate`)).status, 400);
  assert.equal((await adminAgent.patch(`/api/staff/${adminId}`).send({ role: 'MANAGER' })).status, 400);

  // Admin-issued reset link and forced sign-out.
  const reset = await adminAgent.post(`/api/staff/${id}/reset-password`).send({});
  assert.equal(reset.status, 200);
  assert.ok(tokenFrom(reset.body.resetLink));
  const revoke = await adminAgent.post(`/api/staff/${id}/revoke-sessions`);
  assert.equal(revoke.body.sessionsRevoked, 1);

  const logs = (await adminAgent.get('/api/audit-logs?limit=200')).body;
  for (const action of ['STAFF_CREATED', 'ACCOUNT_SETUP_COMPLETED', 'STAFF_UPDATED', 'STAFF_DEACTIVATED', 'STAFF_ACTIVATED', 'STAFF_RESET_LINK_ISSUED', 'STAFF_SESSIONS_REVOKED']) assert.ok(logs.actions.includes(action), action);
  assert.equal(JSON.stringify(logs).includes('Welcome-2026-crm'), false, 'passwords never reach the audit log');
});

test('sign-in lockout, logout, cookie flags, change password and session expiry', async () => {
  await freshDatabase();
  await addUser('Locked User', 'lock@example.com', 'SALES_EXECUTIVE');
  const attempt = (password: string) => request(app).post('/api/auth/login').send({ email: 'lock@example.com', password });
  for (let i = 0; i < 5; i++) assert.equal((await attempt('wrong-password-1')).status, 401);
  const blocked = await attempt(PASSWORD);
  assert.equal(blocked.status, 401);
  assert.match(blocked.body.error, /locked/);
  const unknown = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'whatever-123' });
  assert.equal(unknown.body.error, 'Invalid email or password', 'no account enumeration');
  await db.query("UPDATE users SET locked_until=CURRENT_TIMESTAMP-interval '1 minute' WHERE email='lock@example.com'");

  const agent = request.agent(app);
  const login = await agent.post('/api/auth/login').send({ email: 'lock@example.com', password: PASSWORD });
  assert.equal(login.status, 200);
  const cookie = String(login.headers['set-cookie']);
  assert.match(cookie, /gomata_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal((await db.query('SELECT 1 FROM sessions WHERE token_hash=$1', [/gomata_session=([^;]+)/.exec(cookie)![1]])).rowCount, 0, 'only a hash of the session token is stored');

  // Change password keeps this session and ends the others.
  const second = await signIn('lock@example.com');
  assert.equal((await agent.post('/api/auth/change-password').send({ currentPassword: 'nope', newPassword: 'Changed-2026-x' })).status, 400);
  const changed = await agent.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: 'Changed-2026-x' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.otherSessionsRevoked, 1);
  assert.equal((await agent.get('/api/auth/me')).status, 200);
  assert.equal((await second.get('/api/auth/me')).status, 401);

  // Idle sessions expire, and logout destroys the session server-side.
  await db.query("UPDATE sessions SET last_seen_at=CURRENT_TIMESTAMP-interval '13 hours'");
  assert.equal((await agent.get('/api/auth/me')).status, 401);
  const fresh = await signIn('lock@example.com', 'Changed-2026-x');
  assert.equal((await fresh.post('/api/auth/logout')).status, 204);
  assert.equal((await fresh.get('/api/auth/me')).status, 401);
  assert.equal(Number((await db.query<{ count: number }>('SELECT COUNT(*)::int count FROM sessions')).rows[0].count), 0);
});

test('default administrator credentials cannot be used in production', async () => {
  await freshDatabase();
  for (const known of ['Gomata@123', 'change-this-before-production', 'GOMATA@123']) {
    assert.equal(passwordSchema.safeParse(known).success, false, `${known} must be refused as a new password`);
  }
  // Development: the seeded default administrator works so the app can be tried out locally.
  assert.equal((await request(app).post('/api/auth/login').send({ email: 'admin@gomatavision.com', password: 'Gomata@123' })).status, 200);

  const saved = { env: process.env.NODE_ENV, seed: process.env.SEED_ADMIN_PASSWORD };
  try {
    process.env.NODE_ENV = 'production';
    const login = await request(app).post('/api/auth/login').send({ email: 'admin@gomatavision.com', password: 'Gomata@123' });
    assert.equal(login.status, 403, 'a default password never opens a production session');
    assert.equal(login.headers['set-cookie'], undefined);
    assert.match(login.body.error, /default password/);
    assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='LOGIN_BLOCKED_DEFAULT_PASSWORD'")).rowCount, 1);

    // First production launch refuses a missing, weak or published seed password.
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    for (const seed of [undefined, 'Gomata@123', 'change-this-before-production', 'short1']) {
      if (seed === undefined) delete process.env.SEED_ADMIN_PASSWORD; else process.env.SEED_ADMIN_PASSWORD = seed;
      await assert.rejects(migrate(pool), /SEED_ADMIN_PASSWORD/, `seed ${seed ?? '(unset)'} must be refused`);
    }
    process.env.SEED_ADMIN_PASSWORD = 'Unique-admin-pass-2026';
    await migrate(pool);
    assert.equal((await request(createApp(pool)).post('/api/auth/login').send({ email: 'admin@gomatavision.com', password: 'Unique-admin-pass-2026' })).status, 200);
  } finally {
    process.env.NODE_ENV = saved.env;
    if (saved.seed === undefined) delete process.env.SEED_ADMIN_PASSWORD; else process.env.SEED_ADMIN_PASSWORD = saved.seed;
  }
});

test('password reset by e-mail: generic response, expiry and single use, for staff and partners', async () => {
  await freshDatabase();
  setMailTransport(async mail => { mails.push(mail); });
  await addUser('Reset User', 'reset@example.com', 'MANAGER');
  const generic = await request(app).post('/api/auth/forgot-password').send({ email: 'missing@example.com' });
  const known = await request(app).post('/api/auth/forgot-password').send({ email: 'RESET@example.com' });
  assert.equal(generic.status, 200);
  assert.equal(generic.body.message, known.body.message, 'same response whether or not the account exists');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'reset@example.com');
  const token = tokenFrom(mails[0].text);

  // An expired token is refused.
  await db.query("UPDATE password_reset_tokens SET expires_at=CURRENT_TIMESTAMP-interval '1 minute'");
  assert.equal((await request(app).get(`/api/auth/reset-password/validate?token=${token}`)).body.valid, false);
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token, password: 'Recovered-2026' })).status, 400);

  await request(app).post('/api/auth/forgot-password').send({ email: 'reset@example.com' });
  const fresh = tokenFrom(mails[1].text);
  const session = await signIn('reset@example.com');
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token: fresh, password: 'Recovered-2026' })).status, 200);
  assert.equal((await session.get('/api/auth/me')).status, 401, 'a reset ends existing sessions');
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token: fresh, password: 'Recovered-2027' })).status, 400);
  await signIn('reset@example.com', 'Recovered-2026');

  // Channel partner portal uses the same flow with its own link.
  const adminAgent = await admin();
  await adminAgent.post('/api/channel-partners').send({ name: 'Portal Partner', phone: '9833300001', email: 'cp@example.com', password: PASSWORD });
  await request(app).post('/api/partner-auth/forgot-password').send({ email: 'cp@example.com' });
  const partnerMail = mails.find(mail => mail.to === 'cp@example.com')!;
  assert.match(partnerMail.text, /partner-portal\?reset_token=/);
  const partnerToken = /reset_token=([A-Za-z0-9_-]+)/.exec(partnerMail.text)![1];
  assert.equal((await request(app).post('/api/auth/reset-password').send({ token: partnerToken, password: 'Partner-2026-x' })).status, 400, 'a partner token cannot reset a staff account');
  assert.equal((await request(app).post('/api/partner-auth/reset-password').send({ token: partnerToken, password: 'Partner-2026-x' })).status, 200);
  assert.equal((await request(app).post('/api/partner-auth/login').send({ email: 'cp@example.com', password: 'Partner-2026-x' })).status, 200);
});

test('public endpoints and partner APIs expose no confidential data', async () => {
  await freshDatabase();
  const adminAgent = await admin();
  const existing = (await adminAgent.post('/api/leads').send(lead('9844400001', { name: 'Private Customer', address: '12 Secret Lane' }))).body.lead;

  const single = await request(app).post('/api/public/leads').send({ name: 'Somebody', contact: '9844400001', address: '', referenceName: 'Ref', leadSource: 'OTHER', remark: 'Hi', enquiryDate: '2026-12-01', enquiryTime: '10:00' });
  const batch = await request(app).post('/api/public/leads/batch').send({ leads: [{ name: 'Somebody', contact: '9844400001', address: '', referenceName: 'Ref', leadSource: 'OTHER', remark: 'Hi', enquiryDate: '2026-12-01', enquiryTime: '10:00' }] });
  const capture = await request(app).post('/api/leads/capture').send({ name: 'Somebody', phone: '9844400001', platform: 'WEBSITE', channelPartnerId: 1 });
  for (const response of [single, batch, capture]) {
    assert.ok(response.status < 300, JSON.stringify(response.body));
    const text = JSON.stringify(response.body);
    for (const secret of ['Private Customer', 'Secret Lane', String(existing.id), String(existing.serial_no).padStart(4, '0'), 'assigned']) assert.equal(text.includes(secret), false, `${secret} leaked in ${text}`);
  }
  assert.equal(Number((await db.query<{ count: number }>("SELECT COUNT(*)::int count FROM leads WHERE contact='9844400001'")).rows[0].count), 1, 'no duplicate lead created');
  assert.ok(Number((await db.query<{ count: number }>("SELECT COUNT(*)::int count FROM lead_activities WHERE lead_id=$1 AND type='DUPLICATE_MERGED'", [existing.id])).rows[0].count) >= 2);

  // Partner records never carry the password hash or a full Aadhaar number.
  const partner = (await adminAgent.post('/api/channel-partners').send({ name: 'KYC Partner', phone: '9855500001', email: 'kyc@example.com', password: PASSWORD, aadhaarNumber: '999988887777', panNumber: 'PQRSX6789Z' }));
  assert.equal(partner.body.partner.password_hash, undefined);
  assert.equal(partner.body.partner.aadhaar_number, 'XXXX XXXX 7777');
  const list = JSON.stringify((await adminAgent.get('/api/channel-partners')).body);
  assert.equal(list.includes('999988887777'), false);
  assert.equal(list.includes('$2'), false, 'no bcrypt hashes');
  const portal = request.agent(app);
  assert.equal((await portal.post('/api/partner-auth/login').send({ email: 'kyc@example.com', password: PASSWORD })).status, 200);
  const dashboard = (await portal.get('/api/partner/dashboard')).body;
  assert.equal(dashboard.partner.aadhaar_number, 'XXXX XXXX 7777');
  // Blank Aadhaar keeps the stored number; the partner cannot read other partners' documents or CRM data.
  assert.equal((await portal.patch('/api/partner/profile').send({ aadhaarNumber: '', panNumber: 'PQRSX6789Z' })).status, 200);
  assert.equal((await db.query<any>("SELECT aadhaar_number FROM channel_partners WHERE email='kyc@example.com'")).rows[0].aadhaar_number, '999988887777');
  assert.equal((await portal.get('/api/leads')).status, 401);
  assert.equal((await portal.get('/api/partner/documents/1/download')).status, 404);
  // Suspending the partner ends the portal session.
  assert.equal((await adminAgent.patch(`/api/channel-partners/${partner.body.partner.id}`).send({ status: 'BLOCKED' })).status, 200);
  assert.equal((await portal.get('/api/partner/dashboard')).status, 401);

  // Errors and headers do not leak internals.
  const bad = await adminAgent.post('/api/leads').set('Content-Type', 'application/json').send('{"broken"');
  assert.equal(bad.status, 400);
  assert.ok(bad.body.requestId);
  assert.equal(bad.body.stack, undefined);
  const health = await request(app).get('/api/health');
  assert.equal(health.headers['x-powered-by'], undefined);
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.match(String(health.headers['cache-control']), /no-store/);
});

test('cross-site requests are blocked and CORS only trusts configured origins', async () => {
  await freshDatabase();
  const agent = await admin();
  const forged = await agent.post('/api/leads').set('Origin', 'https://evil.example').send(lead('9866600001'));
  assert.equal(forged.status, 403);
  const forgedSite = await agent.post('/api/leads').set('Sec-Fetch-Site', 'cross-site').send(lead('9866600002'));
  assert.equal(forgedSite.status, 403);
  const preflight = await request(app).options('/api/leads').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  const allowed = await request(app).options('/api/leads').set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'POST');
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  assert.equal((await agent.post('/api/leads').set('Origin', 'http://localhost:5173').send(lead('9866600003'))).status, 201);
});

test('audit log is append-only', async () => {
  await freshDatabase();
  await admin();
  await assert.rejects(pool.query("UPDATE audit_logs SET action='TAMPERED'"), /append-only/);
  await assert.rejects(pool.query('DELETE FROM audit_logs'), /append-only/);
});

test('restarts and repeated migrations never change existing records', async () => {
  await freshDatabase();
  const adminAgent = await admin();
  const created = (await adminAgent.post('/api/leads').send(lead('9877700001'))).body.lead;
  // Values the old start-up code used to overwrite on every boot.
  await db.query("UPDATE leads SET lead_source='META',workflow_status='SITE_VISIT_COMPLETED' WHERE id=$1", [created.id]);
  await db.query("UPDATE settings SET value='CONTACTED' WHERE key='default_workflow_status'");
  await db.query("UPDATE pipeline_stages SET label='Visit Completed ✓',color='#123456' WHERE key='SITE_VISIT_COMPLETED'");
  const snapshot = async () => ({
    lead: (await db.query<any>('SELECT lead_source,workflow_status,name,contact FROM leads WHERE id=$1', [created.id])).rows[0],
    setting: (await db.query<any>("SELECT value FROM settings WHERE key='default_workflow_status'")).rows[0].value,
    stages: (await db.query<any>('SELECT key,label,color,position,active FROM pipeline_stages ORDER BY key')).rows,
    counts: (await db.query<any>('SELECT (SELECT COUNT(*) FROM leads)::int leads,(SELECT COUNT(*) FROM users)::int users,(SELECT COUNT(*) FROM settings)::int settings,(SELECT COUNT(*) FROM pipeline_stages)::int stages')).rows[0]
  });
  const before = await snapshot();
  for (let restart = 0; restart < 3; restart++) { await migrate(pool); createApp(pool); }
  assert.deepEqual(await snapshot(), before);
  assert.equal(before.lead.lead_source, 'META');
  assert.equal(before.lead.workflow_status, 'SITE_VISIT_COMPLETED');

  const result = await runMigrations(pool);
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.skipped, ['001', '002', '003']);
  const versions = (await db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).rows.map(row => row.version);
  assert.deepEqual(versions, ['001', '002', '003']);
  // A migration that was edited after being applied is detected.
  await db.query("UPDATE schema_migrations SET checksum='tampered' WHERE version='002'");
  await assert.rejects(runMigrations(pool), /checksum/i);
});

test('reminder sweeps never create duplicate notifications, even when run concurrently', async () => {
  await freshDatabase();
  const adminAgent = await admin();
  const created = (await adminAgent.post('/api/leads').send(lead('9888800001'))).body.lead;
  await db.query("INSERT INTO followups(lead_id,assigned_to,scheduled_at,remark,created_by) VALUES ($1,$2,CURRENT_TIMESTAMP-interval '5 minutes','Call back',$2)", [created.id, created.assigned_to]);
  const results = await Promise.all([runReminderSweep(pool), runReminderSweep(pool), runReminderSweep(pool), createDueNotifications(pool), createDueNotifications(pool, Number(created.assigned_to))]);
  assert.ok(results.slice(0, 3).includes(true));
  await runReminderSweep(pool);
  const count = Number((await db.query<{ count: number }>("SELECT COUNT(*)::int count FROM notifications WHERE notification_type='FOLLOWUP'")).rows[0].count);
  assert.equal(count, 1);
});
