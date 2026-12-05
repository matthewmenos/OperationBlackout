import 'dotenv/config';
import app from './app.js';
import { migrate, pool } from './db.js';

await migrate();

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => {
  console.log(`Operation Blackout API listening on http://localhost:${port}`);
});

async function shutdown(): Promise<void> {
  server.close();
  await pool.end();
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
