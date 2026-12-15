/**
 * AANALOG STUDIO — Storage Engine
 * 100 % on-device persistence. Zero network, zero accounts.
 *
 *   Records (items, cartridges, patches) and key/value state → IndexedDB
 *   Binary blobs (raw negatives, clips, developed prints, thumbs, charge snapshots)
 *        → OPFS via FileSystemWritableFileStream            (Chrome, Edge, Firefox, Safari 26+)
 *        → OPFS via a dedicated worker + SyncAccessHandle   (older Safari / WebKit)
 *        → IndexedDB 'blobs' store                          (anything else, or OPFS quota errors)
 *
 * Blob keys are slash-separated paths, e.g. 'raw/itm_abc.png', 'clips/clp_x.webm'.
 * Cross-tab changes are broadcast on a BroadcastChannel so multiple windows stay coherent.
 */

const DB_NAME = 'kodia-studio';
const DB_VERSION = 1;
const RECORD_STORES = ['items', 'cartridges', 'patches'];
const KV_STORE = 'kv';
const BLOB_STORE = 'blobs';
const OPFS_ROOT = 'kodia';

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  webm: 'video/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  json: 'application/json',
  dng: 'image/x-adobe-dng',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  bin: 'application/octet-stream',
  f16: 'application/octet-stream',
};

export function mimeFromKey(key) {
  const ext = String(key).split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function uid(prefix = 'id') {
  const r = crypto.getRandomValues(new Uint32Array(2));
  return `${prefix}_${Date.now().toString(36)}${r[0].toString(36)}${r[1].toString(36).slice(0, 4)}`;
}

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
  });
}

function splitKey(key) {
  const segs = String(key).split('/').filter(Boolean);
  if (!segs.length || segs.some((s) => s === '.' || s === '..')) throw new Error(`Invalid blob key "${key}"`);
  return segs;
}

// ─────────────────────────────── IndexedDB ───────────────────────────────

class IDB {
  static open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of RECORD_STORES) {
          if (!db.objectStoreNames.contains(name)) {
            const os = db.createObjectStore(name, { keyPath: 'id' });
            os.createIndex('createdAt', 'createdAt');
          }
        }
        if (!db.objectStoreNames.contains(KV_STORE)) db.createObjectStore(KV_STORE);
        if (!db.objectStoreNames.contains(BLOB_STORE)) db.createObjectStore(BLOB_STORE);
      };
      req.onsuccess = () => resolve(new IDB(req.result));
      req.onerror = () => reject(req.error);
      req.onblocked = () => console.warn('[storage] database upgrade blocked by another open tab');
    });
  }

  constructor(db) {
    this.db = db;
    db.onversionchange = () => db.close();
  }

  async get(store, key) {
    const tx = this.db.transaction(store, 'readonly');
    return promisify(tx.objectStore(store).get(key));
  }

  async put(store, value, key) {
    const tx = this.db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    if (key === undefined) os.put(value);
    else os.put(value, key);
    await txDone(tx);
  }

  async delete(store, key) {
    const tx = this.db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    await txDone(tx);
  }

  async getAll(store) {
    const tx = this.db.transaction(store, 'readonly');
    return promisify(tx.objectStore(store).getAll());
  }

  async keys(store) {
    const tx = this.db.transaction(store, 'readonly');
    return promisify(tx.objectStore(store).getAllKeys());
  }

  async clear(store) {
    const tx = this.db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    await txDone(tx);
  }
}

// ─────────────────────────────── OPFS ───────────────────────────────

const OPFS_WORKER_SOURCE = `
self.onmessage = async (event) => {
  const { id, op, root, segs, buffer } = event.data;
  try {
    let dir = await navigator.storage.getDirectory();
    dir = await dir.getDirectoryHandle(root, { create: true });
    for (let i = 0; i < segs.length - 1; i++) dir = await dir.getDirectoryHandle(segs[i], { create: true });
    const name = segs[segs.length - 1];
    if (op !== 'write') throw new Error('Unknown op ' + op);
    const file = await dir.getFileHandle(name, { create: true });
    const handle = await file.createSyncAccessHandle();
    try {
      const bytes = new Uint8Array(buffer);
      await handle.truncate(0);
      let written = 0;
      while (written < bytes.byteLength) {
        const n = await handle.write(bytes.subarray(written), { at: written });
        if (!n) throw new Error('Short write');
        written += n;
      }
      await handle.flush();
    } finally {
      await handle.close();
    }
    self.postMessage({ id, ok: true });
  } catch (error) {
    self.postMessage({ id, ok: false, error: String((error && error.message) || error) });
  }
};
`;

