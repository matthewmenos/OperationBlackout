import 'dotenv/config';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type ErrorRequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { OAuth2Client } from 'google-auth-library';
import helmet from 'helmet';
import { z } from 'zod';
import {
  clearSession,
  createSession,
  createSessionToken,
  getCurrentUser,
  hashPassword,
  verifyPassword,
} from './auth.js';
import { pool } from './db.js';

const appOrigin = process.env.APP_ORIGIN
  ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:5173');
const sessionSecret = process.env.SESSION_SECRET ?? '';
const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
const googleIosClientId = process.env.GOOGLE_IOS_CLIENT_ID?.trim();
const googleAndroidClientId = process.env.GOOGLE_ANDROID_CLIENT_ID?.trim();
const mobileGoogleClientIds = [googleClientId, googleIosClientId, googleAndroidClientId]
  .filter((clientId): clientId is string => Boolean(clientId));
const isProduction = process.env.NODE_ENV === 'production';

if (sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET must contain at least 32 characters.');
}
if ((googleClientId && !googleClientSecret) || (!googleClientId && googleClientSecret)) {
  throw new Error('Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or leave both unset.');
}

const googleClient = googleClientId && googleClientSecret
  ? new OAuth2Client(
      googleClientId,
      googleClientSecret,
      new URL('/api/auth/google/callback', appOrigin).toString(),
    )
  : null;
const mobileGoogleClient = new OAuth2Client();

const app = express();
const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", 'https://api.open-meteo.com', 'https://api.bigdatacloud.net', 'https://0.peerjs.com', 'wss://0.peerjs.com'],
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  }),
);
app.use(cookieParser());
app.use(express.json({ limit: '16kb' }));
app.use((request, response, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    const origin = request.get('origin');
    if (origin && origin !== appOrigin) {
      response.status(403).json({ error: 'Request origin is not allowed.' });
      return;
    }
  }
  next();
});

const credentialsSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(128),
});
const mobileGoogleTokenSchema = z.object({
  idToken: z.string().min(20).max(8192),
});

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function displayNameFor(email: string): string {
  return email.split('@')[0].slice(0, 32) || 'Operator';
}

async function findUser(email: string) {
  const result = await pool.query<{
    id: string;
    email: string;
    passwordHash: string | null;
  }>(
    `SELECT id, email, password_hash AS "passwordHash"
     FROM users WHERE email = $1`,
    [email],
  );
  return result.rows[0] ?? null;
}

app.get('/api/health', async (_request, response) => {
  await pool.query('SELECT 1');
  response.json({ status: 'ok' });
});

app.get('/api/auth/providers', (_request, response) => {
  response.json({
    google: Boolean(googleClient),
    mobileGoogle: mobileGoogleClientIds.length > 0,
    mobileGoogleIos: Boolean(googleIosClientId || googleClientId),
    mobileGoogleAndroid: Boolean(googleAndroidClientId || googleClientId),
  });
});

async function createMobileSessionResponse(
  userId: string,
  user: { id: string; email: string | null; displayName: string },
  response: express.Response,
  status = 200,
): Promise<void> {
  const session = await createSessionToken(userId);
  response.status(status).json({
    user,
    token: session.token,
    expiresAt: session.expiresAt.toISOString(),
  });
}

app.post('/api/mobile/auth/register', authRateLimit, async (request, response) => {
  const parsed = credentialsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Enter a valid email and a password of at least 12 characters.' });
    return;
  }

  const email = normalizeEmail(parsed.data.email);
  const displayName = displayNameFor(email);
  const passwordHash = await hashPassword(parsed.data.password);
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [email, passwordHash, displayName],
  );
  if (!user.rows[0]) {
    response.status(409).json({ error: 'An account with that email already exists. Sign in instead.' });
    return;
  }

  await createMobileSessionResponse(
    user.rows[0].id,
    { id: user.rows[0].id, email, displayName },
    response,
    201,
  );
});

app.post('/api/mobile/auth/login', authRateLimit, async (request, response) => {
  const parsed = credentialsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Enter a valid email and password.' });
    return;
  }

  const user = await findUser(normalizeEmail(parsed.data.email));
  const valid = user?.passwordHash
    ? await verifyPassword(parsed.data.password, user.passwordHash)
    : false;
  if (!user || !valid) {
    response.status(401).json({ error: 'Email or password is incorrect.' });
    return;
  }

  await createMobileSessionResponse(
    user.id,
    { id: user.id, email: user.email, displayName: displayNameFor(user.email) },
    response,
  );
});

