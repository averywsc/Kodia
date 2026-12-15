/**
 * AANALOG STUDIO — RenderGraph
 *
 * A linear, declarative multi-pass graph over pooled RGBA16F targets.
 *
 *   graph.addPass({
 *     name:     'film.develop',
 *     program:  'filmDevelop' | { name, defines },
 *     inputs:   { u_image: 'linear', u_halo: 'halo', u_prev: '@charge' },
 *     output:   'filmPositive' | '@charge',           // '@' = persistent ping-pong
 *     size:     'source' | [w,h] | { of:'linear', scale:.5 } | (ctx, graph) => [w,h],
 *     format:   'rgba16f', filter: 'linear',
 *     uniforms: (ctx, graph) => ({ u_strength: 1 }),   // or a plain object
 *     enabled:  (ctx, graph) => bool,                  // disabled → black, or alias `passthrough`
 *     passthrough: 'linear',
 *     keep:     false,                                 // retain after the frame (present/readback)
 *     blend:    null | 'add' | 'alpha' | 'premultiplied',
 *     clear:    null | [r,g,b,a],
 *   });
 *
 * Resource lifetimes are computed at compile(): a transient target returns to the pool right
 * after its last consumer runs (ref-counted, so passthrough aliases are safe). Persistent
 * '@name' outputs write into the pair's `write` side and swap automatically after the pass;
 * any later '@name' read in the same frame sees the fresh result.
 *
 * Standard uniforms set on every draw when declared by the program:
 *   u_resolution, u_texel (output), u_time, u_dt, u_frame, u_historyValid,
 *   and `<sampler>Size` (vec2) for every bound input.
 */

const isPersistent = (name) => typeof name === 'string' && name.charCodeAt(0) === 64; /* '@' */
const persistentKey = (name) => name.slice(1);

function normalizeInputs(inputs) {
  if (!inputs) return [];
  const entries = Array.isArray(inputs)
    ? inputs.map((name, i) => [i === 0 ? 'u_image' : `u_input${i}`, name])
    : Object.entries(inputs);
  return entries.map(([uniform, name]) => ({ uniform, name, sizeUniform: `${uniform}Size` }));
}

function normalizeProgram(program, defines) {
  if (typeof program === 'string') return { name: program, defines: defines ?? null };
  return { name: program.name, defines: program.defines ?? defines ?? null };
}

export class RenderGraph {
  #textures = new Map();
  #warned = new Set();
  #keepSet = new Set();

  constructor(gpu, pool, library, { label = 'graph' } = {}) {
    this.gpu = gpu;
    this.pool = pool;
    this.library = library;
    this.label = label;
    this.width = 1;
    this.height = 1;
    this.passes = [];
    this.compiled = false;
    this.externals = new Map();
    this.bound = new Map();
    this.kept = new Map();
    this.refs = new Map();
    this.lastUse = new Map();
    this.extraKeep = new Set();
    this.presentRect = { x: 0, y: 0, w: 0, h: 0, cw: 0, ch: 0 };
    this.stats = { passes: 0, drawn: 0, cpuMs: 0 };
  }

  get gl() {
    return this.gpu.gl;
  }

  setSize(width, height) {
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
  }

  reset() {
    this.#releaseAll();
    this.passes = [];
    this.extraKeep.clear();
    this.compiled = false;
  }

  // ───────────────────────────── building ─────────────────────────────

  addPass(def) {
    if (!def?.name) throw new Error(`[graph:${this.label}] pass requires a name`);
    if (!def.program) throw new Error(`[graph:${this.label}] pass "${def.name}" requires a program`);
    const pass = {
      name: def.name,
      program: normalizeProgram(def.program, def.defines),
      inputs: normalizeInputs(def.inputs),
      output: def.output === undefined ? def.name : def.output,
      size: def.size ?? 'source',
      format: def.format ?? 'rgba16f',
      filter: def.filter ?? 'linear',
      uniforms: def.uniforms ?? null,
      enabled: def.enabled ?? null,
      passthrough: def.passthrough ?? null,
      keep: !!def.keep,
      blend: def.blend ?? null,
      clear: def.clear ?? null,
      index: this.passes.length,
    };
    if (!pass.output) throw new Error(`[graph:${this.label}] pass "${pass.name}" requires an output`);
    this.passes.push(pass);
    this.compiled = false;
    return pass;
  }

