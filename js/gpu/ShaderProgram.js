/**
 * AANALOG STUDIO — ShaderProgram + ProgramLibrary
 *
 * ShaderProgram: compiles/links, reflects every active uniform once, builds typed setters, and
 * assigns fixed texture units to samplers at link time (so per-draw binding is a tight loop).
 *
 * ProgramLibrary: named fragment sources + reusable GLSL chunks resolved through
 * `#include <chunk>` (once-only), lazily compiled and cached per (name, defines) permutation.
 * Every fragment source receives FRAGMENT_HEADER (version, precision, v_uv, fragColor).
 */

export const FULLSCREEN_VS = `#version 300 es
// Attribute-less fullscreen triangle; v_uv spans [0,1] across the viewport (GL orientation).
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const FRAGMENT_HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_uv;
layout(location = 0) out vec4 fragColor;
`;

const COPY_FS = `
uniform sampler2D u_image;
void main() { fragColor = texture(u_image, v_uv); }
`;

const FILL_FS = `
uniform vec4 u_color;
void main() { fragColor = u_color; }
`;

function annotateError(source, log) {
  const lines = source.split('\n');
  const marks = new Set();
  for (const m of log.matchAll(/ERROR:\s*\d+:(\d+)/g)) marks.add(Number(m[1]));
  if (!marks.size) return lines.map((l, i) => `${String(i + 1).padStart(4)}| ${l}`).join('\n');
  const out = [];
  for (const line of [...marks].sort((a, b) => a - b)) {
    const from = Math.max(1, line - 3);
    const to = Math.min(lines.length, line + 3);
    for (let i = from; i <= to; i++) out.push(`${i === line ? '>>' : '  '}${String(i).padStart(4)}| ${lines[i - 1]}`);
    out.push('    ...');
  }
  return out.join('\n');
}

function compileShader(gl, type, source, name) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    const log = gl.getShaderInfoLog(shader) || 'unknown error';
    gl.deleteShader(shader);
    const stage = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
    throw new Error(`[shader:${name}] ${stage} compile failed\n${log}\n${annotateError(source, log)}`);
  }
  return shader;
}

function makeSetter(gl, type, loc, size) {
  switch (type) {
    case gl.FLOAT:
      return size > 1 ? (v) => gl.uniform1fv(loc, v) : (v) => gl.uniform1f(loc, +v);
    case gl.FLOAT_VEC2:
      return (v) => gl.uniform2fv(loc, v);
    case gl.FLOAT_VEC3:
      return (v) => gl.uniform3fv(loc, v);
    case gl.FLOAT_VEC4:
      return (v) => gl.uniform4fv(loc, v);
    case gl.INT:
    case gl.BOOL:
      return size > 1 ? (v) => gl.uniform1iv(loc, v) : (v) => gl.uniform1i(loc, typeof v === 'boolean' ? (v ? 1 : 0) : v | 0);
    case gl.INT_VEC2:
    case gl.BOOL_VEC2:
      return (v) => gl.uniform2iv(loc, v);
    case gl.INT_VEC3:
    case gl.BOOL_VEC3:
      return (v) => gl.uniform3iv(loc, v);
    case gl.INT_VEC4:
    case gl.BOOL_VEC4:
      return (v) => gl.uniform4iv(loc, v);
    case gl.UNSIGNED_INT:
      return (v) => gl.uniform1ui(loc, v >>> 0);
    case gl.FLOAT_MAT2:
      return (v) => gl.uniformMatrix2fv(loc, false, v);
    case gl.FLOAT_MAT3:
      return (v) => gl.uniformMatrix3fv(loc, false, v);
    case gl.FLOAT_MAT4:
      return (v) => gl.uniformMatrix4fv(loc, false, v);
    default:
      return null;
  }
}

