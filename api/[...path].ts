import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import app from '../server/src/app.js';
import { migrate } from '../server/src/db.js';

let databaseReady: Promise<void> | undefined;
const expressHandler: RequestListener = app;

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  databaseReady ??= migrate().catch((error: unknown) => {
    databaseReady = undefined;
    throw error;
  });

  try {
    await databaseReady;
    expressHandler(request, response);
  } catch (error) {
    console.error('Vercel API initialization failed:', error);
    if (!response.headersSent) {
      response.statusCode = 500;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: 'The service is temporarily unavailable.' }));
    }
  }
}
