import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import type { Db } from '../db.js';
import { transaction } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../http.js';
import { logger, errorFields } from '../logger.js';
import { captureDigitalLead, findMatchingLead, systemUserId } from './capture.js';
import { cleanContact } from './crm.js';
import { mailConfigured, sendMail, type Mail } from './mailer.js';

/**
 * External lead sources and messaging.
 *
 * Status meanings (integration_accounts.status):
 *   DISCONNECTED  switched off
 *   CONFIGURED    switched on with the credentials it needs, not yet proven
 *   CONNECTED     an authenticated event was processed or an API check succeeded
 *   ERROR         the last API check or event failed (see last_error)
 *
 * Nothing here pretends to work: without credentials or network access the
 * event or message is stored as FAILED / NOT_SENT with the reason.
 *
 * Secrets (app secret, access tokens, verify token, Google key) are stored
 * AES-256-GCM encrypted with INTEGRATION_ENCRYPTION_KEY and never returned by
 * the API. The website form keeps its bcrypt-hashed shared secret.
 */
export const DEFAULT_GRAPH_VERSION = 'v26.0';
export const PROVIDERS = ['META', 'GOOGLE', 'WEBSITE', 'WHATSAPP'] as const;
export type Provider = (typeof PROVIDERS)[number];
type Secrets = { appSecret?: string; accessToken?: string; verifyToken?: string; googleKey?: string };
const SECRET_FIELDS: Record<Provider, Array<keyof Secrets>> = { META: ['appSecret', 'accessToken', 'verifyToken'], WHATSAPP: ['appSecret', 'accessToken', 'verifyToken'], GOOGLE: ['googleKey'], WEBSITE: [] };
const REQUIRED: Record<Provider, { secrets: Array<keyof Secrets>; config: string[]; webhookSecret?: boolean }> = {
  META: { secrets: ['appSecret', 'verifyToken', 'accessToken'], config: [] },
  WHATSAPP: { secrets: ['appSecret', 'verifyToken', 'accessToken'], config: ['phoneNumberId'] },
  GOOGLE: { secrets: ['googleKey'], config: [] },
  WEBSITE: { secrets: [], config: [], webhookSecret: true }
};
export const RETRY_DELAYS_MINUTES = [1, 5, 30, 120, 720];

// --------------------------------------------------------------- encryption
function encryptionKey() {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY || '';
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new HttpError(503, 'INTEGRATION_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)');
    return { key, insecure: false };
  }
  if (config.isProduction) throw new HttpError(503, 'Set INTEGRATION_ENCRYPTION_KEY before saving integration credentials');
  return { key: crypto.createHash('sha256').update('gomata-crm-local-development-only').digest(), insecure: true };
}
export const encryptionStatus = () => { try { return encryptionKey().insecure ? 'DEVELOPMENT_KEY' : 'CONFIGURED'; } catch { return 'MISSING'; } };

export function encryptSecrets(secrets: Secrets) {
  const { key } = encryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}
export function decryptSecrets(value: string | null | undefined): Secrets {
  if (!value) return {};
  const [version, iv, tag, data] = value.split(':');
  if (version !== 'v1') return {};
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey().key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
  } catch {
    throw new HttpError(503, 'Stored integration credentials cannot be decrypted with the current INTEGRATION_ENCRYPTION_KEY. Re-enter them in Settings.');
  }
}
const safeEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ------------------------------------------------------------- HTTP client
export type HttpClient = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json: any }>;
const defaultHttp: HttpClient = async (url, init) => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  return { status: response.status, json: await response.json().catch(() => ({})) };
};
let http: HttpClient = defaultHttp;
/** Tests replace outbound HTTP so no request ever leaves the machine. */
export const setHttpClient = (client: HttpClient | null) => { http = client || defaultHttp; };

