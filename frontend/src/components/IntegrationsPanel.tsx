import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Copy, Link2, Mail, RotateCcw, Save, Send, ShieldCheck } from '../icons';
import { api, fmtDateTime } from '../lib/api';
import { useToast } from './Toast';

/**
 * Settings → Integrations. Status is shown exactly as the server reports it:
 * CONFIGURED means the settings are saved but nothing has been verified yet;
 * CONNECTED only appears after a real event or a successful API check.
 * Saved secrets are never sent back to the browser; a field left blank keeps
 * the stored value.
 */
type Integration = {
  provider: 'META' | 'GOOGLE' | 'WEBSITE' | 'WHATSAPP'; display_name: string; enabled: boolean; status: string; config: Record<string, string>;
  last_event_at?: string | null; last_verified_at?: string | null; last_error?: string | null; has_secret: boolean;
  secrets_set: Record<string, boolean>; missing: string[]; webhook_path: string; events: { last7: number; failed: number; retrying: number };
};
type EventRow = { id: number; external_event_id?: string; event_type: string; status: string; error?: string; attempts: number; received_at: string; next_retry_at?: string | null; lead_id?: number | null; lead_name?: string | null };
type EmailStatus = { configured: boolean; from: string | null; last: { status: string; error?: string; created_at: string; category: string } | null; last7Days: Record<string, number> };

const FIELDS: Record<Integration['provider'], { secrets: Array<[string, string, string]>; config: Array<[string, string, string]>; webhookSecret?: boolean; help: string }> = {
  META: {
    help: 'Meta Lead Ads: in your Meta app, subscribe the Page to the "leadgen" webhook with the callback URL below and the verify token you set here. Leads are fetched from the Graph API with the Page access token.',
    secrets: [['appSecret', 'App secret', 'Used to check X-Hub-Signature-256 on every webhook'], ['verifyToken', 'Verify token', 'Any private value; enter the same value in Meta'], ['accessToken', 'Page access token', 'Long-lived Page token with leads_retrieval']],
    config: [['pageId', 'Page ID', 'Optional, used for the connection test'], ['formIds', 'Form IDs', 'Optional, comma-separated; other forms are ignored'], ['defaultCampaignId', 'CRM campaign ID', 'Optional, attribute these leads to a campaign']]
  },
  GOOGLE: {
    help: 'Google Ads lead form extensions: paste the webhook URL below into the lead form\'s webhook integration and use the same key. Google sends a test lead when you click "Send test data".',
    secrets: [['googleKey', 'Webhook key', 'The key entered in Google Ads']],
    config: [['defaultCampaignId', 'CRM campaign ID', 'Optional, attribute these leads to a campaign']]
  },
  WEBSITE: {
    help: 'Website forms: POST JSON (name, phone, email, message, eventId) to the webhook URL below with the header X-Webhook-Secret. The public QR / enquiry form keeps working without this.',
    webhookSecret: true, secrets: [], config: []
  },
  WHATSAPP: {
    help: 'WhatsApp Business Cloud API: subscribe your app to the "messages" webhook with the URL below and the verify token. Outgoing messages are only marked sent when Meta accepts them.',
    secrets: [['appSecret', 'App secret', 'Used to check X-Hub-Signature-256'], ['verifyToken', 'Verify token', 'Any private value; enter the same value in Meta'], ['accessToken', 'Access token', 'System user token with whatsapp_business_messaging']],
    config: [['phoneNumberId', 'Phone number ID', 'From WhatsApp Manager → API setup'], ['businessAccountId', 'WhatsApp Business account ID', 'Optional'], ['countryCode', 'Default country code', 'Added to 10-digit numbers, e.g. 91']]
  }
};
const STATUS_TEXT: Record<string, string> = { DISCONNECTED: 'Not connected', CONFIGURED: 'Configured, not yet verified', CONNECTED: 'Connected (verified)', ERROR: 'Error' };

export function IntegrationsPanel() {
  const [items, setItems] = useState<Integration[]>([]);
  const [encryption, setEncryption] = useState('');
  const [email, setEmail] = useState<EmailStatus | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const toast = useToast();
  const load = () => api<{ integrations: Integration[]; encryption: string; email: EmailStatus }>('/integrations')
    .then(r => { setItems(r.integrations); setEncryption(r.encryption); setEmail(r.email); })
    .catch(e => toast.show(e.message, 'error'));
  useEffect(() => { void load(); }, []);

  return <div className="integration-list">
    <div className="integration-note"><ShieldCheck /><span><strong>Credentials are encrypted on the server</strong><small>
      {encryption === 'CONFIGURED' ? 'Secrets are encrypted with the server key (INTEGRATION_ENCRYPTION_KEY) and are never shown again after saving.'
        : encryption === 'DEVELOPMENT_KEY' ? 'Development key in use. Set INTEGRATION_ENCRYPTION_KEY on the server before saving production credentials.'
        : 'INTEGRATION_ENCRYPTION_KEY is missing, so credentials cannot be saved.'}
    </small></span></div>
    {items.map(item => <IntegrationCard key={item.provider} item={item} expanded={open === item.provider} onToggle={() => setOpen(open === item.provider ? null : item.provider)} onChanged={() => void load()} />)}
    {email && <EmailCard status={email} onChanged={() => void load()} />}
  </div>;
}

