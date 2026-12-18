import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** Creates a fresh database, applies the dev auth shim + every migration, exposes TEST_DATABASE_URL. */
export default async function setup() {
  const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgresql://postgres@localhost:5432/postgres';
  const dbName = `kinari_vitest_${process.pid}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`drop database if exists ${dbName} with (force)`);
  await admin.query(`create database ${dbName}`);
  await admin.end();

  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  const dbUrl = u.toString();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  execFileSync('bash', ['infra/migrate.sh', '--with-dev-shim'], {
    cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe',
  });
  process.env.TEST_DATABASE_URL = dbUrl;
  process.env.TEST_ADMIN_URL = adminUrl;
  process.env.TEST_DB_NAME = dbName;

  return async () => {
    const a = new pg.Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`drop database if exists ${dbName} with (force)`);
    await a.end();
  };
}
