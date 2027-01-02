import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Edit3, KeyRound, LockKeyhole, LogOut, ShieldCheck, UserCheck, ShieldAlert, UserPlus, UserX, X } from '../icons';
import { api, fmtDateTime } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from './Toast';

type Role = 'ADMIN' | 'EMPLOYEE' | 'RECEPTIONIST' | 'SALESPERSON';
type Staff = {
  id: number; name: string; email: string; phone: string; role: Role; role_label: string; active: boolean;
  last_login_at: string | null; locked_until: string | null; project_ids: number[]; open_leads: number; active_sessions: number; accepting_leads?: boolean;
};
type Seat = { role: Role; seat_limit: number; allocated: number; available: number };
type Project = { id: number; name: string };
type LinkNotice = { title: string; link: string; expiresAt: string; emailed: boolean };

/*
 * These panels live inside the Settings <form>, so they never render their own
 * <form>: inputs are read on button click and dialogs are portalled to <body>.
 */
function Dialog({ title, eyebrow, onClose, children }: { title: string; eyebrow: string; onClose: () => void; children: React.ReactNode }) {
  return createPortal(
    <div className="modal-layer" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head"><div><span className="eyebrow">{eyebrow}</span><h2>{title}</h2></div><button type="button" className="icon-button" onClick={onClose} aria-label="Close"><X /></button></div>
        <div className="modal-body">{children}</div>
      </div>
    </div>,
    document.body
  );
}

function LinkDialog({ notice, onClose }: { notice: LinkNotice; onClose: () => void }) {
  const toast = useToast();
  const copy = async () => { await navigator.clipboard.writeText(notice.link); toast.show('Link copied'); };
  return (
    <Dialog title={notice.title} eyebrow="ONE-TIME LINK" onClose={onClose}>
      <p>{notice.emailed ? 'The link was also sent by e-mail. ' : 'E-mail delivery is not configured, so share this link with the person directly. '}
        It works once and expires {fmtDateTime(notice.expiresAt)}. It will not be shown again.</p>
      <label>Link<input readOnly value={notice.link} onFocus={event => event.currentTarget.select()} /></label>
      <div className="modal-actions"><button type="button" className="secondary" onClick={() => void copy()}><Copy />Copy link</button><button type="button" className="primary" onClick={onClose}>Done</button></div>
    </Dialog>
  );
}

/** What the person will see after signing in, in plain words. */
const ROLE_NOTES: Record<Role, string> = {
  ADMIN: 'Full control: staff, leads, projects, bookings, payments, reports and settings.',
  EMPLOYEE: 'Own tasks, calendar and daily work updates. No customer, sales or payment records.',
  RECEPTIONIST: 'Everything an Employee has, plus registering enquiries and the enquiry QR. No sales or payments.',
  SALESPERSON: 'Everything an Employee has, plus their own leads, follow-ups, visits, plots and booking requests.'
};

function AccountReadyDialog({ account, onClose }: { account: { name: string; email: string; role: string }; onClose: () => void }) {
  const toast = useToast();
  const address = `${window.location.origin}/login`;
  const copy = async () => { await navigator.clipboard.writeText(`Gomata Vision CRM\nSign in: ${address}\nEmail: ${account.email}`); toast.show('Sign-in details copied'); };
  return (
    <Dialog title={`${account.name} can sign in now`} eyebrow="ACCOUNT CREATED" onClose={onClose}>
      <p>Share these details and the password you chose. The {account.role} dashboard opens automatically.</p>
      <label>Sign-in page<input readOnly value={address} onFocus={event => event.currentTarget.select()} /></label>
      <label>Email<input readOnly value={account.email} onFocus={event => event.currentTarget.select()} /></label>
      <div className="modal-actions"><button type="button" className="secondary" onClick={() => void copy()}><Copy />Copy details</button><button type="button" className="primary" onClick={onClose}>Done</button></div>
    </Dialog>
  );
}

