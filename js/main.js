/**
 * AANALOG STUDIO — Entry point
 *
 * The Studio orchestrator owns the single live render graph and drives it from one
 * requestAnimationFrame loop:
 *
 *   source upload (camera | imported image | imported video | procedural test chart)
 *     → pipeline (re)build when the structural signature changes (core, matrix chain, framing…)
 *     → temporal gate:  still = on new pixels / param change
 *                       cine  = 16/18 fps cadence clock (true frame hold between pulls)
 *                       tube  = every display frame with real dt (charge decay is time-based)
 *     → graph.execute(ctx) → graph.present(...) every display frame (loupe stays responsive)
 *
 * Every subsystem (capture, darkroom, audio, UI) hangs off the Studio instance.
 */
import { EventBus } from './core/EventBus.js';
import { Store } from './core/Store.js';
import { createInitialState, PERSISTED_PATHS } from './core/State.js';
import { Storage } from './core/Storage.js';
import { CORES } from './core/Presets.js';
import { GLContext } from './gpu/GLContext.js';
import { ProgramLibrary } from './gpu/ShaderProgram.js';
import { RenderTarget, RenderTargetPool } from './gpu/RenderTargetPool.js';
import { RenderGraph } from './gpu/RenderGraph.js';
import { registerShaders } from './shaders/index.js';
import { buildPipeline, pipelineSignature } from './cores/Pipeline.js';
import { evaluateTubeThermal } from './cores/Mechanics.js';
import { CameraManager } from './capture/CameraManager.js';
import { MediaImporter } from './capture/MediaImporter.js';
import { CaptureController } from './capture/CaptureController.js';
import { AudioEngine } from './audio/AudioEngine.js';
import { CartridgeManager } from './darkroom/CartridgeManager.js';
import { DevelopQueue } from './darkroom/DevelopQueue.js';
import { mountUI } from './ui/UI.js';

export const VERSION = '1.0.0';

const PATTERN_SIZE = [1440, 1080];
const TELEMETRY_INTERVAL = 0.25;
const MAX_FRAME_ERRORS = 12;

const $ = (selector) => document.querySelector(selector);

// ───────────────────────────── helpers ─────────────────────────────

/** Fixed-rate film transport clock: pulls a new frame every 1/fps seconds of wall time. */
class CadenceClock {
  constructor() {
    this.accumulator = 0;
    this.frame = 0;
  }

  reset() {
    this.accumulator = 0;
  }

  tick(dt, fps) {
    const period = 1 / Math.max(1, fps);
    this.accumulator += dt;
    if (this.accumulator + 1e-6 < period) return false;
    this.accumulator -= period;
    if (this.accumulator > period) this.accumulator = 0; // drop backlog after a stall
    this.frame++;
    return true;
  }

  get phase() {
    return this.accumulator;
  }
}

/** Hardware-style POST screen shown until the user powers the instrument on. */
class BootScreen {
  constructor(root) {
    this.root = root;
    this.log = root?.querySelector('[data-boot-log]') ?? null;
    this.power = root?.querySelector('[data-boot-power]') ?? null;
    this.skip = root?.querySelector('[data-boot-skip]') ?? null;
  }

  line(text, kind = '') {
    if (!this.log) return;
    const row = document.createElement('div');
    row.className = `boot-line${kind ? ` boot-line--${kind}` : ''}`;
    row.textContent = text;
    this.log.appendChild(row);
    this.log.scrollTop = this.log.scrollHeight;
  }

  ok(text) {
    this.line(`[ OK ] ${text}`, 'ok');
  }

  warn(text) {
    this.line(`[WARN] ${text}`, 'warn');
  }

  fail(text) {
    this.line(`[FAIL] ${text}`, 'fail');
  }