function IntegrationCard({ item, expanded, onToggle, onChanged }: { item: Integration; expanded: boolean; onToggle: () => void; onChanged: () => void }) {
  const spec = FIELDS[item.provider];
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [config, setConfig] = useState<Record<string, string>>(() => Object.fromEntries(spec.config.map(([k]) => [k, String(item.config?.[k] ?? '')])));
  const [webhookSecret, setWebhookSecret] = useState('');
  const [busy, setBusy] = useState('');
  const [events, setEvents] = useState<EventRow[] | null>(null);
  const toast = useToast();
  const url = `${window.location.origin}${item.webhook_path}`;
  const save = async (enabled: boolean) => {
    setBusy('save');
    try {
      const filled = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.trim()));
      await api(`/integrations/${item.provider}`, { method: 'PUT', body: JSON.stringify({ enabled, displayName: item.display_name, webhookSecret: webhookSecret || undefined, config, secrets: Object.keys(filled).length ? filled : undefined }) });
      setSecrets({}); setWebhookSecret('');
      toast.show(enabled ? `${item.display_name} saved. It shows as connected once a real event arrives or the test passes.` : `${item.display_name} switched off`);
      onChanged();
    } catch (e: any) { toast.show(e.message, 'error'); } finally { setBusy(''); }
  };
  const test = async () => {
    setBusy('test');
    try { const r = await api<{ ok: boolean; verified: boolean; message: string }>(`/integrations/${item.provider}/test`, { method: 'POST', body: '{}' }); toast.show(r.message, r.ok ? 'success' : 'error'); onChanged(); }
    catch (e: any) { toast.show(e.message, 'error'); } finally { setBusy(''); }
  };
  const loadEvents = () => api<{ events: EventRow[] }>(`/integrations/${item.provider}/events`).then(r => setEvents(r.events)).catch(e => toast.show(e.message, 'error'));
  const retry = async (id: number) => { try { const r = await api<{ status: string }>(`/integrations/events/${id}/retry`, { method: 'POST', body: '{}' }); toast.show(`Event ${r.status.toLowerCase()}`, r.status === 'FAILED' ? 'error' : 'success'); void loadEvents(); onChanged(); } catch (e: any) { toast.show(e.message, 'error'); } };
  useEffect(() => { if (expanded && events === null) void loadEvents(); }, [expanded]);

  return <article className="integration-card">
    <div><span className="integration-logo">{item.provider.slice(0, 2)}</span><span><strong>{item.display_name}</strong>
      <small><span className={`status-pill ${item.status.toLowerCase()}`}>{STATUS_TEXT[item.status] || item.status}</span>
        {item.last_event_at ? ` · Last event ${fmtDateTime(item.last_event_at)}` : ''}{item.events.last7 ? ` · ${item.events.last7} in 7 days` : ''}{item.events.failed ? ` · ${item.events.failed} failed${item.events.retrying ? ` (${item.events.retrying} retrying)` : ''}` : ''}</small></span></div>
    <button type="button" className="secondary small" onClick={onToggle}>{expanded ? 'Close' : 'Set up'}</button>
    {item.last_error && <small className="integration-error">{item.last_error}</small>}
    {expanded && <div className="integration-setup" style={{ gridColumn: '1/-1' }}>
      <p className="muted">{spec.help}</p>
      <label>Webhook URL<span className="inline-actions"><input readOnly value={url} onFocus={e => e.target.select()} /><button type="button" className="secondary small" onClick={() => { void navigator.clipboard?.writeText(url); toast.show('Webhook URL copied'); }}><Copy />Copy</button></span>
        {/localhost|127\.0\.0\.1/.test(url) && <small className="danger-text">This is a local address. Providers can only reach the CRM once it runs on a public HTTPS domain.</small>}</label>
      <div className="form-grid two">
        {spec.webhookSecret && <label>Webhook secret<input type="password" autoComplete="new-password" placeholder={item.has_secret ? 'Saved; leave blank to keep' : 'At least 12 characters'} value={webhookSecret} onChange={e => setWebhookSecret(e.target.value)} /></label>}
        {spec.secrets.map(([key, label, hint]) => <label key={key}>{label}<input type="password" autoComplete="new-password" placeholder={item.secrets_set?.[key] ? 'Saved; leave blank to keep' : 'Not set'} value={secrets[key] || ''} onChange={e => setSecrets(x => ({ ...x, [key]: e.target.value }))} /><small>{hint}</small></label>)}
        {spec.config.map(([key, label, hint]) => <label key={key}>{label}<input value={config[key] || ''} onChange={e => setConfig(x => ({ ...x, [key]: e.target.value }))} /><small>{hint}</small></label>)}
      </div>
      {item.missing.length > 0 && <div className="notice warning"><AlertCircle /><span>Still needed before it can be switched on: {item.missing.join(', ')}.</span></div>}
      <div className="modal-actions">
        {item.enabled && <button type="button" className="secondary" disabled={!!busy} onClick={() => void save(false)}>Switch off</button>}
        {(item.provider === 'META' || item.provider === 'WHATSAPP') && <button type="button" className="secondary" disabled={!!busy || !item.enabled} onClick={() => void test()}><CheckCircle2 />{busy === 'test' ? 'Testing…' : 'Test connection'}</button>}
        <button type="button" className="primary" disabled={!!busy} onClick={() => void save(true)}><Save />{busy === 'save' ? 'Saving…' : item.enabled ? 'Save changes' : 'Save and switch on'}</button>
      </div>
      <div className="card-head"><div><span className="eyebrow">EVENT LOG</span><h2>Recent deliveries</h2></div><button type="button" className="text-button" onClick={() => void loadEvents()}><RotateCcw />Refresh</button></div>
      <div className="ledger">{(events || []).map(ev => <div key={ev.id}><span><strong>{ev.event_type} · {ev.status}</strong><small>{fmtDateTime(ev.received_at)} · {ev.attempts} attempt{ev.attempts === 1 ? '' : 's'}{ev.lead_name ? ` · Lead ${ev.lead_name}` : ''}</small>{ev.error && <small className="danger-text">{ev.error}</small>}</span><span>{ev.next_retry_at && <small>Retry {fmtDateTime(ev.next_retry_at)}</small>}{ev.status === 'FAILED' && <button className="text-button" onClick={() => void retry(ev.id)}><RotateCcw />Retry now</button>}</span></div>)}
        {events && !events.length && <p className="muted">No events received yet.</p>}</div>
    </div>}
  </article>;
}

