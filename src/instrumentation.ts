import type { Instrumentation } from 'next';

/** Runs once when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { assertConfiguration } = await import('./instrumentation-node');
    assertConfiguration();
  }
}

/** Logs failures of pages and server actions. `digest` is the reference shown on the error page. */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { logRequestError } = await import('./instrumentation-node');
    logRequestError(error, { method: request.method, route: context.routePath });
  }
};