async function graph(account: any, secrets: Secrets, path: string, init: { method?: string; body?: unknown } = {}) {
  if (!secrets.accessToken) throw new HttpError(409, 'Access token is not configured');
  const version = String(account.config?.graphVersion || DEFAULT_GRAPH_VERSION).replace(/[^v0-9.]/g, '');
  const result = await http(`https://graph.facebook.com/${version}/${path}`, { method: init.method || 'GET', headers: { Authorization: `Bearer ${secrets.accessToken}`, 'Content-Type': 'application/json' }, body: init.body ? JSON.stringify(init.body) : undefined });
  if (result.status >= 400 || result.json?.error) throw new HttpError(502, `Meta API error ${result.status}: ${String(result.json?.error?.message || 'request failed').slice(0, 300)}`);
  return result.json;
}

// ---------------------------------------------------------------- accounts
export async function loadAccount(db: Db, provider: string) {
  const account = (await db.query<any>('SELECT * FROM integration_accounts WHERE provider=$1', [provider])).rows[0];
  if (!account) throw new HttpError(404, 'Unknown integration');
  return { account, secrets: decryptSecrets(account.secrets_encrypted) };
}

export function missingSetup(provider: Provider, account: any, secrets: Secrets) {
  const need = REQUIRED[provider];
  const missing = [...need.secrets.filter(key => !secrets[key]), ...need.config.filter(key => !account.config?.[key])];
  if (need.webhookSecret && !account.webhook_secret_hash) missing.push('webhookSecret');
  return missing;
}

/** Public view of an account: which secrets are set, never their values. */
export function describeAccount(account: any) {
  let secrets: Secrets = {}, secretError: string | null = null;
  try { secrets = decryptSecrets(account.secrets_encrypted); } catch (error: any) { secretError = error.message; }
  const provider = account.provider as Provider;
  return {
    provider, display_name: account.display_name, enabled: account.enabled, status: account.status, config: account.config,
    last_event_at: account.last_event_at, last_verified_at: account.last_verified_at, last_error: secretError || account.last_error, updated_at: account.updated_at,
    has_secret: Boolean(account.webhook_secret_hash),
    secrets_set: Object.fromEntries((SECRET_FIELDS[provider] || []).map(key => [key, Boolean(secrets[key])])),
    missing: PROVIDERS.includes(provider) ? missingSetup(provider, account, secrets) : [],
    webhook_path: `/api/webhooks/${String(provider).toLowerCase()}`
  };
}

export async function saveAccount(db: Db, provider: Provider, userId: number, input: { enabled: boolean; displayName: string; webhookSecret?: string; config: Record<string, unknown>; secrets?: Secrets }) {
  return transaction(db, async client => {
    const current = (await client.query<any>('SELECT * FROM integration_accounts WHERE provider=$1 FOR UPDATE', [provider])).rows[0];
    if (!current) throw new HttpError(404, 'Unknown integration');
    const secrets = { ...decryptSecrets(current.secrets_encrypted) };
    for (const key of SECRET_FIELDS[provider]) { const value = input.secrets?.[key]; if (typeof value === 'string' && value.trim()) secrets[key] = value.trim(); }
    const allowedConfig = ['graphVersion', 'pageId', 'formIds', 'phoneNumberId', 'businessAccountId', 'defaultCampaignId', 'countryCode', 'allowedOrigins'];
    const cleanConfig = Object.fromEntries(Object.entries(input.config || {}).filter(([key, value]) => allowedConfig.includes(key) && (typeof value === 'string' || typeof value === 'number' || Array.isArray(value))).map(([key, value]) => [key, typeof value === 'string' ? value.trim().slice(0, 300) : value]));
    const hash = input.webhookSecret ? await bcrypt.hash(input.webhookSecret, 12) : null;
    const encrypted = Object.keys(secrets).length ? encryptSecrets(secrets) : current.secrets_encrypted;
    const merged = { ...current, config: cleanConfig, webhook_secret_hash: hash || current.webhook_secret_hash };
    const missing = missingSetup(provider, merged, secrets);
    if (input.enabled && missing.length) throw new HttpError(400, `Add the missing settings before switching this on: ${missing.join(', ')}`);
    const credentialsChanged = Boolean(hash) || encrypted !== current.secrets_encrypted;
    const status = !input.enabled ? 'DISCONNECTED' : current.status === 'CONNECTED' && current.enabled && !credentialsChanged ? 'CONNECTED' : 'CONFIGURED';
    const row = (await client.query<any>(`UPDATE integration_accounts SET display_name=$2,enabled=$3,status=$4::varchar,webhook_secret_hash=COALESCE($5,webhook_secret_hash),config=$6,secrets_encrypted=$7,
        last_error=CASE WHEN $4='CONNECTED' THEN last_error ELSE NULL END,last_verified_at=CASE WHEN $4='CONNECTED' THEN last_verified_at ELSE NULL END,updated_by=$8,updated_at=CURRENT_TIMESTAMP WHERE provider=$1 RETURNING *`,
      [provider, input.displayName, input.enabled, status, hash, cleanConfig, encrypted, userId])).rows[0];
    return { account: row, credentialsChanged };
  });
}

