/**
 * AANALOG STUDIO — Minimal EBML / WebM Muxer
 *
 * Zero-dependency spec-compliant Matroska/WebM container muxer for deterministic offline
 * WebCodecs encoding (VideoEncoder VP8/VP9 + optional AudioEncoder Opus).
 *
 * Produces a valid, seekable `video/webm` Blob directly in memory with zero network calls.
 */

// EBML Element IDs (big-endian raw bytes)
const ID = {
  EBML: [0x1a, 0x45, 0xdf, 0xa3],
  EBMLVersion: [0x42, 0x86],
  EBMLReadVersion: [0x42, 0xf7],
  EBMLMaxIDLength: [0x42, 0xf2],
  EBMLMaxSizeLength: [0x42, 0xf3],
  DocType: [0x42, 0x82],
  DocTypeVersion: [0x42, 0x87],
  DocTypeReadVersion: [0x42, 0x85],

  Segment: [0x18, 0x53, 0x80, 0x67],
  Info: [0x15, 0x49, 0xa9, 0x66],
  TimestampScale: [0x2a, 0xd7, 0xb1],
  MuxingApp: [0x4d, 0x80],
  WritingApp: [0x57, 0x41],
  Duration: [0x44, 0x89],

  Tracks: [0x16, 0x54, 0xae, 0x6b],
  TrackEntry: [0xae],
  TrackNumber: [0xd7],
  TrackUID: [0x73, 0xc5],
  TrackType: [0x83],
  FlagLacing: [0x9c],
  CodecID: [0x86],
  CodecPrivate: [0x63, 0xa2],
  DefaultDuration: [0x23, 0xe3, 0x83],
  Video: [0xe0],
  PixelWidth: [0xb0],
  PixelHeight: [0xba],
  Audio: [0xe1],
  SamplingFrequency: [0xb5],
  Channels: [0x9f],
  BitDepth: [0x62, 0x64],

  Cluster: [0x1f, 0x43, 0xb6, 0x75],
  Timestamp: [0xe7],
  SimpleBlock: [0xa3],
};

