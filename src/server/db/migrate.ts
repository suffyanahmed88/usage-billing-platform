import { resolve } from 'node:path';
import { runner } from 'node-pg-migrate';

/**
 * Applies all pending migrations, each in its own transaction, holding an advisory lock so that
 * parallel deployments cannot run them twice. Migrations only go forward: see docs/architecture.md.
 */
export async function migrateToLatest(connectionString: string): Promise<string[]> {
  const applied = await runner({
    databaseUrl: connectionString,
    dir: resolve('migrations'),
    direction: 'up',
    migrationsTable: 'schema_migrations',
    checkOrder: true,
    singleTransaction: false,
    log: () => undefined,
  });
  return applied.map((migration) => migration.name);
}
