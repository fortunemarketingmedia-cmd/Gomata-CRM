import { Suspense } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  ContactRound,
  CalendarClock,
  Bell,
  Settings,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  BarChart3,
  Columns3
  ,CalendarDays
  ,BadgeCheck
  ,KeyRound
  ,MessageSquareText
  ,Building2
  ,UsersRound
  ,MapPin
  ,Search
  ,Target
  ,ChevronDown
  ,HelpCircle
  ,LogOut
} from '../icons';
import { Brand } from './Brand';
import { useAuth } from '../contexts/AuthContext';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useToast } from './Toast';

const navGroups = [
  { label: 'Main menu', items: [
    ['Dashboard', '/', LayoutDashboard, null],
    ['Analytics', '/analytics', BarChart3, 'dashboard.view'],
    ['Enquiries', '/reception', ContactRound, 'reception.view'],
    ['Calendar', '/calendar', CalendarDays, null],
    ['Work updates', '/work-updates', MessageSquareText, 'work.manage']
  ] },
  { label: 'Sales', items: [
    ['Leads', '/gre', ContactRound, 'leads.view'],
    ['Pipeline', '/sales-pipeline', Columns3, 'leads.view'],
    ['Follow-ups', '/follow-ups', CalendarClock, 'followups.manage'],
    ['Booking requests', '/booking-requests', BadgeCheck, 'bookings.request']
  ] },
  { label: 'Growth', items: [
    ['Campaigns', '/campaigns', Target, 'campaigns.view'],
    ['Channel Partners', '/channel-partners', UsersRound, 'partners.view']
  ] },
  { label: 'Operations', items: [
    ['Site Visits', '/site-visits', MapPin, 'followups.manage'],
    ['Inventory', '/inventory', Building2, 'inventory.view'],
    ['Staff licences', '/licences', KeyRound, 'licences.view']
  ] }
] as const;

const titles: Record<string, [string, string]> = {
  '/': ['Dashboard', 'Live overview of leads, pipeline and collections'],
  '/gre': ['Leads', 'Every enquiry captured by your team'],
  '/sales-pipeline': ['Sales Pipeline', 'Move leads through your configurable stages'],
  '/follow-ups': ['Follow-ups & Visits', 'Today’s customer actions and reminders'],
  '/calendar': ['Calendar', 'Tasks, meetings and visits in one schedule'],
  '/campaigns': ['Campaigns', 'Marketing campaigns and their performance'],
  '/site-visits': ['Site Visits', 'Confirmed visits, attendance and feedback'],
  '/channel-partners': ['Channel Partners', 'Partner accounts, KYC and payouts'],
  '/inventory': ['Inventory', 'Projects, units, holds and bookings'],
  '/analytics': ['Analytics', 'Sales, operations and inventory reporting'],
  '/work-updates': ['Work Updates', 'Daily updates and task progress'],
  '/reception': ['Enquiries', 'Customers you registered and who is handling them'],
  '/licences': ['Staff licences', 'Seats for each role and who uses them'],
  '/booking-requests': ['Booking Requests', 'Property booking approvals'],
  '/notifications': ['Notifications', 'Reminders and alerts for your account'],
  '/settings': ['Settings', 'Workspace, workflow and account preferences']
};

