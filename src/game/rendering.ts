import * as THREE from 'three';

const MOBILE_MAX_PIXEL_RATIO = 1;
const DESKTOP_MAX_PIXEL_RATIO = 1.35;
const MIN_PIXEL_RATIO = 0.65;
const QUALITY_SAMPLE_MS = 1500;
const SLOW_FRAME_MS = 20;
const FAST_FRAME_MS = 16;

export function createRenderer(isMobile: boolean): THREE.WebGLRenderer {
  const renderer = new THREE.WebGLRenderer({
    antialias: !isMobile,
    powerPreference: 'high-performance',
    alpha: false,
    stencil: false,
    depth: true,
  });
  renderer.setPixelRatio(Math.min(
    window.devicePixelRatio || 1,
    isMobile ? MOBILE_MAX_PIXEL_RATIO : DESKTOP_MAX_PIXEL_RATIO,
  ));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.4;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  return renderer;
}

export function resizeRenderer(renderer: THREE.WebGLRenderer): void {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
}

export class AdaptiveRenderQuality {
  private sampleStartedAt = 0;
  private frameCount = 0;
  private frameTimeTotal = 0;
  private fastWindowCount = 0;
  private pixelRatio: number;
  private readonly maxPixelRatio: number;

  constructor(private readonly renderer: THREE.WebGLRenderer, isMobile: boolean) {
    this.maxPixelRatio = Math.min(
      window.devicePixelRatio || 1,
      isMobile ? MOBILE_MAX_PIXEL_RATIO : DESKTOP_MAX_PIXEL_RATIO,
    );
    this.pixelRatio = Math.min(
      window.devicePixelRatio || 1,
      isMobile ? MOBILE_MAX_PIXEL_RATIO : DESKTOP_MAX_PIXEL_RATIO,
    );
  }

  sample(deltaSeconds: number, now: number): void {
    const deltaMs = deltaSeconds * 1000;
    if (deltaMs <= 0 || !Number.isFinite(deltaMs)) return;

    this.frameCount++;
    this.frameTimeTotal += deltaMs;
    if (this.sampleStartedAt === 0) {
      this.sampleStartedAt = now;
      return;
    }
    if (now - this.sampleStartedAt < QUALITY_SAMPLE_MS) return;

    const averageFrameMs = this.frameTimeTotal / this.frameCount;
    this.sampleStartedAt = now;
    this.frameCount = 0;
    this.frameTimeTotal = 0;

    if (averageFrameMs > SLOW_FRAME_MS) {
      this.fastWindowCount = 0;
      this.setPixelRatio(this.pixelRatio - 0.15);
      return;
    }

    if (averageFrameMs < FAST_FRAME_MS) {
      this.fastWindowCount++;
      if (this.fastWindowCount >= 3) {
        this.setPixelRatio(this.pixelRatio + 0.05);
        this.fastWindowCount = 0;
      }
      return;
    }

    this.fastWindowCount = 0;
  }

  private setPixelRatio(pixelRatio: number): void {
    const nextPixelRatio = Math.max(
      MIN_PIXEL_RATIO,
      Math.min(this.maxPixelRatio, Math.round(pixelRatio * 100) / 100),
    );
    if (Math.abs(nextPixelRatio - this.pixelRatio) < 0.01) return;

    this.pixelRatio = nextPixelRatio;
    this.renderer.setPixelRatio(nextPixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
  }
}
