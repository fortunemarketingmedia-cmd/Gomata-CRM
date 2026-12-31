import type { NextFunction, Request, Response } from 'express';
import type { z, ZodTypeAny } from 'zod';
import { currentContext } from './context.js';
import { errorFields, logger } from './logger.js';

/** Wraps an async route so rejected promises reach the central error handler. */
export const asyncRoute = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => void fn(req, res, next).catch(next);

/** An error with an HTTP status and a stable machine-readable code. Its message is shown to the user. */
export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'ERROR', public details?: unknown) { super(message); }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, message, 'VALIDATION_ERROR', details);
export const forbidden = (message = 'You do not have permission to perform this action') => new HttpError(403, message, 'FORBIDDEN');
export const notFound = (message = 'Record not found') => new HttpError(404, message, 'NOT_FOUND');

/** Validates input with a Zod schema; throws a 400 carrying the first issue as the message. */
export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw badRequest(issue?.message || 'Invalid request', { field: issue?.path.join('.') || undefined });
  }
  return result.data;
}

const STATUS_CODES: Record<number, string> = { 400: 'VALIDATION_ERROR', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE', 429: 'RATE_LIMITED', 503: 'UNAVAILABLE' };

/**
 * Standard error response: { error, code, requestId[, details] }. Unexpected
 * errors are logged with a request id and never echo internals to the client.
 */
export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  const requestId = currentContext()?.requestId || '';
  if (res.headersSent) return;
  let status = 500, message = 'Something went wrong. Please try again.', code = 'INTERNAL_ERROR', details: unknown;
  if (err instanceof HttpError) { status = err.status; message = err.message; code = err.code; details = err.details; }
  else if (err?.type === 'entity.too.large') { status = 413; message = 'The request is too large'; code = 'PAYLOAD_TOO_LARGE'; }
  else if (err instanceof SyntaxError || err?.type === 'entity.parse.failed') { status = 400; message = 'Invalid JSON request'; code = 'INVALID_JSON'; }
  else if (err?.code === 'GV409') { status = 409; message = err.message; code = 'CONFLICT'; }
  else if (err?.code === '23505') { status = 409; message = 'A record with those unique details already exists'; code = 'DUPLICATE'; }
  else if (err?.code === '23503') { status = 409; message = 'This record is linked to other records and cannot be changed this way'; code = 'REFERENCE_CONFLICT'; }
  else if (err?.code === '23514' || err?.code === '22P02' || err?.code === '22001') { status = 400; message = 'One or more values are not valid'; code = 'VALIDATION_ERROR'; }
  else if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 500) { status = err.status; message = err.message; code = STATUS_CODES[status] || 'ERROR'; }
  if (status >= 500) logger.error('Unhandled request error', { requestId, method: req.method, path: req.path, ...errorFields(err) });
  res.status(status).json({ error: message, code, requestId, ...(details ? { details } : {}) });
}

/** Adds a code and request id to the plain `{ error }` bodies many routes return. */
export function standardizeErrorBodies(_req: Request, res: Response, next: NextFunction) {
  const json = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode >= 400 && body && typeof body === 'object' && typeof body.error === 'string' && !body.code) {
      body = { ...body, code: STATUS_CODES[res.statusCode] || 'ERROR', requestId: currentContext()?.requestId || '' };
    }
    return json(body);
  };
  next();
}
