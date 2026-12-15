/**
 * AANALOG STUDIO — Physical Presets
 *
 * Every number here is a physical / sensitometric parameter evaluated analytically per pixel
 * by the GPU shaders. There are no LUTs and no image overlays anywhere in the system.
 *
 * Characteristic (H&D) curve model, evaluated independently for each dye layer:
 *
 *   x  = log10(E) − log10(0.18) − offset             0 at metered mid-grey
 *   L  = gamma · x                                   straight-line section (density / log E)
 *   lo = −(dmax − dmin)/2,   hi = +(dmax − dmin)/2
 *   t  = lo + toe      · softplus((L − lo) / toe)     smooth toe roll-in   (asymmetric)
 *   g  = hi − shoulder · softplus((hi − t) / shoulder) smooth shoulder clamp (asymmetric)
 *   D  = dmin + (dmax − dmin)/2 + g                   ∈ (dmin, dmax), C∞, monotonic
 *
 * Reversal stocks evaluate the same curve on −x (density falls as exposure rises) and are
 * projected directly; negative stocks are printed through the `print` paper curve.
 */

export const LOG10_MID_GREY = Math.log10(0.18);

const curve = (dmin, dmax, gamma, toe, shoulder, offset = 0) => ({ dmin, dmax, gamma, toe, shoulder, offset });

function deepFreeze(obj) {
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) deepFreeze(value);
  }
  return Object.freeze(obj);
}

// ───────────────────────────── Cores ─────────────────────────────

export const CORES = deepFreeze({
  film: { id: 'film', label: '35MM STILL', badge: '35', kind: 'still', aspect: 3 / 2, temporal: 'still' },
  super8: { id: 'super8', label: 'SUPER 8', badge: 'S8', kind: 'reel', aspect: 4 / 3, temporal: 'cine' },
  vidicon: { id: 'vidicon', label: 'VIDICON TUBE', badge: 'VT', kind: 'video', aspect: 4 / 3, temporal: 'tube' },
  matrix: { id: 'matrix', label: 'SIGNAL MATRIX', badge: 'MX', kind: 'hybrid', aspect: null, temporal: 'auto' },
});

export const CORE_IDS = Object.freeze(Object.keys(CORES));

// ───────────────────────────── Exposure ─────────────────────────────

export const EXPOSURE = deepFreeze({
  evRange: [-3, 3],
  evDetent: 1 / 3,
  blcEV: 1.5,
  /** Knee (linear) above which BLC gain is progressively withdrawn to protect highlights. */
  blcKnee: 0.55,
  /** Synthetic headroom restored above 8-bit white by the inverse shoulder in the input pass. */
  sdrHeadroom: 6.0,
});

// ───────────────────────────── 35mm stocks ─────────────────────────────

