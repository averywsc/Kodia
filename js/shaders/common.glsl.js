/**
 * AANALOG STUDIO — Common GLSL Chunks
 * Shared mathematical primitives: color conversions, log/density utilities, asymmetric H&D
 * characteristic curve, 2D/3D simplex noise, blue-noise-like interleaved gradient noise, and
 * display ODT / sRGB transfer functions.
 *
 * Registered as chunk <common> in ProgramLibrary.
 */

export const COMMON_GLSL = /* glsl */ `
const float PI = 3.14159265359;
const float TAU = 6.28318530718;
const float LOG10_MID_GREY = -0.74472749489; // log10(0.18)
const float INV_LN10 = 0.43429448190;
const float LN10 = 2.30258509299;
const vec3 REC709_LUMA = vec3(0.2126, 0.7152, 0.0722);

float luma(vec3 c) {
  return dot(c, REC709_LUMA);
}

vec3 log10v(vec3 x) {
  return log(max(x, vec3(1e-6))) * INV_LN10;
}

float log10f(float x) {
  return log(max(x, 1e-6)) * INV_LN10;
}

vec3 exp10v(vec3 x) {
  return exp(clamp(x, vec3(-12.0), vec3(12.0)) * LN10);
}

float exp10f(float x) {
  return exp(clamp(x, -12.0, 12.0) * LN10);
}

// Numerically stable softplus: log(1 + exp(x))
float softplus(float x) {
  return x > 20.0 ? x : (x < -20.0 ? 0.0 : log(1.0 + exp(x)));
}

// Asymmetric Hurter & Driffield (H&D) characteristic S-curve.
// Exact analytical match to Presets.js specification:
//   x        : log10(E) - log10(0.18)
//   dmin/max : base+fog minimum and saturation maximum optical density
//   gamma    : straight-line slope (dD / d log10 E)
//   toe/shld : independent smoothness radii for toe roll-in and shoulder clamp
//   offset   : per-layer speed shift in log10 E
float hdCurve(float x, float dmin, float dmax, float gamma, float toe, float shoulder, float offset) {
  float L = gamma * (x - offset);
  float halfSpan = 0.5 * (dmax - dmin);
  float lo = -halfSpan;
  float hi = halfSpan;
  float safeToe = max(toe, 1e-3);
  float safeSh = max(shoulder, 1e-3);
  float t = lo + safeToe * softplus((L - lo) / safeToe);
  float g = hi - safeSh * softplus((hi - t) / safeSh);
  return dmin + halfSpan + g;
}

// Linear <-> NTSC YIQ (Rec.709 / SMPTE-C compatible transform for analog chroma bandwidth & lag)
vec3 rgbToYiq(vec3 c) {
  return vec3(
    dot(c, vec3(0.299, 0.587, 0.114)),
    dot(c, vec3(0.5959, -0.2746, -0.3213)),
    dot(c, vec3(0.2115, -0.5227, 0.3112))
  );
}

vec3 yiqToRgb(vec3 yiq) {
  return vec3(
    yiq.x + 0.9563 * yiq.y + 0.6210 * yiq.z,
    yiq.x - 0.2721 * yiq.y - 0.6474 * yiq.z,
    yiq.x - 1.1070 * yiq.y + 1.7046 * yiq.z
  );
}

// Exact sRGB OETF (linear -> sRGB display-encoded)
vec3 linearToSrgb(vec3 c) {
  vec3 x = max(c, vec3(0.0));
  vec3 lo = 12.92 * x;
  vec3 hi = 1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), x));
}

// Exact sRGB EOTF (sRGB -> linear, used as mobile WebKit video fallback)
vec3 srgbToLinear(vec3 c) {
  vec3 x = clamp(c, 0.0, 1.0);
  vec3 lo = x / 12.92;
  vec3 hi = pow((x + 0.055) / 1.055, vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), x));
}

// Soft highlight roll-off display transform (preserves midtones 1:1 up to 0.72, gently compresses
// RGBA16F highlight headroom > 1.0 into [0, 1] without hue shifts).
vec3 displayToneMap(vec3 c) {
  vec3 x = max(c, vec3(0.0));
  float Y = luma(x);
  if (Y <= 0.72) return x;
  // C1 shoulder mapping [0.72, inf) -> [0.72, 1.0)
  float knee = 0.72;
  float span = 1.0 - knee;
  float t = (Y - knee) / span;
  float Ym = knee + span * (t / (1.0 + t));
  vec3 scaled = x * (Ym / max(Y, 1e-6));
  // Subtle natural highlight desaturation as channels approach display white
  float desat = smoothstep(0.85, 3.5, Y) * 0.55;
  return mix(scaled, vec3(Ym), desat);
}

// ───────────────────────────── Hashes & Noise ─────────────────────────────

// PCG-inspired 2D/3D integer hash — artifact-free on mobile GPUs without sin() banding.
float hash12(vec2 p) {
  uvec2 q = uvec2(ivec2(floor(p))) * uvec2(1597334673u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334673u;
  n = (n ^ (n >> 13u)) * 1274126177u;
  return float(n ^ (n >> 16u)) * (1.0 / 4294967295.0);
}

vec2 hash22(vec2 p) {
  uvec2 q = uvec2(ivec2(floor(p))) * uvec2(1597334673u, 3812015801u);
  uvec2 n = (q.x ^ q.y) * uvec2(1597334673u, 3812015801u);
  n = (n ^ (n >> 13u)) * 1274126177u;
  return vec2(n ^ (n >> 16u)) * (1.0 / 4294967295.0);
}

float hash13(vec3 p) {
  uvec3 q = uvec3(ivec3(floor(p))) * uvec3(1597334673u, 3812015801u, 2798796415u);
  uint n = (q.x ^ q.y ^ q.z) * 1597334673u;
  n = (n ^ (n >> 13u)) * 1274126177u;
  return float(n ^ (n >> 16u)) * (1.0 / 4294967295.0);
}

// High-frequency blue-noise-spectrum approximation via triangular-PDF spatial difference + IGN.
float interleavedGradientNoise(vec2 px, float seed) {
  vec2 p = px + fract(seed * vec2(0.7548776662, 0.5698402909)) * 256.0;
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// High-pass filtered blue-noise approximation in [-1, 1] with zero DC bias.
float blueNoise(vec2 px, float seed) {
  float c = interleavedGradientNoise(px, seed);
  float n = interleavedGradientNoise(px + vec2(0.0, 1.0), seed);
  float s = interleavedGradientNoise(px - vec2(0.0, 1.0), seed);
  float e = interleavedGradientNoise(px + vec2(1.0, 0.0), seed);
  float w = interleavedGradientNoise(px - vec2(1.0, 0.0), seed);
  float avg = 0.25 * (n + s + e + w);
  return clamp((c - avg) * 2.2, -1.0, 1.0);
}

// 2D Simplex Noise (Gustavson / Ashima), range [-1, 1].
vec3 mod289_3(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec2 mod289_2(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec3 permute3(vec3 x) { return mod289_3(((x * 34.0) + 1.0) * x); }

float snoise2(vec2 v) {
  const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod289_2(i);
  vec3 p = permute3(permute3(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

// Rounded-rectangle signed distance field (negative inside, positive outside).
float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// Line segment distance for procedural scratches and hand-scratched leader glyphs.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}
`;
