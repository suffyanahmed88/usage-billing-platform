import type { TenantScope } from '../db/tenant';

const PREFIX = { invoice: 'INV', credit_note: 'CN' } as const;

/**
 * Takes the next number of a document series. It belongs to the caller's transaction, so a rollback
 * returns the number and the series has no gaps. The counter stays locked until that transaction ends:
 * call this as late as possible.
 */
export async function nextDocumentNumber(
  { tx, organizationId }: TenantScope,
  kind: keyof typeof PREFIX,
): Promise<{ sequence: bigint; number: string }> {
  const { last_value: sequence } = await tx
    .insertInto('document_counters')
    .values({ organization_id: organizationId, kind, last_value: 1n })
    .onConflict((oc) =>
      oc
        .columns(['organization_id', 'kind'])
        .doUpdateSet((eb) => ({ last_value: eb('document_counters.last_value', '+', 1n) })),
    )
    .returning('last_value')
    .executeTakeFirstOrThrow();
  return { sequence, number: `${PREFIX[kind]}-${sequence.toString().padStart(6, '0')}` };
}
