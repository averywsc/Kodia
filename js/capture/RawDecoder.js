/**
 * AANALOG STUDIO — DNG / TIFF RAW Decoder
 *
 * Pure JS, zero-dependency decoder for linear 12/14/16-bit DNG and TIFF RAW files:
 *  - Little-endian (II) and Big-endian (MM) TIFF/DNG IFD + SubIFD parsing
 *  - Uncompressed (Compression=1) and Lossless JPEG (Compression=7, ITU-T T.81 SOF3,
 *    predictors 1..7, 12/14/16-bit precision) strip & tile decompression
 *  - LinearRaw RGB and Bayer CFA (RGGB / BGGR / GRBG / GBRG) decoding
 *  - Malvar-He-Cutler 5×5 gradient-corrected linear demosaicing
 *  - DNG BlackLevel / WhiteLevel normalization, AsShotNeutral white balance, and
 *    ColorMatrix1 XYZ-to-linear-sRGB calibration preserving highlight headroom > 1.0
 */

const TAG = {
  NewSubfileType: 254,
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  Photometric: 262,
  Orientation: 274,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripOffsets: 273,
  StripByteCounts: 279,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  SubIFDs: 330,
  CFARepeatPatternDim: 33421,
  CFAPattern: 33422,
  ColorMatrix1: 50721,
  BlackLevel: 50714,
  WhiteLevel: 50717,
  AsShotNeutral: 50728,
};

const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

// XYZ (D65) -> linear sRGB
const XYZ_TO_SRGB = [
  3.2404542, -1.5371385, -0.4985314,
  -0.9692660, 1.8760108, 0.0415560,
  0.0556434, -0.2040259, 1.0572252,
];

function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-8) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const inv = 1 / det;
  return [A * inv, D * inv, G * inv, B * inv, E * inv, H * inv, C * inv, F * inv, I * inv];
}

function mul3(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return o;
}

// ───────────────────────────── TIFF / DNG IFD Parser ─────────────────────────────

function readTagValues(view, type, count, valueOffset, le) {
  const unit = TYPE_SIZE[type] || 1;
  const totalBytes = unit * count;
  const start = totalBytes <= 4 ? valueOffset : view.getUint32(valueOffset, le);
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const pos = start + i * unit;
    if (pos + unit > view.byteLength) {
      out[i] = 0;
      continue;
    }
    switch (type) {
      case 1:
      case 7:
        out[i] = view.getUint8(pos);
        break;
      case 3:
        out[i] = view.getUint16(pos, le);
        break;
      case 4:
      case 13:
        out[i] = view.getUint32(pos, le);
        break;
      case 5: {
        const num = view.getUint32(pos, le);
        const den = view.getUint32(pos + 4, le) || 1;
        out[i] = num / den;
        break;
      }
      case 6:
        out[i] = view.getInt8(pos);
        break;
      case 8:
        out[i] = view.getInt16(pos, le);
        break;
      case 9:
        out[i] = view.getInt32(pos, le);
        break;
      case 10: {
        const num = view.getInt32(pos, le);
        const den = view.getInt32(pos + 4, le) || 1;
        out[i] = num / den;
        break;
      }
      case 11:
        out[i] = view.getFloat32(pos, le);
        break;
      case 12:
        out[i] = view.getFloat64(pos, le);
        break;
      default:
        out[i] = 0;
    }
  }
  return out;
}

function parseIFD(view, offset, le) {
  const tags = new Map();
  if (!offset || offset + 2 > view.byteLength) return { tags, next: 0 };
  const entries = view.getUint16(offset, le);
  let pos = offset + 2;
  for (let i = 0; i < entries; i++) {
    if (pos + 12 > view.byteLength) break;
    const id = view.getUint16(pos, le);
    const type = view.getUint16(pos + 2, le);
    const count = view.getUint32(pos + 4, le);
    tags.set(id, readTagValues(view, type, count, pos + 8, le));
    pos += 12;
  }
  const next = pos + 4 <= view.byteLength ? view.getUint32(pos, le) : 0;
  return { tags, next };
}