async function markAccount(db: Db, provider: string, ok: boolean, error?: string) {
  if (ok) await db.query("UPDATE integration_accounts SET status=CASE WHEN enabled THEN 'CONNECTED' ELSE status END,last_event_at=CURRENT_TIMESTAMP,last_verified_at=CURRENT_TIMESTAMP,last_error=NULL WHERE provider=$1", [provider]);
  else await db.query("UPDATE integration_accounts SET status=CASE WHEN enabled THEN 'ERROR' ELSE status END,last_error=$2 WHERE provider=$1", [provider, String(error || 'Unknown error').slice(0, 500)]);
}

/** Checks credentials against the provider's API. Only Meta and WhatsApp have an API to check. */
export async function testConnection(db: Db, provider: Provider) {
  const { account, secrets } = await loadAccount(db, provider);
  const missing = missingSetup(provider, account, secrets);
  if (missing.length) return { ok: false, verified: false, message: `Missing settings: ${missing.join(', ')}` };
  try {
    if (provider === 'META') {
      const me = await graph(account, secrets, account.config?.pageId ? `${encodeURIComponent(account.config.pageId)}?fields=id,name` : 'me?fields=id,name');
      await markAccount(db, provider, true);
      return { ok: true, verified: true, message: `Meta accepted the access token for ${me.name || me.id}` };
    }
    if (provider === 'WHATSAPP') {
      const phone = await graph(account, secrets, `${encodeURIComponent(account.config.phoneNumberId)}?fields=display_phone_number,verified_name`);
      await markAccount(db, provider, true);
      return { ok: true, verified: true, message: `WhatsApp number ${phone.display_phone_number || ''} (${phone.verified_name || 'unverified name'}) is reachable` };
    }
    return { ok: true, verified: false, message: 'Settings are complete. This source has no API to call; it becomes Connected when the first authenticated submission arrives.' };
  } catch (error: any) {
    await markAccount(db, provider, false, error.message);
    return { ok: false, verified: false, message: error.message };
  }
}

