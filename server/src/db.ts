import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL must be configured before starting the API.');
}

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
  max: Number(process.env.DB_POOL_MAX ?? 3),
  allowExitOnIdle: true,
});

export async function migrate(): Promise<void> {
  const migrationPath = path.resolve(process.cwd(), 'server/migrations/001_initial.sql');
  const sql = await readFile(migrationPath, 'utf8');
  await pool.query(sql);
}
