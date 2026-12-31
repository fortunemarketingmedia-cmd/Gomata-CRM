import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowDown, ArrowUp, ArrowUpRight, CalendarDays, CircleAlert, Clock3, Download, Info, MoreHorizontal, Phone, Plus, CalendarCheck } from '../icons';
import { api, fmtDate, fmtDateTime } from '../lib/api';
import type { Lead } from '../types';
import { StatusBadge } from '../components/StatusBadge';
import { LeadFormModal } from '../components/LeadFormModal';
import { useAuth } from '../contexts/AuthContext';

type Period = 'today' | 'week' | 'month' | 'year' | 'all';
type Metric = { value: number; previous: number; change: number; changePct: number };
type Insights = {
  period: Period;
  kpis: { leads: Metric; contacted: Metric; visits: Metric; won: Metric; booked: Metric & { count: number } };
  pipeline: { open: number; value: number };
  monthly: Array<{ month: number; leads: number; contacted: number; visits: number; won: number; bookings: number }>;
  sources: Array<{ source: string; count: number; previous: number }>;
  weekly: Array<{ day: string; hot: number; other: number }>;
  projects: Array<{ name: string; leads: number; value: number }>;
  funnel: Array<{ key: string; label: string; color: string; count: number }>;
  team: Array<{ id: number; name: string; leads: number; won: number }>;
};
type Reminder = { id: number; source: 'FOLLOWUP' | 'EVENT'; type: string; starts_at: string; title: string; lead_id?: number; name?: string };
type Summary = { stats: { overdue: number; overdue_tasks: number }; recent: Lead[]; reminders: Reminder[]; preferences: { showOverdueBanner: boolean } };