  /**
   * Dual-filter (Kawase) pyramid: `levels` half-resolution downsamples then an upsample chain
   * that accumulates   Σ wᵢ · up(downᵢ)   and normalises by Σ wᵢ at the top level.
   * Output resolution = half the input. Wide scatter (halation, gate bloom, tube glow) costs
   * roughly 1.33× a single half-res pass regardless of radius.
   */
  addPyramid({
    name,
    input,
    output = null,
    levels = 5,
    format = 'rgba16f',
    weights = null,
    radius = 1,
    enabled = null,
    minSize = 2,
    downProgram = 'kawaseDown',
    upProgram = 'kawaseUp',
  }) {
    const n = Math.max(1, Math.min(8, Math.round(levels)));
    const outName = output ?? name;
    const radiusAt = (ctx, i) => (typeof radius === 'function' ? radius(ctx, i) : radius);
    const weightsAt = (ctx) => {
      const w = typeof weights === 'function' ? weights(ctx, n) : weights;
      if (Array.isArray(w) && w.length >= n) return w;
      return new Array(n).fill(1);
    };
    const down = [];
    for (let i = 0; i < n; i++) {
      const src = i === 0 ? input : down[i - 1];
      const out = n === 1 ? outName : `${name}.down${i}`;
      down.push(out);
      this.addPass({
        name: `${name}.down${i}`,
        output: out,
        program: downProgram,
        inputs: { u_src: src },
        size: (ctx, g) => {
          const [w, h] = g.sizeOf(src);
          return [Math.max(minSize, Math.ceil(w / 2)), Math.max(minSize, Math.ceil(h / 2))];
        },
        format,
        enabled,
        uniforms: (ctx) => ({ u_radius: radiusAt(ctx, i), u_level: i }),
      });
    }
    if (n === 1) return outName;
    let prev = down[n - 1];
    for (let i = n - 2; i >= 0; i--) {
      const out = i === 0 ? outName : `${name}.up${i}`;
      const first = i === n - 2;
      const level = i;
      this.addPass({
        name: `${name}.up${i}`,
        output: out,
        program: upProgram,
        inputs: { u_src: prev, u_base: down[i] },
        size: { of: down[i] },
        format,
        enabled,
        uniforms: (ctx) => {
          const w = weightsAt(ctx);
          let sum = 0;
          for (let k = 0; k < n; k++) sum += w[k];
          return {
            u_weight: w[level],
            u_srcWeight: first ? w[n - 1] : 1.0,
            u_norm: level === 0 && sum > 0 ? 1 / sum : 1.0,
            u_radius: radiusAt(ctx, level),
            u_level: level,
          };
        },
      });
      prev = out;
    }
    return outName;
  }

  setExternal(name, texture, width, height) {
    this.externals.set(name, { texture, width, height, target: null });
  }

  removeExternal(name) {
    this.externals.delete(name);
  }

  /** Retain named resources after execute() (for present / loupe / readback). */
  keep(...names) {
    for (const n of names) if (n) this.extraKeep.add(n);
    this.compiled = false;
  }

  compile() {
    const produced = new Map();
    this.lastUse.clear();
    for (const pass of this.passes) {
      for (const input of pass.inputs) {
        if (isPersistent(input.name)) continue;
        if (produced.has(input.name)) this.lastUse.set(input.name, pass.index);
      }
      if (!isPersistent(pass.output)) {
        if (produced.has(pass.output)) {
          throw new Error(
            `[graph:${this.label}] resource "${pass.output}" produced twice ("${this.passes[produced.get(pass.output)].name}" and "${pass.name}")`
          );
        }
        produced.set(pass.output, pass.index);
        this.lastUse.set(pass.output, pass.index);
      }
    }
    this.#keepSet = new Set(this.extraKeep);
    for (const pass of this.passes) if (pass.keep && !isPersistent(pass.output)) this.#keepSet.add(pass.output);
    this.produced = produced;
    this.compiled = true;
    return this;
  }

  // ───────────────────────────── execution ─────────────────────────────