  ready({ onPower, onSkip }) {
    if (!this.root) {
      onPower();
      return;
    }
    if (this.power) {
      this.power.disabled = false;
      this.power.textContent = 'POWER ON';
      this.power.addEventListener(
        'click',
        async () => {
          this.power.disabled = true;
          if (this.skip) this.skip.disabled = true;
          this.power.textContent = 'CHARGING…';
          await onPower();
          this.dismiss();
        },
        { once: true }
      );
      this.power.focus({ preventScroll: true });
    }
    if (this.skip) {
      this.skip.disabled = false;
      this.skip.addEventListener(
        'click',
        async () => {
          if (this.power) this.power.disabled = true;
          this.skip.disabled = true;
          await onSkip();
          this.dismiss();
        },
        { once: true }
      );
    }
  }

  dismiss() {
    if (!this.root) return;
    this.root.classList.add('boot-screen--off');
    setTimeout(() => {
      this.root.hidden = true;
    }, 650);
  }
}

function showFatal(err) {
  console.error(err);
  const root = $('#boot-screen');
  const log = root?.querySelector('[data-boot-log]');
  if (log) {
    const row = document.createElement('div');
    row.className = 'boot-line boot-line--fail';
    row.textContent = `[FAIL] ${err?.userMessage ?? err?.message ?? err}`;
    log.appendChild(row);
  }
  const power = root?.querySelector('[data-boot-power]');
  if (power) {
    power.disabled = true;
    power.textContent = 'SYSTEM HALTED';
  }
}

// ───────────────────────────── Studio ─────────────────────────────

export class Studio {
  constructor() {
    this.version = VERSION;
    this.bus = new EventBus();
    this.store = new Store(createInitialState());
    this.storage = new Storage(this.bus);

    this.canvas = null;
    this.gpu = null;
    this.library = null;
    this.pool = null;
    this.graph = null;
    this.pipeline = null;
    this.pipelineSig = '';
    this.sourceTexture = null;
    this.patternTarget = null;

    this.source = {
      kind: 'none',
      texture: null,
      width: PATTERN_SIZE[0],
      height: PATTERN_SIZE[1],
      linear: true,
      needsSrgbDecode: false,
      flipY: false,
      mirror: false,
      serial: -1,
      dirty: false,
      media: null,
      time: 0,
    };

    this.cadence = new CadenceClock();
    this.frameIndex = 0;
    this.lastT = 0;
    this.lastState = null;
    this.lastCtx = null;
    this.forceExecute = true;
    this.aeSettleUntil = 0;
    this.raf = 0;
    this.frameErrors = 0;
    this.wasLive = false;
    this.meter = { fps: 0, ms: 0, lastPublish: 0 };
  }

  // ───────────── boot ─────────────

  async boot() {
    const boot = new BootScreen($('#boot-screen'));
    this.bootScreen = boot;
    boot.line(`KODIA v${VERSION} — READY`);

    boot.line('MOUNTING EMULSION STORE…');
    await this.storage.init();
    await this.store.hydrate(this.storage, PERSISTED_PATHS);
    this.store.attachPersistence(this.storage, PERSISTED_PATHS);
    boot.ok(`STORAGE      ${this.storage.backend.toUpperCase()}${this.storage.persisted ? ' · PERSISTENT' : ''}`);

    boot.line('WARMING GPU…');
    this.canvas = $('#gl-canvas');
    this.gpu = new GLContext(this.canvas, { bus: this.bus });
    this.#initGPU();
    const caps = this.gpu.caps;
    if (caps.hdr) boot.ok(`GPU          ${caps.hdrFormat.toUpperCase()} TARGETS · ${caps.maxTextureSize}px · ${caps.renderer}`);
    else boot.warn('GPU          NO FLOAT RENDER TARGETS — HIGHLIGHT HEADROOM LIMITED TO 8-BIT');

    boot.line('LOADING TRANSPORT & DARKROOM…');
    this.camera = new CameraManager(this.store, this.bus);
    this.importer = new MediaImporter(this);
    this.audio = new AudioEngine(this);
    this.cartridges = new CartridgeManager(this);
    this.queue = new DevelopQueue(this);
    this.capture = new CaptureController(this);
    await this.cartridges.init();
    await this.queue.init();
    boot.ok(`DARKROOM     ${this.store.get('queue.pending')} IN QUEUE · CARTRIDGE ${this.store.get('cartridge.footage')}`);
    boot.ok(`SENSOR       ${CameraManager.supported() ? 'MEDIA CAPTURE READY' : 'UNAVAILABLE — IMPORT ONLY'}`);

    this.ui = mountUI(this);
    this.#wireEvents();
    this.usePattern();
    this.#updateStorageTelemetry();
    this.store.set('app.powered', true);
    this.storage.requestPersistence().catch(() => {});
    this.raf = requestAnimationFrame(this.#frame);

    // Unlock WebAudio smoothly on the first user gesture
    const unlockOnce = () => {
      this.audio.unlock();
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });
    window.addEventListener('keydown', unlockOnce, { passive: true });

    // Instant power-on — dissolve splash cleanly after first frame renders
    requestAnimationFrame(() => boot.dismiss());
  }

