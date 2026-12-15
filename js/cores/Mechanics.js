/**
 * AANALOG STUDIO — Mechanical & Thermal Simulation
 *
 *  - GateMechanics : Damped-spring harmonic oscillator + low-frequency transport drift driving
 *                    Super 8 sub-pixel X/Y gate weave, micro-rotation (+-0.18 deg), and 1.5%
 *                    rotary-shutter exposure flicker. Deterministic per filmFrame so live
 *                    playback and offline reel development stay coherent.
 *  - tubeThermal   : Vidicon filament warm-up temperature and wear readout.
 */
import { SUPER8, VIDICON } from '../core/Presets.js';

const DEG_TO_RAD = Math.PI / 180;

// Fast deterministic hash in [-1, 1] for mechanical claw impulse noise
function signedHash(frame, salt) {
  let n = (Math.imul(frame | 0, 374761393) ^ Math.imul(salt | 0, 668265263)) >>> 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177) >>> 0;
  n = (n ^ (n >>> 16)) >>> 0;
  return (n / 4294967295) * 2 - 1;
}

// Smooth low-frequency 1D value noise for slow film-gate wander
function smoothNoise1D(x, salt) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return signedHash(i, salt) * (1 - u) + signedHash(i + 1, salt) * u;
}

export class GateMechanics {
  constructor() {
    this.reset();
  }

  reset() {
    this.x = 0;
    this.vx = 0;
    this.y = 0;
    this.vy = 0;
    this.rot = 0;
    this.vrot = 0;
    this.lastFrame = -1;
    this.cached = { offset: new Float32Array([0, 0]), rotation: 0, flicker: 1 };
  }

  #advanceOneFrame(frame, fps) {
    const cfg = SUPER8.weave;
    const dt = 1 / Math.max(12, fps);
    const substeps = 4;
    const h = dt / substeps;

    // Mechanical claw engagement impulse at the start of each film frame advance
    this.vx += signedHash(frame, 11) * cfg.kickX * 14.0;
    this.vy += (signedHash(frame, 29) * 0.75 + 0.25 * Math.sin(frame * 1.618)) * cfg.kickY * 14.0;
    this.vrot += signedHash(frame, 47) * cfg.rotationDeg * 12.0;

    // Integrate damped-spring harmonic oscillator: a = -k*x - c*v
    const k = cfg.stiffness;
    const c = cfg.damping;
    for (let s = 0; s < substeps; s++) {
      this.vx += (-k * this.x - c * this.vx) * h;
      this.x += this.vx * h;

      this.vy += (-k * this.y - c * this.vy) * h;
      this.y += this.vy * h;

      this.vrot += (-k * 1.15 * this.rot - c * 1.1 * this.vrot) * h;
      this.rot += this.vrot * h;
    }

    // Clamp oscillator excursions against extreme dt spikes
    this.x = Math.max(-2.5, Math.min(2.5, this.x));
    this.y = Math.max(-3.0, Math.min(3.0, this.y));
    this.rot = Math.max(-1.0, Math.min(1.0, this.rot));
    this.lastFrame = frame;
  }

  /**
   * Evaluate mechanical weave & rotary shutter flicker for `filmFrame`.
   * Re-simulates a short warmup window if `filmFrame` jumps non-sequentially.
   */
  evaluate(filmFrame, fps = 18, weaveScale = 1, flickerScale = 1) {
    const f = Math.max(0, Math.floor(filmFrame));
    if (f !== this.lastFrame) {
      if (this.lastFrame < 0 || f < this.lastFrame || f - this.lastFrame > 16) {
        this.reset();
        const start = Math.max(0, f - 10);
        for (let i = start; i <= f; i++) this.#advanceOneFrame(i, fps);
      } else {
        for (let i = this.lastFrame + 1; i <= f; i++) this.#advanceOneFrame(i, fps);
      }
    }

    const cfg = SUPER8.weave;
    const t = f / Math.max(12, fps);
    const driftX = smoothNoise1D(t * cfg.noiseHz, 101) * 0.55;
    const driftY = smoothNoise1D(t * cfg.noiseHz * 0.85, 211) * 0.70;
    const driftR = smoothNoise1D(t * cfg.noiseHz * 0.6, 307) * 0.40;

    // Map physical spring displacement into normalized UV coordinates (~1.5-3.5 px on 1080p)
    const ws = Math.max(0, weaveScale);
    const ox = (this.x * 0.0014 + driftX * 0.0012) * ws;
    const oy = (this.y * 0.0018 + driftY * 0.0016) * ws;
    const maxRotRad = cfg.rotationDeg * DEG_TO_RAD;
    const rawRot = (this.rot * 0.65 + driftR * 0.35) * maxRotRad;
    const rot = Math.max(-maxRotRad * 1.4, Math.min(maxRotRad * 1.4, rawRot)) * ws;

    // Subtle 1.5% per-frame rotary-shutter exposure flicker (mechanical shutter speed ripple)
    const shutterWave = Math.sin(f * 2.13) * 0.45 + signedHash(f, 503) * 0.55;
    const flicker = 1.0 + shutterWave * SUPER8.flicker * Math.max(0, flickerScale);

    this.cached.offset[0] = ox;
    this.cached.offset[1] = oy;
    this.cached.rotation = rot;
    this.cached.flicker = flicker;
    return this.cached;
  }
}

/**
 * Compute Vidicon heater cathode temperature (deg C) and normalized warmup factor [0..1].
 */
export function evaluateTubeThermal(elapsedSec, aging = 'new', tubeHours = 0) {
  const { ambientC, operatingC, timeConstantS } = VIDICON.warmup;
  const warmup = 1 - Math.exp(-Math.max(0, elapsedSec + 18) / timeConstantS);
  const tempC = ambientC + (operatingC - ambientC) * warmup;
  const baseWear = aging === 'aged' ? 0.74 : aging === 'anime' ? 0.42 : 0.08;
  const wear = Math.min(1, baseWear + Math.min(0.25, tubeHours / 1200));
  return { tempC: Math.round(tempC * 10) / 10, warmup, wear };
}
