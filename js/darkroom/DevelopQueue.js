/**
 * AANALOG STUDIO — Asynchronous Darkroom Developing Queue
 *
 * Persists queued stills & reels across reloads, simulates realistic chemical developing timers
 * (20s per still, 30s per reel) with an instant Fast Develop bypass switch, and handles
 * non-destructive Re-Develop jobs from the Light Table at full resolution.
 */
import { DEVELOP } from '../core/Presets.js';
import { Developer } from './Developer.js';

export class DevelopQueue {
  #timer = 0;
  #running = null;
  #bakeProgress = 0;

  constructor(studio) {
    this.studio = studio;
    this.developer = new Developer(studio);
    this.order = []; // queued item ids in FIFO order
  }

  async init() {
    const items = await this.studio.storage.getAll('items');
    // Resume any interrupted 'developing' or 'queued' items cleanly after reload
    for (const item of items) {
      if (item.status === 'developing') {
        await this.studio.storage.patch('items', item.id, { status: 'queued' });
        this.order.push(item.id);
      } else if (item.status === 'queued') {
        this.order.push(item.id);
      }
    }

    this.studio.store.subscribe('app.fastDevelop', (fast) => {
      if (fast) this.fastDevelopAll();
    });

    this.#syncStore();
    this.#startTicker();
    return this.order.length;
  }

  async enqueue(item) {
    const fast = !!this.studio.store.get('app.fastDevelop');
    const isReel = item.kind === 'reel' || item.kind === 'video';
    const waitMs = fast ? 0 : (isReel ? DEVELOP.reelSeconds : DEVELOP.stillSeconds) * 1000;
    const now = Date.now();
    const updated = await this.studio.storage.patch('items', item.id, {
      status: 'queued',
      queuedAt: now,
      developDurationMs: waitMs,
      developReadyAt: now + waitMs,
      error: null,
    });
    if (!this.order.includes(item.id)) this.order.push(item.id);
    this.#syncStore();
    this.#tick();
    this.studio.bus.emit('queue:enqueued', updated);
    return updated;
  }

  /** Bypass chemical timer for one specific item or every queued item. */
  async fastDevelopAll(itemId = null) {
    const now = Date.now();
    const targets = itemId ? [itemId] : [...this.order];
    for (const id of targets) {
      const rec = await this.studio.storage.get('items', id);
      if (rec && rec.status === 'queued') {
        await this.studio.storage.patch('items', id, { developReadyAt: now, developDurationMs: 0 });
      }
    }
    this.#tick();
  }

  /**
   * Non-destructive Re-Develop from the Light Table: runs immediately at full resolution
   * against the preserved raw negative/clips without waiting on the 20s/30s chemical timer.
   */
  async redevelop(itemId, newParams, { onProgress = null } = {}) {
    const item = await this.studio.storage.get('items', itemId);
    if (!item) throw new Error('Item not found');

    const prevStatus = item.status;
    await this.studio.storage.patch('items', itemId, { params: newParams, status: 'developing', error: null });
    this.#running = itemId;
    this.#bakeProgress = 0;
    this.#syncStore();

    try {
      const isReel = item.kind === 'reel' || item.kind === 'video';
      const result = isReel
        ? await this.developer.developReel(item, newParams, {
            onProgress: (p) => {
              this.#bakeProgress = p;
              this.#syncStore();
              onProgress?.(p);
            },
          })
        : await this.developer.developStill(item, newParams, {
            onProgress: (p) => {
              this.#bakeProgress = p;
              this.#syncStore();
              onProgress?.(p);
            },
          });

      const finished = await this.studio.storage.patch('items', itemId, {
        status: 'ready',
        params: newParams,
        blobs: result.blobs,
        width: result.width,
        height: result.height,
        duration: result.duration ?? item.duration,
        developedAt: result.developedAt,
        error: null,
      });
      this.studio.audio.playDevelopReady();
      this.studio.bus.emit('queue:ready', finished);
      return finished;
    } catch (err) {
      console.error('[queue] redevelop failed', itemId, err);
      await this.studio.storage.patch('items', itemId, { status: prevStatus === 'ready' ? 'ready' : 'error', error: err.message });
      this.studio.toast(`RE-DEVELOP FAILED — ${err.message}`, 'error');
      throw err;
    } finally {
      this.#running = null;
      this.#bakeProgress = 0;
      this.#syncStore();
    }
  }

  onGPURecovered() {
    this.#tick();
  }

  #startTicker() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = setInterval(() => this.#tick(), 250);
  }

  async #tick() {
    if (!this.order.length) {
      if (!this.#running) this.#syncStore();
      return;
    }
    if (this.#running || this.studio.gpu?.isLost()) {
      this.#syncStore();
      return;
    }

    const nextId = this.order[0];
    const item = await this.studio.storage.get('items', nextId);
    if (!item || item.status === 'ready') {
      this.order.shift();
      this.#syncStore();
      return;
    }

    const now = Date.now();
    const fast = !!this.studio.store.get('app.fastDevelop');
    const readyAt = fast ? 0 : (item.developReadyAt ?? 0);

    if (now < readyAt) {
      // Still steeping in the virtual darkroom chemical bath — update countdown progress
      const dur = Math.max(1, item.developDurationMs || 1);
      const elapsed = dur - (readyAt - now);
      this.#bakeProgress = Math.max(0, Math.min(0.85, (elapsed / dur) * 0.85));
      this.#syncStore();
      return;
    }

    // Timer elapsed -> bake on GPU now!
    this.#running = nextId;
    this.#bakeProgress = 0.85;
    await this.studio.storage.patch('items', nextId, { status: 'developing' });
    this.#syncStore();

    try {
      const isReel = item.kind === 'reel' || item.kind === 'video';
      const result = isReel
        ? await this.developer.developReel(item, item.params, {
            onProgress: (p) => {
              this.#bakeProgress = 0.85 + p * 0.15;
              this.#syncStore();
            },
          })
        : await this.developer.developStill(item, item.params, {
            onProgress: (p) => {
              this.#bakeProgress = 0.85 + p * 0.15;
              this.#syncStore();
            },
          });

      const finished = await this.studio.storage.patch('items', nextId, {
        status: 'ready',
        blobs: result.blobs,
        width: result.width,
        height: result.height,
        duration: result.duration ?? item.duration,
        developedAt: result.developedAt,
        error: null,
      });

      this.order = this.order.filter((id) => id !== nextId);
      this.studio.audio.playDevelopReady();
      this.studio.toast(`${isReel ? 'REEL' : 'NEGATIVE'} DEVELOPED · READY ON LIGHT TABLE`, 'info');
      this.studio.bus.emit('queue:ready', finished);
    } catch (err) {
      console.error('[queue] develop failed', nextId, err);
      await this.studio.storage.patch('items', nextId, { status: 'error', error: err.message });
      this.order = this.order.filter((id) => id !== nextId);
      this.studio.toast(`DARKROOM FAULT — ${err.message}`, 'error');
    } finally {
      this.#running = null;
      this.#bakeProgress = 0;
      this.#syncStore();
    }
  }

  #syncStore() {
    this.studio.store.merge('queue', {
      pending: this.order.length,
      developing: this.#running ?? (this.order[0] ?? null),
      progress: Math.round(this.#bakeProgress * 100) / 100,
      order: this.order.slice(),
    });
  }

  dispose() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = 0;
  }
}
