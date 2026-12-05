import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';
import { pool } from './db.js';

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'blackout_session';
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface AuthUser {
  id: string;
  email: string | null;
  displayName: string;
}

export interface CreatedSession {
  token: string;
  expiresAt: Date;
}

function hashToken(token: string): string {
  return createHmac('sha256', process.env.SESSION_SECRET ?? '')
    .update(token)
    .digest('hex');
}

function getSessionToken(request: Request): string | null {
  const authorization = request.get('authorization');
  if (authorization) {
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization);
    return bearer?.[1] ?? null;
  }

  const cookieToken = request.cookies?.[SESSION_COOKIE];
  return typeof cookieToken === 'string' ? cookieToken : null;
}

export async function createSessionToken(userId: string): Promise<CreatedSession> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);

  await pool.query('DELETE FROM auth_sessions WHERE expires_at <= now()');
  await pool.query(
    'INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [userId, hashToken(token), expiresAt],
  );
  return { token, expiresAt };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex || !/^[\da-f]+$/i.test(saltHex) || !/^[\da-f]+$/i.test(hashHex)) {
    return false;
  }

  const expected = Buffer.from(hashHex, 'hex');
  const actual = (await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length)) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createSession(userId: string, response: Response): Promise<void> {
  const { token, expiresAt } = await createSessionToken(userId);

  response.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export async function getCurrentUser(request: Request): Promise<AuthUser | null> {
  const token = getSessionToken(request);
  if (!token) return null;

  const result = await pool.query<AuthUser>(
    `SELECT u.id, u.email, u.display_name AS "displayName"
     FROM auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return result.rows[0] ?? null;
}

export async function clearSession(request: Request, response: Response): Promise<void> {
  const token = getSessionToken(request);
  if (token) {
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hashToken(token)]);
  }
  response.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  });
}