// ---------------------------------------------------------------- webhooks
export function verifyMetaSignature(rawBody: Buffer | undefined, header: string | undefined, appSecret: string | undefined) {
  if (!rawBody || !header || !appSecret || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqual(expected, header);
}

/** Meta / WhatsApp subscription handshake (GET with hub.mode=subscribe). */
export async function verifySubscription(db: Db, provider: string, query: Record<string, unknown>) {
  if (provider !== 'META' && provider !== 'WHATSAPP') return null;
  const { account, secrets } = await loadAccount(db, provider);
  if (!account.enabled || query['hub.mode'] !== 'subscribe' || !secrets.verifyToken || !safeEqual(String(query['hub.verify_token'] || ''), secrets.verifyToken)) return null;
  return String(query['hub.challenge'] || '');
}

/**
 * Authenticates an inbound webhook and stores it. Each provider event becomes
 * one webhook_events row (unique per provider + external id, so a redelivery
 * is recognised as a duplicate) that is then processed and, on a temporary
 * failure, retried with backoff.
 */
export async function receiveWebhook(db: Db, provider: string, body: any, headers: { signature?: string; secret?: string }, rawBody?: Buffer) {
  if (!PROVIDERS.includes(provider as Provider)) throw new HttpError(404, 'Unknown integration');
  const { account, secrets } = await loadAccount(db, provider);
  if (!account.enabled) throw new HttpError(404, 'Integration is not enabled');
  let authentic = false;
  if (provider === 'META' || provider === 'WHATSAPP') authentic = verifyMetaSignature(rawBody, headers.signature, secrets.appSecret);
  else if (provider === 'GOOGLE') authentic = Boolean(secrets.googleKey) && safeEqual(String(body?.google_key || ''), secrets.googleKey!);
  else authentic = Boolean(account.webhook_secret_hash) && bcrypt.compareSync(headers.secret || '', account.webhook_secret_hash);
  if (!authentic) {
    await db.query("UPDATE integration_accounts SET last_error=$2 WHERE provider=$1", [provider, `Rejected a request with an invalid ${provider === 'GOOGLE' ? 'Google key' : provider === 'WEBSITE' ? 'webhook secret' : 'signature'} at ${new Date().toISOString()}`]);
    throw new HttpError(401, provider === 'WEBSITE' ? 'Invalid webhook secret' : 'Invalid signature');
  }
  const events = splitEvents(provider as Provider, body);
  const results: Array<{ id: number; status: string; duplicate?: boolean; leadId?: number | null }> = [];
  for (const event of events) {
    let row: any;
    try {
      row = (await db.query<any>('INSERT INTO webhook_events(provider,external_event_id,event_type,payload,signature_valid) VALUES ($1,$2,$3,$4,TRUE) RETURNING *', [provider, event.externalId, event.type, event.payload])).rows[0];
    } catch (error: any) {
      if (error?.code === '23505') { results.push({ id: 0, status: 'DUPLICATE', duplicate: true }); continue; }
      throw error;
    }
    results.push(await processEvent(db, Number(row.id)));
  }
  return results;
}

type SplitEvent = { externalId: string | null; type: string; payload: unknown };
function splitEvents(provider: Provider, body: any): SplitEvent[] {
  if (provider === 'META') {
    const out: SplitEvent[] = [];
    for (const entry of Array.isArray(body?.entry) ? body.entry : []) for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field === 'leadgen' && change.value?.leadgen_id) out.push({ externalId: `leadgen:${String(change.value.leadgen_id).slice(0, 150)}`, type: 'LEADGEN', payload: { page_id: entry.id, ...change.value } });
    }
    return out.length ? out : [{ externalId: null, type: 'UNSUPPORTED', payload: body }];
  }
  if (provider === 'WHATSAPP') {
    const out: SplitEvent[] = [];
    for (const entry of Array.isArray(body?.entry) ? body.entry : []) for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value || {};
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      for (const message of Array.isArray(value.messages) ? value.messages : []) out.push({ externalId: `message:${String(message.id).slice(0, 150)}`, type: 'MESSAGE', payload: { message, contact: contacts.find((c: any) => c.wa_id === message.from) || contacts[0] || null, metadata: value.metadata || null } });
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) out.push({ externalId: `status:${String(status.id).slice(0, 120)}:${String(status.status).slice(0, 20)}`, type: 'STATUS', payload: status });
    }
    return out.length ? out : [{ externalId: null, type: 'UNSUPPORTED', payload: body }];
  }
  if (provider === 'GOOGLE') {
    const { google_key: _key, ...rest } = body || {};
    return [{ externalId: body?.lead_id ? `lead:${String(body.lead_id).slice(0, 150)}` : null, type: body?.is_test ? 'TEST_LEAD' : 'LEAD', payload: rest }];
  }
  const id = String(body?.eventId || body?.id || '').slice(0, 200) || null;
  return [{ externalId: id, type: 'LEAD', payload: body }];
}

