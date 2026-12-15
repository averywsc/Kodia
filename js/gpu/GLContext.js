/**
 * AANALOG STUDIO — GLContext
 * WebGL2 device wrapper: capability probing (RGBA16F/RGBA32F render targets), texture
 * creation, source upload (video / bitmap / VideoFrame / float RAW), canvas sizing and
 * context-loss signalling.
 *
 * Orientation convention
 *   - Every *source* upload is top-down (row 0 = top of image). UNPACK_FLIP_Y is never used
 *     because browsers ignore it for ImageBitmap/VideoFrame; the input shader flips instead.
 *   - Every *render target* is GL-native (uv (0,0) = bottom-left).
 */

export class GLContext {
  #bus;

  constructor(canvas, { bus = null, attributes = {} } = {}) {
    this.canvas = canvas;
    this.#bus = bus;
    this.attributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
      ...attributes,
    };
    this.lost = false;
    this.generation = 0;
    canvas.addEventListener('webglcontextlost', this.#handleLost, false);
    canvas.addEventListener('webglcontextrestored', this.#handleRestored, false);
    this.#create();
  }

  #handleLost = (event) => {
    event.preventDefault();
    this.lost = true;
    this.#bus?.emit('gl:lost');
  };

  #handleRestored = () => {
    try {
      this.#create();
      this.lost = false;
      this.#bus?.emit('gl:restored', { generation: this.generation });
    } catch (err) {
      this.#bus?.emit('gl:failed', err);
    }
  };

  #create() {
    const gl = this.canvas.getContext('webgl2', this.attributes);
    if (!gl) {
      throw new Error('WebGL2 is not available. AANALOG STUDIO requires WebGL2 floating-point render targets.');
    }
    this.gl = gl;
    this.generation++;

    const ext = (name) => {
      try {
        return gl.getExtension(name);
      } catch {
        return null;
      }
    };
    this.ext = {
      colorBufferFloat: ext('EXT_color_buffer_float'),
      colorBufferHalfFloat: ext('EXT_color_buffer_half_float'),
      floatLinear: ext('OES_texture_float_linear'),
      floatBlend: ext('EXT_float_blend'),
      parallelCompile: ext('KHR_parallel_shader_compile'),
      debugInfo: ext('WEBGL_debug_renderer_info'),
    };

    this.formats = {
      rgba16f: { internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT, bpp: 8, float: true },
      rgba32f: { internal: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT, bpp: 16, float: true },
      rgba8: { internal: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, bpp: 4, float: false },
      srgb8: { internal: gl.SRGB8_ALPHA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, bpp: 4, float: false },
      r16f: { internal: gl.R16F, format: gl.RED, type: gl.HALF_FLOAT, bpp: 2, float: true },
      rg16f: { internal: gl.RG16F, format: gl.RG, type: gl.HALF_FLOAT, bpp: 4, float: true },
    };

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.disable(gl.DITHER);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);

    this.vao = gl.createVertexArray();
    this.texMeta = new WeakMap();

    let renderer = '';
    try {
      renderer = this.ext.debugInfo ? gl.getParameter(this.ext.debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    } catch {
      renderer = 'WebGL2';
    }

    this.caps = {
      renderer: String(renderer),
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      maxViewport: Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS)),
      maxTextureUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
      floatLinear: !!this.ext.floatLinear,
      floatBlend: !!this.ext.floatBlend,
      hdr16: false,
      hdr32: false,
      r16f: false,
      rg16f: false,
      hdr: false,
      hdrFormat: 'rgba8',
      videoSrgb: true,
    };
    this.caps.hdr16 = this.#probeRenderable('rgba16f');
    this.caps.hdr32 = this.#probeRenderable('rgba32f');
    this.caps.r16f = this.caps.hdr16 && this.#probeRenderable('r16f');
    this.caps.rg16f = this.caps.hdr16 && this.#probeRenderable('rg16f');
    this.caps.hdrFormat = this.caps.hdr16 ? 'rgba16f' : this.caps.hdr32 ? 'rgba32f' : 'rgba8';
    this.caps.hdr = this.caps.hdrFormat !== 'rgba8';

    this.dummyTexture = this.createTexture({
      width: 1,
      height: 1,
      format: 'rgba8',
      filter: 'nearest',
      data: new Uint8Array([0, 0, 0, 0]),
      renderable: false,
    });
  }

  #probeRenderable(formatName) {
    const gl = this.gl;
    const f = this.formats[formatName];
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    let ok = false;
    try {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, f.internal, 4, 4, 0, f.format, f.type, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    } catch {
      ok = false;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    while (gl.getError() !== gl.NO_ERROR) {
      /* drain probe errors */
    }
    return ok;
  }

  /** Map a requested format to one that is renderable on this device. */
  resolveFormat(format, { renderable = true } = {}) {
    if (!renderable) return format;
    switch (format) {
      case 'rgba16f':
        return this.caps.hdr16 ? 'rgba16f' : this.caps.hdr32 ? 'rgba32f' : 'rgba8';
      case 'rgba32f':
        return this.caps.hdr32 ? 'rgba32f' : this.caps.hdr16 ? 'rgba16f' : 'rgba8';
      case 'r16f':
        return this.caps.r16f ? 'r16f' : this.caps.hdr16 ? 'rgba16f' : 'rgba8';
      case 'rg16f':
        return this.caps.rg16f ? 'rg16f' : this.caps.hdr16 ? 'rgba16f' : 'rgba8';
      case 'srgb8':
        return 'srgb8';
      default:
        return format;
    }
  }

  #glFilter(format, filter) {
    const gl = this.gl;
    if (filter !== 'linear') return gl.NEAREST;
    if (format === 'rgba32f' && !this.caps.floatLinear) return gl.NEAREST;
    return gl.LINEAR;
  }

  #glWrap(wrap) {
    const gl = this.gl;
    if (wrap === 'repeat') return gl.REPEAT;
    if (wrap === 'mirror') return gl.MIRRORED_REPEAT;
    return gl.CLAMP_TO_EDGE;
  }

  createTexture({ width, height, format = 'rgba16f', filter = 'linear', wrap = 'clamp', data = null, dataType = null, renderable = true }) {
    const gl = this.gl;
    const name = this.resolveFormat(format, { renderable });
    const f = this.formats[name];
    if (!f) throw new Error(`Unknown texture format "${format}"`);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const glFilter = this.#glFilter(name, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, glFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, glFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, this.#glWrap(wrap));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, this.#glWrap(wrap));
    let type = f.type;
    if (dataType === 'float' || (data instanceof Float32Array && f.float)) type = gl.FLOAT;
    gl.texImage2D(gl.TEXTURE_2D, 0, f.internal, width, height, 0, f.format, type, data);
    this.texMeta.set(tex, { width, height, key: name, format: name });
    return tex;
  }

  deleteTexture(tex) {
    if (!tex) return;
    this.gl.deleteTexture(tex);
    this.texMeta.delete(tex);
  }

  /**
   * Upload any frame source into `texture` (re-specifying storage only on size/format change).
   * DOM sources go through SRGB8_ALPHA8 so the hardware performs exact sRGB→linear decode.
   * RAW sources: { data: Float32Array | Uint16Array(half bits), width, height, channels }.
   */
  uploadSource(texture, source, { srgb = true } = {}) {
    const gl = this.gl;
    if (!source) return null;
    let width = 0;
    let height = 0;
    let raw = false;

    const isVideo = typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
    if (isVideo) {
      width = source.videoWidth;
      height = source.videoHeight;
    } else if (typeof VideoFrame !== 'undefined' && source instanceof VideoFrame) {
      width = source.displayWidth;
      height = source.displayHeight;
    } else if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
      width = source.naturalWidth;
      height = source.naturalHeight;
    } else if (source.data && ArrayBuffer.isView(source.data) && !(source.data instanceof Uint8ClampedArray)) {
      raw = true;
      width = source.width;
      height = source.height;
    } else {
      width = source.width;
      height = source.height;
    }
    if (!width || !height) return null;

    gl.bindTexture(gl.TEXTURE_2D, texture);
    let key;
    let internal;
    let format;
    let type;
    let needsSrgbDecode = false;
    const useSrgb = srgb && (!isVideo || this.caps.videoSrgb);
    if (raw) {
      const ch = source.channels ?? 4;
      const half = source.data instanceof Uint16Array;
      format = ch === 4 ? gl.RGBA : ch === 3 ? gl.RGB : ch === 2 ? gl.RG : gl.RED;
      internal = ch === 4 ? gl.RGBA16F : ch === 3 ? gl.RGB16F : ch === 2 ? gl.RG16F : gl.R16F;
      type = half ? gl.HALF_FLOAT : gl.FLOAT;
      key = `raw${ch}${half ? 'h' : 'f'}`;
    } else {
      const f = this.formats[useSrgb ? 'srgb8' : 'rgba8'];
      internal = f.internal;
      format = f.format;
      type = f.type;
      key = useSrgb ? 'srgb8' : 'rgba8';
      needsSrgbDecode = srgb && !useSrgb;
    }

    const meta = this.texMeta.get(texture);
    // Avoid texSubImage2D on HTMLVideoElement (known iOS Safari WebKit glitch with live camera frames)
    const reuse = !isVideo && meta && meta.width === width && meta.height === height && meta.key === key;
    if (raw) {
      if (reuse) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, format, type, source.data);
      else gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, source.data);
    } else if (reuse) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, format, type, source);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, source);
      // Mobile WebKit fallback: if SRGB8_ALPHA8 video upload fails, fall back cleanly to RGBA8 + shader sRGB decode
      if (isVideo && useSrgb && gl.getError() !== gl.NO_ERROR) {
        this.caps.videoSrgb = false;
        const f8 = this.formats.rgba8;
        gl.texImage2D(gl.TEXTURE_2D, 0, f8.internal, f8.format, f8.type, source);
        key = 'rgba8';
        needsSrgbDecode = true;
      }
    }
    if (!reuse) this.texMeta.set(texture, { width, height, key, format: key });
    return { width, height, needsSrgbDecode };
  }

  /** Match the drawing buffer to CSS size × DPR (capped). Returns true when resized. */
  resizeCanvasToDisplay(maxDPR = 2) {
    const dpr = Math.min(window.devicePixelRatio || 1, maxDPR);
    const [maxW, maxH] = this.caps.maxViewport;
    const w = Math.min(maxW, Math.max(1, Math.round(this.canvas.clientWidth * dpr)));
    const h = Math.min(maxH, Math.max(1, Math.round(this.canvas.clientHeight * dpr)));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      return true;
    }
    return false;
  }

  drawFullscreen() {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  readPixelsRGBA8(fbo, width, height) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const px = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return px;
  }

  readPixelsFloat(fbo, width, height) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const px = new Float32Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return px;
  }

  isLost() {
    return this.lost || this.gl.isContextLost();
  }

  dispose() {
    this.canvas.removeEventListener('webglcontextlost', this.#handleLost);
    this.canvas.removeEventListener('webglcontextrestored', this.#handleRestored);
  }
}
