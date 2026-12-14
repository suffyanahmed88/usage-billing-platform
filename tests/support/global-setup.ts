import pg from 'pg';
import { migrateToLatest } from '@/server/db/migrate';
import { TEST_DATABASE_URL } from './config';

/** Recreates the test database, so every run also proves that migrations work from empty. */
export default async function setup() {
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!/^[a-z_]+_test$/.test(name)) {
    throw new Error(`Refusing to recreate "${name}": the test database name must end in _test`);
  }
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.query(`create database ${name}`);
  await admin.end();
  await migrateToLatest(TEST_DATABASE_URL);
}
