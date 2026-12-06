import * as THREE from 'three';
import type { Vector3 } from 'three';
import Peer from 'peerjs';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createEffects, RainSystem } from './game/effects';
import { AdaptiveRenderQuality, createRenderer, resizeRenderer } from './game/rendering';

/* =========================================================================
   OPERATION BLACKOUT v2 — Tactical FPS
   - Live weather data (Open-Meteo) drives sky / fog / rain
   - Mini-map (radar) with enemies, pickups, FOV cone
   - Mobile touch controls + landscape lock prompt
   - Movement always relative to camera (W = forward where you look)
   - Hardened collision, pointer-lock recovery, audio resume
   ========================================================================= */

(() => {
'use strict';

// ============================================================
// DEVICE DETECTION
// ============================================================
type DeviceMap = {
  isMobile: boolean;
  hasTouch: boolean;
  checkOrient(): void;
  lockLandscape(): Promise<void>;
};

type CityVehicle = {
  root: THREE.Group;
  collider: THREE.Object3D;
  speed: number;
};

type CityPedestrian = {
  root: THREE.Group;
  leftLeg: THREE.Mesh;
  rightLeg: THREE.Mesh;
  leftArm: THREE.Mesh;
  rightArm: THREE.Mesh;
  waypoints: THREE.Vector3[];
  targetIndex: number;
  walkPhase: number;
};

type HumanPalette = {
  top: number;
  undershirt: number;
  trousers: number;
  skin: number;
  hair: number;
  shoe: number;
};

type HumanRig = Pick<CityPedestrian, 'leftLeg' | 'rightLeg' | 'leftArm' | 'rightArm'>;

function mergeMeshesByMaterial(root: THREE.Group, excluded: ReadonlySet<THREE.Mesh> = new Set()): void {
  const grouped = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const sourceMeshes = root.children.filter(
    (child): child is THREE.Mesh => child instanceof THREE.Mesh && !excluded.has(child),
  );

  for (const mesh of sourceMeshes) {
    if (Array.isArray(mesh.material)) throw new Error('Cannot merge a mesh with multiple materials.');
    mesh.updateMatrix();
    let geometry = mesh.geometry.clone();
    if (geometry.index) {
      const nonIndexedGeometry = geometry.toNonIndexed();
      geometry.dispose();
      geometry = nonIndexedGeometry;
    }
    geometry.applyMatrix4(mesh.matrix);
    const geometries = grouped.get(mesh.material) ?? [];
    geometries.push(geometry);
    grouped.set(mesh.material, geometries);
    root.remove(mesh);
    mesh.geometry.dispose();
  }

  for (const [material, geometries] of grouped) {
    const merged = mergeGeometries(geometries, false);
    geometries.forEach(geometry => geometry.dispose());
    if (!merged) throw new Error('Unable to merge character or vehicle geometry.');
    const mesh = new THREE.Mesh(merged, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    root.add(mesh);
  }
}

const Device: DeviceMap = {
  isMobile: /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
            (navigator.maxTouchPoints > 1 && window.innerWidth < 1024),
  hasTouch: 'ontouchstart' in window || navigator.maxTouchPoints > 0,
  checkOrient() {
    if (!this.isMobile) return;
    const portrait = window.innerHeight > window.innerWidth;
    const orientPrompt = document.getElementById('orientPrompt');
    if (orientPrompt) orientPrompt.classList.toggle('show', portrait && Game.state === 'playing');
  },
  async lockLandscape() {
    if (!this.isMobile) return;
    try {
      if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen().catch(() => {});
      }
      if (screen.orientation && screen.orientation.lock) {
        await screen.orientation.lock('landscape').catch(() => {});
      }
    } catch(e) { /* gracefully ignore */ }
  }
};

// ============================================================
// GLOBAL STATE
// ============================================================
type WeatherCondition = {
  temp: number | string;
  wind: number | string;
  condition: string;
  location: string;
  isNight: boolean;
  isRaining: boolean;
  rainIntensity: number;
  snow: boolean;
  lightning: boolean;
  fogLevel: number;
};

type GameState = {
  scene: THREE.Scene | null;
  camera: THREE.PerspectiveCamera | null;
  renderer: THREE.WebGLRenderer | null;
  renderQuality: number | null;
  renderDirty: boolean;
  clock: THREE.Clock;
  player: Player;
  avatar: PlayerAvatar | null;
  vehicles: CityVehicle[];
  drivingVehicle: CityVehicle | null;
  pedestrians: CityPedestrian[];
  enemies: Enemy[];
  pickups: Pickup[];
  particles: THREE.Object3D[];
  obstacles: THREE.Object3D[];
  rainSystem: RainSystem | null;
  worldBox: { min: number; max: number };
  state: 'menu' | 'playing' | 'paused' | 'gameover';
  wave: number;
  maxWave: number;
  score: number;
  kills: number;
  intelRecovered: number;
  enemiesPerWave: number[];
  enemiesAlive: number;
  enemiesSpawned: number;
  enemiesTargetCount: number;
  waveActive: boolean;
  audioCtx: AudioContext | null;
  audioMaster: THREE.Audio | null;
  weather: WeatherCondition | null;
  minimap: { canvas: HTMLCanvasElement | null; ctx: CanvasRenderingContext2D | null; scale: number };
};

type PlayerAvatar = {
  root: THREE.Group;
  leftArm: THREE.Mesh;
  rightArm: THREE.Mesh;
  leftLeg: THREE.Mesh;
  rightLeg: THREE.Mesh;
  walkPhase: number;
};

// ============================================================
// LIVE WEATHER DATA (Open-Meteo + IP geolocation)
// ============================================================
const WeatherIntel = {
  WMO_CODES: {
    0: { label: 'CLEAR', rain: false, fog: 0.3 },
    1: { label: 'MAINLY CLEAR', rain: false, fog: 0.4 },
    2: { label: 'PARTLY CLOUDY', rain: false, fog: 0.5 },
    3: { label: 'OVERCAST', rain: false, fog: 0.7 },
    45: { label: 'FOG', rain: false, fog: 1.5 },
    48: { label: 'RIME FOG', rain: false, fog: 1.6 },
    51: { label: 'LIGHT DRIZZLE', rain: true, intensity: 0.3, fog: 0.8 },
    53: { label: 'DRIZZLE', rain: true, intensity: 0.5, fog: 0.9 },
    55: { label: 'DENSE DRIZZLE', rain: true, intensity: 0.7, fog: 1.0 },
    61: { label: 'LIGHT RAIN', rain: true, intensity: 0.5, fog: 0.9 },
    63: { label: 'RAIN', rain: true, intensity: 0.8, fog: 1.0 },
    65: { label: 'HEAVY RAIN', rain: true, intensity: 1.2, fog: 1.2 },
    71: { label: 'LIGHT SNOW', rain: true, intensity: 0.4, fog: 1.0, snow: true },
    73: { label: 'SNOW', rain: true, intensity: 0.7, fog: 1.1, snow: true },
    75: { label: 'HEAVY SNOW', rain: true, intensity: 1.0, fog: 1.3, snow: true },
    80: { label: 'RAIN SHOWERS', rain: true, intensity: 0.9, fog: 1.0 },
    81: { label: 'HEAVY SHOWERS', rain: true, intensity: 1.3, fog: 1.1 },
    82: { label: 'VIOLENT SHOWERS', rain: true, intensity: 1.5, fog: 1.3 },
    95: { label: 'THUNDERSTORM', rain: true, intensity: 1.4, fog: 1.2, lightning: true },
    96: { label: 'STORM W/ HAIL', rain: true, intensity: 1.5, fog: 1.3, lightning: true },
  },

  async fetchLocation() {
    // Try browser geolocation first (better than IP)
    return new Promise(resolve => {
      if (!navigator.geolocation) { this.fallbackLocation(resolve); return; }
      navigator.geolocation.getCurrentPosition(
        pos => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, source: 'gps' }),
        () => this.fallbackLocation(resolve),
        { timeout: 4000, maximumAge: 600000 }
      );
    });
  },

  fallbackLocation(resolve) {
    // Default to a tactical-feeling location if no geolocation
    resolve({ lat: 5.6037, lon: -0.1870, source: 'default' }); // Accra fallback
  },

  async fetchWeather(lat: number, lon: number) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&current=temperature_2m,weather_code,wind_speed_10m,is_day&timezone=auto`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error(`weather fetch failed: ${r.status}`);
      const data = await r.json();
      if (!data || typeof data !== 'object' || !data.current) return null;
      return data;
    } catch (error) {
      console.warn('Live weather unavailable:', error);
      return null;
    } finally {
      clearTimeout(t);
    }
  },

  async fetchPlaceName(lat, lon) {
    // Use BigDataCloud reverse geocoding (no key, CORS enabled)
    try {
      const r = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`,
        { signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
      if (!r.ok) throw new Error();
      const j = await r.json();
      return (j.city || j.locality || j.principalSubdivision || j.countryName || 'AO').toUpperCase();
    } catch {
      return 'GRID-X7';
    }
  },

  async load() {
    UI.setLoading(true, 'ACQUIRING SATELLITE LINK', 0.15);
    const loc = await this.fetchLocation();
    UI.setLoading(true, 'FETCHING METEOROLOGICAL DATA', 0.45);
    const [wx, place] = await Promise.all([
      this.fetchWeather(loc.lat, loc.lon),
      this.fetchPlaceName(loc.lat, loc.lon),
    ]);
    UI.setLoading(true, 'CALIBRATING ENVIRONMENT', 0.85);

    if (wx && wx.current) {
      const code = wx.current.weather_code;
      const wmo = this.WMO_CODES[code] || { label: 'UNKNOWN', rain: false, fog: 0.5 };
      Game.weather = {
        temp: Math.round(wx.current.temperature_2m),
        wind: Math.round(wx.current.wind_speed_10m),
        condition: wmo.label,
        location: place,
        isNight: wx.current.is_day === 0,
        isRaining: wmo.rain || false,
        rainIntensity: wmo.intensity || 0,
        snow: wmo.snow || false,
        lightning: wmo.lightning || false,
        fogLevel: wmo.fog || 0.5,
      };
    } else {
      Game.weather = {
        temp: '--', wind: '--', condition: 'OFFLINE',
        location: place || 'GRID-X7',
        isNight: (new Date().getHours() < 6 || new Date().getHours() > 19),
        isRaining: false, rainIntensity: 0, snow: false, lightning: false,
        fogLevel: 0.5,
      };
    }
    UI.setLoading(true, 'DEPLOYING ASSETS', 1.0);
    UI.updateWeatherUI();
    return Game.weather;
  },
};

// ============================================================
// AUDIO ENGINE — synthesized SFX
// ============================================================
const Audio = {
  init() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      Game.audioCtx = new Ctx();
      Game.audioMaster = Game.audioCtx.createGain();
      Game.audioMaster.gain.value = 0.4;
      Game.audioMaster.connect(Game.audioCtx.destination);
    } catch(e) { console.warn('Audio unavailable'); }
  },
  resume() {
    if (Game.audioCtx && Game.audioCtx.state === 'suspended') {
      Game.audioCtx.resume().catch(() => {});
    }
  },
  play(type) {
    if (!Game.audioCtx || Game.audioCtx.state !== 'running') return;
    const ctx = Game.audioCtx;
    const t = ctx.currentTime;
    const master = Game.audioMaster;

    if (type === 'shoot_rifle') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(2200, t);
      filter.frequency.exponentialRampToValueAtTime(200, t + 0.1);
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(180, t);
      osc.frequency.exponentialRampToValueAtTime(40, t + 0.08);
      gain.gain.setValueAtTime(0.4, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
      osc.connect(filter); filter.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.12);

      const noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 0.1, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.02));
      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuf;
      const ngain = ctx.createGain();
      ngain.gain.value = 0.25;
      noise.connect(ngain); ngain.connect(master);
      noise.start(t);
    } else if (type === 'shoot_pistol') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(280, t);
      osc.frequency.exponentialRampToValueAtTime(60, t + 0.06);
      gain.gain.setValueAtTime(0.3, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.1);
    } else if (type === 'shoot_shotgun') {
      const noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 0.25, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.05));
      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuf;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 800;
      const ngain = ctx.createGain();
      ngain.gain.setValueAtTime(0.5, t);
      ngain.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
      noise.connect(filter); filter.connect(ngain); ngain.connect(master);
      noise.start(t);
    } else if (type === 'shoot_sniper') {
      // Deep boom + crack
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(110, t);
      osc.frequency.exponentialRampToValueAtTime(28, t + 0.25);
      gain.gain.setValueAtTime(0.55, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.45);

      // Sharp crack
      const osc2 = ctx.createOscillator();
      const g2 = ctx.createGain();
      osc2.type = 'square';
      osc2.frequency.setValueAtTime(1800, t);
      osc2.frequency.exponentialRampToValueAtTime(400, t + 0.05);
      g2.gain.setValueAtTime(0.3, t);
      g2.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
      osc2.connect(g2); g2.connect(master);
      osc2.start(t); osc2.stop(t + 0.07);

      // Echo tail
      const noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 0.5, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.15));
      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuf;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 600;
      const ngain = ctx.createGain();
      ngain.gain.setValueAtTime(0.25, t + 0.05);
      ngain.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
      noise.connect(filter); filter.connect(ngain); ngain.connect(master);
      noise.start(t + 0.05);
    } else if (type === 'scope_in') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, t);
      osc.frequency.exponentialRampToValueAtTime(880, t + 0.12);
      gain.gain.setValueAtTime(0.08, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.15);
    } else if (type === 'reload') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = 80;
      gain.gain.setValueAtTime(0.15, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.15);

      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'square';
      osc2.frequency.value = 120;
      gain2.gain.setValueAtTime(0, t + 0.2);
      gain2.gain.linearRampToValueAtTime(0.15, t + 0.21);
      gain2.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc2.connect(gain2); gain2.connect(master);
      osc2.start(t + 0.2); osc2.stop(t + 0.35);
    } else if (type === 'hit') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(800, t);
      osc.frequency.exponentialRampToValueAtTime(400, t + 0.05);
      gain.gain.setValueAtTime(0.15, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.06);
    } else if (type === 'enemy_die') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(200, t);
      osc.frequency.exponentialRampToValueAtTime(40, t + 0.4);
      gain.gain.setValueAtTime(0.2, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.4);
    } else if (type === 'damage') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.value = 60;
      gain.gain.setValueAtTime(0.3, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.2);
    } else if (type === 'pickup') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, t);
      osc.frequency.exponentialRampToValueAtTime(990, t + 0.15);
      gain.gain.setValueAtTime(0.2, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.2);
    } else if (type === 'empty') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = 200;
      gain.gain.setValueAtTime(0.1, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
      osc.connect(gain); gain.connect(master);
      osc.start(t); osc.stop(t + 0.06);
    } else if (type === 'wave_start') {
      [0, 0.15, 0.3].forEach((delay, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.value = 440 + i * 220;
        gain.gain.setValueAtTime(0.15, t + delay);
        gain.gain.exponentialRampToValueAtTime(0.001, t + delay + 0.1);
        osc.connect(gain); gain.connect(master);
        osc.start(t + delay); osc.stop(t + delay + 0.1);
      });
    } else if (type === 'thunder') {
      const noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 1.5, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.5));
      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuf;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 200;
      const ngain = ctx.createGain();
      ngain.gain.setValueAtTime(0.4, t);
      ngain.gain.exponentialRampToValueAtTime(0.001, t + 1.5);
      noise.connect(filter); filter.connect(ngain); ngain.connect(master);
      noise.start(t);
    }
  }
};

// ============================================================
// WEAPONS
// ============================================================
interface WeaponStats {
  name: string;
  damage: number;
  fireRate: number;
  magSize: number;
  reserve: number;
  maxReserve: number;
  reloadTime: number;
  spread: number;
  adsSpread: number;
  auto: boolean;
  sound: keyof typeof WEAPONS;
  range: number;
  bulletColor: THREE.ColorRepresentation;
  pellets?: number;
  scoped?: boolean;
  scopeFov?: number;
}

const WEAPONS = {
  rifle: { name: 'M4 CARBINE', damage: 24, fireRate: 100, magSize: 30, reserve: 120, maxReserve: 240, reloadTime: 1800, spread: 0.015, adsSpread: 0.005, auto: true, sound: 'shoot_rifle' as const, range: 200, bulletColor: 0xffaa44 },
  pistol: { name: 'M9 PISTOL', damage: 32, fireRate: 220, magSize: 12, reserve: 60, maxReserve: 120, reloadTime: 1400, spread: 0.02, adsSpread: 0.004, auto: false, sound: 'shoot_pistol' as const, range: 150, bulletColor: 0xffcc66 },
  shotgun: { name: 'M870 SHOTGUN', damage: 18, pellets: 6, fireRate: 700, magSize: 6, reserve: 24, maxReserve: 60, reloadTime: 2400, spread: 0.12, adsSpread: 0.06, auto: false, sound: 'shoot_shotgun' as const, range: 60, bulletColor: 0xffbb55 },
  sniper: { name: 'AWP SNIPER', damage: 180, fireRate: 1400, magSize: 5, reserve: 25, maxReserve: 50, reloadTime: 2800, spread: 0.04, adsSpread: 0.0008, auto: false, sound: 'shoot_sniper' as const, range: 350, bulletColor: 0x88ccff, scoped: true, scopeFov: 18 },
} as const;

// ============================================================
// PLAYER
// ============================================================
interface PlayerOptions {
  position?: THREE.Vector3;
  health?: number;
  maxHealth?: number;
  armor?: number;
  maxArmor?: number;
}

class Player {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  yaw: number;
  pitch: number;
  height: number;
  crouchHeight: number;
  standHeight: number;
  radius: number;
  health: number;
  maxHealth: number;
  armor: number;
  maxArmor: number;
  speed: number;
  sprintMul: number;
  tacSprintMul: number;
  crouchMul: number;
  adsMul: number;
  jumpVel: number;
  gravity: number;
  onGround: boolean;
  crouching: boolean;
  sprinting: boolean;
  tacSprinting: boolean;
  tacSprintEndTime: number;
  lastForwardTap: number;
  sliding: boolean;
  slideEndTime: number;
  slideVel: THREE.Vector3;
  ads: boolean;
  killStreak: number;
  lastKillTime: number;
  lastKilledByName: string | null;
  lastKilledByDir: THREE.Vector3 | null;

  weapons: {
    rifle: WeaponStats;
    pistol: WeaponStats;
    shotgun: WeaponStats;
    sniper: WeaponStats;
  };
  currentWeapon: string;
  lastShotTime: number;
  reloading: boolean;
  reloadEndTime: number;
  bobTime: number;
  bobOffset: THREE.Vector3;
  recoilV: number;
  lastDamageTime: number;
  regenDelay: number;
  crosshairSpread: number;

  constructor(opts: PlayerOptions = {}) {
    this.position = opts.position ?? new THREE.Vector3(0, 1.7, 0);
    this.velocity = opts.velocity ?? new THREE.Vector3();
    this.yaw = 0;
    this.pitch = 0;
    this.height = opts.health !== undefined ? 1.7 : 1.7;
    this.crouchHeight = opts.crouchHeight ?? 1.0;
    this.standHeight = opts.standHeight ?? 1.7;
    this.radius = opts.radius ?? 0.45;
    this.health = opts.health ?? 100;
    this.maxHealth = opts.maxHealth ?? 100;
    this.armor = opts.armor ?? 50;
    this.maxArmor = opts.maxArmor ?? 100;
    this.speed = 7.5;
    this.sprintMul = 1.55;
    this.tacSprintMul = 1.95;
    this.crouchMul = 0.55;
    this.adsMul = 0.6;
    this.jumpVel = 7.5;
    this.gravity = 22;
    this.onGround = true;
    this.crouching = false;
    this.sprinting = false;
    this.tacSprinting = false;
    this.tacSprintEndTime = 0;
    this.lastForwardTap = 0;
    this.sliding = false;
    this.slideEndTime = 0;
    this.slideVel = new THREE.Vector3();
    this.ads = false;
    this.killStreak = 0;
    this.lastKillTime = 0;
    this.lastKilledByName = null;
    this.lastKilledByDir = null;

    this.weapons = {
      rifle: { ...WEAPONS.rifle, mag: WEAPONS.rifle.magSize, reserve: WEAPONS.rifle.reserve },
      pistol: { ...WEAPONS.pistol, mag: WEAPONS.pistol.magSize, reserve: WEAPONS.pistol.reserve },
      shotgun: { ...WEAPONS.shotgun, mag: WEAPONS.shotgun.magSize, reserve: WEAPONS.shotgun.reserve },
      sniper: { ...WEAPONS.sniper, mag: WEAPONS.sniper.magSize, reserve: WEAPONS.sniper.reserve },
    };
    this.currentWeapon = 'rifle';
    this.lastShotTime = 0;
    this.reloading = false;
    this.reloadEndTime = 0;
    this.bobTime = 0;
    this.bobOffset = new THREE.Vector3();
    this.recoilV = 0;
    this.lastDamageTime = 0;
    this.regenDelay = 4;
    this.crosshairSpread = 0;
  }

  get weapon() { return this.weapons[this.currentWeapon]; }

  setAds(state: boolean) {
    if (this.ads === state) return;
    this.ads = state;
    if (state) {
      // ADS cancels tactical sprint and slide
      this.tacSprinting = false;
      this.sliding = false;
    }
    if (state && 'scoped' in this.weapon && this.weapon.scoped) {
      Audio.play('scope_in');
    }
  }

  takeDamage(amount: number, fromDir: THREE.Vector3 | null) {
    if (this.armor > 0) {
      const absorbed = Math.min(this.armor, amount * 0.6);
      this.armor -= absorbed;
      amount -= absorbed;
    }
    this.health -= amount;
    this.lastDamageTime = Game.clock.getElapsedTime();
    Audio.play('damage');
    UI.flashDamage();
    // CoD-style hit-direction indicator
    if (fromDir && fromDir.lengthSq() > 0.01) {
      UI.hitDirection(fromDir);
      this.lastKilledByDir = fromDir.clone();
    }
    if (this.health <= 0) {
      this.health = 0;
      this.killStreak = 0;
      // Show killcam — pick the closest alive enemy as the killer
      let closestEnemy: Enemy | null = null;
      let closestDist = Infinity;
      for (const e of Game.enemies) {
        if (e.dead) continue;
        const d = e.position.distanceTo(this.position);
        if (d < closestDist) { closestDist = d; closestEnemy = e; }
      }
      if (closestEnemy) {
        const name = closestEnemy.type === 'heavy' ? 'HEAVY GUNNER' :
                     (closestEnemy.type === 'scout' ? 'SCOUT' : 'SOLDIER');
        UI.showKillcam(name, fromDir);
      }
      gameOver();
    }
    UI.update();
  }

  registerKill(headshot?: boolean) {
    const now = performance.now();
    if (now - this.lastKillTime < 3000) {
      this.killStreak++;
    } else {
      this.killStreak = 1;
    }
    this.lastKillTime = now;
    UI.killStreakAnnounce(this.killStreak, headshot);
  }

  heal(amount: number) { this.health = Math.min(this.maxHealth, this.health + amount); }
  addArmor(amount: number) { this.armor = Math.min(this.maxArmor, this.armor + amount); }
  addAmmo(weaponName: keyof typeof WEAPONS, amount: number) {
    const w = this.weapons[weaponName];
    w.reserve = Math.min(w.maxReserve, w.reserve + amount);
  }

  switchWeapon(name: keyof typeof WEAPONS) {
    if (this.weapons[name] && this.currentWeapon !== name && !this.reloading) {
      this.currentWeapon = name;
      WeaponView.update();
      UI.update();
      // Update mobile weapon switch UI
      document.querySelectorAll('.ws-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.weapon === name);
      });
    }
  }

  startReload() {
    const w = this.weapon;
    if (this.reloading || w.mag >= w.magSize || w.reserve <= 0) return;
    this.reloading = true;
    this.reloadEndTime = performance.now() + w.reloadTime;
    Audio.play('reload');
    WeaponView.startReload();
  }

  finishReload() {
    const w = this.weapon;
    const needed = w.magSize - w.mag;
    const taken = Math.min(needed, w.reserve);
    w.mag += taken;
    w.reserve -= taken;
    this.reloading = false;
    UI.update();
  }

  shoot() {
    if (this.reloading) return;
    const w = this.weapon;
    const now = performance.now();
    if (now - this.lastShotTime < w.fireRate) return;
    if (w.mag <= 0) {
      Audio.play('empty');
      this.lastShotTime = now - w.fireRate + 200;
      return;
    }
    this.lastShotTime = now;
    w.mag--;

    Audio.play(w.sound);
    UI.muzzleFlash();
    // Reduced recoil — small visual kick, minimal upward camera drift
    WeaponView.recoil(w === this.weapons.shotgun ? 0.035 : 0.015);
    this.recoilV += w === this.weapons.shotgun ? 0.010 : 0.003;
    this.crosshairSpread = Math.min(14, this.crosshairSpread + (w === this.weapons.shotgun ? 6 : 2.5));

    const spread = this.ads ? w.adsSpread : w.spread;
    const pellets = w.pellets || 1;

    const origin = Game.camera.position.clone();
    const baseDir = new THREE.Vector3();
    Game.camera.getWorldDirection(baseDir);

    for (let p = 0; p < pellets; p++) {
      const dir = baseDir.clone();
      dir.x += (Math.random() - 0.5) * spread;
      dir.y += (Math.random() - 0.5) * spread;
      dir.z += (Math.random() - 0.5) * spread;
      dir.normalize();
      this.fireRay(origin, dir, w);
    }

    UI.update();
  }

  fireRay(origin, dir, weapon) {
    const ray = new THREE.Raycaster(origin, dir, 0.5, weapon.range);
    let closestHit = null;
    let closestDist = weapon.range;

    // Skip enemy raycasts in DM mode (no AI enemies)
    if (!(Net.enabled && Net.lobbyMode === 'dm')) {
      for (const enemy of Game.enemies) {
        if (enemy.dead) continue;
        const hit = ray.intersectObject(enemy.hitMesh, false);
        if (hit.length && hit[0].distance < closestDist) {
          closestDist = hit[0].distance;
          closestHit = { type: 'enemy', enemy, point: hit[0].point, distance: hit[0].distance, headshot: hit[0].point.y > enemy.position.y + 1.4 * enemy.scale };
        }
      }
    }

    // PvP raycast against remote players
    if (Net.enabled && Net.lobbyMode === 'dm') {
      for (const [pid, rp] of Object.entries(Net.remotePlayers)) {
        if (rp.dead || !rp.hitMesh) continue;
        const hit = ray.intersectObject(rp.hitMesh, false);
        if (hit.length && hit[0].distance < closestDist) {
          closestDist = hit[0].distance;
          // Headshot: hit Y above ~1.85 (head region)
          const headshot = hit[0].point.y > rp.position.y + 1.85;
          closestHit = { type: 'player', remotePlayer: rp, targetId: pid, point: hit[0].point, distance: hit[0].distance, headshot };
        }
      }
    }

    for (const obs of Game.obstacles) {
      const hit = ray.intersectObject(obs, false);
      if (hit.length && hit[0].distance < closestDist) {
        closestDist = hit[0].distance;
        closestHit = { type: 'obstacle', point: hit[0].point, normal: hit[0].face ? hit[0].face.normal : new THREE.Vector3(0, 1, 0), distance: hit[0].distance };
      }
    }

    const endPoint = closestHit ? closestHit.point : origin.clone().add(dir.clone().multiplyScalar(weapon.range));
    Effects.tracer(origin, endPoint, weapon.bulletColor);

    if (closestHit) {
      if (closestHit.type === 'enemy') {
        const dmg = closestHit.headshot ? weapon.damage * 2.5 : weapon.damage;
        if (Net.enabled && Net.isPeer && Net.hostConn) {
          const enemyIdx = Game.enemies.indexOf(closestHit.enemy);
          if (enemyIdx >= 0) {
            try {
              Net.hostConn.send({
                t: 'shotHit',
                enemyIdx: enemyIdx,
                dmg: dmg,
                headshot: closestHit.headshot,
              });
            } catch(e) {}
          }
          Effects.bloodSplat(closestHit.point);
          UI.showHitmarker(closestHit.headshot);
          Audio.play('hit');
        } else {
          closestHit.enemy.takeDamage(dmg, closestHit.headshot);
          Effects.bloodSplat(closestHit.point);
          UI.showHitmarker(closestHit.headshot);
          Audio.play('hit');
        }
      } else if (closestHit.type === 'player') {
        // PvP hit
        const dmg = closestHit.headshot ? weapon.damage * 2.5 : weapon.damage;
        Effects.bloodSplat(closestHit.point);
        UI.showHitmarker(closestHit.headshot);
        Audio.play('hit');
        if (Net.isHost) {
          // Host applies directly (we ARE the authority)
          Net.applyPlayerHit(closestHit.targetId, dmg, closestHit.headshot, Net.myId);
        } else if (Net.isPeer && Net.hostConn) {
          try {
            Net.hostConn.send({
              t: 'playerHit',
              targetId: closestHit.targetId,
              dmg: dmg,
              headshot: closestHit.headshot,
            });
          } catch(e) {}
        }
      } else {
        Effects.impactSpark(closestHit.point, closestHit.normal);
      }
    }
  }

  update(dt) {
    if (this.reloading && performance.now() >= this.reloadEndTime) {
      this.finishReload();
    }

    if (Game.clock.getElapsedTime() - this.lastDamageTime > this.regenDelay && this.health < this.maxHealth) {
      this.health = Math.min(this.maxHealth, this.health + 12 * dt);
      UI.update();
    }

    // ============= MOVEMENT INPUT =============
    // Always W = forward relative to camera facing direction
    const k = (Settings && Settings.current) ? Settings.current.keys : {
      moveForward: 'KeyW', moveBack: 'KeyS', moveLeft: 'KeyA', moveRight: 'KeyD',
      sprint: 'ShiftLeft', crouch: 'ControlLeft'
    };
    let mvFwd = 0, mvRight = 0;
    if (Input.keys[k.moveForward] || Input.keys['ArrowUp']) mvFwd += 1;
    if (Input.keys[k.moveBack] || Input.keys['ArrowDown']) mvFwd -= 1;
    if (Input.keys[k.moveLeft] || Input.keys['ArrowLeft']) mvRight -= 1;
    if (Input.keys[k.moveRight] || Input.keys['ArrowRight']) mvRight += 1;

    // Mobile joystick contribution
    if (MobileControls.joy.active) {
      mvFwd += MobileControls.joy.y;   // joystick up (negative Y on screen) = forward
      mvRight += MobileControls.joy.x;
    }

    // Clamp magnitude
    const moveLen = Math.sqrt(mvFwd*mvFwd + mvRight*mvRight);
    if (moveLen > 1) { mvFwd /= moveLen; mvRight /= moveLen; }

    // Crouch
    this.crouching = !!Input.keys[k.crouch] || !!Input.keys['ControlRight'] || MobileControls.crouchActive;
    const targetH = this.crouching ? this.crouchHeight : this.standHeight;
    this.height += (targetH - this.height) * Math.min(1, dt * 10);

    // Sprint detection
    this.sprinting = (!!Input.keys[k.sprint] || !!Input.keys['ShiftRight']) && moveLen > 0.1 && !this.ads && !this.crouching;

    // Tactical sprint expires after duration or if sprint stops
    const now = performance.now();
    if (this.tacSprinting && (now > this.tacSprintEndTime || !this.sprinting || this.ads)) {
      this.tacSprinting = false;
    }

    // Slide expires after duration
    if (this.sliding && now > this.slideEndTime) {
      this.sliding = false;
    }
    // Cancel slide if jumping or shooting (slide-cancel = sprint then crouch then ADS/jump)
    if (this.sliding && this.ads) {
      this.sliding = false;
    }

    let sp = this.speed;
    if (this.tacSprinting) sp *= this.tacSprintMul;
    else if (this.sprinting) sp *= this.sprintMul;
    if (this.crouching && !this.sliding) sp *= this.crouchMul;
    if (this.ads) sp *= this.adsMul;

    // Convert local move to world space using yaw
    const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
    const fwdX = -sin, fwdZ = -cos;
    const rightX = cos, rightZ = -sin;
    let vx = (rightX * mvRight + fwdX * mvFwd) * sp;
    let vz = (rightZ * mvRight + fwdZ * mvFwd) * sp;

    // Slide overrides movement input — keeps initial direction with friction
    if (this.sliding) {
      const slideRem = (this.slideEndTime - now) / 700;
      const friction = Math.max(0, slideRem);
      vx = this.slideVel.x * friction;
      vz = this.slideVel.z * friction;
      // Force crouch height during slide
      this.crouching = true;
    }

    if (Game.drivingVehicle) {
      updateDrivenVehicle(dt, mvFwd, mvRight);
      this.onGround = true;
      this.crouching = false;
      this.sprinting = Math.abs(Game.drivingVehicle.speed) > 15;
    } else {
      this.velocity.x = vx;
      this.velocity.z = vz;

      if ((Input.keys[k.jump] || MobileControls.jumpQueued) && this.onGround) {
        this.velocity.y = this.jumpVel;
        this.onGround = false;
        MobileControls.jumpQueued = false;
      }
      this.velocity.y -= this.gravity * dt;

      let newX = this.position.x + this.velocity.x * dt;
      let newY = this.position.y + this.velocity.y * dt;
      let newZ = this.position.z + this.velocity.z * dt;

      newX = Math.max(Game.worldBox.min + this.radius, Math.min(Game.worldBox.max - this.radius, newX));
      newZ = Math.max(Game.worldBox.min + this.radius, Math.min(Game.worldBox.max - this.radius, newZ));

      if (this.collidesObstacle(newX, this.position.y, this.position.z)) {
        newX = this.position.x;
        this.velocity.x = 0;
      }
      if (this.collidesObstacle(newX, this.position.y, newZ)) {
        newZ = this.position.z;
        this.velocity.z = 0;
      }

      if (newY <= this.height) {
        newY = this.height;
        this.velocity.y = 0;
        this.onGround = true;
      } else {
        this.onGround = false;
      }

      this.position.set(newX, newY, newZ);
    }

    // Pickups
    for (let i = Game.pickups.length - 1; i >= 0; i--) {
      const p = Game.pickups[i];
      const dx = p.position.x - this.position.x;
      const dz = p.position.z - this.position.z;
      const dy = p.position.y - this.position.y;
      if (dx*dx + dy*dy + dz*dz < 1.6*1.6) {
        p.collect(this);
        Game.scene.remove(p.mesh);
        Game.pickups.splice(i, 1);
      } else {
        p.update(dt);
      }
    }

    // Camera bob
    if (this.onGround && (Math.abs(this.velocity.x) + Math.abs(this.velocity.z)) > 0.5) {
      this.bobTime += dt * (this.sprinting ? 14 : 10);
      this.bobOffset.x = Math.sin(this.bobTime) * 0.04 * (this.ads ? 0.3 : 1);
      this.bobOffset.y = Math.abs(Math.cos(this.bobTime)) * 0.05 * (this.ads ? 0.3 : 1);
    } else {
      this.bobOffset.lerp(new THREE.Vector3(), Math.min(1, dt * 8));
    }

    // Recoil decay — faster, so any kick fades quickly
    this.recoilV *= Math.pow(0.00001, dt);
    this.pitch += this.recoilV * dt * 30;
    this.pitch = Math.max(-Math.PI/2 + 0.05, Math.min(Math.PI/2 - 0.05, this.pitch));

    // Crosshair spread decay
    this.crosshairSpread *= Math.pow(0.0001, dt);
    UI.updateCrosshair(this.crosshairSpread);

    updatePlayerAvatar(dt);

    // FOV — sniper has tight scoped zoom
    const w = this.weapon;
    let targetFov;
    const baseFov = (Settings && Settings.current) ? Settings.current.fovHip : 75;
    if (this.ads) {
      targetFov = baseFov - 12;
    } else if (this.tacSprinting) {
      targetFov = baseFov + 12;  // strong FOV boost on tac sprint
    } else {
      targetFov = this.sprinting ? (baseFov + 5) : baseFov;
    }
    Game.camera.fov += (targetFov - Game.camera.fov) * Math.min(1, dt * 12);
    Game.camera.updateProjectionMatrix();

    // Toggle tactical sprint overlay
    const tsOverlay = document.getElementById('tacSprintOverlay');
    if (tsOverlay) tsOverlay.classList.toggle('active', this.tacSprinting);

    // Show/hide scope overlay for sniper
    document.getElementById('scopeOverlay')?.classList.remove('show');

    // Auto fire
    if ((Input.mouseDown || MobileControls.firing) && this.weapon.auto) {
      this.shoot();
    }
  }

  collidesObstacle(x: number, y: number, z: number) {
    for (const obs of getNearbyObstacles(x, z, this.radius)) {
      const box = obs.userData.bbox;
      if (!box) continue;
      if (x > box.min.x - this.radius && x < box.max.x + this.radius &&
          z > box.min.z - this.radius && z < box.max.z + this.radius &&
          (y - this.height) < box.max.y && y > box.min.y) {
        return true;
      }
    }
    return false;
  }
}