export const FILM_STOCKS = deepFreeze({
  liminal640t: {
    id: 'liminal640t',
    name: 'LIMINAL 640T',
    short: 'L640T',
    iso: 640,
    balanceK: 3200,
    process: 'negative',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [36, 24],
    // Spectral sensitivity overlap between emulsion layers, applied in log-exposure space.
    // Rows = R, G, B sensitive layer. Row sums = 1 so neutrals are preserved.
    crosstalk: [0.9, 0.07, 0.03, 0.05, 0.88, 0.07, 0.02, 0.09, 0.89],
    // DIR-coupler inter-image inhibition in the density domain (positive = more saturation).
    interimage: 0.14,
    curves: {
      r: curve(0.2, 2.4, 0.6, 0.28, 0.44, 0.04),
      g: curve(0.62, 2.86, 0.63, 0.25, 0.38, 0.0),
      b: curve(0.92, 3.1, 0.66, 0.2, 0.34, -0.05),
    },
    // Density-dependent unwanted dye absorption, as log-exposure offsets per layer weighted
    // toward the toe and shoulder. Toe: red layer denser → cyan-cool shadows.
    // Shoulder: blue layer denser → golden-amber highlights.
    dyeImpurity: { toe: [0.05, 0.0, -0.06], shoulder: [-0.07, -0.01, 0.08] },
    print: { gamma: 2.55, toe: 0.32, shoulder: 0.24, dmin: 0.05, dmax: 2.95, lights: [0, 0, 0], saturation: 1.0 },
    halation: { threshold: 1.0, strength: 0.9, radius: 1.0, tint: [1.0, 0.16, 0.02], octaves: 4, falloff: 0.62 },
    grain: { microns: 13, amount: 0.05, clump: 0.6, chroma: 0.35 },
    mask: [0.95, 0.58, 0.36],
    spectral: null,
    filter: null,
    description: 'Tungsten cinema negative. Cyan-cool toe, golden-amber shoulder, remjet-free red halation.',
  },

  impossible640t: {
    id: 'impossible640t',
    name: 'IMPOSSIBLE 640T +1',
    short: 'I640T',
    iso: 1280,
    balanceK: 3200,
    process: 'negative',
    bw: false,
    push: 1,
    pushGamma: 1.16,
    frameMM: [36, 24],
    crosstalk: [0.92, 0.06, 0.02, 0.04, 0.9, 0.06, 0.02, 0.07, 0.91],
    interimage: 0.22,
    curves: {
      r: curve(0.24, 2.5, 0.6, 0.22, 0.4, 0.02),
      g: curve(0.66, 2.95, 0.63, 0.2, 0.34, 0.0),
      b: curve(0.96, 3.2, 0.66, 0.16, 0.3, -0.04),
    },
    dyeImpurity: { toe: [0.06, 0.0, -0.07], shoulder: [-0.08, -0.01, 0.09] },
    print: { gamma: 2.7, toe: 0.26, shoulder: 0.22, dmin: 0.05, dmax: 3.05, lights: [0, 0, 0], saturation: 1.18 },
    // Raised threshold: the push already doubles exposure, so more of the scene crosses it.
    halation: { threshold: 1.35, strength: 1.15, radius: 1.15, tint: [1.0, 0.16, 0.02], octaves: 4, falloff: 0.66 },
    grain: { microns: 15, amount: 0.072, clump: 0.72, chroma: 0.4 },
    mask: [0.95, 0.56, 0.33],
    spectral: null,
    filter: null,
    description: 'Push-processed one stop. Punchier contrast, richer midtones, heavier grain and halation.',
  },

  technoirbw: {
    id: 'technoirbw',
    name: 'TECHNOIR BW',
    short: 'TNBW',
    iso: 400,
    balanceK: 5500,
    process: 'negative',
    bw: true,
    push: 0,
    pushGamma: 1.0,
    frameMM: [36, 24],
    crosstalk: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    interimage: 0.0,
    curves: {
      r: curve(0.16, 2.7, 0.72, 0.22, 0.48, 0.0),
      g: curve(0.16, 2.7, 0.72, 0.22, 0.48, 0.0),
      b: curve(0.16, 2.7, 0.72, 0.22, 0.48, 0.0),
    },
    dyeImpurity: { toe: [0, 0, 0], shoulder: [0, 0, 0] },
    print: { gamma: 2.4, toe: 0.3, shoulder: 0.2, dmin: 0.04, dmax: 2.6, lights: [0, 0, 0], saturation: 0.0 },
    halation: { threshold: 1.1, strength: 0.55, radius: 0.9, tint: [1.0, 0.94, 0.88], octaves: 4, falloff: 0.58 },
    grain: { microns: 16, amount: 0.075, clump: 0.8, chroma: 0.0 },
    mask: [0.78, 0.78, 0.8],
    // Panchromatic spectral sensitivity × deep-red (#25-class) filter transmission.
    spectral: [0.28, 0.54, 0.18],
    filter: [1.0, 0.18, 0.02],
    description: 'High-silver panchromatic negative behind a deep red filter: black skies, luminous skin.',
  },

  portra400: {
    id: 'portra400',
    name: 'PORTRAIT 400',
    short: 'P400',
    iso: 400,
    balanceK: 5500,
    process: 'negative',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [36, 24],
    crosstalk: [0.92, 0.06, 0.02, 0.04, 0.90, 0.06, 0.01, 0.06, 0.93],
    interimage: 0.09,
    curves: {
      r: curve(0.22, 2.38, 0.56, 0.34, 0.52, 0.02),
      g: curve(0.60, 2.78, 0.58, 0.32, 0.48, 0.0),
      b: curve(0.88, 3.02, 0.60, 0.28, 0.44, -0.02),
    },
    dyeImpurity: { toe: [-0.02, 0.0, 0.02], shoulder: [-0.05, -0.02, 0.05] },
    print: { gamma: 2.38, toe: 0.38, shoulder: 0.32, dmin: 0.05, dmax: 2.82, lights: [0, 0, 0], saturation: 0.95 },
    halation: { threshold: 1.35, strength: 0.32, radius: 0.85, tint: [1.0, 0.28, 0.08], octaves: 4, falloff: 0.56 },
    grain: { microns: 10, amount: 0.036, clump: 0.45, chroma: 0.28 },
    mask: [0.96, 0.60, 0.38],
    spectral: null,
    filter: null,
    description: 'Creamy daylight portrait negative. Warm pastel skin tones, soft wide highlight shoulder.',
  },

  gold200: {
    id: 'gold200',
    name: 'SUNLIT GOLD 200',
    short: 'G200',
    iso: 200,
    balanceK: 5500,
    process: 'negative',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [36, 24],
    crosstalk: [0.91, 0.07, 0.02, 0.05, 0.88, 0.07, 0.02, 0.08, 0.90],
    interimage: 0.16,
    curves: {
      r: curve(0.21, 2.42, 0.60, 0.30, 0.44, 0.04),
      g: curve(0.61, 2.82, 0.62, 0.28, 0.40, 0.01),
      b: curve(0.90, 3.06, 0.64, 0.24, 0.36, -0.04),
    },
    dyeImpurity: { toe: [-0.04, -0.01, 0.05], shoulder: [-0.08, -0.02, 0.09] },
    print: { gamma: 2.48, toe: 0.34, shoulder: 0.26, dmin: 0.05, dmax: 2.90, lights: [0, 0, 0], saturation: 1.08 },
    halation: { threshold: 1.25, strength: 0.40, radius: 0.9, tint: [1.0, 0.24, 0.04], octaves: 4, falloff: 0.58 },
    grain: { microns: 11.5, amount: 0.045, clump: 0.55, chroma: 0.34 },
    mask: [0.95, 0.58, 0.35],
    spectral: null,
    filter: null,
    description: 'Nostalgic sunny daylight consumer stock. Golden-amber warmth and rich late-afternoon tones.',
  },

  velvia50: {
    id: 'velvia50',
    name: 'VELVET CHROME 50',
    short: 'VC50',
    iso: 50,
    balanceK: 5500,
    process: 'reversal',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [36, 24],
    crosstalk: [0.95, 0.04, 0.01, 0.03, 0.94, 0.03, 0.01, 0.04, 0.95],
    interimage: 0.28,
    curves: {
      r: curve(0.10, 3.35, 1.55, 0.38, 0.52, 0.02),
      g: curve(0.09, 3.40, 1.60, 0.36, 0.50, 0.0),
      b: curve(0.11, 3.30, 1.62, 0.34, 0.48, -0.02),
    },
    dyeImpurity: { toe: [0.02, -0.02, -0.03], shoulder: [-0.04, 0.0, 0.03] },
    print: null,
    halation: { threshold: 1.20, strength: 0.35, radius: 0.85, tint: [1.0, 0.22, 0.08], octaves: 4, falloff: 0.56 },
    grain: { microns: 8, amount: 0.028, clump: 0.35, chroma: 0.22 },
    mask: [0.1, 0.1, 0.1],
    spectral: null,
    filter: null,
    description: 'Ultra-vivid daylight slide reversal film. Razor-fine 8µm grain, deep shadows, jewel saturation.',
  },

  aerochrome: {
    id: 'aerochrome',
    name: 'AEROCHROME IR',
    short: 'IR400',
    iso: 400,
    balanceK: 5500,
    process: 'reversal',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [36, 24],
    // False-color infrared spectral sensitivity shift: green/warm foliage maps to crimson-magenta
    crosstalk: [0.22, 0.72, 0.06, 0.68, 0.22, 0.10, 0.08, 0.18, 0.74],
    interimage: 0.26,
    curves: {
      r: curve(0.10, 3.25, 1.48, 0.36, 0.48, 0.05),
      g: curve(0.11, 3.25, 1.52, 0.36, 0.48, -0.02),
      b: curve(0.10, 3.30, 1.56, 0.34, 0.46, -0.04),
    },
    dyeImpurity: { toe: [-0.04, 0.03, -0.02], shoulder: [-0.05, 0.02, 0.04] },
    print: null,
    halation: { threshold: 1.05, strength: 0.65, radius: 1.05, tint: [1.0, 0.10, 0.26], octaves: 4, falloff: 0.62 },
    grain: { microns: 12.5, amount: 0.048, clump: 0.58, chroma: 0.38 },
    mask: [0.1, 0.1, 0.1],
    spectral: null,
    filter: null,
    description: 'Surreal false-color infrared slide film. Crimson-magenta vegetation, deep cobalt skies.',
  },
});