/** Runs one stored event. Temporary failures are scheduled for retry; bad data fails permanently. */
export async function processEvent(db: Db, eventId: number) {
  const event = (await db.query<any>('UPDATE webhook_events SET attempts=attempts+1,last_attempt_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING *', [eventId])).rows[0];
  if (!event) throw new HttpError(404, 'Event not found');
  try {
    const outcome = await handleEvent(db, event);
    await db.query('UPDATE webhook_events SET status=$2,error=$3,lead_id=COALESCE($4,lead_id),processed_at=CURRENT_TIMESTAMP,next_retry_at=NULL WHERE id=$1', [eventId, outcome.status, outcome.note || null, outcome.leadId || null]);
    if (outcome.status !== 'IGNORED') await markAccount(db, event.provider, true);
    return { id: eventId, status: outcome.status, duplicate: outcome.status === 'DUPLICATE', leadId: outcome.leadId || null };
  } catch (error: any) {
    const permanent = error instanceof HttpError && error.status < 500 && error.status !== 409 ? true : error instanceof HttpError && error.status === 409 && /not configured/i.test(error.message) ? false : error instanceof HttpError && error.status === 409;
    const delay = RETRY_DELAYS_MINUTES[Number(event.attempts) - 1];
    const nextRetry = !permanent && delay !== undefined ? new Date(Date.now() + delay * 60000) : null;
    await db.query("UPDATE webhook_events SET status='FAILED',error=$2,processed_at=CURRENT_TIMESTAMP,next_retry_at=$3 WHERE id=$1", [eventId, String(error.message || error).slice(0, 500), nextRetry]);
    await markAccount(db, event.provider, false, error.message);
    if (!(error instanceof HttpError)) logger.warn('Webhook event failed', { eventId, provider: event.provider, ...errorFields(error) });
    return { id: eventId, status: 'FAILED', error: String(error.message || error), nextRetryAt: nextRetry };
  }
}

