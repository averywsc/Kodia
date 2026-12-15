/**
 * AANALOG STUDIO — Offline Darkroom Developer
 *
 * Executes the exact same multi-pass RGBA16F GPU RenderGraph offline at full resolution:
 *  - Stills (35mm, Vidicon snapshots with restored float charge/burn, Signal Matrix, imported RAW/JPEG)
 *  - Reels  (Multi-clip stitched Super 8 cartridges with 15-frame leader at frame 0, 0.25× slow-mo
 *            audio resampling + spring-wound motor hum, Vidicon & Signal Matrix videos)
 *
 * Encoding uses WebCodecs (VideoEncoder + AudioEncoder + WebMMuxer) when available for deterministic,
 * frame-accurate offline speed, falling back seamlessly to Canvas + MediaRecorder on older engines.
 */
import { CARTRIDGE, DEVELOP, SUPER8, VIDICON } from '../core/Presets.js';
import { createInitialState } from '../core/State.js';
import { deepMergeSchema } from '../core/Store.js';
import { activeModules, buildPipeline } from '../cores/Pipeline.js';
import { decodeDNG } from '../capture/RawDecoder.js';
import { FrameSource } from './FrameSource.js';
import { WebMMuxer } from './WebMMuxer.js';

function imageDataToBlob(imageData, type = 'image/png', quality = 0.94) {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  canvas.getContext('2d').putImageData(imageData, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Canvas encode failed'))), type, quality);
  });
}

function makeThumbBlob(imageData, maxEdge = DEVELOP.thumbEdge) {
  const src = document.createElement('canvas');
  src.width = imageData.width;
  src.height = imageData.height;
  src.getContext('2d').putImageData(imageData, 0, 0);
  const scale = Math.min(1, maxEdge / Math.max(imageData.width, imageData.height));
  const w = Math.max(2, Math.round(imageData.width * scale));
  const h = Math.max(2, Math.round(imageData.height * scale));
  const dst = document.createElement('canvas');
  dst.width = w;
  dst.height = h;
  const ctx2d = dst.getContext('2d');
  ctx2d.imageSmoothingEnabled = true;
  ctx2d.imageSmoothingQuality = 'high';
  ctx2d.drawImage(src, 0, 0, w, h);
  return new Promise((resolve, reject) => {
    dst.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Thumbnail encode failed'))), 'image/jpeg', 0.86);
  });
}

function buildDevelopState(params) {
  const base = createInitialState();
  const state = deepMergeSchema(base, {
    app: { ...base.app, core: params.core || 'film', view: params.view || 'positive' },
    camera: { ...base.camera, ...(params.camera || {}), exposureLock: false, aeLockMode: 'none' },
    film: { ...base.film, ...(params.film || {}) },
    super8: { ...base.super8, ...(params.super8 || {}) },
    vidicon: { ...base.vidicon, ...(params.vidicon || {}) },
    matrix: { ...base.matrix, ...(params.matrix || {}) },
  });
  return state;
}

function dropDevPersistent(pool) {
  for (const key of Array.from(pool.persist.keys())) {
    if (key.startsWith('dev_')) pool.dropPersistent(key);
  }
}

function browserCanPlayWebM() {
  try {
    const v = document.createElement('video');
    return v.canPlayType('video/webm; codecs="vp8"') !== '' || v.canPlayType('video/webm; codecs="vp9"') !== '';
  } catch {
    return false;
  }
}

async function pickWebCodecsVideoConfig(width, height, fps) {
  // Only output WebM via WebCodecs when the device natively plays WebM (so iOS Safari gets native MP4!)
  if (!browserCanPlayWebM() || typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;
  const candidates = [
    { codec: 'vp09.00.10.08', webm: 'V_VP9' },
    { codec: 'vp8', webm: 'V_VP8' },
  ];
  for (const c of candidates) {
    try {
      const cfg = {
        codec: c.codec,
        width,
        height,
        bitrate: Math.min(14_000_000, Math.max(2_500_000, Math.round(width * height * fps * 0.22))),
        framerate: fps,
      };
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support?.supported) return { ...cfg, webm: c.webm };
    } catch {
      /* try next codec */
    }
  }
  return null;
}