// ───────────────────────────── Super 8 stocks ─────────────────────────────

export const SUPER8_STOCKS = deepFreeze({
  reverie100d: {
    id: 'reverie100d',
    name: 'REVERIE 100D',
    short: 'R100D',
    iso: 100,
    balanceK: 5500,
    process: 'reversal',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [5.79, 4.01],
    crosstalk: [0.9, 0.08, 0.02, 0.05, 0.89, 0.06, 0.02, 0.08, 0.9],
    interimage: 0.18,
    curves: {
      r: curve(0.12, 3.3, 1.75, 0.4, 0.55, 0.02),
      g: curve(0.11, 3.35, 1.8, 0.38, 0.52, 0.0),
      b: curve(0.13, 3.25, 1.85, 0.36, 0.5, -0.03),
    },
    dyeImpurity: { toe: [0.02, 0.0, -0.03], shoulder: [-0.03, 0.0, 0.04] },
    print: null,
    halation: { threshold: 1.1, strength: 0.45, radius: 1.0, tint: [1.0, 0.2, 0.05], octaves: 4, falloff: 0.6 },
    grain: { microns: 10, amount: 0.055, clump: 0.55, chroma: 0.4 },
    mask: [0.1, 0.1, 0.1],
    spectral: null,
    filter: null,
    description: 'Daylight colour reversal. Saturated, dense blacks, projected directly.',
  },

  halide200t: {
    id: 'halide200t',
    name: 'HALIDE 200T',
    short: 'H200T',
    iso: 200,
    balanceK: 3200,
    process: 'negative',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [5.79, 4.01],
    crosstalk: [0.9, 0.07, 0.03, 0.05, 0.88, 0.07, 0.02, 0.09, 0.89],
    interimage: 0.12,
    curves: {
      r: curve(0.22, 2.3, 0.6, 0.3, 0.45, 0.03),
      g: curve(0.6, 2.75, 0.62, 0.27, 0.4, 0.0),
      b: curve(0.9, 3.0, 0.65, 0.22, 0.36, -0.04),
    },
    dyeImpurity: { toe: [0.04, 0.0, -0.04], shoulder: [-0.05, -0.01, 0.06] },
    print: { gamma: 2.5, toe: 0.34, shoulder: 0.26, dmin: 0.06, dmax: 2.9, lights: [0, 0, 0], saturation: 0.96 },
    halation: { threshold: 1.05, strength: 0.35, radius: 1.0, tint: [1.0, 0.16, 0.02], octaves: 4, falloff: 0.6 },
    grain: { microns: 11, amount: 0.06, clump: 0.6, chroma: 0.35 },
    mask: [0.95, 0.58, 0.36],
    spectral: null,
    filter: null,
    description: 'Tungsten colour negative, telecine-scanned. Soft shoulder, gentle colour.',
  },

  triax7266: {
    id: 'triax7266',
    name: 'TRIAX 7266',
    short: 'TX66',
    iso: 200,
    balanceK: 5500,
    process: 'reversal',
    bw: true,
    push: 0,
    pushGamma: 1.0,
    frameMM: [5.79, 4.01],
    crosstalk: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    interimage: 0.0,
    curves: {
      r: curve(0.08, 2.9, 1.6, 0.36, 0.5, 0.0),
      g: curve(0.08, 2.9, 1.6, 0.36, 0.5, 0.0),
      b: curve(0.08, 2.9, 1.6, 0.36, 0.5, 0.0),
    },
    dyeImpurity: { toe: [0, 0, 0], shoulder: [0, 0, 0] },
    print: null,
    halation: { threshold: 1.1, strength: 0.4, radius: 0.9, tint: [1.0, 0.95, 0.9], octaves: 4, falloff: 0.58 },
    grain: { microns: 17, amount: 0.09, clump: 0.85, chroma: 0.0 },
    mask: [0.1, 0.1, 0.1],
    spectral: [0.3, 0.55, 0.15],
    filter: [1, 1, 1],
    description: 'Black-and-white reversal. Crunchy silver grain, deep blacks.',
  },

  koda40: {
    id: 'koda40',
    name: 'KODACHROME 40',
    short: 'K40',
    iso: 40,
    balanceK: 3400,
    process: 'reversal',
    bw: false,
    push: 0,
    pushGamma: 1.0,
    frameMM: [5.79, 4.01],
    crosstalk: [0.93, 0.05, 0.02, 0.04, 0.91, 0.05, 0.02, 0.06, 0.92],
    interimage: 0.24,
    curves: {
      r: curve(0.10, 3.35, 1.72, 0.36, 0.50, 0.05),
      g: curve(0.11, 3.35, 1.76, 0.36, 0.48, 0.0),
      b: curve(0.12, 3.28, 1.82, 0.34, 0.46, -0.05),
    },
    dyeImpurity: { toe: [-0.03, 0.0, 0.03], shoulder: [-0.06, -0.01, 0.07] },
    print: null,
    halation: { threshold: 1.15, strength: 0.42, radius: 0.95, tint: [1.0, 0.22, 0.04], octaves: 4, falloff: 0.58 },
    grain: { microns: 9, amount: 0.044, clump: 0.48, chroma: 0.30 },
    mask: [0.1, 0.1, 0.1],
    spectral: null,
    filter: null,
    description: 'Iconic 1970s archival home-movie reversal. Warm crimson reds, golden highlights, fine grain.',
  },
});