function collectIFDs(view, le) {
  const list = [];
  const visited = new Set();
  const queue = [view.getUint32(4, le)];
  while (queue.length) {
    const off = queue.shift();
    if (!off || visited.has(off)) continue;
    visited.add(off);
    const ifd = parseIFD(view, off, le);
    list.push(ifd.tags);
    if (ifd.next) queue.push(ifd.next);
    const subs = ifd.tags.get(TAG.SubIFDs);
    if (subs) for (const s of subs) queue.push(s);
  }
  return list;
}

// ───────────────────────────── Lossless JPEG (SOF3) ─────────────────────────────

class LosslessJPEGDecoder {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
    this.precision = 12;
    this.height = 0;
    this.width = 0;
    this.components = 1;
    this.predictor = 1;
    this.pointTransform = 0;
    this.huff = new Map();
    this.compTable = [];
  }

  #u16() {
    const v = (this.bytes[this.pos] << 8) | this.bytes[this.pos + 1];
    this.pos += 2;
    return v;
  }

  #parseDHT(len) {
    const end = this.pos + len - 2;
    while (this.pos < end) {
      const info = this.bytes[this.pos++];
      const id = info & 0x0f;
      const counts = new Uint8Array(17);
      let total = 0;
      for (let i = 1; i <= 16; i++) {
        counts[i] = this.bytes[this.pos++];
        total += counts[i];
      }
      const symbols = this.bytes.subarray(this.pos, this.pos + total);
      this.pos += total;

      const maxCode = new Int32Array(17).fill(-1);
      const minCode = new Int32Array(17);
      const valPtr = new Int32Array(17);
      let code = 0;
      let symIdx = 0;
      for (let lenBits = 1; lenBits <= 16; lenBits++) {
        if (counts[lenBits]) {
          valPtr[lenBits] = symIdx;
          minCode[lenBits] = code;
          code += counts[lenBits] - 1;
          maxCode[lenBits] = code;
          symIdx += counts[lenBits];
          code++;
        }
        code <<= 1;
      }
      this.huff.set(id, { maxCode, minCode, valPtr, symbols });
    }
  }

  #nextByte() {
    if (this.pos >= this.bytes.length) return 0;
    const b = this.bytes[this.pos++];
    if (b === 0xff && this.pos < this.bytes.length) {
      const next = this.bytes[this.pos];
      if (next === 0x00) {
        this.pos++; // byte-stuffed 0xFF
      } else if (next >= 0xd0 && next <= 0xd7) {
        this.pos++; // restart marker
        return this.#nextByte();
      }
    }
    return b;
  }

  #fillBits(n) {
    while (this.bitCnt < n) {
      this.bitBuf = (this.bitBuf << 8) | this.#nextByte();
      this.bitCnt += 8;
    }
  }

  #readBits(n) {
    if (n === 0) return 0;
    this.#fillBits(n);
    this.bitCnt -= n;
    return (this.bitBuf >>> this.bitCnt) & ((1 << n) - 1);
  }

  #decodeDiff(table) {
    let code = 0;
    let ssss = 0;
    for (let len = 1; len <= 16; len++) {
      this.#fillBits(1);
      this.bitCnt--;
      code = (code << 1) | ((this.bitBuf >>> this.bitCnt) & 1);
      if (code <= table.maxCode[len]) {
        ssss = table.symbols[table.valPtr[len] + code - table.minCode[len]];
        break;
      }
    }
    if (ssss === 0) return 0;
    if (ssss === 16) return 32768;
    const bits = this.#readBits(ssss);
    return bits < 1 << (ssss - 1) ? bits - ((1 << ssss) - 1) : bits;
  }

  decode() {
    if (this.bytes[0] !== 0xff || this.bytes[1] !== 0xd8) {
      throw new Error('Invalid Lossless JPEG header');
    }
    this.pos = 2;
    while (this.pos < this.bytes.length - 1) {
      if (this.bytes[this.pos++] !== 0xff) continue;
      let marker = this.bytes[this.pos++];
      while (marker === 0xff && this.pos < this.bytes.length) marker = this.bytes[this.pos++];
      if (marker === 0xd9) break;
      const len = this.#u16();
      if (marker === 0xc3) {
        // SOF3 Lossless
        this.precision = this.bytes[this.pos++];
        this.height = this.#u16();
        this.width = this.#u16();
        this.components = this.bytes[this.pos++];
        this.pos += this.components * 3;
      } else if (marker === 0xc4) {
        this.#parseDHT(len);
      } else if (marker === 0xda) {
        // SOS
        const ns = this.bytes[this.pos++];
        this.compTable = new Array(ns);
        for (let i = 0; i < ns; i++) {
          this.pos++; // component selector
          this.compTable[i] = this.bytes[this.pos++] >>> 4;
        }
        this.predictor = this.bytes[this.pos++];
        this.pos++; // Se
        this.pointTransform = this.bytes[this.pos++] & 0x0f;
        break;
      } else {
        this.pos += len - 2;
      }
    }

    const w = this.width;
    const h = this.height;
    const nc = this.components;
    const out = new Uint16Array(w * h * nc);
    const initPred = 1 << (this.precision - this.pointTransform - 1);
    const tables = this.compTable.map((id) => this.huff.get(id) ?? this.huff.values().next().value);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < nc; c++) {
          const idx = (y * w + x) * nc + c;
          let pred;
          if (y === 0 && x === 0) {
            pred = initPred;
          } else if (y === 0) {
            pred = out[idx - nc];
          } else if (x === 0) {
            pred = out[idx - w * nc];
          } else {
            const ra = out[idx - nc];
            const rb = out[idx - w * nc];
            const rc = out[idx - (w + 1) * nc];
            switch (this.predictor) {
              case 1: pred = ra; break;
              case 2: pred = rb; break;
              case 3: pred = rc; break;
              case 4: pred = ra + rb - rc; break;
              case 5: pred = ra + ((rb - rc) >> 1); break;
              case 6: pred = rb + ((ra - rc) >> 1); break;
              case 7: pred = (ra + rb) >> 1; break;
              default: pred = ra;
            }
          }
          const diff = this.#decodeDiff(tables[c % tables.length]);
          out[idx] = ((pred + diff) & 0xffff) << this.pointTransform;
        }
      }
    }
    return { data: out, width: w, height: h, components: nc };
  }
}

