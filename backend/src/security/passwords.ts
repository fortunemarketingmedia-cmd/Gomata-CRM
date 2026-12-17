import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';

const BCRYPT_ROUNDS = 12;

/** Password policy for staff and channel partners. */
export const passwordSchema = z.string()
  .min(10, 'Password must be at least 10 characters')
  .max(128, 'Password must be at most 128 characters')
  .refine(value => /[A-Za-z]/.test(value) && /\d/.test(value), 'Password must contain letters and numbers')
  .refine(value => !/^(.)\1+$/.test(value), 'Password is too simple');

export const hashPassword = (password: string) => bcrypt.hash(password, BCRYPT_ROUNDS);

// A real bcrypt hash of a random value: comparing against it when an account
// does not exist keeps response timing the same as for a wrong password.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), BCRYPT_ROUNDS);

export async function verifyPassword(password: string, hash: string | null | undefined) {
  const ok = await bcrypt.compare(password, hash || DUMMY_HASH);
  return Boolean(hash) && ok;
}

/** URL-safe random secret and the SHA-256 hash that is stored instead of it. */
export function randomToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, hash: crypto.createHash('sha256').update(token).digest('hex') };
}