class OPFSBlobStore {
  static async create() {
    if (!navigator.storage?.getDirectory) return null;
    let base;
    try {
      const root = await navigator.storage.getDirectory();
      base = await root.getDirectoryHandle(OPFS_ROOT, { create: true });
    } catch (err) {
      console.warn('[storage] OPFS unavailable', err);
      return null;
    }
    const store = new OPFSBlobStore(base);
    const modes = [];
    if (typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype) modes.push('writable');
    if (typeof Worker !== 'undefined') modes.push('worker');
    for (const mode of modes) {
      store.mode = mode;
      try {
        const probe = new Uint8Array([0x41, 0x41, 0x4e]);
        await store.put('.probe', new Blob([probe]));
        const back = await store.get('.probe');
        if (!back || back.size !== probe.byteLength) throw new Error('OPFS probe size mismatch');
        await store.delete('.probe');
        return store;
      } catch (err) {
        console.warn(`[storage] OPFS mode "${mode}" failed probe`, err);
      }
    }
    store.dispose();
    return null;
  }

  #worker = null;
  #calls = new Map();
  #nextCall = 1;

  constructor(base) {
    this.base = base;
    this.mode = 'writable';
  }

  async #dirFor(segs, create) {
    let dir = this.base;
    for (let i = 0; i < segs.length - 1; i++) dir = await dir.getDirectoryHandle(segs[i], { create });
    return dir;
  }

  #ensureWorker() {
    if (this.#worker) return this.#worker;
    const url = URL.createObjectURL(new Blob([OPFS_WORKER_SOURCE], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = (event) => {
      const { id, ok, error } = event.data;
      const call = this.#calls.get(id);
      if (!call) return;
      this.#calls.delete(id);
      if (ok) call.resolve();
      else call.reject(new Error(error));
    };
    worker.onerror = (event) => {
      for (const call of this.#calls.values()) call.reject(new Error(event.message || 'OPFS worker error'));
      this.#calls.clear();
    };
    this.#worker = worker;
    return worker;
  }

  #workerCall(message, transfer) {
    const worker = this.#ensureWorker();
    const id = this.#nextCall++;
    return new Promise((resolve, reject) => {
      this.#calls.set(id, { resolve, reject });
      worker.postMessage({ ...message, id, root: OPFS_ROOT }, transfer);
    });
  }

  async put(key, blob) {
    const segs = splitKey(key);
    if (this.mode === 'writable') {
      const dir = await this.#dirFor(segs, true);
      const handle = await dir.getFileHandle(segs[segs.length - 1], { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (err) {
        try {
          await writable.abort();
        } catch {
          /* already closed */
        }
        throw err;
      }
      return;
    }
    const buffer = await blob.arrayBuffer();
    await this.#workerCall({ op: 'write', segs }, [buffer]);
  }

  async get(key) {
    const segs = splitKey(key);
    try {
      const dir = await this.#dirFor(segs, false);
      const handle = await dir.getFileHandle(segs[segs.length - 1]);
      return await handle.getFile();
    } catch (err) {
      if (err?.name === 'NotFoundError' || err?.name === 'TypeMismatchError') return null;
      throw err;
    }
  }

  async delete(key) {
    const segs = splitKey(key);
    try {
      const dir = await this.#dirFor(segs, false);
      await dir.removeEntry(segs[segs.length - 1]);
      return true;
    } catch (err) {
      if (err?.name === 'NotFoundError' || err?.name === 'TypeMismatchError') return false;
      throw err;
    }
  }

  async list(prefix = '') {
    const out = [];
    const walk = async (dir, path) => {
      for await (const [name, handle] of dir.entries()) {
        const key = path ? `${path}/${name}` : name;
        if (handle.kind === 'directory') await walk(handle, key);
        else if (key.startsWith(prefix)) out.push(key);
      }
    };
    await walk(this.base, '');
    return out;
  }

  async clear() {
    const names = [];
    for await (const [name] of this.base.entries()) names.push(name);
    for (const name of names) await this.base.removeEntry(name, { recursive: true });
  }

  dispose() {
    this.#worker?.terminate();
    this.#worker = null;
  }
}

// ─────────────────────────────── Public facade ───────────────────────────────

export class Storage {
  #urls = new Map();

  constructor(bus = null) {
    this.bus = bus;
    this.idb = null;
    this.opfs = null;
    this.backend = 'none';
    this.persisted = false;
    this.channel = null;
    this.ready = false;
  }

  async init() {
    if (typeof indexedDB === 'undefined') {
      throw new Error('IndexedDB unavailable — on-device persistence is impossible in this browser mode.');
    }
    this.idb = await IDB.open();
    this.opfs = await OPFSBlobStore.create().catch((err) => {
      console.warn('[storage] OPFS init failed, using IndexedDB blobs', err);
      return null;
    });
    this.backend = this.opfs ? (this.opfs.mode === 'writable' ? 'opfs' : 'opfs-worker') : 'idb';
    try {
      this.persisted = (await navigator.storage?.persisted?.()) ?? false;
    } catch {
      this.persisted = false;
    }
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel('kodia-studio');
      this.channel.onmessage = (event) => this.bus?.emit('storage:external', event.data);
    }
    this.ready = true;
    return this;
  }

  async requestPersistence() {
    try {
      if (navigator.storage?.persist) this.persisted = await navigator.storage.persist();
    } catch {
      /* user agent declined */
    }
    return this.persisted;
  }

  async estimate() {
    try {
      const { usage = 0, quota = 0 } = (await navigator.storage?.estimate?.()) ?? {};
      return { usage, quota, persisted: this.persisted, backend: this.backend };
    } catch {
      return { usage: 0, quota: 0, persisted: this.persisted, backend: this.backend };
    }
  }

  // ── records ──

  async put(store, record) {
    if (!record?.id) throw new Error(`Record for "${store}" requires an id`);
    const now = Date.now();
    const value = { createdAt: now, ...record, updatedAt: now };
    await this.idb.put(store, value);
    this.#notify(store, value.id, 'put');
    return value;
  }

  get(store, id) {
    return this.idb.get(store, id);
  }

  async getAll(store) {
    const all = await this.idb.getAll(store);
    return all.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  async patch(store, id, partial) {
    const current = await this.idb.get(store, id);
    if (!current) throw new Error(`No ${store} record "${id}"`);
    return this.put(store, { ...current, ...partial, id });
  }

  async delete(store, id) {
    await this.idb.delete(store, id);
    this.#notify(store, id, 'delete');
  }

  /** Delete a record and every blob it (or its clips) owns. */
  async deleteRecord(store, id) {
    const record = await this.idb.get(store, id);
    if (!record) return false;
    const keys = new Set();
    const collect = (blobs) => {
      if (!blobs) return;
      for (const key of Object.values(blobs)) if (typeof key === 'string' && key) keys.add(key);
    };
    collect(record.blobs);
    if (Array.isArray(record.clips)) record.clips.forEach((clip) => collect(clip.blobs));
    await Promise.all(Array.from(keys, (key) => this.deleteBlob(key).catch((err) => console.warn('[storage] blob delete failed', key, err))));
    await this.delete(store, id);
    return true;
  }

  // ── key / value ──

  kvGet(key) {
    return this.idb.get(KV_STORE, key);
  }

  kvSet(key, value) {
    return this.idb.put(KV_STORE, value, key);
  }

  kvDelete(key) {
    return this.idb.delete(KV_STORE, key);
  }

  // ── blobs ──

  async putBlob(key, blob) {
    splitKey(key);
    this.revokeURL(key);
    if (this.opfs) {
      try {
        await this.opfs.put(key, blob);
        await this.idb.delete(BLOB_STORE, key).catch(() => {});
        return { key, size: blob.size, type: blob.type || mimeFromKey(key), backend: this.backend };
      } catch (err) {
        console.warn('[storage] OPFS write failed, falling back to IndexedDB', key, err);
      }
    }
    await this.idb.put(BLOB_STORE, blob, key);
    return { key, size: blob.size, type: blob.type || mimeFromKey(key), backend: 'idb' };
  }

  async getBlob(key, type = null) {
    let blob = null;
    if (this.opfs) blob = await this.opfs.get(key);
    if (!blob) blob = (await this.idb.get(BLOB_STORE, key)) ?? null;
    if (!blob) return null;
    const wanted = type ?? mimeFromKey(key);
    return blob.type === wanted ? blob : new Blob([blob], { type: wanted });
  }

  async hasBlob(key) {
    return (await this.getBlob(key)) !== null;
  }

  async deleteBlob(key) {
    this.revokeURL(key);
    let removed = false;
    if (this.opfs) removed = (await this.opfs.delete(key)) || removed;
    await this.idb.delete(BLOB_STORE, key);
    return removed;
  }

  async blobURL(key, type = null) {
    const cached = this.#urls.get(key);
    if (cached) return cached;
    const blob = await this.getBlob(key, type);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this.#urls.set(key, url);
    return url;
  }

  revokeURL(key) {
    const url = this.#urls.get(key);
    if (url) {
      URL.revokeObjectURL(url);
      this.#urls.delete(key);
    }
  }

  async putFloat(key, floatArray, meta = {}) {
    const header = new TextEncoder().encode(JSON.stringify({ ...meta, length: floatArray.length }));
    const lenBytes = new Uint32Array([header.byteLength]);
    const pad = (4 - ((4 + header.byteLength) % 4)) % 4;
    const blob = new Blob([lenBytes, header, new Uint8Array(pad), floatArray.buffer.slice(floatArray.byteOffset, floatArray.byteOffset + floatArray.byteLength)]);
    return this.putBlob(key, blob);
  }

  async getFloat(key) {
    const blob = await this.getBlob(key, 'application/octet-stream');
    if (!blob) return null;
    const buffer = await blob.arrayBuffer();
    const headerLen = new Uint32Array(buffer, 0, 1)[0];
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLen)));
    const pad = (4 - ((4 + headerLen) % 4)) % 4;
    const data = new Float32Array(buffer, 4 + headerLen + pad, meta.length);
    return { meta, data };
  }

  // ── maintenance ──

  async wipe() {
    for (const key of Array.from(this.#urls.keys())) this.revokeURL(key);
    for (const store of [...RECORD_STORES, KV_STORE, BLOB_STORE]) await this.idb.clear(store);
    if (this.opfs) await this.opfs.clear();
    this.#notify('*', null, 'wipe');
  }

  #notify(store, id, op) {
    const message = { store, id, op, at: Date.now() };
    try {
      this.channel?.postMessage(message);
    } catch {
      /* channel closed */
    }
    this.bus?.emit('storage:changed', message);
  }
}