// ───────────────────────────── Sample Extraction ─────────────────────────────

function unpackBitPacked(bytes, count, bps, le) {
  const out = new Uint16Array(count);
  if (bps === 16) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < count; i++) out[i] = view.getUint16(i * 2, le);
    return out;
  }
  if (bps === 8) {
    for (let i = 0; i < count; i++) out[i] = bytes[i];
    return out;
  }
  // 10 / 12 / 14-bit big-endian packed stream (standard TIFF/DNG packing)
  let bitBuf = 0;
  let bitCnt = 0;
  let pos = 0;
  const mask = (1 << bps) - 1;
  for (let i = 0; i < count; i++) {
    while (bitCnt < bps && pos < bytes.length) {
      bitBuf = (bitBuf << 8) | bytes[pos++];
      bitCnt += 8;
    }
    bitCnt -= bps;
    out[i] = (bitBuf >>> bitCnt) & mask;
  }
  return out;
}

function readRawPlane(buffer, tags, le) {
  const width = tags.get(TAG.ImageWidth)[0];
  const height = tags.get(TAG.ImageLength)[0];
  const spp = tags.get(TAG.SamplesPerPixel)?.[0] ?? 1;
  const bps = tags.get(TAG.BitsPerSample)?.[0] ?? 16;
  const compression = tags.get(TAG.Compression)?.[0] ?? 1;
  const bytes = new Uint8Array(buffer);
  const full = new Uint16Array(width * height * spp);

  const tileOffsets = tags.get(TAG.TileOffsets);
  const tileCounts = tags.get(TAG.TileByteCounts);
  if (tileOffsets && tileCounts) {
    const tw = tags.get(TAG.TileWidth)[0];
    const th = tags.get(TAG.TileLength)[0];
    const tilesX = Math.ceil(width / tw);
    for (let ti = 0; ti < tileOffsets.length; ti++) {
      const slice = bytes.subarray(tileOffsets[ti], tileOffsets[ti] + tileCounts[ti]);
      let tileData;
      if (compression === 7) {
        tileData = new LosslessJPEGDecoder(slice).decode().data;
      } else if (compression === 1) {
        tileData = unpackBitPacked(slice, tw * th * spp, bps, le);
      } else {
        throw new Error(`Unsupported DNG tile compression (${compression})`);
      }
      const tx = (ti % tilesX) * tw;
      const ty = Math.floor(ti / tilesX) * th;
      const copyW = Math.min(tw, width - tx);
      const copyH = Math.min(th, height - ty);
      for (let y = 0; y < copyH; y++) {
        const srcRow = y * tw * spp;
        const dstRow = ((ty + y) * width + tx) * spp;
        full.set(tileData.subarray(srcRow, srcRow + copyW * spp), dstRow);
      }
    }
    return { data: full, width, height, spp, bps };
  }

  const stripOffsets = tags.get(TAG.StripOffsets);
  const stripCounts = tags.get(TAG.StripByteCounts);
  if (!stripOffsets || !stripCounts) throw new Error('DNG missing StripOffsets / TileOffsets');
  const rowsPerStrip = tags.get(TAG.RowsPerStrip)?.[0] ?? height;
  for (let si = 0; si < stripOffsets.length; si++) {
    const slice = bytes.subarray(stripOffsets[si], stripOffsets[si] + stripCounts[si]);
    const y0 = si * rowsPerStrip;
    const rows = Math.min(rowsPerStrip, height - y0);
    let stripData;
    if (compression === 7) {
      stripData = new LosslessJPEGDecoder(slice).decode().data;
    } else if (compression === 1) {
      stripData = unpackBitPacked(slice, width * rows * spp, bps, le);
    } else {
      throw new Error(`Unsupported DNG compression (${compression})`);
    }
    full.set(stripData.subarray(0, width * rows * spp), y0 * width * spp);
  }
  return { data: full, width, height, spp, bps };
}

