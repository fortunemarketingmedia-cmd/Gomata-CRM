import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUpRight, Building2, CalendarCheck, CalendarDays, Check, CircleAlert, Clock3, ContactRound, MessageSquareText, Phone, Plus, QrCode } from '../icons';
import { api, fmtDateTime } from '../lib/api';
import type { LeadType } from '../types';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/Toast';
import { StatusBadge } from '../components/StatusBadge';
import { LeadFormModal } from '../components/LeadFormModal';
import { QRCodeModal } from '../components/QRCodeModal';

type ScheduleItem = { id: number; type: string; title: string; description: string; starts_at: string; status: string; priority: string; location: string };
type Update = { id: number; remark: string; progress: number | null; created_at: string; task_title: string | null };
type Enquiry = { id: number; serial_no: number; name: string; contact: string; lead_source: string; created_at: string; assigned_name: string };
type NextAction = { id: number; type: string; scheduled_at: string; remark: string; lead_id: number | null; name: string; contact: string; lead_type: LeadType | null };
type BookingRequest = { id: number; status: 'PENDING' | 'APPROVED' | 'REJECTED'; decision_reason: string; lead_name: string; plot_number: string };
type Reception = { total: number; today: number; week: number; sources: { source: string; count: number }[]; recent: Enquiry[] };
type Sales = {
  active: number; not_contacted: number; month_leads: number; month_won: number; month_lost: number; won: number; lost: number;
  followups: { today: number; overdue: number; visits_week: number }; next: NextAction[];
  stages: { key: string; label: string; color: string; count: number }[]; requests: BookingRequest[];
};
type Data = {
  tasks: { open: number; overdue: number; completed_week: number; meetings_today: number };
  schedule: ScheduleItem[]; updates: Update[]; updateSentToday: boolean; reception: Reception | null; sales: Sales | null;
};
type Kpi = { label: string; value: string | number; note: string; color: string; to: string };

const SOURCE_LABELS: Record<string, string> = { META: 'Meta Lead Ads', INSTAGRAM: 'Instagram', FACEBOOK: 'Facebook', WHATSAPP: 'WhatsApp', WEBSITE: 'Website', GOOGLE: 'Google Ads', CHANNEL_PARTNER: 'Channel Partner', REFERRAL: 'Referral', WALK_IN: 'Walk-in', CALLING: 'Calling', MANUAL: 'Manual', OTHER: 'Others' };
const ACTION_LABELS: Record<string, string> = { FOLLOW_UP: 'Call', SITE_VISIT: 'Site visit', OFFICE_VISIT: 'Office visit', TASK: 'Task', MEETING: 'Meeting', GENERAL: 'Event' };
const REQUEST_STATUS: Record<BookingRequest['status'], [string, string]> = { PENDING: ['Waiting for Admin', 'generated'], APPROVED: ['Approved', 'active'], REJECTED: ['Rejected', 'cancelled'] };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const isLate = (value: string) => new Date(value).getTime() < Date.now();

