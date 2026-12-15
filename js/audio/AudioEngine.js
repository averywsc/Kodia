/**
 * AANALOG STUDIO — WebAudio DSP & Hardware Foley Engine
 *
 * Zero external audio assets — every mechanical sound and signal processor is synthesized:
 *  - Mechanical 35mm focal-plane shutter curtain & mirror slap
 *  - Retro camera switch / firmware detent clicks & cartridge door latch
 *  - Live spring-wound Super 8 camera motor hum (16/18 fps claw impulse + gear whir + flutter)
 *  - Offline 0.25× quarter-speed slow-motion audio resampling (authentic pitch & tempo drop)
 *    mixed with toggleable procedural spring-wound motor hum for developed Super 8 reels
 */

const SAMPLE_RATE = 48000;

function createNoiseBuffer(ctx, seconds = 2) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  return buf;
}

/**
 * Build a spring-wound Super 8 motor hum oscillator/noise graph inside any BaseAudioContext
 * (works identically for live AudioContext AND OfflineAudioContext during reel baking).
 */
function buildMotorGraph(ctx, { fps = 18, level = 0.35, startTime = 0, duration = null }) {
  const master = ctx.createGain();
  master.gain.setValueAtTime(0.0001, startTime);
  const targetGain = Math.max(0.0001, Math.min(0.6, level * 0.22));
  master.gain.exponentialRampToValueAtTime(targetGain, startTime + 0.08);
  if (duration != null && duration > 0.14) {
    master.gain.setValueAtTime(targetGain, startTime + duration - 0.09);
    master.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
  }

  // 1. Primary claw-transport pulse (16 Hz / 18 Hz sawtooth filtered into mechanical knock)
  const clawOsc = ctx.createOscillator();
  clawOsc.type = 'sawtooth';
  clawOsc.frequency.setValueAtTime(fps, startTime);

  const clawFilter = ctx.createBiquadFilter();
  clawFilter.type = 'bandpass';
  clawFilter.frequency.setValueAtTime(fps * 12, startTime);
  clawFilter.Q.setValueAtTime(3.2, startTime);

  const clawGain = ctx.createGain();
  clawGain.gain.setValueAtTime(0.55, startTime);

  // 2. Clockwork gear train harmonic (subtle mechanical whine ~180-240 Hz)
  const gearOsc = ctx.createOscillator();
  gearOsc.type = 'triangle';
  gearOsc.frequency.setValueAtTime(fps * 11.5, startTime);

  // Slow spring-tension flutter LFO modulating motor speed slightly
  const flutter = ctx.createOscillator();
  flutter.type = 'sine';
  flutter.frequency.setValueAtTime(1.75, startTime);
  const flutterAmt = ctx.createGain();
  flutterAmt.gain.setValueAtTime(fps * 0.18, startTime);
  flutter.connect(flutterAmt);
  flutterAmt.connect(gearOsc.frequency);

  const gearFilter = ctx.createBiquadFilter();
  gearFilter.type = 'bandpass';
  gearFilter.frequency.setValueAtTime(360, startTime);
  gearFilter.Q.setValueAtTime(1.8, startTime);

  const gearGain = ctx.createGain();
  gearGain.gain.setValueAtTime(0.28, startTime);

  // 3. Film-gate friction chatter (bandpass white noise amplitude-modulated by claw cadence)
  const noise = ctx.createBufferSource();
  noise.buffer = createNoiseBuffer(ctx, 2.0);
  noise.loop = true;

  const noiseBP = ctx.createBiquadFilter();
  noiseBP.type = 'bandpass';
  noiseBP.frequency.setValueAtTime(1650, startTime);
  noiseBP.Q.setValueAtTime(1.4, startTime);

  const noiseAM = ctx.createGain();
  noiseAM.gain.setValueAtTime(0.22, startTime);
  const amOsc = ctx.createOscillator();
  amOsc.type = 'sine';
  amOsc.frequency.setValueAtTime(fps, startTime);
  const amDepth = ctx.createGain();
  amDepth.gain.setValueAtTime(0.14, startTime);
  amOsc.connect(amDepth);
  amDepth.connect(noiseAM.gain);

  clawOsc.connect(clawFilter);
  clawFilter.connect(clawGain);
  clawGain.connect(master);

  gearOsc.connect(gearFilter);
  gearFilter.connect(gearGain);
  gearGain.connect(master);

  noise.connect(noiseBP);
  noiseBP.connect(noiseAM);
  noiseAM.connect(master);

  const stopAt = duration != null ? startTime + duration + 0.02 : null;
  const nodes = [clawOsc, gearOsc, flutter, noise, amOsc];
  for (const n of nodes) {
    n.start(startTime);
    if (stopAt != null) n.stop(stopAt);
  }

  return {
    output: master,
    stop(now) {
      try {
        master.gain.cancelScheduledValues(now);
        master.gain.setValueAtTime(Math.max(master.gain.value, 0.0001), now);
        master.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
        for (const n of nodes) n.stop(now + 0.11);
      } catch {
        /* already stopped */
      }
    },
  };
}

