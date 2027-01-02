import express from 'express';
import cookieParser from 'cookie-parser';
import type { Db } from './db.js';
import { config } from './config.js';
import { errorHandler, standardizeErrorBodies } from './http.js';
import { cors, csrfGuard, noStore, rateLimiters, requestContextMiddleware, securityHeaders } from './security/middleware.js';
import { policyMiddleware } from './security/policy.js';
import { registerInsightRoutes } from './insights.js';
import { registerPipelineStageRoutes } from './pipeline.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerLicenceRoutes } from './routes/licences.js';
import { registerPersonalDashboardRoutes } from './routes/personal-dashboard.js';
import { registerStaffRoutes } from './routes/staff.js';
import { registerPublicRoutes } from './routes/public.js';
import { registerPartnerPortalRoutes } from './routes/partner-portal.js';
import { registerLeadRoutes } from './routes/leads.js';
import { registerActivityRoutes } from './routes/activity.js';
import { registerGrowthRoutes } from './routes/growth.js';
import { registerPartnerRoutes } from './routes/partners.js';
import { registerSiteVisitRoutes } from './routes/site-visits.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerInventoryRoutes } from './routes/inventory.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { configureValidationMessages } from './validation.js';

/**
 * Builds the Express application.
 *
 * Request pipeline for /api: request id + context → security headers →
 * no-store → CORS → CSRF origin guard → global rate limit → JSON body →
 * central access policy (authentication + role permission, deny by default)
 * → route module → standard error response.
 */
export function createApp(db: Db) {
  configureValidationMessages();
  const app = express();
  const limiters = rateLimiters();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY);
  app.use(requestContextMiddleware);
  app.use(securityHeaders());
  app.use('/api', noStore, cors, csrfGuard, limiters.api, standardizeErrorBodies);
  // Webhook signatures are computed over the exact bytes received, so keep them for /api/webhooks.
  app.use(express.json({ limit: '8mb', strict: true, verify: (req, _res, buf) => { if ((req as any).url?.startsWith('/api/webhooks/')) (req as any).rawBody = Buffer.from(buf); } }));
  app.use(cookieParser());
  app.param('id', (req, res, next, value) => {
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > Number.MAX_SAFE_INTEGER) return res.status(400).json({ error: 'Invalid record identifier' });
    next();
  });
  app.use('/api', policyMiddleware(db));

  registerPublicRoutes(app, db, limiters);
  registerAuthRoutes(app, db, limiters);
  registerPartnerPortalRoutes(app, db);
  registerStaffRoutes(app, db);
  registerLicenceRoutes(app,db);
  registerPersonalDashboardRoutes(app, db);
  registerLeadRoutes(app, db);
  registerActivityRoutes(app, db);
  registerGrowthRoutes(app, db);
  registerPartnerRoutes(app, db);
  registerSiteVisitRoutes(app, db);
  registerDashboardRoutes(app, db);
  registerInventoryRoutes(app, db);
  registerSettingsRoutes(app, db);
  registerPipelineStageRoutes(app, db);
  registerInsightRoutes(app, db);

  app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found' }));
  app.use(errorHandler);
  if (!config.isProduction && !config.isTest) app.locals.started = new Date();
  return app;
}
