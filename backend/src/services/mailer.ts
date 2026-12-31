import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { logger } from '../logger.js';

export type Mail = { to: string; subject: string; text: string };
type Transport = (mail: Mail) => Promise<void>;

let override: Transport | null = null;
/** Tests replace delivery with an in-memory capture. */
export const setMailTransport = (transport: Transport | null) => { override = transport; };

/** True when real e-mail delivery is configured (SMTP_URL). */
export const mailConfigured = () => Boolean(process.env.SMTP_URL) || Boolean(override);

/**
 * Sends an e-mail through SMTP_URL (e.g. smtps://user:pass@smtp.example.com).
 * Without SMTP in development the message is written to the server log so the
 * reset flow can be exercised locally; in production nothing secret is logged.
 */
export async function sendMail(mail: Mail) {
  if (override) return override(mail);
  if (process.env.SMTP_URL) {
    const transporter = nodemailer.createTransport(process.env.SMTP_URL);
    await transporter.sendMail({ from: process.env.MAIL_FROM || 'Gomata Vision CRM <no-reply@gomatavision.com>', ...mail });
    return;
  }
  if (!config.isProduction && !config.isTest) {
    console.log(`\n[dev mail — SMTP_URL not configured]\nTo: ${mail.to}\nSubject: ${mail.subject}\n${mail.text}\n`);
    return;
  }
  logger.warn('E-mail not sent: SMTP_URL is not configured', { subject: mail.subject });
}