const Game: GameState = {
  scene: null,
  camera: null,
  renderer: null,
  renderQuality: null,
  renderDirty: true,
  clock: new THREE.Clock(),
  player: new Player(),
  avatar: null,
  vehicles: [],
  drivingVehicle: null,
  pedestrians: [],
  enemies: [],
  pickups: [],
  particles: [],
  obstacles: [],
  rainSystem: null,
  worldBox: { min: -95, max: 95 },
  state: 'menu',
  wave: 1,
  maxWave: 5,
  score: 0,
  kills: 0,
  intelRecovered: 0,
  enemiesPerWave: [4, 6, 8, 10, 12],
  enemiesAlive: 0,
  enemiesSpawned: 0,
  enemiesTargetCount: 0,
  waveActive: false,
  audioCtx: null,
  audioMaster: null,
  weather: null,
  minimap: { canvas: null, ctx: null, scale: 0.85 },
};

const followCameraTarget = new THREE.Vector3();
const followCameraPosition = new THREE.Vector3();
const followCameraDirection = new THREE.Vector3();
const followCameraRay = new THREE.Raycaster();
let nextCameraCollisionCheck = 0;

function addHumanFigure(root: THREE.Group, palette: HumanPalette, hairStyle = 0): HumanRig {
  const top = new THREE.MeshStandardMaterial({ color: palette.top, roughness: 0.88 });
  const undershirt = new THREE.MeshStandardMaterial({ color: palette.undershirt, roughness: 0.9 });
  const trousers = new THREE.MeshStandardMaterial({ color: palette.trousers, roughness: 0.92 });
  const skin = new THREE.MeshStandardMaterial({ color: palette.skin, roughness: 0.86 });
  const hair = new THREE.MeshStandardMaterial({ color: palette.hair, roughness: 0.94 });
  const shoes = new THREE.MeshStandardMaterial({ color: palette.shoe, roughness: 0.82 });
  const detail = new THREE.MeshStandardMaterial({ color: 0x252326, roughness: 0.72 });
  const eye = new THREE.MeshStandardMaterial({ color: 0x24201e, roughness: 0.82 });
  const add = (geometry: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z: number): THREE.Mesh => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    root.add(mesh);
    return mesh;
  };

  const hips = add(new THREE.BoxGeometry(0.4, 0.22, 0.27), trousers, 0, 0.79, 0);
  hips.rotation.x = -0.025;
  const torso = add(new THREE.CapsuleGeometry(0.255, 0.48, 6, 12), top, 0, 1.13, 0);
  torso.scale.set(1.08, 1, 0.82);
  add(new THREE.CapsuleGeometry(0.1, 0.12, 4, 8), skin, 0, 1.48, 0);

  const shirt = add(new THREE.BoxGeometry(0.2, 0.3, 0.025), undershirt, 0, 1.17, -0.218);
  shirt.rotation.x = -0.05;
  add(new THREE.BoxGeometry(0.035, 0.29, 0.025), detail, 0, 1.14, -0.238);
  for (const side of [-1, 1]) {
    const pocket = add(new THREE.BoxGeometry(0.12, 0.09, 0.025), top, side * 0.135, 1.2, -0.225);
    pocket.rotation.z = side * -0.035;
  }

  const leftLeg = add(new THREE.CapsuleGeometry(0.105, 0.51, 5, 9), trousers, -0.13, 0.46, 0);
  const rightLeg = add(new THREE.CapsuleGeometry(0.105, 0.51, 5, 9), trousers, 0.13, 0.46, 0);
  const leftArm = add(new THREE.CapsuleGeometry(0.078, 0.4, 5, 9), top, -0.32, 1.025, 0);
  const rightArm = add(new THREE.CapsuleGeometry(0.078, 0.4, 5, 9), top, 0.32, 1.025, 0);
  for (const side of [-1, 1]) {
    const hand = add(new THREE.SphereGeometry(0.073, 10, 8), skin, side * 0.34, 0.69, -0.015);
    hand.scale.set(0.86, 1, 0.82);
    add(new THREE.BoxGeometry(0.2, 0.1, 0.31), shoes, side * 0.13, 0.075, -0.055);
    add(new THREE.BoxGeometry(0.205, 0.035, 0.32), detail, side * 0.13, 0.035, -0.05);
  }

  const head = add(new THREE.SphereGeometry(0.155, 16, 12), skin, 0, 1.68, 0);
  head.scale.set(0.95, 1.1, 0.92);
  add(new THREE.SphereGeometry(0.155, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.58), hair, 0, 1.73, 0.012);
  if (hairStyle === 1) {
    const longerHair = add(new THREE.SphereGeometry(0.15, 12, 8), hair, 0, 1.66, 0.065);
    longerHair.scale.set(1, 1.05, 0.82);
  } else if (hairStyle === 2) {
    add(new THREE.CylinderGeometry(0.14, 0.15, 0.07, 12), hair, 0, 1.79, 0.005);
    add(new THREE.BoxGeometry(0.25, 0.025, 0.16), hair, 0, 1.77, -0.07);
  }
  add(new THREE.SphereGeometry(0.034, 8, 6), skin, -0.15, 1.68, 0);
  add(new THREE.SphereGeometry(0.034, 8, 6), skin, 0.15, 1.68, 0);
  const nose = add(new THREE.SphereGeometry(0.035, 8, 6), skin, 0, 1.66, -0.15);
  nose.scale.set(0.75, 0.8, 1.1);
  add(new THREE.BoxGeometry(0.07, 0.012, 0.012), detail, 0, 1.605, -0.145);
  for (const side of [-1, 1]) {
    add(new THREE.SphereGeometry(0.018, 8, 6), eye, side * 0.058, 1.695, -0.132);
    const brow = add(new THREE.BoxGeometry(0.052, 0.012, 0.014), hair, side * 0.058, 1.72, -0.13);
    brow.rotation.z = side * -0.08;
  }

  mergeMeshesByMaterial(root, new Set([leftArm, rightArm, leftLeg, rightLeg]));
  return { leftArm, rightArm, leftLeg, rightLeg };
}

function createPlayerAvatar(): void {
  const root = new THREE.Group();
  const palette = { top: 0x31525a, undershirt: 0xb19a7d, trousers: 0x303743, skin: 0x9a684e, hair: 0x211c1a, shoe: 0x242426 };
  const rig = addHumanFigure(root, palette);
  const jacketDetail = new THREE.MeshStandardMaterial({ color: 0x243b42, roughness: 0.9 });
  for (const side of [-1, 1]) {
    const lapel = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.2, 0.035), jacketDetail);
    lapel.position.set(side * 0.075, 1.32, -0.22);
    lapel.rotation.z = side * 0.26;
    root.add(lapel);
  }
  const strap = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.64, 0.035), jacketDetail);
  strap.position.set(0.14, 1.1, -0.238);
  strap.rotation.z = -0.34;
  root.add(strap);
  mergeMeshesByMaterial(root, new Set([rig.leftArm, rig.rightArm, rig.leftLeg, rig.rightLeg]));
  Game.scene.add(root);
  Game.avatar = { root, ...rig, walkPhase: 0 };
}

function toggleVehicleControl(): void {
  if (Game.drivingVehicle) {
    const vehicle = Game.drivingVehicle;
    Game.drivingVehicle = null;
    const exitX = Math.cos(vehicle.root.rotation.y) * 2;
    const exitZ = -Math.sin(vehicle.root.rotation.y) * 2;
    Game.player.position.set(vehicle.root.position.x + exitX, Game.player.height, vehicle.root.position.z + exitZ);
    if (Game.avatar) Game.avatar.root.visible = true;
    buildObstacleGrid();
    return;
  }

  const playerPosition = Game.player.position;
  const nearbyVehicle = Game.vehicles
    .map(vehicle => ({ vehicle, distance: vehicle.root.position.distanceTo(playerPosition) }))
    .filter(entry => entry.distance <= 4.5)
    .sort((a, b) => a.distance - b.distance)[0]?.vehicle;
  if (!nearbyVehicle) return;

  Game.drivingVehicle = nearbyVehicle;
  nearbyVehicle.speed = 0;
  Game.player.position.set(nearbyVehicle.root.position.x, Game.player.height, nearbyVehicle.root.position.z);
  Game.player.velocity.set(0, 0, 0);
  if (Game.avatar) Game.avatar.root.visible = false;
}

function updateDrivenVehicle(dt: number, throttle: number, steering: number): void {
  const vehicle = Game.drivingVehicle;
  if (!vehicle) return;

  vehicle.speed = THREE.MathUtils.clamp(vehicle.speed + throttle * 18 * dt, -7, 24);
  if (Math.abs(throttle) < 0.05) vehicle.speed *= Math.exp(-1.25 * dt);
  if (Math.abs(vehicle.speed) < 0.08) vehicle.speed = 0;

  const steeringAuthority = Math.min(1, Math.abs(vehicle.speed) / 4);
  vehicle.root.rotation.y -= steering * steeringAuthority * 1.25 * dt * Math.sign(vehicle.speed || 1);
  const nextX = vehicle.root.position.x - Math.sin(vehicle.root.rotation.y) * vehicle.speed * dt;
  const nextZ = vehicle.root.position.z - Math.cos(vehicle.root.rotation.y) * vehicle.speed * dt;
  const blocked = nextX < Game.worldBox.min + 2.5
    || nextX > Game.worldBox.max - 2.5
    || nextZ < Game.worldBox.min + 2.5
    || nextZ > Game.worldBox.max - 2.5
    || Game.obstacles.some(obstacle => {
      if (obstacle === vehicle.collider) return false;
      const box = obstacle.userData.bbox;
      return box
        && nextX > box.min.x - 1.1
        && nextX < box.max.x + 1.1
        && nextZ > box.min.z - 2.1
        && nextZ < box.max.z + 2.1;
    });

  if (blocked) {
    vehicle.speed *= -0.18;
  } else {
    vehicle.root.position.set(nextX, 0, nextZ);
  }
  vehicle.collider.position.set(vehicle.root.position.x, 0.85, vehicle.root.position.z);
  vehicle.collider.rotation.y = vehicle.root.rotation.y;
  vehicle.collider.userData.bbox.setFromObject(vehicle.collider);

  const directionX = -Math.sin(vehicle.root.rotation.y);
  const directionZ = -Math.cos(vehicle.root.rotation.y);
  Game.player.position.set(vehicle.root.position.x, Game.player.height, vehicle.root.position.z);
  Game.player.velocity.set(directionX * vehicle.speed, 0, directionZ * vehicle.speed);
  Game.player.yaw = vehicle.root.rotation.y;
}

function populateCityPedestrians(): void {
  const route = [
    new THREE.Vector3(-12, 0, -12),
    new THREE.Vector3(12, 0, -12),
    new THREE.Vector3(12, 0, 12),
    new THREE.Vector3(-12, 0, 12),
  ];

  for (let index = 0; index < 8; index++) {
    const root = new THREE.Group();
    const palette: HumanPalette = {
      top: [0x426c78, 0xb06e43, 0x7d8460, 0x665c82, 0x8e4944, 0x6f7776, 0x335b47, 0xb18a43][index],
      undershirt: [0xd2c5ad, 0x34383a, 0xddd0bd, 0x353239][index % 4],
      trousers: [0x303743, 0x473e35, 0x38413f, 0x4a4645][index % 4],
      skin: [0x9c6d50, 0xc38d68, 0x70472f, 0xd0a17e][index % 4],
      hair: [0x201c1a, 0x35271f, 0x181a1d, 0x654b34][index % 4],
      shoe: [0x242426, 0x302a25, 0x4a4038, 0x222326][index % 4],
    };
    const rig = addHumanFigure(root, palette, index % 3);
    const segment = Math.floor(index / 2);
    const progress = (index % 2) * 0.5;
    const start = route[segment];
    const end = route[(segment + 1) % route.length];
    root.position.lerpVectors(start, end, progress);
    Game.scene.add(root);
    Game.pedestrians.push({
      root,
      ...rig,
      waypoints: route,
      targetIndex: (segment + 1) % route.length,
      walkPhase: index * 1.7,
    });
  }
}

function updateCityPedestrians(dt: number): void {
  for (const pedestrian of Game.pedestrians) {
    const target = pedestrian.waypoints[pedestrian.targetIndex];
    const dx = target.x - pedestrian.root.position.x;
    const dz = target.z - pedestrian.root.position.z;
    const distance = Math.hypot(dx, dz);
    if (distance < 0.45) {
      pedestrian.targetIndex = (pedestrian.targetIndex + 1) % pedestrian.waypoints.length;
      continue;
    }

    const speed = 1.15;
    const step = Math.min(distance, speed * dt);
    pedestrian.root.position.x += dx / distance * step;
    pedestrian.root.position.z += dz / distance * step;
    pedestrian.root.rotation.y = Math.atan2(-dx, -dz);
    pedestrian.walkPhase += dt * 5.5;
    const stride = Math.sin(pedestrian.walkPhase) * 0.38;
    pedestrian.leftLeg.rotation.x = stride;
    pedestrian.rightLeg.rotation.x = -stride;
    pedestrian.leftArm.rotation.x = -stride * 0.6;
    pedestrian.rightArm.rotation.x = stride * 0.6;
  }
}

function updatePlayerAvatar(dt: number): void {
  const avatar = Game.avatar;
  if (!avatar) return;

  const player = Game.player;
  avatar.root.visible = !Game.drivingVehicle;
  avatar.root.position.set(player.position.x, player.position.y - player.height, player.position.z);
  avatar.root.rotation.y = player.yaw;
  avatar.root.scale.y = player.crouching ? 0.78 : 1;

  const speed = Math.hypot(player.velocity.x, player.velocity.z);
  if (speed > 0.2) {
    avatar.walkPhase += dt * (player.sprinting ? 13 : 8);
  }
  const stride = Math.sin(avatar.walkPhase) * Math.min(1, speed / 3.5) * 0.65;
  avatar.leftLeg.rotation.x = stride;
  avatar.rightLeg.rotation.x = -stride;
  avatar.leftArm.rotation.x = -stride * 0.55 - 0.28;
  avatar.rightArm.rotation.x = stride * 0.55 - 0.35;

  const camera = Game.camera;
  if (!camera) return;
  const target = followCameraTarget.set(player.position.x, player.position.y - 0.35, player.position.z);
  const distance = Game.drivingVehicle ? 7.2 : player.ads ? 3.8 : 5.4;
  const desired = followCameraPosition.set(
    target.x + Math.sin(player.yaw) * distance,
    target.y + 1.65 + Math.sin(player.pitch) * distance * 0.7,
    target.z + Math.cos(player.yaw) * distance,
  );
  const now = performance.now();
  if (now >= nextCameraCollisionCheck) {
    nextCameraCollisionCheck = now + 100;
    followCameraDirection.subVectors(desired, target);
    const cameraDistance = followCameraDirection.length();
    followCameraDirection.normalize();
    followCameraRay.set(target, followCameraDirection);
    followCameraRay.far = cameraDistance;
    const nearbyObstacles = getNearbyObstacles(player.position.x, player.position.z, distance + 2)
      .filter(obstacle => obstacle !== Game.drivingVehicle?.collider);
    const obstruction = followCameraRay.intersectObjects(nearbyObstacles, false)[0];
    if (obstruction) desired.copy(target).addScaledVector(followCameraDirection, Math.max(1.1, obstruction.distance - 0.3));
  }
  camera.position.lerp(desired, 1 - Math.exp(-10 * dt));
  camera.lookAt(target);
}

// ============================================================
// WEAPON VIEW MODEL
// ============================================================
const WeaponView = {
  group: null,
  models: {},
  currentMesh: null,
  recoilOffset: 0,
  reloadAnimT: 0,
  reloadAnimActive: false,

  init() {
    if (this.group) {
      // Already initialized — clear old
      this.group.parent && this.group.parent.remove(this.group);
    }
    this.group = new THREE.Group();
    this.group.position.set(0.3, -0.35, -0.7);
    Game.camera.add(this.group);

    this.models.rifle = this.makeRifle();
    this.models.pistol = this.makePistol();
    this.models.shotgun = this.makeShotgun();
    this.models.sniper = this.makeSniper();

    Object.values(this.models).forEach(m => { m.visible = false; this.group.add(m); });
    this.update();
  },

  makeRifle() {
    const g = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 0.12, 0.6),
      new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.7, metalness: 0.5 })
    );
    g.add(body);
    const barrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.025, 0.025, 0.35),
      new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.5, metalness: 0.7 })
    );
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.02, -0.45);
    g.add(barrel);
    const stock = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.1, 0.25),
      new THREE.MeshStandardMaterial({ color: 0x222020, roughness: 0.8 })
    );
    stock.position.set(0, -0.02, 0.4);
    g.add(stock);
    const mag = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.18, 0.08),
      new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.6 })
    );
    mag.position.set(0, -0.16, 0.05);
    g.add(mag);
    const sight = new THREE.Mesh(
      new THREE.BoxGeometry(0.04, 0.06, 0.1),
      new THREE.MeshStandardMaterial({ color: 0x0f0f0f, roughness: 0.4 })
    );
    sight.position.set(0, 0.09, 0);
    g.add(sight);
    const grip = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.12, 0.06),
      new THREE.MeshStandardMaterial({ color: 0x222, roughness: 0.9 })
    );
    grip.position.set(0, -0.12, 0.18);
    g.add(grip);
    // Red dot on sight
    const dot = new THREE.Mesh(
      new THREE.CircleGeometry(0.008, 8),
      new THREE.MeshBasicMaterial({ color: 0xff0000 })
    );
    dot.position.set(0, 0.1, -0.04);
    dot.rotation.y = Math.PI;
    g.add(dot);
    return g;
  },

  makePistol() {
    const g = new THREE.Group();
    const slide = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.08, 0.25),
      new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.4, metalness: 0.7 })
    );
    slide.position.set(0, 0.02, -0.05);
    g.add(slide);
    const grip = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.16, 0.08),
      new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.85 })
    );
    grip.position.set(0, -0.08, 0.05);
    grip.rotation.x = -0.15;
    g.add(grip);
    const barrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.018, 0.018, 0.08),
      new THREE.MeshStandardMaterial({ color: 0x111, metalness: 0.9 })
    );
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.02, -0.2);
    g.add(barrel);
    return g;
  },

  makeShotgun() {
    const g = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 0.1, 0.55),
      new THREE.MeshStandardMaterial({ color: 0x3a2818, roughness: 0.7 })
    );
    g.add(body);
    const barrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.04, 0.04, 0.5),
      new THREE.MeshStandardMaterial({ color: 0x1a1a1a, metalness: 0.7 })
    );
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.04, -0.4);
    g.add(barrel);
    const pump = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.06, 0.15),
      new THREE.MeshStandardMaterial({ color: 0x2a1a0a, roughness: 0.9 })
    );
    pump.position.set(0, -0.04, -0.15);
    g.add(pump);
    const stock = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.12, 0.3),
      new THREE.MeshStandardMaterial({ color: 0x3a2818, roughness: 0.85 })
    );
    stock.position.set(0, -0.04, 0.4);
    g.add(stock);
    return g;
  },

  makeSniper() {
    const g = new THREE.Group();
    // Long body
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.07, 0.09, 0.7),
      new THREE.MeshStandardMaterial({ color: 0x1a1a1f, roughness: 0.55, metalness: 0.55 })
    );
    body.position.set(0, 0, -0.05);
    g.add(body);
    // Long barrel
    const barrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.022, 0.022, 0.55),
      new THREE.MeshStandardMaterial({ color: 0x0e0e10, roughness: 0.4, metalness: 0.85 })
    );
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.02, -0.62);
    g.add(barrel);
    // Muzzle brake
    const brake = new THREE.Mesh(
      new THREE.CylinderGeometry(0.035, 0.035, 0.07, 8),
      new THREE.MeshStandardMaterial({ color: 0x222, metalness: 0.9 })
    );
    brake.rotation.x = Math.PI / 2;
    brake.position.set(0, 0.02, -0.92);
    g.add(brake);
    // Bipod
    const bipod1 = new THREE.Mesh(
      new THREE.CylinderGeometry(0.008, 0.008, 0.18),
      new THREE.MeshStandardMaterial({ color: 0x111, metalness: 0.7 })
    );
    bipod1.position.set(-0.07, -0.12, -0.5);
    bipod1.rotation.z = 0.3;
    g.add(bipod1);
    const bipod2 = bipod1.clone();
    bipod2.position.x = 0.07;
    bipod2.rotation.z = -0.3;
    g.add(bipod2);
    // Stock
    const stock = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.13, 0.3),
      new THREE.MeshStandardMaterial({ color: 0x222226, roughness: 0.7 })
    );
    stock.position.set(0, -0.02, 0.4);
    g.add(stock);
    // Cheek rest
    const cheek = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.04, 0.18),
      new THREE.MeshStandardMaterial({ color: 0x2a2a2e, roughness: 0.8 })
    );
    cheek.position.set(0, 0.06, 0.4);
    g.add(cheek);
    // Magazine
    const mag = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.13, 0.07),
      new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.6 })
    );
    mag.position.set(0, -0.13, 0.05);
    g.add(mag);
    // Grip
    const grip = new THREE.Mesh(
      new THREE.BoxGeometry(0.05, 0.13, 0.06),
      new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.95 })
    );
    grip.position.set(0, -0.12, 0.18);
    grip.rotation.x = -0.1;
    g.add(grip);
    // Scope tube
    const scopeTube = new THREE.Mesh(
      new THREE.CylinderGeometry(0.04, 0.04, 0.34, 12),
      new THREE.MeshStandardMaterial({ color: 0x080808, roughness: 0.3, metalness: 0.95 })
    );
    scopeTube.rotation.x = Math.PI / 2;
    scopeTube.position.set(0, 0.11, -0.05);
    g.add(scopeTube);
    // Front lens
    const lensFront = new THREE.Mesh(
      new THREE.CylinderGeometry(0.045, 0.045, 0.04, 12),
      new THREE.MeshStandardMaterial({ color: 0x000510, roughness: 0.1, metalness: 0.4, emissive: 0x002244, emissiveIntensity: 0.4 })
    );
    lensFront.rotation.x = Math.PI / 2;
    lensFront.position.set(0, 0.11, -0.22);
    g.add(lensFront);
    // Rear lens
    const lensRear = new THREE.Mesh(
      new THREE.CylinderGeometry(0.04, 0.04, 0.02, 12),
      new THREE.MeshStandardMaterial({ color: 0x002, roughness: 0.1, metalness: 0.6, emissive: 0x224488, emissiveIntensity: 0.5 })
    );
    lensRear.rotation.x = Math.PI / 2;
    lensRear.position.set(0, 0.11, 0.12);
    g.add(lensRear);
    // Mount rings
    [-0.12, 0.04].forEach(z => {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(0.045, 0.012, 6, 12),
        new THREE.MeshStandardMaterial({ color: 0x1a1a1a, metalness: 0.8 })
      );
      ring.position.set(0, 0.11, z);
      ring.rotation.y = Math.PI / 2;
      g.add(ring);
    });
    return g;
  },

  update() {
    Object.entries(this.models).forEach(([name, m]) => {
      m.visible = (name === Game.player.currentWeapon);
      if (m.visible) this.currentMesh = m;
    });
  },

  recoil(amt) { this.recoilOffset = Math.min(0.08, this.recoilOffset + amt); },

  startReload() {
    this.reloadAnimActive = true;
    this.reloadAnimT = 0;
  },

  tick(dt) {
    this.recoilOffset *= Math.pow(0.001, dt);
    if (this.currentMesh) {
      const ads = Game.player.ads;
      const targetX = ads ? 0 : 0.3;
      const targetY = ads ? -0.18 : -0.35;
      const targetZ = ads ? -0.5 : -0.7;
      this.group.position.x += (targetX - this.group.position.x) * Math.min(1, dt * 12);
      this.group.position.y += (targetY - this.group.position.y) * Math.min(1, dt * 12);
      this.group.position.z += (targetZ - this.group.position.z) * Math.min(1, dt * 12);

      this.currentMesh.rotation.x = -this.recoilOffset * 2;
      this.currentMesh.position.z = this.recoilOffset * 0.3;

      if (this.reloadAnimActive) {
        this.reloadAnimT += dt;
        const dur = Game.player.weapon.reloadTime / 1000;
        const p = Math.min(1, this.reloadAnimT / dur);
        const wave = Math.sin(p * Math.PI);
        this.currentMesh.rotation.z = wave * 0.6;
        this.currentMesh.position.y = -wave * 0.15;
        if (p >= 1) {
          this.reloadAnimActive = false;
          this.currentMesh.rotation.z = 0;
          this.currentMesh.position.y = 0;
        }
      }
    }
  }
};

// ============================================================
// ENEMIES
// ============================================================
class Enemy {
  constructor(position, type = 'soldier') {
    this.type = type;
    this.position = position.clone();
    this.dead = false;
    this.health = type === 'heavy' ? 180 : (type === 'scout' ? 60 : 100);
    this.maxHealth = this.health;
    this.speed = type === 'scout' ? 5.5 : (type === 'heavy' ? 2.5 : 3.5);
    this.damage = type === 'heavy' ? 18 : (type === 'scout' ? 8 : 12);
    this.attackRange = type === 'heavy' ? 18 : 25;
    this.fireRate = type === 'heavy' ? 1500 : (type === 'scout' ? 800 : 1100);
    this.lastAttack = 0;
    this.detectionRange = 60;
    this.aggro = false;
    this.color = type === 'heavy' ? 0x553322 : (type === 'scout' ? 0x224433 : 0x3a4a3a);
    this.scale = type === 'heavy' ? 1.25 : (type === 'scout' ? 0.85 : 1);
    this.height = 1.8 * this.scale;
    this.radius = 0.45 * this.scale;
    this.hitFlash = 0;
    this.deathTime = 0;
    this.cleanup = false;
    this.buildMesh();
  }

