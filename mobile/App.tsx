import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { AccountScreen } from './src/components/AccountScreen';
import { GameScreen } from './src/game/GameScreen';
import {
  ApiError,
  getLeaderboard,
  getProfile,
  logout,
  saveGameResult,
  type CareerStats,
  type GameResult,
  type LeaderboardEntry,
  type MobileSessionResponse,
} from './src/services/api';
import {
  deleteSession,
  readSession,
  writeSession,
  type MobileSession,
} from './src/services/session';
import { colors } from './src/theme';

type Screen = 'home' | 'records' | 'account' | 'game';

export default function App() {
  const [screen, setScreen] = useState<Screen>('home');
  const [result, setResult] = useState<GameResult | null>(null);
  const [records, setRecords] = useState<LeaderboardEntry[]>([]);
  const [session, setSession] = useState<MobileSession | null>(null);
  const [stats, setStats] = useState<CareerStats | null>(null);
  const [accountNotice, setAccountNotice] = useState('');
  const [saveNotice, setSaveNotice] = useState('');
  const [sessionReady, setSessionReady] = useState(false);
  const [recordsError, setRecordsError] = useState('');
  const [loadingRecords, setLoadingRecords] = useState(false);

  useEffect(() => {
    let active = true;
    void readSession().then(async (cachedSession) => {
      if (!active || !cachedSession) return;
      setSession(cachedSession);
      try {
        const profile = await getProfile(cachedSession.token);
        if (!active) return;
        if (!profile.user) {
          await deleteSession();
          setSession(null);
          setAccountNotice('Your session expired. Sign in again to save mission records.');
          return;
        }
        setStats(profile.stats);
        const refreshedSession = { ...cachedSession, user: profile.user };
        await writeSession(refreshedSession);
        setSession(refreshedSession);
      } catch (error) {
        if (!active) return;
        if (error instanceof ApiError && error.status === 401) {
          await deleteSession();
          setSession(null);
          setAccountNotice('Your session expired. Sign in again to save mission records.');
        } else {
          setAccountNotice('Could not refresh operator records. Your device session is retained.');
        }
      }
    }).catch((error: unknown) => {
      if (active) setAccountNotice(error instanceof Error ? error.message : 'Unable to read the secure device session.');
    }).finally(() => {
      if (active) setSessionReady(true);
    });
    return () => { active = false; };
  }, []);

  const handleAuthenticated = useCallback(async (auth: MobileSessionResponse) => {
    const nextSession: MobileSession = {
      token: auth.token,
      expiresAt: auth.expiresAt,
      user: auth.user,
    };
    await writeSession(nextSession);
    setSession(nextSession);
    setScreen('home');
    setAccountNotice(`Welcome, ${auth.user.displayName}.`);
    setStats(null);
    void getProfile(auth.token).then((profile) => setStats(profile.stats)).catch(() => {
      setAccountNotice('Signed in. Operator statistics could not be refreshed.');
    });
  }, []);

  const handleSignOut = useCallback(async () => {
    if (!session) return;
    let revokeError: unknown;
    try {
      await logout(session.token);
    } catch (error) {
      revokeError = error;
    }

    await deleteSession();
    setSession(null);
    setStats(null);
    setScreen('home');
    setAccountNotice(revokeError
      ? 'Signed out on this device, but the server could not revoke the session. It expires automatically.'
      : 'Signed out.');
  }, [session]);

  const showRecords = useCallback(async () => {
    setScreen('records');
    setLoadingRecords(true);
    setRecordsError('');
    try {
      setRecords(await getLeaderboard(session?.token));
    } catch (error) {
      setRecordsError(error instanceof Error ? error.message : 'Unable to load records.');
    } finally {
      setLoadingRecords(false);
    }
  }, [session?.token]);

  const handleGameFinish = useCallback((gameResult: GameResult) => {
    setResult(gameResult);
    setScreen('home');
    if (!session) {
      setSaveNotice('Guest run — sign in to save this result.');
      return;
    }

    setSaveNotice('Saving mission result…');
    void saveGameResult(session.token, gameResult).then(() => {
      setSaveNotice('Mission result saved to your operator profile.');
      void getProfile(session.token).then((profile) => setStats(profile.stats)).catch(() => {
        setAccountNotice('Run saved, but operator statistics could not be refreshed.');
      });
    }).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) {
        setSession(null);
        setStats(null);
        void deleteSession().catch(() => {
          setAccountNotice('Session expired. Clear the saved device session before signing in again.');
        });
        setSaveNotice('Session expired. This run could not be saved; sign in again.');
        return;
      }
      setSaveNotice(`Run not saved: ${error instanceof Error ? error.message : 'The account service is unavailable.'}`);
    });
  }, [session]);

  if (screen === 'game') {
    return (
      <>
        <StatusBar hidden />
        <GameScreen
          onExit={() => setScreen('home')}
          onFinish={handleGameFinish}
        />
      </>
    );
  }

  if (screen === 'account') {
    return (
      <>
        <StatusBar style="light" />
        <AccountScreen
          onCancel={() => setScreen('home')}
          onAuthenticated={handleAuthenticated}
          session={session}
          stats={stats}
          onSignOut={handleSignOut}
        />
      </>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.content} bounces={false}>
        <View style={styles.topline}>
          <View style={styles.statusDot} />
          <Text style={styles.eyebrow}>MOBILE OPERATIONS // 01</Text>
          <Pressable accessibilityRole="button" onPress={() => setScreen('account')}>
            <Text style={styles.status}>{session?.user.displayName.toUpperCase() ?? 'GUEST // SIGN IN'}</Text>
          </Pressable>
        </View>

        <View style={styles.hero}>
          <Text style={styles.overline}>TACTICAL RESPONSE UNIT</Text>
          <Text style={styles.title}>OPERATION</Text>
          <Text style={styles.titleAccent}>BLACKOUT</Text>
          <Text style={styles.subtitle}>NO BACKUP. NO SECOND CHANCES.</Text>
          <View style={styles.divider} />
          <Text style={styles.description}>
            Deploy into a hostile urban zone. Fight through five escalating waves and get out alive.
          </Text>
        </View>

        <View style={styles.missionCard}>
          <View style={styles.missionHeader}>
            <Text style={styles.cardEyebrow}>CURRENT OPERATION</Text>
            <Text style={styles.missionTag}>PVE // SOLO</Text>
          </View>
          <Text style={styles.missionTitle}>URBAN ASSAULT</Text>
          <Text style={styles.missionDetail}>5 WAVES  ·  4 WEAPONS  ·  1 OPERATOR</Text>
          <Pressable
            accessibilityRole="button"
            style={({ pressed }) => [styles.deployButton, pressed && styles.pressed]}
            onPress={() => setScreen('game')}
          >
            <Text style={styles.deployLabel}>DEPLOY</Text>
            <Text style={styles.deployArrow}>›</Text>
          </Pressable>
        </View>

        <View style={styles.actionRow}>
          <Pressable
            accessibilityRole="button"
            style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]}
            onPress={() => void showRecords()}
          >
            <Text style={styles.secondaryIcon}>≡</Text>
            <Text style={styles.secondaryLabel}>FIELD RECORDS</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]}
            onPress={() => setScreen('account')}
          >
            <Text style={styles.secondaryIcon}>◎</Text>
            <Text style={styles.secondaryLabel}>{session ? 'OPERATOR PROFILE' : 'SIGN IN / REGISTER'}</Text>
            <Text style={styles.comingSoon}>{sessionReady ? (session ? 'VIEW STATS · SIGN OUT' : 'SAVE YOUR RECORDS') : 'CHECKING SESSION…'}</Text>
          </Pressable>
        </View>

        {accountNotice ? <Text style={styles.notice}>{accountNotice}</Text> : null}

        {result && (
          <View style={styles.resultCard}>
            <Text style={styles.cardEyebrow}>LAST DEPLOYMENT // {result.outcome.toUpperCase()}</Text>
            <View style={styles.resultStats}>
              <Stat value={String(result.score)} label="SCORE" />
              <Stat value={String(result.kills)} label="ELIMINATIONS" />
              <Stat value={`${result.wave}/5`} label="WAVE" />
            </View>
            <Text style={styles.guestNote}>{saveNotice}</Text>
          </View>
        )}

        <View style={styles.footer}>
          <Text style={styles.footerText}>OPERATION BLACKOUT</Text>
          <Text style={styles.footerText}>EXPO MOBILE // iOS + ANDROID</Text>
        </View>
      </ScrollView>

      {screen === 'records' && (
        <View style={styles.modalScrim}>
          <View style={styles.recordsPanel}>
            <View style={styles.panelHeader}>
              <View>
                <Text style={styles.cardEyebrow}>OPERATOR DATABASE</Text>
                <Text style={styles.panelTitle}>FIELD RECORDS</Text>
              </View>
              <Pressable accessibilityRole="button" onPress={() => setScreen('home')} hitSlop={12}>
                <Text style={styles.closeButton}>×</Text>
              </Pressable>
            </View>
            {loadingRecords ? (
              <ActivityIndicator color={colors.accent} style={styles.loader} />
            ) : recordsError ? (
              <Text style={styles.recordsMessage}>{recordsError}</Text>
            ) : records.length === 0 ? (
              <Text style={styles.recordsMessage}>No operator records yet. Be the first to deploy.</Text>
            ) : (
              records.map((entry, index) => (
                <View key={entry.id} style={styles.recordRow}>
                  <Text style={styles.recordRank}>{String(index + 1).padStart(2, '0')}</Text>
                  <View style={styles.recordIdentity}>
                    <Text style={styles.recordName}>{entry.displayName.toUpperCase()}</Text>
                    <Text style={styles.recordMeta}>{entry.kills} ELIMS  ·  WAVE {entry.wave}</Text>
                  </View>
                  <Text style={styles.recordScore}>{entry.score.toLocaleString()}</Text>
                </View>
              ))
            )}
            <Text style={styles.guestNote}>LEADERBOARD CONNECTION IS READ-ONLY</Text>
          </View>
        </View>
      )}
    </SafeAreaView>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.background },
  content: { flexGrow: 1, paddingHorizontal: 22, paddingBottom: 28 },
  topline: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  statusDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.green, marginRight: 9 },
  eyebrow: { color: colors.muted, fontSize: 10, fontWeight: '700', letterSpacing: 2, flex: 1 },
  status: { color: colors.green, fontSize: 9, fontWeight: '800', letterSpacing: 1.5 },
  hero: { paddingTop: 32, paddingBottom: 24 },
  overline: { color: colors.accent, fontSize: 9, fontWeight: '800', letterSpacing: 2.8, marginBottom: 10 },
  title: { color: colors.text, fontSize: 34, fontWeight: '900', letterSpacing: 4, lineHeight: 37 },
  titleAccent: { color: colors.accent, fontSize: 40, fontWeight: '900', letterSpacing: 3, lineHeight: 44 },
  subtitle: { color: colors.muted, fontSize: 9, fontWeight: '700', letterSpacing: 2, marginTop: 14 },
  divider: { height: 2, width: 48, backgroundColor: colors.accent, marginTop: 18, marginBottom: 13 },
  description: { color: colors.secondaryText, fontSize: 13, lineHeight: 20, maxWidth: 350 },
  missionCard: {
    padding: 18,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    borderLeftWidth: 3,
    borderLeftColor: colors.accent,
  },
  missionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cardEyebrow: { color: colors.muted, fontSize: 9, fontWeight: '800', letterSpacing: 1.7 },
  missionTag: { color: colors.green, fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  missionTitle: { color: colors.text, fontSize: 20, fontWeight: '900', letterSpacing: 1.5, marginTop: 18 },
  missionDetail: { color: colors.muted, fontSize: 9, fontWeight: '700', letterSpacing: 1.1, marginTop: 6 },
  deployButton: {
    minHeight: 54,
    backgroundColor: colors.accent,
    marginTop: 20,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  deployLabel: { color: colors.ink, fontSize: 14, fontWeight: '900', letterSpacing: 4 },
  deployArrow: { color: colors.ink, fontSize: 28, fontWeight: '400', marginTop: -4 },
  actionRow: { flexDirection: 'row', gap: 10, marginTop: 10 },
  secondaryButton: {
    flex: 1,
    minHeight: 60,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    paddingHorizontal: 12,
    justifyContent: 'center',
  },
  secondaryIcon: { color: colors.accent, fontSize: 18, fontWeight: '700', marginBottom: 3 },
  secondaryLabel: { color: colors.text, fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  disabledButton: { opacity: 0.62 },
  comingSoon: { color: colors.muted, fontSize: 7, letterSpacing: 1, marginTop: 4 },
  notice: { color: colors.secondaryText, fontSize: 10, lineHeight: 15, marginTop: 10 },
  resultCard: { marginTop: 12, padding: 15, backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.line },
  resultStats: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 15 },
  stat: { minWidth: 75 },
  statValue: { color: colors.text, fontSize: 21, fontWeight: '900' },
  statLabel: { color: colors.muted, fontSize: 8, fontWeight: '700', letterSpacing: 1, marginTop: 3 },
  guestNote: { color: colors.muted, fontSize: 8, fontWeight: '700', letterSpacing: 0.8, marginTop: 12 },
  footer: { marginTop: 'auto', paddingTop: 24, flexDirection: 'row', justifyContent: 'space-between' },
  footerText: { color: colors.muted, fontSize: 7, fontWeight: '700', letterSpacing: 1 },
  modalScrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.78)',
    justifyContent: 'center',
    padding: 20,
  },
  recordsPanel: { backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.line, padding: 20 },
  panelHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 },
  panelTitle: { color: colors.text, fontSize: 20, fontWeight: '900', letterSpacing: 1.5, marginTop: 6 },
  closeButton: { color: colors.muted, fontSize: 30, lineHeight: 32 },
  loader: { padding: 30 },
  recordsMessage: { color: colors.secondaryText, fontSize: 13, lineHeight: 20, paddingVertical: 20 },
  recordRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 11, borderTopWidth: 1, borderColor: colors.line },
  recordRank: { color: colors.accent, width: 34, fontSize: 11, fontWeight: '900' },
  recordIdentity: { flex: 1 },
  recordName: { color: colors.text, fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  recordMeta: { color: colors.muted, fontSize: 8, marginTop: 4 },
  recordScore: { color: colors.green, fontSize: 13, fontWeight: '900' },
  pressed: { opacity: 0.78, transform: [{ scale: 0.99 }] },
});