export class AudioEngine {
  #ctx = null;
  #noiseBuf = null;
  #motor = null;

  constructor(studio) {
    this.studio = studio;
  }

  #ensureContext() {
    if (this.#ctx) return this.#ctx;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    this.#ctx = new Ctor({ latencyHint: 'interactive' });
    this.#noiseBuf = createNoiseBuffer(this.#ctx, 1.0);
    return this.#ctx;
  }

  unlock() {
    const ctx = this.#ensureContext();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  #enabled() {
    return this.studio?.store?.get('app.haptics') !== false;
  }

  /** Crisp 1-2ms anodized switch / firmware menu detent click. */
  playSwitchDetent(pitch = 1.0) {
    if (!this.#enabled()) return;
    const ctx = this.#ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1450 * pitch, t);
    osc.frequency.exponentialRampToValueAtTime(240 * pitch, t + 0.018);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.09, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.02);

    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.024);
  }

  /** Mechanical 35mm focal-plane shutter release (mirror slap + double curtain + subtle wind). */
  playShutter35mm() {
    if (!this.#enabled()) return;
    const ctx = this.#ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t = ctx.currentTime;

    // 1. Curtain impulse burst (high-passed filtered noise)
    const burst = (offset, freq, dur, amp) => {
      const src = ctx.createBufferSource();
      src.buffer = this.#noiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(freq, t + offset);
      bp.Q.setValueAtTime(1.1, t + offset);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + offset);
      g.gain.linearRampToValueAtTime(amp, t + offset + 0.003);
      g.gain.exponentialRampToValueAtTime(0.0001, t + offset + dur);
      src.connect(bp);
      bp.connect(g);
      g.connect(ctx.destination);
      src.start(t + offset);
      src.stop(t + offset + dur + 0.01);
    };

    // First curtain + mirror thud
    burst(0.0, 2100, 0.032, 0.24);
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(170, t);
    thud.frequency.exponentialRampToValueAtTime(52, t + 0.045);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.18, t);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    thud.connect(tg);
    tg.connect(ctx.destination);
    thud.start(t);
    thud.stop(t + 0.055);

    // Second curtain release (~35ms later)
    burst(0.038, 2800, 0.024, 0.16);
  }

  /** Super 8 cartridge door latch click. */
  playCartridgeLatch() {
    if (!this.#enabled()) return;
    const ctx = this.#ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    for (const [dt, f] of [[0, 620], [0.055, 980]]) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.setValueAtTime(f, t + dt);
      osc.frequency.exponentialRampToValueAtTime(f * 0.3, t + dt + 0.028);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1400, t + dt);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.08, t + dt);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dt + 0.032);
      osc.connect(lp);
      lp.connect(g);
      g.connect(ctx.destination);
      osc.start(t + dt);
      osc.stop(t + dt + 0.035);
    }
  }

  /** Darkroom ready chime (subtle warm phosphor ping). */
  playDevelopReady() {
    if (!this.#enabled()) return;
    const ctx = this.#ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.055, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.26);
  }

  /** Mechanical self-timer countdown tick/beep. */
  playTimerTick(final = false) {
    if (!this.#enabled()) return;
    const ctx = this.#ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(final ? 1320 : 880, t);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.08, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (final ? 0.14 : 0.07));
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.16);
  }

  // ───────────────────────────── Live Motor Hum ─────────────────────────────

  startMotorHum(fps = 18, level = 0.35) {
    this.stopMotorHum();
    if (level <= 0.001) return;
    const ctx = this.#ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    this.#motor = buildMotorGraph(ctx, { fps, level, startTime: ctx.currentTime });
    this.#motor.output.connect(ctx.destination);
  }

  stopMotorHum() {
    if (!this.#motor || !this.#ctx) return;
    this.#motor.stop(this.#ctx.currentTime);
    this.#motor = null;
  }

  // ───────────────────────────── Offline Reel Audio DSP ─────────────────────────────

  /**
   * Stitch and resample audio for a developed Super 8 / Vidicon reel:
   *  - Each clip's recorded audio is placed sequentially after any leader silence offset
   *  - Clips marked `slowmo: true` are resampled at 0.25× speed & pitch (authentic analog drop)
   *  - When `motorHum` is true, mixes synthesized spring-wound motor hum across the reel
   * Returns a stereo Float32 AudioBuffer at 48 kHz (or null if totalDuration <= 0).
   */
  async renderReelAudio({ clips = [], totalDuration = 0, leaderOffsetSec = 0, fps = 18, motorHum = false, humLevel = 0.35 }) {
    if (totalDuration <= 0.02) return null;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtx) return null;

    const length = Math.max(1, Math.ceil(totalDuration * SAMPLE_RATE));
    const offline = new OfflineCtx(2, length, SAMPLE_RATE);

    let cursor = Math.max(0, leaderOffsetSec);
    for (const clip of clips) {
      const rate = clip.slowmo ? 0.25 : 1.0;
      const clipOutDur = clip.outputDuration ?? (clip.frames / Math.max(1, fps));

      if (clip.audioBlob && clip.audioBlob.size > 0) {
        try {
          const ab = await clip.audioBlob.arrayBuffer();
          const decoded = await offline.decodeAudioData(ab.slice(0));
          const src = offline.createBufferSource();
          src.buffer = decoded;
          // True 0.25× quarter-speed pitch & tempo resampling for Super 8 slow-motion
          src.playbackRate.setValueAtTime(rate, cursor);

          // Mild analog magnetic-stripe high-frequency rolloff (Super 8 mag-stripe ~7 kHz)
          const lp = offline.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(clip.slowmo ? 4200 : 7500, cursor);

          const gain = offline.createGain();
          gain.gain.setValueAtTime(0.001, cursor);
          gain.gain.linearRampToValueAtTime(0.88, cursor + 0.025);
          const endT = Math.min(totalDuration, cursor + clipOutDur);
          if (endT - cursor > 0.06) {
            gain.gain.setValueAtTime(0.88, endT - 0.025);
            gain.gain.linearRampToValueAtTime(0.001, endT);
          }

          src.connect(lp);
          lp.connect(gain);
          gain.connect(offline.destination);
          src.start(cursor);
          src.stop(endT + 0.01);
        } catch (err) {
          console.warn('[audio] clip audio decode skipped', err);
        }
      }
      cursor += clipOutDur;
    }

    if (motorHum && humLevel > 0.005) {
      const motor = buildMotorGraph(offline, {
        fps,
        level: humLevel,
        startTime: 0,
        duration: totalDuration,
      });
      motor.output.connect(offline.destination);
    }

    return offline.startRendering();
  }

  /** Encode an AudioBuffer to a standard 16-bit PCM WAV Blob (universal fallback / export). */
  audioBufferToWavBlob(buffer) {
    const numCh = buffer.numberOfChannels;
    const sr = buffer.sampleRate;
    const len = buffer.length;
    const bytesPerSample = 2;
    const blockAlign = numCh * bytesPerSample;
    const dataSize = len * blockAlign;
    const ab = new ArrayBuffer(44 + dataSize);
    const view = new DataView(ab);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numCh, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    const channels = Array.from({ length: numCh }, (_, c) => buffer.getChannelData(c));
    let pos = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < numCh; c++) {
        const s = Math.max(-1, Math.min(1, channels[c][i]));
        view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        pos += 2;
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }
}