async function encodeAudioOpus(audioBuffer, muxer) {
  if (!audioBuffer || typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return false;
  const sr = audioBuffer.sampleRate;
  const channels = Math.min(2, audioBuffer.numberOfChannels);
  const cfg = { codec: 'opus', sampleRate: sr, numberOfChannels: channels, bitrate: 128_000 };
  try {
    const sup = await AudioEncoder.isConfigSupported(cfg);
    if (!sup?.supported) return false;
  } catch {
    return false;
  }

  let encodeError = null;
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      muxer.addAudioChunk(bytes, chunk.timestamp);
    },
    error: (err) => {
      encodeError = err;
    },
  });
  encoder.configure(cfg);

  const frameSize = 960; // 20ms Opus frame at 48 kHz
  const total = audioBuffer.length;
  const chData = Array.from({ length: channels }, (_, c) => audioBuffer.getChannelData(c));

  for (let offset = 0; offset < total; offset += frameSize) {
    const count = Math.min(frameSize, total - offset);
    const planar = new Float32Array(count * channels);
    for (let c = 0; c < channels; c++) {
      planar.set(chData[c].subarray(offset, offset + count), c * count);
    }
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: sr,
      numberOfFrames: count,
      numberOfChannels: channels,
      timestamp: Math.round((offset / sr) * 1e6),
      data: planar,
    });
    encoder.encode(audioData);
    audioData.close();
  }

  await encoder.flush();
  encoder.close();
  if (encodeError) throw encodeError;
  return true;
}

export class Developer {
  constructor(studio) {
    this.studio = studio;
  }

  /**
   * Non-destructively develop (or re-develop) a still item at full native resolution.
   * Returns { blobs, width, height, developedAt }.
   */
  async developStill(item, params, { onProgress = null, format = 'image/png', quality = 0.94 } = {}) {
    const { gpu, storage, pool } = this.studio;
    if (!gpu || gpu.isLost()) throw new Error('GPU unavailable for developing');

    onProgress?.(0.05);
    const rawBlob = await storage.getBlob(item.blobs.raw);
    if (!rawBlob) throw new Error('Raw negative blob missing from on-device storage');

    let sourcePixels;
    let linear = false;
    let srcW;
    let srcH;
    let closeBitmap = null;

    if (item.rawIsDNG || /\.dng$/i.test(item.blobs.raw)) {
      const buf = await rawBlob.arrayBuffer();
      const raw = decodeDNG(buf, { maxEdge: Math.min(gpu.caps.maxTextureSize, 4096) });
      sourcePixels = raw;
      linear = true;
      srcW = raw.width;
      srcH = raw.height;
    } else {
      const bmp = await createImageBitmap(rawBlob);
      sourcePixels = bmp;
      closeBitmap = bmp;
      linear = false;
      srcW = bmp.width;
      srcH = bmp.height;
    }

    const state = buildDevelopState(params);
    const maxEdge = Math.min(gpu.caps.maxTextureSize, 4096);
    const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
    const procW = Math.max(2, Math.round(srcW * scale));
    const procH = Math.max(2, Math.round(srcH * scale));

    const graph = this.studio.createOfflineGraph('develop-still');
    const srcTex = gpu.createTexture({ width: 1, height: 1, format: linear ? 'rgba16f' : 'srgb8', filter: 'linear', renderable: false });

    try {
      onProgress?.(0.2);
      gpu.uploadSource(srcTex, sourcePixels, { srgb: !linear });
      graph.setSize(procW, procH);
      graph.setExternal('source', srcTex, srcW, srcH);

      const pipe = buildPipeline(graph, state, { mode: 'develop', lite: false, caps: gpu.caps });
      graph.keep(pipe.final, pipe.raw);
      graph.compile();

      // Restore frozen Vidicon charge / burn float snapshots if this still captured live tube trails!
      let restoredCharge = false;
      if (pipe.chargeBuffer && item.blobs.charge) {
        const snap = await storage.getFloat(item.blobs.charge);
        if (snap) {
          graph.writePersistent(pipe.chargeBuffer.slice(1), { data: snap.data, width: snap.meta.width, height: snap.meta.height });
          restoredCharge = true;
        }
      }
      if (pipe.burnBuffer && item.blobs.burn) {
        const snap = await storage.getFloat(item.blobs.burn);
        if (snap) {
          graph.writePersistent(pipe.burnBuffer.slice(1), { data: snap.data, width: snap.meta.width, height: snap.meta.height });
        }
      }

      onProgress?.(0.45);
      const grainSeed = (item.createdAt % 997) + 13;
      const ctx = {
        time: 10,
        dt: restoredCharge ? 0.004 : 1 / 30,
        frame: 1,
        filmFrame: 15,
        grainSeed,
        stampDate: item.createdAt,
        leaderFrame: -1,
        state,
        source: { texture: srcTex, width: srcW, height: srcH, linear, flipY: true, mirror: !!params.camera?.mirror, kind: 'image' },
        fresh: true,
        mode: 'develop',
        live: false,
        recording: false,
        applyCameraProps: !item.imported,
        caps: gpu.caps,
        pipeline: pipe,
      };
      graph.execute(ctx);

      onProgress?.(0.7);
      const devImageData = graph.readImageData(pipe.final, { program: 'encode' });
      const rawImageData = item.blobs.rawThumb ? null : graph.readImageData(pipe.raw, { program: 'encode' });

      // Also bake a crisp backlit orange-mask film negative thumbnail for Darkroom inspection
      let negImageData = null;
      if (pipe.modules.includes('film35') || pipe.modules.includes('super8')) {
        try {
          const negState = { ...state, app: { ...state.app, view: 'negative' } };
          graph.execute({ ...ctx, state: negState, allowNegativeView: true });
          const negW = Math.min(512, devImageData.width);
          const negH = Math.max(2, Math.round((negW * devImageData.height) / Math.max(1, devImageData.width)));
          negImageData = graph.readImageData(pipe.final, { program: 'encode', width: negW, height: negH });
        } catch {
          /* non-fatal */
        }
      }

      const ext = format === 'image/jpeg' ? 'jpg' : 'png';
      const devKey = `dev/${item.id}.${ext}`;
      const thumbKey = `thumb/${item.id}.jpg`;
      const devBlob = await imageDataToBlob(devImageData, format, quality);
      const thumbBlob = await makeThumbBlob(devImageData);

      await storage.putBlob(devKey, devBlob);
      await storage.putBlob(thumbKey, thumbBlob);

      const blobs = { ...item.blobs, developed: devKey, thumb: thumbKey };
      if (negImageData) {
        const negThumbKey = `thumb/${item.id}.neg.jpg`;
        await storage.putBlob(negThumbKey, await makeThumbBlob(negImageData));
        blobs.negThumb = negThumbKey;
      }
      if (rawImageData) {
        const rawThumbKey = `thumb/${item.id}.raw.jpg`;
        await storage.putBlob(rawThumbKey, await makeThumbBlob(rawImageData));
        blobs.rawThumb = rawThumbKey;
      }

      onProgress?.(1.0);
      return {
        blobs,
        width: devImageData.width,
        height: devImageData.height,
        developedAt: Date.now(),
      };
    } finally {
      closeBitmap?.close?.();
      gpu.deleteTexture(srcTex);
      graph.dispose();
      dropDevPersistent(pool);
    }
  }

