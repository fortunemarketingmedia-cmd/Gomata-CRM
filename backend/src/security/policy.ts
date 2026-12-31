import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Db } from '../db.js';
import { authMiddleware, partnerAuthMiddleware } from '../auth.js';
import { can, type Permission } from './permissions.js';
import { recordAudit } from '../services/audit.js';

/**
 * Central, deny-by-default access policy for every /api route.
 *
 *  public  — no session (rate limited separately)
 *  partner — a valid channel partner session
 *  staff   — any active staff session
 *  <permission> — an active staff session whose role grants the permission
 *
 * A request whose method and path match no rule is rejected before it reaches
 * a handler, so a new route cannot ship without an explicit decision here
 * (security.test.ts asserts every registered route has a rule).
 */
export type Access = 'public' | 'partner' | 'staff' | Permission;
type Rule = { method: string; path: string; access: Access; pattern: RegExp };

const rules: Array<[string, string, Access]> = [
  ['GET', '/api/health', 'public'],

  // Staff authentication
  ['POST', '/api/auth/login', 'public'],
  ['POST', '/api/auth/forgot-password', 'public'],
  ['GET', '/api/auth/reset-password/validate', 'public'],
  ['POST', '/api/auth/reset-password', 'public'],
  ['GET', '/api/auth/me', 'staff'],
  ['POST', '/api/auth/logout', 'staff'],
  ['POST', '/api/auth/change-password', 'staff'],

  // Public lead capture and authenticated webhooks (secret checked in the handler)
  ['POST', '/api/public/leads', 'public'],
  ['POST', '/api/public/leads/batch', 'public'],
  ['POST', '/api/leads/capture', 'public'],
  ['GET', '/api/webhooks/:provider', 'public'],
  ['POST', '/api/webhooks/:provider', 'public'],

  // Channel partner portal
  ['POST', '/api/partner-auth/login', 'public'],
  ['POST', '/api/partner-auth/forgot-password', 'public'],
  ['GET', '/api/partner-auth/reset-password/validate', 'public'],
  ['POST', '/api/partner-auth/reset-password', 'public'],
  ['GET', '/api/partner-auth/me', 'partner'],
  ['POST', '/api/partner-auth/logout', 'partner'],
  ['POST', '/api/partner-auth/change-password', 'partner'],
  ['GET', '/api/partner/dashboard', 'partner'],
  ['POST', '/api/partner/leads', 'partner'],
  ['PATCH', '/api/partner/profile', 'partner'],
  ['POST', '/api/partner/documents', 'partner'],
  ['GET', '/api/partner/documents/:id/download', 'partner'],

  ['GET','/api/personal-dashboard','work.manage'],
  ['POST','/api/licences/transfer','staff.manage'],
  ['GET','/api/licences','licences.view'],
  ['PATCH','/api/licences/:role','licences.manage'],
  ['GET','/api/work-updates','work.manage'],
  ['POST','/api/work-updates','work.manage'],
  ['GET','/api/work-updates/documents/:id','work.manage'],
  ['GET','/api/reception/enquiries','reception.view'],
  // Staff administration and audit
  ['GET', '/api/staff', 'staff.view'],
  ['GET', '/api/staff/:id', 'staff.view'],
  ['POST', '/api/staff', 'staff.manage'],
  ['PATCH', '/api/staff/:id', 'staff.manage'],
  ['POST', '/api/staff/:id/activate', 'staff.manage'],
  ['POST', '/api/staff/:id/deactivate', 'staff.manage'],
  ['POST', '/api/staff/:id/reset-password', 'staff.manage'],
  ['POST', '/api/staff/:id/revoke-sessions', 'staff.manage'],
  ['GET', '/api/audit-logs', 'audit.view'],
  ['GET', '/api/users/assignees', 'staff'],

  // Notifications (always the caller's own)
  ['GET', '/api/notifications', 'staff'],
  ['POST', '/api/notifications/read-all', 'staff'],
  ['PATCH', '/api/notifications/:id/read', 'staff'],

  // Dashboard and reporting (scoped to own records for executives)
  ['GET', '/api/dashboard', 'dashboard.view'],
  ['GET', '/api/dashboard/insights', 'dashboard.view'],
  ['GET', '/api/analytics', 'dashboard.view'],

  // Campaigns
  ['GET', '/api/campaigns', 'campaigns.view'],
  ['POST', '/api/campaigns', 'campaigns.manage'],
  ['PATCH', '/api/campaigns/:id', 'campaigns.manage'],
  ['GET', '/api/campaigns/:id', 'campaigns.view'],
  ['POST', '/api/campaigns/:id/expenses', 'campaigns.manage'],

  // Channel partners (staff side)
  ['GET', '/api/channel-partners', 'partners.directory'],
  ['GET', '/api/channel-partners/report', 'partners.view'],
  ['POST', '/api/channel-partners', 'partners.manage'],
  ['GET', '/api/channel-partners/documents/:id/download', 'partners.kyc'],
  ['PATCH', '/api/channel-partners/documents/:id/verification', 'partners.kyc'],
  ['PATCH', '/api/channel-partners/:id', 'partners.manage'],
  ['PATCH', '/api/channel-partners/:id/verification', 'partners.kyc'],
  ['PATCH', '/api/channel-partners/:id/metrics', 'partners.manage'],
  ['GET', '/api/channel-partners/:id/documents', 'partners.kyc'],
  ['POST', '/api/channel-partners/:id/documents', 'partners.kyc'],
  ['PATCH', '/api/commissions/:id', 'commissions.manage'],
  ['GET', '/api/commissions/:id/events', 'partners.view'],

  // Site visits, follow-ups, calendar (scoped to assignee for executives)
  ['GET', '/api/site-visits', 'followups.manage'],
  ['POST', '/api/site-visits', 'followups.manage'],
  ['PATCH', '/api/site-visits/:id', 'followups.manage'],
  ['POST', '/api/followups', 'followups.manage'],
  ['GET', '/api/followups', 'followups.manage'],
  ['POST', '/api/followups/:id/complete', 'followups.manage'],
  ['POST', '/api/followups/:id/reschedule', 'followups.manage'],
  ['POST', '/api/followups/:id/action', 'followups.manage'],
  ['GET', '/api/calendar', 'calendar.manage'],
  ['POST', '/api/calendar/events', 'calendar.manage'],
  ['PATCH', '/api/calendar/events/:id', 'calendar.manage'],
  ['DELETE', '/api/calendar/events/:id', 'calendar.manage'],

  // Integrations
  ['GET', '/api/integrations', 'integrations.manage'],
  ['PUT', '/api/integrations/:provider', 'integrations.manage'],
  ['GET', '/api/integrations/email', 'integrations.manage'],
  ['POST', '/api/integrations/email/test', 'integrations.manage'],
  ['POST', '/api/integrations/events/:id/retry', 'integrations.manage'],
  ['POST', '/api/integrations/:provider/test', 'integrations.manage'],
  ['GET', '/api/integrations/:provider/events', 'integrations.manage'],

  // Leads and pipeline
  ['GET', '/api/pipeline', 'leads.view'],
  ['GET', '/api/pipeline-stages', 'leads.view'],
  ['POST', '/api/pipeline-stages', 'pipeline.configure'],
  ['PATCH', '/api/pipeline-stages/order', 'pipeline.configure'],
  ['PATCH', '/api/pipeline-stages/:key', 'pipeline.configure'],
  ['DELETE', '/api/pipeline-stages/:key', 'pipeline.configure'],
  ['GET', '/api/leads/check-contact/:contact', 'leads.create'],
  ['GET', '/api/leads/documents/:id/download', 'leads.view'],
  ['GET', '/api/leads/export', 'leads.view'],
  ['POST', '/api/leads/bulk-assign', 'leads.assign'],
  ['GET', '/api/leads', 'leads.view'],
  ['POST', '/api/leads', 'leads.create'],
  ['POST', '/api/leads/batch', 'leads.create'],
  ['POST', '/api/leads/import', 'leads.import'],
  ['GET', '/api/leads/:id', 'leads.view'],
  ['PATCH', '/api/leads/:id', 'leads.edit'],
  ['DELETE', '/api/leads/:id', 'leads.delete'],
  ['POST', '/api/leads/:id/pipeline-transition', 'leads.edit'],
  ['POST', '/api/leads/:id/documents', 'leads.edit'],
  ['POST', '/api/leads/:id/whatsapp', 'leads.edit'],
  ['POST','/api/leads/:id/calls','leads.edit'],
  ['POST', '/api/leads/:id/remarks', 'leads.edit'],
  ['POST', '/api/leads/:id/followups', 'followups.manage'],
  ['POST', '/api/leads/:id/assign', 'leads.assign'],
  ['POST', '/api/leads/:id/restore', 'leads.delete'],

  // Inventory, bookings and collections
  ['GET', '/api/inventory/projects', 'inventory.view'],
  ['POST', '/api/inventory/projects', 'inventory.manage'],
  ['PATCH', '/api/inventory/projects/:id', 'inventory.manage'],
  ['GET', '/api/inventory/plots', 'inventory.view'],
  ['POST', '/api/inventory/plots', 'inventory.manage'],
  ['GET', '/api/inventory/plots/:id', 'inventory.view'],
  ['PATCH', '/api/inventory/plots/:id', 'inventory.manage'],
  ['POST', '/api/inventory/plots/:id/hold', 'inventory.hold'],
  ['DELETE', '/api/inventory/plots/:id/hold', 'inventory.hold'],
  ['GET', '/api/inventory/payment-plans', 'inventory.view'],
  ['POST', '/api/inventory/payment-plans', 'inventory.manage'],
  ['GET', '/api/inventory/eligible-leads', 'bookings.request'],
  ['GET','/api/inventory/booking-requests','bookings.request'],
  ['POST','/api/inventory/plots/:id/booking-requests','bookings.request'],
  ['POST','/api/inventory/booking-requests/:id/decision','bookings.approve'],
  ['POST', '/api/inventory/plots/:id/bookings', 'bookings.create'],
  ['GET', '/api/inventory/bookings/:id', 'bookings.view'],
  ['PATCH', '/api/inventory/bookings/:id', 'bookings.manage'],
  ['PATCH', '/api/inventory/booking-steps/:id', 'bookings.steps'],
  ['POST', '/api/inventory/bookings/:id/payments', 'payments.record'],
  ['POST', '/api/inventory/bookings/:id/cancel', 'bookings.manage'],
  ['POST', '/api/inventory/bookings/:id/refunds', 'payments.reverse'],
  ['POST', '/api/inventory/payments/:id/reverse', 'payments.reverse'],
  ['POST', '/api/inventory/bookings/:id/documents', 'booking_documents.manage'],
  ['GET', '/api/inventory/documents/:id/download', 'booking_documents.manage'],
  ['GET', '/api/inventory/payments/:id/receipt', 'bookings.view'],
  ['GET', '/api/inventory/bookings/:id/demand-notice', 'bookings.view'],

  // Settings
  ['GET', '/api/settings', 'settings.view'],
  ['PATCH', '/api/settings', 'settings.manage']
];

