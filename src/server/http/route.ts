import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { AppError, type ErrorKind } from '@/domain/errors';
import { authenticateApiKey } from '../auth/api-keys';
import { findSession } from '../auth/sessions';
import type { AppDeps, CallContext } from '../context';
import { getDeps } from '../deps';
import { readSessionToken } from './cookies';
import { toJson } from './json';

const STATUS: Record<ErrorKind, number> = {
  invalid: 422,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
};

export interface RequestScope<Params> {
  deps: AppDeps;
  logger: Logger;
  request: Request;
  requestId: string;
  params: Params;
}
export type AuthenticatedScope<Params> = RequestScope<Params> & { call: CallContext };

type Handler<Scope> = (scope: Scope) => Promise<Response>;
type NextHandler<Params> = (
  request: Request,
  context: { params: Promise<Params> },
) => Promise<Response>;

export function json(body: unknown, status = 200): Response {
  return Response.json(toJson(body), { status });
}

/** Problem details (RFC 9457) with a stable `code` and the request ID to quote in a report. */
export function problemResponse(error: unknown, requestId: string): Response {
  const known =
    error instanceof AppError
      ? error
      : new AppError('invalid', 'internal_error', 'Something went wrong on our side.');
  const status = error instanceof AppError ? STATUS[error.kind] : 500;
  return new Response(
    JSON.stringify({
      type: 'about:blank',
      title: known.message,
      status,
      code: known.code,
      request_id: requestId,
      ...(known.issues.length > 0 ? { issues: known.issues } : {}),
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
}

/**
 * Wraps an endpoint that is public on purpose. Adds a request ID, one structured log line per
 * request and the error format. Bodies, query strings and headers are never logged.
 */
export function publicRoute<Params = Record<string, never>>(
  handler: Handler<RequestScope<Params>>,
): NextHandler<Params> {
  return async (request, context) => {
    const deps = getDeps();
    const started = performance.now();
    const supplied = request.headers.get('x-request-id');
    const requestId = supplied && /^[\w-]{8,64}$/.test(supplied) ? supplied : randomUUID();
    const logger = deps.logger.child({ requestId });

    let response: Response;
    let failure: unknown;
    try {
      const params = await context.params;
      response = await handler({ deps, logger, request, requestId, params });
    } catch (error) {
      failure = error;
      response = problemResponse(error, requestId);
    }
    response.headers.set('x-request-id', requestId);
    response.headers.set('cache-control', 'no-store');

    const entry = {
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
      durationMs: Math.round(performance.now() - started),
      ...(failure instanceof AppError ? { code: failure.code } : {}),
    };
    if (response.status >= 500 && !(failure instanceof AppError))
      logger.error({ ...entry, err: failure }, 'request failed');
    else logger.info(entry, 'request');
    return response;
  };
}

/** For the signed-in user interface and scripts that use its session cookie. */
export function sessionRoute<Params = Record<string, never>>(
  handler: Handler<AuthenticatedScope<Params>>,
): NextHandler<Params> {
  return publicRoute<Params>(async (scope) => {
    assertSameOrigin(scope);
    const token = readSessionToken(scope.request, scope.deps.env);
    const session = token === undefined ? undefined : await findSession(scope.deps, token);
    if (!session) {
      throw new AppError('unauthenticated', 'not_signed_in', 'Sign in to continue.');
    }
    return handler({
      ...scope,
      call: {
        organizationId: session.organizationId,
        actor: { type: 'user', id: session.userId, role: session.role },
        requestId: scope.requestId,
      },
    });
  });
}

/** For machine clients. API keys are limited to usage ingestion by `can()` in domain/access. */
export function apiKeyRoute<Params = Record<string, never>>(
  handler: Handler<AuthenticatedScope<Params>>,
): NextHandler<Params> {
  return publicRoute<Params>(async (scope) => {
    const header = scope.request.headers.get('authorization') ?? '';
    const key = /^Bearer (\S{1,200})$/.exec(header)?.[1];
    if (!key) {
      throw new AppError(
        'unauthenticated',
        'missing_api_key',
        'Send an API key as a Bearer token.',
      );
    }
    const { id, organizationId } = await authenticateApiKey(scope.deps, key);
    return handler({
      ...scope,
      call: { organizationId, actor: { type: 'api_key', id }, requestId: scope.requestId },
    });
  });
}

/** CSRF defence on top of SameSite=Lax: writes must come from our own origin. */
export function assertSameOrigin({
  request,
  deps,
}: Pick<RequestScope<unknown>, 'request' | 'deps'>) {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  if (request.headers.get('origin') !== deps.env.APP_ORIGIN) {
    throw new AppError('forbidden', 'origin_not_allowed', 'This origin may not send this request.');
  }
}