  async powerOn({ camera = true } = {}) {
    this.audio.unlock();
    this.store.set('app.powered', true);
    this.storage.requestPersistence().catch(() => {});
    if (!camera) {
      this.toast('TEST CHART ACTIVE — IMPORT MEDIA OR ENABLE THE SENSOR', 'info');
      return false;
    }
    try {
      await this.camera.start({ audio: true });
      this.useCamera();
      if (this.camera.audioDenied) this.toast('MICROPHONE UNAVAILABLE — REELS WILL BE SILENT', 'warn');
      return true;
    } catch (err) {
      this.toast(err.userMessage ?? err.message, 'warn');
      this.usePattern();
      return false;
    }
  }

  #initGPU() {
    const gl = this.gpu.gl;
    this.library = new ProgramLibrary(gl);
    registerShaders(this.library);
    this.pool = new RenderTargetPool(this.gpu);
    this.graph = new RenderGraph(this.gpu, this.pool, this.library, { label: 'live' });
    this.sourceTexture = this.gpu.createTexture({ width: 1, height: 1, format: 'srgb8', filter: 'linear', renderable: false });
    this.patternTarget = new RenderTarget(this.gpu, PATTERN_SIZE[0], PATTERN_SIZE[1], this.gpu.caps.hdrFormat, 'linear');
    this.pipeline = null;
    this.pipelineSig = '';
    this.forceExecute = true;
    this.lastCtx = null;

    const errors = this.library.precompile(['testPattern', 'input', 'present', 'encode']);
    if (errors.length) {
      errors.forEach((e) => console.error(e));
      throw errors[0];
    }

