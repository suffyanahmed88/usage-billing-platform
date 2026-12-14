/**
 * Expected failures. The HTTP layer maps `kind` to a status code; `code` is the stable,
 * machine-readable identifier that API clients may rely on.
 */
export type ErrorKind =
  | 'invalid'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'unavailable';

export interface FieldIssue {
  path: string;
  message: string;
}

export class AppError extends Error {
  readonly kind: ErrorKind;
  readonly code: string;
  readonly issues: readonly FieldIssue[];

  constructor(kind: ErrorKind, code: string, message: string, issues: readonly FieldIssue[] = []) {
    super(message);
    this.name = 'AppError';
    this.kind = kind;
    this.code = code;
    this.issues = issues;
  }
}

export const invalid = (code: string, message: string, issues?: readonly FieldIssue[]) =>
  new AppError('invalid', code, message, issues);
export const conflict = (code: string, message: string) => new AppError('conflict', code, message);
export const notFound = (entity: string) =>
  new AppError('not_found', 'not_found', `${entity} was not found.`);
