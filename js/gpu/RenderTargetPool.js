/**
 * AANALOG STUDIO — RenderTargetPool
 *
 * Pooled framebuffer-backed textures keyed by (width, height, format, filter).
 *  - acquire()/release(): transient targets recycled every frame by the RenderGraph.
 *  - persistent(): named ping-pong pairs (Vidicon charge, AGC, meters) that survive graph
 *    rebuilds and are reallocated (and marked `fresh`) only when their size/format changes.
 *  - endFrame(): ages the free list and trims idle targets / enforces a VRAM budget.
 */

let NEXT_TARGET_ID = 1;

export class RenderTarget {
  constructor(gpu, width, height, format = 'rgba16f', filter = 'linear') {
    const gl = gpu.gl;
    this.id = NEXT_TARGET_ID++;
    this.gpu = gpu;
    this.width = width;
    this.height = height;
    this.format = gpu.resolveFormat(format);
    this.filter = filter;
    this.texture = gpu.createTexture({ width, height, format: this.format, filter });
    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      this.dispose();
      throw new Error(`Framebuffer incomplete (${this.format} ${width}×${height}) status 0x${status.toString(16)}`);
    }
    this.bytes = width * height * gpu.formats[this.format].bpp;
    this.lastUsed = 0;
  }

  get size() {
    return [this.width, this.height];
  }

  bind() {
    const gl = this.gpu.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
  }

  clear(r = 0, g = 0, b = 0, a = 0) {
    const gl = this.gpu.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(r, g, b, a);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  dispose() {
    const gl = this.gpu.gl;
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
    if (this.texture) this.gpu.deleteTexture(this.texture);
    this.fbo = null;
    this.texture = null;
  }
}

export class PingPong {
  constructor(gpu, name, width, height, format, filter) {
    this.name = name;
    this.a = new RenderTarget(gpu, width, height, format, filter);
    this.b = new RenderTarget(gpu, width, height, format, filter);
    this.read = this.a;
    this.write = this.b;
    this.fresh = true;
    this.frame = 0;
    this.clear();
  }

  get width() {
    return this.a.width;
  }

  get height() {
    return this.a.height;
  }

  get format() {
    return this.a.format;
  }

  get bytes() {
    return this.a.bytes * 2;
  }

  swap() {
    const t = this.read;
    this.read = this.write;
    this.write = t;
    this.fresh = false;
    this.frame++;
  }

  clear(r = 0, g = 0, b = 0, a = 0) {
    this.a.clear(r, g, b, a);
    this.b.clear(r, g, b, a);
    this.fresh = true;
    this.frame = 0;
  }

  dispose() {
    this.a.dispose();
    this.b.dispose();
  }
}

export class RenderTargetPool {
  constructor(gpu, { budgetBytes = null, maxIdleFrames = null } = {}) {
    const isMobile = typeof matchMedia !== 'undefined' && matchMedia('(max-width: 820px), (pointer: coarse)').matches;
    this.gpu = gpu;
    this.budgetBytes = budgetBytes ?? (isMobile ? 192 : 768) * 1024 * 1024;
    this.maxIdleFrames = maxIdleFrames ?? (isMobile ? 90 : 180);
    this.free = new Map();
    this.live = new Set();
    this.persist = new Map();
    this.frame = 0;
  }

  #key(w, h, format, filter) {
    return `${w}x${h}:${format}:${filter}`;
  }

  #create(width, height, format, filter) {
    try {
      return new RenderTarget(this.gpu, width, height, format, filter);
    } catch (err) {
      if (format !== 'rgba8') {
        console.warn(`[pool] ${format} target failed, degrading to rgba8`, err);
        return new RenderTarget(this.gpu, width, height, 'rgba8', filter);
      }
      throw err;
    }
  }

  acquire(width, height, format = 'rgba16f', filter = 'linear') {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const fmt = this.gpu.resolveFormat(format);
    const key = this.#key(w, h, fmt, filter);
    const list = this.free.get(key);
    let rt = list && list.length ? list.pop() : null;
    if (!rt) rt = this.#create(w, h, fmt, filter);
    rt.poolKey = key;
    rt.lastUsed = this.frame;
    this.live.add(rt);
    return rt;
  }

  release(rt) {
    if (!rt || !this.live.has(rt)) return;
    this.live.delete(rt);
    rt.lastUsed = this.frame;
    const key = rt.poolKey ?? this.#key(rt.width, rt.height, rt.format, rt.filter);
    let list = this.free.get(key);
    if (!list) {
      list = [];
      this.free.set(key, list);
    }
    list.push(rt);
  }

  persistent(name, width, height, format = 'rgba16f', filter = 'linear') {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const fmt = this.gpu.resolveFormat(format);
    let pp = this.persist.get(name);
    if (pp && (pp.width !== w || pp.height !== h || pp.format !== fmt)) {
      pp.dispose();
      pp = null;
    }
    if (!pp) {
      pp = new PingPong(this.gpu, name, w, h, fmt, filter);
      this.persist.set(name, pp);
    }
    return pp;
  }

  peekPersistent(name) {
    return this.persist.get(name) ?? null;
  }

  resetPersistent(name) {
    const pp = this.persist.get(name);
    if (pp) pp.clear();
  }

  dropPersistent(name) {
    const pp = this.persist.get(name);
    if (!pp) return;
    pp.dispose();
    this.persist.delete(name);
  }

  endFrame() {
    this.frame++;
    if (this.frame % 30 !== 0) return;
    let freeBytes = 0;
    const candidates = [];
    for (const [key, list] of this.free) {
      for (let i = list.length - 1; i >= 0; i--) {
        const rt = list[i];
        if (this.frame - rt.lastUsed > this.maxIdleFrames) {
          rt.dispose();
          list.splice(i, 1);
        } else {
          freeBytes += rt.bytes;
          candidates.push(rt);
        }
      }
      if (!list.length) this.free.delete(key);
    }
    const total = freeBytes + this.#liveBytes() + this.#persistBytes();
    if (total <= this.budgetBytes) return;
    candidates.sort((a, b) => a.lastUsed - b.lastUsed);
    let excess = total - this.budgetBytes;
    for (const rt of candidates) {
      if (excess <= 0) break;
      const list = this.free.get(rt.poolKey);
      const idx = list ? list.indexOf(rt) : -1;
      if (idx >= 0) {
        list.splice(idx, 1);
        if (!list.length) this.free.delete(rt.poolKey);
        excess -= rt.bytes;
        rt.dispose();
      }
    }
  }

  #liveBytes() {
    let n = 0;
    for (const rt of this.live) n += rt.bytes;
    return n;
  }

  #persistBytes() {
    let n = 0;
    for (const pp of this.persist.values()) n += pp.bytes;
    return n;
  }

  stats() {
    let freeCount = 0;
    let freeBytes = 0;
    for (const list of this.free.values()) {
      freeCount += list.length;
      for (const rt of list) freeBytes += rt.bytes;
    }
    return {
      live: this.live.size,
      free: freeCount,
      persistent: this.persist.size,
      bytes: this.#liveBytes() + freeBytes + this.#persistBytes(),
    };
  }

  /** Forget every GL object without deleting (used after context loss). */
  invalidate() {
    this.free.clear();
    this.live.clear();
    this.persist.clear();
  }

  dispose() {
    for (const list of this.free.values()) list.forEach((rt) => rt.dispose());
    for (const rt of this.live) rt.dispose();
    for (const pp of this.persist.values()) pp.dispose();
    this.invalidate();
  }
}