    if (this.source.kind === 'pattern' || this.source.kind === 'none') {
      this.source.texture = this.patternTarget.texture;
    } else {
      this.source.texture = this.sourceTexture;
      this.source.serial = -1;
      this.source.dirty = true;
    }
  }

  #recoverGPU() {
    this.library.rebind(this.gpu.gl);
    this.pool.invalidate();
    this.#initGPU();
    this.queue.onGPURecovered?.();
    this.toast('GPU RECOVERED', 'info');
  }

  #wireEvents() {
    this.bus.on('gl:lost', () => this.toast('GPU CONTEXT LOST — RECOVERING…', 'warn'));
    this.bus.on('gl:restored', () => this.#recoverGPU());
    this.bus.on('gl:failed', (err) => showFatal(err));

    this.bus.on('camera:ended', () => {
      if (this.source.kind === 'camera') {
        this.usePattern();
        this.toast('SENSOR DISCONNECTED', 'warn');
      }
    });
    this.bus.on('camera:started', () => {
      if (this.source.kind === 'camera' || this.source.kind === 'pattern' || this.source.kind === 'none') this.useCamera();
    });
    this.bus.on('storage:changed', () => this.#updateStorageTelemetry());
    this.bus.on('camera:meter', () => {
      this.aeSettleUntil = performance.now() / 1000 + 1.1;
      this.forceExecute = true;
    });
    this.bus.on('source:changed', () => {
      this.aeSettleUntil = performance.now() / 1000 + 1.1;
      this.pool?.resetPersistent?.('aeMeter');
    });

    this.store.subscribe('camera.mirror', (mirror) => {
      if (this.source.kind === 'camera') this.source.mirror = mirror;
    });
    this.store.subscribe('app.core', () => {
      this.forceExecute = true;
      this.cadence.reset();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.capture.onHidden?.();
        this.wasLive = this.camera.active;
        if (this.wasLive) this.camera.suspend();
      } else if (this.wasLive) {
        this.wasLive = false;
        this.camera
          .resume()
          .then(() => this.useCamera())
          .catch((err) => this.toast(err.userMessage ?? err.message, 'warn'));
      }
      this.lastT = 0;
    });
    window.addEventListener('pagehide', () => this.store.flushPersistence());
  }

  // ───────────── sources ─────────────

  #setSource(props) {
    if (this.source.kind === 'video' && props.kind !== 'video') this.source.media?.pause?.();
    Object.assign(this.source, { serial: -1, dirty: false, media: null, needsSrgbDecode: false }, props);
    this.store.set('app.source', this.source.kind);
    this.forceExecute = true;
    this.cadence.reset();
    this.bus.emit('source:changed', { kind: this.source.kind });
  }

  useCamera() {
    if (!this.camera?.active) return false;
    this.#setSource({
      kind: 'camera',
      texture: this.sourceTexture,
      linear: false,
      flipY: true,
      mirror: this.store.get('camera.mirror'),
      width: this.camera.width || 1,
      height: this.camera.height || 1,
    });
    return true;
  }

  useImage(media) {
    this.#setSource({
      kind: 'image',
      texture: this.sourceTexture,
      linear: !!media.linear,
      flipY: true,
      mirror: false,
      media,
      dirty: true,
      width: media.width,
      height: media.height,
    });
    return true;
  }

  useVideo(media) {
    this.#setSource({
      kind: 'video',
      texture: this.sourceTexture,
      linear: false,
      flipY: true,
      mirror: false,
      media,
      width: media.width,
      height: media.height,
    });
    return true;
  }

  usePattern() {
    this.#setSource({
      kind: 'pattern',
      texture: this.patternTarget.texture,
      linear: true,
      flipY: false,
      mirror: false,
      width: PATTERN_SIZE[0],
      height: PATTERN_SIZE[1],
    });
    return true;
  }

  /** Upload new source pixels if available. Returns true when the source changed this frame. */
  #updateSource(t) {
    const src = this.source;
    switch (src.kind) {
      case 'camera': {
        const v = this.camera.video;
        const serial = this.camera.pollFrame();
        if (serial === src.serial || v.readyState < 2) return false;
        const dims = this.gpu.uploadSource(src.texture, v, { srgb: true });
        if (!dims) return false;
        src.serial = serial;
        src.width = dims.width;
        src.height = dims.height;
        src.needsSrgbDecode = !!dims.needsSrgbDecode;
        src.time = this.camera.frameMeta?.mediaTime ?? t;
        return true;
      }
      case 'video': {
        const media = src.media;
        if (!media?.video) return false;
        const serial = media.pollFrame();
        if (serial === src.serial || media.video.readyState < 2) return false;
        const dims = this.gpu.uploadSource(src.texture, media.video, { srgb: true });
        if (!dims) return false;
        src.serial = serial;
        src.width = dims.width;
        src.height = dims.height;
        src.needsSrgbDecode = !!dims.needsSrgbDecode;
        src.time = media.video.currentTime;
        return true;
      }
      case 'image': {
        if (!src.dirty) return false;
        const media = src.media;
        const pixels = media.raw ?? media.bitmap;
        const dims = this.gpu.uploadSource(src.texture, pixels, { srgb: !media.linear });
        src.dirty = false;
        if (!dims) return false;
        src.width = dims.width;
        src.height = dims.height;
        return true;
      }
      case 'pattern':
      case 'none': {
        this.graph.runProgram({
          program: 'testPattern',
          target: this.patternTarget,
          uniforms: { u_time: t, u_chartMode: this.store.get('app.chartMode') ? 1 : 0 },
          ctx: { time: t, dt: 0, frame: this.frameIndex },
        });
        src.texture = this.patternTarget.texture;
        src.width = this.patternTarget.width;
        src.height = this.patternTarget.height;
        src.time = t;
        return true;
      }
      default:
        return false;
    }
  }

  // ───────────── pipeline ─────────────

  #ensurePipeline(state) {
    const lite = !!(state.app.deferred && state.capture.recording);
    const portrait = this.source.height > this.source.width;
    const opts = { mode: 'live', lite, caps: this.gpu.caps, portrait };
    const sig = pipelineSignature(state, opts);
    if (sig === this.pipelineSig && this.pipeline) return false;
    this.graph.reset();
    this.pipeline = buildPipeline(this.graph, state, opts);
    this.graph.keep(this.pipeline.final, this.pipeline.raw);
    this.graph.compile();
    this.pipelineSig = sig;
    this.forceExecute = true;
    this.lastCtx = null;
    this.cadence.reset();
    this.bus.emit('pipeline:rebuilt', { signature: sig, passes: this.graph.describe() });
    return true;
  }

  #processingSize(state) {
    const src = this.source;
    const lite = state.app.deferred && state.capture.recording;
    const edge = Math.min(state.app.maxPreviewEdge * (lite ? 0.5 : 1), this.gpu.caps.maxTextureSize);
    const sw = Math.max(1, src.width);
    const sh = Math.max(1, src.height);
    const scale = Math.min(1, edge / Math.max(sw, sh));
    return [Math.max(2, Math.round(sw * scale)), Math.max(2, Math.round(sh * scale))];
  }

  #context(t, dt, state, fresh) {
    return {
      time: t,
      dt,
      frame: this.frameIndex,
      filmFrame: this.cadence.frame + (this.capture?.filmFrameOffset ?? 0),
      leaderFrame: this.capture?.leaderFrame ?? -1,
      state,
      source: this.source,
      fresh,
      mode: 'live',
      live: true,
      recording: state.capture.recording,
      caps: this.gpu.caps,
      pipeline: this.pipeline,
    };
  }

  /** Offline graph sharing this GPU device, pool and program cache (used by the Developer). */
  createOfflineGraph(label = 'offline') {
    return new RenderGraph(this.gpu, this.pool, this.library, { label });
  }

  /** Force a re-execute on the next frame (e.g. after a still-mode parameter change from UI). */
  invalidate() {
    this.forceExecute = true;
  }

  // ───────────── frame loop ─────────────

  #frame = (now) => {
    this.raf = requestAnimationFrame(this.#frame);
    if (!this.gpu || this.gpu.lost) return;
    const t = now / 1000;
    const dt = this.lastT ? Math.min(0.1, Math.max(0, t - this.lastT)) : 1 / 60;
    this.lastT = t;
    const t0 = performance.now();
    try {
      this.#step(t, dt);
      this.frameErrors = 0;
    } catch (err) {
      this.frameErrors++;
      console.error('[studio] frame failed', err);
      if (this.frameErrors === 1) this.toast(`RENDER FAULT — ${err.message.split('\n')[0]}`, 'error');
      if (this.frameErrors >= MAX_FRAME_ERRORS) {
        cancelAnimationFrame(this.raf);
        showFatal(err);
        return;
      }
    }
    this.#meter(dt, t, performance.now() - t0);
  };

  #step(t, dt) {
    this.camera.tick(dt);
    this.capture.tick(dt, t);
    this.gpu.resizeCanvasToDisplay(this.store.get('app.maxDPR'));

    const state = this.store.state;
    const fresh = this.#updateSource(t);
    this.#ensurePipeline(state);

    const [pw, ph] = this.#processingSize(state);
    if (pw !== this.graph.width || ph !== this.graph.height) {
      this.graph.setSize(pw, ph);
      this.forceExecute = true;
    }

    const temporal = this.pipeline.temporal;
    let advance = false;
    let stepDt = dt;
    if (temporal === 'cine') {
      const fps = this.pipeline.cadence ? this.pipeline.cadence(state) : state.super8.fps;
      if (this.cadence.tick(dt, fps)) {
        advance = true;
        stepDt = 1 / fps;
      } else if (!this.lastCtx) {
        advance = true;
        stepDt = 1 / fps;
      }
    } else if (temporal === 'tube') {
      advance = true;
    } else {
      const aeSettling = state.camera.autoExposure !== false && this.source.kind === 'image' && t < this.aeSettleUntil;
      advance = fresh || this.forceExecute || state !== this.lastState || aeSettling;
    }

    if (advance) {
      this.frameIndex++;
      this.graph.setExternal('source', this.source.texture, this.source.width, this.source.height);
      const ctx = this.#context(t, stepDt, state, fresh);
      this.graph.execute(ctx);
      this.lastCtx = ctx;
      this.lastState = state;
      this.forceExecute = false;
      this.bus.emit('frame:executed', ctx);
    }

    if (this.lastCtx) {
      this.graph.present(this.pipeline.present, { ...this.lastCtx, state: this.store.state, presentTime: t });
    }
  }

  #meter(dt, t, ms) {
    const m = this.meter;
    const instFps = 1 / Math.max(dt, 1e-3);
    m.fps = m.fps ? m.fps * 0.92 + instFps * 0.08 : instFps;
    m.ms = m.ms ? m.ms * 0.9 + ms * 0.1 : ms;
    if (t - m.lastPublish < TELEMETRY_INTERVAL) return;
    m.lastPublish = t;
    const pool = this.pool.stats();
    const vt = this.store.get('vidicon');
    const thermal = evaluateTubeThermal(t, vt.aging, vt.tubeHours);
    this.store.merge('telemetry', {
      fps: Math.round(m.fps),
      frameMs: Math.round(m.ms * 10) / 10,
      passes: this.graph.stats.drawn,
      targets: pool.live + pool.free + pool.persistent * 2,
      gpu: this.gpu.caps.renderer,
      hdr: this.gpu.caps.hdr,
      tubeTempC: thermal.tempC,
      tubeWear: thermal.wear,
    });
  }

  async #updateStorageTelemetry() {
    const est = await this.storage.estimate();
    this.store.merge('telemetry', { storage: est.backend, usage: est.usage, quota: est.quota });
  }

  // ───────────── high-level actions (UI entry points) ─────────────

  setCore(core) {
    if (!CORES[core]) return false;
    if (this.store.get('capture.recording')) {
      this.toast('STOP RECORDING BEFORE SWITCHING CORES', 'warn');
      return false;
    }
    this.store.set('app.core', core);
    return true;
  }

  shutter() {
    return this.capture.shutter();
  }

  toggleView() {
    const next = this.store.get('app.view') === 'negative' ? 'positive' : 'negative';
    this.store.set('app.view', next);
    return next;
  }

  setMode(mode) {
    this.store.set('app.mode', mode === 'lighttable' ? 'lighttable' : 'capture');
  }

  toast(message, level = 'info') {
    this.bus.emit('toast', { message, level });
  }
}

// ───────────────────────────── bootstrap ─────────────────────────────

const studio = new Studio();
window.kodia = studio;
studio.boot().catch(showFatal);

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('[sw] registration failed', err));
  });
}