// ───────────────────────────── Malvar-He-Cutler 5×5 Demosaic ─────────────────────────────

function demosaicBayer(raw, width, height, cfaPattern, blackArr, whiteLevel) {
  // Normalize CFA pattern into color index 0=R, 1=G, 2=B at (x%2, y%2)
  const pat = cfaPattern && cfaPattern.length >= 4 ? cfaPattern : [0, 1, 1, 2];
  const norm = new Float32Array(width * height);
  const invSpan = (b) => 1 / Math.max(1, whiteLevel - b);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const py = (y & 1) * 2;
    for (let x = 0; x < width; x++) {
      const ci = py + (x & 1);
      const b = blackArr[ci % blackArr.length] ?? blackArr[0] ?? 0;
      norm[rowOff + x] = Math.max(0, (raw[rowOff + x] - b) * invSpan(b));
    }
  }

  const rgb = new Float32Array(width * height * 3);
  const at = (x, y) => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return norm[cy * width + cx];
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = pat[(y & 1) * 2 + (x & 1)];
      const center = at(x, y);
      let r = 0;
      let g = 0;
      let b = 0;

      const l1 = at(x - 1, y);
      const r1 = at(x + 1, y);
      const u1 = at(x, y - 1);
      const d1 = at(x, y + 1);
      const l2 = at(x - 2, y);
      const r2 = at(x + 2, y);
      const u2 = at(x, y - 2);
      const d2 = at(x, y + 2);
      const ul = at(x - 1, y - 1);
      const ur = at(x + 1, y - 1);
      const dl = at(x - 1, y + 1);
      const dr = at(x + 1, y + 1);

      if (c === 1) {
        // Green site
        g = center;
        const leftColor = pat[(y & 1) * 2 + ((x + 1) & 1)];
        const horiz = (4 * (l1 + r1) + 5 * center - (l2 + r2) + 0.5 * (u2 + d2) - (ul + ur + dl + dr)) * 0.125;
        const vert = (4 * (u1 + d1) + 5 * center - (u2 + d2) + 0.5 * (l2 + r2) - (ul + ur + dl + dr)) * 0.125;
        if (leftColor === 0) {
          r = horiz;
          b = vert;
        } else {
          b = horiz;
          r = vert;
        }
      } else {
        // Red (0) or Blue (2) site
        const gEst = (2 * (l1 + r1 + u1 + d1) + 4 * center - (l2 + r2 + u2 + d2)) * 0.125;
        const opp = (2 * (ul + ur + dl + dr) + 6 * center - 1.5 * (l2 + r2 + u2 + d2)) * 0.125;
        g = gEst;
        if (c === 0) {
          r = center;
          b = opp;
        } else {
          b = center;
          r = opp;
        }
      }

      const o = (y * width + x) * 3;
      rgb[o] = Math.max(0, r);
      rgb[o + 1] = Math.max(0, g);
      rgb[o + 2] = Math.max(0, b);
    }
  }
  return rgb;
}