/** Home screen of Employees, Receptionists and Salespersons: what to do now, then how it is going. */
export function PersonalDashboardPage() {
  const { user } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [addLead, setAddLead] = useState(false);
  const [showQr, setShowQr] = useState(false);

  const load = () => api<Data>('/personal-dashboard').then(result => { setData(result); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { void load(); }, []);

  const finishTask = async (item: ScheduleItem) => {
    try {
      await api(`/calendar/events/${item.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) });
      toast.show(`Done: ${item.title}`);
      await load();
    } catch (error: any) { toast.show(error.message, 'error'); }
  };

  if (!data) return failed
    ? <div className="empty large"><CircleAlert /><h3>Your dashboard could not be loaded</h3><p>Check your connection and try again.</p><button className="secondary" onClick={() => void load()}>Try again</button></div>
    : <div className="loading">Loading…</div>;

  const { tasks, reception, sales } = data;
  const overdue = tasks.overdue + (sales?.followups.overdue || 0);
  const taskKpis: Kpi[] = [
    { label: 'Open tasks', value: tasks.open, note: tasks.overdue ? `${tasks.overdue} past the due time` : 'None overdue', color: 'var(--c-blue)', to: '/calendar' },
    { label: 'Meetings today', value: tasks.meetings_today, note: 'From your calendar', color: 'var(--c-indigo)', to: '/calendar' }
  ];
  const kpis: Kpi[] = sales ? [
    { label: 'My active leads', value: sales.active, note: sales.not_contacted ? `${sales.not_contacted} not contacted yet` : 'All contacted', color: 'var(--c-blue)', to: '/gre' },
    { label: 'Follow-ups today', value: sales.followups.today, note: sales.followups.overdue ? `${sales.followups.overdue} overdue` : 'None overdue', color: 'var(--c-pink)', to: '/follow-ups' },
    { label: 'Visits this week', value: sales.followups.visits_week, note: 'Site and office visits', color: 'var(--c-orange)', to: '/site-visits' },
    { label: 'Won this month', value: sales.month_won, note: `${sales.month_leads} new leads this month`, color: 'var(--c-green)', to: '/sales-pipeline' }
  ] : reception ? [
    { label: 'Registered today', value: reception.today, note: `${reception.week} in the last 7 days`, color: 'var(--c-green)', to: '/reception' },
    { label: 'All my enquiries', value: reception.total, note: 'Registered by you', color: 'var(--c-pink)', to: '/reception' },
    ...taskKpis
  ] : [
    ...taskKpis,
    { label: 'Done this week', value: tasks.completed_week, note: 'Tasks you completed', color: 'var(--c-green)', to: '/calendar' },
    { label: 'Today’s update', value: data.updateSentToday ? 'Sent' : 'Not sent', note: data.updateSentToday ? 'Thank you' : 'Send it before you leave', color: 'var(--c-orange)', to: '/work-updates' }
  ];

  return (
    <>
      <div className="dash-toolbar">
        <div>
          <h3 className="dash-heading">Hello {user?.name.split(' ')[0]}</h3>
          <p className="muted">{sales ? 'Your leads, follow-ups and bookings.' : reception ? 'Register visitors and callers, and see who is handling them.' : 'Your tasks, meetings and daily updates.'}</p>
        </div>
        <div className="dash-toolbar-actions">
          {reception && <button className="secondary" onClick={() => setShowQr(true)}><QrCode />Show enquiry QR</button>}
          {sales && <button className="secondary" onClick={() => nav('/inventory')}><Building2 />View plots</button>}
          {!sales && <button className={reception ? 'secondary' : 'primary'} onClick={() => nav('/work-updates')}><MessageSquareText />Send work update</button>}
          {(reception || sales) && <button className="primary" onClick={() => setAddLead(true)}><Plus />{reception ? 'Register enquiry' : 'Add new lead'}</button>}
        </div>
      </div>

      <section className="kpi-strip four">
        {kpis.map(item => (
          <button key={item.label} className="kpi-cell" onClick={() => nav(item.to)}>
            <div className="kpi-top">
              <span className="kpi-label"><i style={{ background: item.color }} />{item.label}</span>
              <div className="kpi-value"><strong>{item.value}</strong></div>
            </div>
            <div className="kpi-foot"><span className="muted">{item.note}</span></div>
          </button>
        ))}
      </section>

      {overdue > 0 && (
        <button className="overdue-banner" onClick={() => nav(sales?.followups.overdue ? '/follow-ups' : '/calendar')}>
          <CircleAlert />
          <span><strong>{overdue === 1 ? '1 overdue action needs' : `${overdue} overdue actions need`} attention</strong><small>{[sales?.followups.overdue && plural(sales.followups.overdue, 'follow-up'), tasks.overdue && plural(tasks.overdue, 'task')].filter(Boolean).join(' · ')}</small></span>
          <ArrowUpRight />
        </button>
      )}

      <div className="dashboard-grid">
        {sales ? <NextActionsCard items={sales.next} /> : reception ? <EnquiriesCard rows={reception.recent} onAdd={() => setAddLead(true)} /> : <WorkCard items={data.schedule} onDone={finishTask} />}
        {sales || reception ? <WorkCard items={data.schedule} onDone={finishTask} /> : <UpdatesCard rows={data.updates} sentToday={data.updateSentToday} />}
      </div>

      {(sales || reception) && (
        <div className="dashboard-grid even">
          {sales ? <PerformanceCard sales={sales} /> : reception && <SourcesCard sources={reception.sources} />}
          {sales ? <RequestsCard rows={sales.requests} /> : <UpdatesCard rows={data.updates} sentToday={data.updateSentToday} />}
        </div>
      )}

      {addLead && <LeadFormModal onClose={() => setAddLead(false)} onSaved={lead => { setAddLead(false); void load(); if (sales) nav(`/gre/${lead.id}`); }} />}
      {showQr && <QRCodeModal onClose={() => setShowQr(false)} />}
    </>
  );
}

function Card({ title, text, link, children, className = '' }: { title: string; text: string; link?: [string, string]; children: ReactNode; className?: string }) {
  const nav = useNavigate();
  return (
    <section className={`card ${className}`}>
      <div className="card-head"><div><h3>{title}</h3><p>{text}</p></div>{link && <button className="text-button" onClick={() => nav(link[1])}>{link[0]} <ArrowUpRight /></button>}</div>
      {children}
    </section>
  );
}

function WorkCard({ items, onDone }: { items: ScheduleItem[]; onDone: (item: ScheduleItem) => Promise<void> }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState<number | null>(null);
  const done = async (item: ScheduleItem) => { setBusy(item.id); await onDone(item); setBusy(null); };
  return (
    <Card title="My tasks and meetings" text="Overdue first, then the next 7 days" link={['Calendar', '/calendar']} className="reminder-card">
      <div className="work-list">
        {items.map(item => (
          <div key={item.id} className="work-row">
            <span className="work-icon">{item.type === 'MEETING' ? <CalendarDays /> : <Clock3 />}</span>
            <button className="work-text" onClick={() => nav('/calendar')}>
              <strong>{item.title}</strong>
              <small className={isLate(item.starts_at) && item.type === 'TASK' ? 'overdue-text' : ''}>{ACTION_LABELS[item.type] || item.type} · {fmtDateTime(item.starts_at)}{item.location ? ` · ${item.location}` : ''}</small>
            </button>
            {item.type === 'TASK' && <button className="secondary small" disabled={busy === item.id} onClick={() => void done(item)}><Check />Done</button>}
          </div>
        ))}
        {!items.length && <div className="empty"><CalendarCheck /><p>Nothing planned. New tasks appear here when they are assigned to you.</p></div>}
      </div>
    </Card>
  );
}

function UpdatesCard({ rows, sentToday }: { rows: Update[]; sentToday: boolean }) {
  return (
    <Card title="My work updates" text={sentToday ? 'Today’s update is sent' : 'Today’s update is not sent yet'} link={['Send update', '/work-updates']}>
      <div className="work-list">
        {rows.map(row => (
          <div key={row.id} className="work-row">
            <span className="work-icon"><MessageSquareText /></span>
            <div className="work-text"><strong>{row.task_title || 'Daily update'}{row.progress !== null && ` · ${row.progress}%`}</strong><small>{fmtDateTime(row.created_at)}</small><p>{row.remark}</p></div>
          </div>
        ))}
        {!rows.length && <div className="empty"><MessageSquareText /><p>Tell your Admin what you worked on today.</p></div>}
      </div>
    </Card>
  );
}

function EnquiriesCard({ rows, onAdd }: { rows: Enquiry[]; onAdd: () => void }) {
  return (
    <Card title="Latest enquiries" text="Registered by you, with the salesperson now handling each one" link={['View all', '/reception']} className="table-card static">
      {rows.length ? (
        <div className="table-wrap"><table>
          <thead><tr><th>Customer</th><th>Contact</th><th>Source</th><th>Assigned to</th><th>Registered</th></tr></thead>
          <tbody>{rows.map(row => (
            <tr key={row.id}>
              <td><strong>{row.name}</strong><small>#{String(row.serial_no).padStart(4, '0')}</small></td>
              <td><span className="cell-icon"><Phone />{row.contact}</span></td>
              <td>{SOURCE_LABELS[row.lead_source] || row.lead_source}</td>
              <td>{row.assigned_name}</td>
              <td>{fmtDateTime(row.created_at)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      ) : <div className="empty"><ContactRound /><p>No enquiries yet.</p><button className="secondary" onClick={onAdd}><Plus />Register the first one</button></div>}
    </Card>
  );
}

function NextActionsCard({ items }: { items: NextAction[] }) {
  const nav = useNavigate();
  return (
    <Card title="Who to contact next" text="Your calls and visits in time order" link={['All follow-ups', '/follow-ups']} className="table-card">
      {items.length ? (
        <div className="table-wrap"><table>
          <thead><tr><th>Customer</th><th>Contact</th><th>Action</th><th>When</th><th>Note</th></tr></thead>
          <tbody>{items.map(item => (
            <tr key={item.id} onClick={() => nav(item.lead_id ? `/gre/${item.lead_id}` : '/follow-ups')}>
              <td><strong>{item.name}</strong>{item.lead_type && <StatusBadge type={item.lead_type} />}</td>
              <td><span className="cell-icon"><Phone />{item.contact}</span></td>
              <td>{ACTION_LABELS[item.type] || item.type}</td>
              <td><span className={isLate(item.scheduled_at) ? 'overdue-text' : ''}>{fmtDateTime(item.scheduled_at)}</span></td>
              <td>{item.remark || '—'}</td>
            </tr>
          ))}</tbody>
        </table></div>
      ) : <div className="empty"><CalendarCheck /><p>No follow-ups planned. Open a lead to schedule the next call or visit.</p></div>}
    </Card>
  );
}

function PerformanceCard({ sales }: { sales: Sales }) {
  const closed = sales.won + sales.lost;
  const stages = sales.stages.filter(stage => stage.key !== 'LOST' && (stage.count > 0 || stage.key === 'WON')).slice(-6);
  const max = Math.max(1, ...stages.map(stage => stage.count));
  return (
    <Card title="My performance" text={`This month: ${sales.month_leads} new leads, ${sales.month_won} won, ${sales.month_lost} lost${closed ? ` · ${Math.round((sales.won / closed) * 100)}% of all closed leads won` : ''}`} link={['Pipeline', '/sales-pipeline']}>
      <div className="funnel">
        {stages.map(stage => (
          <div key={stage.key} className="funnel-col" title={`${stage.label}: ${stage.count}`}>
            <div className="funnel-label"><small>{stage.label}</small><strong>{stage.count}</strong></div>
            <div className="funnel-bar" style={{ height: `${Math.max(6, (stage.count / max) * 100)}%`, ['--fill' as string]: stage.color }} />
          </div>
        ))}
      </div>
    </Card>
  );
}

function RequestsCard({ rows }: { rows: BookingRequest[] }) {
  return (
    <Card title="My booking requests" text="An Admin approves each request" link={['View all', '/booking-requests']}>
      <div className="work-list">
        {rows.map(row => (
          <div key={row.id} className="work-row">
            <span className="work-icon"><Building2 /></span>
            <div className="work-text"><strong>{row.lead_name} · Plot {row.plot_number}</strong>{row.decision_reason && <small>{row.decision_reason}</small>}</div>
            <b className={`inventory-status ${REQUEST_STATUS[row.status][1]}`}>{REQUEST_STATUS[row.status][0]}</b>
          </div>
        ))}
        {!rows.length && <div className="empty"><Building2 /><p>No requests yet. When a lead is won, open a plot to request the booking.</p></div>}
      </div>
    </Card>
  );
}

function SourcesCard({ sources }: { sources: Reception['sources'] }) {
  const max = Math.max(1, ...sources.map(source => source.count));
  return (
    <Card title="Where enquiries come from" text="All enquiries you registered">
      <div className="source-list">
        {sources.map(source => (
          <div className="source-row" key={source.source}>
            <div className="source-meta"><span>{SOURCE_LABELS[source.source] || source.source}</span><b>{source.count}</b></div>
            <div className="hatched-track"><span className="hatched-fill" style={{ width: `${Math.max(4, (source.count / max) * 100)}%`, ['--fill' as string]: '#2563eb' }} /></div>
          </div>
        ))}
        {!sources.length && <p className="dash-empty">Sources appear once you register enquiries.</p>}
      </div>
    </Card>
  );
}
