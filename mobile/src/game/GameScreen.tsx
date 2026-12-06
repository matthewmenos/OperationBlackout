import { GLView, type GLViewProps } from 'expo-gl';
import * as ScreenOrientation from 'expo-screen-orientation';
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  Animated,
  BackHandler,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type PanResponderGestureState,
} from 'react-native';
import { colors } from '../theme';
import { MobileGame, type GameResult, type GameSnapshot } from './MobileGame';

type ExpoGLContext = Parameters<NonNullable<GLViewProps['onContextCreate']>>[0];

interface GameScreenProps {
  onExit(): void;
  onFinish(result: GameResult): void;
}

const INITIAL_SNAPSHOT: GameSnapshot = {
  health: 100,
  armor: 50,
  score: 0,
  kills: 0,
  wave: 1,
  hostiles: 4,
  intelRecovered: 0,
  objective: 'CLEAR HOSTILES',
  weapon: 'M4 CARBINE',
  ammo: 30,
  reserve: 120,
  reloading: false,
};

export function GameScreen({ onExit, onFinish }: GameScreenProps) {
  const [snapshot, setSnapshot] = useState(INITIAL_SNAPSHOT);
  const [paused, setPaused] = useState(false);
  const engineRef = useRef<MobileGame | null>(null);
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  useEffect(() => {
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE)
      .catch((error: unknown) => console.warn('Unable to lock landscape orientation:', error));

    return () => {
      engineRef.current?.dispose();
      engineRef.current = null;
      void ScreenOrientation.unlockAsync()
        .catch((error: unknown) => console.warn('Unable to restore screen orientation:', error));
    };
  }, []);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setPausedState(!paused);
      return true;
    });
    return () => subscription.remove();
  }, [paused]);

  const handleContextCreate = (context: ExpoGLContext) => {
    engineRef.current?.dispose();
    const engine = new MobileGame(context as ConstructorParameters<typeof MobileGame>[0], {
      onSnapshot: setSnapshot,
      onFinish: (result) => onFinishRef.current(result),
    });
    engineRef.current = engine;
    engine.start();
  };

  const setPausedState = (nextPaused: boolean) => {
    setPaused(nextPaused);
    engineRef.current?.setPaused(nextPaused);
  };

  return (
    <View style={styles.container}>
      <GLView
        style={StyleSheet.absoluteFill}
        onContextCreate={handleContextCreate}
        onLayout={({ nativeEvent }) => {
          engineRef.current?.resize(nativeEvent.layout.width, nativeEvent.layout.height);
        }}
      />
      <View style={styles.hud} pointerEvents="box-none">
        <View style={styles.topLeft}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Pause mission"
            style={styles.pauseButton}
            onPress={() => setPausedState(true)}
          >
            <Text style={styles.pauseIcon}>Ⅱ</Text>
          </Pressable>
          <View>
            <Text style={styles.hudLabel}>OPERATION BLACKOUT</Text>
            <Text style={styles.hudSub}>URBAN ASSAULT // SOLO</Text>
          </View>
        </View>
        <View style={styles.objective}>
          <Text style={styles.hudLabel}>
            DISTRICT {snapshot.wave} / 5 · INTEL {snapshot.intelRecovered} / 5
          </Text>
          <Text style={styles.objectiveText}>
            {snapshot.objective === 'CLEAR HOSTILES'
              ? `${snapshot.objective} · ${snapshot.hostiles} REMAINING`
              : snapshot.objective}
          </Text>
        </View>
        <View style={styles.topRight}>
          <HudStat label="SCORE" value={snapshot.score.toLocaleString()} />
          <HudStat label="ELIMS" value={String(snapshot.kills)} />
        </View>

        <View style={styles.healthPanel}>
          <HealthBar label="HEALTH" value={snapshot.health} color={colors.danger} />
          <HealthBar label="ARMOR" value={snapshot.armor} color={colors.blue} />
        </View>
        <View style={styles.weaponPanel}>
          <Text style={styles.weaponName}>{snapshot.weapon}</Text>
          <Text style={styles.ammo}>
            {snapshot.ammo}<Text style={styles.reserve}> / {snapshot.reserve}</Text>
          </Text>
          {snapshot.reloading && <Text style={styles.reloadStatus}>RELOADING</Text>}
        </View>
        <View style={styles.reticle} pointerEvents="none">
          <View style={styles.reticleTop} />
          <View style={styles.reticleBottom} />
          <View style={styles.reticleLeft} />
          <View style={styles.reticleRight} />
          <View style={styles.reticleDot} />
        </View>
      </View>

      <TouchControls engine={engineRef} />

      {paused && (
        <View style={styles.pauseOverlay}>
          <Text style={styles.pauseTitle}>MISSION PAUSED</Text>
          <Text style={styles.pauseSubtitle}>// TAKE A BREATH, OPERATOR //</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.resumeButton}
            onPress={() => setPausedState(false)}
          >
            <Text style={styles.resumeLabel}>RESUME MISSION</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={onExit} style={styles.abortButton}>
            <Text style={styles.abortLabel}>ABORT TO BASE</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

function HudStat({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.hudStat}>
      <Text style={styles.hudLabel}>{label}</Text>
      <Text style={styles.hudValue}>{value}</Text>
    </View>
  );
}

function HealthBar({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <View style={styles.healthRow}>
      <View style={styles.healthLabelRow}>
        <Text style={styles.hudLabel}>{label}</Text>
        <Text style={[styles.healthValue, { color }]}>{value}</Text>
      </View>
      <View style={styles.healthTrack}>
        <View style={[styles.healthFill, { width: `${value}%`, backgroundColor: color }]} />
      </View>
    </View>
  );
}

interface TouchControlsProps {
  engine: MutableRefObject<MobileGame | null>;
}

function TouchControls({ engine }: TouchControlsProps) {
  const [sprinting, setSprinting] = useState(false);
  const sprintingRef = useRef(false);
  const stickPosition = useRef(new Animated.ValueXY()).current;
  const stickOrigin = useRef({ x: 0, y: 0 });
  const previousLook = useRef({ x: 0, y: 0 });
  const radius = 37;

  const updateJoystick = (event: GestureResponderEvent) => {
    const x = event.nativeEvent.locationX - stickOrigin.current.x;
    const y = event.nativeEvent.locationY - stickOrigin.current.y;
    const distance = Math.hypot(x, y);
    const scale = distance > radius ? radius / distance : 1;
    const offset = { x: x * scale, y: y * scale };
    stickPosition.setValue(offset);
    const moveX = offset.x / radius;
    const moveY = -offset.y / radius;
    engine.current?.setMovement(moveX, moveY);
    const magnitude = Math.hypot(moveX, moveY);
    const sprintingNow = magnitude > 0.88;
    if (sprintingRef.current !== sprintingNow) {
      sprintingRef.current = sprintingNow;
      setSprinting(sprintingNow);
    }
    engine.current?.setSprinting(sprintingNow);
  };

  const joystickResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event) => {
      stickOrigin.current = {
        x: event.nativeEvent.locationX,
        y: event.nativeEvent.locationY,
      };
      stickPosition.setValue({ x: 0, y: 0 });
    },
    onPanResponderMove: updateJoystick,
    onPanResponderRelease: () => {
      stickPosition.setValue({ x: 0, y: 0 });
      if (sprintingRef.current) setSprinting(false);
      sprintingRef.current = false;
      engine.current?.setMovement(0, 0);
      engine.current?.setSprinting(false);
    },
    onPanResponderTerminate: () => {
      stickPosition.setValue({ x: 0, y: 0 });
      if (sprintingRef.current) setSprinting(false);
      sprintingRef.current = false;
      engine.current?.setMovement(0, 0);
      engine.current?.setSprinting(false);
    },
  }), []);

  const lookResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      previousLook.current = { x: 0, y: 0 };
    },
    onPanResponderMove: (_event, gesture: PanResponderGestureState) => {
      const deltaX = gesture.dx - previousLook.current.x;
      const deltaY = gesture.dy - previousLook.current.y;
      engine.current?.look(deltaX, deltaY);
      previousLook.current = { x: gesture.dx, y: gesture.dy };
    },
    onPanResponderTerminationRequest: () => false,
  }), []);

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <View {...lookResponder.panHandlers} style={styles.lookZone} />
      <View style={styles.controlsLayer} pointerEvents="box-none">
        <View
          {...joystickResponder.panHandlers}
          style={styles.joystick}
          accessibilityLabel="Movement joystick"
        >
          <View style={styles.joystickRing}>
            <Animated.View
              style={[
                styles.joystickKnob,
                { transform: [{ translateX: stickPosition.x }, { translateY: stickPosition.y }] },
              ]}
            />
          </View>
          <Text style={styles.controlHint}>{sprinting ? 'SPRINT' : 'MOVE'}</Text>
        </View>

        <View style={styles.weaponSelector}>
          {['M4', 'M9', '12G', 'AWP'].map((name, index) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityLabel={`Select ${name}`}
              style={styles.weaponSelectButton}
              onPress={() => engine.current?.selectWeapon(index)}
            >
              <Text style={styles.weaponSelectLabel}>{name}</Text>
            </Pressable>
          ))}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Jump"
          style={[styles.actionButton, styles.jumpButton]}
          onPress={() => engine.current?.jump()}
        >
          <Text style={styles.actionLabel}>JUMP</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Aim down sights"
          style={[styles.actionButton, styles.aimButton]}
          onPressIn={() => engine.current?.setAiming(true)}
          onPressOut={() => engine.current?.setAiming(false)}
        >
          <Text style={styles.actionLabel}>AIM</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reload"
          style={[styles.actionButton, styles.reloadButton]}
          onPress={() => engine.current?.reload()}
        >
          <Text style={styles.actionLabel}>RELOAD</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Fire weapon"
          style={[styles.actionButton, styles.fireButton]}
          onPressIn={() => engine.current?.setFiring(true)}
          onPressOut={() => engine.current?.setFiring(false)}
        >
          <Text style={styles.fireLabel}>FIRE</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#9db9ca' },
  hud: { ...StyleSheet.absoluteFill, zIndex: 2 },
  topLeft: { position: 'absolute', top: 14, left: 18, flexDirection: 'row', alignItems: 'center', gap: 9 },
  pauseButton: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(9,15,22,0.82)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
  },
  pauseIcon: { color: colors.text, fontSize: 16, fontWeight: '900' },
  hudLabel: { color: '#f0f3f5', fontSize: 9, fontWeight: '900', letterSpacing: 1.4, textShadowColor: '#000', textShadowRadius: 4 },
  hudSub: { color: '#d3d9dc', fontSize: 7, fontWeight: '700', letterSpacing: 1, marginTop: 4, textShadowColor: '#000', textShadowRadius: 4 },
  objective: {
    position: 'absolute',
    top: 12,
    left: '50%',
    minWidth: 152,
    alignItems: 'center',
    paddingVertical: 7,
    paddingHorizontal: 12,
    backgroundColor: 'rgba(9,15,22,0.68)',
    transform: [{ translateX: -76 }],
  },
  objectiveText: { color: colors.accent, fontSize: 8, fontWeight: '800', letterSpacing: 0.8, marginTop: 4 },
  topRight: { position: 'absolute', top: 14, right: 18, flexDirection: 'row', gap: 19 },
  hudStat: { alignItems: 'flex-end' },
  hudValue: { color: colors.text, fontSize: 16, fontWeight: '900', marginTop: 2, textShadowColor: '#000', textShadowRadius: 4 },
  healthPanel: { position: 'absolute', left: 18, bottom: 14, width: 142, gap: 7 },
  healthRow: { gap: 3 },
  healthLabelRow: { flexDirection: 'row', justifyContent: 'space-between' },
  healthValue: { fontSize: 10, fontWeight: '900', textShadowColor: '#000', textShadowRadius: 4 },
  healthTrack: { height: 5, backgroundColor: 'rgba(0,0,0,0.58)', overflow: 'hidden' },
  healthFill: { height: '100%' },
  weaponPanel: { position: 'absolute', right: 18, bottom: 13, alignItems: 'flex-end' },
  weaponName: { color: '#f0f3f5', fontSize: 9, fontWeight: '900', letterSpacing: 1.2, textShadowColor: '#000', textShadowRadius: 4 },
  ammo: { color: '#fff', fontSize: 26, fontWeight: '900', lineHeight: 29, textShadowColor: '#000', textShadowRadius: 5 },
  reserve: { color: '#d1d6d9', fontSize: 15 },
  reloadStatus: { color: colors.accent, fontSize: 8, fontWeight: '900', letterSpacing: 1.5 },
  reticle: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    width: 22,
    height: 22,
    marginLeft: -11,
    marginTop: -11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reticleTop: { position: 'absolute', width: 2, height: 5, top: 0, backgroundColor: '#70ffd0' },
  reticleBottom: { position: 'absolute', width: 2, height: 5, bottom: 0, backgroundColor: '#70ffd0' },
  reticleLeft: { position: 'absolute', width: 5, height: 2, left: 0, backgroundColor: '#70ffd0' },
  reticleRight: { position: 'absolute', width: 5, height: 2, right: 0, backgroundColor: '#70ffd0' },
  reticleDot: { width: 2, height: 2, borderRadius: 1, backgroundColor: '#fff' },
  lookZone: { position: 'absolute', top: 0, left: '35%', right: 0, bottom: 0, zIndex: 1 },
  controlsLayer: { ...StyleSheet.absoluteFill, zIndex: 3 },
  joystick: { position: 'absolute', left: 16, bottom: 24, width: 116, height: 116, alignItems: 'center', justifyContent: 'center' },
  joystickRing: {
    width: 96,
    height: 96,
    borderRadius: 48,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.38)',
    backgroundColor: 'rgba(9,15,22,0.25)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  joystickKnob: { position: 'absolute', width: 43, height: 43, borderRadius: 22, backgroundColor: 'rgba(225,234,238,0.5)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.62)' },
  controlHint: { position: 'absolute', bottom: -3, color: '#fff', fontSize: 8, fontWeight: '900', letterSpacing: 1, textShadowColor: '#000', textShadowRadius: 4 },
  weaponSelector: { position: 'absolute', left: 142, bottom: 17, flexDirection: 'row', gap: 4 },
  weaponSelectButton: { width: 35, height: 27, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(9,15,22,0.62)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.28)' },
  weaponSelectLabel: { color: '#fff', fontSize: 8, fontWeight: '800' },
  actionButton: { position: 'absolute', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.55)', backgroundColor: 'rgba(9,15,22,0.5)', borderRadius: 40 },
  actionLabel: { color: '#fff', fontSize: 8, fontWeight: '900', letterSpacing: 0.6 },
  jumpButton: { right: 28, top: 58, width: 49, height: 49 },
  aimButton: { right: 128, bottom: 30, width: 49, height: 49 },
  reloadButton: { right: 99, bottom: 105, width: 43, height: 43 },
  fireButton: { right: 22, bottom: 28, width: 76, height: 76, borderWidth: 2, backgroundColor: 'rgba(255,122,26,0.56)' },
  fireLabel: { color: '#fff', fontSize: 12, fontWeight: '900', letterSpacing: 1 },
  pauseOverlay: { ...StyleSheet.absoluteFill, zIndex: 5, backgroundColor: 'rgba(5,9,13,0.84)', alignItems: 'center', justifyContent: 'center' },
  pauseTitle: { color: colors.text, fontSize: 27, fontWeight: '900', letterSpacing: 3 },
  pauseSubtitle: { color: colors.accent, fontSize: 9, fontWeight: '800', letterSpacing: 2, marginTop: 7, marginBottom: 22 },
  resumeButton: { width: 220, height: 48, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  resumeLabel: { color: colors.ink, fontSize: 12, fontWeight: '900', letterSpacing: 2 },
  abortButton: { padding: 14, marginTop: 7 },
  abortLabel: { color: colors.secondaryText, fontSize: 9, fontWeight: '800', letterSpacing: 1.4 },
});
