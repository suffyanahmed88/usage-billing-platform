import { z } from 'zod';
import { migrateToLatest } from '@/server/db/migrate';

// Only the database is needed here, so a migration job does not require the full app configuration.
const url = z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.DATABASE_URL);

const applied = await migrateToLatest(url);
process.stdout.write(
  applied.length === 0
    ? 'Database is up to date.\n'
    : `Applied ${applied.length} migration(s):\n${applied.map((name) => `  ${name}\n`).join('')}`,
);
