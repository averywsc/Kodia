/**
 * AANALOG STUDIO — MediaImporter
 *
 * Imports external RAW (DNG/TIFF), JPEG/PNG/WebP photos, and MP4/MOV/WebM videos directly
 * into the live GPU RenderGraph AND supports sending imported files straight to the Darkroom
 * Developing Queue without losing the original source file.
 */
import { decodeDNG } from './RawDecoder.js';
import { uid } from '../core/Storage.js';
import { developParamsFor } from '../core/State.js';

const RAW_EXT = /\.(dng|tif|tiff)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|ogv|mkv)$/i;

function isRawFile(file) {
  return RAW_EXT.test(file.name) || file.type === 'image/x-adobe-dng' || file.type === 'image/tiff';
}

function isVideoFile(file) {
  return file.type.startsWith('video/') || VIDEO_EXT.test(file.name);
}

export class MediaImporter {
  constructor(studio) {
    this.studio = studio;
    this.current = null;
  }

  /** Import one File into the live viewfinder pipeline. */
  async importFile(file) {
    if (!file) return null;
    this.disposeCurrent();

    try {
      if (isVideoFile(file)) {
        const media = await this.#loadVideo(file);
        this.current = media;
        this.studio.useVideo(media);
        this.studio.toast(`LOADED VIDEO · ${file.name.toUpperCase()} (${media.width}×${media.height})`, 'info');
        return media;
      }

      if (isRawFile(file)) {
        try {
          const buffer = await file.arrayBuffer();
          const maxEdge = this.studio.gpu?.caps?.maxTextureSize ?? 4096;
          const raw = decodeDNG(buffer, { maxEdge: Math.min(maxEdge, 4096) });
          const media = {
            kind: 'image',
            raw,
            bitmap: null,
            linear: true,
            width: raw.width,
            height: raw.height,
            name: file.name,
            file,
            meta: { ...raw.meta, rawDNG: true },
            dispose: () => {},
          };
          this.current = media;
          this.studio.useImage(media);
          this.studio.toast(`DECODED ${raw.meta.bps}-BIT LINEAR RAW · ${raw.width}×${raw.height}`, 'info');
          return media;
        } catch (rawErr) {
          console.warn('[importer] DNG decode fell back to bitmap decoder', rawErr);
        }
      }

      const bitmap = await createImageBitmap(file);
      const media = {
        kind: 'image',
        bitmap,
        raw: null,
        linear: false,
        width: bitmap.width,
        height: bitmap.height,
        name: file.name,
        file,
        meta: { type: file.type, size: file.size },
        dispose: () => bitmap.close?.(),
      };
      this.current = media;
      this.studio.useImage(media);
      this.studio.toast(`LOADED IMAGE · ${file.name.toUpperCase()} (${bitmap.width}×${bitmap.height})`, 'info');
      return media;
    } catch (err) {
      console.error('[importer] failed to import', file?.name, err);
      this.studio.toast(`IMPORT FAILED — ${err.message}`, 'error');
      throw err;
    }
  }

  /** Handle a FileList (first goes into viewfinder; extras queue straight to Darkroom). */
  async importFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return [];
    const first = await this.importFile(files[0]);
    const results = [first];
    for (let i = 1; i < files.length; i++) {
      try {
        await this.enqueueExternalFile(files[i]);
      } catch (err) {
        console.warn('[importer] batch enqueue failed', files[i].name, err);
      }
    }
    return results;
  }

  /** Send an imported File directly into the Darkroom Developing Queue (preserving the raw original). */
  async enqueueExternalFile(file) {
    const state = this.studio.store.state;
    const core = state.app.core;
    const params = developParamsFor(state, core);
    const id = uid('itm');

    if (isVideoFile(file)) {
      const ext = file.name.split('.').pop()?.toLowerCase() || 'mp4';
      const rawKey = `raw/${id}.${ext}`;
      await this.studio.storage.putBlob(rawKey, file);
      const item = await this.studio.storage.put('items', {
        id,
        kind: 'video',
        core,
        name: file.name,
        imported: true,
        status: 'queued',
        params,
        blobs: { raw: rawKey },
        meta: { originalName: file.name, size: file.size, type: file.type },
      });
      return this.studio.queue.enqueue(item);
    }

    const ext = file.name.split('.').pop()?.toLowerCase() || 'png';
    const rawKey = `raw/${id}.${ext}`;
    await this.studio.storage.putBlob(rawKey, file);
    const item = await this.studio.storage.put('items', {
      id,
      kind: 'still',
      core,
      name: file.name,
      imported: true,
      rawIsDNG: isRawFile(file),
      status: 'queued',
      params,
      blobs: { raw: rawKey },
      meta: { originalName: file.name, size: file.size, type: file.type },
    });
    return this.studio.queue.enqueue(item);
  }

  async #loadVideo(file) {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.src = url;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.crossOrigin = 'anonymous';
    video.preload = 'auto';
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

    await new Promise((resolve, reject) => {
      const cleanup = () => {
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('error', onErr);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error('Could not decode video file'));
      };
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('error', onErr);
    });

    try {
      await video.play();
    } catch {
      /* autoplay fallback — user can click play */
    }

    let serial = 0;
    let rvfcId = 0;
    let lastTime = -1;
    const useRvfc = typeof video.requestVideoFrameCallback === 'function';
    if (useRvfc) {
      const tick = () => {
        serial++;
        rvfcId = video.requestVideoFrameCallback(tick);
      };
      rvfcId = video.requestVideoFrameCallback(tick);
    }

    return {
      kind: 'video',
      video,
      url,
      width: video.videoWidth || 1280,
      height: video.videoHeight || 720,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      name: file.name,
      file,
      pollFrame() {
        if (!useRvfc && video.readyState >= 2 && video.currentTime !== lastTime) {
          lastTime = video.currentTime;
          serial++;
        }
        return serial;
      },
      play: () => video.play().catch(() => {}),
      pause: () => video.pause(),
      togglePlay: () => (video.paused ? video.play().catch(() => {}) : video.pause()),
      seek: (sec) => {
        video.currentTime = Math.max(0, Math.min(video.duration || sec, sec));
        serial++;
      },
      dispose() {
        if (useRvfc && rvfcId) video.cancelVideoFrameCallback?.(rvfcId);
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.remove();
        URL.revokeObjectURL(url);
      },
    };
  }

  disposeCurrent() {
    if (!this.current) return;
    try {
      this.current.dispose?.();
    } catch {
      /* ignore */
    }
    this.current = null;
  }
}