app.post('/api/mobile/auth/google', authRateLimit, async (request, response) => {
  if (mobileGoogleClientIds.length === 0) {
    response.status(503).json({ error: 'Native Google sign-in is not configured for this deployment.' });
    return;
  }

  const parsed = mobileGoogleTokenSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'A valid Google ID token is required.' });
    return;
  }

  let profile: {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
  } | undefined;
  try {
    const ticket = await mobileGoogleClient.verifyIdToken({
      idToken: parsed.data.idToken,
      audience: mobileGoogleClientIds,
    });
    profile = ticket.getPayload();
  } catch {
    response.status(401).json({ error: 'Google sign-in token is invalid or expired.' });
    return;
  }

  if (!profile?.sub || !profile.email || profile.email_verified !== true) {
    response.status(401).json({ error: 'Google did not provide a verified email address.' });
    return;
  }

  const email = normalizeEmail(profile.email);
  const displayName = profile.name?.trim().slice(0, 80) || displayNameFor(email);
  let userId: string | undefined;
  try {
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email, google_subject, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE
         SET google_subject = EXCLUDED.google_subject,
             display_name = EXCLUDED.display_name
         WHERE users.google_subject IS NULL OR users.google_subject = EXCLUDED.google_subject
       RETURNING id`,
      [email, profile.sub, displayName],
    );
    userId = user.rows[0]?.id;
  } catch (error) {
    if (
      typeof error === 'object'
      && error !== null
      && 'code' in error
      && error.code === '23505'
    ) {
      response.status(409).json({ error: 'This Google account is already connected to another email.' });
      return;
    }
    throw error;
  }
  if (!userId) {
    response.status(409).json({ error: 'This email is already connected to a different Google account.' });
    return;
  }

  await createMobileSessionResponse(
    userId,
    { id: userId, email, displayName },
    response,
  );
});

app.post('/api/mobile/auth/logout', async (request, response) => {
  await clearSession(request, response);
  response.status(204).end();
});

app.post('/api/auth/register', authRateLimit, async (request, response) => {
  const parsed = credentialsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Enter a valid email and a password of at least 12 characters.' });
    return;
  }

  const email = normalizeEmail(parsed.data.email);
  const passwordHash = await hashPassword(parsed.data.password);
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [email, passwordHash, displayNameFor(email)],
  );
  if (!user.rows[0]) {
    response.status(409).json({ error: 'An account with that email already exists. Sign in instead.' });
    return;
  }

  await createSession(user.rows[0].id, response);
  response.status(201).json({ user: { id: user.rows[0].id, email, displayName: displayNameFor(email) } });
});

app.post('/api/auth/login', authRateLimit, async (request, response) => {
  const parsed = credentialsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Enter a valid email and password.' });
    return;
  }

  const user = await findUser(normalizeEmail(parsed.data.email));
  const valid = user?.passwordHash
    ? await verifyPassword(parsed.data.password, user.passwordHash)
    : false;
  if (!user || !valid) {
    response.status(401).json({ error: 'Email or password is incorrect.' });
    return;
  }

  await createSession(user.id, response);
  response.json({ user: { id: user.id, email: user.email, displayName: displayNameFor(user.email) } });
});

app.post('/api/auth/logout', async (request, response) => {
  await clearSession(request, response);
  response.status(204).end();
});

app.get('/api/auth/google', authRateLimit, (request, response) => {
  if (!googleClient) {
    response.status(503).send('Google sign-in is not configured for this deployment.');
    return;
  }

  const state = randomBytes(32).toString('base64url');
  response.cookie('blackout_oauth_state', state, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/api/auth/google/callback',
    maxAge: 10 * 60 * 1000,
  });
  const authorizationUrl = googleClient.generateAuthUrl({
    access_type: 'online',
    scope: ['openid', 'email', 'profile'],
    state,
  });
  response.redirect(authorizationUrl);
});

app.get('/api/auth/google/callback', authRateLimit, async (request, response) => {
  const expectedState = request.cookies?.blackout_oauth_state;
  const receivedState = request.query.state;
  response.clearCookie('blackout_oauth_state', {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/api/auth/google/callback',
  });

  const expectedHash = typeof expectedState === 'string'
    ? createHash('sha256').update(expectedState).digest()
    : null;
  const receivedHash = typeof receivedState === 'string'
    ? createHash('sha256').update(receivedState).digest()
    : null;
  if (
    !googleClient ||
    !expectedHash ||
    !receivedHash ||
    !timingSafeEqual(expectedHash, receivedHash) ||
    typeof request.query.code !== 'string'
  ) {
    response.redirect(`${appOrigin}/?auth=failed`);
    return;
  }

  const { tokens } = await googleClient.getToken(request.query.code);
  if (!tokens.id_token) {
    response.redirect(`${appOrigin}/?auth=failed`);
    return;
  }

  const ticket = await googleClient.verifyIdToken({
    idToken: tokens.id_token,
    audience: googleClientId,
  });
  const profile = ticket.getPayload();
  if (!profile?.sub || !profile.email || profile.email_verified !== true) {
    response.redirect(`${appOrigin}/?auth=failed`);
    return;
  }

  const email = normalizeEmail(profile.email);
  const name = profile.name?.trim().slice(0, 80) || displayNameFor(email);
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, google_subject, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE
       SET google_subject = EXCLUDED.google_subject,
           display_name = EXCLUDED.display_name
     RETURNING id`,
    [email, profile.sub, name],
  );

  await createSession(user.rows[0].id, response);
  response.redirect(`${appOrigin}/?auth=success`);
});

