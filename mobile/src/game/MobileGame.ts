import * as THREE from 'three';

export interface GameSnapshot {
  health: number;
  armor: number;
  score: number;
  kills: number;
  wave: number;
  hostiles: number;
  intelRecovered: number;
  objective: string;
  weapon: string;
  ammo: number;
  reserve: number;
  reloading: boolean;
}

export interface GameResult {
  score: number;
  kills: number;
  wave: number;
  outcome: 'victory' | 'defeat';
}

export interface GameInput {
  moveX: number;
  moveY: number;
  sprinting: boolean;
  firing: boolean;
  aiming: boolean;
}

export interface GameCallbacks {
  onSnapshot(snapshot: GameSnapshot): void;
  onFinish(result: GameResult): void;
}

export type ExpoGLContext = {
  drawingBufferWidth: number;
  drawingBufferHeight: number;
  endFrameEXP(): void;
} & WebGLRenderingContext;

interface WeaponState {
  name: string;
  damage: number;
  fireRate: number;
  magSize: number;
  mag: number;
  reserve: number;
  reloadMs: number;
  aimFov: number;
  automatic: boolean;
}

interface Target {
  root: THREE.Group;
  health: number;
  attackTimer: number;
}

interface BuildingBounds {
  x: number;
  z: number;
  halfWidth: number;
  halfDepth: number;
}

type MissionPhase = 'combat' | 'intel' | 'break';

const WEAPON_LOADOUT: Omit<WeaponState, 'mag' | 'reserve'>[] = [
  { name: 'M4 CARBINE', damage: 34, fireRate: 115, magSize: 30, reloadMs: 1450, aimFov: 48, automatic: true },
  { name: 'M9 PISTOL', damage: 46, fireRate: 260, magSize: 12, reloadMs: 1150, aimFov: 48, automatic: false },
  { name: 'M870 SHOTGUN', damage: 30, fireRate: 620, magSize: 6, reloadMs: 1800, aimFov: 52, automatic: false },
  { name: 'AWP SNIPER', damage: 120, fireRate: 1100, magSize: 5, reloadMs: 2050, aimFov: 24, automatic: false },
];

export class MobileGame {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(72, 1, 0.1, 260);
  private readonly raycaster = new THREE.Raycaster();
  private readonly targets: Target[] = [];
  private readonly buildings: BuildingBounds[] = [];
  private readonly input: GameInput = {
    moveX: 0,
    moveY: 0,
    sprinting: false,
    firing: false,
    aiming: false,
  };
  private readonly weapons: WeaponState[] = WEAPON_LOADOUT.map((weapon, index) => ({
    ...weapon,
    mag: weapon.magSize,
    reserve: [120, 48, 24, 20][index],
  }));
  private readonly muzzleFlash: THREE.Mesh;
  private animationFrame = 0;
  private previousFrame = 0;
  private lastShotAt = 0;
  private lastSnapshotAt = 0;
  private reloadEndsAt = 0;
  private score = 0;
  private kills = 0;
  private wave = 1;
  private health = 100;
  private armor = 50;
  private yaw = 0;
  private pitch = 0;
  private verticalVelocity = 0;
  private jumpOffset = 0;
  private recoil = 0;
  private waveBreakAt = 0;
  private missionPhase: MissionPhase = 'combat';
  private intelRecovered = 0;
  private intelCache: THREE.Group | null = null;
  private paused = false;
  private finished = false;
  private disposed = false;
  private readonly onSnapshot: GameCallbacks['onSnapshot'];
  private readonly onFinish: GameCallbacks['onFinish'];
  private readonly onFrame = (now: number) => this.renderFrame(now);
  private readonly enemyMaterial = new THREE.MeshStandardMaterial({ color: 0x47535d, roughness: 0.78 });
  private readonly enemyArmorMaterial = new THREE.MeshStandardMaterial({ color: 0x252f37, roughness: 0.68 });
  private readonly enemyAccentMaterial = new THREE.MeshStandardMaterial({
    color: 0xc65332,
    emissive: 0x48190e,
    roughness: 0.5,
  });
  private readonly enemyGeometry = {
    torso: new THREE.BoxGeometry(0.64, 0.86, 0.38),
    head: new THREE.SphereGeometry(0.22, 8, 6),
    limb: new THREE.BoxGeometry(0.2, 0.68, 0.22),
    leg: new THREE.BoxGeometry(0.23, 0.72, 0.26),
  };
  private weaponIndex = 0;

