import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@/server/db/pool';
import { TEST_DATABASE_URL } from './config';

export function connectTestDatabase(): Database {
  return createDatabase({
    connectionString: TEST_DATABASE_URL,
    poolMax: 10,
    onError: (error) => {
      throw error;
    },
  });
}

/** Each test works in its own organisation, so tests need no cleanup and can run in parallel. */
export async function createOrganization(db: Database): Promise<string> {
  const { id } = await db
    .insertInto('organizations')
    .values({ name: `Test ${randomUUID()}` })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}