  buildMesh() {
    this.group = new THREE.Group();
    this.group.position.copy(this.position);
    const s = this.scale;

    // Tactical vest color depending on type
    const vestColor = this.type === 'heavy' ? 0x4a2820 : (this.type === 'scout' ? 0x2a3a2a : 0x3a3a32);
    const fatigueColor = this.type === 'heavy' ? 0x2a1a14 : (this.type === 'scout' ? 0x182818 : 0x252920);
    const skinColor = 0xc89878;
    const bootColor = 0x1a1410;
    const gloveColor = 0x141414;
    const helmetColor = this.type === 'heavy' ? 0x222226 : 0x2a2e2a;

    // ============= TORSO (more human proportions) =============
    // Lower torso (hips/belt)
    const beltMat = new THREE.MeshStandardMaterial({ color: 0x14110c, roughness: 0.85 });
    const belt = new THREE.Mesh(new THREE.BoxGeometry(0.55 * s, 0.13 * s, 0.32 * s), beltMat);
    belt.position.y = 0.95 * s;
    belt.castShadow = true;
    this.group.add(belt);

    // Mid torso (fatigues)
    const fatigueMat = new THREE.MeshStandardMaterial({ color: fatigueColor, roughness: 0.9 });
    const midTorso = new THREE.Mesh(new THREE.CapsuleGeometry(0.25 * s, 0.36 * s, 5, 10), fatigueMat);
    midTorso.scale.z = 0.78;
    midTorso.position.y = 1.28 * s;
    midTorso.castShadow = true;
    this.group.add(midTorso);

    // Upper torso (tactical vest with chest plate)
    const vestMat = new THREE.MeshStandardMaterial({ color: vestColor, roughness: 0.7, metalness: 0.05 });
    const upTorso = new THREE.Mesh(new THREE.CapsuleGeometry(0.29 * s, 0.34 * s, 5, 10), vestMat);
    upTorso.scale.z = 0.82;
    upTorso.position.y = 1.57 * s;
    upTorso.castShadow = true;
    this.group.add(upTorso);

    // Vest pouches (front)
    const pouchMat = new THREE.MeshStandardMaterial({ color: 0x1a1a14, roughness: 0.85 });
    for (let i = 0; i < 3; i++) {
      const pouch = new THREE.Mesh(
        new THREE.BoxGeometry(0.14 * s, 0.12 * s, 0.06 * s),
        pouchMat
      );
      pouch.position.set((i - 1) * 0.18 * s, 1.5 * s, 0.2 * s);
      this.group.add(pouch);
    }
    // Shoulder armor pads
    const padMat = new THREE.MeshStandardMaterial({ color: 0x1a1a14, roughness: 0.7, metalness: 0.1 });
    const padL = new THREE.Mesh(new THREE.SphereGeometry(0.15 * s, 10, 8), padMat);
    padL.scale.set(1.3, 0.65, 1.05);
    padL.position.set(-0.36 * s, 1.7 * s, 0);
    padL.castShadow = true;
    this.group.add(padL);
    const padR = padL.clone();
    padR.position.x = 0.36 * s;
    this.group.add(padR);

    // ============= NECK + HEAD =============
    const skinMat = new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.6 });
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.08 * s, 0.09 * s, 0.12 * s, 8), skinMat);
    neck.position.y = 1.84 * s;
    neck.castShadow = true;
    this.group.add(neck);

    // Head (more proportional, slightly tapered)
    const headMat = new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.6 });
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.145 * s, 14, 10), headMat);
    head.scale.set(0.9, 1.12, 0.96);
    head.position.y = 2.04 * s;
    head.castShadow = true;
    this.group.add(head);
    this.head = head;

    // Jaw / chin
    const jaw = new THREE.Mesh(new THREE.SphereGeometry(0.105 * s, 10, 8), headMat);
    jaw.scale.set(0.92, 0.55, 0.9);
    jaw.position.y = 1.92 * s;
    jaw.position.z = 0.06 * s;
    this.group.add(jaw);

    // Helmet (covers top of head)
    const helmetMat = new THREE.MeshStandardMaterial({ color: helmetColor, roughness: 0.5, metalness: 0.3 });
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.18 * s, 12, 8, 0, Math.PI * 2, 0, Math.PI / 1.6), helmetMat);
    helmet.position.y = 2.12 * s;
    helmet.castShadow = true;
    this.group.add(helmet);
    // Helmet rim
    // Tactical balaclava covering mouth/lower face
    const maskMat = new THREE.MeshStandardMaterial({ color: 0x101010, roughness: 0.85 });
    const mask = new THREE.Mesh(new THREE.SphereGeometry(0.11 * s, 10, 8), maskMat);
    mask.scale.set(1.05, 0.52, 0.56);
    mask.position.set(0, 1.95 * s, 0.14 * s);
    this.group.add(mask);

    // Low-profile eye protection; the hit flash still highlights damage.
    const visorMat = new THREE.MeshStandardMaterial({
      color: 0x263033, emissive: 0x101719, emissiveIntensity: 0.15,
      roughness: 0.28, metalness: 0.32
    });
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.22 * s, 0.055 * s, 0.035 * s), visorMat);
    visor.position.set(0, 2.05 * s, 0.15 * s);
    this.group.add(visor);
    this.visor = visor;

    // ============= ARMS =============
    const sleeveMat = new THREE.MeshStandardMaterial({ color: fatigueColor, roughness: 0.9 });
    const gloveMat = new THREE.MeshStandardMaterial({ color: gloveColor, roughness: 0.95 });

    // Upper arms (slimmer than v1)
    this.armL = new THREE.Mesh(new THREE.CapsuleGeometry(0.075 * s, 0.38 * s, 5, 8), sleeveMat);
    this.armL.position.set(-0.36 * s, 1.55 * s, 0);
    this.armL.castShadow = true;
    this.group.add(this.armL);
    this.armR = new THREE.Mesh(new THREE.CapsuleGeometry(0.075 * s, 0.38 * s, 5, 8), sleeveMat);
    this.armR.position.set(0.36 * s, 1.55 * s, 0);
    this.armR.castShadow = true;
    this.group.add(this.armR);

    // Forearms
    const fArmL = new THREE.Mesh(new THREE.CapsuleGeometry(0.067 * s, 0.32 * s, 5, 8), sleeveMat);
    fArmL.position.set(-0.36 * s, 1.18 * s, 0.05 * s);
    fArmL.castShadow = true;
    this.group.add(fArmL);
    this.fArmL = fArmL;
    const fArmR = new THREE.Mesh(new THREE.CapsuleGeometry(0.067 * s, 0.32 * s, 5, 8), sleeveMat);
    fArmR.position.set(0.36 * s, 1.18 * s, 0.05 * s);
    fArmR.castShadow = true;
    this.group.add(fArmR);
    this.fArmR = fArmR;

    // Gloved hands
    const handL = new THREE.Mesh(new THREE.SphereGeometry(0.075 * s, 8, 6), gloveMat);
    handL.scale.set(0.9, 1.1, 0.8);
    handL.position.set(-0.36 * s, 0.97 * s, 0.06 * s);
    this.group.add(handL);
    const handR = new THREE.Mesh(new THREE.SphereGeometry(0.075 * s, 8, 6), gloveMat);
    handR.scale.set(0.9, 1.1, 0.8);
    handR.position.set(0.36 * s, 0.97 * s, 0.06 * s);
    this.group.add(handR);

    // ============= LEGS =============
    const pantsMat = new THREE.MeshStandardMaterial({ color: fatigueColor, roughness: 0.92 });
    const bootMat = new THREE.MeshStandardMaterial({ color: bootColor, roughness: 0.6, metalness: 0.1 });

    // Upper leg
    this.legL = new THREE.Mesh(new THREE.CapsuleGeometry(0.095 * s, 0.38 * s, 5, 8), pantsMat);
    this.legL.position.set(-0.13 * s, 0.65 * s, 0);
    this.legL.castShadow = true;
    this.group.add(this.legL);
    this.legR = new THREE.Mesh(new THREE.CapsuleGeometry(0.095 * s, 0.38 * s, 5, 8), pantsMat);
    this.legR.position.set(0.13 * s, 0.65 * s, 0);
    this.legR.castShadow = true;
    this.group.add(this.legR);

    // Knee pads
    const kneeMat = new THREE.MeshStandardMaterial({ color: 0x1a1a14, roughness: 0.6, metalness: 0.2 });
    const kneeL = new THREE.Mesh(new THREE.SphereGeometry(0.09 * s, 8, 6), kneeMat);
    kneeL.scale.set(1.05, 0.55, 1.1);
    kneeL.position.set(-0.13 * s, 0.42 * s, 0.02 * s);
    this.group.add(kneeL);
    const kneeR = kneeL.clone();
    kneeR.position.x = 0.13 * s;
    this.group.add(kneeR);

    // Lower leg / shin
    const shinL = new THREE.Mesh(new THREE.CapsuleGeometry(0.08 * s, 0.31 * s, 5, 8), pantsMat);
    shinL.position.set(-0.13 * s, 0.22 * s, 0);
    shinL.castShadow = true;
    this.group.add(shinL);
    this.shinL = shinL;
    const shinR = new THREE.Mesh(new THREE.CapsuleGeometry(0.08 * s, 0.31 * s, 5, 8), pantsMat);
    shinR.position.set(0.13 * s, 0.22 * s, 0);
    shinR.castShadow = true;
    this.group.add(shinR);
    this.shinR = shinR;

    // Boots
    const bootL = new THREE.Mesh(new THREE.BoxGeometry(0.18 * s, 0.12 * s, 0.28 * s), bootMat);
    bootL.position.set(-0.13 * s, 0.06 * s, 0.04 * s);
    bootL.castShadow = true;
    this.group.add(bootL);
    this.bootL = bootL;
    const bootR = new THREE.Mesh(new THREE.BoxGeometry(0.18 * s, 0.12 * s, 0.28 * s), bootMat);
    bootR.position.set(0.13 * s, 0.06 * s, 0.04 * s);
    bootR.castShadow = true;
    this.group.add(bootR);
    this.bootR = bootR;

    // ============= GUN (held in both hands forward) =============
    const gun = new THREE.Group();
    const gunBody = new THREE.Mesh(
      new THREE.BoxGeometry(0.06 * s, 0.08 * s, 0.55 * s),
      new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.55, metalness: 0.6 })
    );
    gun.add(gunBody);
    const gunBarrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.02 * s, 0.02 * s, 0.25 * s, 6),
      new THREE.MeshStandardMaterial({
        color: 0x080808,
        metalness: 0.85,
        emissive: 0xffaa44,
        emissiveIntensity: 0,
      })
    );
    gunBarrel.rotation.x = Math.PI / 2;
    gunBarrel.position.z = -0.4 * s;
    gun.add(gunBarrel);
    const gunMag = new THREE.Mesh(
      new THREE.BoxGeometry(0.05 * s, 0.14 * s, 0.07 * s),
      new THREE.MeshStandardMaterial({ color: 0x222, roughness: 0.7 })
    );
    gunMag.position.y = -0.12 * s;
    gun.add(gunMag);
    gun.position.set(0.18 * s, 1.35 * s, 0.35 * s);
    gun.castShadow = true;
    this.group.add(gun);
    this.gun = gun;

    // ============= HIT MESH (invisible collider for raycasts) =============
    const hitGeo = new THREE.BoxGeometry(0.7 * s, 2.25 * s, 0.5 * s);
    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    this.hitMesh = new THREE.Mesh(hitGeo, hitMat);
    this.hitMesh.position.y = 1.12 * s;
    this.hitMesh.userData.enemy = this;
    this.group.add(this.hitMesh);

    this.group.traverse((object) => {
      if (object instanceof THREE.Mesh) object.castShadow = false;
    });
    Game.scene.add(this.group);
  }

  takeDamage(amount, headshot) {
    if (this.dead) return;
    this.health -= amount;
    this.hitFlash = 0.1;
    Game.score += headshot ? 25 : 10;
    if (this.health <= 0) this.die(headshot);
    UI.update();
  }

  die(headshot) {
    if (this.dead) return;
    this.dead = true;
    Game.kills++;
    Game.score += this.type === 'heavy' ? 150 : (this.type === 'scout' ? 75 : 100);
    if (headshot) Game.score += 50;
    Game.enemiesAlive--;
    this.deathTime = Game.clock.getElapsedTime();
    Audio.play('enemy_die');
    UI.killFeed('YOU', this.type.toUpperCase(), Game.player.weapon.name);
    UI.scorePopup('+' + (this.type === 'heavy' ? 150 : (this.type === 'scout' ? 75 : 100)) + (headshot ? ' HEADSHOT' : ''));

    // Kill streak tracking (CoD-style)
    if (Game.player) Game.player.registerKill(headshot);

    UI.update();

    this.fallAxis = Math.random() > 0.5 ? 1 : -1;
    this.fallProgress = 0;

    const r = Math.random();
    if (r < 0.4) Game.pickups.push(new Pickup(this.position.clone(), 'health'));
    else if (r < 0.7) Game.pickups.push(new Pickup(this.position.clone(), 'ammo'));
    else if (r < 0.85) Game.pickups.push(new Pickup(this.position.clone(), 'armor'));

    Effects.bloodSplat(this.group.position.clone().add(new THREE.Vector3(0, 1, 0)), 30);
    setTimeout(() => checkWaveEnd(), 100);
  }

  update(dt) {
    // In peer mode, host owns enemy AI — skip local update logic, just do visual decay
    if (Net.enabled && Net.isPeer) {
      if (this.hitFlash > 0) {
        this.hitFlash -= dt;
      }
      return;
    }

    if (this.dead) {
      this.fallProgress = Math.min(1, this.fallProgress + dt * 2.5);
      this.group.rotation.z = this.fallAxis * (Math.PI / 2) * this.fallProgress;
      this.group.position.y = this.position.y - 0.5 * this.fallProgress;
      const elapsed = Game.clock.getElapsedTime() - this.deathTime;
      if (elapsed > 8) this.cleanup = true;
      if (elapsed > 6) {
        this.group.traverse(o => {
          if (o.material) {
            o.material.transparent = true;
            o.material.opacity = Math.max(0, 1 - (elapsed - 6) / 2);
          }
        });
      }
      return;
    }

    if (this.hitFlash > 0) {
      this.hitFlash -= dt;
      this.visor.material.emissiveIntensity = 6;
    } else {
      this.visor.material.emissiveIntensity = 1;
    }

    const dx = Game.player.position.x - this.position.x;
    const dz = Game.player.position.z - this.position.z;
    const dist = Math.sqrt(dx*dx + dz*dz);

    if (dist < this.detectionRange) this.aggro = true;

    const targetYaw = Math.atan2(dx, dz);
    this.group.rotation.y = targetYaw;

    // ============= AIMING POSE =============
    // When aggro and within attack range, raise the gun + track player vertically
    const aiming = this.aggro && dist < this.attackRange + 4;
    const dy = (Game.player.position.y + 1.4) - (this.position.y + 1.35); // gun-to-player-chest delta
    const targetPitch = aiming ? Math.atan2(dy, dist) : 0;
    // Smooth pitch tracking
    this.aimPitch = (this.aimPitch || 0) + (targetPitch - (this.aimPitch || 0)) * Math.min(1, dt * 8);

    // Recoil decay
    this.recoilKick = Math.max(0, (this.recoilKick || 0) - dt * 4);
    this.muzzleFlashTimer = Math.max(0, (this.muzzleFlashTimer || 0) - dt * 1);

    // Gun group pose: forward + up when aiming
    if (this.gun) {
      const baseY = 1.35 * this.scale;
      const baseZ = 0.35 * this.scale;
      // When aiming, push gun forward/up like shouldering
      const aimFwd = aiming ? 0.08 * this.scale : 0;
      const aimUp = aiming ? 0.08 * this.scale : 0;
      // Recoil pulls back in Z and adds upward kick
      const rZ = this.recoilKick * 0.12 * this.scale;
      const rRot = this.recoilKick * 0.4;

      this.gun.position.set(
        0.18 * this.scale,
        baseY + aimUp,
        baseZ + aimFwd + rZ
      );
      this.gun.rotation.x = -this.aimPitch + rRot;
    }
    // Arms follow gun: raise both when aiming
    if (this.armR && this.armL) {
      const armPitchTarget = aiming ? -1.4 - this.aimPitch : 0;
      this.armR.rotation.x = (this.armR.rotation.x || 0) + (armPitchTarget - (this.armR.rotation.x || 0)) * Math.min(1, dt * 8);
      this.armL.rotation.x = (this.armL.rotation.x || 0) + (armPitchTarget * 0.7 - (this.armL.rotation.x || 0)) * Math.min(1, dt * 8);
    }

    // Head tracking — slight tilt toward player vertical
    if (this.head) {
      const headYaw = 0; // already covered by group rotation
      const headPitch = aiming ? -this.aimPitch * 0.5 : 0;
      this.head.rotation.x = (this.head.rotation.x || 0) + (headPitch - (this.head.rotation.x || 0)) * Math.min(1, dt * 6);
    }

    // Muzzle glow on the gun barrel during firing
    if (this.muzzleFlashTimer > 0 && this.gun && this.gun.children.length) {
      const barrelMaterial = this.gun.children[1].material;
      if (barrelMaterial instanceof THREE.MeshStandardMaterial) {
        barrelMaterial.emissiveIntensity = this.muzzleFlashTimer * 12;
      }
    } else if (this.gun?.children[1]?.material instanceof THREE.MeshStandardMaterial) {
      this.gun.children[1].material.emissiveIntensity = 0;
    }

    if (this.aggro) {
      // Initialize strafe state
      if (this.strafeT === undefined) {
        this.strafeT = Math.random() * 4;
        this.strafeDir = Math.random() > 0.5 ? 1 : -1;
      }
      this.strafeT -= dt;
      if (this.strafeT < 0) {
        // Periodically reverse strafe direction (3-5s intervals)
        this.strafeT = 2 + Math.random() * 2;
        this.strafeDir *= -1;
      }

      let moveX = 0, moveZ = 0;
      let walking = false;

      if (dist > this.attackRange - 4) {
        // Approach
        moveX = (dx / dist) * this.speed * dt;
        moveZ = (dz / dist) * this.speed * dt;
        walking = true;
      } else if (dist < this.attackRange - 6) {
        // Too close, back up while strafing
        moveX = -(dx / dist) * this.speed * 0.4 * dt;
        moveZ = -(dz / dist) * this.speed * 0.4 * dt;
        // Add strafe component perpendicular to player
        moveX += -(dz / dist) * this.speed * 0.5 * this.strafeDir * dt;
        moveZ += (dx / dist) * this.speed * 0.5 * this.strafeDir * dt;
        walking = true;
      } else {
        // In sweet spot — strafe sideways while shooting
        moveX = -(dz / dist) * this.speed * 0.6 * this.strafeDir * dt;
        moveZ = (dx / dist) * this.speed * 0.6 * this.strafeDir * dt;
        walking = true;
      }

      const newX = this.position.x + moveX;
      const newZ = this.position.z + moveZ;
      let blocked = false;
      for (const obs of getNearbyObstacles(newX, newZ, this.radius)) {
        const box = obs.userData.bbox;
        if (newX > box.min.x - this.radius && newX < box.max.x + this.radius &&
            newZ > box.min.z - this.radius && newZ < box.max.z + this.radius &&
            box.min.y < 2 && box.max.y > 0) {
          blocked = true; break;
        }
      }
      if (!blocked) {
        this.position.x = newX;
        this.position.z = newZ;
      } else {
        // Reverse strafe direction on block
        this.strafeDir *= -1;
        walking = false;
      }

      // Walk leg animation (don't override arm pose — aiming code owns arms)
      if (walking) {
        const t = Game.clock.getElapsedTime() * 6;
        this.legL.rotation.x = Math.sin(t) * 0.35;
        this.legR.rotation.x = -Math.sin(t) * 0.35;
        if (this.shinL) this.shinL.rotation.x = Math.max(0, Math.sin(t) * 0.2);
        if (this.shinR) this.shinR.rotation.x = Math.max(0, -Math.sin(t) * 0.2);
      } else {
        this.legL.rotation.x *= 0.85;
        this.legR.rotation.x *= 0.85;
        if (this.shinL) this.shinL.rotation.x *= 0.85;
        if (this.shinR) this.shinR.rotation.x *= 0.85;
      }

      this.position.x = Math.max(Game.worldBox.min + this.radius, Math.min(Game.worldBox.max - this.radius, this.position.x));
      this.position.z = Math.max(Game.worldBox.min + this.radius, Math.min(Game.worldBox.max - this.radius, this.position.z));

      // Ground snap: keep feet on terrain or raised platforms
      this.position.y = groundHeightAt(this.position.x, this.position.z, this.radius);
      this.group.position.copy(this.position);

      const now = performance.now();
      if (dist < this.attackRange && now - this.lastAttack > this.fireRate) {
        // Jitter the fire timing slightly so it feels human, not metronomic
        this.lastAttack = now + (Math.random() - 0.5) * 150;
        this.attack();
      }
    }
  }

  attack() {
    const origin = this.gun.getWorldPosition(new THREE.Vector3());
    const target = Game.player.position.clone();
    target.y += 1.4; // aim center mass
    const dir = target.clone().sub(origin);
    const targetDist = dir.length();
    dir.normalize();
    const ray = new THREE.Raycaster(origin, dir, 0.5, targetDist);
    for (const obs of Game.obstacles) {
      if (!obs.userData.collidable) continue;
      const hit = ray.intersectObject(obs, false);
      if (hit.length) return;
    }

    // Visual recoil — kick the gun arm back briefly
    this.recoilKick = 0.18;
    this.muzzleFlashTimer = 0.08;

    Effects.muzzleFlashAt(origin);
    Audio.play(this.type === 'heavy' ? 'shoot_shotgun' : 'shoot_rifle');

    const baseHit = Math.max(0.25, 0.85 - targetDist / 80);
    if (Math.random() < baseHit) {
      // Send the direction FROM enemy TO player (so the player can show direction back to attacker)
      const fromDir = this.position.clone().sub(Game.player.position).setY(0).normalize();
      Game.player.takeDamage(this.damage, fromDir);
    }
    // Tracer originating from the gun's actual world position
    Effects.tracer(origin, target.clone(), 0xffaa44);
  }

  remove() {
    Game.scene.remove(this.group);
    this.group.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
  }
}

// ============================================================
// PICKUPS
// ============================================================
class Pickup {
  constructor(pos, type) {
    this.position = pos.clone();
    this.position.y = 0.4;
    this.type = type;
    this.spinT = 0;

    let color, geom;
    if (type === 'health') {
      color = 0xff4444;
      geom = new THREE.BoxGeometry(0.4, 0.4, 0.4);
    } else if (type === 'armor') {
      color = 0x44aaff;
      geom = new THREE.BoxGeometry(0.4, 0.5, 0.3);
    } else if (type === 'intel') {
      color = 0x55ffe5;
      geom = new THREE.OctahedronGeometry(0.38, 0);
    } else {
      color = 0xffcc44;
      geom = new THREE.BoxGeometry(0.5, 0.25, 0.3);
    }
    this.color = color;
    this.mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({
      color, emissive: color, emissiveIntensity: type === 'intel' ? 1.8 : 0.5, roughness: 0.4
    }));
    this.mesh.position.copy(this.position);
    this.mesh.castShadow = true;
    Game.scene.add(this.mesh);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.5, 0.7, 16),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: type === 'intel' ? 0.8 : 0.4,
        side: THREE.DoubleSide,
      })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.05;
    this.mesh.add(ring);
  }
  update(dt) {
    this.spinT += dt;
    this.mesh.rotation.y = this.spinT * 2;
    this.mesh.position.y = this.position.y + Math.sin(this.spinT * 3) * 0.15;
  }
  collect(player) {
    Audio.play('pickup');
    if (this.type === 'intel') {
      Game.intelRecovered++;
      Game.score += 500;
      UI.scorePopup('+500 FIELD INTEL');
      checkWaveEnd();
    } else if (this.type === 'health') player.heal(35);
    else if (this.type === 'armor') player.addArmor(40);
    else {
      const w = player.currentWeapon;
      const wp = player.weapons[w];
      player.addAmmo(w, wp.magSize * 2);
    }
    UI.update();
  }
}

// ============================================================
// EFFECTS
// ============================================================
const Effects = createEffects(Game, Audio);

const OBSTACLE_CELL_SIZE = 20;
const obstacleGrid = new Map<string, THREE.Object3D[]>();
let obstacleQueryId = 0;

function buildObstacleGrid(): void {
  obstacleGrid.clear();
  for (const obstacle of Game.obstacles) {
    const box = obstacle.userData.bbox;
    if (!obstacle.userData.collidable || !box) continue;

    const minCellX = Math.floor(box.min.x / OBSTACLE_CELL_SIZE);
    const maxCellX = Math.floor(box.max.x / OBSTACLE_CELL_SIZE);
    const minCellZ = Math.floor(box.min.z / OBSTACLE_CELL_SIZE);
    const maxCellZ = Math.floor(box.max.z / OBSTACLE_CELL_SIZE);
    for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
      for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ++) {
        const key = `${cellX},${cellZ}`;
        const cell = obstacleGrid.get(key);
        if (cell) cell.push(obstacle);
        else obstacleGrid.set(key, [obstacle]);
      }
    }
  }
}

function getNearbyObstacles(x: number, z: number, radius = 0): THREE.Object3D[] {
  const nearby: THREE.Object3D[] = [];
  const queryId = ++obstacleQueryId;
  const minCellX = Math.floor((x - radius) / OBSTACLE_CELL_SIZE);
  const maxCellX = Math.floor((x + radius) / OBSTACLE_CELL_SIZE);
  const minCellZ = Math.floor((z - radius) / OBSTACLE_CELL_SIZE);
  const maxCellZ = Math.floor((z + radius) / OBSTACLE_CELL_SIZE);
  for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
    for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ++) {
      const cell = obstacleGrid.get(`${cellX},${cellZ}`);
      if (!cell) continue;
      for (const obstacle of cell) {
        if (obstacle.userData.lastSpatialQuery === queryId) continue;
        obstacle.userData.lastSpatialQuery = queryId;
        nearby.push(obstacle);
      }
    }
  }
  return nearby;
}

// ============================================================
// LEVEL
// ============================================================
// ============================================================
// GROUND HEIGHT — find the highest walkable surface at (x,z)
// Used for Y-snapping enemies and players so nothing floats
// ============================================================
function groundHeightAt(x, z, radius) {
  let highest = 0; // ground baseline
  if (!Game.obstacles) return highest;
  for (const obs of getNearbyObstacles(x, z, radius)) {
    const box = obs.userData.bbox;
    if (!box) continue;
    // Only consider obstacles low enough to walk on (max ~1.5m tall)
    // and that the (x,z) point is within
    if (box.max.y > 2.5) continue;
    if (x > box.min.x - radius && x < box.max.x + radius &&
        z > box.min.z - radius && z < box.max.z + radius) {
      if (box.max.y > highest) highest = box.max.y;
    }
  }
  return highest;
}

function buildLevel() {
  const wx = Game.weather || { isNight: false, fogLevel: 0.5, isRaining: false };

  // Determine darkness for streetlight activation
  // Lights ON when: night, or any rain, or fog, or overcast
  const isDark = wx.isNight ||
                 wx.isRaining ||
                 (wx.condition && /FOG|OVERCAST|RIME/.test(wx.condition));
  Game.streetLightsOn = isDark;
  Game.streetLights = []; // for ambient glow / minimap

  // Sky color
  let skyColor;
  if (wx.isNight) {
    skyColor = wx.isRaining ? 0x1c2938 : 0x202d48;
  } else {
    if (wx.condition === 'OVERCAST' || wx.isRaining) skyColor = 0x91a9bb;
    else if (wx.condition === 'FOG' || wx.condition === 'RIME FOG') skyColor = 0xaebec3;
    else if (wx.condition === 'PARTLY CLOUDY') skyColor = 0x83c1e9;
    else skyColor = 0x61b8f5;
  }

  Game.scene.background = new THREE.Color(skyColor);
  const fogStart = wx.fogLevel > 1 ? 24 : 36;
  const fogEnd = wx.fogLevel > 1 ? 135 : (wx.fogLevel > 0.7 ? 165 : 210);
  Game.scene.fog = new THREE.Fog(skyColor, fogStart, fogEnd);

  // ============= LIGHTING =============
  const hemiSky = wx.isNight ? 0x536d9a : 0x9ac4ea;
  const hemiGround = wx.isNight ? 0x252535 : 0x51483e;
  const hemi = new THREE.HemisphereLight(hemiSky, hemiGround, wx.isNight ? 0.75 : 1.2);
  Game.scene.add(hemi);

  const ambient = new THREE.AmbientLight(wx.isNight ? 0x52617f : 0x8999a8, wx.isNight ? 0.72 : 0.78);
  Game.scene.add(ambient);

  const sunColor = wx.isNight ? 0x97b1ee : (wx.isRaining ? 0xd0d8e0 : 0xfff0d0);
  const sunIntensity = wx.isNight ? 0.55 : (wx.isRaining ? 1.2 : 1.65);
  const sun = new THREE.DirectionalLight(sunColor, sunIntensity);
  sun.position.set(40, 80, 30);
  sun.castShadow = true;
  sun.shadow.mapSize.width = Device.isMobile ? 1024 : 1536;
  sun.shadow.mapSize.height = Device.isMobile ? 1024 : 1536;
  sun.shadow.camera.left = -100;
  sun.shadow.camera.right = 100;
  sun.shadow.camera.top = 100;
  sun.shadow.camera.bottom = -100;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 200;
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.04;
  Game.scene.add(sun);
  Game.renderDirty = true;

  // ============= GROUND (Asphalt with road markings) =============
  const groundColor = wx.isNight ? 0x3b4352 : (wx.isRaining ? 0x4d5663 : 0x606974);
  const groundMat = new THREE.MeshStandardMaterial({
    color: groundColor,
    roughness: wx.isRaining ? 0.55 : 0.95,
    metalness: wx.isRaining ? 0.18 : 0.02,
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  Game.scene.add(ground);

  // Road network — main streets running N-S and E-W
  const roadMat = new THREE.MeshStandardMaterial({
    color: wx.isNight ? 0x303641 : (wx.isRaining ? 0x353b45 : 0x414751),
    roughness: 0.9,
    metalness: wx.isRaining ? 0.12 : 0.05,
  });
  const mkRoad = (w, d, x, z, ry = 0) => {
    const r = new THREE.Mesh(new THREE.PlaneGeometry(w, d), roadMat);
    r.rotation.x = -Math.PI / 2;
    r.rotation.z = ry;
    r.position.set(x, 0.005, z);
    r.receiveShadow = true;
    Game.scene.add(r);
  };
  mkRoad(14, 200, 0, 0);     // main N-S road
  mkRoad(14, 200, 0, 0, Math.PI/2);  // main E-W road (rotated plane)
  mkRoad(8, 100, -50, -25);  // side road
  mkRoad(8, 100, 50, 25);    // side road

  // Lane markings (yellow center stripes)
  const stripeMat = new THREE.MeshStandardMaterial({ color: 0xddc060, roughness: 0.8 });
  for (let i = -90; i < 90; i += 6) {
    const s = new THREE.Mesh(new THREE.PlaneGeometry(0.25, 3), stripeMat);
    s.rotation.x = -Math.PI / 2;
    s.position.set(0, 0.012, i);
    Game.scene.add(s);
    const s2 = new THREE.Mesh(new THREE.PlaneGeometry(3, 0.25), stripeMat);
    s2.rotation.x = -Math.PI / 2;
    s2.position.set(i, 0.012, 0);
    Game.scene.add(s2);
  }

  // Sidewalks — concrete strips along buildings
  const sidewalkMat = new THREE.MeshStandardMaterial({ color: 0x52524e, roughness: 0.95 });
  const mkSidewalk = (w, d, x, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.12, d), sidewalkMat);
    m.position.set(x, 0.06, z);
    m.receiveShadow = true;
    Game.scene.add(m);
  };

  // ============= BUILDINGS / WAREHOUSES =============
  // Each entry: type, position, dims, color
  const buildings = [];

  // helper to register building obstacle
  const addBuilding = (cfg) => {
    buildings.push(cfg);
  };

  // City layout — mix of warehouses, offices, shops
  // WAREHOUSES (large, single-story, industrial)
  addBuilding({ type: 'warehouse', x: -38, z: -40, w: 26, d: 22, h: 9, color: 0x5a5048, roof: 0x3a342c, sign: 'WAREHOUSE 7' });
  addBuilding({ type: 'warehouse', x: 42, z: -42, w: 30, d: 24, h: 10, color: 0x4a4a4e, roof: 0x2a2a2e, sign: 'CARGO DEPOT' });
  addBuilding({ type: 'warehouse', x: 48, z: 45, w: 28, d: 26, h: 11, color: 0x6a5440, roof: 0x3c2e22, sign: 'IMPORTS CO' });
  addBuilding({ type: 'warehouse', x: -45, z: 48, w: 24, d: 28, h: 9, color: 0x4f5258, roof: 0x2f3236, sign: 'STORAGE 12' });

  // OFFICE BUILDINGS (taller)
  addBuilding({ type: 'office', x: -22, z: 0, w: 12, d: 12, h: 22, color: 0x44485a });
  addBuilding({ type: 'office', x: 22, z: 0, w: 14, d: 12, h: 26, color: 0x3a4250 });
  addBuilding({ type: 'office', x: 0, z: -22, w: 14, d: 10, h: 18, color: 0x4a4248 });
  addBuilding({ type: 'office', x: 0, z: 22, w: 12, d: 12, h: 20, color: 0x3e4250 });

  // SHOPS / SMALL BUILDINGS
  addBuilding({ type: 'shop', x: -72, z: 0, w: 10, d: 16, h: 6, color: 0x6e4838, sign: 'DINER' });
  addBuilding({ type: 'shop', x: 72, z: 0, w: 10, d: 16, h: 6, color: 0x584a3a, sign: 'GUNS & GEAR' });
  addBuilding({ type: 'shop', x: 0, z: -75, w: 18, d: 8, h: 5, color: 0x4a5a44, sign: 'AUTO SHOP' });
  addBuilding({ type: 'shop', x: 0, z: 75, w: 18, d: 8, h: 5, color: 0x6a4a4a, sign: 'PHARMACY' });

  Game.buildings = buildings;

  for (const b of buildings) {
    buildBuilding(b, wx, isDark);
  }

  // ============= OUTER WALLS (perimeter) =============
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x3a3530, roughness: 0.85 });
  const makeWall = (w, h, d, x, y, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wallMat);
    m.position.set(x, y, z);
    m.castShadow = true; m.receiveShadow = true;
    m.userData.collidable = true;
    m.userData.bbox = new THREE.Box3().setFromObject(m);
    Game.scene.add(m);
    Game.obstacles.push(m);
  };
  makeWall(200, 8, 2, 0, 4, -100);
  makeWall(200, 8, 2, 0, 4, 100);
  makeWall(2, 8, 200, -100, 4, 0);
  makeWall(2, 8, 200, 100, 4, 0);

  // ============= PROPS (cars, dumpsters, crates, barrels, cones) =============
  buildCityProps(buildings, wx);

  // ============= STREET LIGHTS =============
  // Smart placement along roads, light up only when dark
  buildStreetLights(isDark);

  // ============= TRAFFIC LIGHTS / SIGNS =============
  buildSigns(isDark);

  // ============= DISTANT SKYLINE =============
  buildSkyline(wx);

  // ============= WEATHER PARTICLES =============
  if (wx.isRaining && wx.rainIntensity > 0) {
    Game.rainSystem = new RainSystem(
      Game.scene,
      wx.rainIntensity,
      wx.snow,
      Device.isMobile ? 900 : 1800,
    );
  }

  buildCar(3, 0, 0, 0x2876bd);
  populateCityPedestrians();
  buildObstacleGrid();
  Game.renderer.shadowMap.needsUpdate = true;
  updateActiveStreetLights(true);
}

