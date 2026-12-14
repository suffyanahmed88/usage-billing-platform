import { Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { z } from 'zod';
import type { AppDeps, CallContext } from '@/server/context';
import {
  billSubscription,
  findAbandonedDrafts,
  findDueSubscriptions,
} from '@/server/invoicing/billing-run';
import { finalizeInvoice } from '@/server/invoicing/invoices';

const SWEEP_INTERVAL_MS = 60_000;
/** One sweep queues at most this many jobs per kind. The next sweep picks up the rest. */
const SWEEP_BATCH = 500;
const CONCURRENCY = 5;

const JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000, jitter: 0.5 },
  removeOnComplete: { age: 24 * 3600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 1_000 },
};

const jobSchema = z.discriminatedUnion('name', [
  z.object({ name: z.literal('sweep') }),
  z.object({
    name: z.literal('bill-subscription'),
    data: z.object({ organizationId: z.uuid(), subscriptionId: z.uuid() }),
  }),
  z.object({
    name: z.literal('finalize-invoice'),
    data: z.object({ organizationId: z.uuid(), invoiceId: z.uuid() }),
  }),
]);

export interface BillingWorker {
  queue: Queue;
  worker: Worker;
  /** Stops taking jobs, waits for running ones, then closes the Redis connections. */
  close: () => Promise<void>;
}

/**
 * Runs billing in the background. Postgres decides what is due; the queue only distributes the work.
 * If Redis loses everything, the next sweep finds the same work again, and if a job runs twice, the
 * second run finds nothing to do.
 */
export async function startBillingWorker(
  deps: AppDeps,
  queueName = 'billing',
): Promise<BillingWorker> {
  // BullMQ blocks on Redis while it waits for jobs, so its commands must not time out.
  const connection = new Redis(deps.env.REDIS_URL, { maxRetriesPerRequest: null });
  connection.on('error', (err) => deps.logger.warn({ err }, 'queue connection error'));

  const queue = new Queue(queueName, { connection, defaultJobOptions: JOB_OPTIONS });
  const worker = new Worker(queueName, (job) => processJob(deps, queue, job), {
    connection,
    concurrency: CONCURRENCY,
  });
  worker.on('completed', (job) =>
    deps.logger.info({ jobId: job.id, job: job.name }, 'job completed'),
  );
  worker.on('failed', (job, err) =>
    deps.logger.error(
      {
        jobId: job?.id,
        job: job?.name,
        attempt: job?.attemptsMade,
        data: job?.data as unknown,
        err,
      },
      'job failed',
    ),
  );
  worker.on('error', (err) => deps.logger.error({ err }, 'worker error'));
  await queue.upsertJobScheduler('sweep', { every: SWEEP_INTERVAL_MS }, { name: 'sweep' });

  return {
    queue,
    worker,
    close: async () => {
      await worker.close();
      await queue.close();
      await connection.quit();
    },
  };
}

async function processJob(deps: AppDeps, queue: Queue, raw: Job): Promise<void> {
  const job = jobSchema.parse({ name: raw.name, data: raw.data as unknown });
  const callFor = (organizationId: string): CallContext => ({
    organizationId,
    actor: { type: 'system', id: 'billing-worker' },
    requestId: `job-${raw.id ?? 'unknown'}`,
  });
  switch (job.name) {
    case 'sweep':
      return sweep(deps, queue);
    case 'bill-subscription':
      await billSubscription(deps, callFor(job.data.organizationId), job.data.subscriptionId);
      return;
    case 'finalize-invoice':
      return finalizeInvoice(deps, callFor(job.data.organizationId), job.data.invoiceId);
  }
}

async function sweep(deps: AppDeps, queue: Queue): Promise<void> {
  const [subscriptions, drafts] = await Promise.all([
    findDueSubscriptions(deps, SWEEP_BATCH),
    findAbandonedDrafts(deps, SWEEP_BATCH),
  ]);
  // Deduplication skips work that is already queued or running from an earlier sweep.
  await queue.addBulk([
    ...subscriptions.map((data) => ({
      name: 'bill-subscription',
      data,
      opts: { deduplication: { id: `bill-${data.subscriptionId}` } },
    })),
    ...drafts.map((data) => ({
      name: 'finalize-invoice',
      data,
      opts: { deduplication: { id: `finalize-${data.invoiceId}` } },
    })),
  ]);
  if (subscriptions.length + drafts.length > 0) {
    deps.logger.info({ due: subscriptions.length, drafts: drafts.length }, 'billing work queued');
  }
}