function EmailCard({ status, onChanged }: { status: EmailStatus; onChanged: () => void }) {
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const test = async (send: boolean) => {
    setBusy(true);
    try { const r = await api<{ ok: boolean; message: string }>('/integrations/email/test', { method: 'POST', body: JSON.stringify(send && to ? { sendTo: to } : {}) }); toast.show(r.message, r.ok ? 'success' : 'error'); onChanged(); }
    catch (e: any) { toast.show(e.message, 'error'); } finally { setBusy(false); }
  };
  const sent = status.last7Days.SENT || 0, failed = (status.last7Days.FAILED || 0) + (status.last7Days.SKIPPED || 0);
  return <article className="integration-card">
    <div><span className="integration-logo"><Mail /></span><span><strong>E-mail (SMTP)</strong>
      <small><span className={`status-pill ${status.configured ? 'configured' : ''}`}>{status.configured ? 'SMTP configured on the server' : 'Not configured'}</span>{` · ${sent} sent, ${failed} not delivered in 7 days`}</small></span></div>
    <span />
    <div className="integration-body" style={{ gridColumn: '1/-1' }}>
      <p className="muted">{status.configured ? `Password recovery and assignment e-mails are sent from ${status.from || 'the configured sender'}.` : 'Set SMTP_URL and MAIL_FROM in the server environment. Until then password-reset requests notify administrators, who can issue a reset link from Staff.'}
        {status.last ? ` Last e-mail: ${status.last.category} ${status.last.status.toLowerCase()} ${fmtDateTime(status.last.created_at)}${status.last.error ? ` (${status.last.error})` : ''}.` : ''}</p>
      <div className="inline-actions"><input type="email" placeholder="Send a test e-mail to…" value={to} onChange={e => setTo(e.target.value)} /><button className="secondary small" disabled={busy} onClick={() => void test(false)}><Link2 />Check connection</button><button className="primary small" disabled={busy || !to} onClick={() => void test(true)}><Send />Send test</button></div>
    </div>
  </article>;
}