function StaffDialog({ staff, roles, seats, projects, onSeatsChanged, onClose, onSaved }: { seats: Seat[]; onSeatsChanged: () => Promise<void>; staff: Staff | null; roles: { value: Role; label: string }[]; projects: Project[]; onClose: () => void; onSaved: (notice?: LinkNotice, ready?: { name: string; email: string; role: string }) => void }) {
  const { user } = useAuth();
  const toast = useToast();
  const [form, setForm] = useState({ name: staff?.name || '', email: staff?.email || '', phone: staff?.phone || '', role: (staff?.role || 'SALESPERSON') as Role, password: '', projectIds: staff?.project_ids || [] });
  const [busy, setBusy] = useState(false);
  const self = staff?.id === user?.id;
  const seat = seats.find(item => item.role === form.role);
  const roleLabel = roles.find(role => role.value === form.role)?.label || form.role;
  // Only a new seat holder needs a free seat: a new account, or an active account moving to another role.
  const needsSeat = Boolean(seat && seat.available < 1 && (!staff || (staff.active && staff.role !== form.role)));
  const addSeat = async () => {
    if (!seat) return;
    setBusy(true);
    try {
      await api(`/licences/${form.role}`, { method: 'PATCH', body: JSON.stringify({ limit: seat.seat_limit + 1 }) });
      await onSeatsChanged();
      toast.show(`${roleLabel} seats: ${seat.seat_limit + 1}`);
    } catch (error: any) { toast.show(error.message, 'error'); } finally { setBusy(false); }
  };
  const toggleProject = (id: number) => setForm(current => ({ ...current, projectIds: current.projectIds.includes(id) ? current.projectIds.filter(item => item !== id) : [...current.projectIds, id] }));
  const save = async () => {
    setBusy(true);
    try {
      if (staff) {
        await api(`/staff/${staff.id}`, { method: 'PATCH', body: JSON.stringify({ name: form.name, email: form.email, phone: form.phone, role: self ? undefined : form.role, projectIds: form.projectIds }) });
        toast.show('Staff member updated');
        onSaved();
      } else {
        const result = await api<{ setupLink?: string; setupExpiresAt?: string; emailed?: boolean }>('/staff', { method: 'POST', body: JSON.stringify(form) });
        toast.show('Staff member created');
        onSaved(result.setupLink ? { title: `Account set-up link for ${form.name}`, link: result.setupLink, expiresAt: result.setupExpiresAt!, emailed: Boolean(result.emailed) } : undefined, { name: form.name, email: form.email, role: roleLabel });
      }
    } catch (error: any) { toast.show(error.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <Dialog title={staff ? `Edit ${staff.name}` : 'Add user'} eyebrow="STAFF ACCOUNT" onClose={onClose}>
      <div className="form-grid two">
        <label>Full name *<input value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} required minLength={2} /></label>
        <label>Email address *<input type="email" value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} required /></label>
        <label>Phone<input inputMode="tel" value={form.phone} onChange={event => setForm({ ...form, phone: event.target.value })} /></label>
        <label>Role *<select value={form.role} disabled={self} onChange={event => setForm({ ...form, role: event.target.value as Role })}>{roles.map(role => <option key={role.value} value={role.value}>{role.label}</option>)}</select>{self && <small>You cannot change your own role.</small>}</label>
        {!staff && <label>Password<input type="password" autoComplete="new-password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} placeholder="Choose a password" /><small>At least 10 characters with letters and numbers. Leave it blank to get a link where they choose their own.</small></label>}
      </div>
      <div className="role-note"><span><strong>{roleLabel}:</strong> {ROLE_NOTES[form.role]}</span></div>
      {needsSeat && <div className="role-note warn"><span>{seat!.seat_limit ? `All ${seat!.seat_limit} ${roleLabel} seats are in use.` : `There is no ${roleLabel} seat yet.`} Add a seat to continue.</span><button type="button" className="secondary" disabled={busy} onClick={() => void addSeat()}>Add 1 seat</button></div>}
      {form.role === 'SALESPERSON' && projects.length > 0 && <fieldset><legend>Project access</legend><small>No selection means access to every project.</small><div className="step-selector">{projects.map(project => <label key={project.id} className={form.projectIds.includes(project.id) ? 'selected' : ''}><input type="checkbox" checked={form.projectIds.includes(project.id)} onChange={() => toggleProject(project.id)} /><ShieldCheck /><span>{project.name}</span></label>)}</div></fieldset>}
      {staff && <p className="muted">Changing the role, project access or email signs this person out of every device.</p>}
      <div className="modal-actions"><button type="button" className="secondary" onClick={onClose}>Cancel</button><button type="button" className="primary" disabled={busy || needsSeat || form.name.trim().length < 2 || !form.email} onClick={() => void save()}>{busy ? 'Saving…' : staff ? 'Save changes' : 'Create account'}</button></div>
    </Dialog>
  );
}

export function StaffPanel() {
  const { user, can } = useAuth();
  const toast = useToast();
  const manage = can('staff.manage');
  const [staff, setStaff] = useState<Staff[]>([]);
  const [roles, setRoles] = useState<{ value: Role; label: string }[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [editing, setEditing] = useState<Staff | null | 'new'>(null);
  const [notice, setNotice] = useState<LinkNotice | null>(null);
  const [ready, setReady] = useState<{ name: string; email: string; role: string } | null>(null);
  const [seats, setSeats] = useState<Seat[]>([]);
  const loadSeats = async () => { setSeats((await api<{ limits: Seat[] }>('/licences')).limits); };
  const load = async () => {
    const result = await api<{ staff: Staff[]; roles: { value: Role; label: string }[] }>('/staff');
    setStaff(result.staff); setRoles(result.roles);
    await loadSeats();
  };
  useEffect(() => {
    void load().catch(error => toast.show(error.message, 'error'));
    void api<{ projects: Project[] }>('/inventory/projects').then(result => setProjects(result.projects)).catch(() => setProjects([]));
  }, []);
  const projectName = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const act = async (member: Staff, action: 'deactivate' | 'activate' | 'reset-password' | 'revoke-sessions') => {
    const confirmText = {
      deactivate: `Deactivate ${member.name}? They are signed out immediately and cannot sign in until reactivated. Their leads stay assigned to them.`,
      activate: '', 'reset-password': `Issue a password reset link for ${member.name}?`, 'revoke-sessions': `Sign ${member.name} out of every device?`
    }[action];
    if (confirmText && !window.confirm(confirmText)) return;
    try {
      const result = await api<{ resetLink?: string; expiresAt?: string; emailed?: boolean; sessionsRevoked?: number }>(`/staff/${member.id}/${action}`, { method: 'POST', body: '{}' });
      if (result.resetLink) setNotice({ title: `Password reset link for ${member.name}`, link: result.resetLink, expiresAt: result.expiresAt!, emailed: Boolean(result.emailed) });
      else toast.show({ deactivate: 'Account deactivated', activate: 'Account reactivated', 'reset-password': 'Reset link issued', 'revoke-sessions': `${result.sessionsRevoked ?? 0} session(s) ended` }[action]);
      await load();
    } catch (error: any) { toast.show(error.message, 'error'); }
  };
  const toggleLeads = async (member: Staff) => {
    try {
      await api(`/staff/${member.id}`, { method: 'PATCH', body: JSON.stringify({ acceptingLeads: member.accepting_leads === false }) });
      toast.show(member.accepting_leads === false ? `${member.name} will receive new leads again` : `${member.name} will not receive auto-assigned leads`);
      await load();
    } catch (error: any) { toast.show(error.message, 'error'); }
  };
  return (
    <div className="staff-admin">
      <div className="staff-admin-head">
        <p>{manage ? 'Add a person, choose their role, and they sign in on the normal CRM login page. Channel partner logins are created under Channel Partners.' : 'Read-only view. Only administrators can change staff accounts.'}</p>
        {manage && <button type="button" className="primary" onClick={() => setEditing('new')}><UserPlus />Add user</button>}
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th>Name</th><th>Role</th><th>Projects</th><th>Status</th><th>Last sign-in</th>{manage && <th>Actions</th>}</tr></thead>
        <tbody>{staff.map(member => {
          const locked = member.locked_until && new Date(member.locked_until) > new Date();
          return <tr key={member.id}>
            <td><strong>{member.name}{member.id === user?.id ? ' (you)' : ''}</strong><small>{member.email}</small></td>
            <td>{member.role_label}<small>{member.open_leads} open lead{member.open_leads === 1 ? '' : 's'}{member.accepting_leads === false ? ' · not taking new leads' : ''}</small></td>
            <td>{member.role === 'ADMIN' || !member.project_ids.length ? <span className="muted">All projects</span> : member.project_ids.map(id => projectName.get(id) || `#${id}`).join(', ')}</td>
            <td><b className={`inventory-status ${member.active ? (locked ? 'blocked' : 'active') : 'cancelled'}`}>{member.active ? (locked ? 'Locked' : 'Active') : 'Deactivated'}</b><small>{member.active_sessions} active session{member.active_sessions === 1 ? '' : 's'}</small></td>
            <td>{member.last_login_at ? fmtDateTime(member.last_login_at) : <span className="muted">Never</span>}</td>
            {manage && <td><div className="row-actions">
              <button type="button" title="Edit" onClick={() => setEditing(member)}><Edit3 /></button>
              {member.active && <button type="button" title={member.accepting_leads === false ? 'Resume auto-assigned leads' : 'Pause auto-assigned leads (leave, busy)'} onClick={() => void toggleLeads(member)}>{member.accepting_leads === false ? <UserCheck /> : <ShieldAlert />}</button>}
              {member.id !== user?.id && member.active && <button type="button" title="Issue password reset link" onClick={() => void act(member, 'reset-password')}><KeyRound /></button>}
              {member.active_sessions > 0 && member.id !== user?.id && <button type="button" title="Sign out everywhere" onClick={() => void act(member, 'revoke-sessions')}><LogOut /></button>}
              {member.id !== user?.id && (member.active
                ? <button type="button" title="Deactivate" onClick={() => void act(member, 'deactivate')}><UserX /></button>
                : <button type="button" title="Reactivate" onClick={() => void act(member, 'activate')}><UserCheck /></button>)}
            </div></td>}
          </tr>;
        })}</tbody>
      </table></div>
      {editing && <StaffDialog staff={editing === 'new' ? null : editing} roles={roles} seats={seats} projects={projects} onSeatsChanged={loadSeats} onClose={() => setEditing(null)} onSaved={(link, account) => { setEditing(null); if (link) setNotice(link); else if (account) setReady(account); void load(); }} />}
      {ready && <AccountReadyDialog account={ready} onClose={() => setReady(null)} />}
      {notice && <LinkDialog notice={notice} onClose={() => setNotice(null)} />}
    </div>
  );
}

type AuditLog = { id: number; action: string; entity_type: string; entity_id: number | null; metadata: Record<string, unknown>; actor_type: string; ip_address: string | null; created_at: string; user_name: string | null; partner_name: string | null };

export function AuditLogPanel() {
  const toast = useToast();
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [actions, setActions] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [filters, setFilters] = useState({ action: '', from: '', to: '' });
  const [offset, setOffset] = useState(0);
  const limit = 50;
  useEffect(() => {
    const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    api<{ logs: AuditLog[]; total: number; actions: string[] }>(`/audit-logs?${query}`)
      .then(result => { setLogs(result.logs); setTotal(result.total); setActions(result.actions); })
      .catch(error => toast.show(error.message, 'error'));
  }, [filters, offset]);
  const actor = (log: AuditLog) => log.user_name || log.partner_name || (log.actor_type === 'PUBLIC' ? 'Public / anonymous' : log.actor_type === 'SYSTEM' ? 'System' : '—');
  const describe = (metadata: Record<string, unknown>) => Object.entries(metadata || {}).filter(([, value]) => value !== null && value !== undefined && value !== '').slice(0, 6).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`).join(' · ');
  return (
    <div className="audit-log">
      <div className="form-grid three">
        <label>Action<select value={filters.action} onChange={event => { setOffset(0); setFilters({ ...filters, action: event.target.value }); }}><option value="">All actions</option>{actions.map(action => <option key={action} value={action}>{action.replace(/_/g, ' ').toLowerCase()}</option>)}</select></label>
        <label>From<input type="date" value={filters.from} onChange={event => { setOffset(0); setFilters({ ...filters, from: event.target.value }); }} /></label>
        <label>To<input type="date" value={filters.to} onChange={event => { setOffset(0); setFilters({ ...filters, to: event.target.value }); }} /></label>
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>Details</th></tr></thead>
        <tbody>{logs.map(log => <tr key={log.id}>
          <td>{fmtDateTime(log.created_at)}<small>{log.ip_address || ''}</small></td>
          <td>{actor(log)}</td>
          <td><strong>{log.action.replace(/_/g, ' ').toLowerCase()}</strong></td>
          <td>{log.entity_type.toLowerCase().replace(/_/g, ' ')}{log.entity_id ? ` #${log.entity_id}` : ''}</td>
          <td><small className="audit-details">{describe(log.metadata)}</small></td>
        </tr>)}
        {!logs.length && <tr><td colSpan={5}><span className="muted">No audit records match these filters.</span></td></tr>}</tbody>
      </table></div>
      <div className="audit-pager"><span className="muted">{total ? `${offset + 1}–${Math.min(offset + limit, total)} of ${total}` : '0 records'}</span><div><button type="button" className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>Newer</button><button type="button" className="secondary" disabled={offset + limit >= total} onClick={() => setOffset(offset + limit)}>Older</button></div></div>
    </div>
  );
}

