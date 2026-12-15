/**
 * AANALOG STUDIO — Super 8 Cartridge Manager
 *
 * Manages persistent virtual 50ft Super 8 cartridges (2,700 frames = 2m 30s at 18 fps, plus an
 * Unlimited Cartridge Pro toggle). Multiple clips recorded onto an active cartridge stitch
 * seamlessly into one continuous reel with unbroken overscan, weave, grain, and a single
 * 15-frame hand-scratched emulsion countdown leader at frame 0 (never repeated mid-roll).
 */
import { CARTRIDGE, formatFootage } from '../core/Presets.js';
import { developParamsFor } from '../core/State.js';
import { uid } from '../core/Storage.js';

export class CartridgeManager {
  constructor(studio) {
    this.studio = studio;
    this.active = null;
  }

  async init() {
    const all = await this.studio.storage.getAll('cartridges');
    const savedId = this.studio.store.get('super8.cartridgeId');
    let loaded =
      all.find((c) => c.id === savedId && c.status === 'loaded') ??
      all.find((c) => c.status === 'loaded') ??
      null;

    if (!loaded) {
      loaded = await this.#createCartridge(this.studio.store.get('super8.stock'));
    }
    this.active = loaded;
    this.#syncStore();

    this.studio.store.subscribe('super8.unlimited', () => this.#syncStore());
    this.studio.store.subscribe('super8.stock', (stock) => {
      if (this.active && this.active.clips.length === 0 && this.active.stock !== stock) {
        this.active.stock = stock;
        this.studio.storage.put('cartridges', this.active).catch(() => {});
        this.#syncStore();
      }
    });
    return this.active;
  }

  async #createCartridge(stock) {
    const cart = {
      id: uid('crt'),
      status: 'loaded', // 'loaded' | 'developed'
      stock: stock || 'reverie100d',
      usedFrames: 0,
      capacityFrames: CARTRIDGE.capacityFrames,
      leaderPending: true,
      clips: [],
      createdAt: Date.now(),
    };
    await this.studio.storage.put('cartridges', cart);
    this.studio.store.set('super8.cartridgeId', cart.id);
    return cart;
  }

  remainingFrames(liveClipFrames = 0) {
    const unlimited = !!this.studio.store.get('super8.unlimited');
    if (unlimited) return Infinity;
    const used = (this.active?.usedFrames ?? 0) + liveClipFrames;
    return Math.max(0, (this.active?.capacityFrames ?? CARTRIDGE.capacityFrames) - used);
  }

  isFull(liveClipFrames = 0) {
    return this.remainingFrames(liveClipFrames) <= 0;
  }

  /** Update live footage readout while a clip is actively being recorded. */
  previewLiveFrames(liveClipFrames) {
    if (!this.active) return;
    const unlimited = !!this.studio.store.get('super8.unlimited');
    const totalUsed = this.active.usedFrames + Math.max(0, Math.floor(liveClipFrames));
    const rem = Math.max(0, this.active.capacityFrames - totalUsed);
    this.studio.store.merge('cartridge', {
      usedFrames: totalUsed,
      unlimited,
      footage: unlimited ? 'UNLIM' : formatFootage(rem),
    });
  }

  /** Persist a newly recorded raw clip onto the active cartridge. */
  async appendClip({ videoBlob, audioBlob = null, thumbBlob = null, frames, duration, captureFps, slowmo, width, height }) {
    if (!this.active) await this.init();
    const clipId = uid('clp');
    const vidExt = /mp4/i.test(videoBlob?.type || '') ? 'mp4' : 'webm';
    const videoKey = `clips/${clipId}.${vidExt}`;
    await this.studio.storage.putBlob(videoKey, videoBlob);

    let audioKey = null;
    if (audioBlob && audioBlob.size > 0) {
      audioKey = `clips/${clipId}.audio.webm`;
      await this.studio.storage.putBlob(audioKey, audioBlob);
    }

    let thumbKey = null;
    if (thumbBlob && thumbBlob.size > 0) {
      thumbKey = `thumb/${clipId}.jpg`;
      await this.studio.storage.putBlob(thumbKey, thumbBlob);
    }

    const startFrame = this.active.usedFrames;
    const isFirstClip = this.active.clips.length === 0;
    const clip = {
      id: clipId,
      startFrame,
      frames: Math.max(1, Math.round(frames)),
      duration: Math.max(0.05, duration),
      captureFps: captureFps || 30,
      slowmo: !!slowmo,
      width: width || 1280,
      height: height || 960,
      blobs: {
        video: videoKey,
        ...(audioKey ? { audio: audioKey } : {}),
        ...(thumbKey ? { thumb: thumbKey } : {}),
      },
      createdAt: Date.now(),
    };

    this.active = {
      ...this.active,
      usedFrames: this.active.usedFrames + clip.frames,
      leaderPending: isFirstClip ? false : this.active.leaderPending,
      clips: [...this.active.clips, clip],
    };
    await this.studio.storage.put('cartridges', this.active);
    this.#syncStore();
    this.studio.bus.emit('cartridge:clip', { cartridge: this.active, clip });
    return clip;
  }

