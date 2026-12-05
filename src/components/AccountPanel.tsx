import { useCallback, useEffect, useState, type FormEvent } from 'react';

interface Player {
  id: string;
  email: string | null;
  displayName: string;
}

interface CareerStats {
  gamesPlayed: number;
  totalKills: number;
  bestScore: number;
  wins: number;
}

interface LeaderboardEntry {
  id: string;
  displayName: string;
  score: number;
  kills: number;
}

interface RunResult {
  score: number;
  kills: number;
  wave: number;
  outcome: 'victory' | 'defeat';
}

interface ProfileResponse {
  user: Player | null;
  stats: CareerStats | null;
}

interface ApiError {
  error?: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null) as ApiError | null;
    throw new Error(body?.error ?? `Request failed (${response.status}).`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function closeProfile(): void {
  document.getElementById('accountMenu')?.classList.add('hidden');
  document.getElementById('mainMenu')?.classList.remove('hidden');
}

export function AccountPanel() {
  const [profile, setProfile] = useState<ProfileResponse>({ user: null, stats: null });
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [message, setMessage] = useState('');
  const [messageKind, setMessageKind] = useState<'info' | 'error'>('info');
  const [busy, setBusy] = useState(false);

  const refreshRecords = useCallback(async (): Promise<ProfileResponse> => {
    const [nextProfile, nextLeaderboard, providers] = await Promise.all([
      request<ProfileResponse>('/api/me'),
      request<{ entries: LeaderboardEntry[] }>('/api/leaderboard?limit=10'),
      request<{ google: boolean }>('/api/auth/providers'),
    ]);
    setProfile(nextProfile);
    setLeaderboard(nextLeaderboard.entries);
    setGoogleEnabled(providers.google);
    return nextProfile;
  }, []);

  useEffect(() => {
    const onProfileOpen = () => {
      setMessage('Loading operator records…');
      setMessageKind('info');
      void refreshRecords().then((nextProfile) => {
        setMessage(nextProfile.user
          ? `Welcome back, ${nextProfile.user.displayName}.`
          : 'Guest play is available. Sign in to save solo records.');
      }).catch(() => {
        setMessage('Records are temporarily unavailable. You can still play as a guest.');
        setMessageKind('error');
      });
    };

    const onRunComplete = (event: Event) => {
      const result = (event as CustomEvent<RunResult>).detail;
      void request('/api/results', {
        method: 'POST',
        body: JSON.stringify(result),
      }).then(refreshRecords).catch((error: unknown) => {
        if (error instanceof Error && error.message !== 'Sign in to save your run.') {
          console.error('Unable to save solo run:', error);
        }
      });
    };

    window.addEventListener('blackout:profile-open', onProfileOpen);
    window.addEventListener('blackout:game-result', onRunComplete);
    return () => {
      window.removeEventListener('blackout:profile-open', onProfileOpen);
      window.removeEventListener('blackout:game-result', onRunComplete);
    };
  }, [refreshRecords]);

  useEffect(() => {
    const result = new URLSearchParams(location.search).get('auth');
    if (result === 'success') setMessage('Google sign-in successful. Your profile is ready.');
    if (result === 'failed') {
      setMessage('Google sign-in could not be completed. Please try again.');
      setMessageKind('error');
    }
    if (result) history.replaceState(null, '', location.pathname);
  }, []);

  async function submitCredentials(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (!(submitter instanceof HTMLButtonElement)) return;
    const action = submitter.value;
    if (action !== 'login' && action !== 'register') return;

    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setMessage(action === 'register' ? 'Creating your operator profile…' : 'Signing in…');
    setMessageKind('info');

    try {
      await request(`/api/auth/${action}`, {
        method: 'POST',
        body: JSON.stringify({
          email: data.get('email'),
          password: data.get('password'),
        }),
      });
      form.reset();
      await refreshRecords();
      setMessage('Profile ready. Your solo runs will now be saved.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Sign-in failed. Try again.');
      setMessageKind('error');
    } finally {
      setBusy(false);
    }
  }

  async function signOut(): Promise<void> {
    setBusy(true);
    try {
      await request<void>('/api/auth/logout', { method: 'POST' });
      await refreshRecords();
      setMessage('You are signed out. Guest play is still available.');
      setMessageKind('info');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Sign-out failed.');
      setMessageKind('error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="menu-content auth-panel" aria-labelledby="accountTitle">
      <h1 className="game-title" id="accountTitle" style={{ fontSize: 'clamp(28px,5vw,44px)', letterSpacing: 3 }}>
        OPERATOR
      </h1>
      <p className="game-subtitle" style={{ fontSize: 12 }}>// PROFILE &amp; RECORDS //</p>
      <p className="auth-intro">Sign in to save your solo runs and track your career stats. Guest play is always available.</p>

      {!profile.user ? (
        <form onSubmit={submitCredentials}>
          <label htmlFor="authEmail">EMAIL</label>
          <input id="authEmail" name="email" type="email" autoComplete="email" maxLength={254} required />
          <label htmlFor="authPassword">PASSWORD <span className="auth-note">(12+ CHARACTERS)</span></label>
          <input id="authPassword" name="password" type="password" autoComplete="current-password" minLength={12} maxLength={128} required />
          <div className="auth-actions">
            <button className="auth-action" type="submit" value="login" disabled={busy}>SIGN IN</button>
            <button className="auth-action secondary" type="submit" value="register" disabled={busy}>CREATE ACCOUNT</button>
            {googleEnabled && (
              <a className="auth-action secondary" href="/api/auth/google">
                CONTINUE WITH GOOGLE
              </a>
            )}
          </div>
        </form>
      ) : (
        <>
          <p className="auth-intro">Signed in as <strong>{profile.user.displayName}</strong></p>
          <div className="profile-stats" aria-label="Career statistics">
            <div className="profile-stat"><strong>{profile.stats?.gamesPlayed ?? 0}</strong><span>RUNS</span></div>
            <div className="profile-stat"><strong>{profile.stats?.totalKills ?? 0}</strong><span>KILLS</span></div>
            <div className="profile-stat"><strong>{profile.stats?.bestScore.toLocaleString() ?? 0}</strong><span>BEST SCORE</span></div>
            <div className="profile-stat"><strong>{profile.stats?.wins ?? 0}</strong><span>WINS</span></div>
          </div>
          <button className="auth-action secondary" type="button" onClick={() => void signOut()} disabled={busy}>
            SIGN OUT
          </button>
        </>
      )}

      <p className="auth-message" data-kind={messageKind} role="status" aria-live="polite">{message}</p>
      <section className="leaderboard" aria-labelledby="leaderboardTitle">
        <h2 id="leaderboardTitle">TOP SOLO RUNS</h2>
        <p className="auth-note">Community records are player-submitted and not independently verified.</p>
        <ol className="leaderboard-list" aria-live="polite">
          {leaderboard.length === 0 ? (
            <li className="auth-note">No solo records yet. Finish a run to set the first score.</li>
          ) : leaderboard.map((entry, index) => (
            <li className="leaderboard-row" key={entry.id}>
              <span className="leaderboard-rank">#{index + 1}</span>
              <span>{entry.displayName} · {entry.kills} KILLS</span>
              <span className="leaderboard-score">{entry.score.toLocaleString()}</span>
            </li>
          ))}
        </ol>
      </section>
      <button className="menu-btn" id="btnAccountBack" type="button" onClick={closeProfile}>
        BACK TO MENU
      </button>
    </section>
  );
}