const MAX_ACTIVE_STREET_LIGHTS = 6;
const streetLightWorldPosition = new THREE.Vector3();
let nextStreetLightUpdate = 0;

function updateActiveStreetLights(force = false): void {
  const lights = Game.streetLights || [];
  if (!force && performance.now() < nextStreetLightUpdate) return;
  nextStreetLightUpdate = performance.now() + 500;

  const playerPosition = Game.player?.position;
  if (!playerPosition || !Game.streetLightsOn) {
    for (const light of lights) light.visible = false;
    return;
  }

  const nearest: Array<{ light: THREE.PointLight; distanceSquared: number }> = [];
  for (const light of lights) {
    light.getWorldPosition(streetLightWorldPosition);
    const distanceX = streetLightWorldPosition.x - playerPosition.x;
    const distanceZ = streetLightWorldPosition.z - playerPosition.z;
    const distanceSquared = distanceX * distanceX + distanceZ * distanceZ;
    let insertAt = nearest.findIndex((entry) => distanceSquared < entry.distanceSquared);
    if (insertAt < 0) insertAt = nearest.length;
    if (insertAt >= MAX_ACTIVE_STREET_LIGHTS) continue;
    nearest.splice(insertAt, 0, { light, distanceSquared });
    if (nearest.length > MAX_ACTIVE_STREET_LIGHTS) nearest.pop();
  }

  const activeLights = new Set(nearest.map((entry) => entry.light));
  for (const light of lights) light.visible = activeLights.has(light);
}

// ============================================================
// BUILDING BUILDER — handles warehouses, offices, shops
// ============================================================
function buildBuilding(b, wx, isDark) {
  const group = new THREE.Group();

  if (b.type === 'warehouse') {
    // Concrete walls with corrugated metal accents
    const wallMat = new THREE.MeshStandardMaterial({
      color: b.color, roughness: 0.85, metalness: 0.05
    });
    const body = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.h, b.d), wallMat);
    body.position.set(b.x, b.h/2, b.z);
    body.castShadow = true; body.receiveShadow = true;
    body.userData.collidable = true;
    Game.scene.add(body);
    body.userData.bbox = new THREE.Box3().setFromObject(body);
    Game.obstacles.push(body);

    // Corrugated metal stripes on side
    const stripeMat = new THREE.MeshStandardMaterial({ color: 0x363a3e, roughness: 0.7, metalness: 0.4 });
    for (let i = 0; i < Math.floor(b.w / 1.2); i++) {
      const s = new THREE.Mesh(new THREE.BoxGeometry(0.05, b.h * 0.7, 0.06), stripeMat);
      s.position.set(b.x - b.w/2 + 0.6 + i * 1.2, b.h * 0.45, b.z + b.d/2 + 0.05);
      Game.scene.add(s);
    }

    // Pitched roof
    const roofMat = new THREE.MeshStandardMaterial({ color: b.roof, roughness: 0.7, metalness: 0.3 });
    const roof = new THREE.Mesh(new THREE.BoxGeometry(b.w + 0.6, 0.4, b.d + 0.6), roofMat);
    roof.position.set(b.x, b.h + 0.2, b.z);
    roof.receiveShadow = true; roof.castShadow = true;
    Game.scene.add(roof);

    // Rooftop AC units
    for (let i = 0; i < 2; i++) {
      const ac = new THREE.Mesh(
        new THREE.BoxGeometry(2, 1.2, 1.5),
        new THREE.MeshStandardMaterial({ color: 0x6a6a6e, roughness: 0.6, metalness: 0.4 })
      );
      ac.position.set(b.x + (i ? 4 : -4), b.h + 1.0, b.z - 2);
      ac.castShadow = true;
      Game.scene.add(ac);
    }

    // Loading dock (large garage door)
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x4a4035, roughness: 0.8 });
    const door = new THREE.Mesh(new THREE.BoxGeometry(4.5, 4.5, 0.15), doorMat);
    door.position.set(b.x, 2.25, b.z + b.d/2 + 0.08);
    Game.scene.add(door);
    // Door horizontal stripes
    for (let i = 0; i < 5; i++) {
      const stripe = new THREE.Mesh(
        new THREE.BoxGeometry(4.5, 0.04, 0.02),
        new THREE.MeshStandardMaterial({ color: 0x2a2520, roughness: 0.6 })
      );
      stripe.position.set(b.x, 0.5 + i * 0.85, b.z + b.d/2 + 0.16);
      Game.scene.add(stripe);
    }

    // Loading dock platform
    const dock = new THREE.Mesh(
      new THREE.BoxGeometry(8, 1.2, 2.5),
      new THREE.MeshStandardMaterial({ color: 0x4a4a4a, roughness: 0.95 })
    );
    dock.position.set(b.x, 0.6, b.z + b.d/2 + 1.45);
    dock.castShadow = true; dock.receiveShadow = true;
    dock.userData.collidable = true;
    Game.scene.add(dock);
    dock.userData.bbox = new THREE.Box3().setFromObject(dock);
    Game.obstacles.push(dock);

    // Industrial wall lights (illuminate at dark)
    for (let i = -1; i <= 1; i += 2) {
      const lamp = new THREE.Mesh(
        new THREE.ConeGeometry(0.3, 0.4, 8, 1, true),
        new THREE.MeshStandardMaterial({
          color: 0x222, roughness: 0.5, metalness: 0.5,
          emissive: isDark ? 0xffaa55 : 0x000000,
          emissiveIntensity: isDark ? 1.5 : 0,
          side: THREE.DoubleSide
        })
      );
      lamp.position.set(b.x + i * (b.w * 0.4), b.h - 0.8, b.z + b.d/2 + 0.15);
      lamp.rotation.x = Math.PI / 2.5;
      Game.scene.add(lamp);

      if (isDark) {
        const light = new THREE.PointLight(0xffaa55, 1.0, 16, 1.5);
        light.position.set(b.x + i * (b.w * 0.4), b.h - 1.0, b.z + b.d/2 + 1.0);
        light.visible = false;
        Game.scene.add(light);
        Game.streetLights.push(light);
      }
    }

    // Ventilation pipes
    const pipeMat = new THREE.MeshStandardMaterial({ color: 0x6a6e72, roughness: 0.6, metalness: 0.5 });
    const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, b.h * 0.7, 8), pipeMat);
    pipe.position.set(b.x + b.w/2 + 0.3, b.h * 0.45, b.z - b.d/4);
    pipe.castShadow = true;
    Game.scene.add(pipe);

    // Sign on building
    if (b.sign) {
      makeSign(b.sign, b.x, b.h - 1.5, b.z + b.d/2 + 0.12, b.w * 0.6, 1.2, isDark);
    }

  } else if (b.type === 'office') {
    const mat = new THREE.MeshStandardMaterial({ color: b.color, roughness: 0.7, metalness: 0.1 });
    const m = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.h, b.d), mat);
    m.position.set(b.x, b.h/2, b.z);
    m.castShadow = true; m.receiveShadow = true;
    m.userData.collidable = true;
    Game.scene.add(m);
    m.userData.bbox = new THREE.Box3().setFromObject(m);
    Game.obstacles.push(m);

    // Vertical concrete columns to break up surfaces
    const colMat = new THREE.MeshStandardMaterial({ color: 0x2a2c34, roughness: 0.85 });
    const cols = [-b.w*0.35, 0, b.w*0.35];
    for (const cx of cols) {
      for (let side of [-1, 1]) {
        const c = new THREE.Mesh(new THREE.BoxGeometry(0.4, b.h, 0.2), colMat);
        c.position.set(b.x + cx, b.h/2, b.z + side * (b.d/2 + 0.05));
        Game.scene.add(c);
      }
    }
    // Ground floor band
    const band = new THREE.Mesh(
      new THREE.BoxGeometry(b.w + 0.1, 0.3, b.d + 0.1),
      new THREE.MeshStandardMaterial({ color: 0x222, roughness: 0.9 })
    );
    band.position.set(b.x, 3, b.z);
    Game.scene.add(band);

    // Windows (multiple floors, varied lighting)
    const winColorOn = 0xffd590;
    const winColorOff = 0x3a3a44;
    for (let yi = 1; yi < Math.floor(b.h / 3); yi++) {
      for (let side of [0, 1, 2, 3]) {
        for (let xi = 0; xi < 3; xi++) {
          if (Math.random() > 0.92) continue;
          const lit = isDark ? Math.random() > 0.4 : Math.random() > 0.7;
          const winMat = new THREE.MeshStandardMaterial({
            color: lit ? winColorOn : winColorOff,
            emissive: lit ? 0xffaa55 : 0x000000,
            emissiveIntensity: lit ? (isDark ? 1.5 : 0.5) : 0,
            roughness: 0.3,
            metalness: 0.4,
          });
          const win = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.5), winMat);
          const sx = (xi - 1) * (side % 2 === 0 ? b.w * 0.3 : b.d * 0.3);
          if (side === 0) win.position.set(b.x + sx, yi * 3 + 1, b.z + b.d/2 + 0.06);
          else if (side === 1) { win.position.set(b.x + sx, yi * 3 + 1, b.z - b.d/2 - 0.06); win.rotation.y = Math.PI; }
          else if (side === 2) { win.position.set(b.x + b.w/2 + 0.06, yi * 3 + 1, b.z + sx); win.rotation.y = Math.PI/2; }
          else { win.position.set(b.x - b.w/2 - 0.06, yi * 3 + 1, b.z + sx); win.rotation.y = -Math.PI/2; }
          Game.scene.add(win);
        }
      }
    }

    // Rooftop water tank
    const tank = new THREE.Mesh(
      new THREE.CylinderGeometry(1.2, 1.2, 2, 12),
      new THREE.MeshStandardMaterial({ color: 0x3a2a1a, roughness: 0.85 })
    );
    tank.position.set(b.x + b.w/4, b.h + 1, b.z + b.d/4);
    tank.castShadow = true;
    Game.scene.add(tank);

  } else if (b.type === 'shop') {
    const mat = new THREE.MeshStandardMaterial({ color: b.color, roughness: 0.85 });
    const m = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.h, b.d), mat);
    m.position.set(b.x, b.h/2, b.z);
    m.castShadow = true; m.receiveShadow = true;
    m.userData.collidable = true;
    Game.scene.add(m);
    m.userData.bbox = new THREE.Box3().setFromObject(m);
    Game.obstacles.push(m);

    // Awning
    const awnMat = new THREE.MeshStandardMaterial({ color: 0x884030, roughness: 0.8 });
    const awn = new THREE.Mesh(new THREE.BoxGeometry(b.w + 0.6, 0.15, 1.5), awnMat);
    awn.position.set(b.x, b.h * 0.55, b.z + b.d/2 + 0.5);
    awn.castShadow = true;
    Game.scene.add(awn);

    // Big shop window
    const winLit = isDark;
    const shopWinMat = new THREE.MeshStandardMaterial({
      color: 0xffeec0,
      emissive: 0xffcc66,
      emissiveIntensity: winLit ? 1.4 : 0.3,
      roughness: 0.2, metalness: 0.4,
    });
    const shopWin = new THREE.Mesh(new THREE.PlaneGeometry(b.w * 0.7, b.h * 0.4), shopWinMat);
    shopWin.position.set(b.x, b.h * 0.3, b.z + b.d/2 + 0.06);
    Game.scene.add(shopWin);

    if (winLit) {
      const light = new THREE.PointLight(0xffcc66, 0.6, 8);
      light.position.set(b.x, b.h * 0.4, b.z + b.d/2 + 1.5);
      light.visible = false;
      Game.scene.add(light);
      Game.streetLights.push(light);
    }

    // Storefront door
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x222, roughness: 0.6, metalness: 0.4 });
    const door = new THREE.Mesh(new THREE.BoxGeometry(1.4, 2.4, 0.1), doorMat);
    door.position.set(b.x + b.w*0.25, 1.2, b.z + b.d/2 + 0.1);
    Game.scene.add(door);

    // Sign
    if (b.sign) {
      makeSign(b.sign, b.x, b.h - 0.8, b.z + b.d/2 + 0.13, b.w * 0.7, 0.9, isDark);
    }
  }
}

// ============================================================
// SIGN HELPER — illuminated text plate
// ============================================================
function makeSign(text, x, y, z, w, h, isDark) {
  // Sign backing
  const back = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, 0.08),
    new THREE.MeshStandardMaterial({ color: 0x121212, roughness: 0.7 })
  );
  back.position.set(x, y, z);
  Game.scene.add(back);

  // Lit text plate (canvas → texture)
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0a0a0a';
  ctx.fillRect(0, 0, 512, 128);
  ctx.fillStyle = isDark ? '#ff8833' : '#cc6622';
  ctx.font = 'bold 60px "Black Ops One", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = '#ff8833';
  ctx.shadowBlur = isDark ? 18 : 0;
  ctx.fillText(text, 256, 70);
  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = 4;
  const front = new THREE.Mesh(
    new THREE.PlaneGeometry(w * 0.95, h * 0.85),
    new THREE.MeshStandardMaterial({
      map: tex,
      emissive: 0xffaa44,
      emissiveMap: tex,
      emissiveIntensity: isDark ? 1.4 : 0.4,
      roughness: 0.5,
    })
  );
  front.position.set(x, y, z + 0.05);
  Game.scene.add(front);
}

// ============================================================
// CITY PROPS — cars, dumpsters, crates, barrels, cones, pallets
// ============================================================
function buildCityProps(buildings, wx) {
  // Helper: check if a position is inside any major building footprint
  const occupied = (x, z, margin = 1) => {
    if (Math.abs(x) < 4 && Math.abs(z) < 4) return true; // spawn area clear
    for (const b of buildings) {
      if (x > b.x - b.w/2 - margin && x < b.x + b.w/2 + margin &&
          z > b.z - b.d/2 - margin && z < b.z + b.d/2 + margin) return true;
    }
    return false;
  };

  // ===== Parked Cars (sprinkled along roads) =====
  const carColors = [0x222226, 0x3a3a40, 0x6a2a2a, 0x2a4a6a, 0x4a4a4a, 0x504030, 0x2c2c30];
  const carSpots = [
    { x: -8, z: -38, ry: 0 },
    { x: 8, z: -52, ry: Math.PI },
    { x: -8, z: 38, ry: 0 },
    { x: 8, z: 52, ry: Math.PI },
    { x: -38, z: -8, ry: Math.PI/2 },
    { x: -52, z: 8, ry: -Math.PI/2 },
    { x: 38, z: -8, ry: Math.PI/2 },
    { x: 52, z: 8, ry: -Math.PI/2 },
    { x: -68, z: -28, ry: 0 },
    { x: 68, z: 28, ry: Math.PI },
    { x: 30, z: -68, ry: Math.PI/2 },
    { x: -30, z: 68, ry: -Math.PI/2 },
  ];
  const carStyles = ['sedan', 'coupe', 'crossover'] as const;
  for (const spot of carSpots) {
    if (occupied(spot.x, spot.z, 2)) continue;
    const style = carStyles[Math.floor(Math.random() * carStyles.length)];
    buildCar(spot.x, spot.z, spot.ry, carColors[Math.floor(Math.random() * carColors.length)], style);
  }

  // ===== Dumpsters =====
  const dumpsterSpots = [
    { x: -38 + 18, z: -40 + 14 }, // near warehouse
    { x: 42 - 18, z: -42 + 14 },
    { x: 48 - 18, z: 45 - 14 },
    { x: -45 + 14, z: 48 - 16 },
    { x: -22, z: 8 }, // alley
    { x: 22, z: -8 },
  ];
  for (const s of dumpsterSpots) {
    if (occupied(s.x, s.z, 0.5)) continue;
    buildDumpster(s.x, s.z, Math.random() * Math.PI);
  }

  // ===== Crates and pallets (around warehouses) =====
  const crateCenters = [
    { x: -38, z: -28 }, { x: 42, z: -30 }, { x: 48, z: 33 }, { x: -45, z: 36 }
  ];
  for (const c of crateCenters) {
    for (let i = 0; i < 4 + Math.floor(Math.random() * 3); i++) {
      const cx = c.x + (Math.random() - 0.5) * 8;
      const cz = c.z + (Math.random() - 0.5) * 8;
      if (occupied(cx, cz, 0.8)) continue;
      if (Math.random() > 0.5) buildCrate(cx, cz);
      else buildPallet(cx, cz);
    }
  }

  // ===== Barrels (industrial drums) =====
  for (let i = 0; i < 20; i++) {
    const x = (Math.random() - 0.5) * 160;
    const z = (Math.random() - 0.5) * 160;
    if (occupied(x, z, 1)) continue;
    buildBarrel(x, z);
  }

  // ===== Traffic cones =====
  const conePositions = [
    { x: -15, z: -10 }, { x: -16, z: -11 }, { x: -14, z: -12 },
    { x: 16, z: 11 }, { x: 17, z: 12 }, { x: 15, z: 13 },
    { x: -2, z: 10 }, { x: 2, z: -10 },
  ];
  for (const cp of conePositions) buildCone(cp.x, cp.z);
}

function buildCar(x: number, z: number, ry: number, color: number, style: 'sedan' | 'coupe' | 'crossover' = 'sedan'): void {
  const g = new THREE.Group();
  const isCoupe = style === 'coupe';
  const isCrossover = style === 'crossover';
  const paint = new THREE.MeshPhysicalMaterial({
    color,
    roughness: 0.32,
    metalness: 0.2,
    clearcoat: 0.58,
    clearcoatRoughness: 0.2,
  });
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x24363c,
    roughness: 0.16,
    metalness: 0.24,
    clearcoat: 0.8,
    clearcoatRoughness: 0.12,
  });
  const tire = new THREE.MeshStandardMaterial({ color: 0x161719, roughness: 0.84 });
  const alloy = new THREE.MeshStandardMaterial({ color: 0x9ca1a1, metalness: 0.78, roughness: 0.28 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x242729, metalness: 0.42, roughness: 0.42 });
  const lamp = new THREE.MeshStandardMaterial({
    color: 0xf2e5c4,
    emissive: Game.streetLightsOn ? 0xffe2a8 : 0x000000,
    emissiveIntensity: Game.streetLightsOn ? 0.62 : 0,
    roughness: 0.2,
  });
  const tailLamp = new THREE.MeshStandardMaterial({
    color: 0x8c211c,
    emissive: 0x7d1711,
    emissiveIntensity: 0.24,
    roughness: 0.3,
  });
  const add = (geometry: THREE.BufferGeometry, material: THREE.Material, px: number, py: number, pz: number): THREE.Mesh => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(px, py, pz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    g.add(mesh);
    return mesh;
  };
  const profileMesh = (points: [number, number][], width: number, material: THREE.Material): THREE.Mesh => {
    const profile = new THREE.Shape();
    profile.moveTo(points[0][0], points[0][1]);
    for (let index = 1; index < points.length; index++) {
      profile.lineTo(points[index][0], points[index][1]);
    }
    profile.closePath();
    const geometry = new THREE.ExtrudeGeometry(profile, {
      depth: width,
      bevelEnabled: true,
      bevelSegments: 2,
      steps: 1,
      bevelSize: 0.035,
      bevelThickness: 0.025,
    });
    geometry.translate(0, 0, -width / 2);
    geometry.rotateY(Math.PI / 2);
    return add(geometry, material, 0, 0, 0);
  };

  const bodyProfile: [number, number][] = isCrossover
    ? [[2.16, 0.38], [2.22, 0.58], [2.08, 0.92], [1.7, 0.97], [1.18, 0.97], [0.82, 0.86], [-0.82, 0.86], [-1.22, 0.97], [-1.78, 0.97], [-2.12, 0.82], [-2.2, 0.58], [-2.12, 0.38]]
    : [[2.16, 0.38], [2.22, 0.56], [2.08, 0.84], [1.7, 0.9], [1.18, 0.9], [0.82, 0.78], [-0.82, 0.78], [-1.22, 0.9], [-1.78, 0.9], [-2.12, 0.78], [-2.2, 0.56], [-2.12, 0.38]];
  profileMesh(bodyProfile, 1.92, paint);

  const cabinProfile: [number, number][] = isCoupe
    ? [[1.27, 0.88], [1.08, 1.17], [0.5, 1.39], [-0.46, 1.39], [-1.04, 1.07], [-1.4, 0.88]]
    : isCrossover
      ? [[1.38, 0.88], [1.29, 1.26], [0.78, 1.56], [-0.72, 1.56], [-1.18, 1.14], [-1.46, 0.88]]
      : [[1.34, 0.88], [1.2, 1.25], [0.72, 1.5], [-0.68, 1.5], [-1.13, 1.12], [-1.42, 0.88]];
  const roofProfile: [number, number][] = isCoupe
    ? [[0.78, 1.34], [0.48, 1.44], [-0.46, 1.44], [-0.78, 1.34]]
    : isCrossover
      ? [[1.06, 1.49], [0.76, 1.61], [-0.7, 1.61], [-1.0, 1.49]]
      : [[0.96, 1.43], [0.68, 1.55], [-0.65, 1.55], [-0.92, 1.43]];
  profileMesh(cabinProfile, isCrossover ? 1.6 : 1.53, glass);
  profileMesh(roofProfile, isCrossover ? 1.68 : 1.62, paint);

  const rearSideWindow: [number, number][] = isCoupe
    ? [[0.99, 1.01], [0.82, 1.27], [0.12, 1.27], [0.12, 1.01]]
    : isCrossover
      ? [[1.15, 1.03], [1.05, 1.4], [0.12, 1.4], [0.12, 1.03]]
      : [[1.03, 1.03], [0.91, 1.34], [0.12, 1.34], [0.12, 1.03]];
  const frontSideWindow: [number, number][] = isCoupe
    ? [[-0.08, 1.01], [-0.08, 1.27], [-0.55, 1.27], [-1.05, 1.01]]
    : isCrossover
      ? [[-0.08, 1.03], [-0.08, 1.4], [-0.78, 1.4], [-1.15, 1.03]]
      : [[-0.08, 1.03], [-0.08, 1.34], [-0.71, 1.34], [-1.1, 1.03]];

  const sideWindowShape = (points: [number, number][], side: number): void => {
    const shape = new THREE.Shape();
    shape.moveTo(points[0][0], points[0][1]);
    for (let index = 1; index < points.length; index++) shape.lineTo(points[index][0], points[index][1]);
    shape.closePath();
    const window = new THREE.Mesh(new THREE.ShapeGeometry(shape), glass);
    window.rotation.y = side * Math.PI / 2;
    window.position.x = side * (isCrossover ? 0.82 : 0.78);
    window.castShadow = false;
    g.add(window);
  };
  for (const side of [-1, 1]) {
    sideWindowShape(rearSideWindow, side);
    sideWindowShape(frontSideWindow, side);
    for (const pillarZ of [0.83, -0.04, -0.82]) {
      const pillar = add(new THREE.BoxGeometry(0.055, isCoupe ? 0.4 : 0.48, 0.065), paint, side * (isCrossover ? 0.83 : 0.79), isCoupe ? 1.13 : 1.18, pillarZ);
      if (pillarZ > 0.5) pillar.rotation.x = -0.42;
      if (pillarZ < -0.5) pillar.rotation.x = 0.38;
    }
    add(new THREE.BoxGeometry(0.09, 0.065, 0.18), trim, side * 0.96, 1.17, 0.72);
    add(new THREE.BoxGeometry(0.13, 0.035, 0.045), alloy, side * 0.97, 0.94, -0.06);
  }

  const windshield = add(new THREE.PlaneGeometry(1.48, isCoupe ? 0.4 : 0.48), glass, 0, isCoupe ? 1.12 : 1.19, 1.02);
  windshield.rotation.x = -0.43;
  const rearWindow = add(new THREE.PlaneGeometry(1.42, isCoupe ? 0.38 : 0.42), glass, 0, isCoupe ? 1.12 : 1.19, -1.06);
  rearWindow.rotation.set(0.48, Math.PI, 0);

  add(new THREE.BoxGeometry(1.72, 0.13, 0.76), paint, 0, 0.84, 1.13);
  add(new THREE.BoxGeometry(1.74, 0.13, 0.58), paint, 0, 0.84, -1.38);
  add(new THREE.BoxGeometry(1.66, 0.13, 0.09), trim, 0, 0.48, 2.17);
  add(new THREE.BoxGeometry(1.66, 0.13, 0.09), trim, 0, 0.48, -2.17);
  add(new THREE.BoxGeometry(0.6, 0.2, 0.035), trim, 0, 0.68, 2.17);
  for (const side of [-1, 1]) {
    add(new THREE.BoxGeometry(0.38, 0.16, 0.06), lamp, side * 0.63, 0.73, 2.15);
    add(new THREE.BoxGeometry(0.36, 0.16, 0.06), tailLamp, side * 0.63, 0.73, -2.15);
  }

  for (const wx of [-0.91, 0.91]) {
    for (const wz of [-1.38, 1.38]) {
      const wheelRadius = isCrossover ? 0.37 : isCoupe ? 0.32 : 0.34;
      const wheel = add(new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.25, 18), tire, wx, 0.39, wz);
      wheel.rotation.z = Math.PI / 2;
      const hub = add(new THREE.CylinderGeometry(wheelRadius * 0.56, wheelRadius * 0.56, 0.27, 12), alloy, wx, 0.39, wz);
      hub.rotation.z = Math.PI / 2;
      const center = add(new THREE.CylinderGeometry(0.065, 0.065, 0.28, 10), trim, wx, 0.39, wz);
      center.rotation.z = Math.PI / 2;
    }
  }

  mergeMeshesByMaterial(g);
  g.position.set(x, 0, z);
  g.rotation.y = ry;
  Game.scene.add(g);

  // Single collider for whole car
  const carBox = new THREE.Mesh(
    new THREE.BoxGeometry(2.1, 1.7, 4.3),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  carBox.position.set(x, 0.85, z);
  carBox.rotation.y = ry;
  carBox.userData.collidable = true;
  Game.scene.add(carBox);
  carBox.userData.bbox = new THREE.Box3().setFromObject(carBox);
  Game.obstacles.push(carBox);
  Game.vehicles.push({ root: g, collider: carBox, speed: 0 });
}

function buildDumpster(x, z, ry) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(2.2, 1.4, 1.4),
    new THREE.MeshStandardMaterial({ color: 0x2a4a2a, roughness: 0.85, metalness: 0.3 })
  );
  body.position.y = 0.7;
  body.castShadow = true; body.receiveShadow = true;
  g.add(body);
  // Lid
  const lid = new THREE.Mesh(
    new THREE.BoxGeometry(2.25, 0.1, 1.45),
    new THREE.MeshStandardMaterial({ color: 0x1a3a1a, roughness: 0.85 })
  );
  lid.position.y = 1.45;
  g.add(lid);
  // Wheels
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.9 });
  for (const sx of [-0.9, 0.9]) {
    for (const sz of [-0.55, 0.55]) {
      const w = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.1, 8), wheelMat);
      w.rotation.z = Math.PI / 2;
      w.position.set(sx, 0.18, sz);
      g.add(w);
    }
  }
  g.position.set(x, 0, z);
  g.rotation.y = ry;
  Game.scene.add(g);

  const box = new THREE.Mesh(new THREE.BoxGeometry(2.2, 1.5, 1.4), new THREE.MeshBasicMaterial({ visible: false }));
  box.position.set(x, 0.75, z); box.rotation.y = ry;
  box.userData.collidable = true;
  Game.scene.add(box);
  box.userData.bbox = new THREE.Box3().setFromObject(box);
  Game.obstacles.push(box);
}

function buildCrate(x, z) {
  const size = 1 + Math.random() * 0.4;
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(size, size, size),
    new THREE.MeshStandardMaterial({ color: 0x6a4a2a, roughness: 0.9 })
  );
  m.position.set(x, size/2, z);
  m.rotation.y = Math.random() * Math.PI;
  m.castShadow = true; m.receiveShadow = true;
  m.userData.collidable = true;
  Game.scene.add(m);
  m.userData.bbox = new THREE.Box3().setFromObject(m);
  Game.obstacles.push(m);
}

function buildPallet(x, z) {
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(1.2, 0.18, 1.2),
    new THREE.MeshStandardMaterial({ color: 0x8a6638, roughness: 0.95 })
  );
  m.position.set(x, 0.09, z);
  m.rotation.y = Math.random() * Math.PI;
  m.castShadow = true; m.receiveShadow = true;
  Game.scene.add(m);
  // Box on top sometimes
  if (Math.random() > 0.5) {
    const top = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 0.7, 0.9),
      new THREE.MeshStandardMaterial({ color: 0x4a3a28, roughness: 0.9 })
    );
    top.position.set(x, 0.55, z);
    top.rotation.y = m.rotation.y;
    top.castShadow = true;
    top.userData.collidable = true;
    Game.scene.add(top);
    top.userData.bbox = new THREE.Box3().setFromObject(top);
    Game.obstacles.push(top);
  }
}

function buildBarrel(x, z) {
  const m = new THREE.Mesh(
    new THREE.CylinderGeometry(0.4, 0.4, 1.1, 14),
    new THREE.MeshStandardMaterial({
      color: Math.random() > 0.5 ? 0x6a2222 : 0x3a3528,
      roughness: 0.65, metalness: 0.4
    })
  );
  m.position.set(x, 0.55, z);
  m.castShadow = true; m.receiveShadow = true;
  m.userData.collidable = true;
  Game.scene.add(m);
  m.userData.bbox = new THREE.Box3().setFromObject(m);
  Game.obstacles.push(m);

  // Rim rings
  const ringMat = new THREE.MeshStandardMaterial({ color: 0x2a2a2a, metalness: 0.7, roughness: 0.6 });
  for (const ry of [0.25, -0.25]) {
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.41, 0.025, 4, 16), ringMat);
    ring.position.set(x, 0.55 + ry, z);
    ring.rotation.x = Math.PI / 2;
    Game.scene.add(ring);
  }
}