  execute(ctx) {
    if (!this.compiled) this.compile();
    const t0 = performance.now();
    const gl = this.gl;
    for (const entry of this.kept.values()) this.#unref(entry);
    this.kept.clear();
    gl.disable(gl.BLEND);

    let drawn = 0;
    for (const pass of this.passes) {
      const active = !pass.enabled || pass.enabled(ctx, this);
      if (!active) {
        if (!isPersistent(pass.output)) {
          const alias = pass.passthrough ? this.#resolve(pass.passthrough) : null;
          this.#bind(pass.output, alias ? { ...alias } : this.#dummyEntry());
        }
        this.#retire(pass);
        continue;
      }
      const [w, h] = this.#sizeFor(pass, ctx);
      let target;
      let history = null;
      if (isPersistent(pass.output)) {
        history = this.pool.persistent(persistentKey(pass.output), w, h, pass.format, pass.filter);
        target = history.write;
      } else {
        target = this.pool.acquire(w, h, pass.format, pass.filter);
      }
      this.#draw(pass.program, pass.inputs, pass.uniforms, ctx, {
        fbo: target.fbo,
        x: 0,
        y: 0,
        width: target.width,
        height: target.height,
        blend: pass.blend,
        clear: pass.clear,
        history,
      });
      drawn++;
      if (history) history.swap();
      else this.#bind(pass.output, { texture: target.texture, width: target.width, height: target.height, target });
      this.#retire(pass);
    }

    for (const [name, entry] of this.bound) {
      if (this.#keepSet.has(name)) this.kept.set(name, entry);
      else this.#unref(entry);
    }
    this.bound.clear();
    this.pool.endFrame();
    this.stats.passes = this.passes.length;
    this.stats.drawn = drawn;
    this.stats.cpuMs = performance.now() - t0;
    return this.stats;
  }

  /**
   * Draw `spec.program` to the canvas, letterboxed to the primary input's aspect.
   * spec: { program, defines?, inputs, uniforms, aspect?, fit:'contain'|'cover', padding?, background? }
   */
  present(spec, ctx) {
    const gl = this.gl;
    const canvas = this.gpu.canvas;
    const cw = canvas.width;
    const ch = canvas.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    const bg = spec.background ?? [0, 0, 0, 1];
    gl.clearColor(bg[0], bg[1], bg[2], bg[3] ?? 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const inputs = spec._inputs ?? (spec._inputs = normalizeInputs(spec.inputs));
    const primary = this.#resolve(spec.fitTo ?? inputs[0]?.name);
    if (!primary) return null;
    const aspectValue = typeof spec.aspect === 'function' ? spec.aspect(ctx, this) : spec.aspect;
    const aspect = aspectValue || primary.width / primary.height;
    const pad = spec.padding ?? 0;
    const aw = Math.max(1, cw - pad * 2);
    const ah = Math.max(1, ch - pad * 2);
    let w;
    let h;
    if ((spec.fit ?? 'contain') === 'cover' ? aw / ah < aspect : aw / ah > aspect) {
      h = ah;
      w = h * aspect;
    } else {
      w = aw;
      h = w / aspect;
    }
    w = Math.round(w);
    h = Math.round(h);
    const x = Math.round((cw - w) / 2);
    const y = Math.round((ch - h) / 2);
    this.presentRect = { x, y, w, h, cw, ch };

    this.#draw(normalizeProgram(spec.program, spec.defines), inputs, spec.uniforms, ctx, {
      fbo: null,
      x,
      y,
      width: w,
      height: h,
      blend: null,
      clear: null,
      history: null,
    });
    return this.presentRect;
  }

  /** One-off draw outside the compiled pass list (test chart, thumbnails, snapshots). */
  runProgram({ program, defines = null, inputs = null, uniforms = null, target = null, width, height, ctx = null, blend = null, clear = null }) {
    const w = target ? target.width : width ?? this.gpu.canvas.width;
    const h = target ? target.height : height ?? this.gpu.canvas.height;
    this.#draw(normalizeProgram(program, defines), normalizeInputs(inputs), uniforms, ctx, {
      fbo: target ? target.fbo : null,
      x: 0,
      y: 0,
      width: w,
      height: h,
      blend,
      clear,
      history: null,
    });
  }

  // ───────────────────────────── queries & readback ─────────────────────────────

  sizeOf(name) {
    const e = this.#resolve(name);
    return e ? [e.width, e.height] : [this.width, this.height];
  }

  textureOf(name) {
    return this.#resolve(name)?.texture ?? null;
  }

  has(name) {
    return this.#resolve(name) !== null;
  }

  /** Map a client (CSS px) point to image uv of the last present (GL orientation). */
  clientToImage(clientX, clientY) {
    const canvas = this.gpu.canvas;
    const r = canvas.getBoundingClientRect();
    const sx = (clientX - r.left) * (canvas.width / Math.max(1, r.width));
    const syTop = (clientY - r.top) * (canvas.height / Math.max(1, r.height));
    const syGL = canvas.height - syTop;
    const p = this.presentRect;
    const u = (sx - p.x) / Math.max(1, p.w);
    const v = (syGL - p.y) / Math.max(1, p.h);
    return { u, v, inside: u >= 0 && u <= 1 && v >= 0 && v <= 1 };
  }

  /** Inverse of clientToImage → CSS px relative to the canvas element's top-left. */
  imageToCanvasCSS(u, v) {
    const canvas = this.gpu.canvas;
    const r = canvas.getBoundingClientRect();
    const p = this.presentRect;
    const sx = p.x + u * p.w;
    const syGL = p.y + v * p.h;
    const syTop = canvas.height - syGL;
    return {
      x: sx * (r.width / Math.max(1, canvas.width)),
      y: syTop * (r.height / Math.max(1, canvas.height)),
      width: p.w * (r.width / Math.max(1, canvas.width)),
      height: p.h * (r.height / Math.max(1, canvas.height)),
    };
  }

  /**
   * Render a resource through an encode program into RGBA8 and read it back as top-down ImageData.
   * Must be called after execute() while the resource is kept / bound.
   */
  readImageData(name, { program = 'encode', defines = null, uniforms = null, ctx = null, width = null, height = null } = {}) {
    const src = this.#resolve(name);
    if (!src) throw new Error(`[graph:${this.label}] cannot read "${name}": not available`);
    const w = width ?? src.width;
    const h = height ?? src.height;
    const rt = this.pool.acquire(w, h, 'rgba8', 'nearest');
    try {
      this.#draw(normalizeProgram(program, defines), normalizeInputs({ u_image: name }), uniforms, ctx, {
        fbo: rt.fbo,
        x: 0,
        y: 0,
        width: w,
        height: h,
        blend: null,
        clear: null,
        history: null,
      });
      const px = this.gpu.readPixelsRGBA8(rt.fbo, w, h);
      const out = new Uint8ClampedArray(w * h * 4);
      const row = w * 4;
      for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * row, (h - y) * row), y * row);
      return new ImageData(out, w, h);
    } finally {
      this.pool.release(rt);
    }
  }

  /** Read a resource (transient or '@persistent') as float RGBA, GL row order (bottom-up). */
  readFloat(name) {
    const src = this.#resolve(name);
    if (!src) throw new Error(`[graph:${this.label}] cannot read "${name}": not available`);
    const fmt = this.gpu.caps.hdr32 ? 'rgba32f' : this.gpu.caps.hdrFormat;
    const rt = this.pool.acquire(src.width, src.height, fmt, 'nearest');
    try {
      this.#draw({ name: 'copy', defines: null }, normalizeInputs({ u_image: name }), null, null, {
        fbo: rt.fbo,
        x: 0,
        y: 0,
        width: src.width,
        height: src.height,
        blend: null,
        clear: null,
        history: null,
      });
      const data = rt.format === 'rgba8'
        ? Float32Array.from(this.gpu.readPixelsRGBA8(rt.fbo, src.width, src.height), (v) => v / 255)
        : this.gpu.readPixelsFloat(rt.fbo, src.width, src.height);
      return { data, width: src.width, height: src.height };
    } finally {
      this.pool.release(rt);
    }
  }

  /** Restore a persistent buffer from float data (e.g. Vidicon charge snapshot for re-develop). */
  writePersistent(name, { data, width, height }, format = 'rgba16f') {
    const pp = this.pool.persistent(name, width, height, format);
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, pp.read.texture);
    if (pp.format === 'rgba8') {
      const u8 = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) u8[i] = Math.max(0, Math.min(255, Math.round(data[i] * 255)));
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, u8);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, data);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    pp.fresh = false;
    return pp;
  }

  describe() {
    return this.passes.map((p) => ({
      name: p.name,
      program: p.program.name,
      inputs: p.inputs.map((i) => i.name),
      output: p.output,
      keep: this.#keepSet.has(p.output),
    }));
  }

  dispose() {
    this.#releaseAll();
    this.passes = [];
    this.externals.clear();
  }

  // ───────────────────────────── internals ─────────────────────────────

  #sizeFor(pass, ctx) {
    const s = pass.size;
    let w;
    let h;
    if (!s || s === 'source') {
      w = this.width;
      h = this.height;
    } else if (typeof s === 'function') {
      [w, h] = s(ctx, this);
    } else if (Array.isArray(s)) {
      [w, h] = s;
    } else if (typeof s === 'number') {
      w = this.width * s;
      h = this.height * s;
    } else {
      const [bw, bh] = s.of ? this.sizeOf(s.of) : [this.width, this.height];
      const sc = s.scale ?? 1;
      w = bw * (s.scaleX ?? sc);
      h = bh * (s.scaleY ?? sc);
    }
    return [Math.max(1, Math.round(w)), Math.max(1, Math.round(h))];
  }

  #resolve(name) {
    if (!name) return null;
    if (isPersistent(name)) {
      const pp = this.pool.peekPersistent(persistentKey(name));
      return pp ? { texture: pp.read.texture, width: pp.width, height: pp.height, target: null } : null;
    }
    return this.bound.get(name) ?? this.externals.get(name) ?? this.kept.get(name) ?? null;
  }

  #dummyEntry() {
    return { texture: this.gpu.dummyTexture, width: 1, height: 1, target: null };
  }

  #bind(name, entry) {
    const prev = this.bound.get(name);
    if (prev) this.#unref(prev);
    this.bound.set(name, entry);
    if (entry.target) this.refs.set(entry.target, (this.refs.get(entry.target) ?? 0) + 1);
  }

  #unbind(name) {
    const entry = this.bound.get(name);
    if (!entry) return;
    this.bound.delete(name);
    this.#unref(entry);
  }

  #unref(entry) {
    const t = entry.target;
    if (!t) return;
    const n = (this.refs.get(t) ?? 1) - 1;
    if (n <= 0) {
      this.refs.delete(t);
      this.pool.release(t);
    } else {
      this.refs.set(t, n);
    }
  }

  #retire(pass) {
    const i = pass.index;
    for (const input of pass.inputs) {
      if (isPersistent(input.name) || this.#keepSet.has(input.name)) continue;
      if (this.lastUse.get(input.name) === i) this.#unbind(input.name);
    }
    if (!isPersistent(pass.output) && !this.#keepSet.has(pass.output) && this.lastUse.get(pass.output) === i) {
      this.#unbind(pass.output);
    }
  }

  #releaseAll() {
    for (const entry of this.bound.values()) this.#unref(entry);
    for (const entry of this.kept.values()) this.#unref(entry);
    this.bound.clear();
    this.kept.clear();
    this.refs.clear();
  }

  #warnOnce(key, message) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    console.warn(message);
  }

  #draw(programRef, inputs, uniforms, ctx, { fbo, x, y, width, height, blend, clear, history }) {
    const gl = this.gl;
    const prog = this.library.get(programRef.name, programRef.defines);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(x, y, width, height);
    if (clear) {
      gl.clearColor(clear[0], clear[1], clear[2], clear[3] ?? 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    prog.use();

    const textures = this.#textures;
    textures.clear();
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const entry = this.#resolve(input.name);
      if (!entry) {
        this.#warnOnce(`missing:${input.name}`, `[graph:${this.label}] unresolved input "${input.name}" → black`);
        continue;
      }
      textures.set(input.uniform, entry.texture);
      prog.set2f(input.sizeUniform, entry.width, entry.height);
    }

    prog.set2f('u_resolution', width, height);
    prog.set2f('u_texel', 1 / width, 1 / height);
    if (ctx) {
      prog.set('u_time', ctx.time ?? 0);
      prog.set('u_dt', ctx.dt ?? 0);
      prog.set('u_frame', ctx.frame ?? 0);
    }
    prog.set('u_historyValid', history ? (history.fresh ? 0 : 1) : 0);

    const values = typeof uniforms === 'function' ? uniforms(ctx, this) : uniforms;
    if (values) {
      for (const key in values) {
        const v = values[key];
        if (v == null) continue;
        if (prog.isSampler(key)) {
          let tex = null;
          if (v instanceof WebGLTexture) tex = v;
          else if (typeof v === 'string') tex = this.#resolve(v)?.texture ?? null;
          else if (v.texture instanceof WebGLTexture) tex = v.texture;
          if (tex) textures.set(key, tex);
        } else {
          prog.set(key, v);
        }
      }
    }

    prog.bindTextures(textures, this.gpu.dummyTexture);
    if (blend) {
      gl.enable(gl.BLEND);
      if (blend === 'add') gl.blendFunc(gl.ONE, gl.ONE);
      else if (blend === 'alpha') gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    this.gpu.drawFullscreen();
    if (blend) gl.disable(gl.BLEND);
  }
}
