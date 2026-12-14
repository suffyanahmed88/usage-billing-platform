import { z } from 'zod';
import { AppError, invalid, notFound, type FieldIssue } from '@/domain/errors';
import { minorToJson } from '@/domain/money/money';

const snake = (key: string) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const camel = (key: string) =>
  key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** Converts a service result to its JSON shape: snake_case keys, integer amounts, ISO dates. */
export function toJson(value: unknown): unknown {
  if (typeof value === 'bigint') return minorToJson(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [snake(key), toJson(v)]));
  }
  return value;
}

function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [camel(key), camelizeKeys(v)]),
    );
  }
  return value;
}

export function toFieldIssues(error: z.ZodError): FieldIssue[] {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path
      .map((part) => (typeof part === 'string' ? snake(part) : String(part)))
      .join('.'),
    message: issue.message,
  }));
}

export function validate<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw invalid('validation_failed', 'The request is invalid.', toFieldIssues(result.error));
  }
  return result.data;
}

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** Reads a body as text, giving up as soon as it exceeds the limit rather than after buffering it. */
export async function readBody(
  request: Request,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      throw new AppError('invalid', 'body_too_large', `The body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJson<T extends z.ZodType>(
  request: Request,
  schema: T,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<z.output<T>> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw invalid('unsupported_content_type', 'Send the body as application/json.');
  }
  const body = await readBody(request, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalid('invalid_json', 'The body is not valid JSON.');
  }
  return validate(schema, camelizeKeys(parsed));
}

export function readQuery<T extends z.ZodType>(request: Request, schema: T): z.output<T> {
  return validate(schema, camelizeKeys(Object.fromEntries(new URL(request.url).searchParams)));
}

/** An ID that is not a UUID cannot exist, so it is a 404 like any other unknown ID. */
export function parseId(value: string, entity: string): string {
  if (!z.uuid().safeParse(value).success) throw notFound(entity);
  return value;
}