function buildCone(x, z) {
  const m = new THREE.Mesh(
    new THREE.ConeGeometry(0.3, 0.7, 8),
    new THREE.MeshStandardMaterial({ color: 0xff6620, roughness: 0.7,
      emissive: 0xff3300, emissiveIntensity: 0.15 })
  );
  m.position.set(x, 0.35, z);
  m.castShadow = true;
  Game.scene.add(m);
  // White stripe
  const stripe = new THREE.Mesh(
    new THREE.CylinderGeometry(0.21, 0.24, 0.1, 8),
    new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.6 })
  );
  stripe.position.set(x, 0.35, z);
  Game.scene.add(stripe);
}

// ============================================================
// STREET LIGHTS — smart, weather-aware
// ============================================================
function buildStreetLights(isDark) {
  // Lamp positions along main roads — denser placement for better coverage
  const positions = [];
  // Along main N-S road (x ~ ±9, alternating)
  for (let z = -85; z <= 85; z += 22) {
    positions.push({ x: -9, z, side: -1 });
    positions.push({ x: 9, z: z + 11, side: 1 });
  }
  // Along main E-W road (z ~ ±9, alternating)
  for (let x = -85; x <= 85; x += 22) {
    if (Math.abs(x) > 4) {
      positions.push({ x, z: -9, side: -1, horiz: true });
      positions.push({ x: x + 11, z: 9, side: 1, horiz: true });
    }
  }
  // Side road / alley lamps
  for (let z = -70; z <= 70; z += 35) {
    positions.push({ x: -55, z, side: 1 });
    positions.push({ x: 55, z: z + 17, side: -1 });
  }

  for (const p of positions) {
    buildLamp(p.x, p.z, p.side || 1, p.horiz, isDark);
  }
}

function buildLamp(x, z, armSide, horiz, isDark) {
  const g = new THREE.Group();

  // Concrete base
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(0.3, 0.4, 0.4, 10),
    new THREE.MeshStandardMaterial({ color: 0x444448, roughness: 0.95 })
  );
  base.position.y = 0.2;
  base.castShadow = true;
  g.add(base);

  // Tapered post
  const post = new THREE.Mesh(
    new THREE.CylinderGeometry(0.08, 0.16, 6.5, 10),
    new THREE.MeshStandardMaterial({ color: 0x1a1a1d, roughness: 0.55, metalness: 0.6 })
  );
  post.position.y = 3.65;
  post.castShadow = true;
  g.add(post);

  // Curved arm (cylinder leaning out)
  const arm = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.06, 1.6, 8),
    new THREE.MeshStandardMaterial({ color: 0x1a1a1d, roughness: 0.55, metalness: 0.6 })
  );
  arm.position.set(armSide * 0.7, 6.6, 0);
  arm.rotation.z = armSide * 0.4;
  arm.castShadow = true;
  g.add(arm);

  // Lamp head — tapered cylinder pointing slightly down
  const headMat = new THREE.MeshStandardMaterial({
    color: 0x222226, roughness: 0.5, metalness: 0.6
  });
  const head = new THREE.Mesh(
    new THREE.BoxGeometry(0.55, 0.18, 0.35),
    headMat
  );
  head.position.set(armSide * 1.4, 6.85, 0);
  head.castShadow = true;
  g.add(head);

  // Glowing bulb plate underneath head
  const bulbColor = 0xffd99a;
  const bulbMat = new THREE.MeshStandardMaterial({
    color: 0xffeec0,
    emissive: isDark ? bulbColor : 0x222020,
    emissiveIntensity: isDark ? 2.4 : 0.05,
    roughness: 0.3,
  });
  const bulb = new THREE.Mesh(new THREE.PlaneGeometry(0.45, 0.25), bulbMat);
  bulb.position.set(armSide * 1.4, 6.74, 0);
  bulb.rotation.x = Math.PI / 2;
  g.add(bulb);

  g.position.set(x, 0, z);
  if (horiz) g.rotation.y = Math.PI / 2;
  Game.scene.add(g);

  // Post collider (so you can hide behind it)
  const postCol = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 6.5, 0.4),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  postCol.position.set(x, 3.25, z);
  postCol.userData.collidable = true;
  Game.scene.add(postCol);
  postCol.userData.bbox = new THREE.Box3().setFromObject(postCol);
  Game.obstacles.push(postCol);

  // POINT LIGHT — only when dark
  if (isDark) {
    const light = new THREE.PointLight(bulbColor, 1.2, 22, 1.4);
    const offsetX = horiz ? 0 : armSide * 1.4;
    const offsetZ = horiz ? armSide * 1.4 : 0;
    light.position.set(x + offsetX, 6.5, z + offsetZ);
    light.visible = false;
    Game.scene.add(light);
    Game.streetLights.push(light);

    // Volumetric cone (subtle haze)
    const coneMat = new THREE.MeshBasicMaterial({
      color: bulbColor,
      transparent: true,
      opacity: 0.06,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const cone = new THREE.Mesh(new THREE.ConeGeometry(2.4, 6, 12, 1, true), coneMat);
    cone.position.set(x + offsetX, 3.5, z + offsetZ);
    cone.rotation.x = Math.PI;
    Game.scene.add(cone);
  }
}

// ============================================================
// SIGNS / POSTS — shop signs, billboards, street signs
// ============================================================
function buildSigns(isDark) {
  // Stop signs at intersections
  const stopSigns = [
    { x: -7, z: -15 }, { x: 15, z: 7 }, { x: 7, z: 15 }, { x: -15, z: -7 },
  ];
  for (const s of stopSigns) {
    buildStopSign(s.x, s.z);
  }

  // Billboard
  buildBillboard(-80, 60, -Math.PI/4, isDark);
  buildBillboard(75, -65, Math.PI - Math.PI/5, isDark);
}

function buildStopSign(x, z) {
  const g = new THREE.Group();
  const post = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.05, 2.5, 8),
    new THREE.MeshStandardMaterial({ color: 0x2a2a2a, metalness: 0.6, roughness: 0.5 })
  );
  post.position.y = 1.25;
  g.add(post);

  const sign = new THREE.Mesh(
    new THREE.CylinderGeometry(0.45, 0.45, 0.05, 8),
    new THREE.MeshStandardMaterial({ color: 0xcc1122, roughness: 0.6, emissive: 0x661111, emissiveIntensity: 0.2 })
  );
  sign.rotation.x = Math.PI / 2;
  sign.position.y = 2.4;
  g.add(sign);

  // STOP text on canvas
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 80px "Black Ops One", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('STOP', 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  const text = new THREE.Mesh(
    new THREE.PlaneGeometry(0.7, 0.7),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true })
  );
  text.position.set(0, 2.4, 0.03);
  g.add(text);

  g.position.set(x, 0, z);
  g.rotation.y = Math.random() * Math.PI;
  Game.scene.add(g);
}

function buildBillboard(x, z, ry, isDark) {
  const g = new THREE.Group();
  // Two posts
  for (const sx of [-2.5, 2.5]) {
    const p = new THREE.Mesh(
      new THREE.CylinderGeometry(0.15, 0.15, 7, 8),
      new THREE.MeshStandardMaterial({ color: 0x222, metalness: 0.5, roughness: 0.7 })
    );
    p.position.set(sx, 3.5, 0);
    p.castShadow = true;
    g.add(p);
  }
  // Frame
  const frame = new THREE.Mesh(
    new THREE.BoxGeometry(7, 3.5, 0.2),
    new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.7 })
  );
  frame.position.y = 5.5;
  frame.castShadow = true;
  g.add(frame);

  // Ad on canvas
  const canvas = document.createElement('canvas');
  canvas.width = 1024; canvas.height = 512;
  const ctx = canvas.getContext('2d');
  // Gradient background
  const grad = ctx.createLinearGradient(0, 0, 1024, 512);
  grad.addColorStop(0, '#cc3300');
  grad.addColorStop(1, '#220011');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1024, 512);
  ctx.fillStyle = '#ffd055';
  ctx.font = 'bold 110px "Black Ops One", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('TACTICAL', 512, 200);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 90px "Black Ops One", monospace';
  ctx.fillText('GEAR & GUNS', 512, 320);
  ctx.font = 'bold 36px "JetBrains Mono", monospace';
  ctx.fillStyle = '#aaa';
  ctx.fillText('// 24/7 OPEN //', 512, 410);
  const tex = new THREE.CanvasTexture(canvas);

  const ad = new THREE.Mesh(
    new THREE.PlaneGeometry(6.6, 3.2),
    new THREE.MeshStandardMaterial({
      map: tex,
      emissive: 0xffaa44,
      emissiveMap: tex,
      emissiveIntensity: isDark ? 1.4 : 0.4,
      roughness: 0.5,
    })
  );
  ad.position.set(0, 5.5, 0.12);
  g.add(ad);

  // Spotlight (when dark)
  if (isDark) {
    const sl = new THREE.PointLight(0xffeeaa, 0.6, 10);
    sl.position.set(0, 7.5, 1.5);
    sl.visible = false;
    g.add(sl);
    Game.streetLights.push(sl);
  }

  g.position.set(x, 0, z);
  g.rotation.y = ry;
  Game.scene.add(g);
}

function buildSkyline(wx) {
  // Distant skyline silhouette
  for (let i = 0; i < 32; i++) {
    const angle = (i / 32) * Math.PI * 2;
    const r = 145 + Math.random() * 55;
    const w = 6 + Math.random() * 14;
    const d = 6 + Math.random() * 14;
    const h = 25 + Math.random() * 70;
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({
        color: wx.isNight ? 0x141420 : 0x2a2a35,
        roughness: 0.95,
        emissive: wx.isNight ? 0x080810 : 0x000000,
        emissiveIntensity: wx.isNight ? 0.3 : 0,
      })
    );
    m.position.set(Math.cos(angle) * r, h/2, Math.sin(angle) * r);
    Game.scene.add(m);

    // Distant lit windows on tall buildings (city glow at night)
    if (wx.isNight && h > 40 && Math.random() > 0.3) {
      const winColor = Math.random() > 0.5 ? 0xffcc66 : 0xaaccff;
      const glow = new THREE.Mesh(
        new THREE.PlaneGeometry(w * 0.7, h * 0.7),
        new THREE.MeshBasicMaterial({
          color: winColor,
          transparent: true,
          opacity: 0.08,
        })
      );
      glow.position.set(
        Math.cos(angle) * (r - 0.5),
        h / 2,
        Math.sin(angle) * (r - 0.5)
      );
      glow.lookAt(0, h/2, 0);
      Game.scene.add(glow);
    }
  }
}

// ============================================================
// MINI-MAP
// ============================================================
const Minimap = {
  lastDrawAt: 0,
  init() {
    Game.minimap.canvas = document.getElementById('minimapCanvas');
    Game.minimap.ctx = Game.minimap.canvas.getContext('2d');
  },
  draw() {
    if (!Game.player) return;
    const now = performance.now();
    if (now - this.lastDrawAt < 80) return;
    this.lastDrawAt = now;
    const ctx = Game.minimap.ctx;
    const size = Game.minimap.canvas.width;
    const half = size / 2;
    ctx.clearRect(0, 0, size, size);

    // === FIXED ORIENTATION ===
    // North (world -Z) at top, East (+X) at right.
    // The player sits at center; everything else moves relative.
    // World coords:  +X right, -Z up (away). Canvas:  +X right, +Y down.
    // So canvas-X = (worldX - playerX) * scale
    //    canvas-Y = (worldZ - playerZ) * scale  (NO Z negation here:
    //               we negate when drawing so -Z appears at TOP)

    const rangeWorld = 70;
    const scale = half / rangeWorld;

    // === BACKGROUND GRID (every 10m) ===
    ctx.save();
    ctx.translate(half, half);
    ctx.strokeStyle = 'rgba(0, 255, 140, 0.08)';
    ctx.lineWidth = 0.5;
    const gridStep = 10;
    const offsetX = (Game.player.position.x % gridStep);
    const offsetZ = (Game.player.position.z % gridStep);
    for (let i = -rangeWorld; i <= rangeWorld; i += gridStep) {
      const gx = (i - offsetX) * scale;
      const gz = -(i - offsetZ) * scale;
      ctx.beginPath();
      ctx.moveTo(gx, -half);
      ctx.lineTo(gx, half);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-half, gz);
      ctx.lineTo(half, gz);
      ctx.stroke();
    }

    // === ROADS (subtle background lines) ===
    // Main N-S road centered at world X=0
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 8;
    const roadX = (0 - Game.player.position.x) * scale;
    const roadZ = -(0 - Game.player.position.z) * scale;
    ctx.beginPath();
    ctx.moveTo(roadX, -half); ctx.lineTo(roadX, half);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-half, roadZ); ctx.lineTo(half, roadZ);
    ctx.stroke();

    // === BUILDINGS (filled rectangles) ===
    ctx.fillStyle = 'rgba(120, 130, 145, 0.55)';
    ctx.strokeStyle = 'rgba(0, 255, 140, 0.65)';
    ctx.lineWidth = 1;
    for (const b of Game.buildings || []) {
      const dx = (b.x - Game.player.position.x) * scale;
      const dz = -(b.z - Game.player.position.z) * scale;
      if (Math.abs(dx) > half + 20 || Math.abs(dz) > half + 20) continue;
      const w = b.w * scale;
      const d = b.d * scale;
      ctx.fillRect(dx - w/2, dz - d/2, w, d);
      ctx.strokeRect(dx - w/2, dz - d/2, w, d);
    }

    // === PICKUPS ===
    for (const p of Game.pickups) {
      const dx = (p.position.x - Game.player.position.x) * scale;
      const dz = -(p.position.z - Game.player.position.z) * scale;
      if (Math.abs(dx) > half || Math.abs(dz) > half) continue;
      ctx.fillStyle = p.type === 'intel'
        ? '#55ffe5'
        : p.type === 'health'
          ? '#ff4444'
          : p.type === 'armor'
            ? '#44aaff'
            : '#ffcc44';
      ctx.beginPath();
      ctx.arc(dx, dz, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }

    // === REMOTE PLAYERS (allies in green) ===
    if (Net && Net.remotePlayers) {
      for (const rp of Object.values(Net.remotePlayers)) {
        if (rp.dead) continue;
        const dx = (rp.position.x - Game.player.position.x) * scale;
        const dz = -(rp.position.z - Game.player.position.z) * scale;
        if (Math.abs(dx) > half || Math.abs(dz) > half) continue;
        const allyColor = (Net.lobbyMode === 'dm') ? '#ff2a2a' : '#00d9ff';
        ctx.fillStyle = allyColor;
        ctx.strokeStyle = 'rgba(255,255,255,0.5)';
        ctx.lineWidth = 1.2;
        // Triangle showing their facing
        ctx.save();
        ctx.translate(dx, dz);
        // -yaw because in our world space, +yaw turns left in plan view
        ctx.rotate(-rp.yaw);
        ctx.beginPath();
        ctx.moveTo(0, -5);
        ctx.lineTo(-3.5, 3.5);
        ctx.lineTo(3.5, 3.5);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // === ENEMIES ===
    for (const e of Game.enemies) {
      if (e.dead) continue;
      const dx = (e.position.x - Game.player.position.x) * scale;
      const dz = -(e.position.z - Game.player.position.z) * scale;
      if (Math.abs(dx) > half || Math.abs(dz) > half) continue;
      ctx.fillStyle = e.type === 'heavy' ? '#ff2a2a' : (e.type === 'scout' ? '#ff8844' : '#ff5544');
      ctx.beginPath();
      ctx.arc(dx, dz, e.type === 'heavy' ? 4 : 3, 0, Math.PI * 2);
      ctx.fill();
      if (e.aggro) {
        ctx.strokeStyle = 'rgba(255, 50, 50, ' + (0.4 + 0.4 * Math.sin(Game.clock.getElapsedTime() * 6)) + ')';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(dx, dz, 7, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    ctx.restore();

    // === PLAYER (center, rotated by yaw) ===
    ctx.save();
    ctx.translate(half, half);
    // Rotate the player triangle by yaw — yaw=0 is facing -Z (north)
    // -yaw because canvas Y is flipped relative to world Z
    ctx.rotate(-Game.player.yaw);
    // FOV cone
    ctx.fillStyle = 'rgba(0, 255, 140, 0.18)';
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, half * 0.95, -Math.PI/2 - 0.55, -Math.PI/2 + 0.55);
    ctx.closePath();
    ctx.fill();
    // Triangle
    ctx.fillStyle = '#00ff8c';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(-5, 5);
    ctx.lineTo(5, 5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // === COMPASS LABELS (fixed — N up, E right, S down, W left) ===
    ctx.font = 'bold 9px "Black Ops One", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // N - bright, others dimmer
    ctx.fillStyle = '#ffce00';
    ctx.fillText('N', half, 9);
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText('S', half, size - 9);
    ctx.fillText('E', size - 9, half);
    ctx.fillText('W', 9, half);

    // Center crosshair tick
    ctx.strokeStyle = 'rgba(0, 255, 140, 0.4)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(half - 4, half); ctx.lineTo(half + 4, half);
    ctx.moveTo(half, half - 4); ctx.lineTo(half, half + 4);
    ctx.stroke();
  }
};

// ============================================================
// SETTINGS — controls customization & persistence
// ============================================================
const Settings = {
  defaults: {
    keys: {
      moveForward: 'KeyW',
      moveBack: 'KeyS',
      moveLeft: 'KeyA',
      moveRight: 'KeyD',
      sprint: 'ShiftLeft',
      crouch: 'ControlLeft',
      jump: 'Space',
      reload: 'KeyR',
      pause: 'Escape',
      weapon1: 'Digit1',
      weapon2: 'Digit2',
      weapon3: 'Digit3',
      weapon4: 'Digit4',
    },
    sensHip: 0.0022,
    sensAds: 0.0011,
    sensMobile: 0.006,
    invertY: false,
    fovHip: 75,
    volMaster: 0.4,
    camShake: true,
    showHitmarkers: true,
    showDmgNum: false,
  },
  current: null,
  bindingLabels: {
    moveForward: 'Move Forward',
    moveBack: 'Move Back',
    moveLeft: 'Strafe Left',
    moveRight: 'Strafe Right',
    sprint: 'Sprint',
    crouch: 'Crouch',
    jump: 'Jump',
    reload: 'Reload',
    pause: 'Pause',
    weapon1: 'Rifle',
    weapon2: 'Pistol',
    weapon3: 'Shotgun',
    weapon4: 'Sniper',
  },
  load() {
    try {
      const saved = localStorage.getItem('blackout_settings');
      if (saved) {
        this.current = { ...JSON.parse(JSON.stringify(this.defaults)), ...JSON.parse(saved) };
        // Make sure keys subobject is fully populated
        this.current.keys = { ...this.defaults.keys, ...(this.current.keys || {}) };
      } else {
        this.current = JSON.parse(JSON.stringify(this.defaults));
      }
    } catch(e) {
      this.current = JSON.parse(JSON.stringify(this.defaults));
    }
  },
  save() {
    try { localStorage.setItem('blackout_settings', JSON.stringify(this.current)); } catch(e) {}
    this.apply();
  },
  apply() {
    if (Game.audioMaster) Game.audioMaster.gain.value = this.current.volMaster;
  },
  reset() {
    this.current = JSON.parse(JSON.stringify(this.defaults));
    this.save();
    this.refreshUI();
  },
  // Convert key code to readable label
  keyLabel(code) {
    if (!code) return '---';
    if (code.startsWith('Key')) return code.substring(3);
    if (code.startsWith('Digit')) return code.substring(5);
    if (code === 'Space') return 'SPACE';
    if (code === 'Escape') return 'ESC';
    if (code === 'ShiftLeft') return 'L SHIFT';
    if (code === 'ShiftRight') return 'R SHIFT';
    if (code === 'ControlLeft') return 'L CTRL';
    if (code === 'ControlRight') return 'R CTRL';
    if (code === 'AltLeft') return 'L ALT';
    if (code === 'AltRight') return 'R ALT';
    if (code === 'Tab') return 'TAB';
    if (code === 'Backquote') return '`';
    if (code.startsWith('Arrow')) return code.substring(5);
    return code;
  },
  // Find which action a key code is bound to
  actionForKey(code) {
    for (const [action, keyCode] of Object.entries(this.current.keys)) {
      if (keyCode === code) return action;
    }
    return null;
  },
  // Build the bindings UI
  buildBindingsUI() {
    const grid = document.getElementById('bindingsGrid');
    if (!grid) return;
    grid.innerHTML = '';
    Object.entries(this.bindingLabels).forEach(([action, label]) => {
      const row = document.createElement('div');
      row.className = 'binding-row';
      const code = this.current.keys[action];
      row.innerHTML = `
        <span class="binding-label">${label}</span>
        <span class="binding-key" data-action="${action}">${this.keyLabel(code)}</span>
      `;
      grid.appendChild(row);
    });
    // Attach click handlers
    grid.querySelectorAll('.binding-key').forEach(btn => {
      btn.addEventListener('click', () => this.startListen(btn));
    });
  },
  listening: null,
  startListen(btn) {
    // Cancel any other listener
    document.querySelectorAll('.binding-key.listening').forEach(b => {
      b.classList.remove('listening');
      const act = b.dataset.action;
      b.textContent = this.keyLabel(this.current.keys[act]);
    });
    this.listening = btn;
    btn.classList.add('listening');
    btn.textContent = 'PRESS KEY';
  },
  cancelListen() {
    if (!this.listening) return;
    const action = this.listening.dataset.action;
    this.listening.classList.remove('listening');
    this.listening.textContent = this.keyLabel(this.current.keys[action]);
    this.listening = null;
  },
  bindKey(code) {
    if (!this.listening) return false;
    if (code === 'Escape') {
      // Cancel binding without changing
      this.cancelListen();
      return true;
    }
    const action = this.listening.dataset.action;
    // If key is bound elsewhere, swap
    const existing = this.actionForKey(code);
    if (existing && existing !== action) {
      // Swap: existing action gets the old key
      this.current.keys[existing] = this.current.keys[action];
    }
    this.current.keys[action] = code;
    this.listening.classList.remove('listening');
    this.listening.textContent = this.keyLabel(code);
    this.listening = null;
    this.refreshUI();
    this.save();
    return true;
  },
  refreshUI() {
    this.buildBindingsUI();
    document.getElementById('sensHip').value = this.current.sensHip;
    document.getElementById('sensHipVal').textContent = (this.current.sensHip * 1000).toFixed(1);
    document.getElementById('sensAds').value = this.current.sensAds;
    document.getElementById('sensAdsVal').textContent = (this.current.sensAds * 1000).toFixed(1);
    document.getElementById('sensMobile').value = this.current.sensMobile;
    document.getElementById('sensMobileVal').textContent = (this.current.sensMobile * 1000).toFixed(1);
    document.getElementById('fovHip').value = this.current.fovHip;
    document.getElementById('fovHipVal').textContent = this.current.fovHip;
    document.getElementById('volMaster').value = this.current.volMaster;
    document.getElementById('volMasterVal').textContent = Math.round(this.current.volMaster * 100) + '%';
    this.setToggle('invertY', this.current.invertY);
    this.setToggle('camShake', this.current.camShake);
    this.setToggle('showHitmarkers', this.current.showHitmarkers);
    this.setToggle('showDmgNum', this.current.showDmgNum);
  },
  setToggle(id, on) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('on', on);
    el.dataset.state = on ? 'on' : 'off';
    el.textContent = on ? 'ON' : 'OFF';
  },
  initUI() {
    this.refreshUI();
    // Tab switching
    document.querySelectorAll('.set-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.set-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const tabId = tab.dataset.tab;
        document.querySelectorAll('.settings-panel').forEach(p => p.classList.add('hidden'));
        const panelId = tabId === 'keys' ? 'setPanelKeys' : (tabId === 'sens' ? 'setPanelSens' : 'setPanelAudio');
        document.getElementById(panelId).classList.remove('hidden');
      });
    });
    // Sliders
    const bind = (id, key, fmt) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', () => {
        this.current[key] = parseFloat(el.value);
        document.getElementById(id + 'Val').textContent = fmt(this.current[key]);
        this.save();
      });
    };
    bind('sensHip', 'sensHip', v => (v * 1000).toFixed(1));
    bind('sensAds', 'sensAds', v => (v * 1000).toFixed(1));
    bind('sensMobile', 'sensMobile', v => (v * 1000).toFixed(1));
    bind('fovHip', 'fovHip', v => v);
    bind('volMaster', 'volMaster', v => Math.round(v * 100) + '%');

    // Toggles
    const bindToggle = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('click', () => {
        this.current[key] = !this.current[key];
        this.setToggle(id, this.current[key]);
        this.save();
      });
    };
    bindToggle('invertY', 'invertY');
    bindToggle('camShake', 'camShake');
    bindToggle('showHitmarkers', 'showHitmarkers');
    bindToggle('showDmgNum', 'showDmgNum');

    // Reset
    document.getElementById('btnResetKeys').addEventListener('click', () => this.reset());
  }
};

// ============================================================
// REMOTE PLAYER (visual avatar of a teammate)
// ============================================================
class RemotePlayer {
  constructor(id, name, color) {
    this.id = id;
    this.name = name || id.slice(0, 6).toUpperCase();
    this.color = color || 0x4488ff;
    this.position = new THREE.Vector3(0, 0, 0);
    this.targetPosition = new THREE.Vector3(0, 0, 0);
    this.yaw = 0;
    this.pitch = 0;
    this.targetYaw = 0;
    this.health = 100;
    this.maxHealth = 100;
    this.dead = false;
    this.weapon = 'rifle';
    this.lastUpdate = performance.now();
    this.bobTime = 0;
    this.moving = false;
    this.shootFlashTime = 0;
    this.buildMesh();
    this.buildNameplate();
  }

  buildMesh() {
    this.group = new THREE.Group();
    const s = 1.0;

    // Use friendly blue/cyan palette to differentiate from enemies
    const fatigueColor = 0x1a3050;
    const vestColor = 0x2a4a70;
    const skinColor = 0xc89878;
    const helmetColor = 0x223040;
    const accentColor = this.color;

    // Belt
    const belt = new THREE.Mesh(
      new THREE.BoxGeometry(0.55 * s, 0.13 * s, 0.32 * s),
      new THREE.MeshStandardMaterial({ color: 0x14110c, roughness: 0.85 })
    );
    belt.position.y = 0.95 * s;
    belt.castShadow = true;
    this.group.add(belt);
    // Mid torso
    const fatigueMat = new THREE.MeshStandardMaterial({ color: fatigueColor, roughness: 0.9 });
    const midTorso = new THREE.Mesh(new THREE.BoxGeometry(0.52 * s, 0.35 * s, 0.3 * s), fatigueMat);
    midTorso.position.y = 1.18 * s;
    midTorso.castShadow = true;
    this.group.add(midTorso);
    // Vest
    const vestMat = new THREE.MeshStandardMaterial({ color: vestColor, roughness: 0.7 });
    const upTorso = new THREE.Mesh(new THREE.BoxGeometry(0.6 * s, 0.45 * s, 0.36 * s), vestMat);
    upTorso.position.y = 1.55 * s;
    upTorso.castShadow = true;
    this.group.add(upTorso);

    // Friend identifier band on chest
    const bandMat = new THREE.MeshStandardMaterial({
      color: accentColor, emissive: accentColor, emissiveIntensity: 0.6, roughness: 0.4
    });
    const band = new THREE.Mesh(new THREE.BoxGeometry(0.1 * s, 0.12 * s, 0.38 * s), bandMat);
    band.position.set(-0.18 * s, 1.55 * s, 0.18 * s);
    this.group.add(band);

    // Vest pouches
    const pouchMat = new THREE.MeshStandardMaterial({ color: 0x1a1a14, roughness: 0.85 });
    for (let i = 0; i < 3; i++) {
      const pouch = new THREE.Mesh(new THREE.BoxGeometry(0.14 * s, 0.12 * s, 0.06 * s), pouchMat);
      pouch.position.set((i - 1) * 0.18 * s, 1.5 * s, 0.2 * s);
      this.group.add(pouch);
    }
    // Pads
    const padMat = new THREE.MeshStandardMaterial({ color: 0x1a1a14, roughness: 0.7 });
    const padL = new THREE.Mesh(new THREE.BoxGeometry(0.22 * s, 0.18 * s, 0.32 * s), padMat);
    padL.position.set(-0.36 * s, 1.7 * s, 0);
    this.group.add(padL);
    const padR = padL.clone();
    padR.position.x = 0.36 * s;
    this.group.add(padR);

    // Neck + head
    const skinMat = new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.6 });
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.08 * s, 0.09 * s, 0.12 * s, 8), skinMat);
    neck.position.y = 1.84 * s;
    this.group.add(neck);

    const head = new THREE.Mesh(new THREE.BoxGeometry(0.25 * s, 0.32 * s, 0.28 * s), skinMat);
    head.position.y = 2.04 * s;
    head.castShadow = true;
    this.group.add(head);

    const jaw = new THREE.Mesh(new THREE.BoxGeometry(0.2 * s, 0.07 * s, 0.22 * s), skinMat);
    jaw.position.set(0, 1.92 * s, 0.02 * s);
    this.group.add(jaw);

    // Helmet
    const helmetMat = new THREE.MeshStandardMaterial({ color: helmetColor, roughness: 0.5 });
    const helmet = new THREE.Mesh(
      new THREE.SphereGeometry(0.18 * s, 12, 8, 0, Math.PI * 2, 0, Math.PI / 1.6),
      helmetMat
    );
    helmet.position.y = 2.12 * s;
    helmet.castShadow = true;
    this.group.add(helmet);

    // Friendly identifier — glowing green visor (vs enemy red)
    const visorMat = new THREE.MeshStandardMaterial({
      color: 0x0a4a1a, emissive: 0x00ff8c, emissiveIntensity: 1.0, roughness: 0.2
    });
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.22 * s, 0.06 * s, 0.04 * s), visorMat);
    visor.position.set(0, 2.05 * s, 0.15 * s);
    this.group.add(visor);

    // Arms
    const sleeveMat = new THREE.MeshStandardMaterial({ color: fatigueColor, roughness: 0.9 });
    const gloveMat = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.95 });
    this.armL = new THREE.Mesh(new THREE.BoxGeometry(0.14 * s, 0.4 * s, 0.16 * s), sleeveMat);
    this.armL.position.set(-0.36 * s, 1.55 * s, 0);
    this.armL.castShadow = true;
    this.group.add(this.armL);
    this.armR = new THREE.Mesh(new THREE.BoxGeometry(0.14 * s, 0.4 * s, 0.16 * s), sleeveMat);
    this.armR.position.set(0.36 * s, 1.55 * s, 0);
    this.armR.castShadow = true;
    this.group.add(this.armR);
    // Forearms
    const fArmL = new THREE.Mesh(new THREE.BoxGeometry(0.13 * s, 0.36 * s, 0.15 * s), sleeveMat);
    fArmL.position.set(-0.36 * s, 1.18 * s, 0.05 * s);
    this.group.add(fArmL);
    const fArmR = new THREE.Mesh(new THREE.BoxGeometry(0.13 * s, 0.36 * s, 0.15 * s), sleeveMat);
    fArmR.position.set(0.36 * s, 1.18 * s, 0.05 * s);
    this.group.add(fArmR);
    // Hands
    const handL = new THREE.Mesh(new THREE.BoxGeometry(0.12 * s, 0.13 * s, 0.14 * s), gloveMat);
    handL.position.set(-0.36 * s, 0.97 * s, 0.06 * s);
    this.group.add(handL);
    const handR = new THREE.Mesh(new THREE.BoxGeometry(0.12 * s, 0.13 * s, 0.14 * s), gloveMat);
    handR.position.set(0.36 * s, 0.97 * s, 0.06 * s);
    this.group.add(handR);

    // Legs
    const pantsMat = new THREE.MeshStandardMaterial({ color: fatigueColor, roughness: 0.92 });
    const bootMat = new THREE.MeshStandardMaterial({ color: 0x1a1410, roughness: 0.6 });
    this.legL = new THREE.Mesh(new THREE.BoxGeometry(0.18 * s, 0.45 * s, 0.2 * s), pantsMat);
    this.legL.position.set(-0.13 * s, 0.65 * s, 0);
    this.legL.castShadow = true;
    this.group.add(this.legL);
    this.legR = new THREE.Mesh(new THREE.BoxGeometry(0.18 * s, 0.45 * s, 0.2 * s), pantsMat);
    this.legR.position.set(0.13 * s, 0.65 * s, 0);
    this.legR.castShadow = true;
    this.group.add(this.legR);
    const shinL = new THREE.Mesh(new THREE.BoxGeometry(0.16 * s, 0.35 * s, 0.18 * s), pantsMat);
    shinL.position.set(-0.13 * s, 0.22 * s, 0);
    this.group.add(shinL);
    const shinR = new THREE.Mesh(new THREE.BoxGeometry(0.16 * s, 0.35 * s, 0.18 * s), pantsMat);
    shinR.position.set(0.13 * s, 0.22 * s, 0);
    this.group.add(shinR);
    const bootL = new THREE.Mesh(new THREE.BoxGeometry(0.18 * s, 0.12 * s, 0.28 * s), bootMat);
    bootL.position.set(-0.13 * s, 0.06 * s, 0.04 * s);
    this.group.add(bootL);
    const bootR = new THREE.Mesh(new THREE.BoxGeometry(0.18 * s, 0.12 * s, 0.28 * s), bootMat);
    bootR.position.set(0.13 * s, 0.06 * s, 0.04 * s);
    this.group.add(bootR);

    // Gun
    this.gun = new THREE.Group();
    const gunBody = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.08, 0.55),
      new THREE.MeshStandardMaterial({ color: 0x111, roughness: 0.55, metalness: 0.6 })
    );
    this.gun.add(gunBody);
    const gunBarrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.02, 0.02, 0.25, 6),
      new THREE.MeshStandardMaterial({ color: 0x080808, metalness: 0.85 })
    );
    gunBarrel.rotation.x = Math.PI / 2;
    gunBarrel.position.z = -0.4;
    this.gun.add(gunBarrel);
    this.gun.position.set(0.18, 1.35, 0.35);
    this.group.add(this.gun);

    // Muzzle flash (hidden by default)
    this.muzzleFlash = new THREE.PointLight(0xffaa44, 0, 4, 2);
    this.muzzleFlash.position.set(0.18, 1.35, 0.7);
    this.group.add(this.muzzleFlash);

    // Invisible hit collider for raycasts (PvP)
    const hitGeo = new THREE.BoxGeometry(0.7, 2.25, 0.5);
    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    this.hitMesh = new THREE.Mesh(hitGeo, hitMat);
    this.hitMesh.position.y = 1.12;
    this.hitMesh.userData.remotePlayer = this;
    this.group.add(this.hitMesh);

    Game.scene.add(this.group);
  }

  buildNameplate() {
    const el = document.createElement('div');
    el.className = 'mp-nameplate-floating';
    el.textContent = this.name;
    this.nameplate = el;
    document.getElementById('mpNameplates').appendChild(el);
  }

  applyState(s) {
    // Smooth interpolation to incoming state
    this.targetPosition.set(s.x, s.y, s.z);
    this.targetYaw = s.yaw;
    this.pitch = s.pitch;
    if (typeof s.health === 'number') this.health = s.health;
    if (typeof s.dead === 'boolean') this.dead = s.dead;
    if (s.weapon) this.weapon = s.weapon;
    this.moving = !!s.moving;
    if (s.shooting) this.shootFlashTime = 0.06;
    this.lastUpdate = performance.now();
  }

  update(dt) {
    if (this.dead) {
      this.group.visible = false;
      this.nameplate.style.display = 'none';
      return;
    }
    this.group.visible = true;

    // Smoothly lerp position toward target
    this.position.x += (this.targetPosition.x - this.position.x) * Math.min(1, dt * 12);
    this.position.y += (this.targetPosition.y - this.position.y) * Math.min(1, dt * 12);
    this.position.z += (this.targetPosition.z - this.position.z) * Math.min(1, dt * 12);

    // Yaw — shortest-path interpolation
    let dy = this.targetYaw - this.yaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    this.yaw += dy * Math.min(1, dt * 14);

    this.group.position.copy(this.position);
    this.group.rotation.y = this.yaw;

    // Walk animation
    if (this.moving) {
      this.bobTime += dt * 6;
      this.legL.rotation.x = Math.sin(this.bobTime) * 0.35;
      this.legR.rotation.x = -Math.sin(this.bobTime) * 0.35;
      this.armL.rotation.x = -Math.sin(this.bobTime) * 0.25;
    } else {
      this.legL.rotation.x *= 0.85;
      this.legR.rotation.x *= 0.85;
      this.armL.rotation.x *= 0.85;
    }

    // Muzzle flash decay
    if (this.shootFlashTime > 0) {
      this.muzzleFlash.intensity = Math.min(2.5, this.shootFlashTime * 40);
      this.shootFlashTime -= dt;
    } else {
      this.muzzleFlash.intensity = 0;
    }

    // Update floating nameplate
    const screen = this.position.clone();
    screen.y += 2.5;
    screen.project(Game.camera);
    if (screen.z < 1) {
      const x = (screen.x * 0.5 + 0.5) * window.innerWidth;
      const y = (-screen.y * 0.5 + 0.5) * window.innerHeight;
      // Distance-based scale
      const dist = this.position.distanceTo(Game.player.position);
      const opacity = Math.max(0, Math.min(1, (40 - dist) / 30));
      this.nameplate.style.display = opacity > 0.05 ? 'block' : 'none';
      this.nameplate.style.left = x + 'px';
      this.nameplate.style.top = y + 'px';
      this.nameplate.style.opacity = opacity;
      this.nameplate.textContent = `${this.name} · ${Math.max(0, Math.round(this.health))}HP`;
    } else {
      this.nameplate.style.display = 'none';
    }
  }

  destroy() {
    if (this.group) {
      Game.scene.remove(this.group);
      this.group.traverse(o => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          if (Array.isArray(o.material)) o.material.forEach(m => m.dispose());
          else o.material.dispose();
        }
      });
    }
    if (this.nameplate && this.nameplate.parentNode) {
      this.nameplate.parentNode.removeChild(this.nameplate);
    }
  }
}

