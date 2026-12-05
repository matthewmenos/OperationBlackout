import * as SecureStore from 'expo-secure-store';
import type { AuthUser } from './api';

const SESSION_KEY = 'blackout_mobile_session';

export interface MobileSession {
  token: string;
  expiresAt: string;
  user: AuthUser;
}

export async function readSession(): Promise<MobileSession | null> {
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  if (!stored) return null;

  let value: unknown;
  try {
    value = JSON.parse(stored) as unknown;
  } catch {
    await SecureStore.deleteItemAsync(SESSION_KEY);
    return null;
  }

  if (!value || typeof value !== 'object') {
    await SecureStore.deleteItemAsync(SESSION_KEY);
    return null;
  }
  const session = value as Partial<MobileSession>;
  if (
    typeof session.token !== 'string'
    || !/^[A-Za-z0-9_-]{43}$/.test(session.token)
    || typeof session.expiresAt !== 'string'
    || !session.user
    || typeof session.user.id !== 'string'
    || typeof session.user.displayName !== 'string'
    || !(session.user.email === null || typeof session.user.email === 'string')
    || !Number.isFinite(Date.parse(session.expiresAt))
    || Date.parse(session.expiresAt) <= Date.now()
  ) {
    await SecureStore.deleteItemAsync(SESSION_KEY);
    return null;
  }

  return session as MobileSession;
}

export async function writeSession(session: MobileSession): Promise<void> {
  if (!(await SecureStore.isAvailableAsync())) {
    throw new Error('Secure storage is unavailable on this device.');
  }
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED,
  });
}

export async function deleteSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}
