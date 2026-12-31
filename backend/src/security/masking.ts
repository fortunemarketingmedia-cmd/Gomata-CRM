/** Aadhaar is never returned in full by the API (UIDAI masking: last four digits only). */
export const maskAadhaar = (value?: string | null) => (value ? `XXXX XXXX ${String(value).slice(-4)}` : '');
/** PAN is shown in full only to staff allowed to verify KYC; everyone else sees a masked form. */
export const maskPan = (value?: string | null) => (value ? `${String(value).slice(0, 3)}XXXX${String(value).slice(-3)}` : '');

const SECRET_PARTNER_FIELDS = ['password_hash', 'failed_login_count', 'locked_until'];

/**
 * Prepares a channel partner row for an API response: secrets are removed,
 * Aadhaar is always masked (with an `aadhaar_on_file` flag), PAN is masked
 * unless `fullPan` is set.
 */
export function presentPartner<T extends Record<string, any>>(row: T, options: { fullPan?: boolean } = {}) {
  if (!row) return row;
  const copy: Record<string, any> = { ...row };
  for (const field of SECRET_PARTNER_FIELDS) delete copy[field];
  if ('aadhaar_number' in copy) {
    copy.aadhaar_on_file = Boolean(row.aadhaar_number);
    copy.aadhaar_number = maskAadhaar(row.aadhaar_number);
  }
  if ('pan_number' in copy && !options.fullPan) copy.pan_number = maskPan(row.pan_number);
  copy.has_portal_access = Boolean(row.password_hash);
  return copy as Omit<T, 'password_hash'> & { aadhaar_on_file?: boolean; has_portal_access: boolean };
}

/** Removes credential fields from a staff user row. */
export function presentUser<T extends Record<string, any>>(row: T) {
  const { password_hash: _hash, failed_login_count: _failed, ...rest } = row;
  return rest;
}
