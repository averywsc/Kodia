/**
 * AANALOG STUDIO — CameraManager
 * Hardware sensor abstraction over MediaStream / Image Capture.
 *
 *  - Highest-resolution 4:3 stream negotiation with graceful constraint relaxation
 *  - Frame-accurate new-frame detection (requestVideoFrameCallback, currentTime fallback)
 *  - Tap-to-focus / tap-to-meter (pointsOfInterest), independent AF / AE locks
 *    (hardware when the track supports manual modes, otherwise software-held by the pipeline)
 *  - EV compensation split between hardware exposureCompensation and a software remainder
 *  - Backlight Compensation (+1.5 EV) with highlight-knee protection flag for the input shader
 *  - Smooth T/W zoom rocker glide: velocity-smoothed log-zoom, hardware zoom where available,
 *    digital zoom filling the gap while hardware applyConstraints() latency catches up
 *  - Torch, manual ISO / shutter, high-frame-rate negotiation, full-resolution still capture
 *
 * Coordinates: focus/meter points are sensor-normalised, top-left origin (0…1).
 */
import { EXPOSURE } from '../core/Presets.js';

const PREVIEW_FPS = 30;
const DIGITAL_HEADROOM = 2; // extra digital zoom beyond the hardware tele end
const DIGITAL_ONLY_MAX = 8; // full 1x -> 2x -> 4x -> 8x telephoto range on every sensor/source
const ZOOM_RATE = 1.1; // ln(zoom) per second at full rocker deflection
const REFOCUS_MS = 2500;
const SHUTTER_UNITS_PER_SECOND = 10000; // MediaTrack exposureTime is in 100 µs units

function classifyLensLabel(label = '') {
  const s = String(label).toLowerCase();
  const isFront = /\b(front|user|facetime|selfie|truedepth)\b/.test(s);
  const isBack = !isFront && /\b(back|rear|environment|world|triple|dual|telephoto|ultra|wide)\b/.test(s);
  const isUnified = /\b(triple|dual\s*wide|dual\s*camera|multi|logical)\b/.test(s);
  const isUltraWide = !isUnified && /\b(ultra[\s-]*wide|0\.5x?|uw\b|macro)\b/.test(s);
  const isTelephoto = !isUnified && /\b(telephoto|tele\b|periscope|3x|4x|5x|zoom\s*lens)\b/.test(s);
  const isMainWide = !isFront && !isUltraWide && !isTelephoto && (isUnified || isBack || /\b(wide|main|camera2?\s*0)\b/.test(s));
  let teleFactor = 4;
  const m = s.match(/\b([2-8])(?:\.\d+)?x\b/);
  if (m) teleFactor = Number(m[1]);
  else if (/periscope/.test(s)) teleFactor = 5;
  return { isFront, isBack, isUnified, isUltraWide, isTelephoto, isMainWide, teleFactor };
}

