import { sql } from 'kysely';
import { authorize } from '@/domain/access';
import { recordAudit, type AppDeps, type CallContext } from '../context';
import { getCustomer, lockCustomer } from '../customers/customers';
import { withTenant, type TenantScope } from '../db/tenant';
import { ProviderUnavailableError } from './provider';
import { AppError } from '@/domain/errors';

export interface PaymentMethodStatus {
  savedAt: Date | null;
}

export async function getPaymentMethodStatus(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
): Promise<PaymentMethodStatus> {
  authorize(call.actor, 'customers:read');
  return withTenant(deps.db, call.organizationId, async (scope) => ({
    savedAt: (await findAccount(scope, deps, customerId))?.payment_method_saved_at ?? null,
  }));
}

/** Staff open the hosted page for a customer. Customers use `startPortalPaymentSetup`. */
export async function startPaymentSetup(
  deps: AppDeps,
  call: CallContext,
  customerId: string,
  returnPath: `/${string}`,
): Promise<{ url: string }> {
  authorize(call.actor, 'customers:write');
  return openSetupPage(deps, call, await getCustomer(deps, call, customerId), returnPath);
}

/**
 * Returns the address of a page, hosted by the provider, where the customer's payment method can be
 * saved. The method arrives later, through a signed webhook that names the customer given here.
 *
 * Does not check permissions: the caller has established that `call` may act for this customer.
 */
export async function openSetupPage(
  deps: AppDeps,
  call: CallContext,
  customer: { id: string; name: string },
  returnPath: `/${string}`,
): Promise<{ url: string }> {
  const customerId = customer.id;
  const ids = { organizationId: call.organizationId, customerId };
  try {
    const account = await withTenant(deps.db, call.organizationId, (scope) =>
      findAccount(scope, deps, customerId),
    );
    const providerCustomerId =
      account?.provider_customer_id ??
      (await deps.payments.createCustomer({ ...ids, name: customer.name }));
    const setupId = await withTenant(deps.db, call.organizationId, async (scope) => {
      await scope.tx
        .insertInto('payment_accounts')
        .values({
          organization_id: scope.organizationId,
          customer_id: customerId,
          provider: deps.payments.name,
          provider_customer_id: providerCustomerId,
        })
        .onConflict((oc) => oc.columns(['organization_id', 'customer_id', 'provider']).doNothing())
        .execute();
      const { rows } = await sql<{ id: string }>`select uuidv7() as id`.execute(scope.tx);
      const id = rows[0]?.id ?? '';
      await recordAudit(scope, call, {
        action: 'payment_method.setup_started',
        entityType: 'customer',
        entityId: customerId,
        data: { provider: deps.payments.name, setupId: id },
      });
      return id;
    });
    const url = await deps.payments.createSetupPage({
      ...ids,
      setupId,
      providerCustomerId,
      returnUrl: new URL(returnPath, deps.env.APP_ORIGIN).toString(),
    });
    return { url };
  } catch (error) {
    if (!(error instanceof ProviderUnavailableError)) throw error;
    deps.logger.warn({ err: error, requestId: call.requestId }, 'payment provider unavailable');
    throw new AppError(
      'unavailable',
      'payment_provider_unavailable',
      'The payment provider is not responding. Try again in a moment.',
    );
  }
}

export async function findAccount(
  { tx, organizationId }: TenantScope,
  deps: Pick<AppDeps, 'payments'>,
  customerId: string,
) {
  return tx
    .selectFrom('payment_accounts')
    .select(['provider_customer_id', 'payment_method_id', 'payment_method_saved_at'])
    .where('organization_id', '=', organizationId)
    .where('customer_id', '=', customerId)
    .where('provider', '=', deps.payments.name)
    .executeTakeFirst();
}

/**
 * Stores a payment method that the provider confirmed. Unpaid invoices become due again right away with
 * a fresh set of retries. Returns false when a newer method is already stored.
 */
export async function savePaymentMethod(
  scope: TenantScope,
  deps: AppDeps,
  call: CallContext,
  input: { customerId: string; setupId: string; paymentMethodId: string },
): Promise<boolean> {
  const { tx, organizationId } = scope;
  await lockCustomer(scope, input.customerId);
  const saved = await tx
    .updateTable('payment_accounts')
    .set({
      payment_method_id: input.paymentMethodId,
      payment_method_setup_id: input.setupId,
      payment_method_saved_at: deps.now(),
    })
    .where('organization_id', '=', organizationId)
    .where('customer_id', '=', input.customerId)
    .where('provider', '=', deps.payments.name)
    .where((eb) =>
      eb.or([
        eb('payment_method_setup_id', 'is', null),
        eb('payment_method_setup_id', '<', input.setupId),
      ]),
    )
    .executeTakeFirst();
  if (saved.numUpdatedRows === 0n) return false;
  await tx
    .updateTable('invoice_collections')
    .set({ failed_attempts: 0, next_attempt_at: deps.now() })
    .where('organization_id', '=', organizationId)
    .where('invoice_id', 'in', (eb) =>
      eb
        .selectFrom('invoice_balances')
        .select('invoice_id')
        .$castTo<{ invoice_id: string }>()
        .where('organization_id', '=', organizationId)
        .where('customer_id', '=', input.customerId)
        .where('payment_status', 'in', ['unpaid', 'payment_failed']),
    )
    .execute();
  await recordAudit(scope, call, {
    action: 'payment_method.saved',
    entityType: 'customer',
    entityId: input.customerId,
    data: { provider: deps.payments.name, setupId: input.setupId },
  });
  return true;
}
