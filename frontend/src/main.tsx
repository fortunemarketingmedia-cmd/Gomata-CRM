import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/500.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/700.css';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ToastProvider } from './components/Toast';
import { AppShell } from './components/AppShell';
import { LoginPage } from './pages/LoginPage';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';
import './ui-fixes.css';
import './responsive.css';
import {ReceptionPage,WorkUpdatesPage,LicencesPage,BookingRequestsPage} from './pages/StaffWorkspacePage';

// Each page is its own chunk, so the first load only fetches the shell and the page being opened.
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage').then(m => ({ default: m.ResetPasswordPage })));
const DashboardPage = lazy(() => import('./pages/DashboardPage').then(m => ({ default: m.DashboardPage })));
const PersonalDashboardPage = lazy(() => import('./pages/PersonalDashboardPage').then(m => ({ default: m.PersonalDashboardPage })));
const LeadsPage = lazy(() => import('./pages/LeadsPage').then(m => ({ default: m.LeadsPage })));
const LeadDetailPage = lazy(() => import('./pages/LeadDetailPage').then(m => ({ default: m.LeadDetailPage })));
const FollowupsPage = lazy(() => import('./pages/FollowupsPage').then(m => ({ default: m.FollowupsPage })));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage').then(m => ({ default: m.AnalyticsPage })));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage').then(m => ({ default: m.NotificationsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then(m => ({ default: m.SettingsPage })));
const SalesPipelinePage = lazy(() => import('./pages/SalesPipelinePage').then(m => ({ default: m.SalesPipelinePage })));
const PublicLeadFormPage = lazy(() => import('./pages/PublicLeadFormPage').then(m => ({ default: m.PublicLeadFormPage })));
const CalendarPage = lazy(() => import('./pages/CalendarPage').then(m => ({ default: m.CalendarPage })));
const InventoryPage = lazy(() => import('./pages/InventoryPage').then(m => ({ default: m.InventoryPage })));
const PlotDetailPage = lazy(() => import('./pages/PlotDetailPage').then(m => ({ default: m.PlotDetailPage })));
const BookingDetailPage = lazy(() => import('./pages/BookingDetailPage').then(m => ({ default: m.BookingDetailPage })));
const CampaignsPage = lazy(() => import('./pages/CampaignsPage').then(m => ({ default: m.CampaignsPage })));
const SiteVisitsPage = lazy(() => import('./pages/SiteVisitsPage').then(m => ({ default: m.SiteVisitsPage })));
const ChannelPartnersPage = lazy(() => import('./pages/ChannelPartnersPage').then(m => ({ default: m.ChannelPartnersPage })));
const PartnerPortalPage = lazy(() => import('./pages/PartnerPortalPage').then(m => ({ default: m.PartnerPortalPage })));

function Protected() {
  const { user, partner, loading } = useAuth();
  if (loading)
    return (
      <div className="splash">
        <div className="spinner" />
        <strong>GOMATA VISION</strong>
      </div>
    );
  return user ? <AppShell /> : <Navigate to={partner ? '/partner-portal' : '/login'} replace />;
}

/** Sends staff away from a page their role cannot use; the API refuses the data regardless. */
function RequirePermission({ permission, children }: { permission: string; children: React.ReactElement }) {
  const { can } = useAuth();
  return can(permission) ? children : <Navigate to="/" replace />;
}

function Home(){const {can}=useAuth();return can('dashboard.view')?<DashboardPage/>:<PersonalDashboardPage/>;}
function LoginRoute() {
  const { user, partner, loading } = useAuth();
  if (loading)
    return (
      <div className="splash">
        <div className="spinner" />
      </div>
    );
  return user || partner ? <Navigate to={user ? '/' : '/partner-portal'} replace /> : <LoginPage />;
}

// Channel partner password links carry ?reset_token= on whichever address the portal is published at.
const partnerResetToken=new URLSearchParams(window.location.search).get('reset_token');
if(partnerResetToken)window.history.replaceState(null,'',window.location.pathname);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {partnerResetToken?<ErrorBoundary><Suspense fallback={<div className="loading">Loading…</div>}><ResetPasswordPage authBase="/partner-auth" token={partnerResetToken} onDone={()=>window.location.assign('/login')}/></Suspense></ErrorBoundary>:
    <BrowserRouter>
      <AuthProvider>
        <ToastProvider>
          <ErrorBoundary><Suspense fallback={<div className="loading">Loading…</div>}><Routes>
            {/* Public routes */}
            <Route path="/login" element={<LoginRoute />} />
            <Route path="/qr-lead" element={<PublicLeadFormPage />} />
            <Route path="/lead-capture" element={<PublicLeadFormPage />} />
            <Route path="/lead-form" element={<PublicLeadFormPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />

            {/* Channel partners: signs in at /login, checks its own session */}
            <Route path="/partner-portal" element={<PartnerPortalPage />} />

            {/* Protected CRM routes */}
            <Route element={<Protected />}>
              <Route index element={<Home />} />
              <Route path="work-updates" element={<WorkUpdatesPage/>}/>
              <Route path="reception" element={<RequirePermission permission="reception.view"><ReceptionPage/></RequirePermission>}/>
              <Route path="licences" element={<RequirePermission permission="licences.view"><LicencesPage/></RequirePermission>}/>
              <Route path="booking-requests" element={<RequirePermission permission="bookings.request"><BookingRequestsPage/></RequirePermission>}/>
              <Route path="gre" element={<RequirePermission permission="leads.view"><LeadsPage /></RequirePermission>} />
              <Route path="gre/:id" element={<RequirePermission permission="leads.view"><LeadDetailPage /></RequirePermission>} />
              <Route path="sales-pipeline" element={<RequirePermission permission="leads.view"><SalesPipelinePage /></RequirePermission>} />
              <Route path="follow-ups" element={<RequirePermission permission="followups.manage"><FollowupsPage /></RequirePermission>} />
              <Route path="calendar" element={<CalendarPage />} />
              <Route path="inventory" element={<RequirePermission permission="inventory.view"><InventoryPage /></RequirePermission>} />
              <Route path="inventory/plots/:id" element={<RequirePermission permission="inventory.view"><PlotDetailPage /></RequirePermission>} />
              <Route path="inventory/bookings/:id" element={<RequirePermission permission="bookings.view"><BookingDetailPage /></RequirePermission>} />
              <Route path="campaigns" element={<RequirePermission permission="campaigns.view"><CampaignsPage /></RequirePermission>} />
              <Route path="site-visits" element={<RequirePermission permission="followups.manage"><SiteVisitsPage /></RequirePermission>} />
              <Route path="channel-partners" element={<RequirePermission permission="partners.view"><ChannelPartnersPage /></RequirePermission>} />
              <Route path="analytics" element={<RequirePermission permission="dashboard.view"><AnalyticsPage /></RequirePermission>} />
              <Route path="notifications" element={<NotificationsPage />} />
              <Route path="settings" element={<SettingsPage />} />
            </Route>

            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes></Suspense></ErrorBoundary>
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>}
  </React.StrictMode>
);