  /**
   * Eject the active cartridge, bundle all stitched clips into one Darkroom Reel item,
   * enqueue it for developing, and snap a fresh 50ft cartridge into the camera gate.
   */
  async ejectAndDevelop() {
    if (!this.active || this.active.clips.length === 0) {
      this.studio.toast('CARTRIDGE IS UNEXPOSED — RECORD AT LEAST ONE CLIP FIRST', 'warn');
      return null;
    }
    if (this.studio.store.get('capture.recording')) {
      this.studio.toast('STOP RECORDING BEFORE EJECTING CARTRIDGE', 'warn');
      return null;
    }

    const cart = this.active;
    const state = this.studio.store.state;
    const params = developParamsFor(state, 'super8');
    // Lock stock to the cartridge's loaded emulsion
    params.super8.stock = cart.stock;

    const itemId = uid('rel');
    const totalFrames = cart.clips.reduce((acc, c) => acc + c.frames, 0);
    const firstClip = cart.clips[0];

    const item = await this.studio.storage.put('items', {
      id: itemId,
      kind: 'reel',
      core: 'super8',
      cartridgeId: cart.id,
      name: `S8 REEL · ${cart.stock.toUpperCase()}`,
      status: 'queued',
      params,
      clips: cart.clips.map((c) => ({ ...c, blobs: { ...c.blobs } })),
      blobs: {
        raw: firstClip.blobs.video,
        ...(firstClip.blobs.thumb ? { thumb: firstClip.blobs.thumb } : {}),
      },
      meta: {
        stock: cart.stock,
        clipCount: cart.clips.length,
        totalFrames,
        fps: params.super8.fps,
        hasLeader: true,
        width: firstClip.width,
        height: firstClip.height,
      },
    });

    // Archive cartridge metadata (ownership of clip blobs transfers to the reel item)
    await this.studio.storage.put('cartridges', {
      ...cart,
      status: 'developed',
      itemId,
      clips: [],
    });

    this.studio.audio.playCartridgeLatch();
    this.active = await this.#createCartridge(this.studio.store.get('super8.stock'));
    this.#syncStore();

    await this.studio.queue.enqueue(item);
    this.studio.toast(`CARTRIDGE SENT TO DARKROOM (${cart.clips.length} CLIPS · ${formatFootage(totalFrames)})`, 'info');
    return item;
  }

  /** Discard an unexposed/unwanted cartridge and load a fresh 50ft roll. */
  async discardAndReload() {
    if (this.studio.store.get('capture.recording')) return null;
    if (this.active) {
      await this.studio.storage.deleteRecord('cartridges', this.active.id);
    }
    this.studio.audio.playCartridgeLatch();
    this.active = await this.#createCartridge(this.studio.store.get('super8.stock'));
    this.#syncStore();
    this.studio.toast('FRESH 50FT SUPER 8 CARTRIDGE LOADED', 'info');
    return this.active;
  }

  #syncStore() {
    if (!this.active) return;
    const unlimited = !!this.studio.store.get('super8.unlimited');
    const rem = Math.max(0, this.active.capacityFrames - this.active.usedFrames);
    this.studio.store.merge('cartridge', {
      id: this.active.id,
      stock: this.active.stock,
      usedFrames: this.active.usedFrames,
      capacityFrames: this.active.capacityFrames,
      unlimited,
      clips: this.active.clips.length,
      leaderPending: this.active.leaderPending,
      footage: unlimited ? 'UNLIM' : formatFootage(rem),
    });
  }
}
