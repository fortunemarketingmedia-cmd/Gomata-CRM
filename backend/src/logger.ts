/**
 * Minimal structured logger. Values under sensitive keys are redacted so
 * passwords, tokens, KYC numbers and document payloads never reach the logs.
 */
const SENSITIVE = /pass(word)?|token|secret|cookie|authorization|aadhaar|pan(_number|Number)?$|^data$|file_data|otp/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(item => redact(item, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) =>
    [key, SENSITIVE.test(key) ? '[REDACTED]' : redact(item, depth + 1)]));
}

function write(level: 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown> = {}) {
  if (process.env.NODE_ENV === 'test' && level === 'info') return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, message, ...(redact(fields) as object) });
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
}

export const logger = {
  info: (message: string, fields?: Record<string, unknown>) => write('info', message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => write('warn', message, fields),
  error: (message: string, fields?: Record<string, unknown>) => write('error', message, fields)
};

/** Safe summary of an error: PostgreSQL `detail` (which may echo customer values) is never logged. */
export const errorFields = (error: unknown) => {
  const e = error as { message?: string; code?: string; constraint?: string; table?: string; stack?: string; status?: number };
  return { error: e?.message, code: e?.code, constraint: e?.constraint, table: e?.table, status: e?.status, stack: process.env.NODE_ENV === 'production' ? undefined : e?.stack?.split('\n').slice(0, 4).join(' | ') };
};
