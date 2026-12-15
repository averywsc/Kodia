/**
 * AANALOG STUDIO — CaptureController
 *
 * Unifies tactile shutter & recording semantics across all three physical cores + Signal Matrix:
 *  - Core A (35mm Still): Captures full-resolution raw negative (from live camera ImageCapture,
 *    imported RAW/photo, or current video/chart frame), preserves raw original in Storage, and
 *    queues for Darkroom development.
 *  - Core B (Super 8 Cartridge): Starts/stops raw clip recording onto the active 50ft cartridge
 *    (finite 2m30s counter or Unlimited toggle), requests high-fps sensor readout for 0.25×
 *    slow-motion, synthesizes live spring-wound motor hum, tracks cartridge frame 0..14 leader
 *    preview, and supports Deferred Post-Process (lite preview while capturing clean raw frames).
 *  - Core C (Vidicon Tube) & Signal Matrix: Supports continuous video recording AND instant
 *    still snapshots that also serialize persistent RGBA16F @vtCharge/@vtBurn float buffers so
 *    comet tails and purple burn-in streaks survive non-destructive Re-Develop!
 */
import { CARTRIDGE, SUPER8, VIDICON, filmFramesPerSecond } from '../core/Presets.js';
import { developParamsFor } from '../core/State.js';
import { activeModules } from '../cores/Pipeline.js';
import { uid } from '../core/Storage.js';

function canvasToBlob(canvas, type = 'image/png', quality = 0.95) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Canvas snapshot failed'))), type, quality);
  });
}

function bitmapToBlob(bitmap, type = 'image/png', quality = 0.95) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  return canvasToBlob(canvas, type, quality);
}

function canPlayWebM() {
  try {
    const v = document.createElement('video');
    return v.canPlayType('video/webm; codecs="vp8"') !== '' || v.canPlayType('video/webm; codecs="vp9"') !== '';
  } catch {
    return false;
  }
}

function pickRecorderMime(withAudio = true) {
  if (typeof MediaRecorder === 'undefined') return '';
  const preferMp4 = !canPlayWebM();
  const mp4 = withAudio
    ? ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']
    : ['video/mp4;codecs=avc1.42E01E', 'video/mp4'];
  const webm = withAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const candidates = preferMp4 ? [...mp4, ...webm] : [...webm, ...mp4];
  return candidates.find((m) => MediaRecorder.isTypeSupported?.(m)) ?? '';
}

