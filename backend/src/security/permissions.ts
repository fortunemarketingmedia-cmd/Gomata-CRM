/**
 * Single source of truth for what each staff role may do. Channel partners
 * are not staff: they authenticate separately and can only reach the
 * /api/partner* routes, scoped to their own records.
 *
 * Record-level rules on top of these permissions:
 *  - leads, follow-ups, site visits, calendar items: executives see only what
 *    is assigned to them; `leads.view_all` lifts that restriction.
 *  - bookings, payments, booking documents: `bookings.view_all` sees every
 *    booking; sales executives only bookings of leads assigned to them.
 *  - projects / plots / bookings: a non-administrator with project access
 *    rows is limited to those projects (see scope.ts).
 */
export const ROLES = ['SUPER_ADMIN','ADMIN','EMPLOYEE','RECEPTIONIST','SALESPERSON'] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_LABELS: Record<Role,string> = {SUPER_ADMIN:'Super Admin',ADMIN:'Admin',EMPLOYEE:'Employee',RECEPTIONIST:'Receptionist',SALESPERSON:'Salesperson'};

export const PERMISSIONS = {
  'licences.manage': 'Manage licence limits',
  'licences.view': 'View licence availability',
  'work.manage': 'Submit and view personal work updates',
  'work.review': 'Review employee work updates',
  'reception.view': 'View own captured enquiries',
  'bookings.request': 'Request booking approval',
  'bookings.approve': 'Approve or reject booking requests',
  'dashboard.view': 'View dashboard and own analytics',
  'leads.view': 'View leads (own leads unless leads.view_all)',
  'leads.view_all': 'View and work every lead in the workspace',
  'leads.create': 'Capture leads',
  'leads.edit': 'Edit lead details, remarks and documents',
  'leads.assign': 'Reassign leads to another executive',
  'leads.import': 'Bulk import leads from CSV',
  'leads.delete': 'Archive (delete) leads',
  'followups.manage': 'Schedule and complete follow-ups and visits',
  'calendar.manage': 'Manage own calendar items',
  'calendar.assign_others': 'Allocate calendar work to other staff',
  'pipeline.configure': 'Add, rename, reorder and remove pipeline stages',
  'campaigns.view': 'View campaigns, budgets and revenue',
  'campaigns.manage': 'Create and edit campaigns',
  'partners.directory': 'Pick a channel partner (name and company only)',
  'partners.view': 'View channel partner accounts, performance and payouts',
  'partners.manage': 'Create and edit channel partner accounts',
  'partners.kyc': 'View and verify partner KYC documents',
  'commissions.manage': 'Approve and pay partner commissions',
  'inventory.view': 'View projects, plots and availability',
  'inventory.manage': 'Create and edit projects, plots and payment plans',
  'inventory.hold': 'Place and release holds on plots',
  'bookings.view': 'View bookings (own leads unless bookings.view_all)',
  'bookings.view_all': 'View every booking',
  'bookings.create': 'Onboard a closed-won lead onto a plot',
  'bookings.manage': 'Change booking price, token and status, including cancellation',
  'bookings.steps': 'Update booking onboarding steps',
  'payments.record': 'Record customer payments and download receipts',
  'payments.reverse': 'Reverse or correct recorded payments and record refunds',
  'booking_documents.manage': 'Upload and download booking documents',
  'integrations.manage': 'Configure lead-source integrations and webhook secrets',
  'settings.view': 'View workspace settings',
  'settings.manage': 'Change workspace settings',
  'staff.view': 'View staff accounts',
  'staff.manage': 'Create, edit, activate and deactivate staff; reset passwords; revoke sessions',
  'audit.view': 'View the audit log'
} as const;
export type Permission = keyof typeof PERMISSIONS;

const ALL = Object.keys(PERMISSIONS) as Permission[];
const COMMON: Permission[] = ['calendar.manage','work.manage'];
export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  SUPER_ADMIN: new Set(ALL),
  ADMIN: new Set(ALL.filter(p=>!['licences.manage','integrations.manage','audit.view'].includes(p))),
  EMPLOYEE: new Set(COMMON),
  RECEPTIONIST: new Set([...COMMON,'leads.create','reception.view']),
  SALESPERSON: new Set([...COMMON,'leads.view','leads.create','leads.edit','followups.manage','partners.directory','inventory.view','inventory.hold','bookings.request','settings.view'])
};
export const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value);
export const can = (role: string | undefined, permission: Permission) => isRole(role) && ROLE_PERMISSIONS[role].has(permission);
export const permissionsFor = (role: string | undefined): Permission[] => (isRole(role) ? [...ROLE_PERMISSIONS[role]] : []);
/** Administrators and managers work across the whole workspace. */
export const isManager = (role?: string) => role === 'SUPER_ADMIN' || role === 'ADMIN';
