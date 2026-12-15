/**
 * AANALOG STUDIO — Store
 * Immutable, path-addressed reactive state container.
 *
 *  - Structural sharing: set('film.halation', 1.2) copies only the spine of the path, so
 *    reference equality is a valid change test at every level (subscribers compare by Object.is).
 *  - Subscribers listen to a path; they are notified when that path, any ancestor, or any
 *    descendant changes AND the value at their path actually changed.
 *  - batch() coalesces notifications; re-entrant sets during notification are queued, not recursed.
 *  - hydrate()/attachPersistence() mirror chosen subtrees into Storage's kv store with a
 *    schema-safe deep merge (unknown keys dropped, new default keys preserved).
 */

const pathCache = new Map();

export function parsePath(path) {
  if (path === '' || path == null) return [];
  let keys = pathCache.get(path);
  if (!keys) {
    keys = String(path)
      .split('.')
      .map((k) => (/^\d+$/.test(k) ? Number(k) : k));
    pathCache.set(path, keys);
  }
  return keys;
}

export function getIn(obj, keys) {
  let cur = obj;
  for (let i = 0; i < keys.length; i++) {
    if (cur == null) return undefined;
    cur = cur[keys[i]];
  }
  return cur;
}

function setIn(obj, keys, index, value) {
  if (index === keys.length) return value;
  const key = keys[index];
  const src = obj ?? (typeof key === 'number' ? [] : {});
  const cur = src[key];
  const next = setIn(cur, keys, index + 1, value);
  if (Object.is(cur, next) && key in src) return src;
  const copy = Array.isArray(src) ? src.slice() : { ...src };
  copy[key] = next;
  return copy;
}

const isPlainObject = (v) =>
  v !== null && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/**
 * Merge a persisted value over the current default, keeping only keys known to the schema.
 * Arrays and primitives are replaced wholesale when types match.
 */
export function deepMergeSchema(defaults, stored) {
  if (stored === undefined) return defaults;
  if (isPlainObject(defaults)) {
    if (!isPlainObject(stored)) return defaults;
    const out = {};
    for (const key of Object.keys(defaults)) out[key] = deepMergeSchema(defaults[key], stored[key]);
    return out;
  }
  if (Array.isArray(defaults)) return Array.isArray(stored) ? stored : defaults;
  if (defaults === null) return stored;
  return typeof stored === typeof defaults ? stored : defaults;
}

function related(a, b) {
  if (a === '' || b === '' || a === b) return true;
  return b.startsWith(a + '.') || a.startsWith(b + '.');
}

export class Store {
  #state;
  #subs = new Set();
  #pending = null;
  #depth = 0;
  #flushing = false;
  #persist = null;
  #timers = new Map();

  constructor(initialState) {
    this.#state = initialState;
    this.version = 0;
  }

  get state() {
    return this.#state;
  }

  get(path = '') {
    return getIn(this.#state, parsePath(path));
  }

  set(path, value) {
    const keys = parsePath(path);
    const next = setIn(this.#state, keys, 0, value);
    if (next === this.#state) return false;
    this.#state = next;
    this.version++;
    this.#queue(path || '');
    return true;
  }

  update(path, fn) {
    return this.set(path, fn(this.get(path)));
  }

  merge(path, partial) {
    let changed = false;
    this.batch(() => {
      for (const [key, value] of Object.entries(partial)) {
        changed = this.set(path ? `${path}.${key}` : key, value) || changed;
      }
    });
    return changed;
  }

  toggle(path) {
    const next = !this.get(path);
    this.set(path, next);
    return next;
  }

  batch(fn) {
    this.#depth++;
    try {
      return fn();
    } finally {
      this.#depth--;
      if (this.#depth === 0) this.#flush();
    }
  }

  subscribe(path, callback, { immediate = false } = {}) {
    const keys = parsePath(path);
    const sub = { path: path || '', keys, callback, last: getIn(this.#state, keys) };
    this.#subs.add(sub);
    if (immediate) {
      try {
        callback(sub.last, sub.path);
      } catch (err) {
        console.error(`[store] immediate subscriber for "${sub.path}" threw`, err);
      }
    }
    return () => this.#subs.delete(sub);
  }

  /** Subscribe to several paths with one callback; returns a single unsubscribe. */
  subscribeMany(paths, callback, options) {
    const offs = paths.map((p) => this.subscribe(p, () => callback(this.#state), options));
    return () => offs.forEach((off) => off());
  }

  #queue(path) {
    (this.#pending ??= new Set()).add(path);
    if (this.#depth === 0 && !this.#flushing) this.#flush();
  }

  #flush() {
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      while (this.#pending) {
        const changed = Array.from(this.#pending);
        this.#pending = null;
        for (const sub of Array.from(this.#subs)) {
          if (!this.#subs.has(sub)) continue;
          let hit = false;
          for (let i = 0; i < changed.length; i++) {
            if (related(sub.path, changed[i])) {
              hit = true;
              break;
            }
          }
          if (!hit) continue;
          const value = getIn(this.#state, sub.keys);
          if (Object.is(value, sub.last)) continue;
          sub.last = value;
          try {
            sub.callback(value, sub.path);
          } catch (err) {
            console.error(`[store] subscriber for "${sub.path}" threw`, err);
          }
        }
      }
    } finally {
      this.#flushing = false;
    }
  }

  // ───────────────────────── persistence ─────────────────────────

  async hydrate(storage, paths) {
    const values = await Promise.all(
      paths.map((p) =>
        storage.kvGet(`state:${p}`).catch((err) => {
          console.warn(`[store] failed to read persisted "${p}"`, err);
          return undefined;
        })
      )
    );
    this.batch(() => {
      paths.forEach((p, i) => {
        if (values[i] !== undefined) this.set(p, deepMergeSchema(this.get(p), values[i]));
      });
    });
  }

  attachPersistence(storage, paths, { debounce = 350 } = {}) {
    this.detachPersistence();
    const offs = paths.map((p) =>
      this.subscribe(p, () => {
        clearTimeout(this.#timers.get(p));
        this.#timers.set(
          p,
          setTimeout(() => {
            this.#timers.delete(p);
            this.#save(p);
          }, debounce)
        );
      })
    );
    this.#persist = { storage, paths, offs };
  }

  detachPersistence() {
    if (!this.#persist) return;
    this.#persist.offs.forEach((off) => off());
    this.flushPersistence();
    this.#persist = null;
  }

  /** Write any debounced-but-unsaved paths immediately (call on pagehide). */
  flushPersistence() {
    if (!this.#persist) return;
    for (const [p, timer] of this.#timers) {
      clearTimeout(timer);
      this.#save(p);
    }
    this.#timers.clear();
  }

  #save(path) {
    if (!this.#persist) return;
    this.#persist.storage.kvSet(`state:${path}`, this.get(path)).catch((err) => {
      console.warn(`[store] failed to persist "${path}"`, err);
    });
  }
}