  constructor(
    context: ExpoGLContext,
    callbacks: GameCallbacks,
  ) {
    this.onSnapshot = callbacks.onSnapshot;
    this.onFinish = callbacks.onFinish;
    this.renderer = new THREE.WebGLRenderer({
      canvas: {
        width: context.drawingBufferWidth,
        height: context.drawingBufferHeight,
        style: {},
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as HTMLCanvasElement,
      context,
      antialias: false,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(context.drawingBufferWidth, context.drawingBufferHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;

    this.scene.background = new THREE.Color(0x9db9ca);
    this.scene.fog = new THREE.Fog(0x9db9ca, 75, 190);
    this.camera.position.set(0, 1.68, 28);
    this.camera.rotation.order = 'YXZ';
    this.camera.aspect = context.drawingBufferWidth / Math.max(1, context.drawingBufferHeight);
    this.camera.updateProjectionMatrix();

    const hemisphere = new THREE.HemisphereLight(0xc5e4ff, 0x615b52, 2.0);
    const sun = new THREE.DirectionalLight(0xffe6c6, 2.2);
    sun.position.set(-35, 65, 20);
    this.scene.add(hemisphere, sun);
    this.buildEnvironment();
    this.buildWeaponView();
    this.muzzleFlash = new THREE.Mesh(
      new THREE.SphereGeometry(0.075, 6, 5),
      new THREE.MeshBasicMaterial({ color: 0xffcd6a }),
    );
    this.muzzleFlash.position.set(0.2, -0.21, -1.02);
    this.camera.add(this.muzzleFlash);
    this.muzzleFlash.visible = false;
    this.scene.add(this.camera);
    this.spawnWave();
  }

  start(): void {
    if (!this.disposed && !this.animationFrame) {
      this.previousFrame = 0;
      this.animationFrame = requestAnimationFrame(this.onFrame);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.animationFrame) cancelAnimationFrame(this.animationFrame);
    this.renderer.dispose();
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        materials.forEach((material) => material.dispose());
      }
    });
  }

  setMovement(x: number, y: number): void {
    this.input.moveX = x;
    this.input.moveY = y;
  }

  setSprinting(sprinting: boolean): void {
    this.input.sprinting = sprinting;
  }

  setFiring(firing: boolean): void {
    this.input.firing = firing;
    if (firing) this.fire(performance.now());
  }

  setAiming(aiming: boolean): void {
    this.input.aiming = aiming;
  }

  look(deltaX: number, deltaY: number): void {
    if (this.paused || this.finished) return;
    const sensitivity = this.input.aiming ? 0.0021 : 0.0031;
    this.yaw -= deltaX * sensitivity;
    this.pitch = THREE.MathUtils.clamp(this.pitch - deltaY * sensitivity, -1.15, 1.15);
  }

  jump(): void {
    if (!this.paused && this.jumpOffset <= 0.01) this.verticalVelocity = 5.3;
  }

  reload(): void {
    const weapon = this.weapons[this.weaponIndex];
    if (weapon.mag >= weapon.magSize || weapon.reserve <= 0 || this.reloadEndsAt > 0) return;
    this.reloadEndsAt = performance.now() + weapon.reloadMs;
    this.input.firing = false;
    this.publishSnapshot(performance.now(), true);
  }

  selectWeapon(index: number): void {
    if (index < 0 || index >= this.weapons.length || this.reloadEndsAt > 0) return;
    this.weaponIndex = index;
    this.input.firing = false;
    this.publishSnapshot(performance.now(), true);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.input.firing = false;
    this.input.moveX = 0;
    this.input.moveY = 0;
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.renderer.setSize(Math.round(width), Math.round(height), false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private buildEnvironment(): void {
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(220, 220),
      new THREE.MeshStandardMaterial({ color: 0x555d63, roughness: 0.94 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.03;
    this.scene.add(ground);

    const road = new THREE.Mesh(
      new THREE.PlaneGeometry(13, 210),
      new THREE.MeshStandardMaterial({ color: 0x333b43, roughness: 0.88 }),
    );
    road.rotation.x = -Math.PI / 2;
    road.position.y = 0;
    this.scene.add(road);

    const crossStreet = new THREE.Mesh(
      new THREE.PlaneGeometry(210, 13),
      new THREE.MeshStandardMaterial({ color: 0x333b43, roughness: 0.88 }),
    );
    crossStreet.rotation.x = -Math.PI / 2;
    crossStreet.position.y = 0.008;
    this.scene.add(crossStreet);

    const laneMaterial = new THREE.MeshBasicMaterial({ color: 0xd4a744 });
    for (let z = -95; z <= 95; z += 13) {
      const laneMarker = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.015, 6), laneMaterial);
      laneMarker.position.set(0, 0.012, z);
      this.scene.add(laneMarker);
    }
    for (let x = -95; x <= 95; x += 13) {
      const laneMarker = new THREE.Mesh(new THREE.BoxGeometry(6, 0.015, 0.12), laneMaterial);
      laneMarker.position.set(x, 0.014, 0);
      this.scene.add(laneMarker);
    }

    const buildingMaterial = new THREE.MeshStandardMaterial({ roughness: 0.82 });
    const windowMaterial = new THREE.MeshBasicMaterial({ color: 0xa2c8ce });
    const buildingRows = [-48, -32, -14, 14, 32, 48];
    buildingRows.forEach((z, row) => {
      [-1, 1].forEach((side) => {
        const width = row % 2 === 0 ? 9 : 12;
        const depth = 11 + (row % 3) * 2;
        const x = side * (13 + width / 2);
        const height = 11 + ((row * 7 + (side > 0 ? 3 : 1)) % 4) * 4;
        const building = new THREE.Mesh(
          new THREE.BoxGeometry(width, height, depth),
          buildingMaterial.clone(),
        );
        (building.material as THREE.MeshStandardMaterial).color.setHSL(
          0.56 + row * 0.005,
          0.12,
          0.25 + (row % 3) * 0.035,
        );
        building.position.set(x, height / 2 - 0.02, z);
        this.scene.add(building);
        this.buildings.push({ x, z, halfWidth: width / 2 + 0.6, halfDepth: depth / 2 + 0.6 });

        const window = new THREE.Mesh(new THREE.BoxGeometry(width * 0.52, 1.1, 0.06), windowMaterial);
        window.position.set(x - side * width * 0.12, Math.min(height - 2, 5 + (row % 2) * 3), z + side * (depth / 2 + 0.04));
        this.scene.add(window);
      });
    });

    for (let z = -38; z <= 38; z += 19) {
      const lamp = new THREE.Group();
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.12, 5.5, 6),
        new THREE.MeshStandardMaterial({ color: 0x424a4d, roughness: 0.8 }),
      );
      pole.position.y = 2.75;
      const head = new THREE.Mesh(
        new THREE.BoxGeometry(1.1, 0.13, 0.25),
        new THREE.MeshBasicMaterial({ color: 0xffd18a }),
      );
      head.position.set(0.42, 5.5, 0);
      lamp.add(pole, head);
      lamp.position.set(z % 2 ? -8 : 8, 0, z);
      this.scene.add(lamp);
    }
  }

  private buildWeaponView(): void {
    const weapon = new THREE.Group();
    const metal = new THREE.MeshStandardMaterial({ color: 0x242b2e, metalness: 0.55, roughness: 0.42 });
    const polymer = new THREE.MeshStandardMaterial({ color: 0x171b1c, roughness: 0.78 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.19, 0.18, 0.62), metal);
    body.position.set(0, 0, -0.1);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.034, 0.46, 8), metal);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.035, -0.59);
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.11, 0.27), polymer);
    stock.position.set(0, -0.025, 0.32);
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.2, 0.1), polymer);
    grip.position.set(0, -0.16, 0.06);
    weapon.add(body, barrel, stock, grip);
    weapon.position.set(0.31, -0.3, -0.56);
    weapon.rotation.set(-0.02, -0.06, -0.02);
    this.camera.add(weapon);
  }

  private spawnWave(): void {
    this.missionPhase = 'combat';
    const count = 3 + this.wave;
    for (let index = 0; index < count; index++) {
      const angle = (index / count) * Math.PI * 2 + this.wave * 0.47;
      const distance = 25 + (index % 2) * 13;
      const root = new THREE.Group();
      const torso = new THREE.Mesh(this.enemyGeometry.torso, this.enemyMaterial);
      torso.position.y = 1.25;
      const armor = new THREE.Mesh(this.enemyGeometry.torso, this.enemyArmorMaterial);
      armor.scale.set(1.04, 0.48, 1.08);
      armor.position.set(0, 1.36, 0.015);
      const head = new THREE.Mesh(this.enemyGeometry.head, this.enemyArmorMaterial);
      head.name = 'head';
      head.position.y = 1.92;
      const band = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.055, 0.25), this.enemyAccentMaterial);
      band.position.set(0, 1.92, 0.04);
      const leftArm = new THREE.Mesh(this.enemyGeometry.limb, this.enemyMaterial);
      leftArm.position.set(-0.43, 1.29, -0.02);
      leftArm.rotation.z = -0.13;
      const rightArm = leftArm.clone();
      rightArm.position.x = 0.43;
      rightArm.rotation.z = 0.13;
      const leftLeg = new THREE.Mesh(this.enemyGeometry.leg, this.enemyArmorMaterial);
      leftLeg.position.set(-0.16, 0.42, 0);
      const rightLeg = leftLeg.clone();
      rightLeg.position.x = 0.16;
      root.add(torso, armor, head, band, leftArm, rightArm, leftLeg, rightLeg);
      root.position.set(
        Math.sin(angle) * distance,
        0,
        this.camera.position.z + Math.cos(angle) * distance,
      );
      this.scene.add(root);
      this.targets.push({ root, health: 100, attackTimer: 0.9 + (index % 3) * 0.4 });
    }
    this.publishSnapshot(performance.now(), true);
  }

  private renderFrame(now: number): void {
    if (this.disposed) return;
    this.animationFrame = requestAnimationFrame(this.onFrame);
    const delta = this.previousFrame === 0 ? 0 : Math.min((now - this.previousFrame) / 1000, 0.05);
    this.previousFrame = now;
    if (!this.paused && !this.finished) {
      this.update(delta, now);
      this.publishSnapshot(now);
    }
    this.renderer.render(this.scene, this.camera);
    const context = this.renderer.getContext() as ExpoGLContext;
    context.endFrameEXP();
  }

  private update(delta: number, now: number): void {
    const speed = this.input.sprinting ? 11 : 6.2;
    let moveX = this.input.moveX;
    let moveY = this.input.moveY;
    const magnitude = Math.hypot(moveX, moveY);
    if (magnitude > 1) {
      moveX /= magnitude;
      moveY /= magnitude;
    }

    const forwardX = -Math.sin(this.yaw);
    const forwardZ = -Math.cos(this.yaw);
    const rightX = Math.cos(this.yaw);
    const rightZ = Math.sin(this.yaw);
    const nextX = this.camera.position.x + (forwardX * moveY + rightX * moveX) * speed * delta;
    const nextZ = this.camera.position.z + (forwardZ * moveY + rightZ * moveX) * speed * delta;
    if (this.canMoveTo(nextX, this.camera.position.z)) this.camera.position.x = nextX;
    if (this.canMoveTo(this.camera.position.x, nextZ)) this.camera.position.z = nextZ;
    this.camera.position.x = THREE.MathUtils.clamp(this.camera.position.x, -94, 94);
    this.camera.position.z = THREE.MathUtils.clamp(this.camera.position.z, -94, 94);

    this.verticalVelocity -= 12 * delta;
    this.jumpOffset = Math.max(0, this.jumpOffset + this.verticalVelocity * delta);
    if (this.jumpOffset === 0) this.verticalVelocity = 0;
    const targetHeight = 1.68 + this.jumpOffset;
    this.camera.position.y += (targetHeight - this.camera.position.y) * Math.min(1, delta * 16);
    this.camera.rotation.set(this.pitch + this.recoil, this.yaw, 0, 'YXZ');
    this.recoil = THREE.MathUtils.damp(this.recoil, 0, 15, delta);

    const weapon = this.weapons[this.weaponIndex];
    const targetFov = this.input.aiming ? weapon.aimFov : 72;
    this.camera.fov = THREE.MathUtils.damp(this.camera.fov, targetFov, 10, delta);
    this.camera.updateProjectionMatrix();
    this.muzzleFlash.visible = now - this.lastShotAt < 55;
    if (this.input.firing && this.weapons[this.weaponIndex].automatic) this.fire(now);

    if (this.reloadEndsAt > 0 && now >= this.reloadEndsAt) {
      const needed = weapon.magSize - weapon.mag;
      const loaded = Math.min(needed, weapon.reserve);
      weapon.mag += loaded;
      weapon.reserve -= loaded;
      this.reloadEndsAt = 0;
    }

    const playerPosition = this.camera.position;
    for (let index = this.targets.length - 1; index >= 0; index--) {
      const target = this.targets[index];
      const dx = playerPosition.x - target.root.position.x;
      const dz = playerPosition.z - target.root.position.z;
      const distance = Math.hypot(dx, dz);
      if (distance > 2.4) {
        const approach = Math.min(1, (1.1 + this.wave * 0.13) * delta / Math.max(distance, 0.01));
        const nextX = target.root.position.x + dx * approach;
        const nextZ = target.root.position.z + dz * approach;
        target.root.position.x = nextX;
        target.root.position.z = nextZ;
        target.root.rotation.y = Math.atan2(dx, dz);
      } else {
        target.attackTimer -= delta;
        if (target.attackTimer <= 0) {
          this.damagePlayer();
          target.attackTimer = 1.15 + Math.random() * 0.5;
        }
      }
    }

    if (this.targets.length === 0 && this.missionPhase === 'combat') {
      this.spawnIntelCache();
    }

    if (this.missionPhase === 'intel' && this.intelCache) {
      this.intelCache.rotation.y += delta * 1.4;
      const distance = playerPosition.distanceTo(this.intelCache.position);
      if (distance < 2.4) {
        const collectedCache = this.intelCache;
        this.scene.remove(collectedCache);
        this.intelCache = null;
        collectedCache.traverse((object) => {
          if (object instanceof THREE.Mesh) {
            object.geometry.dispose();
            const materials = Array.isArray(object.material) ? object.material : [object.material];
            materials.forEach((material) => material.dispose());
          }
        });
        this.intelRecovered++;
        this.score += 500;
        this.missionPhase = 'break';
        this.waveBreakAt = now + 1900;
      }
    }

    if (this.missionPhase === 'break' && now >= this.waveBreakAt) {
      this.waveBreakAt = 0;
      if (this.wave >= 5) {
        this.finish('victory');
        return;
      }
      this.wave++;
      this.spawnWave();
    }
  }

  private spawnIntelCache(): void {
    const locations: Array<[number, number]> = [
      [0, -68],
      [0, -28],
      [-58, 0],
      [58, 0],
      [0, 68],
    ];
    const [x, z] = locations[(this.wave - 1) % locations.length];
    const cache = new THREE.Group();
    const crystal = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.48, 0),
      new THREE.MeshStandardMaterial({
        color: 0x7affea,
        emissive: 0x14bba8,
        emissiveIntensity: 1.8,
        metalness: 0.2,
        roughness: 0.24,
      }),
    );
    crystal.position.y = 1.05;
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.85, 0.045, 6, 24),
      new THREE.MeshBasicMaterial({ color: 0x7affea }),
    );
    ring.position.y = 0.12;
    ring.rotation.x = Math.PI / 2;
    const beacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.06, 0.32, 1.5, 8, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x56ffe4, transparent: true, opacity: 0.16, side: THREE.DoubleSide }),
    );
    beacon.position.y = 0.85;
    cache.add(crystal, ring, beacon);
    cache.position.set(x, 0, z);
    this.scene.add(cache);
    this.intelCache = cache;
    this.missionPhase = 'intel';
  }

  private canMoveTo(x: number, z: number): boolean {
    return !this.buildings.some((building) =>
      Math.abs(x - building.x) < building.halfWidth
      && Math.abs(z - building.z) < building.halfDepth);
  }

  private fire(now: number): void {
    const weapon = this.weapons[this.weaponIndex];
    if (this.finished || this.paused || this.reloadEndsAt > 0 || now - this.lastShotAt < weapon.fireRate) return;
    if (weapon.mag <= 0) {
      if (weapon.reserve > 0) this.reload();
      return;
    }
    this.lastShotAt = now;
    weapon.mag--;
    this.recoil = this.weaponIndex === 3 ? 0.045 : 0.018;
    this.raycaster.setFromCamera(new THREE.Vector2(0, 0), this.camera);
    const hit = this.raycaster.intersectObjects(this.scene.children, true)[0];
    if (hit) {
      const target = this.targets.find((candidate) => candidate.root === hit.object.parent);
      if (target) {
        const headshot = hit.object.name === 'head';
        target.health -= weapon.damage * (headshot ? 2 : 1);
        if (target.health <= 0) {
          this.scene.remove(target.root);
          this.targets.splice(this.targets.indexOf(target), 1);
          this.kills++;
          this.score += (this.weaponIndex === 3 ? 150 : 100) + (headshot ? 50 : 0);
        } else {
          this.score += headshot ? 40 : 25;
        }
      }
    }
  }

  private damagePlayer(): void {
    const damage = 8;
    const armorDamage = Math.min(this.armor, damage);
    this.armor -= armorDamage;
    this.health = Math.max(0, this.health - (damage - armorDamage));
    if (this.health <= 0) this.finish('defeat');
  }

  private finish(outcome: GameResult['outcome']): void {
    if (this.finished) return;
    this.finished = true;
    this.input.firing = false;
    const result = { score: this.score, kills: this.kills, wave: this.wave, outcome };
    this.onSnapshot(this.snapshot());
    this.onFinish(result);
  }

  private snapshot(): GameSnapshot {
    const weapon = this.weapons[this.weaponIndex];
    let objective = 'CLEAR HOSTILES';
    if (this.missionPhase === 'intel' && this.intelCache) {
      const distance = Math.round(this.camera.position.distanceTo(this.intelCache.position));
      let relativeBearing = Math.atan2(
        this.intelCache.position.x - this.camera.position.x,
        this.camera.position.z - this.intelCache.position.z,
      ) - this.yaw;
      while (relativeBearing > Math.PI) relativeBearing -= Math.PI * 2;
      while (relativeBearing < -Math.PI) relativeBearing += Math.PI * 2;
      const direction = Math.abs(relativeBearing) < Math.PI / 4
        ? 'AHEAD'
        : Math.abs(relativeBearing) > Math.PI * 3 / 4
          ? 'BEHIND'
          : relativeBearing > 0
          ? 'RIGHT'
          : 'LEFT';
      objective = `RECOVER INTEL · ${distance}M ${direction}`;
    } else if (this.missionPhase === 'break') {
      objective = 'DISTRICT SECURED';
    }
    return {
      health: this.health,
      armor: this.armor,
      score: this.score,
      kills: this.kills,
      wave: this.wave,
      hostiles: this.targets.length,
      intelRecovered: this.intelRecovered,
      objective,
      weapon: weapon.name,
      ammo: weapon.mag,
      reserve: weapon.reserve,
      reloading: this.reloadEndsAt > 0,
    };
  }

  private publishSnapshot(now: number, force = false): void {
    if (force || now - this.lastSnapshotAt >= 180) {
      this.lastSnapshotAt = now;
      this.onSnapshot(this.snapshot());
    }
  }
}