// ───────────────────────────── Super 8 mechanics ─────────────────────────────

export const SUPER8 = deepFreeze({
  cadences: [16, 18],
  slowmoFactor: 4, // camera runs film 4× faster (72 fps) → 0.25× on an 18 fps projector
  gateAspect: 4 / 3,
  cornerRadius: 0.035, // fraction of gate height
  weave: { stiffness: 220, damping: 9.5, kickX: 0.42, kickY: 0.7, rotationDeg: 0.18, noiseHz: 0.7 },
  flicker: 0.015,
  leaderFrames: 15,
});

export const SUPER8_FRAMING = deepFreeze({
  standard: { id: 'standard', label: 'STANDARD 4:3', overscan: 0, strip: false },
  overscan: { id: 'overscan', label: 'FULL OVERSCAN', overscan: 1, strip: false },
  strip: { id: 'strip', label: 'VERTICAL STRIP', overscan: 1, strip: true },
});

export const CARTRIDGE = deepFreeze({
  lengthFt: 50,
  capacityFrames: 2700, // 2m30s at 18 fps
  nominalFps: 18,
  leaderFrames: 15,
});

// ───────────────────────────── Vidicon tubes ─────────────────────────────

export const VIDICON_TUBES = deepFreeze({
  new: {
    id: 'new',
    label: 'BRAND NEW',
    year: 1982,
    gamma: 0.65, // photoconductor transfer gamma (antimony trisulfide ≈ 0.65)
    blackLevel: 0.02,
    tauDark: 0.018, // seconds — shadows/mids discharge in ~1 frame
    tauHighlight: 0.11, // seconds — specular decay constant
    lagKnee: 0.85, // linear luminance where τ starts rising toward tauHighlight
    lagGamma: 1.6,
    trailGain: 0.55,
    burnThreshold: 6.0, // linear luminance overload threshold
    burnGain: 0.12,
    burnDecay: 4.0, // seconds
    burnAngle: 0.0, // radians from vertical
    bandwidthMHz: 5.0,
    chromaBandwidthMHz: 1.5,
    chromaLagPx: 0.8,
    saturation: 1.0,
    prism: 0.0,
    noise: 0.012,
    sharpness: 1.15,
  },
  aged: {
    id: 'aged',
    label: 'AGED / WORN',
    year: 1978,
    gamma: 0.7,
    blackLevel: 0.05,
    tauDark: 0.045,
    tauHighlight: 0.75,
    lagKnee: 0.55,
    lagGamma: 1.2,
    trailGain: 1.0,
    burnThreshold: 2.4,
    burnGain: 0.65,
    burnDecay: 8.0,
    burnAngle: 0.35,
    bandwidthMHz: 2.8,
    chromaBandwidthMHz: 0.9,
    chromaLagPx: 2.6,
    saturation: 0.82,
    prism: 0.1,
    noise: 0.035,
    sharpness: 0.85,
  },
  anime: {
    id: 'anime',
    label: 'ANIME / VIVID',
    year: 1984,
    gamma: 0.62,
    blackLevel: 0.03,
    tauDark: 0.025,
    tauHighlight: 0.5,
    lagKnee: 0.6,
    lagGamma: 1.35,
    trailGain: 1.6,
    burnThreshold: 3.2,
    burnGain: 0.45,
    burnDecay: 6.0,
    burnAngle: 0.2,
    bandwidthMHz: 4.2,
    chromaBandwidthMHz: 1.3,
    chromaLagPx: 1.6,
    saturation: 1.5,
    prism: 1.0,
    noise: 0.018,
    sharpness: 1.05,
  },
});

