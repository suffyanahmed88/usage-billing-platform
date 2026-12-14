import { z } from 'zod';
import { authorize } from '@/domain/access';
import { totalCredit, type CreditRequestLine } from '@/domain/billing/credits';
import { conflict } from '@/domain/errors';
import { MAX_AMOUNT_MINOR } from '@/domain/money/money';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { violatesConstraint } from '../db/errors';
import { withTenant, type TenantScope } from '../db/tenant';
import { setNextAttempt } from '../payments/collect';
import { moveSurplusToBalance } from './customer-balance';
import { nextDocumentNumber } from './document-number';
import { lockInvoice } from './invoices';

export const createCreditNoteSchema = z.strictObject({
  /** A new random ID per intended credit note. Sending a request again returns the first result. */
  idempotencyKey: z.uuid(),
  reason: z.string().trim().min(1).max(500),
  lines: z
    .array(
      z.strictObject({
        invoiceLineId: z.uuid(),
        amountMinor: z
          .string()
          .regex(/^\d{1,16}$/, 'must be a whole number of minor units')
          .transform(BigInt)
          .refine((value) => value > 0n && value <= MAX_AMOUNT_MINOR, 'must be positive'),
      }),
    )
    .min(1)
    .max(250)
    .refine(
      (lines) => new Set(lines.map((line) => line.invoiceLineId)).size === lines.length,
      'each invoice line can be listed once',
    ),
});
type CreditNoteInput = z.infer<typeof createCreditNoteSchema>;

export interface CreditNote {
  id: string;
  number: string;
  totalMinor: bigint;
  reason: string;
  issuedAt: Date;
  lines: CreditRequestLine[];
}

/**
 * Corrects a finalised invoice without changing it. The credit first reduces what is still owed. The
 * rest, if the invoice was already paid, goes to the customer's balance and pays later invoices.
 *
 * It is refused while a payment is in progress, because that payment was started for the old amount.
 * The invoice lock makes this safe: either the payment attempt exists by now and we refuse, or it
 * starts after us and collects the reduced amount.
 */
export async function createCreditNote(
  deps: AppDeps,
  call: CallContext,
  invoiceId: string,
  input: CreditNoteInput,
): Promise<CreditNote> {
  authorize(call.actor, 'invoices:write');
  try {
    return await withTenant(deps.db, call.organizationId, async (scope) => {
      const { tx, organizationId } = scope;
      const invoice = await lockInvoice(scope, invoiceId);
      const repeated = await findRepeated(scope, invoiceId, input);
      if (repeated) return repeated;
      if (invoice.status !== 'finalized') {
        throw conflict('invoice_not_finalized', `A ${invoice.status} invoice cannot be credited.`);
      }
      const pending = await tx
        .selectFrom('payment_attempts')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('invoice_id', '=', invoiceId)
        .where('status', '=', 'pending')
        .executeTakeFirst();
      if (pending) {
        throw conflict(
          'payment_in_progress',
          'A payment for this invoice is in progress. Issue the credit note when it has finished.',
        );
      }

      const total = totalCredit(await loadCreditableLines(scope, invoiceId), input.lines);
      const now = deps.now();
      const { sequence, number } = await nextDocumentNumber(scope, 'credit_note');
      const { id } = await tx
        .insertInto('credit_notes')
        .values({
          organization_id: organizationId,
          invoice_id: invoiceId,
          sequence,
          number,
          total_minor: total,
          reason: input.reason,
          idempotency_key: input.idempotencyKey,
          issued_at: now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('credit_note_lines')
        .values(
          input.lines.map((line) => ({
            organization_id: organizationId,
            credit_note_id: id,
            invoice_line_id: line.invoiceLineId,
            amount_minor: line.amountMinor,
          })),
        )
        .execute();
      const outstanding = await moveSurplusToBalance(scope, invoice, { creditNoteId: id }, now);
      if (outstanding === 0n) await setNextAttempt(scope, invoiceId, null);
      await recordAudit(scope, call, {
        action: 'credit_note.issued',
        entityType: 'invoice',
        entityId: invoiceId,
        data: { creditNoteId: id, number, totalMinor: total.toString() },
      });
      return {
        id,
        number,
        totalMinor: total,
        reason: input.reason,
        issuedAt: now,
        lines: input.lines,
      };
    });
  } catch (error) {
    // The same key was used for another invoice at the same moment.
    if (violatesConstraint(error, 'credit_notes_idempotency_key')) throw keyReused();
    throw error;
  }
}

/** The credit notes of one invoice, oldest first, each with its lines. */
export async function loadCreditNotes(
  { tx, organizationId }: TenantScope,
  invoiceId: string,
): Promise<CreditNote[]> {
  const rows = await tx
    .selectFrom('credit_notes as n')
    .innerJoin('credit_note_lines as l', 'l.credit_note_id', 'n.id')
    .select([
      'n.id',
      'n.number',
      'n.total_minor as totalMinor',
      'n.reason',
      'n.issued_at as issuedAt',
      'l.invoice_line_id as invoiceLineId',
      'l.amount_minor as amountMinor',
    ])
    .where('n.organization_id', '=', organizationId)
    .where('n.invoice_id', '=', invoiceId)
    .orderBy('n.sequence')
    .execute();
  const notes = new Map<string, CreditNote>();
  for (const { invoiceLineId, amountMinor, ...note } of rows) {
    const existing = notes.get(note.id) ?? { ...note, lines: [] };
    existing.lines.push({ invoiceLineId, amountMinor });
    notes.set(note.id, existing);
  }
  return [...notes.values()];
}

async function findRepeated(
  scope: TenantScope,
  invoiceId: string,
  input: CreditNoteInput,
): Promise<CreditNote | undefined> {
  const existing = await scope.tx
    .selectFrom('credit_notes')
    .select(['id', 'invoice_id'])
    .where('organization_id', '=', scope.organizationId)
    .where('idempotency_key', '=', input.idempotencyKey)
    .executeTakeFirst();
  if (!existing) return undefined;
  const note = (await loadCreditNotes(scope, existing.invoice_id)).find(
    ({ id }) => id === existing.id,
  );
  const fingerprint = ({ reason, lines }: Pick<CreditNote, 'reason' | 'lines'>) =>
    JSON.stringify([reason, lines.map((l) => `${l.invoiceLineId}:${l.amountMinor}`).sort()]);
  if (existing.invoice_id !== invoiceId || !note || fingerprint(note) !== fingerprint(input)) {
    throw keyReused();
  }
  return note;
}

async function loadCreditableLines({ tx, organizationId }: TenantScope, invoiceId: string) {
  const rows = await tx
    .selectFrom('invoice_lines as l')
    .leftJoin('credit_note_lines as c', 'c.invoice_line_id', 'l.id')
    .select((eb) => [
      'l.id',
      'l.amount_minor as amountMinor',
      eb.fn.sum<string | null>('c.amount_minor').as('credited'),
    ])
    .where('l.organization_id', '=', organizationId)
    .where('l.invoice_id', '=', invoiceId)
    .groupBy('l.id')
    .execute();
  return rows.map(({ credited, ...line }) => ({ ...line, creditedMinor: BigInt(credited ?? 0) }));
}

const keyReused = () =>
  conflict('idempotency_key_reused', 'This idempotency key was used for a different credit note.');
