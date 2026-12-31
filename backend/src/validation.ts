import { z } from 'zod';

/**
 * Shared validation set-up for zod 4.
 *
 *  - `patchOf` builds the schema for a PATCH body from a create schema. zod 4's
 *    `.partial()` still applies `.default()` values to omitted fields, which
 *    would silently overwrite stored data (for example a campaign's status or a
 *    project's assignment team) on every partial update. `patchOf` removes the
 *    defaults so an omitted field stays `undefined` and is left unchanged.
 *  - `configureValidationMessages` replaces zod 4's technical default messages
 *    ("Invalid input: expected string, received undefined") with short
 *    sentences that name the field. Custom messages in schemas still win.
 */

type AnySchema = z.ZodType;

function withoutDefault(schema: AnySchema): AnySchema {
  let current: any = schema;
  while (current instanceof z.ZodDefault || current instanceof z.ZodPrefault) current = current.unwrap();
  return current as AnySchema;
}

export function patchOf<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const shape: Record<string, AnySchema> = {};
  for (const [key, value] of Object.entries(schema.shape)) shape[key] = withoutDefault(value as AnySchema).optional();
  return z.object(shape) as unknown as z.ZodObject<{ [K in keyof Shape]: z.ZodOptional<Shape[K]> }>;
}

const label = (path: PropertyKey[] | undefined) => {
  const key = [...(path || [])].reverse().find(part => typeof part === 'string') as string | undefined;
  if (!key) return 'This value';
  const words = key.replace(/Id$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

let configured = false;
export function configureValidationMessages() {
  if (configured) return;
  configured = true;
  z.config({
    customError: (issue: any) => {
      const name = label(issue.path);
      switch (issue.code) {
        case 'invalid_type':
          if (issue.input === undefined || issue.input === null) return `${name} is required`;
          return `${name} is not valid`;
        case 'too_small':
          if (issue.origin === 'string') return Number(issue.minimum) <= 1 ? `${name} is required` : `${name} must be at least ${issue.minimum} characters`;
          if (issue.origin === 'array') return `Add at least ${issue.minimum} ${name.toLowerCase()}`;
          if (issue.origin === 'number' || issue.origin === 'int' || issue.origin === 'bigint') return issue.inclusive === false ? `${name} must be greater than ${issue.minimum}` : `${name} must be at least ${issue.minimum}`;
          return `${name} is too small`;
        case 'too_big':
          if (issue.origin === 'string') return `${name} must be at most ${issue.maximum} characters`;
          if (issue.origin === 'array') return `${name} can have at most ${issue.maximum} items`;
          if (issue.origin === 'number' || issue.origin === 'int' || issue.origin === 'bigint') return `${name} must be at most ${issue.maximum}`;
          return `${name} is too large`;
        case 'invalid_format':
          if (issue.format === 'email') return 'Enter a valid email address';
          if (issue.format === 'datetime') return `${name} must be a valid date and time`;
          if (issue.format === 'url') return `${name} must be a valid web address`;
          return `${name} is not in a valid format`;
        case 'invalid_value':
          return `Choose a valid ${name.toLowerCase()}`;
        case 'not_multiple_of':
          return `${name} has too many decimal places`;
        default:
          return undefined;
      }
    }
  });
}
