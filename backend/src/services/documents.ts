import type { Request, Response } from 'express';
import { z } from 'zod';
import { badRequest, parse } from '../http.js';

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

/** Accepted upload types and the file signature each must start with. */
const TYPES: Record<string, { extensions: string[]; magic: (bytes: Buffer) => boolean }> = {
  'application/pdf': { extensions: ['pdf'], magic: b => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  'image/png': { extensions: ['png'], magic: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { extensions: ['jpg', 'jpeg'], magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { extensions: ['webp'], magic: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  'application/msword': { extensions: ['doc'], magic: b => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { extensions: ['docx'], magic: b => b[0] === 0x50 && b[1] === 0x4b },
  'application/vnd.ms-excel': { extensions: ['xls'], magic: b => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { extensions: ['xlsx'], magic: b => b[0] === 0x50 && b[1] === 0x4b }
};
/** KYC documents are limited to scans and PDFs. */
export const KYC_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
/** Document categories a channel partner's KYC file may hold. */
export const KYC_DOCUMENT_TYPES = ['AADHAAR', 'PAN', 'RERA_CERTIFICATE'] as const;
export const ALL_DOCUMENT_TYPES = Object.keys(TYPES);
const INLINE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);

const uploadSchema = z.object({
  documentType: z.string().trim().min(2).max(60),
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().toLowerCase().min(3).max(100),
  data: z.string().min(1).max(Math.ceil(MAX_DOCUMENT_BYTES * 1.4) + 200)
});

/** Strips paths, control characters and quotes from a client-supplied file name. */
export function safeFileName(name: string) {
  const base = name.split(/[\\/]/).pop() || 'document';
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
  return base.replace(/[\u0000-\u001f\u007f"<>|*?:]/g, '_').replace(/^\.+/, '').slice(0, 200) || 'document';
}

/**
 * Validates a base64 upload: size limit, allowed MIME type, extension that
 * matches the type and file contents that match the declared type (so an
 * HTML or script file cannot be stored as a "PDF").
 */
export function parseUpload(body: unknown, allowed: string[] = ALL_DOCUMENT_TYPES, documentTypes?: readonly string[]) {
  const input = parse(uploadSchema, body);
  if (documentTypes && !documentTypes.includes(input.documentType)) throw badRequest('Choose a valid document type');
  const type = input.mimeType === 'image/jpg' ? 'image/jpeg' : input.mimeType;
  const spec = TYPES[type];
  if (!spec || !allowed.includes(type)) throw badRequest(`This file type is not allowed. Upload ${allowed.map(item => TYPES[item]?.extensions[0]?.toUpperCase()).filter(Boolean).join(', ')}.`);
  const fileName = safeFileName(input.fileName);
  const extension = fileName.split('.').pop()?.toLowerCase() || '';
  if (!spec.extensions.includes(extension)) throw badRequest('The file extension does not match its type');
  const encoded = input.data.replace(/^data:[^;,]+;base64,/, '');
  if (!/^[A-Za-z0-9+/=\s]+$/.test(encoded)) throw badRequest('The document data is not valid base64');
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > MAX_DOCUMENT_BYTES) throw badRequest('Document must be between 1 byte and 5 MB');
  if (!spec.magic(buffer)) throw badRequest('The file contents do not match its type');
  return { documentType: input.documentType, fileName, mimeType: type, buffer };
}

/** Sends a stored document. Only PDFs and images may be shown inline; everything else downloads. */
export function sendDocument(req: Request, res: Response, item: { mime_type: string; file_name: string; file_data: Buffer }) {
  const type = String(item.mime_type).toLowerCase();
  const inline = req.query.inline === '1' && INLINE_TYPES.has(type);
  const name = safeFileName(String(item.file_name));
  res.setHeader('Content-Type', TYPES[type] ? type : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(item.file_data);
}
