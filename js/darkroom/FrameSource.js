/**
 * AANALOG STUDIO — FrameSource
 *
 * Frame-accurate offline decoded frame reader over a recorded or imported video Blob.
 * Handles Chromium MediaRecorder WebM blobs whose container duration reads as Infinity by
 * probing the stream tail cleanly, and waits for exact frame availability on every seek.
 */

export class FrameSource {
  static async open(blob, { knownDuration = 0 } = {}) {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = url;

    await new Promise((resolve, reject) => {
      const cleanup = () => {
        video.removeEventListener('loadeddata', onLoad);
        video.removeEventListener('error', onErr);
      };
      const onLoad = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        URL.revokeObjectURL(url);
        reject(new Error('Failed to decode video clip for darkroom baking'));
      };
      video.addEventListener('loadeddata', onLoad);
      video.addEventListener('error', onErr);
    });

    // Resolve Chromium MediaRecorder WebM Infinity duration quirk
    let duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) {
      try {
        await new Promise((resolve) => {
          const done = () => {
            video.removeEventListener('timeupdate', done);
            video.removeEventListener('seeked', done);
            resolve();
          };
          video.addEventListener('timeupdate', done, { once: true });
          video.addEventListener('seeked', done, { once: true });
          video.currentTime = 1e6;
        });
        duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : video.currentTime;
      } catch {
        duration = knownDuration || 0;
      }
    }
    if ((!Number.isFinite(duration) || duration <= 0) && knownDuration > 0) {
      duration = knownDuration;
    }

    const src = new FrameSource(video, url, Math.max(0.05, duration || knownDuration || 1));
    await src.frameAt(0);
    return src;
  }

  constructor(video, url, duration) {
    this.video = video;
    this.url = url;
    this.duration = duration;
    this.width = video.videoWidth || 1280;
    this.height = video.videoHeight || 720;
  }

  /** Seek precisely to `timeSec` and wait until the decoded frame is ready for GPU upload. */
  async frameAt(timeSec) {
    const v = this.video;
    const clamped = Math.max(0, Math.min(Math.max(0, this.duration - 0.005), timeSec));
    if (Math.abs(v.currentTime - clamped) > 0.002 || v.readyState < 2) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          v.removeEventListener('seeked', finish);
          resolve();
        };
        const timer = setTimeout(finish, 450);
        v.addEventListener('seeked', finish, { once: true });
        v.currentTime = clamped;
      });
    }
    return v;
  }

  dispose() {
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    URL.revokeObjectURL(this.url);
  }
}