// ============================================================
// NET — multiplayer via PeerJS
// ============================================================
const Net = {
  // State
  enabled: false,
  isHost: false,
  isPeer: false,           // true if joined as peer
  peerObj: null,           // PeerJS instance
  myId: null,              // our peer id
  myCode: null,            // 6-char shareable code (host only)
  myName: 'OPERATOR',      // local display name
  hostConn: null,          // connection to host (peer mode)
  peers: {},               // host: id -> { conn, name, lastInput, remote, frags, deaths }
  remotePlayers: {},       // id -> RemotePlayer (visual avatar)
  pendingHostStart: false,
  squadHudTimer: 0,
  lastInputSent: 0,
  lastWorldSent: 0,

  // Lobby + match
  lobbyMode: 'coop',       // 'coop' or 'dm'
  myFrags: 0,
  myDeaths: 0,
  matchFragLimit: 15,
  matchEndTime: 0,
  respawnAt: 0,            // timestamp when local player can respawn (dm only)

  // Constants
  PROTOCOL_VERSION: 3,     // bumped (Quick Match)
  INPUT_HZ: 20,
  WORLD_HZ: 15,
  CODE_PREFIX: 'BLACKOUT',
  DIRECTORY_ID: 'BLACKOUT-DIRECTORY-V3',  // shared discovery peer
  ANNOUNCE_INTERVAL_MS: 5000,
  LOBBY_TTL_MS: 15000,     // remove stale lobbies older than this
  MAX_PLAYERS: 8,
  RESPAWN_DELAY: 3000,
  MATCH_DURATION_MS: 5 * 60 * 1000,

  // Quick Match state
  isDirectory: false,           // we are the directory host
  directoryConn: null,          // connection to directory (when not directory)
  directoryAnnounceTimer: null,
  publicLobbies: {},            // id -> { code, hostName, mode, players, max, lastSeen }
  directoryClients: {},         // directory: connId -> conn
  isPublic: false,              // host: announce to directory

  // Generate a 6-char alphanumeric code (no ambiguous chars)
  genCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return code;
  },

  isAvailable() {
    return typeof window.Peer !== 'undefined';
  },

  generateName() {
    const adjectives = ['SHADOW', 'GHOST', 'VIPER', 'WRAITH', 'STORM', 'RAVEN', 'BLADE', 'SURGE', 'PHANTOM', 'IRON'];
    const nums = Math.floor(Math.random() * 90) + 10;
    return adjectives[Math.floor(Math.random() * adjectives.length)] + nums;
  },

  // ===================== HOST =====================
  async startHost() {
    if (!this.isAvailable()) {
      this.uiHostStatus('PeerJS not loaded. Check your connection.', 'error');
      return;
    }
    this.cleanup();
    this.isHost = true;
    this.enabled = true;
    this.myCode = this.genCode();
    this.myName = this.generateName();
    const fullId = `${this.CODE_PREFIX}-${this.myCode}`;

    this.uiHostStatus('Connecting to broker...');
    try {
      this.peerObj = new Peer(fullId, {
        debug: 0,
        config: {
          'iceServers': [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
          ]
        }
      });
    } catch(e) {
      this.uiHostStatus('Failed to initialize: ' + e.message, 'error');
      return;
    }

    this.peerObj.on('open', id => {
      this.myId = id;
      document.getElementById('mpHostCode').textContent = this.myCode;
      this.uiHostStatus('Lobby open. Waiting for squad members...', 'success');
      this.refreshHostRoster();
    });

    this.peerObj.on('connection', conn => {
      this.handleIncomingPeer(conn);
    });

    this.peerObj.on('error', err => {
      console.warn('PeerJS error:', err);
      if (err.type === 'unavailable-id') {
        // Code collision, retry with new code
        this.uiHostStatus('Code conflict, retrying...');
        setTimeout(() => this.startHost(), 600);
      } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
        this.uiHostStatus('Network error: broker unreachable.', 'error');
      } else if (err.type === 'browser-incompatible') {
        this.uiHostStatus('Browser does not support WebRTC.', 'error');
      } else {
        this.uiHostStatus('Error: ' + err.type, 'error');
      }
    });

    this.peerObj.on('disconnected', () => {
      this.uiHostStatus('Disconnected from broker.', 'error');
    });
  },

  handleIncomingPeer(conn) {
    if (Object.keys(this.peers).length >= 7) {
      // Max 8 total (host + 7)
      conn.on('open', () => {
        conn.send({ t: 'kick', reason: 'Squad full (8/8)' });
        setTimeout(() => conn.close(), 500);
      });
      return;
    }
    conn.on('open', () => {
      const peerData = {
        conn: conn,
        name: 'OPERATOR',
        joined: Date.now(),
        lastInput: { x: 0, y: 1.7, z: 0, yaw: 0, pitch: 0, health: 100, dead: false, weapon: 'rifle' },
        ping: 0,
        lastPingTime: 0,
        frags: 0,
        deaths: 0,
      };
      this.peers[conn.peer] = peerData;
      // Send welcome with version, host info, mode
      conn.send({
        t: 'welcome',
        v: this.PROTOCOL_VERSION,
        hostId: this.myId,
        hostName: this.myName,
        mode: this.lobbyMode,
        squad: this.getRoster(),
      });
      this.refreshHostRoster();
      this.uiHostStatus(`${Object.keys(this.peers).length + 1}/8 members connected.`, 'success');
    });
    conn.on('data', data => this.onHostReceiveFromPeer(conn.peer, data));
    conn.on('close', () => this.onPeerDisconnect(conn.peer));
    conn.on('error', err => {
      console.warn('Conn error:', err);
      this.onPeerDisconnect(conn.peer);
    });
  },

  onPeerDisconnect(peerId) {
    if (this.peers[peerId]) {
      const name = this.peers[peerId].name;
      delete this.peers[peerId];
      this.removeRemotePlayer(peerId);
      this.refreshHostRoster();
      // Notify other peers
      this.broadcast({ t: 'leave', id: peerId, name }, peerId);
      this.uiHostStatus(`${name} left the squad.`, '');
    }
  },

  onHostReceiveFromPeer(peerId, msg) {
    const peer = this.peers[peerId];
    if (!peer) return;
    switch (msg.t) {
      case 'hello':
        peer.name = (msg.name || 'OPERATOR').toString().slice(0, 16).toUpperCase();
        // Echo updated roster to all
        this.broadcast({ t: 'roster', squad: this.getRoster() });
        this.refreshHostRoster();
        break;
      case 'input':
        peer.lastInput = msg.s;
        // Spawn remote avatar if not present
        if (!this.remotePlayers[peerId] && Game.state === 'playing') {
          this.remotePlayers[peerId] = new RemotePlayer(peerId, peer.name, 0x00ff8c);
        }
        if (this.remotePlayers[peerId]) {
          this.remotePlayers[peerId].applyState(msg.s);
        }
        // Forward to other peers
        this.broadcast({ t: 'remoteState', id: peerId, name: peer.name, s: msg.s }, peerId);
        break;
      case 'shotHit':
        // Peer claims a hit on AI enemy — apply to local enemy
        this.applyShotHit(msg.enemyIdx, msg.dmg, msg.headshot, peerId);
        break;
      case 'playerHit':
        // PvP: peer claims a hit on another player (or host)
        this.applyPlayerHit(msg.targetId, msg.dmg, msg.headshot, peerId);
        break;
      case 'respawn':
        // Peer reports they have respawned (DM mode)
        if (peer.lastInput) {
          peer.lastInput.dead = false;
          peer.lastInput.health = 100;
        }
        break;
      case 'pong':
        if (peer.lastPingTime) {
          peer.ping = performance.now() - peer.lastPingTime;
        }
        break;
      case 'chat':
        this.broadcast({ t: 'chat', from: peer.name, text: msg.text });
        UI.addKill && UI.addKill(`[${peer.name}] ${msg.text}`, '#00d9ff');
        break;
    }
  },

  // ===================== JOIN (PEER) =====================
  async startJoin(code) {
    if (!this.isAvailable()) {
      this.uiJoinStatus('PeerJS not loaded.', 'error');
      return;
    }
    code = (code || '').toUpperCase().trim();
    if (code.length !== 6) {
      this.uiJoinStatus('Enter a 6-character code.', 'error');
      return;
    }
    this.cleanup();
    this.isPeer = true;
    this.enabled = true;
    this.myName = this.generateName();
    this.myCode = null;

    this.uiJoinStatus('Connecting to broker...');
    try {
      this.peerObj = new Peer(undefined, {
        debug: 0,
        config: {
          'iceServers': [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
          ]
        }
      });
    } catch(e) {
      this.uiJoinStatus('Failed to initialize: ' + e.message, 'error');
      return;
    }

    this.peerObj.on('open', myId => {
      this.myId = myId;
      const hostId = `${this.CODE_PREFIX}-${code}`;
      this.uiJoinStatus('Connecting to squad ' + code + '...');
      const conn = this.peerObj.connect(hostId, { reliable: true });
      this.hostConn = conn;
      let opened = false;
      const timer = setTimeout(() => {
        if (!opened) {
          this.uiJoinStatus('Squad code not found or unreachable.', 'error');
          this.cleanup();
        }
      }, 8000);
      conn.on('open', () => {
        opened = true;
        clearTimeout(timer);
        // Send hello with our name
        conn.send({ t: 'hello', name: this.myName });
        this.uiJoinStatus('Connected. Waiting for deploy.', 'success');
        // Switch to joined-lobby UI
        document.getElementById('mpJoinLobby').classList.add('hidden');
        document.getElementById('mpJoinedLobby').classList.remove('hidden');
        this.refreshJoinedRoster([{ name: 'HOST', isHost: true }, { name: this.myName + ' (YOU)', isYou: true }]);
        // Begin sending inputs immediately
      });
      conn.on('data', data => this.onPeerReceiveFromHost(data));
      conn.on('close', () => {
        if (!opened) {
          clearTimeout(timer);
          this.uiJoinStatus('Could not connect to squad.', 'error');
        } else {
          this.onHostDisconnect();
        }
      });
      conn.on('error', err => {
        console.warn('Conn error:', err);
        this.uiJoinStatus('Connection error.', 'error');
      });
    });

    this.peerObj.on('error', err => {
      console.warn('PeerJS error:', err);
      if (err.type === 'peer-unavailable') {
        this.uiJoinStatus('Squad code not found.', 'error');
      } else if (err.type === 'network' || err.type === 'server-error') {
        this.uiJoinStatus('Network error: broker unreachable.', 'error');
      } else {
        this.uiJoinStatus('Error: ' + err.type, 'error');
      }
    });
  },

  onPeerReceiveFromHost(msg) {
    switch (msg.t) {
      case 'welcome':
        if (msg.v !== this.PROTOCOL_VERSION) {
          this.uiJoinStatus('Version mismatch with squad. Both sides need the latest version.', 'error');
          this.leave();
          return;
        }
        this.lobbyMode = msg.mode || 'coop';
        this.refreshJoinedRoster(msg.squad);
        this.updateJoinedHint();
        break;
      case 'roster':
        this.refreshJoinedRoster(msg.squad);
        break;
      case 'modeChange':
        this.lobbyMode = msg.mode;
        this.updateJoinedHint();
        break;
      case 'kick':
        this.uiJoinStatus('Kicked: ' + (msg.reason || 'unknown'), 'error');
        this.leave();
        break;
      case 'startGame':
        Game.netSeed = msg.seed;
        Game.netWeather = msg.weather;
        this.lobbyMode = msg.mode || 'coop';
        this.matchEndTime = msg.matchEndTime || 0;
        this.myFrags = 0;
        this.myDeaths = 0;
        document.getElementById('mpJoinedLobby').classList.add('hidden');
        document.getElementById('mpMenu').classList.add('hidden');
        if (this.lobbyMode === 'dm') {
          startGameDeathmatchAsPeer();
        } else {
          startGameAsPeer();
        }
        break;
      case 'world':
        this.applyWorldSnapshot(msg);
        break;
      case 'remoteState':
        // Another peer's state forwarded by host
        if (msg.id !== this.myId) {
          if (!this.remotePlayers[msg.id] && Game.state === 'playing') {
            this.remotePlayers[msg.id] = new RemotePlayer(msg.id, msg.name, 0x00ff8c);
          }
          if (this.remotePlayers[msg.id]) this.remotePlayers[msg.id].applyState(msg.s);
        }
        break;
      case 'leave':
        this.removeRemotePlayer(msg.id);
        UI.addKill && UI.addKill(`${msg.name || 'OPERATOR'} disconnected`, '#ff6666');
        break;
      case 'youDied':
        // Peer was fragged in DM
        if (Game.player) {
          Game.player.health = 0;
          Game.state = 'dead';
          Game.player.killStreak = 0;
        }
        this.myDeaths++;
        this.respawnAt = msg.respawnAt || (performance.now() + this.RESPAWN_DELAY);
        UI.addKill && UI.addKill(`KIA — ${msg.killer}${msg.headshot ? ' (HS)' : ''}`, '#ff6666');
        UI.showKillcam && UI.showKillcam(msg.killer || 'OPERATOR');
        // Hide death menu — we'll auto-respawn
        document.getElementById('gameOverMenu').classList.add('hidden');
        break;
      case 'damaged':
        if (Game.player && Game.state === 'playing') {
          Game.player.health = msg.hp;
          Game.player.lastDamageTime = Game.clock.getElapsedTime();
          UI.update();
          UI.flashDamage && UI.flashDamage();
        }
        break;
      case 'playerRespawn':
        // Some other player respawned (or it's us)
        if (msg.id === this.myId && Game.player) {
          Game.player.position.set(msg.x, msg.y, msg.z);
          Game.player.health = Game.player.maxHealth;
          Game.state = 'playing';
        } else if (this.remotePlayers[msg.id]) {
          this.remotePlayers[msg.id].targetPosition.set(msg.x, msg.y, msg.z);
          this.remotePlayers[msg.id].dead = false;
          this.remotePlayers[msg.id].health = 100;
        }
        break;
      case 'frag':
        UI.addKill && UI.addKill(`${msg.killer} → ${msg.victim}${msg.headshot ? ' (HS)' : ''}`, '#ffaa44');
        break;
      case 'scores':
        Net.lastScores = msg.scores;
        // Update local frag count
        if (msg.scores) {
          const me = msg.scores.find(s => s.id === Net.myId);
          if (me) {
            // Detect a new kill (frag count went up)
            if (me.frags > Net.myFrags && Game.player) {
              Game.player.registerKill(false);
            }
            Net.myFrags = me.frags;
            Net.myDeaths = me.deaths;
          }
        }
        break;
      case 'matchEnd':
        Net.handleMatchEnd(msg.winner, msg.scores);
        break;
      case 'chat':
        UI.addKill && UI.addKill(`[${msg.from}] ${msg.text}`, '#00d9ff');
        break;
      case 'ping':
        this.hostConn.send({ t: 'pong' });
        break;
    }
  },

  onHostDisconnect() {
    if (Game.state === 'playing') {
      UI.addKill && UI.addKill('SQUAD LEADER DISCONNECTED', '#ff6666');
    }
    this.uiJoinStatus('Squad leader disconnected.', 'error');
    this.cleanup();
  },

  // ===================== HOST GAME LOOP =====================
  hostStartGame() {
    if (!this.isHost) return;
    if (Object.keys(this.peers).length === 0 && this.lobbyMode === 'dm') {
      this.uiHostStatus('Deathmatch needs at least 2 players.', 'error');
      return;
    }
    // Generate shared seed
    const seed = Math.floor(Math.random() * 1000000);
    Game.netSeed = seed;
    // Reset frags/deaths
    this.myFrags = 0;
    this.myDeaths = 0;
    Object.values(this.peers).forEach(p => { p.frags = 0; p.deaths = 0; });
    this.matchEndTime = (this.lobbyMode === 'dm') ? performance.now() + this.MATCH_DURATION_MS : 0;
    this.respawnAt = 0;
    // Broadcast start
    this.broadcast({
      t: 'startGame',
      seed: seed,
      weather: Game.weather || null,
      mode: this.lobbyMode,
      matchEndTime: this.matchEndTime,
    });
    document.getElementById('mpHostLobby').classList.add('hidden');
    document.getElementById('mpMenu').classList.add('hidden');
    if (this.lobbyMode === 'dm') {
      startGameDeathmatch();
    } else {
      startGame();
    }
  },

  // Periodic host: send world snapshots to all peers
  hostBroadcastWorld() {
    if (!this.isHost || Game.state !== 'playing') return;
    const now = performance.now();
    if (now - this.lastWorldSent < 1000 / this.WORLD_HZ) return;
    this.lastWorldSent = now;
    // Build snapshot
    const snap = {
      t: 'world',
      tick: Math.floor(now),
      mode: this.lobbyMode,
      // Host player state
      host: {
        id: this.myId,
        name: this.myName,
        x: Game.player.position.x,
        y: Game.player.position.y,
        z: Game.player.position.z,
        yaw: Game.player.yaw,
        pitch: Game.player.pitch,
        health: Game.player.health,
        dead: Game.player.health <= 0,
        weapon: Game.player.currentWeapon,
        moving: (Math.abs(Game.player.velocity.x) + Math.abs(Game.player.velocity.z)) > 0.5,
      },
      // Compact enemies array (only in coop mode)
      enemies: this.lobbyMode === 'coop' ? Game.enemies.filter(e => !e.dead).map((e, i) => ({
        i: i,
        t: e.type,
        x: e.position.x, y: e.position.y, z: e.position.z,
        h: Math.round(e.health),
      })) : [],
      // All peer states (for cross-peer visibility in DM)
      peers: Object.entries(this.peers).map(([pid, p]) => ({
        id: pid,
        name: p.name,
        ...p.lastInput,
        frags: p.frags || 0,
        deaths: p.deaths || 0,
      })),
      // Pickups
      pickups: Game.pickups.map(p => ({
        x: p.position.x, y: p.position.y, z: p.position.z,
        t: p.type,
      })),
      wave: Game.wave,
      score: Game.score,
      matchEndTime: this.matchEndTime,
    };
    this.broadcast(snap);
  },

  // ===================== PEER GAME LOOP =====================
  peerSendInput() {
    if (!this.isPeer || !this.hostConn || !Game.player) return;
    const now = performance.now();
    if (now - this.lastInputSent < 1000 / this.INPUT_HZ) return;
    this.lastInputSent = now;
    try {
      this.hostConn.send({
        t: 'input',
        s: {
          x: Game.player.position.x,
          y: Game.player.position.y,
          z: Game.player.position.z,
          yaw: Game.player.yaw,
          pitch: Game.player.pitch,
          health: Game.player.health,
          dead: Game.state === 'dead',
          weapon: Game.player.currentWeapon,
          moving: Game.player.velocity ?
            (Math.abs(Game.player.velocity.x) + Math.abs(Game.player.velocity.z)) > 0.5 : false,
          shooting: Input.mouseDown || (MobileControls && MobileControls.firing),
        }
      });
    } catch(e) { /* ignore */ }
  },

  applyWorldSnapshot(snap) {
    if (!this.isPeer) return;
    if (snap.mode) this.lobbyMode = snap.mode;
    if (snap.matchEndTime) this.matchEndTime = snap.matchEndTime;

    // Apply host player as a remote
    if (snap.host && snap.host.id) {
      if (!this.remotePlayers[snap.host.id] && Game.state === 'playing') {
        this.remotePlayers[snap.host.id] = new RemotePlayer(snap.host.id, snap.host.name || 'HOST', 0x00d9ff);
      }
      const rp = this.remotePlayers[snap.host.id];
      if (rp) rp.applyState(snap.host);
    }

    // Apply other peers' states (for cross-peer visibility)
    if (snap.peers) {
      snap.peers.forEach(p => {
        if (p.id === this.myId) return; // skip self
        if (!this.remotePlayers[p.id] && Game.state === 'playing') {
          this.remotePlayers[p.id] = new RemotePlayer(p.id, p.name, 0x00ff8c);
        }
        const rp = this.remotePlayers[p.id];
        if (rp) rp.applyState(p);
      });
      // Remove disconnected peers
      const seen = new Set([snap.host.id, ...snap.peers.map(p => p.id)]);
      Object.keys(this.remotePlayers).forEach(id => {
        if (!seen.has(id)) this.removeRemotePlayer(id);
      });
    }

    // Sync enemies (peer is read-only, only in coop mode)
    if (snap.enemies && this.lobbyMode === 'coop') {
      const seen = new Set();
      snap.enemies.forEach(es => {
        let e = Game.enemies[es.i];
        if (!e) {
          Game.enemies[es.i] = new Enemy(new THREE.Vector3(es.x, es.y, es.z), es.t);
          e = Game.enemies[es.i];
        } else if (e.dead) {
          e.dead = false;
          e.health = es.h;
          if (e.group) {
            e.group.visible = true;
            if (!Game.scene.children.includes(e.group)) {
              Game.scene.add(e.group);
            }
          }
        }
        if (e) {
          e.position.set(es.x, es.y, es.z);
          if (e.group) e.group.position.copy(e.position);
          e.health = es.h;
          seen.add(es.i);
        }
      });
      Game.enemies.forEach((e, i) => {
        if (e && !e.dead && !seen.has(i)) {
          e.dead = true;
          if (e.group) e.group.visible = false;
        }
      });
    }

    Game.wave = snap.wave;
    Game.score = snap.score;
    UI.update();
  },

  applyShotHit(enemyIdx, dmg, headshot, fromPeerId) {
    // Host applies a hit reported by a peer
    const e = Game.enemies[enemyIdx];
    if (!e || e.dead) return;
    e.takeDamage(dmg, headshot);
    if (e.dead) {
      const peer = this.peers[fromPeerId];
      if (peer) {
        UI.addKill && UI.addKill(`${peer.name} eliminated ${e.type.toUpperCase()}`, '#00ff8c');
      }
    }
  },

  applyPlayerHit(targetId, dmg, headshot, fromPeerId) {
    // PvP hit: apply to either the host (us) or another peer
    if (this.lobbyMode !== 'dm') return;

    const isFromHost = (fromPeerId === this.myId);
    const attacker = isFromHost ? null : this.peers[fromPeerId];
    const attackerName = isFromHost ? this.myName : (attacker ? attacker.name : 'OPERATOR');

    if (targetId === this.myId) {
      // Host is the target
      if (Game.state !== 'playing' || !Game.player) return;
      if (Game.player.health <= 0) return;
      // Don't damage self
      if (isFromHost) return;
      Game.player.takeDamage(dmg, new THREE.Vector3());
      if (Game.player.health <= 0) {
        if (attacker) attacker.frags = (attacker.frags || 0) + 1;
        this.myDeaths++;
        Game.player.killStreak = 0;
        UI.addKill && UI.addKill(`${attackerName} → ${this.myName}${headshot ? ' (HS)' : ''}`, '#ff6666');
        UI.showKillcam && UI.showKillcam(attackerName);
        this.broadcast({ t: 'frag', killer: attackerName, victim: this.myName, headshot });
        this.broadcast({ t: 'scores', scores: this.getScores() });
        this.checkMatchEnd();
        this.scheduleHostRespawn();
      }
    } else {
      // Target is another peer
      const target = this.peers[targetId];
      if (!target) return;
      if (target.lastInput.dead) return;
      // Don't damage self
      if (fromPeerId === targetId) return;
      target.lastInput.health = (target.lastInput.health || 100) - dmg;
      if (target.lastInput.health <= 0) {
        target.lastInput.dead = true;
        target.lastInput.health = 0;
        target.deaths = (target.deaths || 0) + 1;
        if (isFromHost) {
          this.myFrags++;
          // CoD-style streak banner for the host
          if (Game.player) Game.player.registerKill(headshot);
        } else if (attacker) {
          attacker.frags = (attacker.frags || 0) + 1;
        }
        UI.addKill && UI.addKill(`${attackerName} → ${target.name}${headshot ? ' (HS)' : ''}`, '#ff6666');
        // Tell the victim they died
        try {
          target.conn.send({
            t: 'youDied',
            killer: attackerName,
            headshot: headshot,
            respawnAt: performance.now() + this.RESPAWN_DELAY,
          });
        } catch(e) {}
        this.broadcast({ t: 'frag', killer: attackerName, victim: target.name, headshot });
        this.broadcast({ t: 'scores', scores: this.getScores() });
        this.checkMatchEnd();
      } else {
        // Just damage
        try {
          target.conn.send({ t: 'damaged', dmg, fromName: attackerName, hp: target.lastInput.health });
        } catch(e) {}
      }
    }
  },

  scheduleHostRespawn() {
    if (this.lobbyMode !== 'dm') return;
    this.respawnAt = performance.now() + this.RESPAWN_DELAY;
  },

  hostDoRespawnIfReady() {
    if (this.lobbyMode !== 'dm' || !this.isHost) return;
    if (!this.respawnAt) return;
    if (performance.now() < this.respawnAt) return;
    if (Game.state !== 'dead' || !Game.player) return;
    // Respawn host
    const sp = this.randomSpawnPoint();
    Game.player.position.copy(sp);
    Game.player.velocity.set(0, 0, 0);
    Game.player.health = Game.player.maxHealth;
    Game.player.armor = 50;
    Game.state = 'playing';
    this.respawnAt = 0;
    UI.update();
    UI.show();
    document.getElementById('mpRespawn').classList.remove('show');
    this.broadcast({ t: 'playerRespawn', id: this.myId, x: sp.x, y: sp.y, z: sp.z });
  },

  getScores() {
    const scores = [
      { id: this.myId, name: this.myName, frags: this.myFrags || 0, deaths: this.myDeaths || 0, isHost: true },
    ];
    Object.entries(this.peers).forEach(([pid, p]) => {
      scores.push({ id: pid, name: p.name, frags: p.frags || 0, deaths: p.deaths || 0 });
    });
    scores.sort((a, b) => b.frags - a.frags || a.deaths - b.deaths);
    return scores;
  },

  checkMatchEnd() {
    if (this.lobbyMode !== 'dm' || !this.isHost) return;
    const scores = this.getScores();
    const top = scores[0];
    if (top && top.frags >= this.matchFragLimit) {
      this.broadcast({ t: 'matchEnd', winner: top.name, scores });
      // Show locally too
      Net.handleMatchEnd(top.name, scores);
    } else if (this.matchEndTime && performance.now() >= this.matchEndTime) {
      this.broadcast({ t: 'matchEnd', winner: top ? top.name : '—', scores });
      Net.handleMatchEnd(top ? top.name : '—', scores);
    }
  },

  handleMatchEnd(winner, scores) {
    Game.state = 'finished';
    document.getElementById('victoryMenu').classList.remove('hidden');
    const root = document.getElementById('victoryMenu').querySelector('.menu-content');
    if (root) {
      root.innerHTML = `
        <div class="overlay-message" style="color:#ffce00;">MATCH OVER</div>
        <div style="color:#888; letter-spacing:4px; margin-bottom:12px; font-size:12px;">// WINNER: ${winner} //</div>
        <div class="menu-divider"></div>
        <div style="margin: 14px 0; max-width: 360px; margin: 14px auto;">
          ${scores.map((s, i) => `
            <div class="mp-roster-row ${s.isHost ? 'host' : 'peer'}" style="background: ${i === 0 ? 'rgba(255,206,0,0.15)' : 'rgba(255,255,255,0.04)'};">
              <span class="mp-roster-name">${i+1}. ${s.name}</span>
              <span class="mp-roster-tag">${s.frags} F · ${s.deaths} D</span>
            </div>
          `).join('')}
        </div>
        <button class="menu-btn" onclick="Net.leaveToMenu()">RETURN TO MENU</button>
      `;
    }
    if (document.exitPointerLock && !Device.isMobile) document.exitPointerLock();
  },

  leaveToMenu() {
    this.cleanup();
    returnToMenu();
  },

  randomSpawnPoint() {
    // 8 spawn rings around the city
    const points = [
      [-72, 1.7, -72], [72, 1.7, -72], [-72, 1.7, 72], [72, 1.7, 72],
      [0, 1.7, -85], [0, 1.7, 85], [-85, 1.7, 0], [85, 1.7, 0],
    ];
    const p = points[Math.floor(Math.random() * points.length)];
    return new THREE.Vector3(p[0], p[1], p[2]);
  },

  // ===================== UTILITIES =====================
  broadcast(msg, exceptId) {
    Object.entries(this.peers).forEach(([pid, peer]) => {
      if (pid === exceptId) return;
      if (peer.conn && peer.conn.open) {
        try { peer.conn.send(msg); } catch(e) {}
      }
    });
  },

  getRoster() {
    const list = [{ name: this.myName, isHost: true, isYou: this.isHost, ping: 0 }];
    Object.entries(this.peers).forEach(([pid, p]) => {
      list.push({ id: pid, name: p.name, ping: Math.round(p.ping) });
    });
    return list;
  },

  refreshHostRoster() {
    const root = document.getElementById('mpHostRoster');
    if (!root) return;
    const list = this.getRoster();
    root.innerHTML = list.map(p => `
      <div class="mp-roster-row ${p.isHost ? 'host' : 'peer'}">
        <span class="mp-roster-name">${p.name}</span>
        <span class="mp-roster-tag">${p.isHost ? 'HOST · YOU' : 'OPERATOR'}</span>
        ${p.ping !== undefined && !p.isHost ? `<span class="mp-roster-ping">${p.ping}ms</span>` : ''}
      </div>
    `).join('');
    const cnt = document.getElementById('mpHostCount');
    if (cnt) cnt.textContent = `${list.length}/${this.MAX_PLAYERS}`;
  },

  updateJoinedHint() {
    const el = document.getElementById('mpJoinedHint');
    if (!el) return;
    const modeLabel = this.lobbyMode === 'dm' ? 'DEATHMATCH' : 'CO-OP';
    el.textContent = `Connected — ${modeLabel}. Waiting for squad leader to deploy.`;
  },

  refreshJoinedRoster(squad) {
    const root = document.getElementById('mpJoinedRoster');
    if (!root || !squad) return;
    root.innerHTML = squad.map(p => `
      <div class="mp-roster-row ${p.isHost ? 'host' : (p.isYou ? 'you' : 'peer')}">
        <span class="mp-roster-name">${p.name}</span>
        <span class="mp-roster-tag">${p.isHost ? 'HOST' : (p.isYou ? 'YOU' : 'OPERATOR')}</span>
      </div>
    `).join('');
  },

  uiHostStatus(text, kind) {
    const el = document.getElementById('mpHostStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'mp-status' + (kind ? ' ' + kind : '');
  },
  uiJoinStatus(text, kind) {
    const el = document.getElementById('mpJoinStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'mp-status' + (kind ? ' ' + kind : '');
  },

  removeRemotePlayer(id) {
    if (this.remotePlayers[id]) {
      this.remotePlayers[id].destroy();
      delete this.remotePlayers[id];
    }
  },

  // Update squad HUD (top center)
  updateSquadHud() {
    const hud = document.getElementById('mpSquadHud');
    if (!hud) return;
    if (!this.enabled || Game.state !== 'playing') {
      hud.innerHTML = '';
      return;
    }
    const players = [];
    if (this.isHost) {
      Object.entries(this.peers).forEach(([pid, p]) => {
        const last = p.lastInput || {};
        players.push({ name: p.name, hp: last.health || 0, dead: last.dead });
      });
    }
    Object.values(this.remotePlayers).forEach(rp => {
      if (this.isHost) return; // already added above by lastInput
      players.push({ name: rp.name, hp: rp.health, dead: rp.dead });
    });
    hud.innerHTML = players.map(p => `
      <div class="mp-mate ${p.dead ? 'dead' : ''}">
        <span class="mp-mate-name">${p.name}</span>
        <span class="mp-mate-hp">${p.dead ? 'KIA' : Math.max(0, Math.round(p.hp)) + 'HP'}</span>
      </div>
    `).join('');
  },

  tick(dt) {
    if (!this.enabled) return;
    if (this.isHost) {
      this.hostBroadcastWorld();
      this.hostDoRespawnIfReady();
      // Periodic match end check
      if (this.lobbyMode === 'dm' && this.matchEndTime && performance.now() >= this.matchEndTime) {
        this.checkMatchEnd();
      }
    }
    if (this.isPeer) {
      this.peerSendInput();
      // Check respawn (DM peer)
      if (this.lobbyMode === 'dm' && this.respawnAt && performance.now() >= this.respawnAt) {
        this.peerRespawn();
      }
    }
    Object.values(this.remotePlayers).forEach(rp => rp.update(dt));
    this.squadHudTimer += dt;
    if (this.squadHudTimer > 0.25) {
      this.squadHudTimer = 0;
      this.updateSquadHud();
      this.updateMatchHud();
    }
    this.updateRespawnOverlay();
  },

  updateMatchHud() {
    if (!this.enabled || this.lobbyMode !== 'dm') return;
    const fragsEl = document.getElementById('mpMatchFrags');
    const timeEl = document.getElementById('mpMatchTime');
    if (!fragsEl || !timeEl) return;
    // Local player frags
    const myFrags = this.isHost ? this.myFrags : this.myFrags;
    fragsEl.textContent = myFrags;
    // Time remaining
    if (this.matchEndTime) {
      const remaining = Math.max(0, this.matchEndTime - performance.now());
      const m = Math.floor(remaining / 60000);
      const s = Math.floor((remaining % 60000) / 1000).toString().padStart(2, '0');
      timeEl.textContent = `${m}:${s}`;
    }
  },

  updateRespawnOverlay() {
    if (this.lobbyMode !== 'dm') return;
    const overlay = document.getElementById('mpRespawn');
    if (!overlay) return;
    const isDead = (this.isHost && Game.player && Game.player.health <= 0) ||
                   (this.isPeer && Game.state === 'dead');
    if (isDead && this.respawnAt) {
      const remaining = Math.max(0, this.respawnAt - performance.now());
      const seconds = Math.ceil(remaining / 1000);
      document.getElementById('mpRespawnTimer').textContent = seconds;
      overlay.classList.add('show');
    } else {
      overlay.classList.remove('show');
    }
  },

  peerRespawn() {
    if (!this.isPeer || !Game.player) return;
    const sp = this.randomSpawnPoint();
    Game.player.position.copy(sp);
    Game.player.velocity.set(0, 0, 0);
    Game.player.health = Game.player.maxHealth;
    Game.player.armor = 50;
    Game.state = 'playing';
    this.respawnAt = 0;
    UI.update();
    UI.show();
    document.getElementById('mpRespawn').classList.remove('show');
    document.getElementById('gameOverMenu').classList.add('hidden');
    if (this.hostConn) {
      try { this.hostConn.send({ t: 'respawn', x: sp.x, y: sp.y, z: sp.z }); } catch(e) {}
    }
  },

  leave() {
    this.cleanup();
    document.getElementById('mpJoinedLobby').classList.add('hidden');
    document.getElementById('mpJoinLobby').classList.add('hidden');
    document.getElementById('mpHostLobby').classList.add('hidden');
    document.getElementById('mpLanding').classList.remove('hidden');
  },

  // ========================================================================
  // PUBLIC DIRECTORY — discovery for online lobbies
  // ========================================================================
  // Called by Quick Match users — connects to or becomes the directory peer
  // and exchanges lobby info.
  async openDirectory() {
    if (!this.isAvailable()) return false;
    return new Promise((resolve) => {
      let probe;
      try {
        probe = new Peer(this.DIRECTORY_ID, {
          debug: 0,
          config: {
            'iceServers': [
              { urls: 'stun:stun.l.google.com:19302' },
              { urls: 'stun:stun1.l.google.com:19302' }
            ]
          }
        });
      } catch(e) {
        resolve({ ok: false, reason: 'init' }); return;
      }
      let resolved = false;
      probe.on('open', () => {
        if (resolved) return;
        resolved = true;
        // We claimed the directory ID
        this.isDirectory = true;
        this.peerObj = probe;
        this.myId = this.DIRECTORY_ID;
        // Listen for incoming connections from clients (hosts/joiners)
        probe.on('connection', (conn) => this.handleDirectoryConn(conn));
        // Periodic cleanup of stale lobbies
        this.directoryCleanupTimer = setInterval(() => this.cleanupStaleLobbies(), 5000);
        resolve({ ok: true, role: 'directory' });
      });
      probe.on('error', (err) => {
        if (resolved) return;
        if (err.type === 'unavailable-id') {
          // Directory exists; connect to it as a client
          resolved = true;
          probe.destroy();
          this._connectToDirectory().then(resolve);
        } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'browser-incompatible') {
          resolved = true;
          resolve({ ok: false, reason: 'network' });
        }
      });
      // Timeout fallback
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          try { probe.destroy(); } catch(e) {}
          resolve({ ok: false, reason: 'timeout' });
        }
      }, 9000);
    });
  },

  async _connectToDirectory() {
    return new Promise((resolve) => {
      // Create a fresh peer with random ID, then connect to directory
      let probe;
      try {
        probe = new Peer(undefined, {
          debug: 0,
          config: {
            'iceServers': [
              { urls: 'stun:stun.l.google.com:19302' },
              { urls: 'stun:stun1.l.google.com:19302' }
            ]
          }
        });
      } catch(e) {
        resolve({ ok: false, reason: 'init' }); return;
      }
      let resolved = false;
      probe.on('open', (myId) => {
        const conn = probe.connect(this.DIRECTORY_ID, { reliable: true });
        const timeout = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            try { probe.destroy(); } catch(e) {}
            resolve({ ok: false, reason: 'timeout' });
          }
        }, 6000);
        conn.on('open', () => {
          clearTimeout(timeout);
          if (resolved) return;
          resolved = true;
          this.peerObj = probe;
          this.myId = myId;
          this.directoryConn = conn;
          conn.on('data', (data) => this.onDirectoryData(data));
          conn.on('close', () => { this.directoryConn = null; });
          resolve({ ok: true, role: 'client' });
        });
      });
      probe.on('error', (err) => {
        if (resolved) return;
        resolved = true;
        try { probe.destroy(); } catch(e) {}
        if (err.type === 'peer-unavailable') {
          // Directory disappeared — caller will retry as directory
          resolve({ ok: false, reason: 'no-directory' });
        } else {
          resolve({ ok: false, reason: err.type || 'error' });
        }
      });
    });
  },

  handleDirectoryConn(conn) {
    conn.on('open', () => {
      this.directoryClients[conn.peer] = conn;
      // Send current lobby list right away
      conn.send({ t: 'lobbies', list: this.getLobbyList() });
    });
    conn.on('data', (data) => {
      if (data.t === 'announce') {
        // Host registering or refreshing their lobby
        this.publicLobbies[data.lobby.id] = {
          ...data.lobby,
          lastSeen: Date.now(),
        };
        this.broadcastLobbyList();
      } else if (data.t === 'remove') {
        delete this.publicLobbies[data.id];
        this.broadcastLobbyList();
      } else if (data.t === 'list') {
        // Client requesting fresh list
        conn.send({ t: 'lobbies', list: this.getLobbyList() });
      }
    });
    conn.on('close', () => {
      delete this.directoryClients[conn.peer];
    });
    conn.on('error', () => {
      delete this.directoryClients[conn.peer];
    });
  },

  onDirectoryData(data) {
    if (data.t === 'lobbies') {
      this.publicLobbies = {};
      (data.list || []).forEach(l => { this.publicLobbies[l.id] = l; });
      this.renderLobbyList();
    }
  },

  getLobbyList() {
    return Object.values(this.publicLobbies)
      .filter(l => Date.now() - l.lastSeen < this.LOBBY_TTL_MS);
  },

  cleanupStaleLobbies() {
    const now = Date.now();
    let changed = false;
    Object.keys(this.publicLobbies).forEach(id => {
      if (now - this.publicLobbies[id].lastSeen > this.LOBBY_TTL_MS) {
        delete this.publicLobbies[id];
        changed = true;
      }
    });
    if (changed) this.broadcastLobbyList();
  },

  broadcastLobbyList() {
    const list = this.getLobbyList();
    Object.values(this.directoryClients).forEach(conn => {
      try { conn.send({ t: 'lobbies', list }); } catch(e) {}
    });
    this.renderLobbyList();
  },

  // Host: start announcing this lobby publicly
  async announcePublic() {
    if (!this.isHost || !this.myCode) return;
    this.isPublic = true;

    // Use a separate peer connection to the directory to avoid polluting
    // the host peer used for game traffic.
    if (!this._directoryPub) {
      try {
        this._directoryPub = new Peer(undefined, {
          debug: 0,
          config: { 'iceServers': [{ urls: 'stun:stun.l.google.com:19302' }] }
        });
      } catch(e) { return; }
      this._directoryPub.on('open', () => {
        const conn = this._directoryPub.connect(this.DIRECTORY_ID, { reliable: true });
        conn.on('open', () => {
          this._directoryPubConn = conn;
          this._sendAnnounce();
          this.directoryAnnounceTimer = setInterval(() => this._sendAnnounce(), this.ANNOUNCE_INTERVAL_MS);
        });
        conn.on('error', () => {});
        conn.on('close', () => {});
      });
      this._directoryPub.on('error', (err) => {
        // If the directory peer doesn't exist, try to claim it ourselves
        // (a separate dedicated directory peer in parallel with our game peer)
        if (err.type === 'peer-unavailable') {
          this._tryClaimDirectoryAsAux();
        }
      });
    } else {
      this._sendAnnounce();
    }
  },

  _sendAnnounce() {
    if (!this.isHost || !this.isPublic || !this.myCode) return;
    const lobby = {
      id: this.myCode,
      code: this.myCode,
      hostName: this.myName,
      mode: this.lobbyMode,
      players: 1 + Object.keys(this.peers).length,
      max: this.MAX_PLAYERS,
      v: this.PROTOCOL_VERSION,
      lastSeen: Date.now(),
    };
    if (this._directoryPubConn && this._directoryPubConn.open) {
      try { this._directoryPubConn.send({ t: 'announce', lobby }); } catch(e) {}
    } else if (this.isDirectory) {
      this.publicLobbies[lobby.id] = lobby;
      this.broadcastLobbyList();
    }
  },

  _tryClaimDirectoryAsAux() {
    // Last resort: try to become the directory while still hosting
    try {
      const dirPeer = new Peer(this.DIRECTORY_ID, {
        debug: 0,
        config: { 'iceServers': [{ urls: 'stun:stun.l.google.com:19302' }] }
      });
      dirPeer.on('open', () => {
        this.isDirectory = true;
        this._auxDirectoryPeer = dirPeer;
        dirPeer.on('connection', (conn) => this.handleDirectoryConn(conn));
        this.directoryCleanupTimer = setInterval(() => this.cleanupStaleLobbies(), 5000);
        // Add own lobby
        this.publicLobbies[this.myCode] = {
          id: this.myCode, code: this.myCode, hostName: this.myName,
          mode: this.lobbyMode, players: 1 + Object.keys(this.peers).length,
          max: this.MAX_PLAYERS, v: this.PROTOCOL_VERSION, lastSeen: Date.now(),
        };
      });
      dirPeer.on('error', () => { try { dirPeer.destroy(); } catch(e) {} });
    } catch(e) {}
  },

  stopAnnounce() {
    if (this.directoryAnnounceTimer) {
      clearInterval(this.directoryAnnounceTimer);
      this.directoryAnnounceTimer = null;
    }
    if (this._directoryPubConn && this.myCode) {
      try { this._directoryPubConn.send({ t: 'remove', id: this.myCode }); } catch(e) {}
    }
    if (this._directoryPub) {
      try { this._directoryPub.destroy(); } catch(e) {}
      this._directoryPub = null;
      this._directoryPubConn = null;
    }
    this.isPublic = false;
  },

  // Quick Match UI: open browser, populate list
  async openQuickMatch() {
    document.getElementById('mpQuickList').innerHTML = '<div class="quick-status">SCANNING NETWORK...</div>';
    document.getElementById('mpLanding').classList.add('hidden');
    document.getElementById('mpQuickMatch').classList.remove('hidden');

    const result = await this.openDirectory();
    if (!result.ok) {
      // Show error
      document.getElementById('mpQuickList').innerHTML =
        `<div class="quick-status error">CANNOT REACH NETWORK<br><span style="font-size:9px;">${result.reason || 'unknown'}</span></div>`;
      return;
    }
    // If we became the directory, the lobby list starts empty
    // Render whatever we have
    this.renderLobbyList();
    // Request fresh list
    if (this.directoryConn && this.directoryConn.open) {
      try { this.directoryConn.send({ t: 'list' }); } catch(e) {}
    }
  },

  renderLobbyList() {
    const root = document.getElementById('mpQuickList');
    if (!root) return;
    const list = this.getLobbyList();
    if (list.length === 0) {
      root.innerHTML = `<div class="quick-status">NO ACTIVE LOBBIES.<br><span style="font-size:9px;">Tip: ask a friend to HOST + ENABLE PUBLIC, or refresh shortly.</span></div>`;
      return;
    }
    list.sort((a, b) => b.lastSeen - a.lastSeen);
    root.innerHTML = list.map(l => `
      <button class="quick-lobby-row" data-code="${l.code}" data-mode="${l.mode}">
        <div class="ql-mode ${l.mode === 'dm' ? 'dm' : 'coop'}">${l.mode === 'dm' ? 'DM' : 'CO-OP'}</div>
        <div class="ql-info">
          <div class="ql-host">${(l.hostName || 'OPERATOR').replace(/[<>]/g, '')}</div>
          <div class="ql-code">CODE · ${l.code}</div>
        </div>
        <div class="ql-players">${l.players}/${l.max}</div>
      </button>
    `).join('');
    root.querySelectorAll('.quick-lobby-row').forEach(btn => {
      btn.addEventListener('click', () => {
        const code = btn.dataset.code;
        // Tear down our directory connection before joining
        this.cleanupDirectory();
        // Switch to join flow
        document.getElementById('mpQuickMatch').classList.add('hidden');
        document.getElementById('mpJoinLobby').classList.remove('hidden');
        document.getElementById('mpJoinInput').value = code;
        Net.startJoin(code);
      });
    });
  },

  cleanupDirectory() {
    if (this.directoryAnnounceTimer) {
      clearInterval(this.directoryAnnounceTimer);
      this.directoryAnnounceTimer = null;
    }
    if (this.directoryCleanupTimer) {
      clearInterval(this.directoryCleanupTimer);
      this.directoryCleanupTimer = null;
    }
    if (this.directoryConn) {
      try { this.directoryConn.close(); } catch(e) {}
      this.directoryConn = null;
    }
    if (this.peerObj && (this.isDirectory || !this.isHost && !this.isPeer)) {
      try { this.peerObj.destroy(); } catch(e) {}
      this.peerObj = null;
    }
    this.isDirectory = false;
    this.directoryClients = {};
    this.publicLobbies = {};
  },


  cleanup() {
    this.stopAnnounce();
    this.cleanupDirectory();
    if (this._auxDirectoryPeer) {
      try { this._auxDirectoryPeer.destroy(); } catch(e) {}
      this._auxDirectoryPeer = null;
    }
    Object.keys(this.remotePlayers).forEach(id => this.removeRemotePlayer(id));
    this.remotePlayers = {};
    Object.values(this.peers).forEach(p => {
      try { p.conn && p.conn.close(); } catch(e) {}
    });
    this.peers = {};
    if (this.hostConn) {
      try { this.hostConn.close(); } catch(e) {}
      this.hostConn = null;
    }
    if (this.peerObj) {
      try { this.peerObj.destroy(); } catch(e) {}
      this.peerObj = null;
    }
    this.enabled = false;
    this.isHost = false;
    this.isPeer = false;
    this.myId = null;
    this.myCode = null;
    this.lobbyMode = 'coop';
    this.myFrags = 0;
    this.myDeaths = 0;
    this.matchEndTime = 0;
    this.respawnAt = 0;
  },
};

