const apiUrl = process.env.EXPO_PUBLIC_API_URL?.replace(/\/+$/, '');

export interface AuthUser {
  id: string;
  email: string | null;
  displayName: string;
}

export interface CareerStats {
  gamesPlayed: number;
  totalKills: number;
  bestScore: number;
  wins: number;
}

export interface MobileSessionResponse {
  user: AuthUser;
  token: string;
  expiresAt: string;
}

export interface ProfileResponse {
  user: AuthUser | null;
  stats: CareerStats | null;
}

export interface AuthProviders {
  google: boolean;
  mobileGoogle: boolean;
  mobileGoogleIos: boolean;
  mobileGoogleAndroid: boolean;
}

export interface LeaderboardEntry {
  id: string;
  displayName: string;
  score: number;
  kills: number;
  wave: number;
  outcome: 'victory' | 'defeat';
  createdAt: string;
}

export interface GameResult {
  score: number;
  kills: number;
  wave: number;
  outcome: 'victory' | 'defeat';
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  path: string,
  init?: RequestInit,
  token?: string,
): Promise<T> {
  if (!apiUrl) {
    throw new Error('Set EXPO_PUBLIC_API_URL in mobile/.env to connect to the account service.');
  }

  const response = await fetch(`${apiUrl}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(body?.error ?? `Request failed (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function getAuthProviders(): Promise<AuthProviders> {
  return request<AuthProviders>('/api/auth/providers');
}

export function registerWithEmail(email: string, password: string): Promise<MobileSessionResponse> {
  return request('/api/mobile/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export function loginWithEmail(email: string, password: string): Promise<MobileSessionResponse> {
  return request('/api/mobile/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export function loginWithGoogle(idToken: string): Promise<MobileSessionResponse> {
  return request('/api/mobile/auth/google', {
    method: 'POST',
    body: JSON.stringify({ idToken }),
  });
}

export function logout(token: string): Promise<void> {
  return request('/api/mobile/auth/logout', { method: 'POST' }, token);
}

export function getProfile(token: string): Promise<ProfileResponse> {
  return request('/api/me', undefined, token);
}

export async function getLeaderboard(token?: string): Promise<LeaderboardEntry[]> {
  const payload = await request<{ entries: LeaderboardEntry[] }>('/api/leaderboard?limit=10', undefined, token);
  return payload.entries;
}

export function saveGameResult(token: string, result: GameResult): Promise<{ saved: true }> {
  return request('/api/results', {
    method: 'POST',
    body: JSON.stringify(result),
  }, token);
}