function createSafeRecorder(stream, mime) {
  const attempts = [
    ...(mime ? [{ mimeType: mime, videoBitsPerSecond: 8_000_000 }, { mimeType: mime }] : []),
    { videoBitsPerSecond: 8_000_000 },
    undefined,
  ];
  let lastErr = null;
  for (const opts of attempts) {
    try {
      return opts ? new MediaRecorder(stream, opts) : new MediaRecorder(stream);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('MediaRecorder unavailable for this stream');
}

export class CaptureController {
  #rec = null;
  #recChunks = [];
  #recStartMs = 0;
  #recMode = null; // 'super8' | 'vidicon' | 'matrix'
  #recStream = null;
  #recCanvas = null;
  #recRaf = 0;
  #recPump = null;
  #recSlowmo = false;
  #recCaptureFps = 30;
  #recAudioTrack = null;
  #leaderStartFrame = -1;
  #leaderPreviewTimer = 0;
  #selfTimerId = 0;

  constructor(studio) {
    this.studio = studio;
    this.filmFrameOffset = 0;
    this.leaderFrame = -1;
  }

  /** Play the 15-frame procedural hand-scratched emulsion countdown leader live in the Super 8 gate. */
  previewLeader() {
    clearInterval(this.#leaderPreviewTimer);
    if (this.studio.store.get('capture.recording')) return;
    const fps = this.studio.store.get('super8.fps') || 18;
    let f = 0;
    this.leaderFrame = 0;
    this.studio.audio.playCartridgeLatch();
    this.#leaderPreviewTimer = setInterval(() => {
      f++;
      if (f >= SUPER8.leaderFrames) {
        clearInterval(this.#leaderPreviewTimer);
        this.#leaderPreviewTimer = 0;
        this.leaderFrame = -1;
      } else {
        this.leaderFrame = f;
      }
      this.studio.invalidate();
    }, Math.round(1000 / fps));
  }

  cancelTimer() {
    if (!this.#selfTimerId) return false;
    clearInterval(this.#selfTimerId);
    this.#selfTimerId = 0;
    this.studio.store.set('app.timerRemaining', 0);
    return true;
  }

  /** Primary shutter release action (adapts to the active core / Signal Matrix + Self-Timer). */
  async shutter() {
    const state = this.studio.store.state;
    if (this.cancelTimer()) {
      this.studio.toast('Self-timer cancelled', 'info');
      return null;
    }
    if (state.capture.busy) return null;
    if (state.capture.recording) return this.stopRecording();

    const core = state.app.core;
    const mods = activeModules(state);
    const isStill = core === 'film' || (core === 'matrix' && mods.length === 1 && mods[0] === 'film35');
    if (isStill) {
      const delay = state.app.timer || 0;
      if (delay > 0) {
        let rem = delay;
        this.studio.store.set('app.timerRemaining', rem);
        this.studio.audio.playTimerTick(false);
        this.#selfTimerId = setInterval(() => {
          rem--;
          if (rem <= 0) {
            clearInterval(this.#selfTimerId);
            this.#selfTimerId = 0;
            this.studio.store.set('app.timerRemaining', 0);
            this.studio.audio.playTimerTick(true);
            this.captureStill();
          } else {
            this.studio.store.set('app.timerRemaining', rem);
            this.studio.audio.playTimerTick(false);
          }
        }, 1000);
        return null;
      }
      return this.captureStill();
    }
    return this.startRecording();
  }

  /**
   * Capture a full-resolution still negative in ANY core (35mm, Super 8 frame grab,
   * Vidicon tube snapshot with frozen comet trails & purple burn-in, or Signal Matrix).
   */
  async captureStill() {
    const { store, storage, camera, graph, source, queue, audio, bus } = this.studio;
    if (store.get('capture.busy')) return null;

    store.set('capture.busy', true);
    audio.playShutter35mm();
    bus.emit('capture:flash');

    try {
      const state = store.state;
      const core = state.app.core;
      const params = developParamsFor(state, core);
      // Preserve live highlight-protected GPU Auto-Exposure gain so Darkroom prints match the viewfinder
      if (state.camera.autoExposure !== false && source.kind !== 'pattern' && source.kind !== 'none' && graph.has('@aeMeter')) {
        try {
          const meter = graph.readFloat('@aeMeter');
          const gain = meter?.data?.[3];
          if (Number.isFinite(gain) && gain > 0.1 && gain < 8) {
            params.camera.autoEV = Math.max(-2, Math.min(2, Math.log2(gain)));
          }
        } catch {
          /* non-fatal */
        }
      }
      const id = uid('stl');

      let rawBlob = null;
      let rawExt = 'png';
      let rawIsDNG = false;
      let width = source.width || 1440;
      let height = source.height || 1080;
      let meta = { sourceKind: source.kind, core };

      if (source.kind === 'camera' && camera.active) {
        const shot = await camera.takePhoto({ preferFullResolution: core === 'film' });
        width = shot.width;
        height = shot.height;
        meta = { ...meta, ...shot.meta };
        if (shot.blob) {
          rawBlob = shot.blob;
          rawExt = shot.blob.type.includes('jpeg') ? 'jpg' : 'png';
        } else {
          rawBlob = await bitmapToBlob(shot.bitmap, 'image/png');
        }
        shot.bitmap.close?.();
      } else if (source.kind === 'image' && source.media?.file) {
        rawBlob = source.media.file;
        rawExt = source.media.file.name.split('.').pop()?.toLowerCase() || 'png';
        rawIsDNG = !!source.media.meta?.rawDNG;
        width = source.media.width;
        height = source.media.height;
        meta = { ...meta, originalName: source.media.name, imported: true };
      } else if (source.kind === 'video' && source.media?.video) {
        const bmp = await createImageBitmap(source.media.video);
        rawBlob = await bitmapToBlob(bmp, 'image/png');
        width = bmp.width;
        height = bmp.height;
        bmp.close?.();
      } else {
        // Procedural HDR Test Chart: read clean linear-encoded image directly from graph 'linear'
        const imgData = graph.readImageData('linear', { program: 'encode' });
        const cvs = document.createElement('canvas');
        cvs.width = imgData.width;
        cvs.height = imgData.height;
        cvs.getContext('2d').putImageData(imgData, 0, 0);
        rawBlob = await canvasToBlob(cvs, 'image/png');
        width = imgData.width;
        height = imgData.height;
      }

      const rawKey = `raw/${id}.${rawExt}`;
      await storage.putBlob(rawKey, rawBlob);
      const blobs = { raw: rawKey };

      // Preserve live Vidicon RGBA16F photoconductive charge & purple burn streaks so
      // non-destructive Re-Develop keeps frozen comet tails intact!
      const pipe = this.studio.pipeline;
      if (pipe?.chargeBuffer && graph.has(pipe.chargeBuffer)) {
        try {
          const chargeSnap = graph.readFloat(pipe.chargeBuffer);
          const chargeKey = `raw/${id}.charge.f16`;
          await storage.putFloat(chargeKey, chargeSnap.data, { width: chargeSnap.width, height: chargeSnap.height });
          blobs.charge = chargeKey;
        } catch (err) {
          console.warn('[capture] charge float snapshot skipped', err);
        }
      }
      if (pipe?.burnBuffer && graph.has(pipe.burnBuffer)) {
        try {
          const burnSnap = graph.readFloat(pipe.burnBuffer);
          const burnKey = `raw/${id}.burn.f16`;
          await storage.putFloat(burnKey, burnSnap.data, { width: burnSnap.width, height: burnSnap.height });
          blobs.burn = burnKey;
        } catch (err) {
          console.warn('[capture] burn float snapshot skipped', err);
        }
      }

      // Immediate preview thumbnail + backlit orange-mask negative preview while the darkroom timer runs
      try {
        const tw = Math.min(512, width);
        const th = Math.max(2, Math.round((tw * height) / Math.max(1, width)));
        const prevImg = graph.readImageData(pipe.final, { program: 'encode', width: tw, height: th });
        const cvs = document.createElement('canvas');
        cvs.width = prevImg.width;
        cvs.height = prevImg.height;
        cvs.getContext('2d').putImageData(prevImg, 0, 0);
        const thumbKey = `thumb/${id}.jpg`;
        await storage.putBlob(thumbKey, await canvasToBlob(cvs, 'image/jpeg', 0.84));
        blobs.thumb = thumbKey;

        // Also capture the genuine backlit orange-mask film negative right away so Darkroom shows the real negative developing!
        if (this.studio.lastCtx && (pipe.modules.includes('film35') || pipe.modules.includes('super8'))) {
          const negCtx = {
            ...this.studio.lastCtx,
            state: { ...this.studio.lastCtx.state, app: { ...this.studio.lastCtx.state.app, view: 'negative' } },
            allowNegativeView: true,
          };
          graph.execute(negCtx);
          const negImg = graph.readImageData(pipe.final, { program: 'encode', width: tw, height: th });
          cvs.width = negImg.width;
          cvs.height = negImg.height;
          cvs.getContext('2d').putImageData(negImg, 0, 0);
          const negKey = `thumb/${id}.neg.jpg`;
          await storage.putBlob(negKey, await canvasToBlob(cvs, 'image/jpeg', 0.84));
          blobs.negThumb = negKey;
          // Restore live viewfinder graph output cleanly
          graph.execute(this.studio.lastCtx);
        }
      } catch {
        /* Developer will generate thumbs when ready */
      }

      const labelStock =
        core === 'film'
          ? state.film.stock.toUpperCase()
          : core === 'super8'
            ? state.super8.stock.toUpperCase()
            : core === 'vidicon'
              ? `VIDICON ${state.vidicon.aging.toUpperCase()}`
              : `MATRIX ${activeModules(state).join('+').toUpperCase()}`;

      const item = await storage.put('items', {
        id,
        kind: 'still',
        core,
        name: labelStock,
        imported: source.kind === 'image',
        rawIsDNG,
        status: 'queued',
        width,
        height,
        params,
        blobs,
        meta,
      });

      await queue.enqueue(item);

      // Advance 35mm 36-exposure roll counter
      if (core === 'film') {
        const left = (store.get('film.exposuresLeft') ?? 36) - 1;
        if (left <= 0) {
          store.set('film.exposuresLeft', 36);
          audio.playCartridgeLatch();
          this.studio.toast('36-exposure roll finished — loaded fresh roll', 'info');
        } else {
          store.set('film.exposuresLeft', left);
          this.studio.toast(`Shot ${labelStock} (${left} exp left) · Sent to Darkroom`, 'info');
        }
      } else {
        this.studio.toast(`Captured ${labelStock} · Sent to Darkroom`, 'info');
      }
      bus.emit('capture:still', item);
      return item;
    } catch (err) {
      console.error('[capture] still failed', err);
      this.studio.toast(`CAPTURE FAILED — ${err.message}`, 'error');
      throw err;
    } finally {
      store.set('capture.busy', false);
    }
  }

  /**
   * Start raw motion-picture clip capture (Super 8 Cartridge, Vidicon Tube, or Signal Matrix).
   * Records clean ungraded frames so Deferred Post-Process drops zero frames AND every reel
   * stays 100% non-destructively re-developable on the Light Table!
   */
  async startRecording() {
    const { store, camera, cartridges, source, audio, bus } = this.studio;
    if (store.get('capture.recording') || store.get('capture.busy')) return false;

    const state = store.state;
    const core = state.app.core;
    const mods = activeModules(state);
    const isSuper8 = core === 'super8' || (core === 'matrix' && mods.includes('super8'));

    if (core === 'super8' && cartridges.isFull()) {
      this.studio.toast('50FT CARTRIDGE FULL — EJECT TO DEVELOP OR ENABLE UNLIMITED', 'warn');
      return false;
    }

    if (typeof MediaRecorder === 'undefined') {
      this.studio.toast('MEDIARECORDER UNSUPPORTED — USE STILL CAPTURE OR IMPORT', 'error');
      return false;
    }

    store.set('capture.busy', true);
    try {
      this.#recMode = core;
      this.#recSlowmo = isSuper8 && !!state.super8.slowmo;
      this.#recCaptureFps = isSuper8
        ? (this.#recSlowmo ? 60 : Math.max(24, state.super8.fps || 18))
        : Math.round(VIDICON.recordFps);

      // Negotiate high-frame-rate sensor readout when 0.25× Slow-Mo is engaged
      if (this.#recSlowmo && source.kind === 'camera' && camera.active && camera.store.get('camera.supportsHighFps')) {
        const actual = await camera.setFrameRate(Math.min(120, camera.store.get('camera.maxFps') || 60));
        this.#recCaptureFps = Math.max(30, actual);
      }

      // Build clean raw video+audio MediaStream from whichever source is active
      let recordStream = null;
      this.#recCanvas = null;
      this.#recRaf = 0;

      if (source.kind === 'camera' && camera.active && camera.stream) {
        this.#recAudioTrack = camera.stream.getAudioTracks()[0] ?? null;
        recordStream = camera.stream;
      } else {
        // Test Chart or Imported Video/Image: capture clean raw source into a dedicated raw canvas
        const w = Math.max(2, Math.min(1280, source.width || 1280) & ~1);
        const h = Math.max(2, Math.round((w * (source.height || 960)) / Math.max(1, source.width || 1280)) & ~1);
        const cvs = document.createElement('canvas');
        cvs.width = w;
        cvs.height = h;
        const c2d = cvs.getContext('2d');
        this.#recCanvas = cvs;

        const paintFrame = () => {
          if (source.kind === 'video' && source.media?.video) {
            c2d.drawImage(source.media.video, 0, 0, w, h);
          } else if (source.kind === 'image' && source.media?.bitmap) {
            c2d.drawImage(source.media.bitmap, 0, 0, w, h);
          } else if (this.studio.graph?.has('linear')) {
            try {
              const rawImg = this.studio.graph.readImageData('linear', { program: 'encode', width: w, height: h });
              c2d.putImageData(rawImg, 0, 0);
            } catch {
              c2d.drawImage(this.studio.canvas, 0, 0, w, h);
            }
          } else {
            c2d.drawImage(this.studio.canvas, 0, 0, w, h);
          }
        };
        // Prime first frame synchronously before captureStream starts
        paintFrame();

        const pump = () => {
          if (!this.#rec || this.#rec.state !== 'recording') return;
          paintFrame();
          this.#recRaf = requestAnimationFrame(pump);
        };
        recordStream = cvs.captureStream(this.#recCaptureFps);
        this.#recAudioTrack = null;
        this.#recStream = recordStream;
        this.#recPump = pump;
      }

      const mime = pickRecorderMime(!!this.#recAudioTrack);
      this.#recChunks = [];
      const rec = createSafeRecorder(recordStream, mime);
      rec.ondataavailable = (ev) => {
        if (ev.data?.size > 0) this.#recChunks.push(ev.data);
      };

      this.#rec = rec;
      this.#recStartMs = performance.now();
      this.filmFrameOffset = core === 'super8' ? (cartridges.active?.usedFrames ?? 0) : 0;
      this.#leaderStartFrame =
        core === 'super8' && cartridges.active?.leaderPending ? 0 : -1;
      this.leaderFrame = this.#leaderStartFrame;

      // Avoid short timeslices on MP4/Safari (prevents empty or unplayable fragmented MP4 headers)
      if (/mp4/i.test(rec.mimeType || mime)) rec.start();
      else rec.start(1000);
      if (this.#recCanvas && this.#recPump) this.#recRaf = requestAnimationFrame(this.#recPump);

      if (isSuper8 && state.super8.motorHum) {
        audio.startMotorHum(state.super8.fps || 18, state.super8.humLevel ?? 0.35);
      } else {
        audio.playSwitchDetent(1.25);
      }

      store.merge('capture', {
        recording: true,
        kind: core === 'super8' ? 'reel' : 'video',
        startedAt: Date.now(),
        elapsed: 0,
        clipFrames: 0,
      });
      bus.emit('capture:record-start', { core });
      return true;
    } catch (err) {
      console.error('[capture] startRecording failed', err);
      this.studio.toast(`RECORDING FAILED — ${err.message}`, 'error');
      this.#cleanupRecorder();
      return false;
    } finally {
      store.set('capture.busy', false);
    }
  }

  async stopRecording() {
    const { store, storage, camera, cartridges, queue, audio, bus, source } = this.studio;
    if (!this.#rec || !store.get('capture.recording')) return null;

    store.set('capture.busy', true);
    audio.stopMotorHum();
    audio.playSwitchDetent(0.8);

    const rec = this.#rec;
    const mode = this.#recMode;
    const slowmo = this.#recSlowmo;
    const captureFps = this.#recCaptureFps;
    const duration = Math.max(0.15, (performance.now() - this.#recStartMs) / 1000);

    try {
      const videoBlob = await new Promise((resolve, reject) => {
        const mime = rec.mimeType || 'video/webm';
        rec.onstop = () => {
          resolve(new Blob(this.#recChunks, { type: mime }));
        };
        rec.onerror = (ev) => reject(ev.error || new Error('MediaRecorder error'));
        if (rec.state !== 'inactive') rec.stop();
        else resolve(new Blob(this.#recChunks, { type: mime }));
      });

      this.#cleanupRecorder();

      if (!videoBlob || videoBlob.size === 0) {
        throw new Error('Recorded clip was empty — try holding record for at least 1 second');
      }

      // Capture immediate poster thumbnail from live GPU output so Darkroom cards never show blank frames
      let posterBlob = null;
      try {
        const pipe = this.studio.pipeline;
        const graph = this.studio.graph;
        const w = source.width || 1280;
        const h = source.height || 960;
        if (pipe?.final && graph?.has(pipe.final)) {
          const tw = Math.min(512, w);
          const th = Math.max(2, Math.round((tw * h) / Math.max(1, w)));
          const prevImg = graph.readImageData(pipe.final, { program: 'encode', width: tw, height: th });
          const cvs = document.createElement('canvas');
          cvs.width = prevImg.width;
          cvs.height = prevImg.height;
          cvs.getContext('2d').putImageData(prevImg, 0, 0);
          posterBlob = await canvasToBlob(cvs, 'image/jpeg', 0.84);
        }
      } catch {
        /* Developer will generate poster when ready */
      }

      // Restore preview sensor frame rate after slow-mo recording
      if (slowmo && source.kind === 'camera' && camera.active) {
        camera.setFrameRate(30).catch(() => {});
      }

      store.merge('capture', { recording: false, kind: null, startedAt: 0, elapsed: 0, clipFrames: 0 });
      this.leaderFrame = -1;

      const state = store.state;
      const width = source.width || 1280;
      const height = source.height || 960;

      if (mode === 'super8') {
        const s8Fps = state.super8.fps || CARTRIDGE.nominalFps;
        const frames = Math.max(1, Math.round(duration * filmFramesPerSecond(s8Fps, slowmo)));
        const clip = await cartridges.appendClip({
          videoBlob,
          audioBlob: null,
          thumbBlob: posterBlob,
          frames,
          duration,
          captureFps,
          slowmo,
          width,
          height,
        });
        const rem = cartridges.remainingFrames();
        if (rem <= 0) {
          this.studio.toast('50ft cartridge full — developing roll in Darkroom…', 'info');
          await cartridges.ejectAndDevelop();
        } else {
          this.studio.toast(`Clip #${cartridges.active.clips.length} saved to roll — tap Develop Roll or open Darkroom`, 'info');
        }
        bus.emit('capture:clip', clip);
        return clip;
      }

      // Core C (Vidicon Tube) or Signal Matrix video capture -> straight into Darkroom Queue
      const id = uid('vid');
      const vidExt = /mp4/i.test(videoBlob.type) ? 'mp4' : 'webm';
      const rawKey = `raw/${id}.${vidExt}`;
      await storage.putBlob(rawKey, videoBlob);
      const blobs = { raw: rawKey };
      if (posterBlob) {
        const thumbKey = `thumb/${id}.jpg`;
        await storage.putBlob(thumbKey, posterBlob);
        blobs.thumb = thumbKey;
      }
      const params = developParamsFor(state, mode);
      const title =
        mode === 'vidicon'
          ? `VIDICON ${state.vidicon.aging.toUpperCase()} · ${state.vidicon.wb.toUpperCase()}`
          : `MATRIX ${activeModules(state).join('→').toUpperCase()}`;

      const item = await storage.put('items', {
        id,
        kind: 'video',
        core: mode,
        name: title,
        status: 'queued',
        width,
        height,
        duration,
        params,
        blobs,
        meta: {
          duration,
          captureFps,
          slowmo,
          hasLeader: mode === 'matrix' && activeModules(state).includes('super8'),
        },
      });
      await queue.enqueue(item);
      this.studio.toast(`${title} SENT TO DARKROOM QUEUE`, 'info');
      bus.emit('capture:video', item);
      return item;
    } catch (err) {
      console.error('[capture] stopRecording failed', err);
      this.#cleanupRecorder();
      store.merge('capture', { recording: false, kind: null, startedAt: 0, elapsed: 0, clipFrames: 0 });
      this.leaderFrame = -1;
      this.studio.toast(`RECORDING SAVE FAILED — ${err.message}`, 'error');
      return null;
    } finally {
      store.set('capture.busy', false);
    }
  }

  /** Called every display frame from Studio.#step(t, dt). */
  tick(dt) {
    const { store, cartridges } = this.studio;
    if (!store.get('capture.recording')) return;

    const elapsed = Math.max(0, (performance.now() - this.#recStartMs) / 1000);
    const state = store.state;
    let clipFrames = Math.floor(elapsed * 30);

    if (this.#recMode === 'super8') {
      const rate = filmFramesPerSecond(state.super8.fps || 18, this.#recSlowmo);
      clipFrames = Math.floor(elapsed * rate);
      cartridges.previewLiveFrames(clipFrames);

      // Play the 15-frame hand-scratched countdown leader preview on frames 0..14 of clip 0 only
      if (this.#leaderStartFrame === 0) {
        this.leaderFrame = clipFrames < SUPER8.leaderFrames ? clipFrames : -1;
      }

      if (cartridges.isFull(clipFrames)) {
        this.stopRecording();
        return;
      }
    }

    store.merge('capture', { elapsed, clipFrames });
  }

  onHidden() {
    if (this.studio.store.get('capture.recording')) {
      this.stopRecording();
    }
  }

  #cleanupRecorder() {
    if (this.#recRaf) cancelAnimationFrame(this.#recRaf);
    this.#recRaf = 0;
    this.#recPump = null;
    this.#recCanvas = null;
    this.#recStream = null;
    this.#recAudioTrack = null;
    this.#rec = null;
    this.#recChunks = [];
  }
}
