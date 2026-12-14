/** Liveness: the process can answer. It checks nothing else, so an outage elsewhere never restarts it. */
export function GET(): Response {
  return Response.json({ status: 'ok' });
}

export const dynamic = 'force-dynamic';
