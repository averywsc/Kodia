/**
 * AANALOG STUDIO — EventBus
 * Minimal synchronous pub/sub for cross-module signalling (camera, gpu, queue, ui).
 * Wildcard listeners ('*') receive { type, payload }.
 */
export class EventBus {
  #listeners = new Map();

  on(type, fn) {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(fn);
    return () => this.off(type, fn);
  }

  once(type, fn) {
    const off = this.on(type, (payload) => {
      off();
      fn(payload);
    });
    return off;
  }

  off(type, fn) {
    const set = this.#listeners.get(type);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) this.#listeners.delete(type);
  }

  emit(type, payload) {
    const set = this.#listeners.get(type);
    if (set) for (const fn of Array.from(set)) this.#invoke(fn, payload, type);
    if (type !== '*') {
      const any = this.#listeners.get('*');
      if (any) for (const fn of Array.from(any)) this.#invoke(fn, { type, payload }, type);
    }
  }

  waitFor(type, { timeout = 0, filter = null } = {}) {
    return new Promise((resolve, reject) => {
      let timer = 0;
      const off = this.on(type, (payload) => {
        if (filter && !filter(payload)) return;
        off();
        if (timer) clearTimeout(timer);
        resolve(payload);
      });
      if (timeout > 0) {
        timer = setTimeout(() => {
          off();
          reject(new Error(`Timed out waiting for "${type}"`));
        }, timeout);
      }
    });
  }

  clear() {
    this.#listeners.clear();
  }

  #invoke(fn, payload, type) {
    try {
      fn(payload);
    } catch (err) {
      console.error(`[bus] listener for "${type}" threw`, err);
    }
  }
}
