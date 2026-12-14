import { sql } from 'kysely';
import { z } from 'zod';
import { authorize } from '@/domain/access';
import { classifyEventTime, type UsageTimingLimits } from '@/domain/billing/usage-timing';
import { ExactDecimal } from '@/domain/money/exact-decimal';
import type { AppDeps, CallContext } from '../context';
import { withTenant, type TenantScope } from '../db/tenant';

export const MAX_EVENTS_PER_REQUEST = 500;
export const MAX_INGEST_BODY_BYTES = 512 * 1024;

const quantity = z.union([
  z.string().regex(/^\d{1,14}(\.\d{1,6})?$/, 'must be a decimal string with up to 6 decimals'),
  // A fractional JSON number has already lost precision when it arrives, so only integers pass.
  z
    .int('send fractional quantities as a string, for example "1.25"')
    .min(0)
    .max(99_999_999_999_999)
    .transform(String),
]);

const eventSchema = z.strictObject({
  eventId: z.string().min(1).max(100),
  customerId: z.string().min(1).max(100),
  meter: z.string().min(1).max(63),
  quantity,
  occurredAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
});
export const ingestSchema = z.strictObject({
  events: z.array(eventSchema).min(1).max(MAX_EVENTS_PER_REQUEST),
});

export type UsageEventInput = z.infer<typeof eventSchema>;

export type EventResult =
  | { eventId: string; status: 'accepted'; late: boolean }
  | { eventId: string; status: 'duplicate' }
  | { eventId: string; status: 'rejected'; code: string; message: string };

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: number;
  /** One entry per input event, in input order. */
  results: EventResult[];
}

interface PreparedEvent {
  eventId: string;
  customerId: string;
  meterId: string;
  quantity: string;
  occurredAt: Date;
  attributedAt: Date;
  late: boolean;
}

const reject = (eventId: string, code: string, message: string): EventResult => ({
  eventId,
  status: 'rejected',
  code,
  message,
});

/**
 * Stores a batch of usage events. Sending an event again is always safe: the same content reports
 * `duplicate`, and different content under a used ID reports `event_id_conflict` and changes nothing.
 * One bad event does not fail the rest of the batch.
 */
export async function ingestUsage(
  deps: AppDeps,
  call: CallContext,
  events: readonly UsageEventInput[],
): Promise<IngestResult> {
  authorize(call.actor, 'usage:write');
  const limits: UsageTimingLimits = {
    maxEventAgeMs: deps.env.USAGE_MAX_EVENT_AGE_DAYS * 86_400_000,
    maxFutureSkewMs: deps.env.USAGE_MAX_FUTURE_SKEW_SECONDS * 1000,
  };
  const receivedAt = deps.now();

  const results = await withTenant(deps.db, call.organizationId, async (scope) => {
    const references = await loadReferences(scope, events);
    const prepared = events.map((event) => prepare(event, references, receivedAt, limits));

    // The first event with a given ID is stored. Repeats inside the batch are compared to it.
    const unique = new Map<string, PreparedEvent>();
    for (const item of prepared) {
      if (!('status' in item) && !unique.has(item.eventId)) unique.set(item.eventId, item);
    }
    const inserted = await insertEvents(scope, [...unique.values()], receivedAt);
    const stored = await loadStored(
      scope,
      [...unique.keys()].filter((id) => !inserted.has(id)),
    );

    return prepared.map((item): EventResult => {
      if ('status' in item) return item;
      const original = unique.get(item.eventId);
      if (item === original && inserted.has(item.eventId)) {
        return { eventId: item.eventId, status: 'accepted', late: item.late };
      }
      const existing = stored.get(item.eventId) ?? original;
      return existing && sameContent(existing, item)
        ? { eventId: item.eventId, status: 'duplicate' }
        : reject(
            item.eventId,
            'event_id_conflict',
            'This event_id was already used for a different event.',
          );
    });
  });

  const count = (status: EventResult['status']) =>
    results.filter((result) => result.status === status).length;
  return {
    accepted: count('accepted'),
    duplicates: count('duplicate'),
    rejected: count('rejected'),
    results,
  };
}

interface References {
  customers: Map<string, { id: string; closedThrough: Date | null }>;
  meters: Map<string, string>;
}