function encodeVint(value) {
  if (value < 0x7f) return new Uint8Array([0x80 | value]);
  if (value < 0x3fff) return new Uint8Array([0x40 | (value >>> 8), value & 0xff]);
  if (value < 0x1fffff) return new Uint8Array([0x20 | (value >>> 16), (value >>> 8) & 0xff, value & 0xff]);
  if (value < 0x0fffffff) {
    return new Uint8Array([0x10 | (value >>> 24), (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
  }
  // 8-byte VINT for large Segments
  const hi = Math.floor(value / 0x100000000);
  const lo = value >>> 0;
  return new Uint8Array([
    0x01,
    (hi >>> 16) & 0xff,
    (hi >>> 8) & 0xff,
    hi & 0xff,
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  ]);
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function el(id, data) {
  const payload = data instanceof Uint8Array ? data : concatBytes(data);
  return concatBytes([new Uint8Array(id), encodeVint(payload.byteLength), payload]);
}

function uintBytes(val) {
  const bytes = [];
  let v = Math.floor(Math.max(0, val));
  do {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  return new Uint8Array(bytes);
}

function float64Bytes(val) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, val, false);
  return new Uint8Array(buf);
}

function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

/** Standard 19-byte RFC 7845 OpusHead header for Matroska/WebM CodecPrivate. */
function buildOpusHead(channels = 2, sampleRate = 48000) {
  const buf = new ArrayBuffer(19);
  const u8 = new Uint8Array(buf);
  const view = new DataView(buf);
  u8.set(asciiBytes('OpusHead'), 0);
  u8[8] = 1; // version
  u8[9] = channels;
  view.setUint16(10, 312, true); // pre-skip samples
  view.setUint32(12, sampleRate, true);
  view.setInt16(16, 0, true); // output gain
  u8[18] = 0; // channel mapping family
  return u8;
}

export class WebMMuxer {
  constructor({ width, height, fps = 18, videoCodec = 'V_VP8', audio = null }) {
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.videoCodec = videoCodec;
    this.audio = audio; // null or { sampleRate: 48000, channels: 2 }
    this.clusters = [];
    this.curCluster = null;
    this.maxTimestampMs = 0;
  }

  #startCluster(tsMs) {
    if (this.curCluster) this.#flushCluster();
    this.curCluster = {
      timestampMs: Math.max(0, Math.round(tsMs)),
      blocks: [],
    };
  }

  #flushCluster() {
    if (!this.curCluster || !this.curCluster.blocks.length) return;
    const parts = [el(ID.Timestamp, uintBytes(this.curCluster.timestampMs)), ...this.curCluster.blocks];
    this.clusters.push(el(ID.Cluster, parts));
    this.curCluster = null;
  }

  #addBlock(trackNum, bytes, timestampUs, keyframe) {
    const tsMs = Math.max(0, Math.round(timestampUs / 1000));
    if (tsMs > this.maxTimestampMs) this.maxTimestampMs = tsMs;

    const needNewCluster =
      !this.curCluster ||
      (trackNum === 1 && keyframe && tsMs - this.curCluster.timestampMs >= 500) ||
      tsMs - this.curCluster.timestampMs > 30000;
    if (needNewCluster) this.#startCluster(tsMs);

    const relTs = Math.max(-32768, Math.min(32767, tsMs - this.curCluster.timestampMs));
    const header = new Uint8Array(4);
    header[0] = 0x80 | trackNum; // track VINT (1 or 2)
    header[1] = (relTs >> 8) & 0xff;
    header[2] = relTs & 0xff;
    header[3] = keyframe ? 0x80 : 0x00;

    this.curCluster.blocks.push(el(ID.SimpleBlock, [header, bytes]));
  }

  addVideoChunk(bytes, timestampUs, keyframe) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.#addBlock(1, u8, timestampUs, !!keyframe);
  }

  addAudioChunk(bytes, timestampUs) {
    if (!this.audio) return;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.#addBlock(2, u8, timestampUs, true);
  }

  finalize() {
    this.#flushCluster();
    const durationMs = Math.max(this.maxTimestampMs + Math.round(1000 / Math.max(1, this.fps)), 1);

    const ebmlHeader = el(ID.EBML, [
      el(ID.EBMLVersion, uintBytes(1)),
      el(ID.EBMLReadVersion, uintBytes(1)),
      el(ID.EBMLMaxIDLength, uintBytes(4)),
      el(ID.EBMLMaxSizeLength, uintBytes(8)),
      el(ID.DocType, asciiBytes('webm')),
      el(ID.DocTypeVersion, uintBytes(4)),
      el(ID.DocTypeReadVersion, uintBytes(2)),
    ]);

    const info = el(ID.Info, [
      el(ID.TimestampScale, uintBytes(1_000_000)),
      el(ID.MuxingApp, asciiBytes('Kodia')),
      el(ID.WritingApp, asciiBytes('Kodia')),
      el(ID.Duration, float64Bytes(durationMs)),
    ]);

    const trackEntries = [
      el(ID.TrackEntry, [
        el(ID.TrackNumber, uintBytes(1)),
        el(ID.TrackUID, uintBytes(1)),
        el(ID.TrackType, uintBytes(1)), // video
        el(ID.FlagLacing, uintBytes(0)),
        el(ID.CodecID, asciiBytes(this.videoCodec)),
        el(ID.DefaultDuration, uintBytes(Math.round(1e9 / Math.max(1, this.fps)))),
        el(ID.Video, [
          el(ID.PixelWidth, uintBytes(this.width)),
          el(ID.PixelHeight, uintBytes(this.height)),
        ]),
      ]),
    ];

    if (this.audio) {
      const ch = this.audio.channels ?? 2;
      const sr = this.audio.sampleRate ?? 48000;
      trackEntries.push(
        el(ID.TrackEntry, [
          el(ID.TrackNumber, uintBytes(2)),
          el(ID.TrackUID, uintBytes(2)),
          el(ID.TrackType, uintBytes(2)), // audio
          el(ID.FlagLacing, uintBytes(0)),
          el(ID.CodecID, asciiBytes('A_OPUS')),
          el(ID.CodecPrivate, buildOpusHead(ch, sr)),
          el(ID.Audio, [
            el(ID.SamplingFrequency, float64Bytes(sr)),
            el(ID.Channels, uintBytes(ch)),
            el(ID.BitDepth, uintBytes(16)),
          ]),
        ])
      );
    }

    const tracks = el(ID.Tracks, trackEntries);
    const segment = el(ID.Segment, [info, tracks, ...this.clusters]);
    return new Blob([ebmlHeader, segment], { type: 'video/webm' });
  }
}
