import 'dotenv/config';
import { migrate, pool } from './db.js';

try {
  await migrate();
  console.log('Database migrations completed.');
} finally {
  await pool.end();
}
