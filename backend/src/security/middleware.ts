import crypto from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from '../config.js';
import { requestContext } from '../context.js';

/** Assigns a request id and opens the async request context used by audit logging. */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction) {
  const incoming = req.get('x-request-id');
  const requestId = incoming && /^[a-zA-Z0-9._-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);
  requestContext.run({ requestId, ip: req.ip || '', userAgent: req.get('user-agent') || '', actorType: 'PUBLIC' }, next);
}

/** Security headers. The CSP is enforced in production; the Vite dev server injects inline scripts. */
export function securityHeaders(): RequestHandler {
  return helmet({
    contentSecurityPolicy: config.isProduction ? {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'font-src': ["'self'", 'data:'],
        'connect-src': ["'self'"],
        'frame-src': ["'self'"],
        'frame-ancestors': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"]
      }
    } : false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    strictTransportSecurity: config.isProduction ? { maxAge: 15552000, includeSubDomains: true } : false
  });
}

/** API responses can contain customer data: never let browsers or proxies cache them. */
export function noStore(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  next();
}

/**
 * CORS: only the configured application origins may make credentialed
 * cross-origin calls (e.g. a separate partner portal domain). Same-origin
 * requests, which is how the bundled frontend talks to the API, need no headers.
 */
export function cors(req: Request, res: Response, next: NextFunction) {
  const origin = req.get('origin');
  if (origin && config.allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
    res.setHeader('Access-Control-Max-Age', '600');
    res.vary('Origin');
  }
  if (req.method === 'OPTIONS') return res.status(origin && config.allowedOrigins.has(origin) ? 204 : 403).end();
  next();
}

const sameOrigin = (req: Request, origin: string) => {
  try { return new URL(origin).host === req.get('host'); } catch { return false; }
};

/**
 * CSRF protection for cookie-authenticated requests, layered on SameSite=Strict
 * cookies: a state-changing request that carries a browser Origin (or Referer)
 * must come from this site or an allowed application origin, and browsers'
 * Sec-Fetch-Site must not report a cross-site request. Server-to-server
 * webhooks send no Origin and authenticate with their own secret.
 */
export function csrfGuard(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin') || (() => { try { return new URL(req.get('referer') || '').origin; } catch { return ''; } })();
  const fetchSite = req.get('sec-fetch-site');
  const originAllowed = !origin || origin === 'null' ? !origin : sameOrigin(req, origin) || config.allowedOrigins.has(origin);
  if (!originAllowed || (fetchSite === 'cross-site' && !(origin && config.allowedOrigins.has(origin)))) {
    return res.status(403).json({ error: 'Request origin is not allowed' });
  }
  next();
}

const limiter = (windowMinutes: number, limit: number, message: string) => rateLimit({
  windowMs: windowMinutes * 60_000,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => config.isTest && process.env.TEST_RATE_LIMITS !== 'true',
  handler: (_req, res) => res.status(429).json({ error: message, code: 'RATE_LIMITED' })
});

export const rateLimiters = () => ({
  /** Every API call, per IP: generous enough for the polling UI, stops scraping and floods. */
  api: limiter(15, Number(process.env.RATE_LIMIT_API_PER_15_MIN || 3000), 'Too many requests. Please slow down and try again shortly.'),
  login: limiter(15, 10, 'Too many sign-in attempts. Please wait 15 minutes and try again.'),
  /** Reset e-mails: few per hour, so the form cannot be used to flood an inbox. */
  passwordReset: limiter(60, 5, 'Too many password reset requests. Please try again later.'),
  /** Opening and submitting a reset link. Tokens are 256-bit random values, so this only caps abuse. */
  resetToken: limiter(15, 30, 'Too many attempts with reset links. Please try again later.'),
  publicCapture: limiter(15, 40, 'Too many submissions from this device. Please try again later.'),
  webhook: limiter(1, 120, 'Too many webhook calls.')
});