export function ChangePasswordPanel() {
  const toast = useToast();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (form.newPassword !== form.confirm) return toast.show('The new passwords do not match', 'error');
    setBusy(true);
    try {
      const result = await api<{ otherSessionsRevoked: number }>('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: form.currentPassword, newPassword: form.newPassword }) });
      toast.show(result.otherSessionsRevoked ? `Password changed. ${result.otherSessionsRevoked} other session(s) signed out.` : 'Password changed');
      setForm({ currentPassword: '', newPassword: '', confirm: '' });
    } catch (error: any) { toast.show(error.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="change-password">
      <h4><LockKeyhole />Change password</h4>
      <div className="form-grid three">
        <label>Current password<input type="password" autoComplete="current-password" value={form.currentPassword} onChange={event => setForm({ ...form, currentPassword: event.target.value })} /></label>
        <label>New password<input type="password" autoComplete="new-password" value={form.newPassword} onChange={event => setForm({ ...form, newPassword: event.target.value })} /><small>At least 10 characters with letters and numbers.</small></label>
        <label>Confirm new password<input type="password" autoComplete="new-password" value={form.confirm} onChange={event => setForm({ ...form, confirm: event.target.value })} /></label>
      </div>
      <button type="button" className="secondary" disabled={busy || !form.currentPassword || form.newPassword.length < 10} onClick={() => void save()}>{busy ? 'Saving…' : 'Update password'}</button>
    </div>
  );
}