async function handleEvent(db: Db, event: any): Promise<{ status: 'PROCESSED' | 'DUPLICATE' | 'IGNORED'; leadId?: number; note?: string }> {
  const provider = event.provider as Provider, payload = event.payload;
  if (event.event_type === 'UNSUPPORTED') return { status: 'IGNORED', note: 'No lead or message in this notification' };
  if (provider === 'META') {
    const { account, secrets } = await loadAccount(db, provider);
    const formIds = String(account.config?.formIds || '').split(',').map(v => v.trim()).filter(Boolean);
    if (formIds.length && payload.form_id && !formIds.includes(String(payload.form_id))) return { status: 'IGNORED', note: `Form ${payload.form_id} is not one of the configured forms` };
    // The webhook only says a lead exists; its answers must be fetched with the page token.
    const lead = await graph(account, secrets, `${encodeURIComponent(payload.leadgen_id)}?fields=id,created_time,field_data,ad_id,ad_name,adset_name,campaign_id,campaign_name,form_id,platform,is_organic`);
    const fields = Object.fromEntries((lead.field_data || []).map((f: any) => [String(f.name).toLowerCase(), Array.isArray(f.values) ? String(f.values[0] ?? '') : '']));
    const name = fields.full_name || [fields.first_name, fields.last_name].filter(Boolean).join(' ') || 'Meta lead';
    const result = await captureDigitalLead(db, {
      name, phone: fields.phone_number || fields.phone || '', email: fields.email || undefined, city: fields.city || '',
      platform: lead.platform === 'ig' || lead.platform === 'instagram' ? 'INSTAGRAM' : 'META', campaignId: account.config?.defaultCampaignId || undefined,
      campaignName: lead.campaign_name || '', adName: lead.ad_name || '', formName: String(lead.form_id || payload.form_id || ''), externalLeadId: String(lead.id), metaLeadId: String(lead.id),
      message: Object.entries(fields).filter(([k]) => !['full_name', 'first_name', 'last_name', 'phone_number', 'phone', 'email', 'city'].includes(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join('\n').slice(0, 1500)
    }, provider);
    return { status: result.duplicate ? 'DUPLICATE' : 'PROCESSED', leadId: Number(result.lead.id) };
  }
  if (provider === 'GOOGLE') {
    const columns = Object.fromEntries((Array.isArray(payload.user_column_data) ? payload.user_column_data : []).map((c: any) => [String(c.column_id || c.column_name || '').toUpperCase(), String(c.string_value ?? '')]));
    const name = columns.FULL_NAME || [columns.FIRST_NAME, columns.LAST_NAME].filter(Boolean).join(' ') || 'Google lead';
    const { account } = await loadAccount(db, provider);
    const result = await captureDigitalLead(db, {
      name, phone: columns.PHONE_NUMBER || '', email: columns.EMAIL || undefined, city: columns.CITY || '', platform: 'GOOGLE',
      campaignId: account.config?.defaultCampaignId || undefined, campaignName: String(payload.campaign_id || ''), adName: String(payload.adgroup_id || ''), formName: String(payload.form_id || ''),
      externalLeadId: payload.lead_id ? String(payload.lead_id) : undefined, message: payload.is_test ? 'Google Ads test lead' : ''
    }, provider);
    return { status: result.duplicate ? 'DUPLICATE' : 'PROCESSED', leadId: Number(result.lead.id), note: payload.is_test ? 'Test lead sent from Google Ads' : undefined };
  }
  if (provider === 'WHATSAPP') {
    if (event.event_type === 'STATUS') {
      const map: Record<string, string> = { sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' };
      const status = map[String(payload.status)];
      if (!status) return { status: 'IGNORED', note: `Status ${payload.status} not tracked` };
      const order = ['QUEUED', 'SENT', 'DELIVERED', 'READ'];
      const row = (await db.query<any>(`UPDATE whatsapp_messages SET delivery_status=$2,status_updated_at=CURRENT_TIMESTAMP,error=CASE WHEN $2='FAILED' THEN $3 ELSE error END
          WHERE whatsapp_message_id=$1 AND ($2='FAILED' OR array_position($4::text[],delivery_status) IS NULL OR array_position($4::text[],delivery_status)<array_position($4::text[],$2)) RETURNING lead_id`,
        [String(payload.id), status, String(payload.errors?.[0]?.title || payload.errors?.[0]?.message || '').slice(0, 500), order])).rows[0];
      return row ? { status: 'PROCESSED', leadId: Number(row.lead_id) } : { status: 'IGNORED', note: 'No matching outgoing message, or an older status' };
    }
    const message = payload.message || {};
    const from = cleanContact(String(message.from || ''));
    const text = message.type === 'text' ? String(message.text?.body || '') : `[${message.type || 'message'}]${message[message.type]?.caption ? ` ${message[message.type].caption}` : ''}`;
    let lead = await findMatchingLead(db, { phone: from, whatsapp: from });
    let duplicate = Boolean(lead);
    if (!lead || lead.archived_at) {
      const result = await captureDigitalLead(db, { name: payload.contact?.profile?.name || `WhatsApp ${from}`, phone: from, whatsappNumber: from, platform: 'WHATSAPP', message: text.slice(0, 1500) }, provider);
      lead = result.lead; duplicate = result.duplicate;
    }
    const inserted = (await db.query<any>("INSERT INTO whatsapp_messages(lead_id,whatsapp_message_id,direction,message,media_type,delivery_status,sent_at,to_number) VALUES ($1,$2,'INCOMING',$3,$4,'RECEIVED',to_timestamp($5),$6) ON CONFLICT(whatsapp_message_id) DO NOTHING RETURNING id",
      [lead.id, String(message.id), text.slice(0, 4000), message.type === 'text' ? null : String(message.type || '').slice(0, 80), Number(message.timestamp) || Date.now() / 1000, from])).rows[0];
    if (inserted && duplicate) {
      const actor = await systemUserId(db);
      await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'WHATSAPP_MESSAGE',$3,$4)", [lead.id, actor, `WhatsApp from customer: ${text.slice(0, 900)}`, { messageId: inserted.id, direction: 'INCOMING' }]);
      await db.query("INSERT INTO notifications(user_id,title,message,notification_type,action_url) VALUES ($1,'New WhatsApp message',$2,'WHATSAPP',$3)", [lead.assigned_to, `${lead.name} • ${text.slice(0, 120)}`, `/gre/${lead.id}`]);
    }
    return { status: inserted ? 'PROCESSED' : 'DUPLICATE', leadId: Number(lead.id) };
  }
  const result = await captureDigitalLead(db, { ...payload, platform: payload?.platform || 'WEBSITE' }, provider);
  return { status: result.duplicate ? 'DUPLICATE' : 'PROCESSED', leadId: Number(result.lead.id) };
}

/** Retries events whose backoff has elapsed (called by the background sweep). */
export async function retryDueEvents(db: Db, limit = 20) {
  const due = (await db.query<{ id: number }>("SELECT id FROM webhook_events WHERE status='FAILED' AND next_retry_at IS NOT NULL AND next_retry_at<=CURRENT_TIMESTAMP ORDER BY next_retry_at LIMIT $1", [limit])).rows;
  for (const row of due) {
    // Claim the event so two instances never process it at once.
    const claimed = (await db.query("UPDATE webhook_events SET next_retry_at=NULL WHERE id=$1 AND status='FAILED' AND next_retry_at IS NOT NULL RETURNING id", [row.id])).rows[0];
    if (claimed) await processEvent(db, Number(row.id));
  }
  return due.length;
}

// ---------------------------------------------------------------- WhatsApp
/**
 * Sends a free-form WhatsApp text through the Cloud API. WhatsApp only
 * delivers free-form messages within 24 hours of the customer's last message;
 * outside that window Meta rejects it and the error is stored.
 */
export async function sendWhatsAppText(db: Db, input: { leadId: number; to: string; message: string; sentBy: number }) {
  const number = cleanContact(input.to);
  let account: any, secrets: Secrets = {};
  try { ({ account, secrets } = await loadAccount(db, 'WHATSAPP')); } catch (error: any) { account = null; }
  const countryCode = String(account?.config?.countryCode || '91').replace(/\D/g, '');
  const to = number.length === 10 ? `${countryCode}${number}` : number;
  const missing = account ? missingSetup('WHATSAPP', account, secrets) : ['account'];
  if (!account?.enabled || missing.length) {
    const reason = !account?.enabled ? 'WhatsApp Business is not switched on in Settings → Integrations' : `WhatsApp is missing: ${missing.join(', ')}`;
    const row = (await db.query<any>("INSERT INTO whatsapp_messages(lead_id,direction,message,delivery_status,error,to_number,sent_by) VALUES ($1,'OUTGOING',$2,'FAILED',$3,$4,$5) RETURNING *", [input.leadId, input.message, `Not sent: ${reason}`, to, input.sentBy])).rows[0];
    return { sent: false, message: row, notice: `Message not sent. ${reason}.` };
  }
  try {
    const result = await graph(account, secrets, `${encodeURIComponent(account.config.phoneNumberId)}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: input.message } } });
    const id = String(result.messages?.[0]?.id || '');
    const row = (await db.query<any>("INSERT INTO whatsapp_messages(lead_id,whatsapp_message_id,direction,message,delivery_status,to_number,sent_by,status_updated_at) VALUES ($1,$2,'OUTGOING',$3,'QUEUED',$4,$5,CURRENT_TIMESTAMP) RETURNING *", [input.leadId, id || null, input.message, to, input.sentBy])).rows[0];
    await markAccount(db, 'WHATSAPP', true);
    return { sent: true, message: row, notice: 'Accepted by WhatsApp. Delivery and read receipts update when WhatsApp reports them.' };
  } catch (error: any) {
    const row = (await db.query<any>("INSERT INTO whatsapp_messages(lead_id,direction,message,delivery_status,error,to_number,sent_by) VALUES ($1,'OUTGOING',$2,'FAILED',$3,$4,$5) RETURNING *", [input.leadId, input.message, String(error.message).slice(0, 500), to, input.sentBy])).rows[0];
    await markAccount(db, 'WHATSAPP', false, error.message);
    return { sent: false, message: row, notice: `Message not sent: ${error.message}` };
  }
}

// ------------------------------------------------------------------- e-mail
/** Sends an e-mail and records the outcome (never the body) in email_log. */
export async function sendLoggedMail(db: Db, mail: Mail, category: string) {
  if (!mailConfigured() && (config.isProduction || config.isTest)) {
    await db.query("INSERT INTO email_log(recipient,subject,category,status,error) VALUES ($1,$2,$3,'SKIPPED','SMTP_URL is not configured')", [mail.to, mail.subject.slice(0, 200), category]);
    return false;
  }
  try {
    await sendMail(mail);
    await db.query("INSERT INTO email_log(recipient,subject,category,status) VALUES ($1,$2,$3,$4)", [mail.to, mail.subject.slice(0, 200), category, mailConfigured() ? 'SENT' : 'SKIPPED']);
    return mailConfigured();
  } catch (error: any) {
    await db.query("INSERT INTO email_log(recipient,subject,category,status,error) VALUES ($1,$2,$3,'FAILED',$4)", [mail.to, mail.subject.slice(0, 200), category, String(error.message).slice(0, 500)]);
    logger.warn('E-mail delivery failed', { category, ...errorFields(error) });
    return false;
  }
}

export async function emailStatus(db: Db) {
  const last = (await db.query<any>('SELECT status,error,created_at,category FROM email_log ORDER BY id DESC LIMIT 1')).rows[0] || null;
  const counts = (await db.query<any>("SELECT status,COUNT(*)::int count FROM email_log WHERE created_at>CURRENT_TIMESTAMP-INTERVAL '7 days' GROUP BY status")).rows;
  return { configured: Boolean(process.env.SMTP_URL), from: process.env.MAIL_FROM || null, last, last7Days: Object.fromEntries(counts.map(r => [r.status, r.count])) };
}

/** Verifies the SMTP connection and optionally sends a test message. */
export async function testEmail(db: Db, sendTo?: string) {
  if (!process.env.SMTP_URL) return { ok: false, message: 'SMTP_URL is not configured on the server, so e-mail (including password recovery) cannot be delivered.' };
  try {
    await nodemailer.createTransport(process.env.SMTP_URL).verify();
  } catch (error: any) {
    return { ok: false, message: `SMTP server rejected the connection: ${String(error.message).slice(0, 300)}` };
  }
  if (!sendTo) return { ok: true, message: 'SMTP server accepted the connection and credentials.' };
  const sent = await sendLoggedMail(db, { to: sendTo, subject: 'Gomata CRM test e-mail', text: 'This is a test message from Gomata CRM. E-mail delivery is working.' }, 'TEST');
  return { ok: sent, message: sent ? `Test e-mail handed to the SMTP server for ${sendTo}.` : 'The SMTP server did not accept the test e-mail; see the e-mail log.' };
}