const ERROR_MESSAGES = {
  NotAllowedError: 'CAMERA ACCESS DENIED — grant permission in the browser.',
  PermissionDeniedError: 'CAMERA ACCESS DENIED — grant permission in the browser.',
  SecurityError: 'CAMERA BLOCKED — serve over HTTPS or localhost.',
  NotFoundError: 'NO CAMERA SENSOR FOUND.',
  DevicesNotFoundError: 'NO CAMERA SENSOR FOUND.',
  NotReadableError: 'CAMERA BUSY — another application holds the sensor.',
  TrackStartError: 'CAMERA BUSY — another application holds the sensor.',
  OverconstrainedError: 'REQUESTED SENSOR MODE UNAVAILABLE.',
  AbortError: 'CAMERA START ABORTED.',
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class CameraManager {
  #rvfcHandle = 0;
  #rvfcMode = false;
  #lastTime = -1;
  #slots = new Map();
  #refocusTimer = 0;
  #resumeState = null;
  #photoCaps = null;
  #baseConstraints = {};
  #zoom = {
    current: 1,
    target: null,
    velocity: 0,
    dir: 0,
    min: 1,
    max: DIGITAL_ONLY_MAX,
    hasHw: false,
    hwMin: 1,
    hwMax: 1,
    hwBase: 1, // hardware zoom value that corresponds to optical 1.0x on the active sensor
    hwActual: 1,
    lensBaseZoom: 1, // physical lens magnification relative to main 1x wide (0.5, 1, or 3..5)
  };
  #rearLenses = {
    unified: null,
    wide: null,
    ultrawide: null,
    telephoto: null,
    teleFactor: 4,
    all: [],
  };
  #switchingLens = false;

  constructor(store, bus) {
    this.store = store;
    this.bus = bus;
    this.stream = null;
    this.videoTrack = null;
    this.audioTrack = null;
    this.imageCapture = null;
    this.caps = {};
    this.settings = {};
    this.supportedConstraints = navigator.mediaDevices?.getSupportedConstraints?.() ?? {};
    this.frameSerial = 0;
    this.frameMeta = null;
    this.audioDenied = false;

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.setAttribute('aria-hidden', 'true');
    // Must stay in the DOM and "rendered" or WebKit stops decoding; keep it invisible instead.
    Object.assign(video.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '2px',
      height: '2px',
      opacity: '0',
      pointerEvents: 'none',
      zIndex: '-1',
    });
    document.body.appendChild(video);
    this.video = video;
  }

  static supported() {
    return !!navigator.mediaDevices?.getUserMedia;
  }

  get active() {
    return !!(this.videoTrack && this.videoTrack.readyState === 'live');
  }

  get width() {
    return this.video.videoWidth;
  }

  get height() {
    return this.video.videoHeight;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'videoinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `CAMERA ${i + 1}`, groupId: d.groupId }));
  }

  async #discoverRearLenses() {
    const devices = await this.listDevices().catch(() => []);
    const rear = { unified: null, wide: null, ultrawide: null, telephoto: null, teleFactor: 4, all: devices };
    for (const d of devices) {
      const info = classifyLensLabel(d.label);
      if (info.isFront) continue;
      if (info.isUnified && !rear.unified) rear.unified = d;
      if (info.isUltraWide && !rear.ultrawide) rear.ultrawide = d;
      if (info.isTelephoto && !rear.telephoto) {
        rear.telephoto = d;
        rear.teleFactor = info.teleFactor;
      }
      if (info.isMainWide && !info.isUnified && !rear.wide) rear.wide = d;
    }
    this.#rearLenses = rear;
    this.store.set('camera.devices', devices);
    return rear;
  }

  async start({ audio = true, fps = null, deviceId, facing, initialZoom = 1, lensBaseZoom = null, _skipAutoWide = false } = {}) {
    if (!CameraManager.supported()) {
      throw this.#fail(new Error('getUserMedia unsupported'), 'MEDIA CAPTURE UNSUPPORTED IN THIS BROWSER.');
    }
    const cam = this.store.get('camera');
    const wantFacing = facing ?? cam.facing;
    const wantDevice = deviceId === undefined ? cam.deviceId : deviceId;
    const wantFps = fps ?? (cam.highFps ? Math.max(60, cam.maxFps) : PREVIEW_FPS);

    this.store.set('camera.status', 'starting');
    this.stop({ keepStatus: true });

    this.#baseConstraints = {
      width: { ideal: 1920 },
      height: { ideal: 1440 },
      frameRate: { ideal: wantFps },
    };
    const video = {
      ...this.#baseConstraints,
      ...(wantDevice ? { deviceId: { exact: wantDevice } } : { facingMode: { ideal: wantFacing } }),
    };
    const audioConstraints = audio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false;

    const attempts = [{ video, audio: audioConstraints }];
    if (audioConstraints) attempts.push({ video, audio: false });
    attempts.push({ video: { facingMode: { ideal: wantFacing }, frameRate: { ideal: PREVIEW_FPS } }, audio: false });
    attempts.push({ video: true, audio: false });

    let stream = null;
    let firstError = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (audioConstraints && constraints.audio === false) this.audioDenied = true;
        break;
      } catch (err) {
        firstError ??= err;
        const denied = err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || err.name === 'SecurityError';
        if (denied && constraints.audio === false) break;
      }
    }
    if (!stream) throw this.#fail(firstError ?? new Error('Camera unavailable'));

    this.stream = stream;
    this.videoTrack = stream.getVideoTracks()[0] ?? null;
    this.audioTrack = stream.getAudioTracks()[0] ?? null;
    if (!this.videoTrack) {
      stream.getTracks().forEach((t) => t.stop());
      throw this.#fail(new Error('No video track'), 'NO CAMERA SENSOR FOUND.');
    }

    // Discover physical multi-lens rear cameras and guarantee we boot onto the 1x Main / Unified lens
    const rear = await this.#discoverRearLenses();
    if (!_skipAutoWide && !wantDevice && wantFacing !== 'user') {
      const curSettings = this.videoTrack.getSettings?.() ?? {};
      const curId = curSettings.deviceId;
      const curInfo = classifyLensLabel(this.videoTrack.label);
      const preferred = rear.unified || rear.wide;
      if (preferred && preferred.deviceId && preferred.deviceId !== curId && (curInfo.isUltraWide || curInfo.isTelephoto || (rear.unified && !curInfo.isUnified))) {
        return this.start({
          audio: !!this.audioTrack || (audio && !this.audioDenied),
          fps,
          deviceId: preferred.deviceId,
          facing: wantFacing,
          initialZoom,
          lensBaseZoom: 1,
          _skipAutoWide: true,
        });
      }
    }

    this.videoTrack.addEventListener('ended', this.#onTrackEnded);

    this.video.srcObject = stream;
    try {
      await this.video.play();
    } catch (err) {
      console.warn('[camera] video.play() rejected; waiting for data', err);
    }
    await this.#waitForVideo();

    this.#readCapabilities(lensBaseZoom);
    this.#initImageCapture();
    this.#armFrameCallback();

    const zm = this.#zoom;
    zm.current = clamp(initialZoom ?? 1, zm.min, zm.max);
    zm.target = null;
    zm.velocity = 0;
    zm.dir = 0;
    if (zm.hasHw) {
      // Snap strictly to true 1.0x optical wide (never 0.5x hwMin!)
      const hwStart = clamp((zm.current / zm.lensBaseZoom) * zm.hwBase, zm.hwMin, zm.hwMax);
      await this.#coalesce('zoom', { zoom: hwStart });
      zm.hwActual = this.settings.zoom ?? hwStart;
    } else {
      zm.hwActual = 1;
    }
    this.#publishZoom();

    this.store.merge('camera', {
      torch: false,
      focusLock: false,
      exposureLock: false,
      afLockMode: 'none',
      aeLockMode: 'none',
      meterSpot: false,
      meterPoint: { x: 0.5, y: 0.5 },
    });
    await this.#syncExposureComp();

    this.bus.emit('camera:started', this.describe());
    return this.describe();
  }

  stop({ keepStatus = false } = {}) {
    this.#cancelFrameCallback();
    clearTimeout(this.#refocusTimer);
    if (this.videoTrack) this.videoTrack.removeEventListener('ended', this.#onTrackEnded);
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.videoTrack = null;
    this.audioTrack = null;
    this.imageCapture = null;
    this.#photoCaps = null;
    this.#slots.clear();
    this.video.srcObject = null;
    if (!keepStatus) {
      this.#zoom.hasHw = false;
      this.#zoom.min = 1;
      this.#zoom.max = DIGITAL_ONLY_MAX;
      this.#zoom.hwBase = 1;
      this.#zoom.lensBaseZoom = 1;
      this.#zoom.current = clamp(this.#zoom.current, 1, DIGITAL_ONLY_MAX);
    }
    this.store.merge('camera', {
      active: false,
      torch: false,
      ...(keepStatus
        ? {}
        : {
            status: 'off',
            hasUltraWide: false,
            hasTelephoto: false,
            activeLensRole: 'wide',
            lensBaseZoom: 1,
            zoomMin: 1,
            zoomMax: DIGITAL_ONLY_MAX,
          }),
    });
  }

  suspend() {
    if (!this.active) return;
    this.#resumeState = { audio: !!this.audioTrack };
    this.stop({ keepStatus: true });
    this.store.set('camera.status', 'suspended');
    this.bus.emit('camera:suspended');
  }

  async resume() {
    if (!this.#resumeState) return null;
    const { audio } = this.#resumeState;
    this.#resumeState = null;
    return this.start({ audio });
  }

  async switchFacing() {
    const next = this.store.get('camera.facing') === 'user' ? 'environment' : 'user';
    this.store.batch(() => {
      this.store.set('camera.facing', next);
      this.store.set('camera.deviceId', null);
    });
    return this.start({ audio: !!this.audioTrack || !this.audioDenied, facing: next, deviceId: null });
  }

  async selectDevice(deviceId) {
    this.store.set('camera.deviceId', deviceId);
    return this.start({ audio: !!this.audioTrack || !this.audioDenied, deviceId });
  }

  describe() {
    const cam = this.store.get('camera');
    return {
      label: cam.label,
      width: cam.width,
      height: cam.height,
      fps: cam.fps,
      audio: cam.audio,
      facing: cam.facing,
      mirror: cam.mirror,
      caps: cam.caps,
    };
  }

  #onTrackEnded = () => {
    this.store.merge('camera', { active: false, status: 'off' });
    this.bus.emit('camera:ended');
  };

  #fail(err, message = null) {
    const userMessage = message ?? ERROR_MESSAGES[err?.name] ?? `CAMERA ERROR — ${err?.message ?? 'unknown'}`;
    this.store.merge('camera', { active: false, status: 'error', error: userMessage });
    const wrapped = err instanceof Error ? err : new Error(String(err));
    wrapped.userMessage = userMessage;
    this.bus.emit('camera:error', { message: userMessage, error: wrapped });
    return wrapped;
  }

  #waitForVideo(timeout = 8000) {
    const v = this.video;
    if (v.readyState >= 2 && v.videoWidth > 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(this.#fail(new Error('Video start timeout'), 'SENSOR DID NOT DELIVER FRAMES.'));
      }, timeout);
      const done = () => {
        if (v.videoWidth > 0) {
          cleanup();
          resolve();
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        v.removeEventListener('loadeddata', done);
        v.removeEventListener('resize', done);
        v.removeEventListener('playing', done);
      };
      v.addEventListener('loadeddata', done);
      v.addEventListener('resize', done);
      v.addEventListener('playing', done);
    });
  }

  #readCapabilities(explicitBaseZoom = null) {
    const track = this.videoTrack;
    const caps = track.getCapabilities?.() ?? {};
    const settings = track.getSettings?.() ?? {};
    this.caps = caps;
    this.settings = settings;

    const info = classifyLensLabel(track.label);
    const zm = this.#zoom;
    zm.hasHw = !!caps.zoom && caps.zoom.max > caps.zoom.min;
    zm.hwMin = zm.hasHw ? caps.zoom.min : 1;
    zm.hwMax = zm.hasHw ? caps.zoom.max : 1;
    // Phones expose 0.5..10 or 1..10 (hwBase = 1); some UVC webcams expose 100..500 (hwBase = hwMin)
    zm.hwBase = zm.hasHw ? (zm.hwMin > 2 ? zm.hwMin : 1) : 1;
    zm.lensBaseZoom =
      explicitBaseZoom != null
        ? explicitBaseZoom
        : info.isUltraWide
          ? 0.5
          : info.isTelephoto
            ? info.teleFactor
            : 1;

    const facing = settings.facingMode || this.store.get('camera.facing');
    const isRear = facing !== 'user';
    const hwUltraWide = zm.hasHw && zm.hwMin / zm.hwBase < 0.85;
    const hasUltraWide = isRear && (hwUltraWide || !!this.#rearLenses.ultrawide);
    const hasTelephoto = isRear && ((zm.hasHw && (zm.hwMax / zm.hwBase) * zm.lensBaseZoom >= 2.5) || !!this.#rearLenses.telephoto);
    const activeLensRole = info.isUltraWide ? 'ultrawide' : info.isTelephoto ? 'telephoto' : 'wide';

    zm.min = hasUltraWide ? 0.5 : zm.hasHw ? Math.min(1, Math.max(0.5, (zm.hwMin / zm.hwBase) * zm.lensBaseZoom)) : 1;
    zm.max = Math.max(
      DIGITAL_ONLY_MAX,
      zm.hasHw ? (zm.hwMax / zm.hwBase) * zm.lensBaseZoom * DIGITAL_HEADROOM : DIGITAL_ONLY_MAX
    );

    const maxFps = caps.frameRate?.max ?? settings.frameRate ?? PREVIEW_FPS;
    const summary = {
      zoom: zm.hasHw,
      torch: !!caps.torch,
      focusModes: caps.focusMode ?? [],
      exposureModes: caps.exposureMode ?? [],
      exposureCompensation: caps.exposureCompensation ?? null,
      iso: caps.iso ?? null,
      exposureTime: caps.exposureTime ?? null,
      focusDistance: caps.focusDistance ?? null,
      pointsOfInterest: !!this.supportedConstraints.pointsOfInterest,
      whiteBalanceModes: caps.whiteBalanceMode ?? [],
      frameRate: caps.frameRate ?? null,
      imageCapture: typeof ImageCapture !== 'undefined',
    };

    this.store.merge('camera', {
      active: true,
      status: 'live',
      error: null,
      activeDeviceId: settings.deviceId ?? null,
      label: track.label || 'CAMERA',
      width: settings.width ?? this.video.videoWidth,
      height: settings.height ?? this.video.videoHeight,
      fps: Math.round(settings.frameRate ?? PREVIEW_FPS),
      audio: !!this.audioTrack,
      mirror: facing === 'user',
      torchSupported: !!caps.torch,
      zoomMin: zm.min,
      zoomMax: zm.max,
      hasUltraWide,
      hasTelephoto,
      activeLensRole,
      lensBaseZoom: zm.lensBaseZoom,
      maxFps: Math.round(maxFps),
      supportsHighFps: maxFps >= 60,
      isoRange: caps.iso ? [caps.iso.min, caps.iso.max] : null,
      shutterRange: caps.exposureTime
        ? [caps.exposureTime.min / SHUTTER_UNITS_PER_SECOND, caps.exposureTime.max / SHUTTER_UNITS_PER_SECOND]
        : null,
      caps: summary,
    });
  }

  #initImageCapture() {
    this.imageCapture = null;
    this.#photoCaps = null;
    if (typeof ImageCapture === 'undefined' || !this.videoTrack) return;
    try {
      this.imageCapture = new ImageCapture(this.videoTrack);
    } catch (err) {
      console.warn('[camera] ImageCapture unavailable', err);
    }
  }

  // ───────────────────────────── frames ─────────────────────────────

  #armFrameCallback() {
    this.#cancelFrameCallback();
    const v = this.video;
    if (typeof v.requestVideoFrameCallback === 'function') {
      const tick = (now, meta) => {
        this.frameSerial++;
        this.frameMeta = meta;
        this.#rvfcHandle = v.requestVideoFrameCallback(tick);
      };
      this.#rvfcHandle = v.requestVideoFrameCallback(tick);
      this.#rvfcMode = true;
    } else {
      this.#rvfcMode = false;
    }
  }

  #cancelFrameCallback() {
    if (this.#rvfcMode && this.#rvfcHandle && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.#rvfcHandle);
    }
    this.#rvfcHandle = 0;
  }

  /** Returns a serial that increments whenever the sensor delivers a new frame. */
  pollFrame() {
    if (!this.#rvfcMode && this.video.readyState >= 2) {
      const t = this.video.currentTime;
      if (t !== this.#lastTime) {
        this.#lastTime = t;
        this.frameSerial++;
        this.frameMeta = { mediaTime: t, width: this.video.videoWidth, height: this.video.videoHeight };
      }
    }
    return this.frameSerial;
  }

  // ───────────────────────────── constraints plumbing ─────────────────────────────

  async #apply(constraints) {
    if (!this.videoTrack) return false;
    try {
      await this.videoTrack.applyConstraints({ ...this.#baseConstraints, advanced: [constraints] });
      this.settings = this.videoTrack.getSettings?.() ?? this.settings;
      return true;
    } catch (err) {
      console.warn('[camera] applyConstraints rejected', constraints, err);
      return false;
    }
  }

  /** Latest-wins coalescing per key: at most one in-flight applyConstraints per control. */
  #coalesce(key, constraints) {
    let slot = this.#slots.get(key);
    if (!slot) {
      slot = { inflight: null, next: null };
      this.#slots.set(key, slot);
    }
    if (slot.inflight) {
      slot.next = constraints;
      return slot.inflight;
    }
    const run = async (c) => {
      let ok = await this.#apply(c);
      while (slot.next) {
        const n = slot.next;
        slot.next = null;
        ok = await this.#apply(n);
      }
      return ok;
    };
    slot.inflight = run(constraints).finally(() => {
      slot.inflight = null;
    });
    return slot.inflight;
  }

  // ───────────────────────────── zoom ─────────────────────────────

  /** Rocker: -1 = wide, +1 = tele, 0 = release (glide decelerates smoothly). */
  zoomRocker(direction) {
    this.#zoom.dir = Math.sign(direction);
    if (this.#zoom.dir !== 0) this.#zoom.target = null;
  }

  setZoom(z, { glide = true } = {}) {
    const zm = this.#zoom;
    const value = clamp(z, zm.min, zm.max);
    if (glide) {
      zm.target = value;
    } else {
      zm.current = value;
      zm.target = null;
      zm.velocity = 0;
      this.#commitZoom();
    }
  }

  /**
   * Switch to a standard optical/telephoto lens factor (e.g. 0.5x, 1x, 2x, 4x, 8x).
   * Uses continuous hardware optical zoom on unified multi-lens cameras (iPhone Triple / Android
   * logical camera), seamlessly switches physical rear sensors when lenses are exposed separately,
   * and extends smoothly with linear GPU digital zoom up to 8x+ everywhere.
   */
  async setLens(factor) {
    const zm = this.#zoom;
    const target = clamp(Number(factor) || 1, zm.min, zm.max);
    const cam = this.store.get('camera');
    const isRear = this.active && cam.facing !== 'user' && !this.store.get('capture.recording');

    if (isRear && !this.#switchingLens) {
      const curInfo = classifyLensLabel(this.videoTrack?.label);
      const curId = cam.activeDeviceId;
      const rear = this.#rearLenses;
      const hwCanCover =
        zm.hasHw &&
        (target / zm.lensBaseZoom) * zm.hwBase >= zm.hwMin - 0.02 &&
        (target / zm.lensBaseZoom) * zm.hwBase <= zm.hwMax + 0.02;

      if (!curInfo.isUnified && !hwCanCover) {
        let nextDevice = null;
        let nextBase = 1;
        if (target < 0.85 && rear.ultrawide && rear.ultrawide.deviceId !== curId) {
          nextDevice = rear.ultrawide;
          nextBase = 0.5;
        } else if (target >= 3.5 && rear.telephoto && rear.telephoto.deviceId !== curId) {
          nextDevice = rear.telephoto;
          nextBase = rear.teleFactor;
        } else if (target >= 0.85 && target < 3.5 && (curInfo.isUltraWide || curInfo.isTelephoto)) {
          const main = rear.unified || rear.wide;
          if (main && main.deviceId !== curId) {
            nextDevice = main;
            nextBase = 1;
          }
        }
        if (nextDevice) {
          this.#switchingLens = true;
          try {
            await this.start({
              audio: !!this.audioTrack || !this.audioDenied,
              deviceId: nextDevice.deviceId,
              facing: 'environment',
              initialZoom: target,
              lensBaseZoom: nextBase,
              _skipAutoWide: true,
            });
            return target;
          } catch (err) {
            console.warn('[camera] physical lens switch failed; falling back to smooth zoom', err);
          } finally {
            this.#switchingLens = false;
          }
        }
      }
    }

    this.setZoom(target, { glide: true });
    return target;
  }

  /** Advance zoom glide; called once per display frame by the Studio loop. */
  tick(dt) {
    const zm = this.#zoom;
    if (!this.active && zm.dir === 0 && zm.target == null) return;
    let desired = 0;
    if (zm.dir !== 0) {
      desired = zm.dir * ZOOM_RATE;
    } else if (zm.target != null) {
      const err = Math.log(zm.target / zm.current);
      if (Math.abs(err) < 1e-3) {
        zm.current = zm.target;
        zm.target = null;
        zm.velocity = 0;
        this.#commitZoom();
        return;
      }
      desired = clamp(err * 8, -ZOOM_RATE * 3.5, ZOOM_RATE * 3.5);
    }
    const k = 1 - Math.exp(-dt * 14);
    zm.velocity += (desired - zm.velocity) * k;
    if (Math.abs(zm.velocity) < 1e-4 && desired === 0) {
      zm.velocity = 0;
      return;
    }
    const next = clamp(zm.current * Math.exp(zm.velocity * dt), zm.min, zm.max);
    if (next === zm.current) {
      zm.velocity = 0;
      return;
    }
    zm.current = next;
    this.#commitZoom();
  }

  #commitZoom() {
    const zm = this.#zoom;
    if (zm.hasHw && this.active) {
      const hwWanted = clamp((zm.current / zm.lensBaseZoom) * zm.hwBase, zm.hwMin, zm.hwMax);
      if (Math.abs(hwWanted - zm.hwActual) > 1e-3) {
        this.#coalesce('zoom', { zoom: hwWanted }).then((ok) => {
          if (ok) zm.hwActual = this.settings.zoom ?? hwWanted;
          this.#publishZoom();
        });
      }
    }
    this.#publishZoom();
  }

  #publishZoom() {
    const zm = this.#zoom;
    const hwEffective = zm.hasHw ? (zm.hwActual / zm.hwBase) * zm.lensBaseZoom : zm.lensBaseZoom;
    const digital = Math.max(1, zm.current / Math.max(hwEffective, 0.25));
    this.store.batch(() => {
      this.store.set('camera.zoom', zm.current);
      this.store.set('camera.digitalZoom', digital);
    });
  }

  // ───────────────────────────── focus & metering ─────────────────────────────

  async focusAt(x, y) {
    const point = { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
    this.store.set('camera.focusPoint', point);
    let hardware = false;
    if (this.active) {
      const modes = this.caps.focusMode ?? [];
      const c = {};
      if (this.supportedConstraints.pointsOfInterest) c.pointsOfInterest = [point];
      if (!this.store.get('camera.focusLock')) {
        if (modes.includes('single-shot')) c.focusMode = 'single-shot';
        else if (modes.includes('continuous')) c.focusMode = 'continuous';
      }
      if (Object.keys(c).length) hardware = await this.#coalesce('focus', c);
      if (hardware && c.focusMode === 'single-shot' && modes.includes('continuous')) {
        clearTimeout(this.#refocusTimer);
        this.#refocusTimer = setTimeout(() => {
          if (!this.store.get('camera.focusLock')) this.#coalesce('focus', { focusMode: 'continuous' });
        }, REFOCUS_MS);
      }
    }
    this.bus.emit('camera:focus', { ...point, hardware });
    return hardware;
  }

  async meterAt(x, y) {
    const point = { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
    this.store.merge('camera', { meterPoint: point, meterSpot: true });
    let hardware = false;
    if (this.active && !this.store.get('camera.exposureLock')) {
      const c = {};
      if (this.supportedConstraints.pointsOfInterest) c.pointsOfInterest = [point];
      if ((this.caps.exposureMode ?? []).includes('continuous')) c.exposureMode = 'continuous';
      if (Object.keys(c).length) hardware = await this.#coalesce('exposure', c);
    }
    this.bus.emit('camera:meter', { ...point, hardware });
    return hardware;
  }

  async setFocusLock(locked) {
    let mode = locked ? 'software' : 'none';
    if (this.active) {
      const modes = this.caps.focusMode ?? [];
      if (locked) {
        clearTimeout(this.#refocusTimer);
        this.settings = this.videoTrack.getSettings?.() ?? this.settings;
        if (modes.includes('manual') && typeof this.settings.focusDistance === 'number') {
          if (await this.#coalesce('focus', { focusMode: 'manual', focusDistance: this.settings.focusDistance })) mode = 'hardware';
        } else if (modes.includes('single-shot')) {
          if (await this.#coalesce('focus', { focusMode: 'single-shot' })) mode = 'hardware';
        }
      } else if (modes.includes('continuous')) {
        await this.#coalesce('focus', { focusMode: 'continuous' });
      }
    }
    this.store.merge('camera', { focusLock: !!locked, afLockMode: mode });
    this.bus.emit('camera:lock', { kind: 'focus', locked: !!locked, mode });
    return mode;
  }

  async setExposureLock(locked) {
    let mode = locked ? 'software' : 'none';
    if (this.active) {
      const modes = this.caps.exposureMode ?? [];
      if (locked) {
        this.settings = this.videoTrack.getSettings?.() ?? this.settings;
        if (modes.includes('manual')) {
          const c = { exposureMode: 'manual' };
          if (typeof this.settings.exposureTime === 'number') c.exposureTime = this.settings.exposureTime;
          if (typeof this.settings.iso === 'number' && this.caps.iso) c.iso = this.settings.iso;
          if (await this.#coalesce('exposure', c)) mode = 'hardware';
        }
      } else if (modes.includes('continuous') && !this.store.get('camera.manual.enabled')) {
        await this.#coalesce('exposure', { exposureMode: 'continuous' });
      }
    }
    // 'software' → the input pass freezes its metered reference and counter-gains scene changes.
    this.store.merge('camera', {
      exposureLock: !!locked,
      aeLockMode: mode,
      ...(!locked ? { meterSpot: false, meterPoint: { x: 0.5, y: 0.5 } } : {}),
    });
    await this.#syncExposureComp();
    this.bus.emit('camera:lock', { kind: 'exposure', locked: !!locked, mode });
    return mode;
  }

  async setLocks(locked) {
    const [af, ae] = await Promise.all([this.setFocusLock(locked), this.setExposureLock(locked)]);
    return { af, ae };
  }

  // ───────────────────────────── exposure ─────────────────────────────

  async setEV(ev) {
    const [lo, hi] = EXPOSURE.evRange;
    this.store.set('camera.ev', clamp(ev, lo, hi));
    return this.#syncExposureComp();
  }

  async nudgeEV(delta) {
    return this.setEV(this.store.get('camera.ev') + delta);
  }

  async setBLC(on) {
    this.store.set('camera.blc', !!on);
    return this.#syncExposureComp();
  }

  /**
   * Split requested exposure (EV + BLC + software-manual offset) between the sensor's
   * exposureCompensation and a software gain applied by the input shader.
   */
  async #syncExposureComp() {
    const cam = this.store.get('camera');
    const blcEV = cam.blc ? EXPOSURE.blcEV : 0;
    const manualEV = cam.manual.enabled && cam.manual.mode === 'software' ? cam.manual.ev : 0;
    const want = cam.ev + blcEV;
    const comp = this.caps.exposureCompensation;
    const hwAllowed = this.active && comp && comp.max > comp.min && cam.aeLockMode !== 'hardware' && !(cam.manual.enabled && cam.manual.mode === 'hardware');

    let hwApplied = 0;
    if (hwAllowed) {
      const step = comp.step > 0 ? comp.step : 1 / 3;
      const target = clamp(Math.round(want / step) * step, comp.min, comp.max);
      const ok = await this.#coalesce('comp', { exposureCompensation: target });
      hwApplied = ok ? target : 0;
    }

    const softwareEV = want - hwApplied + manualEV;
    this.store.merge('camera', {
      softwareEV,
      blcMode: cam.blc ? (hwApplied >= EXPOSURE.blcEV - 1e-3 ? 'hardware' : 'software') : 'software',
    });
    return softwareEV;
  }

  /**
   * Manual ISO / shutter (seconds). Uses the sensor's manual exposure mode when available;
   * otherwise emulated as an EV offset relative to the current auto exposure.
   */
  async setManualExposure({ iso = null, shutter = null } = {}) {
    const modes = this.caps.exposureMode ?? [];
    this.settings = this.videoTrack?.getSettings?.() ?? this.settings;
    let mode = 'software';
    if (this.active && modes.includes('manual')) {
      const c = { exposureMode: 'manual' };
      if (iso != null && this.caps.iso) c.iso = clamp(iso, this.caps.iso.min, this.caps.iso.max);
      if (shutter != null && this.caps.exposureTime) {
        c.exposureTime = clamp(shutter * SHUTTER_UNITS_PER_SECOND, this.caps.exposureTime.min, this.caps.exposureTime.max);
      }
      if (await this.#coalesce('exposure', c)) mode = 'hardware';
    }
    let ev = 0;
    if (mode === 'software') {
      const refIso = typeof this.settings.iso === 'number' ? this.settings.iso : 100;
      const refShutter = typeof this.settings.exposureTime === 'number' ? this.settings.exposureTime / SHUTTER_UNITS_PER_SECOND : 1 / 50;
      if (iso != null) ev += Math.log2(iso / refIso);
      if (shutter != null) ev += Math.log2(shutter / refShutter);
      ev = clamp(ev, -4, 4);
    }
    this.store.set('camera.manual', { enabled: true, iso, shutter, mode, ev });
    return this.#syncExposureComp();
  }

  async clearManualExposure() {
    if (this.active && (this.caps.exposureMode ?? []).includes('continuous') && !this.store.get('camera.exposureLock')) {
      await this.#coalesce('exposure', { exposureMode: 'continuous' });
    }
    this.store.set('camera.manual', { enabled: false, iso: null, shutter: null, mode: 'none', ev: 0 });
    return this.#syncExposureComp();
  }

  // ───────────────────────────── torch & frame rate ─────────────────────────────

  async setTorch(on) {
    if (!this.active || !this.caps.torch) {
      this.store.set('camera.torch', false);
      if (on) this.bus.emit('toast', { message: 'TORCH UNAVAILABLE ON THIS SENSOR', level: 'warn' });
      return false;
    }
    const ok = await this.#coalesce('torch', { torch: !!on });
    this.store.set('camera.torch', ok ? !!on : false);
    return ok;
  }

  /**
   * Request a sensor frame rate (e.g. 120/240 for Super 8 slow motion). Returns the rate the
   * device actually delivers; callers conform cadence to the measured value.
   */
  async setFrameRate(fps) {
    if (!this.active) return 0;
    const max = this.caps.frameRate?.max ?? fps;
    const target = Math.min(fps, max);
    this.#baseConstraints = { ...this.#baseConstraints, frameRate: { ideal: target } };
    try {
      await this.videoTrack.applyConstraints({ ...this.#baseConstraints });
    } catch (err) {
      console.warn('[camera] frame-rate change rejected', err);
    }
    this.settings = this.videoTrack.getSettings?.() ?? this.settings;
    const actual = Math.round(this.settings.frameRate ?? target);
    this.store.merge('camera', { fps: actual, highFps: target > PREVIEW_FPS });
    this.bus.emit('camera:fps', { requested: fps, actual });
    return actual;
  }

  // ───────────────────────────── stills ─────────────────────────────

  /**
   * Capture a still at the highest resolution the platform exposes.
   * Returns { blob|null, bitmap, width, height, source, meta }. The bitmap is top-down sRGB.
   */
  async takePhoto({ preferFullResolution = true } = {}) {
    if (!this.active) throw new Error('Camera inactive');
    const cam = this.store.get('camera');
    const meta = {
      at: Date.now(),
      label: cam.label,
      settings: { ...(this.videoTrack.getSettings?.() ?? {}) },
      mirror: cam.mirror,
      digitalZoom: cam.digitalZoom,
      ev: cam.ev,
      softwareEV: cam.softwareEV,
      blc: cam.blc,
      torch: cam.torch,
    };

    if (preferFullResolution && this.imageCapture) {
      try {
        this.#photoCaps ??= await this.imageCapture.getPhotoCapabilities();
        const pc = this.#photoCaps;
        const options = {};
        if (pc?.imageWidth?.max && pc?.imageHeight?.max) {
          options.imageWidth = pc.imageWidth.max;
          options.imageHeight = pc.imageHeight.max;
        }
        if (Array.isArray(pc?.fillLightMode) && pc.fillLightMode.length) {
          options.fillLightMode = cam.torch && pc.fillLightMode.includes('flash') ? 'flash' : pc.fillLightMode.includes('off') ? 'off' : pc.fillLightMode[0];
        }
        const blob = await this.imageCapture.takePhoto(options);
        const bitmap = await createImageBitmap(blob);
        this.settings = this.videoTrack?.getSettings?.() ?? this.settings;
        this.bus.emit('camera:photo', { width: bitmap.width, height: bitmap.height, source: 'imagecapture' });
        return { blob, bitmap, width: bitmap.width, height: bitmap.height, source: 'imagecapture', meta };
      } catch (err) {
        console.warn('[camera] ImageCapture.takePhoto failed; falling back to stream frame', err);
      }
    }

    const bitmap = await createImageBitmap(this.video);
    this.bus.emit('camera:photo', { width: bitmap.width, height: bitmap.height, source: 'videoframe' });
    return { blob: null, bitmap, width: bitmap.width, height: bitmap.height, source: 'videoframe', meta };
  }

  /** Grab the current stream frame as an ImageBitmap (fast; used for tube stills & thumbs). */
  grabFrame() {
    if (!this.active || this.video.readyState < 2) return Promise.reject(new Error('No frame available'));
    return createImageBitmap(this.video);
  }
}