  /**
   * Non-destructively bake a multi-clip Super 8 cartridge or Vidicon/Matrix video reel.
   */
  async developReel(item, params, { onProgress = null } = {}) {
    const { gpu, storage, pool, audio } = this.studio;
    if (!gpu || gpu.isLost()) throw new Error('GPU unavailable for reel developing');

    const state = buildDevelopState(params);
    const mods = activeModules(state);
    const isSuper8 = mods.includes('super8');
    const fps = isSuper8 ? (state.super8.fps || CARTRIDGE.nominalFps) : Math.round(VIDICON.recordFps);
    const hasLeader = isSuper8 && item.meta?.hasLeader !== false;
    const leaderCount = hasLeader ? SUPER8.leaderFrames : 0;

    // Build clip manifest (multi-clip cartridge OR single-clip Vidicon / imported video)
    const clipList = item.clips?.length
      ? item.clips
      : [
          {
            id: item.id,
            duration: item.meta?.duration || 0,
            slowmo: !!item.meta?.slowmo,
            blobs: { video: item.blobs.raw, ...(item.blobs.audio ? { audio: item.blobs.audio } : {}) },
          },
        ];

    onProgress?.(0.03);
    const openedClips = [];
    try {
      for (const clip of clipList) {
        const vBlob = await storage.getBlob(clip.blobs.video);
        if (!vBlob) continue;
        const aBlob = clip.blobs.audio ? await storage.getBlob(clip.blobs.audio) : vBlob;
        const src = await FrameSource.open(vBlob, { knownDuration: clip.duration || 0 });
        const slowFactor = clip.slowmo ? SUPER8.slowmoFactor : 1;
        const outDuration = Math.max(1 / fps, src.duration * slowFactor);
        const frameCount = Math.max(1, Math.round(outDuration * fps));
        openedClips.push({
          ...clip,
          source: src,
          audioBlob: aBlob,
          slowFactor,
          outputDuration: frameCount / fps,
          frames: frameCount,
        });
      }
      if (!openedClips.length) throw new Error('No readable video clips found for reel');

      const totalClipFrames = openedClips.reduce((acc, c) => acc + c.frames, 0);
      const totalFrames = leaderCount + totalClipFrames;
      const totalDuration = totalFrames / fps;

      // Render offline soundtrack (0.25× slow-mo resampling + optional spring-wound motor hum)
      onProgress?.(0.08);
      const audioBuffer = await audio
        .renderReelAudio({
          clips: openedClips,
          totalDuration,
          leaderOffsetSec: leaderCount / fps,
          fps,
          motorHum: isSuper8 && !!state.super8.motorHum,
          humLevel: state.super8.humLevel ?? 0.35,
        })
        .catch((err) => {
          console.warn('[developer] audio mix skipped', err);
          return null;
        });

      const first = openedClips[0].source;
      const maxEdge = Math.min(gpu.caps.maxTextureSize, 1440);
      const scale = Math.min(1, maxEdge / Math.max(first.width, first.height));
      const procW = Math.max(2, Math.round(first.width * scale) & ~1);
      const procH = Math.max(2, Math.round(first.height * scale) & ~1);

      const graph = this.studio.createOfflineGraph('develop-reel');
      const srcTex = gpu.createTexture({ width: 1, height: 1, format: 'srgb8', filter: 'linear', renderable: false });

      try {
        graph.setSize(procW, procH);
        const pipe = buildPipeline(graph, state, { mode: 'develop', lite: false, caps: gpu.caps });
        graph.keep(pipe.final, pipe.raw);
        graph.compile();

        // Prime first frame to discover exact encoded output dimensions (e.g. Vertical Strip aspect)
        const v0 = await first.frameAt(0);
        gpu.uploadSource(srcTex, v0, { srgb: true });
        graph.setExternal('source', srcTex, first.width, first.height);

        const execFrame = (videoEl, srcW, srcH, filmFrame, leaderFrame) => {
          const up = gpu.uploadSource(srcTex, videoEl, { srgb: true });
          graph.setExternal('source', srcTex, srcW, srcH);
          const ctx = {
            time: filmFrame / fps,
            dt: 1 / fps,
            frame: filmFrame + 1,
            filmFrame,
            grainSeed: filmFrame + 1,
            leaderFrame,
            state,
            source: { texture: srcTex, width: srcW, height: srcH, linear: false, needsSrgbDecode: !!up?.needsSrgbDecode, flipY: true, mirror: !!params.camera?.mirror, kind: 'video' },
            fresh: true,
            mode: 'develop',
            live: false,
            recording: false,
            applyCameraProps: !item.imported,
            caps: gpu.caps,
            pipeline: pipe,
          };
          graph.execute(ctx);
          const [fw, fh] = graph.sizeOf(pipe.final);
          const outW = Math.max(2, fw & ~1);
          const outH = Math.max(2, fh & ~1);
          return {
            imageData: graph.readImageData(pipe.final, { program: 'encode', width: outW, height: outH }),
            width: outW,
            height: outH,
          };
        };

        // Determine final even output dimensions on a probe draw (resetting dev persistent buffers right after)
        const probe = execFrame(v0, first.width, first.height, 0, hasLeader ? 0 : -1);
        const outW = probe.width;
        const outH = probe.height;
        dropDevPersistent(pool);

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx2d = canvas.getContext('2d');

        // Choose WebCodecs + WebMMuxer if supported, else real-time MediaRecorder fallback
        const vcCfg = await pickWebCodecsVideoConfig(outW, outH, fps);
        let videoBlob;
        let posterDev = null;
        let posterRaw = null;

        const frameGenerator = async (onBakedFrame) => {
          let filmFrame = 0;

          // 1. Hand-scratched 15-frame emulsion leader ONLY at cartridge frame 0..14
          for (let lf = 0; lf < leaderCount; lf++) {
            const baked = execFrame(v0, first.width, first.height, filmFrame, lf);
            ctx2d.putImageData(baked.imageData, 0, 0);
            await onBakedFrame(canvas, filmFrame);
            filmFrame++;
            if (filmFrame % 4 === 0) onProgress?.(0.12 + 0.80 * (filmFrame / totalFrames));
          }

          // 2. Stitch all clips seamlessly with unbroken overscan, weave, grain & Vidicon history
          for (let ci = 0; ci < openedClips.length; ci++) {
            const clip = openedClips[ci];
            const src = clip.source;
            for (let fi = 0; fi < clip.frames; fi++) {
              const srcTime = (fi / fps) / clip.slowFactor;
              const videoEl = await src.frameAt(srcTime);
              const baked = execFrame(videoEl, src.width, src.height, filmFrame, -1);

              // Capture crisp poster thumbnails from the very first non-leader frame
              if (!posterDev) {
                posterDev = baked.imageData;
                if (!item.blobs.rawThumb) posterRaw = graph.readImageData(pipe.raw, { program: 'encode' });
              }

              ctx2d.putImageData(baked.imageData, 0, 0);
              await onBakedFrame(canvas, filmFrame);
              filmFrame++;
              if (filmFrame % 4 === 0) {
                onProgress?.(0.12 + 0.80 * (filmFrame / totalFrames));
                // Yield occasionally so the live UI & timer readouts stay buttery smooth
                await new Promise((r) => setTimeout(r, 0));
              }
            }
          }
        };

        if (vcCfg) {
          const canOpus = audioBuffer && typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined';
          const muxer = new WebMMuxer({
            width: outW,
            height: outH,
            fps,
            videoCodec: vcCfg.webm,
            audio: canOpus ? { sampleRate: audioBuffer.sampleRate, channels: Math.min(2, audioBuffer.numberOfChannels) } : null,
          });

          let encErr = null;
          const vEnc = new VideoEncoder({
            output: (chunk) => {
              const bytes = new Uint8Array(chunk.byteLength);
              chunk.copyTo(bytes);
              muxer.addVideoChunk(bytes, chunk.timestamp, chunk.type === 'key');
            },
            error: (err) => {
              encErr = err;
            },
          });
          vEnc.configure(vcCfg);

          await frameGenerator(async (cvs, idx) => {
            while (vEnc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 4));
            const vf = new VideoFrame(cvs, {
              timestamp: Math.round((idx * 1e6) / fps),
              duration: Math.round(1e6 / fps),
            });
            vEnc.encode(vf, { keyFrame: idx % Math.max(15, fps * 2) === 0 });
            vf.close();
          });

          await vEnc.flush();
          vEnc.close();
          if (encErr) throw encErr;

          if (canOpus) {
            try {
              await encodeAudioOpus(audioBuffer, muxer);
            } catch (err) {
              console.warn('[developer] Opus mux skipped', err);
            }
          }
          videoBlob = muxer.finalize();
        } else {
          // Universal MediaRecorder encoder (produces native MP4 on iOS Safari & WebM/MP4 everywhere else)
          const stream = canvas.captureStream(fps);
          const preferMp4 = !browserCanPlayWebM();
          const candidates = preferMp4
            ? ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
            : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
          const mime = candidates.find((m) => MediaRecorder.isTypeSupported?.(m));
          const chunks = [];
          let rec;
          try {
            rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000 } : undefined);
          } catch {
            rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
          }
          rec.ondataavailable = (e) => {
            if (e.data?.size) chunks.push(e.data);
          };
          const stopped = new Promise((res) => {
            rec.onstop = () => res(new Blob(chunks, { type: rec.mimeType || mime || (preferMp4 ? 'video/mp4' : 'video/webm') }));
          });
          rec.start();
          const frameMs = 1000 / fps;
          await frameGenerator(async () => {
            await new Promise((r) => setTimeout(r, frameMs));
          });
          rec.stop();
          videoBlob = await stopped;
        }

