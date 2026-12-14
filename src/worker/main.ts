import { createDeps } from '@/server/deps';
import { startBillingWorker } from './billing-worker';

const SHUTDOWN_TIMEOUT_MS = 25_000;

const deps = createDeps('worker');
const { close } = await startBillingWorker(deps);
deps.logger.info('worker started');

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  deps.logger.info({ signal }, 'worker stopping');
  // A job that outlives the deadline is safe to abandon: its transaction rolls back and the queue
  // hands it to another worker.
  setTimeout(() => {
    deps.logger.error('shutdown timed out');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
  await close();
  await deps.redis.quit();
  await deps.db.destroy();
  deps.logger.info('worker stopped');
}

process.on('SIGTERM', (signal) => void shutdown(signal));
process.on('SIGINT', (signal) => void shutdown(signal));
