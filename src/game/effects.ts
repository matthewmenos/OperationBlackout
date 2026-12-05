import * as THREE from 'three';

type EffectParticle = THREE.Object3D & {
  geometry?: THREE.BufferGeometry;
  material?: THREE.Material;
};

type EffectGame = {
  scene: THREE.Scene;
  particles: EffectParticle[];
};

export function createEffects(game: EffectGame, audio: { play(sound: string): void }) {
  return {
    tracer(from: THREE.Vector3, to: THREE.Vector3, color: THREE.ColorRepresentation) {
      const geom = new THREE.BufferGeometry().setFromPoints([from, to]);
      const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85 });
      const line = new THREE.Line(geom, mat) as EffectParticle;
      game.scene.add(line);
      line.userData.life = 0.06;
      line.userData.isTracer = true;
      game.particles.push(line);
    },
    bloodSplat(point: THREE.Vector3, count = 12) {
      for (let i = 0; i < count; i++) {
        const geom = new THREE.SphereGeometry(0.04 + Math.random() * 0.04, 4, 3);
        const mat = new THREE.MeshBasicMaterial({ color: 0x880000 });
        const particle = new THREE.Mesh(geom, mat) as EffectParticle;
        particle.position.copy(point);
        particle.userData.vel = new THREE.Vector3(
          (Math.random() - 0.5) * 2,
          Math.random() * 2,
          (Math.random() - 0.5) * 2,
        ).multiplyScalar(2 + Math.random() * 3);
        particle.userData.life = 0.7;
        particle.userData.gravity = 8;
        game.scene.add(particle);
        game.particles.push(particle);
      }
    },
    impactSpark(point: THREE.Vector3, normal: THREE.Vector3) {
      for (let i = 0; i < 8; i++) {
        const geom = new THREE.SphereGeometry(0.03, 3, 2);
        const mat = new THREE.MeshBasicMaterial({ color: 0xffaa44 });
        const particle = new THREE.Mesh(geom, mat) as EffectParticle;
        particle.position.copy(point);
        particle.userData.vel = normal.clone().multiplyScalar(2);
        particle.userData.vel.x += (Math.random() - 0.5) * 3;
        particle.userData.vel.y += (Math.random() - 0.5) * 3;
        particle.userData.vel.z += (Math.random() - 0.5) * 3;
        particle.userData.life = 0.4;
        particle.userData.gravity = 10;
        game.scene.add(particle);
        game.particles.push(particle);
      }
      const smoke = new THREE.Mesh(
        new THREE.SphereGeometry(0.15, 6, 4),
        new THREE.MeshBasicMaterial({ color: 0x666666, transparent: true, opacity: 0.6 }),
      ) as EffectParticle;
      smoke.position.copy(point).add(normal.clone().multiplyScalar(0.1));
      smoke.userData.vel = normal.clone().multiplyScalar(0.5);
      smoke.userData.life = 0.6;
      smoke.userData.fade = true;
      game.scene.add(smoke);
      game.particles.push(smoke);
    },
    muzzleFlashAt(position: THREE.Vector3) {
      const flash = new THREE.Mesh(
        new THREE.SphereGeometry(0.08, 5, 4),
        new THREE.MeshBasicMaterial({ color: 0xffaa44, transparent: true, opacity: 0.9 }),
      ) as EffectParticle;
      flash.position.copy(position);
      flash.userData.life = 0.08;
      flash.userData.fade = true;
      game.scene.add(flash);
      game.particles.push(flash);
    },
    lightning() {
      const flash = new THREE.PointLight(0xffffff, 8, 250) as EffectParticle;
      flash.position.set((Math.random() - 0.5) * 100, 60, (Math.random() - 0.5) * 100);
      game.scene.add(flash);
      flash.userData.life = 0.2;
      flash.userData.isLight = true;
      game.particles.push(flash);
      setTimeout(() => audio.play('thunder'), 800 + Math.random() * 1500);
    },
    update(dt: number) {
      for (let i = game.particles.length - 1; i >= 0; i--) {
        const particle = game.particles[i];
        particle.userData.life -= dt;
        if (particle.userData.vel) {
          particle.position.addScaledVector(particle.userData.vel, dt);
          if (particle.userData.gravity) particle.userData.vel.y -= particle.userData.gravity * dt;
        }
        if (particle.userData.fade && particle.material) {
          particle.material.opacity = Math.max(0, particle.userData.life * 1.6);
          particle.scale.multiplyScalar(1 + dt * 2);
        }
        if (particle.userData.isTracer && particle.material) {
          particle.material.opacity = Math.max(0, particle.userData.life * 16);
        }
        if (particle.userData.life <= 0) {
          game.scene.remove(particle);
          particle.geometry?.dispose();
          if (Array.isArray(particle.material)) particle.material.forEach((material) => material.dispose());
          else particle.material?.dispose();
          game.particles.splice(i, 1);
        }
      }
    },
  };
}

export class RainSystem {
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  private readonly velocities: Float32Array;
  private readonly count: number;
  private readonly snow: boolean;

  constructor(
    private readonly scene: THREE.Scene,
    intensity: number,
    snow = false,
    maxParticles = 1800,
  ) {
    this.snow = snow;
    this.count = Math.min(Math.floor(2000 * intensity), maxParticles);
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(this.count * 3);
    this.velocities = new Float32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 200;
      positions[i * 3 + 1] = Math.random() * 50;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 200;
      this.velocities[i] = snow ? 1 + Math.random() : 25 + Math.random() * 15;
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
      color: snow ? 0xffffff : 0x88aacc,
      size: snow ? 0.2 : 0.08,
      transparent: true,
      opacity: snow ? 0.85 : 0.5,
      sizeAttenuation: true,
    });
    this.points = new THREE.Points(geometry, material);
    this.scene.add(this.points);
  }

  update(dt: number, playerPos: THREE.Vector3, elapsedTime: number): void {
    const position = this.points.geometry.attributes.position;
    const positions = position.array as Float32Array;
    const snowDrift = this.snow ? Math.sin(elapsedTime * 0.6) * dt * 0.5 : 0;
    for (let i = 0; i < this.count; i++) {
      const offset = i * 3;
      positions[offset + 1] -= this.velocities[i] * dt;
      if (this.snow) positions[offset] += snowDrift;
      if (positions[offset + 1] < 0) {
        positions[offset + 1] = 50;
        positions[offset] = playerPos.x + (Math.random() - 0.5) * 200;
        positions[offset + 2] = playerPos.z + (Math.random() - 0.5) * 200;
      }
    }
    position.needsUpdate = true;
  }

  remove(): void {
    this.scene.remove(this.points);
    this.points.geometry.dispose();
    this.points.material.dispose();
  }
}
