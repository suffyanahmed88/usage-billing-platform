import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './schema';

export type Database = Kysely<DB>;

/** Bigint columns become `bigint`, not strings. Numerics stay exact decimal strings. */
const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => {
    if (oid === (pg.types.builtins.INT8 as number) && format !== 'binary') {
      return (value: string) => BigInt(value);
    }
    return pg.types.getTypeParser(oid, format);
  }) as pg.CustomTypesConfig['getTypeParser'],
};

export interface DatabaseOptions {
  connectionString: string;
  poolMax: number;
  onError: (error: Error) => void;
}

export function createDatabase(options: DatabaseOptions): Database {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
    types,
  });
  // Without a listener, an error on an idle connection would crash the process.
  pool.on('error', options.onError);
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
