/**
 * Runtime configuration read from the environment. Values are read on access
 * (not at import time) so tests can adjust process.env before creating the app.
 */
const number = (value: string | undefined, fallback: number, min: number, max: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

export const config = {
  get isProduction() { return process.env.NODE_ENV === 'production'; },
  get isTest() { return process.env.NODE_ENV === 'test'; },
  /** Origins allowed to make credentialed, state-changing requests. */
  get allowedOrigins() {
    const values = [process.env.APP_ORIGIN, process.env.PARTNER_APP_ORIGIN, ...(process.env.ADDITIONAL_ORIGINS || '').split(',')]
      .map(value => value?.trim()).filter(Boolean) as string[];
    if (!this.isProduction) values.push('http://127.0.0.1:5173', 'http://localhost:5173', 'http://127.0.0.1:5183', 'http://localhost:5183');
    return new Set(values.map(value => { try { return new URL(value).origin; } catch { return ''; } }).filter(Boolean));
  },
  /** Public base URL used in password reset links. */
  get publicUrl() { return (process.env.APP_ORIGIN || 'http://127.0.0.1:5173').replace(/\/$/, ''); },
  get partnerPublicUrl() { return (process.env.PARTNER_APP_ORIGIN || `${this.publicUrl}/partner-portal`).replace(/\/$/, ''); },
  get sessionDays() { return number(process.env.SESSION_DAYS, 7, 1, 30); },
  get sessionIdleMinutes() { return number(process.env.SESSION_IDLE_MINUTES, 720, 15, 43200); },
  /** Minimum time a forgot-password reply takes, so known and unknown addresses answer alike. */
  get resetResponseMs() { return number(process.env.PASSWORD_RESET_RESPONSE_MS, 400, 0, 5000); },
  get resetTokenMinutes() { return number(process.env.PASSWORD_RESET_MINUTES, 30, 5, 1440); },
  get setupTokenHours() { return number(process.env.ACCOUNT_SETUP_HOURS, 72, 1, 336); },
  get maxFailedLogins() { return number(process.env.MAX_FAILED_LOGINS, 5, 3, 20); },
  get lockoutMinutes() { return number(process.env.LOGIN_LOCKOUT_MINUTES, 15, 1, 1440); },
  get reminderIntervalMs() { return number(process.env.REMINDER_INTERVAL_SECONDS, 60, 15, 3600) * 1000; }
};
