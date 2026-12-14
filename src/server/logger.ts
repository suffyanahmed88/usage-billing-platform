import pino, { type DestinationStream, type Logger } from 'pino';

/**
 * Database errors carry a `detail` field that quotes row values, for example an email address in a
 * unique violation. Only fields that cannot contain customer data are logged.
 */
function serializeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const { code, constraint, table } = error as Error & Record<string, unknown>;
  return {
    type: error.name,
    message: error.message,
    stack: error.stack,
    code,
    constraint,
    table,
    cause: error.cause === undefined ? undefined : serializeError(error.cause),
  };
}

export function createLogger(
  level: string,
  service: 'web' | 'worker',
  destination: DestinationStream = pino.destination(1),
): Logger {
  return pino(
    {
      level,
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: { err: serializeError },
    },
    destination,
  );
}