        onProgress?.(0.94);
        const outExt = /mp4/i.test(videoBlob?.type || '') ? 'mp4' : 'webm';
        const devKey = `dev/${item.id}.${outExt}`;
        await storage.putBlob(devKey, videoBlob);

        const blobs = { ...item.blobs, developed: devKey };
        if (posterDev) {
          const thumbKey = `thumb/${item.id}.jpg`;
          await storage.putBlob(thumbKey, await makeThumbBlob(posterDev));
          blobs.thumb = thumbKey;
        }
        if (posterRaw) {
          const rawThumbKey = `thumb/${item.id}.raw.jpg`;
          await storage.putBlob(rawThumbKey, await makeThumbBlob(posterRaw));
          blobs.rawThumb = rawThumbKey;
        }
        if (audioBuffer) {
          const wavKey = `dev/${item.id}.wav`;
          await storage.putBlob(wavKey, audio.audioBufferToWavBlob(audioBuffer));
          blobs.audioMix = wavKey;
        }

        onProgress?.(1.0);
        return {
          blobs,
          width: outW,
          height: outH,
          duration: totalDuration,
          fps,
          totalFrames,
          developedAt: Date.now(),
        };
      } finally {
        gpu.deleteTexture(srcTex);
        graph.dispose();
        dropDevPersistent(pool);
      }
    } finally {
      openedClips.forEach((c) => c.source?.dispose?.());
    }
  }
}