export const VIDICON_WB = deepFreeze({
  indoor: { id: 'indoor', label: 'INDOOR 3200K', kelvin: 3200 },
  outdoor: { id: 'outdoor', label: 'OUTDOOR 5600K', kelvin: 5600 },
});

export const VIDICON = deepFreeze({
  burnColor: [0.88, 0.08, 0.96],
  recordFps: 29.97,
  ntsc: { activeLineUs: 52.6, tvlPerMHz: 80, lines: 525, activeLines: 483 },
  warmup: { ambientC: 22, operatingC: 48, timeConstantS: 140 },
});

// ───────────────────────────── Signal Matrix ─────────────────────────────

export const MATRIX_MODULES = deepFreeze({
  vidicon: { id: 'vidicon', label: 'VIDICON TUBE', stage: 'sensor', temporal: 'tube' },
  super8: { id: 'super8', label: 'SUPER 8 GATE', stage: 'film', temporal: 'cine' },
  film35: { id: 'film35', label: '35MM PRINT', stage: 'film', temporal: 'still' },
});

export const MATRIX_PATCHES = deepFreeze([
  { id: 'tube-to-35', name: 'TUBE → 35MM', chain: ['vidicon', 'film35'] },
  { id: 'tube-to-s8', name: 'TUBE → SUPER 8', chain: ['vidicon', 'super8'] },
  { id: 's8-telecine', name: 'S8 → TUBE TELECINE', chain: ['super8', 'vidicon'] },
  { id: 's8-blowup', name: 'S8 → 35MM BLOW-UP', chain: ['super8', 'film35'] },
  { id: 'full-chain', name: 'TUBE → S8 → 35MM', chain: ['vidicon', 'super8', 'film35'] },
]);

export const MATRIX_MAX_MODULES = 3;

// ───────────────────────────── Darkroom ─────────────────────────────

export const DEVELOP = deepFreeze({
  stillSeconds: 20,
  reelSeconds: 30,
  thumbEdge: 512,
});

// ───────────────────────────── Lookups ─────────────────────────────

export const getFilmStock = (id) => FILM_STOCKS[id] ?? FILM_STOCKS.liminal640t;
export const getSuper8Stock = (id) => SUPER8_STOCKS[id] ?? SUPER8_STOCKS.reverie100d;
export const getTube = (id) => VIDICON_TUBES[id] ?? VIDICON_TUBES.new;
export const getFraming = (id) => SUPER8_FRAMING[id] ?? SUPER8_FRAMING.standard;

/** Super 8 cartridge frames consumed per wall-clock second at the given cadence. */
export function filmFramesPerSecond(fps, slowmo) {
  return slowmo ? CARTRIDGE.nominalFps * SUPER8.slowmoFactor : fps;
}

/** Format remaining cartridge frames as projected MM:SS at the nominal 18 fps. */
export function formatFootage(frames) {
  const seconds = Math.max(0, Math.floor(frames / CARTRIDGE.nominalFps));
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
