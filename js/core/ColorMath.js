/**
 * AANALOG STUDIO — Color Math (CPU side)
 *
 * Produces the 3×3 matrices fed to shaders as uniforms:
 *  - Planckian locus via Krystek's rational approximation in CIE 1960 UCS (1000–15000 K)
 *  - Duv (tint) offsets perpendicular to the locus
 *  - Bradford chromatic adaptation, wrapped into linear-sRGB (Rec.709 primaries, D65)
 *
 * All matrices are row-major arrays here; use mat3ToGL() before uniformMatrix3fv.
 */

export const D65_XY = Object.freeze([0.31271, 0.32902]);
export const REC709_LUMA = Object.freeze([0.2126, 0.7152, 0.0722]);

const RGB_TO_XYZ = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.072175, 0.0193339, 0.119192, 0.9503041];
const XYZ_TO_RGB = [3.2404542, -1.5371385, -0.4985314, -0.969266, 1.8760108, 0.041556, 0.0556434, -0.2040259, 1.0572252];
const BRADFORD = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
const BRADFORD_INV = [0.9869929, -0.1470543, 0.1599627, 0.4323053, 0.5183603, 0.0492912, -0.0085287, 0.0400428, 0.9684867];

const REFERENCE_K = 6504;

export function identity3() {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

export function mul3(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return o;
}

export function mulVec3(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

export function transpose3(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

export function lerp3(a, b, t) {
  const o = new Array(9);
  for (let i = 0; i < 9; i++) o[i] = a[i] + (b[i] - a[i]) * t;
  return o;
}

/** Scale matrix rows so that it maps (1,1,1) → (1,1,1) luminance-equivalently (keeps exposure). */
export function normalizeLuminance(m) {
  const white = mulVec3(m, [1, 1, 1]);
  const y = REC709_LUMA[0] * white[0] + REC709_LUMA[1] * white[1] + REC709_LUMA[2] * white[2];
  const s = y > 1e-6 ? 1 / y : 1;
  return m.map((v) => v * s);
}

/** Column-major Float32Array for gl.uniformMatrix3fv(loc, false, …). */
export function mat3ToGL(m, out = new Float32Array(9)) {
  out[0] = m[0];
  out[1] = m[3];
  out[2] = m[6];
  out[3] = m[1];
  out[4] = m[4];
  out[5] = m[7];
  out[6] = m[2];
  out[7] = m[5];
  out[8] = m[8];
  return out;
}

/** Krystek (1985) Planckian locus in CIE 1960 (u, v). */
export function planckianUV(kelvin) {
  const T = Math.min(15000, Math.max(1000, kelvin));
  const T2 = T * T;
  const u = (0.860117757 + 1.54118254e-4 * T + 1.28641212e-7 * T2) / (1 + 8.42420235e-4 * T + 7.08145163e-7 * T2);
  const v = (0.317398726 + 4.22806245e-5 * T + 4.20481691e-8 * T2) / (1 - 2.89741816e-5 * T + 1.61456053e-7 * T2);
  return [u, v];
}

/** CCT + Duv → CIE 1931 xy. Positive Duv lies above the locus (greenish). */
export function cctToXY(kelvin, duv = 0) {
  let [u, v] = planckianUV(kelvin);
  if (duv !== 0) {
    const [u2, v2] = planckianUV(kelvin + 1);
    const du = u2 - u;
    const dv = v2 - v;
    const len = Math.hypot(du, dv) || 1;
    u += duv * (dv / len);
    v += duv * (-du / len);
  }
  const d = 2 * u - 8 * v + 4;
  return [(3 * u) / d, (2 * v) / d];
}

export function xyToXYZ([x, y]) {
  return [x / y, 1, (1 - x - y) / y];
}

/** UI tint units (−100…+100, + = magenta) → Duv. */
export function tintToDuv(tint) {
  return -tint * 0.0002;
}

/** Bradford adaptation mapping white `srcXY` onto white `dstXY`, expressed in linear sRGB. */
export function catMatrixXY(srcXY, dstXY) {
  const src = mulVec3(BRADFORD, xyToXYZ(srcXY));
  const dst = mulVec3(BRADFORD, xyToXYZ(dstXY));
  const D = [dst[0] / src[0], 0, 0, 0, dst[1] / src[1], 0, 0, 0, dst[2] / src[2]];
  const M = mul3(BRADFORD_INV, mul3(D, BRADFORD));
  return mul3(XYZ_TO_RGB, mul3(M, RGB_TO_XYZ));
}

/**
 * White balance: treat light of `sourceK`(+tint) as neutral. Relative to a Planckian 6504 K
 * reference so (6504, 0) is an exact identity.
 */
export function whiteBalanceMatrix(sourceK, tint = 0, targetK = REFERENCE_K) {
  return catMatrixXY(cctToXY(sourceK, tintToDuv(tint)), cctToXY(targetK, 0));
}

/**
 * Colour cast a film balanced for `stockK` acquires when exposed under `sceneK` light.
 * The device feed is assumed auto-white-balanced (neutral = scene white), so the cast is the
 * adaptation mapping the stock's white onto the scene illuminant's white. 3200K stock under
 * 5600K daylight → blue cast (the classic tungsten-film-outdoors look).
 */
export function filmCastMatrix(stockK, sceneK, strength = 1) {
  const cast = catMatrixXY(cctToXY(stockK, 0), cctToXY(sceneK, 0));
  return lerp3(identity3(), cast, Math.max(0, Math.min(2, strength)));
}

/** Scanner/projector white point correction (Re-Develop temperature/tint). */
export function scanMatrix(scanK, tint = 0) {
  return whiteBalanceMatrix(scanK, tint, REFERENCE_K);
}

/** Normalized linear-RGB colour of a blackbody (for UI swatches / telemetry chips). */
export function kelvinToRGB(kelvin) {
  const rgb = mulVec3(XYZ_TO_RGB, xyToXYZ(cctToXY(kelvin, 0)));
  const m = Math.max(rgb[0], rgb[1], rgb[2]);
  return rgb.map((c) => Math.max(0, c / m));
}

export const evToGain = (ev) => Math.pow(2, ev);
export const mired = (kelvin) => 1e6 / kelvin;

export function linearToSRGB(c) {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