// ============================================================
// INPUT (DESKTOP)
// ============================================================
const Input = {
  keys: {},
  mouseDown: false,
  rightMouseDown: false,
  pointerLockActive: false,
  init() {
    document.addEventListener('keydown', e => {
      if (e.code === 'F11') return;

      // Settings binding capture
      if (Settings.listening) {
        if (Settings.bindKey(e.code)) {
          e.preventDefault();
          return;
        }
      }

      this.keys[e.code] = true;
      if (Game.state !== 'playing') return;

      if (e.code === 'KeyE' && !e.repeat) toggleVehicleControl();
      const k = Settings.current.keys;
      if (e.code === k.reload) Game.player.startReload();
      if (e.code === k.weapon1) Game.player.switchWeapon('rifle');
      if (e.code === k.weapon2) Game.player.switchWeapon('pistol');
      if (e.code === k.weapon3) Game.player.switchWeapon('shotgun');
      if (e.code === k.weapon4) Game.player.switchWeapon('sniper');
      if (e.code === k.pause || e.code === 'KeyP') {
        e.preventDefault();
        togglePause();
      }
      if (e.code === k.jump) e.preventDefault();

      // Double-tap forward = tactical sprint (2.5s burst)
      if (e.code === k.moveForward && !e.repeat) {
        const now = performance.now();
        if (now - Game.player.lastForwardTap < 280) {
          Game.player.tacSprinting = true;
          Game.player.tacSprintEndTime = now + 2500;
        }
        Game.player.lastForwardTap = now;
      }

      // Sprint + crouch = slide
      if (e.code === k.crouch && Game.player.sprinting && Game.player.onGround && !Game.player.sliding) {
        const now = performance.now();
        Game.player.sliding = true;
        Game.player.slideEndTime = now + 700;
        // Lock current velocity direction at slide-start
        const yaw = Game.player.yaw;
        const fwdX = -Math.sin(yaw), fwdZ = -Math.cos(yaw);
        const sp = Game.player.speed * Game.player.sprintMul * 1.15;
        Game.player.slideVel.set(fwdX * sp, 0, fwdZ * sp);
      }
    });
    document.addEventListener('keyup', e => { this.keys[e.code] = false; });

    document.addEventListener('mousedown', e => {
      if (Game.state !== 'playing') return;
      if (e.target.closest('.menu-screen, .action-btn, .ws-btn, .joy-zone, .look-zone')) return;
      if (e.button === 0) {
        this.mouseDown = true;
        Game.player.shoot();
      } else if (e.button === 2) {
        this.rightMouseDown = true;
        if (Game.player) Game.player.setAds(true);
      }
    });
    document.addEventListener('mouseup', e => {
      if (e.button === 0) this.mouseDown = false;
      else if (e.button === 2) {
        this.rightMouseDown = false;
        if (Game.player) Game.player.setAds(false);
      }
    });
    document.addEventListener('contextmenu', e => e.preventDefault());

    document.addEventListener('mousemove', e => {
      if (Game.state !== 'playing') return;
      if (document.pointerLockElement !== Game.renderer.domElement) return;
      const s = Settings.current;
      // Sniper scope reduces sensitivity even further than regular ADS for precision
      let sens = Game.player.ads ? s.sensAds : s.sensHip;
      if (Game.player.ads && Game.player.weapon && Game.player.weapon.scoped) sens *= 0.5;
      const inv = s.invertY ? -1 : 1;
      Game.player.yaw -= e.movementX * sens;
      Game.player.pitch -= e.movementY * sens * inv;
      Game.player.pitch = Math.max(-Math.PI/2 + 0.05, Math.min(Math.PI/2 - 0.05, Game.player.pitch));
    });

    document.addEventListener('pointerlockchange', () => {
      const hasPointerLock = document.pointerLockElement === Game.renderer.domElement;
      if (hasPointerLock) {
        this.pointerLockActive = true;
        return;
      }

      const lostPointerLock = this.pointerLockActive;
      this.pointerLockActive = false;
      if (!lostPointerLock) return;
      if (Device.isMobile) return;
      // In multiplayer, don't auto-pause on pointer lock loss — would desync
      if (Net.enabled) return;
      if (document.pointerLockElement !== Game.renderer.domElement && Game.state === 'playing') {
        togglePause();
      }
    });

    // Click on canvas re-acquires pointer lock (desktop)
    document.addEventListener('click', e => {
      if (Device.isMobile) return;
      if (Game.state === 'playing' && document.pointerLockElement !== Game.renderer.domElement) {
        requestGamePointerLock();
      }
    });
  }
};

// ============================================================
// MOBILE CONTROLS
// ============================================================
const MobileControls = {
  joy: { active: false, x: 0, y: 0, startX: 0, startY: 0, touchId: null },
  look: { active: false, lastX: 0, lastY: 0, touchId: null },
  firing: false,
  jumpQueued: false,
  crouchActive: false,

  init() {
    if (!Device.isMobile && !Device.hasTouch) return;
    document.getElementById('mobileControls').classList.add('active');

    const joyZone = document.getElementById('joyZone');
    const joyStick = document.getElementById('joyStick');
    const lookZone = document.getElementById('lookZone');

    const maxRadius = 50;

    const joyStart = (e) => {
      const t = e.changedTouches ? e.changedTouches[0] : e;
      this.joy.active = true;
      this.joy.touchId = t.identifier;
      const r = joyZone.getBoundingClientRect();
      this.joy.startX = r.left + r.width/2;
      this.joy.startY = r.top + r.height/2;
      this.updateJoy(t.clientX, t.clientY);
      e.preventDefault();
    };
    const joyMove = (e) => {
      if (!this.joy.active) return;
      let touch = null;
      if (e.changedTouches) {
        for (const t of e.changedTouches) {
          if (t.identifier === this.joy.touchId) { touch = t; break; }
        }
      } else { touch = e; }
      if (!touch) return;
      this.updateJoy(touch.clientX, touch.clientY);
      e.preventDefault();
    };
    const joyEnd = (e) => {
      let ended = false;
      if (e.changedTouches) {
        for (const t of e.changedTouches) {
          if (t.identifier === this.joy.touchId) { ended = true; break; }
        }
      } else { ended = true; }
      if (!ended) return;
      this.joy.active = false;
      this.joy.x = 0; this.joy.y = 0;
      this.joy.touchId = null;
      joyStick.style.transform = 'translate(0, 0)';
    };

    joyZone.addEventListener('touchstart', joyStart, { passive: false });
    joyZone.addEventListener('touchmove', joyMove, { passive: false });
    joyZone.addEventListener('touchend', joyEnd);
    joyZone.addEventListener('touchcancel', joyEnd);

    this.updateJoy = (cx, cy) => {
      let dx = cx - this.joy.startX;
      let dy = cy - this.joy.startY;
      const dist = Math.sqrt(dx*dx + dy*dy);
      if (dist > maxRadius) {
        dx = dx / dist * maxRadius;
        dy = dy / dist * maxRadius;
      }
      joyStick.style.transform = `translate(${dx}px, ${dy}px)`;
      this.joy.x = dx / maxRadius;
      // up on screen = forward, but screen Y is inverted relative to "forward"
      this.joy.y = -dy / maxRadius;
    };

    // LOOK
    lookZone.addEventListener('touchstart', e => {
      const t = e.changedTouches[0];
      this.look.active = true;
      this.look.touchId = t.identifier;
      this.look.lastX = t.clientX;
      this.look.lastY = t.clientY;
      e.preventDefault();
    }, { passive: false });
    lookZone.addEventListener('touchmove', e => {
      if (!this.look.active || !Game.player) return;
      let touch = null;
      for (const t of e.changedTouches) {
        if (t.identifier === this.look.touchId) { touch = t; break; }
      }
      if (!touch) return;
      const dx = touch.clientX - this.look.lastX;
      const dy = touch.clientY - this.look.lastY;
      this.look.lastX = touch.clientX;
      this.look.lastY = touch.clientY;
      const s = Settings.current;
      let sens = s.sensMobile;
      if (Game.player.ads) sens *= 0.6;
      if (Game.player.ads && Game.player.weapon && Game.player.weapon.scoped) sens *= 0.5;
      const inv = s.invertY ? -1 : 1;
      Game.player.yaw -= dx * sens;
      Game.player.pitch -= dy * sens * inv;
      Game.player.pitch = Math.max(-Math.PI/2 + 0.05, Math.min(Math.PI/2 - 0.05, Game.player.pitch));
      e.preventDefault();
    }, { passive: false });
    lookZone.addEventListener('touchend', e => {
      for (const t of e.changedTouches) {
        if (t.identifier === this.look.touchId) {
          this.look.active = false;
          this.look.touchId = null;
          break;
        }
      }
    });
    lookZone.addEventListener('touchcancel', () => {
      this.look.active = false;
      this.look.touchId = null;
    });

    // FIRE
    const fireBtn = document.getElementById('btnFire');
    fireBtn.addEventListener('touchstart', e => {
      this.firing = true;
      if (Game.player) Game.player.shoot();
      e.preventDefault();
    }, { passive: false });
    fireBtn.addEventListener('touchend', e => { this.firing = false; e.preventDefault(); }, { passive: false });
    fireBtn.addEventListener('touchcancel', () => { this.firing = false; });

    // ADS toggle
    const adsBtn = document.getElementById('btnAds');
    adsBtn.addEventListener('touchstart', e => {
      if (Game.player) {
        Game.player.setAds(!Game.player.ads);
        adsBtn.classList.toggle('active', Game.player.ads);
      }
      e.preventDefault();
    }, { passive: false });

    // Jump
    document.getElementById('btnJump').addEventListener('touchstart', e => {
      this.jumpQueued = true;
      e.preventDefault();
    }, { passive: false });

    // Reload
    document.getElementById('btnReload').addEventListener('touchstart', e => {
      if (Game.player) Game.player.startReload();
      e.preventDefault();
    }, { passive: false });

    // Crouch toggle
    const crouchBtn = document.getElementById('btnCrouch');
    crouchBtn.addEventListener('touchstart', e => {
      this.crouchActive = !this.crouchActive;
      crouchBtn.classList.toggle('active', this.crouchActive);
      e.preventDefault();
    }, { passive: false });

    // Weapon switch
    document.querySelectorAll('.ws-btn').forEach(btn => {
      btn.addEventListener('touchstart', e => {
        if (Game.player) Game.player.switchWeapon(btn.dataset.weapon);
        e.preventDefault();
      }, { passive: false });
      btn.addEventListener('click', e => {
        if (Game.player) Game.player.switchWeapon(btn.dataset.weapon);
      });
    });

    // Pause
    document.getElementById('btnPauseMobile').addEventListener('touchstart', e => {
      togglePause();
      e.preventDefault();
    }, { passive: false });
  }
};