export const policyRules: Rule[] = rules.map(([method, path, access]) => ({
  method, path, access,
  pattern: new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[a-zA-Z]+/g, '[^/]+')}/?$`)
}));

export function findRule(method: string, path: string) {
  const verb = method === 'HEAD' ? 'GET' : method;
  return policyRules.find(rule => rule.method === verb && rule.pattern.test(path));
}

export function policyMiddleware(db: Db): RequestHandler {
  const staff = authMiddleware(db);
  const partner = partnerAuthMiddleware(db);
  return (req: Request, res: Response, next: NextFunction) => {
    const path = `${req.baseUrl}${req.path}`;
    const rule = findRule(req.method, path);
    if (!rule) return res.status(404).json({ error: 'API route not found' });
    if (rule.access === 'public') return next();
    if (rule.access === 'partner') return partner(req, res, next);
    staff(req, res, (error?: unknown) => {
      if (error) return next(error);
      if (rule.access === 'staff' || can(req.user!.role, rule.access as Permission)) return next();
      recordAudit(db, 'ACCESS_DENIED', 'API', null, { method: req.method, path, permission: rule.access, role: req.user!.role })
        .catch(() => undefined)
        .finally(() => res.status(403).json({ error: 'You do not have permission to perform this action' }));
    });
  };
}