// ───────────────────────────── Downscale & Color Calibration ─────────────────────────────

function buildCameraToLinearSRGB(tags) {
  const neutral = tags.get(TAG.AsShotNeutral);
  const wb = neutral && neutral.length >= 3
    ? [1 / Math.max(neutral[0], 1e-4), 1 / Math.max(neutral[1], 1e-4), 1 / Math.max(neutral[2], 1e-4)]
    : [1, 1, 1];
  // Preserve green exposure scale so highlights retain headroom > 1.0
  const wbNorm = wb[1] || 1;
  const wbGain = [wb[0] / wbNorm, 1.0, wb[2] / wbNorm];

  const cm1 = tags.get(TAG.ColorMatrix1);
  let camToSRGB = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  if (cm1 && cm1.length >= 9) {
    const camToXYZ = invert3(cm1.slice(0, 9));
    camToSRGB = mul3(XYZ_TO_SRGB, camToXYZ);
    // Normalize rows so neutral maps cleanly to neutral
    for (let r = 0; r < 3; r++) {
      const sum = camToSRGB[r * 3] + camToSRGB[r * 3 + 1] + camToSRGB[r * 3 + 2];
      if (Math.abs(sum) > 0.1) {
        camToSRGB[r * 3] /= sum;
        camToSRGB[r * 3 + 1] /= sum;
        camToSRGB[r * 3 + 2] /= sum;
      }
    }
  }
  return { wbGain, camToSRGB };
}

function downsampleLinearRGBA(rgba, width, height, maxEdge) {
  const edge = Math.max(width, height);
  if (edge <= maxEdge) return { data: rgba, width, height };
  const scale = maxEdge / edge;
  const nw = Math.max(2, Math.round(width * scale));
  const nh = Math.max(2, Math.round(height * scale));
  const out = new Float32Array(nw * nh * 4);
  const stepX = width / nw;
  const stepY = height / nh;

  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor(y * stepY);
    const y1 = Math.min(height, Math.max(y0 + 1, Math.ceil((y + 1) * stepY)));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * stepX);
      const x1 = Math.min(width, Math.max(x0 + 1, Math.ceil((x + 1) * stepX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * width + sx) * 4;
          r += rgba[i];
          g += rgba[i + 1];
          b += rgba[i + 2];
          n++;
        }
      }
      const o = (y * nw + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 1;
    }
  }
  return { data: out, width: nw, height: nh };
}

// ───────────────────────────── Public Entry ─────────────────────────────

/**
 * Decode an ArrayBuffer containing a DNG / linear TIFF RAW file into linear Float32 RGBA.
 * Returns { data: Float32Array, width, height, channels: 4, meta }.
 */