// ============================================================
// UI
// ============================================================
const UI = {
  hud: null,
  lastUpdate: 0,
  init() { this.hud = document.getElementById('hud'); },
  show() { this.hud.style.display = 'block'; },
  hide() { this.hud.style.display = 'none'; },
  update() {
    const p = Game.player;
    if (!p) return;
    const now = performance.now();
    if (now - this.lastUpdate < 75) return;
    this.lastUpdate = now;
    const w = p.weapon;
    document.getElementById('healthVal').textContent = Math.ceil(p.health);
    document.getElementById('healthBar').style.width = (p.health / p.maxHealth * 100) + '%';
    document.getElementById('armorVal').textContent = Math.ceil(p.armor);
    document.getElementById('armorBar').style.width = (p.armor / p.maxArmor * 100) + '%';
    document.getElementById('weaponName').textContent = w.name;
    document.getElementById('ammoMag').textContent = w.mag;
    document.getElementById('ammoReserve').textContent = w.reserve;
    document.getElementById('waveNum').textContent = Game.wave;
    document.getElementById('enemyCount').textContent = Game.enemiesAlive;
    document.getElementById('scoreNum').textContent = Game.score.toLocaleString();
    document.getElementById('killNum').textContent = Game.kills;
    document.getElementById('intelNum').textContent = `${Game.intelRecovered}/${Game.maxWave}`;
    const vehiclePrompt = document.getElementById('vehiclePrompt');
    if (vehiclePrompt) {
      if (Game.drivingVehicle) {
        vehiclePrompt.textContent = 'E · EXIT VEHICLE  |  W/S DRIVE  |  A/D STEER';
        vehiclePrompt.classList.add('visible');
      } else {
        const nearbyVehicle = Game.vehicles.some(vehicle =>
          vehicle.root.position.distanceTo(Game.player.position) <= 4.5);
        vehiclePrompt.textContent = nearbyVehicle ? 'E · ENTER VEHICLE' : '';
        vehiclePrompt.classList.toggle('visible', nearbyVehicle);
      }
    }
    if (!Net.enabled && Game.state === 'playing' && Game.waveActive) {
      const objective = document.getElementById('objectiveText');
      const intelCache = Game.pickups.find(pickup => pickup.type === 'intel');
      if (intelCache) {
        const distance = Math.round(Game.player.position.distanceTo(intelCache.position));
        objective.textContent = `RECOVER FIELD INTEL · ${distance}M`;
      } else if (Game.enemiesAlive > 0) {
        objective.textContent = `DISTRICT ${Game.wave}/${Game.maxWave} · CLEAR ${Game.enemiesAlive} HOSTILES`;
      }
    }
    this.showReloadPrompt(w.mag === 0 && w.reserve > 0);
  },
  updateCrosshair(spread) {
    const c = document.getElementById('crosshair');
    if (!c) return;
    c.style.transform = `translate(-50%, -50%) scale(${1 + spread / 30})`;
  },
  showReloadPrompt(show) {
    document.getElementById('reloadPrompt').classList.toggle('hidden', !show);
  },
  flashDamage() {
    const o = document.getElementById('damageOverlay');
    o.classList.add('active');
    setTimeout(() => o.classList.remove('active'), 200);
  },
  showHitmarker(headshot) {
    if (Settings && Settings.current && !Settings.current.showHitmarkers) return;
    const m = document.getElementById('hitmarker');
    m.classList.remove('show', 'head');
    void m.offsetWidth;
    m.classList.add('show');
    if (headshot) m.classList.add('head');
  },
  muzzleFlash() {
    const m = document.getElementById('muzzleFlash');
    m.classList.remove('show');
    void m.offsetWidth;
    m.classList.add('show');
  },
  killFeed(killer, victim, weapon) {
    const feed = document.getElementById('killFeed');
    const e = document.createElement('div');
    e.className = 'kill-entry';
    e.innerHTML = `<span class="killer">${killer}</span> <span class="weapon">[${weapon}]</span> → <span class="victim">${victim}</span>`;
    feed.appendChild(e);
    setTimeout(() => e.remove(), 4000);
  },
  scorePopup(text) {
    const p = document.getElementById('scorePopup');
    p.textContent = text;
    p.classList.remove('show');
    void p.offsetWidth;
    p.classList.add('show');
  },
  waveAnnounce(num) {
    document.getElementById('waveAnnNum').textContent = num;
    const w = document.getElementById('waveAnnounce');
    w.classList.remove('show');
    void w.offsetWidth;
    w.classList.add('show');
  },

  // CoD-style multi-kill / killstreak announcements
  killStreakAnnounce(streak, headshot) {
    let text, sub, color;
    if (streak === 2)      { text = 'DOUBLE KILL';    sub = '+150 BONUS'; color = '#ffce00'; }
    else if (streak === 3) { text = 'TRIPLE KILL';    sub = '+250 BONUS'; color = '#ff8c00'; }
    else if (streak === 4) { text = 'KILLING SPREE';  sub = '+400 BONUS'; color = '#ff5500'; }
    else if (streak === 5) { text = 'RAMPAGE';        sub = '+600 BONUS'; color = '#ff2222'; }
    else if (streak === 6) { text = 'DOMINATING';     sub = '+800 BONUS'; color = '#ff00aa'; }
    else if (streak === 7) { text = 'UNSTOPPABLE';    sub = '+1000 BONUS'; color = '#cc00ff'; }
    else if (streak >= 8)  { text = 'GODLIKE';        sub = '+1500 BONUS'; color = '#00d9ff'; }
    else return;

    // Award bonus
    const bonusMap = { 2: 150, 3: 250, 4: 400, 5: 600, 6: 800, 7: 1000, 8: 1500 };
    const bonus = bonusMap[Math.min(8, streak)] || 1500;
    Game.score += bonus;

    const el = document.getElementById('killStreakBanner');
    if (!el) return;
    document.getElementById('ksTitle').textContent = text;
    document.getElementById('ksSub').textContent = sub + (headshot ? ' · HEADSHOT' : '');
    el.style.setProperty('--ks-color', color);
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
  },

  // Directional damage indicator (CoD-style)
  hitDirection(fromDir) {
    if (!Game.player) return;
    // Compute angle relative to player's yaw — fromDir is world-space direction from attacker to player
    // Convert to local: angle 0 = directly in front, π = behind
    const yaw = Game.player.yaw;
    // World forward when yaw=0 is -Z. fromDir is pointing FROM attacker to player.
    // We want direction back toward attacker (negate)
    const toAttacker = fromDir.clone().multiplyScalar(-1);
    // Angle in world plane
    const worldAngle = Math.atan2(toAttacker.x, -toAttacker.z); // 0 = -Z (north), +π/2 = +X (east)
    // Player's facing in same frame
    const playerAngle = yaw;
    let rel = worldAngle - playerAngle;
    while (rel > Math.PI) rel -= 2 * Math.PI;
    while (rel < -Math.PI) rel += 2 * Math.PI;
    // rel = 0 means attacker is directly in front. Show indicator at that angle around the screen edge.
    const indicator = document.getElementById('hitDirIndicator');
    if (!indicator) return;
    indicator.style.transform = `translate(-50%, -50%) rotate(${rel}rad)`;
    indicator.classList.remove('show');
    void indicator.offsetWidth;
    indicator.classList.add('show');
  },

  // Killcam-lite — show who killed you and where they were
  showKillcam(killerName, killerDir) {
    const el = document.getElementById('killcam');
    if (!el) return;
    document.getElementById('killcamName').textContent = killerName || 'UNKNOWN';
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 4500);
  },
  setLoading(show, text, progress) {
    const ov = document.getElementById('loadingOverlay');
    if (show) {
      ov.classList.add('show');
      if (text) document.getElementById('loadingText').textContent = text;
      if (progress != null) document.getElementById('loadingFill').style.width = (progress * 100) + '%';
    } else {
      ov.classList.remove('show');
    }
  },
  updateWeatherUI() {
    if (!Game.weather) return;
    const w = Game.weather;
    document.getElementById('wxLoc').textContent = w.location;
    document.getElementById('wxTemp').textContent = (typeof w.temp === 'number' ? w.temp + '°C' : w.temp);
    document.getElementById('wxCond').textContent = w.condition;
    document.getElementById('wxWind').textContent = (typeof w.wind === 'number' ? w.wind + ' KM/H' : w.wind);
  }
};

// ============================================================
// WAVE / SPAWNING
// ============================================================
function startWave(n) {
  Game.wave = n;
  const baseCount = Game.enemiesPerWave[Math.min(n - 1, Game.enemiesPerWave.length - 1)];
  const count = baseCount + Math.max(0, n - Game.enemiesPerWave.length) * 2;
  Game.enemiesAlive = count;
  Game.enemiesSpawned = 0;
  Game.enemiesTargetCount = count;
  Game.waveActive = true;
  UI.waveAnnounce(n);
  Audio.play('wave_start');
  document.getElementById('objectiveText').textContent = `WAVE ${n}/${Game.maxWave} — ELIMINATE ${count} HOSTILES`;
  spawnWaveEnemies(count, n);
  UI.update();
}

function spawnWaveEnemies(count, wave) {
  for (let i = 0; i < count; i++) {
    setTimeout(() => {
      if (Game.state !== 'playing') return;
      let valid = false;
      let x, z;
      let tries = 0;
      while (!valid && tries < 10) {
        const angle = Math.random() * Math.PI * 2;
        const r = 35 + Math.random() * 50;
        x = Math.cos(angle) * r;
        z = Math.sin(angle) * r;
        valid = true;
        for (const obs of getNearbyObstacles(x, z, 1.5)) {
          const box = obs.userData.bbox;
          if (x > box.min.x - 1.5 && x < box.max.x + 1.5 && z > box.min.z - 1.5 && z < box.max.z + 1.5) {
            valid = false; break;
          }
        }
        tries++;
      }
      if (!valid) { x = 70; z = 70; }
      const spawnY = groundHeightAt(x, z, 0.5);
      const e = new Enemy(new THREE.Vector3(x, spawnY, z), pickEnemyType(wave));
      Game.enemies.push(e);
      Game.enemiesSpawned++;
    }, i * 400);
  }
}

function pickEnemyType(wave) {
  const r = Math.random();
  if (wave >= 4 && r < 0.2) return 'heavy';
  if (wave >= 2 && r < 0.4) return 'scout';
  return 'soldier';
}

function checkWaveEnd() {
  if (!Game.waveActive) return;
  const remaining = Game.enemies.filter(e => !e.dead).length;
  Game.enemiesAlive = remaining;
  UI.update();
  if (remaining === 0 && Game.enemiesSpawned >= Game.enemiesTargetCount) {
    if (!Net.enabled && Game.intelRecovered < Game.wave) {
      if (!Game.pickups.some(pickup => pickup.type === 'intel')) {
        const locations = [
          [0, -72], [0, -32], [-64, 0], [64, 0], [0, 72],
        ];
        const [x, z] = locations[(Game.wave - 1) % locations.length];
        Game.pickups.push(new Pickup(new THREE.Vector3(x, 0, z), 'intel'));
      }
      document.getElementById('objectiveText').textContent = 'RECOVER FIELD INTEL';
      UI.update();
      return;
    }
    Game.waveActive = false;
    if (Game.wave >= Game.maxWave) {
      victory();
    } else {
      for (let i = 0; i < 3; i++) {
        const angle = Math.random() * Math.PI * 2;
        const r = 8 + Math.random() * 6;
        const types = ['health', 'armor', 'ammo'];
        Game.pickups.push(new Pickup(new THREE.Vector3(Math.cos(angle)*r, 0, Math.sin(angle)*r), types[i % 3]));
      }
      setTimeout(() => {
        if (Game.state === 'playing') startWave(Game.wave + 1);
      }, 4000);
    }
  }
}

// ============================================================
// LEVEL CLEAR / RESET
// ============================================================
function clearLevel() {
  for (const pedestrian of Game.pedestrians) Game.scene.remove(pedestrian.root);
  Game.pedestrians = [];
  for (const vehicle of Game.vehicles) {
    Game.scene.remove(vehicle.root);
    vehicle.root.traverse(object => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      materials.forEach(material => material.dispose());
    });
  }
  Game.vehicles = [];
  Game.drivingVehicle = null;
  if (Game.avatar) {
    Game.scene.remove(Game.avatar.root);
    Game.avatar.root.traverse(object => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      materials.forEach(material => material.dispose());
    });
    Game.avatar = null;
  }
  // Remove multiplayer remote players (but keep Net connection alive)
  if (Net.remotePlayers) {
    Object.keys(Net.remotePlayers).forEach(id => Net.removeRemotePlayer(id));
  }
  Game.enemies.forEach(e => e.remove());
  Game.enemies = [];
  Game.pickups.forEach(p => Game.scene.remove(p.mesh));
  Game.pickups = [];
  Game.particles.forEach(p => {
    Game.scene.remove(p);
    if (p.geometry) p.geometry.dispose();
    if (p.material) p.material.dispose();
  });
  Game.particles = [];
  Game.obstacles = [];
  obstacleGrid.clear();

  // Remove rain
  if (Game.rainSystem) {
    Game.rainSystem.remove();
    Game.rainSystem = null;
  }

  // Clear scene meshes (except camera)
  const toRemove = [];
  Game.scene.traverse(o => {
    if (o.isMesh || o.isLight || o.isPoints || (o.isLine && !o.userData.persist)) toRemove.push(o);
  });
  toRemove.forEach(o => {
    if (o.parent) o.parent.remove(o);
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      if (Array.isArray(o.material)) o.material.forEach(m => m.dispose());
      else o.material.dispose();
    }
  });
  Game.renderDirty = true;
}

// ============================================================
// GAME FLOW
// ============================================================
function init() {
  Game.scene = new THREE.Scene();
  Game.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 500);
  Game.renderer = createRenderer(Device.isMobile);
  Game.renderQuality = new AdaptiveRenderQuality(Game.renderer, Device.isMobile);
  document.body.appendChild(Game.renderer.domElement);

  Game.clock = new THREE.Clock();

  Settings.load();
  Input.init();
  UI.init();
  Audio.init();
  Settings.apply();   // apply volume after audio init
  Settings.initUI();
  Minimap.init();
  MobileControls.init();

  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  setInterval(() => Device.checkOrient(), 500);

  animate();
}

function onResize() {
  Game.camera.aspect = window.innerWidth / window.innerHeight;
  Game.camera.updateProjectionMatrix();
  resizeRenderer(Game.renderer);
  Game.renderDirty = true;
  Device.checkOrient();
}

async function startGame() {
  document.getElementById('mainMenu').classList.add('hidden');
  document.getElementById('pauseMenu').classList.add('hidden');
  document.getElementById('gameOverMenu').classList.add('hidden');
  document.getElementById('victoryMenu').classList.add('hidden');

  Audio.resume();

  // Fetch live data first time, reuse after
  if (!Game.weather) {
    try { await WeatherIntel.load(); } catch(e) { console.warn(e); }
  }
  UI.setLoading(false);

  // Reset world
  clearLevel();
  buildLevel();

  Game.player = new Player();
  createPlayerAvatar();
  if (!Game.scene.children.includes(Game.camera)) {
    Game.scene.add(Game.camera);
  }
  WeaponView.init();
  WeaponView.group.visible = false;

  // Reset weapon switch UI
  document.querySelectorAll('.ws-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.weapon === 'rifle');
  });

  Game.score = 0;
  Game.kills = 0;
  Game.intelRecovered = 0;
  Game.wave = 0;

  UI.show();
  UI.update();

  Game.state = 'playing';
  Device.checkOrient();

  if (!Device.isMobile) {
    requestGamePointerLock();
  }

  setTimeout(() => startWave(1), 600);
}

async function startGameAsPeer() {
  // Peer joins a game in progress (or about to start)
  // Same setup as startGame but skip wave spawning (host owns enemies)
  document.getElementById('mainMenu').classList.add('hidden');
  document.getElementById('pauseMenu').classList.add('hidden');
  document.getElementById('gameOverMenu').classList.add('hidden');
  document.getElementById('victoryMenu').classList.add('hidden');

  Audio.resume();

  // Use weather from host if provided
  if (Game.netWeather && !Game.weather) {
    Game.weather = Game.netWeather;
  } else if (!Game.weather) {
    try { await WeatherIntel.load(); } catch(e) {}
  }
  UI.setLoading(false);

  clearLevel();
  buildLevel();

  Game.player = new Player();
  createPlayerAvatar();
  if (!Game.scene.children.includes(Game.camera)) {
    Game.scene.add(Game.camera);
  }
  WeaponView.init();
  WeaponView.group.visible = false;

  document.querySelectorAll('.ws-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.weapon === 'rifle');
  });

  Game.score = 0;
  Game.kills = 0;
  Game.intelRecovered = 0;
  Game.wave = 0;
  Game.enemies = []; // peer enemies are mirrored from host snapshots

  UI.show();
  UI.update();

  Game.state = 'playing';
  Device.checkOrient();

  if (!Device.isMobile) {
    requestGamePointerLock();
  }
  // No startWave — peer is read-only for enemies
}

// ====== DEATHMATCH START FUNCTIONS ======
async function startGameDeathmatch() {
  document.getElementById('mainMenu').classList.add('hidden');
  document.getElementById('pauseMenu').classList.add('hidden');
  document.getElementById('gameOverMenu').classList.add('hidden');
  document.getElementById('victoryMenu').classList.add('hidden');

  Audio.resume();

  if (!Game.weather) {
    try { await WeatherIntel.load(); } catch(e) {}
  }
  UI.setLoading(false);

  clearLevel();
  buildLevel();

  Game.player = new Player();
  createPlayerAvatar();
  // Spawn host at random spawn point in DM
  const sp = Net.randomSpawnPoint();
  Game.player.position.copy(sp);
  if (!Game.scene.children.includes(Game.camera)) {
    Game.scene.add(Game.camera);
  }
  WeaponView.init();
  WeaponView.group.visible = false;

  document.querySelectorAll('.ws-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.weapon === 'rifle');
  });

  Game.score = 0;
  Game.kills = 0;
  Game.intelRecovered = 0;
  Game.wave = 0;
  Game.enemies = []; // no AI in DM

  // Show match HUD
  document.getElementById('mpMatchHud').style.display = 'block';
  document.getElementById('mpMatchLimit').textContent = Net.matchFragLimit;

  UI.show();
  UI.update();

  Game.state = 'playing';
  Device.checkOrient();

  if (!Device.isMobile) {
    requestGamePointerLock();
  }
}

async function startGameDeathmatchAsPeer() {
  document.getElementById('mainMenu').classList.add('hidden');
  document.getElementById('pauseMenu').classList.add('hidden');
  document.getElementById('gameOverMenu').classList.add('hidden');
  document.getElementById('victoryMenu').classList.add('hidden');

  Audio.resume();

  if (Game.netWeather && !Game.weather) {
    Game.weather = Game.netWeather;
  } else if (!Game.weather) {
    try { await WeatherIntel.load(); } catch(e) {}
  }
  UI.setLoading(false);

  clearLevel();
  buildLevel();

  Game.player = new Player();
  createPlayerAvatar();
  const sp = Net.randomSpawnPoint();
  Game.player.position.copy(sp);
  if (!Game.scene.children.includes(Game.camera)) {
    Game.scene.add(Game.camera);
  }
  WeaponView.init();
  WeaponView.group.visible = false;

  document.querySelectorAll('.ws-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.weapon === 'rifle');
  });

  Game.score = 0;
  Game.kills = 0;
  Game.intelRecovered = 0;
  Game.wave = 0;
  Game.enemies = [];

  // Show match HUD
  document.getElementById('mpMatchHud').style.display = 'block';
  document.getElementById('mpMatchLimit').textContent = Net.matchFragLimit;

  UI.show();
  UI.update();

  Game.state = 'playing';
  Device.checkOrient();

  if (!Device.isMobile) {
    requestGamePointerLock();
  }
}

function togglePause() {
  if (Game.state === 'playing') {
    Game.state = 'paused';
    document.getElementById('pauseMenu').classList.remove('hidden');
    if (document.exitPointerLock && !Device.isMobile) document.exitPointerLock();
  } else if (Game.state === 'paused') {
    Game.state = 'playing';
    document.getElementById('pauseMenu').classList.add('hidden');
    if (!Device.isMobile) {
      try { Game.renderer.domElement.requestPointerLock(); } catch(e) {}
    }
  }
}

function requestGamePointerLock(): void {
  try {
    void Promise.resolve(Game.renderer.domElement.requestPointerLock()).catch(() => {});
  } catch {
    return;
  }
}

function recordSoloRun(outcome) {
  if (Net.enabled) return;
  window.dispatchEvent(new CustomEvent('blackout:game-result', {
    detail: {
      score: Game.score,
      kills: Game.kills,
      wave: Game.wave,
      outcome,
    },
  }));
}

function gameOver() {
  if (Game.state !== 'playing') return;
  // In DM mode, don't show game over — respawn handles it
  if (Net.enabled && Net.lobbyMode === 'dm') {
    Game.state = 'dead';
    if (Net.isHost && Game.player.health <= 0 && !Net.respawnAt) {
      Net.scheduleHostRespawn();
    }
    // Peer respawn is scheduled by 'youDied' message
    UI.hide();
    return;
  }
  Game.state = 'dead';
  recordSoloRun('defeat');
  if (document.exitPointerLock && !Device.isMobile) document.exitPointerLock();
  UI.hide();
  document.getElementById('finalStatsDead').innerHTML = `
    <div class="final-stat-row"><span>SCORE</span><span>${Game.score.toLocaleString()}</span></div>
    <div class="final-stat-row"><span>KILLS</span><span>${Game.kills}</span></div>
    <div class="final-stat-row"><span>WAVE REACHED</span><span>${Game.wave} / ${Game.maxWave}</span></div>
  `;
  document.getElementById('gameOverMenu').classList.remove('hidden');
}

function victory() {
  Game.state = 'win';
  recordSoloRun('victory');
  if (document.exitPointerLock && !Device.isMobile) document.exitPointerLock();
  UI.hide();
  document.getElementById('finalStatsWin').innerHTML = `
    <div class="final-stat-row"><span>SCORE</span><span>${Game.score.toLocaleString()}</span></div>
    <div class="final-stat-row"><span>KILLS</span><span>${Game.kills}</span></div>
    <div class="final-stat-row"><span>HEALTH REMAINING</span><span>${Math.ceil(Game.player.health)}</span></div>
    <div class="final-stat-row"><span>STATUS</span><span>ALL CLEAR</span></div>
  `;
  document.getElementById('victoryMenu').classList.remove('hidden');
}

function returnToMenu() {
  Game.state = 'menu';
  // Disconnect from multiplayer if active
  if (Net.enabled) {
    Net.cleanup();
  }
  clearLevel();
  document.getElementById('mainMenu').classList.remove('hidden');
  document.getElementById('pauseMenu').classList.add('hidden');
  document.getElementById('gameOverMenu').classList.add('hidden');
  document.getElementById('victoryMenu').classList.add('hidden');
  document.getElementById('mpMenu').classList.add('hidden');
  document.getElementById('mpMatchHud').style.display = 'none';
  document.getElementById('mpRespawn').classList.remove('show');
  document.getElementById('mpSquadHud').innerHTML = '';
  document.getElementById('mpNameplates').innerHTML = '';
  UI.hide();
}

// ============================================================
// MAIN LOOP
// ============================================================
let lightningTimer = 0;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, Game.clock.getDelta());

  if (Game.state === 'playing') {
    updateActiveStreetLights();
    Game.player.update(dt);
    if (!Game.drivingVehicle) updateCityPedestrians(dt);
    WeaponView.tick(dt);

    for (let i = Game.enemies.length - 1; i >= 0; i--) {
      const e = Game.enemies[i];
      e.update(dt);
      if (e.cleanup) {
        e.remove();
        Game.enemies.splice(i, 1);
      }
    }
    Effects.update(dt);
    Minimap.draw();

    // Rain update
    if (Game.rainSystem) {
      Game.rainSystem.update(dt, Game.player.position, Game.clock.elapsedTime);
    }

    // Lightning during thunderstorms
    if (Game.weather && Game.weather.lightning) {
      lightningTimer += dt;
      if (lightningTimer > 8 + Math.random() * 12) {
        lightningTimer = 0;
        Effects.lightning();
      }
    }

    Game.renderQuality.sample(dt, performance.now());
  }

  // Multiplayer tick — runs in playing or paused state
  if (Net.enabled) {
    Net.tick(dt);
  }

  if (Game.state === 'playing' || (Game.state === 'paused' && Net.enabled) || Game.renderDirty) {
    Game.renderer.render(Game.scene, Game.camera);
    Game.renderDirty = false;
  }
}

// ============================================================
// MENU EVENTS
// ============================================================
document.getElementById('btnStart').addEventListener('click', () => {
  Audio.resume();
  Device.lockLandscape();
  startGame();
});
document.getElementById('btnControls').addEventListener('click', () => {
  const c = document.getElementById('controlsInfo');
  c.style.display = c.style.display === 'none' || !c.style.display ? 'block' : 'none';
});
document.getElementById('btnResume').addEventListener('click', togglePause);
document.getElementById('btnQuit').addEventListener('click', returnToMenu);
document.getElementById('btnRetry').addEventListener('click', () => { Device.lockLandscape(); startGame(); });
document.getElementById('btnRetryWin').addEventListener('click', () => { Device.lockLandscape(); startGame(); });
document.getElementById('btnMenuFromDeath').addEventListener('click', returnToMenu);
document.getElementById('btnMenuFromWin').addEventListener('click', returnToMenu);

// ============================================================
// SETTINGS MENU NAVIGATION
// ============================================================
let _settingsOrigin = 'main';  // remember where we came from

function openSettings(origin) {
  _settingsOrigin = origin;
  document.getElementById('mainMenu').classList.add('hidden');
  document.getElementById('pauseMenu').classList.add('hidden');
  document.getElementById('settingsMenu').classList.remove('hidden');
  Settings.refreshUI();
}
function closeSettings() {
  document.getElementById('settingsMenu').classList.add('hidden');
  if (_settingsOrigin === 'pause') {
    document.getElementById('pauseMenu').classList.remove('hidden');
  } else {
    document.getElementById('mainMenu').classList.remove('hidden');
  }
  // Cancel any pending key listen
  Settings.cancelListen();
  Settings.save();
}

document.getElementById('btnSettings').addEventListener('click', () => openSettings('main'));
document.getElementById('btnPauseSettings').addEventListener('click', () => openSettings('pause'));
document.getElementById('btnSettingsBack').addEventListener('click', closeSettings);

// ============================================================
// MULTIPLAYER MENU NAVIGATION
// ============================================================
function openMpMenu() {
  Audio.resume();
  document.getElementById('mainMenu').classList.add('hidden');
  document.getElementById('mpMenu').classList.remove('hidden');
  // Reset to landing
  document.getElementById('mpLanding').classList.remove('hidden');
  document.getElementById('mpHostLobby').classList.add('hidden');
  document.getElementById('mpJoinLobby').classList.add('hidden');
  document.getElementById('mpJoinedLobby').classList.add('hidden');
  const qm = document.getElementById('mpQuickMatch');
  if (qm) qm.classList.add('hidden');
}
function closeMpMenu() {
  document.getElementById('mpMenu').classList.add('hidden');
  document.getElementById('mainMenu').classList.remove('hidden');
}

document.getElementById('btnMultiplayer').addEventListener('click', openMpMenu);
document.getElementById('mpBackBtn').addEventListener('click', () => {
  Net.cleanup();
  closeMpMenu();
});
document.getElementById('mpHostBtn').addEventListener('click', () => {
  document.getElementById('mpLanding').classList.add('hidden');
  document.getElementById('mpHostLobby').classList.remove('hidden');
  document.getElementById('mpHostCode').textContent = '------';
  // Reset mode selection to default
  document.querySelectorAll('.mp-mode-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.mode === 'coop');
  });
  // Reset public toggle
  const pt = document.getElementById('mpPublicToggle');
  pt.dataset.state = 'off';
  pt.classList.remove('on');
  pt.textContent = 'OFF';
  Net.lobbyMode = 'coop';
  Net.startHost();
});

// Mode picker tabs
document.querySelectorAll('.mp-mode-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.mp-mode-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    Net.lobbyMode = tab.dataset.mode;
    // Notify peers of mode change
    if (Net.isHost) {
      Net.broadcast({ t: 'modeChange', mode: Net.lobbyMode });
    }
  });
});
document.getElementById('mpJoinBtn').addEventListener('click', () => {
  document.getElementById('mpLanding').classList.add('hidden');
  document.getElementById('mpJoinLobby').classList.remove('hidden');
  document.getElementById('mpJoinInput').value = '';
  document.getElementById('mpJoinInput').focus();
});
document.getElementById('mpHostCancel').addEventListener('click', () => {
  Net.cleanup();
  document.getElementById('mpHostLobby').classList.add('hidden');
  document.getElementById('mpLanding').classList.remove('hidden');
});
document.getElementById('mpJoinCancel').addEventListener('click', () => {
  Net.cleanup();
  document.getElementById('mpJoinLobby').classList.add('hidden');
  document.getElementById('mpLanding').classList.remove('hidden');
});
document.getElementById('mpJoinedLeave').addEventListener('click', () => {
  Net.leave();
});
document.getElementById('mpHostStart').addEventListener('click', () => {
  Audio.resume();
  Device.lockLandscape();
  Net.hostStartGame();
});
document.getElementById('mpJoinConnect').addEventListener('click', () => {
  const code = document.getElementById('mpJoinInput').value.trim();
  if (code.length === 6) Net.startJoin(code);
  else Net.uiJoinStatus('Enter all 6 characters.', 'error');
});
// Auto-uppercase + auto-submit on enter
const mpInput = document.getElementById('mpJoinInput');
mpInput.addEventListener('input', () => {
  mpInput.value = mpInput.value.toUpperCase().replace(/[^A-Z2-9]/g, '');
});
mpInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    document.getElementById('mpJoinConnect').click();
  }
});
// Copy code button
document.getElementById('mpCopyCode').addEventListener('click', () => {
  const code = document.getElementById('mpHostCode').textContent;
  if (code && code !== '------') {
    try {
      navigator.clipboard.writeText(code);
      const btn = document.getElementById('mpCopyCode');
      btn.classList.add('copied');
      btn.textContent = 'COPIED';
      setTimeout(() => {
        btn.classList.remove('copied');
        btn.textContent = 'COPY';
      }, 1200);
    } catch(e) {
      // Fallback: select the code text
      const codeEl = document.getElementById('mpHostCode');
      const range = document.createRange();
      range.selectNode(codeEl);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    }
  }
});

// === Quick Match handlers ===
document.getElementById('mpQuickBtn').addEventListener('click', () => {
  Audio.resume();
  Net.openQuickMatch();
});
document.getElementById('mpQuickRefresh').addEventListener('click', () => {
  if (Net.directoryConn && Net.directoryConn.open) {
    try { Net.directoryConn.send({ t: 'list' }); } catch(e) {}
  } else if (Net.isDirectory) {
    Net.renderLobbyList();
  } else {
    // Re-establish
    Net.cleanupDirectory();
    Net.openQuickMatch();
  }
});
document.getElementById('mpQuickBack').addEventListener('click', () => {
  Net.cleanupDirectory();
  document.getElementById('mpQuickMatch').classList.add('hidden');
  document.getElementById('mpLanding').classList.remove('hidden');
});

// Public toggle in host lobby
document.getElementById('mpPublicToggle').addEventListener('click', () => {
  const btn = document.getElementById('mpPublicToggle');
  const isOn = btn.dataset.state === 'on';
  if (isOn) {
    btn.dataset.state = 'off';
    btn.classList.remove('on');
    btn.textContent = 'OFF';
    Net.stopAnnounce();
  } else {
    btn.dataset.state = 'on';
    btn.classList.add('on');
    btn.textContent = 'ON';
    Net.announcePublic();
  }
});

// Boot
init();

})();
