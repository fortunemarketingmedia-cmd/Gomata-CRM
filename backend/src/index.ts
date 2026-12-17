import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { migrate, openDatabase } from './db.js';
import { createApp } from './app.js';
import { startReminderScheduler } from './jobs/reminders.js';
import { errorFields, logger } from './logger.js';

// npm exposes the active lifecycle script on every platform. This keeps the
// start command production-safe without relying on Unix-only VAR=value syntax.
if (!process.env.NODE_ENV && process.env.npm_lifecycle_event === 'start') {
  process.env.NODE_ENV = 'production';
}

if (process.env.NODE_ENV === 'production') {
  const origin = process.env.APP_ORIGIN || '';
  if (!/^https:\/\//.test(origin)) throw new Error('APP_ORIGIN must be the https:// address of the CRM in production.');
}

const db = await openDatabase();
await db.query('SELECT 1');
await migrate(db, message => logger.info(message));
const app = createApp(db);
const port = Number(process.env.PORT || 4000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port');
const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(here, '../../frontend/dist');

if (process.env.NODE_ENV === 'production') {
  app.use(express.static(webDist, { index: false, maxAge: '1h' }));
  app.use((_req, res) => res.sendFile(path.join(webDist, 'index.html')));
}

const stopReminders = startReminderScheduler(db);
const server = app.listen(port, () => logger.info(`Gomata Vision CRM running on http://localhost:${port}`));

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received; closing server`);
  stopReminders();
  server.close(() => void db.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', error => logger.error('Unhandled promise rejection', errorFields(error)));