export function decodeDNG(buffer, { maxEdge = 4096 } = {}) {
  const view = new DataView(buffer);
  if (view.byteLength < 16) throw new Error('File too small to be a DNG/TIFF');
  const b0 = view.getUint8(0);
  const b1 = view.getUint8(1);
  const le = b0 === 0x49 && b1 === 0x49;
  const be = b0 === 0x4d && b1 === 0x4d;
  if (!le && !be) throw new Error('Not a valid TIFF/DNG byte order');
  if (view.getUint16(2, le) !== 42) throw new Error('Unsupported TIFF/DNG magic number');

  const ifds = collectIFDs(view, le);
  if (!ifds.length) throw new Error('No IFDs found in DNG/TIFF');

  // Prefer full-resolution CFA (32803) or LinearRaw (34892) IFD, else largest RGB IFD
  const rootTags = ifds[0];
  let best = null;
  let bestScore = -1;
  for (const tags of ifds) {
    const w = tags.get(TAG.ImageWidth)?.[0] ?? 0;
    const h = tags.get(TAG.ImageLength)?.[0] ?? 0;
    const photo = tags.get(TAG.Photometric)?.[0] ?? 0;
    const subType = tags.get(TAG.NewSubfileType)?.[0] ?? 0;
    const isRawPhoto = photo === 32803 || photo === 34892;
    const score = (isRawPhoto ? 1e12 : 0) + (subType === 0 ? 1e9 : 0) + w * h;
    if (w > 0 && h > 0 && score > bestScore) {
      bestScore = score;
      best = tags;
    }
  }
  if (!best) throw new Error('No decodable image IFD found in DNG/TIFF');

  // Merge root color metadata if missing on SubIFD
  for (const tagId of [TAG.ColorMatrix1, TAG.AsShotNeutral, TAG.BlackLevel, TAG.WhiteLevel, TAG.Orientation]) {
    if (!best.has(tagId) && rootTags.has(tagId)) best.set(tagId, rootTags.get(tagId));
  }

  const { data: rawPlane, width, height, spp, bps } = readRawPlane(buffer, best, le);
  const photo = best.get(TAG.Photometric)?.[0] ?? 2;
  const blackArr = best.get(TAG.BlackLevel) ?? [0];
  const whiteLevel = best.get(TAG.WhiteLevel)?.[0] ?? ((1 << Math.min(bps, 16)) - 1);
  const { wbGain, camToSRGB } = buildCameraToLinearSRGB(best);

  let rgb;
  if (photo === 32803 && spp === 1) {
    rgb = demosaicBayer(rawPlane, width, height, best.get(TAG.CFAPattern), blackArr, whiteLevel);
  } else if (spp >= 3) {
    rgb = new Float32Array(width * height * 3);
    const b0v = blackArr[0] ?? 0;
    const inv = 1 / Math.max(1, whiteLevel - b0v);
    for (let i = 0, p = 0; i < width * height; i++, p += spp) {
      const o = i * 3;
      rgb[o] = Math.max(0, (rawPlane[p] - (blackArr[0] ?? b0v)) * inv);
      rgb[o + 1] = Math.max(0, (rawPlane[p + 1] - (blackArr[1] ?? b0v)) * inv);
      rgb[o + 2] = Math.max(0, (rawPlane[p + 2] - (blackArr[2] ?? b0v)) * inv);
    }
  } else {
    throw new Error(`Unsupported DNG photometric=${photo} spp=${spp}`);
  }

  // Apply white balance + camera-to-linear-sRGB matrix while preserving > 1.0 specular headroom
  const rgba = new Float32Array(width * height * 4);
  const m = camToSRGB;
  const isCFA = photo === 32803;
  for (let i = 0; i < width * height; i++) {
    const o3 = i * 3;
    const o4 = i * 4;
    const r = rgb[o3] * (isCFA ? wbGain[0] : 1);
    const g = rgb[o3 + 1] * (isCFA ? wbGain[1] : 1);
    const b = rgb[o3 + 2] * (isCFA ? wbGain[2] : 1);
    rgba[o4] = Math.max(0, m[0] * r + m[1] * g + m[2] * b);
    rgba[o4 + 1] = Math.max(0, m[3] * r + m[4] * g + m[5] * b);
    rgba[o4 + 2] = Math.max(0, m[6] * r + m[7] * g + m[8] * b);
    rgba[o4 + 3] = 1.0;
  }

  const fitted = downsampleLinearRGBA(rgba, width, height, maxEdge);
  return {
    data: fitted.data,
    width: fitted.width,
    height: fitted.height,
    channels: 4,
    meta: { bps, photometric: photo, originalWidth: width, originalHeight: height, linear: true },
  };
}