const PERIODS: Array<[Period, string]> = [['all', 'All'], ['today', 'Today'], ['week', 'Week'], ['month', 'Month'], ['year', 'Years']];
const PREVIOUS: Record<Period, string> = { all: 'all time', today: 'yesterday', week: 'last week', month: 'last month', year: 'last year' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SERIES = [
  { key: 'leads', label: 'New Leads', color: 'var(--c-blue)' },
  { key: 'contacted', label: 'Contacted', color: 'var(--c-pink)' },
  { key: 'won', label: 'Conversions', color: 'var(--c-green)' },
  { key: 'visits', label: 'Site Visits', color: 'var(--c-orange)' },
  { key: 'bookings', label: 'Bookings', color: 'var(--c-indigo)' }
] as const;
const SOURCE_LABELS: Record<string, string> = { META: 'Meta Lead Ads', INSTAGRAM: 'Instagram', FACEBOOK: 'Facebook', WHATSAPP: 'WhatsApp', WEBSITE: 'Website', GOOGLE: 'Google Ads', CHANNEL_PARTNER: 'Channel Partner', REFERRAL: 'Referral', WALK_IN: 'Walk-in', CALLING: 'Calling', MANUAL: 'Manual', OTHER: 'Others' };
const RING = ['var(--c-green)', 'var(--c-indigo)', 'var(--c-pink)', 'var(--c-orange)'];
const TEAM = ['var(--c-blue)', 'var(--c-indigo)', 'var(--c-violet)', 'var(--c-pink)', 'var(--c-orange)', 'var(--c-sky)', 'var(--c-rose)', 'var(--c-green)'];

const num = (value: number) => new Intl.NumberFormat('en-IN').format(Math.round(Number(value || 0)));
const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', notation: 'compact', maximumFractionDigits: 1 }).format(Number(value || 0));

export function DashboardPage() {
  const [period, setPeriod] = useState<Period>('month');
  const [insights, setInsights] = useState<Insights | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [add, setAdd] = useState(false);
  const nav = useNavigate();
  const { user } = useAuth();

  const loadSummary = () => api<Summary>('/dashboard').then(setSummary);
  useEffect(() => { void loadSummary(); }, []);
  useEffect(() => { void api<Insights>(`/dashboard/insights?period=${period}`).then(setInsights); }, [period]);

  const k = insights?.kpis;
  const overdue = (summary?.stats.overdue || 0) + (summary?.stats.overdue_tasks || 0);
  const kpis: Array<{ label: string; color: string; metric?: Metric; format?: (n: number) => string; to: string; hint: string }> = [
    { label: 'New Leads', color: 'var(--c-blue)', metric: k?.leads, to: '/gre', hint: 'Leads captured in the selected period' },
    { label: 'Contacted', color: 'var(--c-pink)', metric: k?.contacted, to: '/sales-pipeline', hint: 'Leads contacted for the first time' },
    { label: 'Site Visits', color: 'var(--c-orange)', metric: k?.visits, to: '/site-visits', hint: 'Site visits scheduled or completed' },
    { label: 'Conversions', color: 'var(--c-indigo)', metric: k?.won, to: '/sales-pipeline', hint: 'Leads moved to Closed Won' },
    { label: 'Booked Value', color: 'var(--c-green)', metric: k?.booked, format: money, to: '/inventory', hint: 'Value of plot bookings' }
  ];

  const exportData = () => {
    if (!insights) return;
    const rows = [['Metric', 'Current', 'Previous', 'Change %'], ...kpis.map(item => [item.label, item.metric?.value ?? 0, item.metric?.previous ?? 0, item.metric?.changePct ?? 0]), [], ['Month', ...SERIES.map(series => series.label)], ...insights.monthly.map(row => [MONTHS[row.month - 1], ...SERIES.map(series => row[series.key])])];
    const csv = rows.map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    link.download = `gomata-dashboard-${period}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  return (
    <>
      <div className="dash-toolbar">
        <div className="segmented">
          {PERIODS.map(([value, label]) => <button key={value} className={period === value ? 'active' : ''} onClick={() => setPeriod(value)}>{label}</button>)}
        </div>
        <div className="dash-toolbar-actions">
          <button className="secondary" onClick={exportData} disabled={!insights}><Download />Export Data</button>
        </div>
      </div>

      <section className="kpi-strip">
        {kpis.map(item => {
          const metric = item.metric;
          const up = (metric?.change ?? 0) >= 0;
          const format = item.format || num;
          return (
            <button key={item.label} className="kpi-cell" onClick={() => nav(item.to)}>
              <div className="kpi-top">
                <span className="kpi-label"><i style={{ background: item.color }} />{item.label}<Info aria-label={item.hint} /></span>
                <div className="kpi-value">
                  <strong>{metric ? format(metric.value) : '—'}</strong>
                  {metric && period !== 'all' && <em className={up ? 'pos' : 'neg'}>{up ? '+' : ''}{metric.changePct}%</em>}
                </div>
              </div>
              <div className="kpi-foot">
                {period === 'all'
                  ? <span className="muted">All time total</span>
                  : <><span className={`delta-icon ${up ? 'pos' : 'neg'}`}>{up ? <ArrowUp /> : <ArrowDown />}</span><b className={up ? 'pos' : 'neg'}>{metric ? format(Math.abs(metric.change)) : '—'}</b><span className="muted">· vs {PREVIOUS[period]}</span></>}
              </div>
            </button>
          );
        })}
      </section>

      {summary?.preferences.showOverdueBanner && overdue > 0 && (
        <button className="overdue-banner" onClick={() => nav('/calendar')}>
          <CircleAlert />
          <span><strong>{overdue} overdue action{overdue === 1 ? '' : 's'} need attention</strong><small>{summary.stats.overdue} follow-ups · {summary.stats.overdue_tasks} assigned tasks</small></span>
          <ArrowUpRight />
        </button>
      )}

      <OverviewChart monthly={insights?.monthly || []} />

      <div className="dash-toolbar second">
        <div>
          <h3 className="dash-heading">Performance breakdown</h3>
          <p className="muted">Hello {user?.name.split(' ')[0]}, here is how the pipeline is moving.</p>
        </div>
        <div className="dash-toolbar-actions">
          <button className="secondary" onClick={() => nav('/calendar')}><CalendarDays />Open Calendar</button>
          <span className="toolbar-divider" />
          <button className="primary" onClick={() => setAdd(true)}><Plus />Add New Lead</button>
        </div>
      </div>

      <div className="dash-grid">
        <SourcesCard sources={insights?.sources || []} period={period} />
        <ProjectsCard projects={insights?.projects || []} />
        <TemperatureCard weekly={insights?.weekly || []} />
        <FunnelCard funnel={insights?.funnel || []} onOpen={() => nav('/sales-pipeline')} />
        <TeamCard team={insights?.team || []} pipeline={insights?.pipeline} />
      </div>

      <div className="dashboard-grid">
        <section className="card table-card">
          <div className="card-head"><div><h3>Recent Leads</h3><p>Latest enquiries captured by your team</p></div><button className="text-button" onClick={() => nav('/gre')}>View all <ArrowUpRight /></button></div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Customer</th><th>Contact</th><th>Lead type</th><th>Enquiry</th><th>Next action</th></tr></thead>
              <tbody>
                {summary?.recent.map(lead => (
                  <tr key={lead.id} onClick={() => nav(`/gre/${lead.id}`)}>
                    <td><strong>{lead.name}</strong><small>#{String(lead.serial_no).padStart(4, '0')}</small></td>
                    <td><span className="cell-icon"><Phone />{lead.contact}</span></td>
                    <td><StatusBadge type={lead.lead_type} /></td>
                    <td>{fmtDate(lead.enquiry_date)}</td>
                    <td>{lead.next_followup ? fmtDateTime(lead.next_followup) : <span className="muted">Not scheduled</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section className="card reminder-card">
          <div className="card-head"><div><h3>Today’s Schedule</h3><p>Tasks, meetings and customer actions</p></div><button className="text-button" onClick={() => nav('/calendar')}>Full calendar</button></div>
          <div className="reminder-list">
            {summary?.reminders.map(reminder => (
              <button key={`${reminder.source}-${reminder.id}`} onClick={() => reminder.lead_id ? nav(`/gre/${reminder.lead_id}`) : nav('/calendar')}>
                <span><Clock3 /></span>
                <div><strong>{reminder.name || reminder.title}</strong><small>{reminder.type.replaceAll('_', ' ')}</small><p>{reminder.title}</p></div>
                <time>{new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit' }).format(new Date(reminder.starts_at))}</time>
              </button>
            ))}
            {summary?.reminders.length === 0 && <div className="empty"><CalendarCheck /><p>No tasks, meetings or follow-ups today.</p></div>}
          </div>
        </section>
      </div>

      {add && <LeadFormModal onClose={() => setAdd(false)} onCreated={() => void loadSummary()} onSaved={lead => { setAdd(false); void loadSummary(); nav(`/gre/${lead.id}`); }} />}
    </>
  );
}

function CardHead({ title, hint, action }: { title: string; hint: string; action?: () => void }) {
  return (
    <div className="dash-card-head">
      <h3>{title}<Info aria-label={hint} /></h3>
      <button className="dots" aria-label={`${title} options`} onClick={action} title={action ? 'Open details' : hint}><MoreHorizontal /></button>
    </div>
  );
}

function OverviewChart({ monthly }: { monthly: Insights['monthly'] }) {
  const currentMonth = new Date().getMonth() + 1;
  const [active, setActive] = useState<number>(currentMonth);
  const totals = monthly.map(row => SERIES.reduce((sum, series) => sum + Number(row[series.key] || 0), 0));
  const max = Math.max(4, ...totals);
  const step = niceStep(max / 4);
  const top = step * 4;
  const ticks = [4, 3, 2, 1, 0].map(index => index * step);
  const activeRow = monthly.find(row => row.month === active);

  return (
    <section className="card overview-card">
      <div className="dash-card-head">
        <h3>Overview Analytics</h3>
        <div className="legend-inline">{SERIES.map(series => <span key={series.key}><i style={{ background: series.color }} />{series.label}</span>)}</div>
      </div>
      <div className="overview-chart">
        <div className="y-axis">{ticks.map(tick => <span key={tick}>{num(tick)}</span>)}</div>
        <div className="plot">
          {ticks.map(tick => <i key={tick} className="gridline" style={{ bottom: `${(tick / top) * 100}%` }} />)}
          {MONTHS.map((label, index) => {
            const row = monthly[index];
            const month = index + 1;
            const total = totals[index] || 0;
            const isActive = month === active;
            return (
              <div key={label} className={`bar-col ${isActive ? 'active' : ''} ${month > currentMonth ? 'future' : ''}`} onMouseEnter={() => setActive(month)} onFocus={() => setActive(month)} tabIndex={0} aria-label={`${label}: ${total} activities`}>
                <div className="bar-stack" style={{ height: `${(total / top) * 100}%` }}>
                  {[...SERIES].reverse().map(series => {
                    const value = Number(row?.[series.key] || 0);
                    return value ? <span key={series.key} style={{ flexGrow: value, background: series.color }} /> : null;
                  })}
                  {!total && <span className="bar-empty" />}
                </div>
                <small>{label}</small>
                {isActive && activeRow && (
                  <div className={`chart-tooltip ${index > 8 ? 'left' : ''}`} role="tooltip">
                    {SERIES.map(series => (
                      <div key={series.key}><i style={{ background: series.color }} /><span><strong>{num(Number(activeRow[series.key] || 0))}</strong><small>{series.label}</small></span></div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function niceStep(raw: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(1, raw)));
  const unit = raw / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * power;
}

function SourcesCard({ sources, period }: { sources: Insights['sources']; period: Period }) {
  const max = Math.max(1, ...sources.map(source => source.count));
  const colors = ['#2563eb', '#4f6ef2', '#6d72f3', '#7c6cf2', '#8b5cf6', '#a855f7'];
  return (
    <section className="card dash-card sources-card">
      <CardHead title="Lead Sources" hint="Leads captured per source and change versus the previous period" />
      <div className="source-list">
        {sources.map((source, index) => {
          const change = source.previous ? Math.round(((source.count - source.previous) / source.previous) * 100) : source.count ? 100 : 0;
          const up = change >= 0;
          return (
            <div className="source-row" key={source.source}>
              <div className="source-meta">
                <span>{SOURCE_LABELS[source.source] || source.source}</span>
                <b>{num(source.count)}</b>
                {period !== 'all' && <em className={up ? 'pos' : 'neg'}><span className={`delta-icon ${up ? 'pos' : 'neg'}`}>{up ? <ArrowUp /> : <ArrowDown />}</span>({up ? '+' : ''}{change}%)</em>}
              </div>
              <div className="hatched-track">
                <span className="hatched-fill" style={{ width: `${Math.max(4, (source.count / max) * 100)}%`, ['--fill' as string]: colors[index % colors.length] }} />
              </div>
            </div>
          );
        })}
        {!sources.length && <p className="dash-empty">No leads in this period yet.</p>}
      </div>
    </section>
  );
}

function ProjectsCard({ projects }: { projects: Insights['projects'] }) {
  const total = projects.reduce((sum, project) => sum + project.leads, 0);
  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <section className="card dash-card projects-card">
      <CardHead title="Leads by Project" hint="Share of leads for the four largest projects" />
      <div className="projects-body">
        <svg viewBox="0 0 140 140" className="ring" role="img" aria-label="Leads by project">
          <circle cx="70" cy="70" r={radius} fill="none" stroke="var(--track)" strokeWidth="18" />
          {projects.map((project, index) => {
            const share = total ? project.leads / total : 0;
            const length = share * circumference;
            const segment = <circle key={project.name} cx="70" cy="70" r={radius} fill="none" stroke={RING[index % RING.length]} strokeWidth="18" strokeDasharray={`${Math.max(0, length - 3)} ${circumference}`} strokeDashoffset={-offset} strokeLinecap="butt" transform="rotate(-90 70 70)" />;
            offset += length;
            return segment;
          })}
          <text x="70" y="66" textAnchor="middle" className="ring-value">{num(total)}</text>
          <text x="70" y="84" textAnchor="middle" className="ring-label">leads</text>
        </svg>
        <ul className="legend-list">
          {projects.map((project, index) => (
            <li key={project.name}><i style={{ background: RING[index % RING.length] }} /><span>{project.name}</span><b>{num(project.leads)}</b><small>{total ? Math.round((project.leads / total) * 100) : 0}%</small></li>
          ))}
          {!projects.length && <li className="dash-empty">No projects yet.</li>}
        </ul>
      </div>
    </section>
  );
}

function TemperatureCard({ weekly }: { weekly: Insights['weekly'] }) {
  const hot = weekly.reduce((sum, day) => sum + day.hot, 0);
  const other = weekly.reduce((sum, day) => sum + day.other, 0);
  const max = Math.max(1, ...weekly.flatMap(day => [day.hot, day.other]));
  return (
    <section className="card dash-card temperature-card">
      <CardHead title="Lead Temperature" hint="Hot versus warm and cold leads captured over the last 7 days" />
      <div className="temp-legend">
        <span><i style={{ background: 'var(--c-pink)' }} />Hot<b>{num(hot)}</b></span>
        <span><i style={{ background: 'var(--c-blue)' }} />Warm &amp; Cold<b>{num(other)}</b></span>
      </div>
      <div className="pair-bars">
        {weekly.map(day => (
          <div key={day.day} className="pair">
            <div className="pair-plot">
              <span style={{ height: `${Math.max(3, (day.hot / max) * 100)}%`, background: 'var(--c-pink)' }} title={`${day.hot} hot`} />
              <span style={{ height: `${Math.max(3, (day.other / max) * 100)}%`, background: 'var(--c-blue)' }} title={`${day.other} warm or cold`} />
            </div>
            <small>{new Intl.DateTimeFormat('en-IN', { weekday: 'short' }).format(new Date(day.day))}</small>
          </div>
        ))}
      </div>
    </section>
  );
}

function FunnelCard({ funnel, onOpen }: { funnel: Insights['funnel']; onOpen: () => void }) {
  // Keep the funnel readable: populated open stages (up to five) followed by Closed Won.
  const stages = useMemo(() => {
    const open = funnel.filter(stage => stage.key !== 'LOST' && stage.key !== 'WON');
    const populated = open.filter(stage => stage.count > 0);
    const shown = (populated.length ? populated : open).slice(0, 5);
    const won = funnel.find(stage => stage.key === 'WON');
    return won ? [...shown, won] : shown;
  }, [funnel]);
  const max = Math.max(1, ...stages.map(stage => stage.count));
  return (
    <section className="card dash-card funnel-card">
      <CardHead title="Pipeline Funnel" hint="Current number of leads in every pipeline stage" action={onOpen} />
      <div className="funnel">
        {stages.map(stage => (
          <div key={stage.key} className="funnel-col" title={`${stage.label}: ${stage.count}`}>
            <div className="funnel-label"><small>{stage.label}</small><strong>{num(stage.count)}</strong></div>
            <div className="funnel-bar" style={{ height: `${Math.max(6, (stage.count / max) * 100)}%`, ['--fill' as string]: stage.color }} />
          </div>
        ))}
      </div>
    </section>
  );
}

function TeamCard({ team, pipeline }: { team: Insights['team']; pipeline?: Insights['pipeline'] }) {
  const total = team.reduce((sum, member) => sum + member.leads, 0);
  return (
    <section className="card dash-card team-card">
      <CardHead title="Team Overview" hint="Leads currently owned by each team member" />
      {team.length ? (
        <>
          <div className="segment-bar">
            {team.filter(member => member.leads > 0).map((member, index) => <span key={member.id} style={{ flexGrow: member.leads, background: TEAM[index % TEAM.length] }} title={`${member.name}: ${member.leads}`} />)}
            {!total && <span style={{ flexGrow: 1, background: 'var(--track)' }} />}
          </div>
          <div className="team-grid">
            {team.slice(0, 8).map((member, index) => (
              <div key={member.id}>
                <small><i style={{ background: TEAM[index % TEAM.length] }} />{member.name.split(' ')[0]}</small>
                <strong>{num(member.leads)}{member.won > 0 && <em className="pos">{member.won} won</em>}</strong>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="team-grid single">
          <div><small>Open pipeline</small><strong>{num(pipeline?.open || 0)}</strong></div>
          <div><small>Pipeline value</small><strong>{money(pipeline?.value || 0)}</strong></div>
        </div>
      )}
    </section>
  );
}