async function loadReferences(
  { tx, organizationId }: TenantScope,
  events: readonly UsageEventInput[],
): Promise<References> {
  const customerIds = [...new Set(events.map((event) => event.customerId))];
  const meterKeys = [...new Set(events.map((event) => event.meter))];
  // The shared lock is held until commit. A period close needs the exclusive lock, so it either sees
  // these events or finishes first, in which case we read its new `usage_closed_through`. Other
  // ingestion requests are not blocked. A fixed lock order prevents deadlocks.
  const customers = await tx
    .selectFrom('customers')
    .select(['id', 'external_id', 'usage_closed_through'])
    .where('organization_id', '=', organizationId)
    .where('external_id', '=', sql<string>`any(${customerIds}::text[])`)
    .orderBy('id')
    .forKeyShare()
    .execute();
  const meters = await tx
    .selectFrom('meters')
    .select(['id', 'key'])
    .where('organization_id', '=', organizationId)
    .where('key', '=', sql<string>`any(${meterKeys}::text[])`)
    .execute();
  return {
    customers: new Map(
      customers.map((c) => [c.external_id, { id: c.id, closedThrough: c.usage_closed_through }]),
    ),
    meters: new Map(meters.map((meter) => [meter.key, meter.id])),
  };
}

function prepare(
  event: UsageEventInput,
  references: References,
  receivedAt: Date,
  limits: UsageTimingLimits,
): PreparedEvent | EventResult {
  const customer = references.customers.get(event.customerId);
  if (!customer) return reject(event.eventId, 'unknown_customer', 'No customer has this ID.');
  const meterId = references.meters.get(event.meter);
  if (!meterId) return reject(event.eventId, 'unknown_meter', 'No meter has this key.');
  const timing = classifyEventTime(event.occurredAt, receivedAt, customer.closedThrough, limits);
  if (!timing.accepted) return reject(event.eventId, timing.code, timing.message);
  return {
    eventId: event.eventId,
    customerId: customer.id,
    meterId,
    quantity: event.quantity,
    occurredAt: event.occurredAt,
    attributedAt: timing.attributedAt,
    late: timing.late,
  };
}

/** One statement for the whole batch. Returns the IDs that were new. */
async function insertEvents(
  { tx, organizationId }: TenantScope,
  events: PreparedEvent[],
  receivedAt: Date,
): Promise<Set<string>> {
  if (events.length === 0) return new Set();
  const rows = events.map((event) => ({
    event_id: event.eventId,
    customer_id: event.customerId,
    meter_id: event.meterId,
    quantity: event.quantity,
    occurred_at: event.occurredAt,
    attributed_at: event.attributedAt,
  }));
  // Sorted by ID so that overlapping batches wait for each other instead of deadlocking.
  const { rows: inserted } = await sql<{ event_id: string }>`
    insert into usage_events
      (organization_id, event_id, customer_id, meter_id, quantity, occurred_at, received_at, attributed_at)
    select ${organizationId}::uuid, event_id, customer_id, meter_id, quantity, occurred_at,
           ${receivedAt}::timestamptz, attributed_at
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as event (
      event_id text, customer_id uuid, meter_id uuid, quantity numeric,
      occurred_at timestamptz, attributed_at timestamptz)
    order by event_id
    on conflict (organization_id, event_id) do nothing
    returning event_id`.execute(tx);
  return new Set(inserted.map((row) => row.event_id));
}

type EventContent = Pick<PreparedEvent, 'customerId' | 'meterId' | 'quantity' | 'occurredAt'>;

async function loadStored(
  { tx, organizationId }: TenantScope,
  eventIds: string[],
): Promise<Map<string, EventContent>> {
  if (eventIds.length === 0) return new Map();
  const rows = await tx
    .selectFrom('usage_events')
    .select(['event_id', 'customer_id', 'meter_id', 'quantity', 'occurred_at'])
    .where('organization_id', '=', organizationId)
    .where('event_id', '=', sql<string>`any(${eventIds}::text[])`)
    .execute();
  return new Map(
    rows.map((row) => [
      row.event_id,
      {
        customerId: row.customer_id,
        meterId: row.meter_id,
        quantity: row.quantity,
        occurredAt: row.occurred_at,
      },
    ]),
  );
}

function sameContent(a: EventContent, b: EventContent): boolean {
  return (
    a.customerId === b.customerId &&
    a.meterId === b.meterId &&
    a.occurredAt.getTime() === b.occurredAt.getTime() &&
    ExactDecimal.parse(a.quantity).compare(ExactDecimal.parse(b.quantity)) === 0
  );
}