app.get('/api/me', async (request, response) => {
  const user = await getCurrentUser(request);
  if (!user) {
    response.json({ user: null, stats: null });
    return;
  }

  const stats = await pool.query<{
    gamesPlayed: number;
    totalKills: number;
    bestScore: number;
    wins: number;
  }>(
    `SELECT COUNT(*)::int AS "gamesPlayed",
            COALESCE(SUM(kills), 0)::int AS "totalKills",
            COALESCE(MAX(score), 0)::int AS "bestScore",
            COUNT(*) FILTER (WHERE outcome = 'victory')::int AS wins
     FROM game_results WHERE user_id = $1`,
    [user.id],
  );
  response.json({ user, stats: stats.rows[0] });
});

app.get('/api/leaderboard', async (request, response) => {
  const requestedLimit = Number(request.query.limit ?? 10);
  const limit = Number.isInteger(requestedLimit)
    ? Math.max(1, Math.min(requestedLimit, 25))
    : 10;

  const results = await pool.query(
    `SELECT id, "displayName", score, kills, wave, outcome, "createdAt"
     FROM (
       SELECT DISTINCT ON (u.id)
         u.id,
         u.display_name AS "displayName",
         r.score,
         r.kills,
         r.wave,
         r.outcome,
         r.created_at AS "createdAt"
       FROM game_results r
       JOIN users u ON u.id = r.user_id
       ORDER BY u.id, r.score DESC, r.created_at ASC
     ) best
     ORDER BY score DESC, "createdAt" ASC
     LIMIT $1`,
    [limit],
  );
  response.json({ entries: results.rows });
});

app.post('/api/results', async (request, response) => {
  const user = await getCurrentUser(request);
  if (!user) {
    response.status(401).json({ error: 'Sign in to save your run.' });
    return;
  }

  const resultSchema = z.object({
    score: z.number().int().min(0).max(5_000_000),
    kills: z.number().int().min(0).max(10_000),
    wave: z.number().int().min(0).max(5),
    outcome: z.enum(['victory', 'defeat']),
  });
  const parsed = resultSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Game result is invalid.' });
    return;
  }

  await pool.query(
    `INSERT INTO game_results (user_id, score, kills, wave, outcome)
     VALUES ($1, $2, $3, $4, $5)`,
    [user.id, parsed.data.score, parsed.data.kills, parsed.data.wave, parsed.data.outcome],
  );
  response.status(201).json({ saved: true });
});

if (!process.env.VERCEL) {
  const clientDirectory = path.resolve(process.cwd(), 'dist/client');
  app.use(express.static(clientDirectory, { index: false }));
  app.get('/{*path}', (_request, response, next) => {
    response.sendFile(path.join(clientDirectory, 'index.html'), (error) => {
      if (error) next(error);
    });
  });
}

const errors: ErrorRequestHandler = (error, _request, response, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    response.status(400).json({ error: 'Request body must be valid JSON.' });
    return;
  }
  console.error(error);
  if (response.headersSent) return;
  response.status(500).json({ error: 'An unexpected server error occurred.' });
};
app.use(errors);
export default app;
