import { useIdTokenAuthRequest } from 'expo-auth-session/providers/google';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  getAuthProviders,
  loginWithEmail,
  loginWithGoogle,
  registerWithEmail,
  type CareerStats,
  type MobileSessionResponse,
} from '../services/api';
import { colors } from '../theme';
import type { MobileSession } from '../services/session';

WebBrowser.maybeCompleteAuthSession();

interface AccountScreenProps {
  onCancel(): void;
  onAuthenticated(session: MobileSession): Promise<void>;
  session: MobileSession | null;
  stats: CareerStats | null;
  onSignOut(): Promise<void>;
}

const configuredIosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim();
const configuredAndroidClientId = process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID?.trim();
const configuredWebClientId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim();
const iosClientId = configuredIosClientId || 'google-ios-not-configured';
const androidClientId = configuredAndroidClientId || 'google-android-not-configured';
const webClientId = configuredWebClientId || 'google-web-not-configured';
export function AccountScreen({ onCancel, onAuthenticated, session, stats, onSignOut }: AccountScreenProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [googleAvailable, setGoogleAvailable] = useState(false);
  const [googlePlatformAvailable, setGooglePlatformAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageIsError, setMessageIsError] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [request, response, promptGoogle] = useIdTokenAuthRequest({
    iosClientId,
    androidClientId,
    webClientId,
    scopes: ['openid', 'email', 'profile'],
  });

  useEffect(() => {
    let active = true;
    void getAuthProviders().then((providers) => {
      if (active) {
        setGoogleAvailable(providers.mobileGoogle);
        setGooglePlatformAvailable(Platform.OS === 'ios'
          ? providers.mobileGoogleIos && Boolean(configuredIosClientId)
          : Platform.OS === 'android'
            ? providers.mobileGoogleAndroid && Boolean(configuredAndroidClientId)
            : providers.google && Boolean(configuredWebClientId));
      }
    }).catch((error: unknown) => {
      if (active) {
        setMessage(error instanceof Error ? error.message : 'Could not load sign-in providers.');
        setMessageIsError(true);
      }
    });
    return () => { active = false; };
  }, []);

  const completeSignIn = useCallback(async (auth: MobileSessionResponse) => {
    setBusy(true);
    setMessage('Securing your operator session…');
    setMessageIsError(false);
    try {
      await onAuthenticated(auth);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to save your secure session.');
      setMessageIsError(true);
      setBusy(false);
    }
  }, [onAuthenticated]);

  useEffect(() => {
    if (!response) return;
    if (response.type === 'error') {
      setBusy(false);
      setMessage(response.error?.message ?? 'Google sign-in could not be completed.');
      setMessageIsError(true);
      return;
    }
    if (response.type !== 'success') {
      if (response.type === 'dismiss' || response.type === 'cancel') setBusy(false);
      return;
    }

    const idToken = response.params.id_token ?? response.authentication?.idToken;
    if (!idToken) {
      setBusy(false);
      setMessage('Google did not return an ID token. Check the OAuth client configuration.');
      setMessageIsError(true);
      return;
    }

    void loginWithGoogle(idToken).then(completeSignIn).catch((error: unknown) => {
      setBusy(false);
      setMessage(error instanceof Error ? error.message : 'Google sign-in failed.');
      setMessageIsError(true);
    });
  }, [response, completeSignIn]);

  if (session) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.profileContent}>
          <Pressable accessibilityRole="button" onPress={onCancel} style={styles.backButton}>
            <Text style={styles.backLabel}>‹  BASE</Text>
          </Pressable>
          <View style={styles.heading}>
            <Text style={styles.eyebrow}>AUTHENTICATED OPERATOR</Text>
            <Text style={styles.title}>{session.user.displayName.toUpperCase()}</Text>
            <Text style={styles.description}>{session.user.email ?? 'Google account'}</Text>
          </View>
          <View style={styles.statsGrid}>
            <ProfileStat label="MISSIONS" value={String(stats?.gamesPlayed ?? 0)} />
            <ProfileStat label="ELIMINATIONS" value={String(stats?.totalKills ?? 0)} />
            <ProfileStat label="BEST SCORE" value={(stats?.bestScore ?? 0).toLocaleString()} />
            <ProfileStat label="VICTORIES" value={String(stats?.wins ?? 0)} />
          </View>
          {message ? (
            <Text style={[styles.message, messageIsError && styles.errorMessage]} accessibilityRole="alert">
              {message}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={signingOut}
            style={({ pressed }) => [styles.googleButton, pressed && styles.pressed, signingOut && styles.disabled]}
            onPress={() => {
              setSigningOut(true);
              void onSignOut().catch((error: unknown) => {
                setMessage(error instanceof Error ? error.message : 'Unable to clear this device session.');
                setMessageIsError(true);
              }).finally(() => setSigningOut(false));
            }}
          >
            {signingOut ? <ActivityIndicator color={colors.text} /> : <Text style={styles.googleLabel}>SIGN OUT</Text>}
          </Pressable>
          <Text style={styles.footer}>SESSION EXPIRES {new Date(session.expiresAt).toLocaleDateString()}</Text>
        </View>
      </SafeAreaView>
    );
  }

  const submitCredentials = async () => {
    const normalizedEmail = email.trim();
    if (!normalizedEmail || !password) {
      setMessage('Enter your email and password.');
      setMessageIsError(true);
      return;
    }
    if (mode === 'register' && password.length < 12) {
      setMessage('Use a password with at least 12 characters.');
      setMessageIsError(true);
      return;
    }

    setBusy(true);
    setMessage(mode === 'register' ? 'Creating operator profile…' : 'Authenticating…');
    setMessageIsError(false);
    try {
      const auth = mode === 'register'
        ? await registerWithEmail(normalizedEmail, password)
        : await loginWithEmail(normalizedEmail, password);
      await completeSignIn(auth);
    } catch (error) {
      setBusy(false);
      setMessage(error instanceof ApiError || error instanceof Error
        ? error.message
        : 'Unable to sign in right now.');
      setMessageIsError(true);
    }
  };

  const startGoogleSignIn = async () => {
    if (!request || busy) return;
    setBusy(true);
    setMessage('Opening Google sign-in…');
    setMessageIsError(false);
    try {
      const result = await promptGoogle();
      if (result.type !== 'success') setBusy(false);
    } catch (error) {
      setBusy(false);
      setMessage(error instanceof Error ? error.message : 'Unable to open Google sign-in.');
      setMessageIsError(true);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <KeyboardAvoidingView
        style={styles.keyboard}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Pressable accessibilityRole="button" onPress={onCancel} style={styles.backButton}>
            <Text style={styles.backLabel}>‹  BASE</Text>
          </Pressable>

          <View style={styles.heading}>
            <Text style={styles.eyebrow}>OPERATOR IDENTIFICATION</Text>
            <Text style={styles.title}>{mode === 'login' ? 'SIGN IN' : 'NEW OPERATOR'}</Text>
            <Text style={styles.description}>
              {mode === 'login'
                ? 'Access your profile and save mission records.'
                : 'Create an account to save your campaign records.'}
            </Text>
          </View>

          <View style={styles.form}>
            <Text style={styles.label}>EMAIL ADDRESS</Text>
            <TextInput
              accessibilityLabel="Email address"
              style={styles.input}
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="emailAddress"
              editable={!busy}
              placeholder="operator@example.com"
              placeholderTextColor={colors.muted}
              returnKeyType="next"
            />
            <Text style={styles.label}>PASSWORD</Text>
            <TextInput
              accessibilityLabel="Password"
              style={styles.input}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              autoCapitalize="none"
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              textContentType={mode === 'register' ? 'newPassword' : 'password'}
              editable={!busy}
              placeholder={mode === 'register' ? '12 characters minimum' : 'Your password'}
              placeholderTextColor={colors.muted}
              returnKeyType="done"
              onSubmitEditing={() => void submitCredentials()}
            />

            {message ? (
              <Text style={[styles.message, messageIsError && styles.errorMessage]} accessibilityRole="alert">
                {message}
              </Text>
            ) : null}

            <Pressable
              accessibilityRole="button"
              disabled={busy}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed, busy && styles.disabled]}
              onPress={() => void submitCredentials()}
            >
              {busy ? <ActivityIndicator color={colors.ink} /> : (
                <Text style={styles.primaryLabel}>{mode === 'login' ? 'SIGN IN' : 'CREATE ACCOUNT'}</Text>
              )}
            </Pressable>

            {googleAvailable && !googlePlatformAvailable ? (
              <Text style={styles.setupMessage}>
                Google sign-in is not configured for this platform build. Email sign-in is still available.
              </Text>
            ) : null}

            {googleAvailable && googlePlatformAvailable && (
              <Pressable
                accessibilityRole="button"
                disabled={!request || busy}
                style={({ pressed }) => [styles.googleButton, pressed && styles.pressed, (!request || busy) && styles.disabled]}
                onPress={() => void startGoogleSignIn()}
              >
                <Text style={styles.googleLabel}>CONTINUE WITH GOOGLE</Text>
              </Pressable>
            )}

            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                setMode(mode === 'login' ? 'register' : 'login');
                setMessage('');
                setMessageIsError(false);
              }}
              style={styles.switchMode}
            >
              <Text style={styles.switchLabel}>
                {mode === 'login' ? 'NEW OPERATOR? ' : 'ALREADY REGISTERED? '}
                <Text style={styles.switchAccent}>{mode === 'login' ? 'CREATE ACCOUNT' : 'SIGN IN'}</Text>
              </Text>
            </Pressable>
          </View>
          <Text style={styles.footer}>SESSION TOKENS ARE STORED IN DEVICE SECURE STORAGE</Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.background },
  keyboard: { flex: 1 },
  content: { flexGrow: 1, paddingHorizontal: 24, paddingBottom: 24, maxWidth: 520, width: '100%', alignSelf: 'center' },
  profileContent: { flex: 1, paddingHorizontal: 24, paddingBottom: 24, maxWidth: 520, width: '100%', alignSelf: 'center' },
  backButton: { paddingVertical: 18, alignSelf: 'flex-start' },
  backLabel: { color: colors.accent, fontSize: 11, fontWeight: '900', letterSpacing: 1.5 },
  heading: { paddingTop: 16, paddingBottom: 26 },
  eyebrow: { color: colors.accent, fontSize: 9, fontWeight: '900', letterSpacing: 2 },
  title: { color: colors.text, fontSize: 30, fontWeight: '900', letterSpacing: 2.5, marginTop: 9 },
  description: { color: colors.secondaryText, fontSize: 13, lineHeight: 20, marginTop: 8 },
  form: { gap: 9 },
  label: { color: colors.muted, fontSize: 9, fontWeight: '900', letterSpacing: 1.5, marginTop: 8 },
  input: {
    minHeight: 50,
    paddingHorizontal: 13,
    color: colors.text,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    fontSize: 14,
  },
  message: { color: colors.green, fontSize: 11, lineHeight: 17, marginTop: 6 },
  errorMessage: { color: colors.danger },
  setupMessage: { color: colors.muted, fontSize: 9, lineHeight: 14, marginTop: 5 },
  primaryButton: { minHeight: 50, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center', marginTop: 12 },
  primaryLabel: { color: colors.ink, fontSize: 12, fontWeight: '900', letterSpacing: 2 },
  googleButton: { minHeight: 48, borderWidth: 1, borderColor: colors.line, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.panel },
  googleLabel: { color: colors.text, fontSize: 10, fontWeight: '800', letterSpacing: 1.1 },
  switchMode: { alignItems: 'center', paddingVertical: 17 },
  switchLabel: { color: colors.muted, fontSize: 9, fontWeight: '800', letterSpacing: 0.9 },
  switchAccent: { color: colors.accent },
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 20 },
  profileStat: { width: '47%', minHeight: 78, backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.line, padding: 13, justifyContent: 'center' },
  profileStatValue: { color: colors.text, fontSize: 22, fontWeight: '900' },
  profileStatLabel: { color: colors.muted, fontSize: 8, fontWeight: '800', letterSpacing: 1, marginTop: 4 },
  footer: { color: colors.muted, fontSize: 8, fontWeight: '700', letterSpacing: 0.8, textAlign: 'center', marginTop: 'auto', paddingTop: 20 },
  pressed: { opacity: 0.76 },
  disabled: { opacity: 0.55 },
});

function ProfileStat({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.profileStat}>
      <Text style={styles.profileStatValue}>{value}</Text>
      <Text style={styles.profileStatLabel}>{label}</Text>
    </View>
  );
}