export function AppShell() {
  const { user, logout, can } = useAuth();
  const [userMenu, setUserMenu] = useState(false);
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem('gomata_sidebar_collapsed') === 'true'
  );
  const [unread, setUnread] = useState(0);
  const [globalSearch, setGlobalSearch] = useState('');
  const globalSearchRef = useRef<HTMLInputElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const shownNotificationIds = useRef(new Set<number>());

  useEffect(() => {
    const fetchNotes = () =>
      api<{ unread: number; notifications: any[] }>('/notifications')
        .then(r => {
          r.notifications.filter(note=>!note.is_read&&(note.followup_id||note.event_id)).slice(0,5).forEach(note=>{
            if(shownNotificationIds.current.has(Number(note.id)))return;
            shownNotificationIds.current.add(Number(note.id));
            toast.show(`${note.title}: ${note.message || note.name}`,'reminder',{persistent:true,key:`reminder-${note.id}`,onDismiss:()=>{void api(`/notifications/${note.id}/read`,{method:'PATCH'}).then(()=>setUnread(current=>Math.max(0,current-1)))}});
          });
          setUnread(r.unread);
        })
        .catch(() => {});

    void fetchNotes();
    const id = setInterval(fetchNotes, 30_000);
    return () => clearInterval(id);
  }, [location.pathname]);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        globalSearchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

  // Admins already work every enquiry in Leads, so the reception list is only listed for receptionists.
  const shown = (item: (typeof navGroups)[number]['items'][number]) => (!item[3] || can(item[3])) && !(item[1] === '/reception' && can('leads.view'));
  const title = location.pathname === '/' && !can('dashboard.view') ? ['Dashboard', 'Your work for today'] : titles[location.pathname];

  const toggleCollapsed = () =>
    setCollapsed(current => {
      localStorage.setItem('gomata_sidebar_collapsed', String(!current));
      return !current;
    });

  const role =
    ({
      ADMIN:'Admin',EMPLOYEE:'Employee',RECEPTIONIST:'Receptionist',SALESPERSON:'Salesperson'
    } as Record<string, string>)[user?.role || ''] || 'CRM User';

  return (
    <div className={`app-shell ${collapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className={`${open ? 'sidebar open' : 'sidebar'} ${collapsed ? 'collapsed' : ''}`}>
        <div className="sidebar-head">
          <Brand /><span className="brand-name"><strong>Gomata Vision</strong></span>
          <button
            className="desktop-collapse"
            aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            onClick={toggleCollapsed}
          >
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </button>
        </div>


        <div className="sidebar-scroll">
          {navGroups.filter(group => group.items.some(shown)).map(group => (
            <div className="nav-group" key={group.label}>
              <div className="module-label">{group.label}</div>
              <nav>
                {group.items.filter(shown).map(([label, to, Icon]) => (
                  <NavLink title={collapsed ? label : undefined} key={to} to={to} end={to === '/'} onClick={() => setOpen(false)}>
                    <Icon />
                    <span>{label}</span>
                  </NavLink>
                ))}
              </nav>
            </div>
          ))}
        </div>

        <div className="sidebar-bottom">
          <NavLink title={collapsed ? 'Notifications' : undefined} to="/notifications" onClick={() => setOpen(false)}>
            <Bell />
            <span>Notifications</span>
            {unread > 0 && <b>{unread}</b>}
          </NavLink>
          <NavLink
            title={collapsed ? 'Settings' : undefined}
            to="/settings"
            onClick={() => setOpen(false)}
          >
            <Settings />
            <span>Settings</span>
          </NavLink>
          <div className="user-chip-wrap">
            {userMenu && (
              <div className="user-menu" role="menu">
                <button role="menuitem" onClick={() => { setUserMenu(false); setOpen(false); navigate('/settings'); }}><Settings />Account settings</button>
                <button role="menuitem" onClick={() => { setUserMenu(false); void logout(); }}><LogOut />Sign out</button>
              </div>
            )}
            <button className="user-chip" onClick={() => setUserMenu(value => !value)} aria-expanded={userMenu} title={collapsed ? user?.name : undefined}>
              <span className="avatar">{(user?.name || 'U').split(' ').map(part => part[0]).slice(0, 2).join('').toUpperCase()}</span>
              <span>
                <strong>{user?.name}</strong>
                <small>{role}</small>
              </span>
              <ChevronDown />
            </button>
          </div>
        </div>
      </aside>

      {open && <div className="sidebar-backdrop" onClick={() => setOpen(false)} />}

      <div className="content-wrap">
        <header className="topbar">
          <button
            className="menu-button"
            aria-label="Open navigation"
            onClick={() => setOpen(true)}
          >
            <Menu />
          </button>
          <div className="topbar-title">
            <h1>{(title || (location.pathname.startsWith('/gre/') ? ['Lead Profile'] : location.pathname.startsWith('/inventory/') ? ['Inventory'] : ['Gomata Vision']))[0]}</h1>
            <p>{(title || (location.pathname.startsWith('/gre/') ? ['', 'Customer details, journey and activity'] : ['', 'Gomata Vision CRM']))[1]}</p>
          </div>
          <div className="top-actions">
            {can('leads.view')&&<form className="global-search" onSubmit={event=>{event.preventDefault();const value=globalSearch.trim();if(value)navigate(`/gre?search=${encodeURIComponent(value)}`)}}>
              <Search />
              <input ref={globalSearchRef} aria-label="Search leads" placeholder="Search here…" value={globalSearch} onChange={event=>setGlobalSearch(event.target.value)}/>
              <kbd>⌘K</kbd>
            </form>}
            <div className="icon-group">
              <button aria-label="Open calendar" title="Calendar" onClick={() => navigate('/calendar')}><CalendarDays /></button>
              <button className="bell" aria-label="Notifications" title="Notifications" onClick={() => navigate('/notifications')}>
                <Bell />
                {unread > 0 && <i>{unread}</i>}
              </button>
              <button aria-label="Settings" title="Settings" onClick={() => navigate('/settings')}><Settings /></button>
              {can('leads.view')&&<button aria-label="Help" title="Help — press ⌘K to search leads" onClick={() => globalSearchRef.current?.focus()}><HelpCircle /></button>}
            </div>
          </div>
        </header>

        <main className="page">
          <Suspense fallback={<div className="loading">Loading…</div>}><Outlet /></Suspense>
        </main>
        <div className="powered-by">
          Powered by <strong>Fortech</strong>
        </div>
      </div>

    </div>
  );
}