export class ShaderProgram {
  constructor(gl, name, vertexSource, fragmentSource) {
    this.gl = gl;
    this.name = name;
    const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource, name);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource, name);
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.detachShader(program, vs);
    gl.detachShader(program, fs);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`[shader:${name}] link failed\n${log}`);
    }
    this.program = program;
    this.uniforms = new Map();
    this.samplers = [];

    gl.useProgram(program);
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) || 0;
    let unit = 0;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      if (!info) continue;
      const loc = gl.getUniformLocation(program, info.name);
      if (!loc) continue;
      const uname = info.name.replace(/\[0\]$/, '');
      if (info.type === gl.SAMPLER_2D) {
        const u = unit++;
        gl.uniform1i(loc, u);
        this.samplers.push({ name: uname, unit: u });
        this.uniforms.set(uname, { sampler: true, unit: u, loc });
      } else {
        const set = makeSetter(gl, info.type, loc, info.size);
        if (set) this.uniforms.set(uname, { sampler: false, type: info.type, size: info.size, loc, set });
      }
    }
  }

  use() {
    this.gl.useProgram(this.program);
  }

  has(name) {
    return this.uniforms.has(name);
  }

  isSampler(name) {
    return this.uniforms.get(name)?.sampler === true;
  }

  set(name, value) {
    const u = this.uniforms.get(name);
    if (!u || u.sampler || value == null) return false;
    u.set(value);
    return true;
  }

  set1f(name, x) {
    const u = this.uniforms.get(name);
    if (u && !u.sampler) this.gl.uniform1f(u.loc, x);
  }

  set2f(name, x, y) {
    const u = this.uniforms.get(name);
    if (u && !u.sampler && u.type === this.gl.FLOAT_VEC2) this.gl.uniform2f(u.loc, x, y);
  }

  setUniforms(values) {
    for (const key in values) this.set(key, values[key]);
  }

  /** Bind every sampler of this program; missing entries get `fallback` (1×1 black). */
  bindTextures(textures, fallback) {
    const gl = this.gl;
    for (let i = 0; i < this.samplers.length; i++) {
      const s = this.samplers[i];
      let tex = textures ? textures.get(s.name) : null;
      if (tex && !(tex instanceof WebGLTexture) && tex.texture) tex = tex.texture;
      gl.activeTexture(gl.TEXTURE0 + s.unit);
      gl.bindTexture(gl.TEXTURE_2D, tex || fallback);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  dispose() {
    if (this.program) this.gl.deleteProgram(this.program);
    this.program = null;
    this.uniforms.clear();
    this.samplers.length = 0;
  }
}

function defineKey(defines) {
  return Object.keys(defines)
    .sort()
    .map((k) => `${k}=${defines[k]}`)
    .join(',');
}

function defineBlock(defines) {
  if (!defines) return '';
  let out = '';
  for (const key of Object.keys(defines).sort()) {
    const value = defines[key];
    if (value === false || value == null) continue;
    out += `#define ${key} ${value === true ? 1 : value}\n`;
  }
  return out;
}

export class ProgramLibrary {
  constructor(gl) {
    this.gl = gl;
    this.chunks = new Map();
    this.sources = new Map();
    this.cache = new Map();
    this.define('copy', COPY_FS);
    this.define('fill', FILL_FS);
  }

  chunk(name, source) {
    this.chunks.set(name, source);
    this.#evictAll();
  }

  define(name, fragmentSource, { vertex = FULLSCREEN_VS } = {}) {
    this.sources.set(name, { fs: fragmentSource, vs: vertex });
    for (const [key, program] of this.cache) {
      if (key === name || key.startsWith(`${name}|`)) {
        program.dispose();
        this.cache.delete(key);
      }
    }
  }

  has(name) {
    return this.sources.has(name);
  }

  get(name, defines = null) {
    const hasDefines = defines && Object.keys(defines).length > 0;
    const key = hasDefines ? `${name}|${defineKey(defines)}` : name;
    let program = this.cache.get(key);
    if (program) return program;
    const src = this.sources.get(name);
    if (!src) throw new Error(`Unknown shader program "${name}"`);
    const tag = `#define PROGRAM_${name.toUpperCase().replace(/\W/g, '_')} 1\n`;
    const fragment = FRAGMENT_HEADER + defineBlock(hasDefines ? defines : null) + tag + this.resolve(src.fs);
    program = new ShaderProgram(this.gl, key, src.vs, fragment);
    this.cache.set(key, program);
    return program;
  }

  /** Expand `#include <chunk>` directives recursively; each chunk is emitted once. */
  resolve(source, seen = new Set()) {
    return source.replace(/^[ \t]*#include\s+<([\w./-]+)>[ \t]*$/gm, (_, chunkName) => {
      if (seen.has(chunkName)) return `// <${chunkName}> already included`;
      const chunk = this.chunks.get(chunkName);
      if (chunk == null) throw new Error(`Unknown shader chunk <${chunkName}>`);
      seen.add(chunkName);
      return `// ── begin <${chunkName}> ──\n${this.resolve(chunk, seen)}\n// ── end <${chunkName}> ──`;
    });
  }

  /** Compile a list of programs now so shader errors surface at boot, not mid-shoot. */
  precompile(entries) {
    const errors = [];
    for (const entry of entries) {
      const [name, defines] = Array.isArray(entry) ? entry : [entry, null];
      try {
        this.get(name, defines);
      } catch (err) {
        errors.push(err);
      }
    }
    return errors;
  }

  /** After a context restore every GL object is invalid; drop the cache without deleting. */
  rebind(gl) {
    this.gl = gl;
    this.cache.clear();
  }

  #evictAll() {
    for (const program of this.cache.values()) program.dispose();
    this.cache.clear();
  }

  dispose() {
    this.#evictAll();
  }
}
