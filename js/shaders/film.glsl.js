/**
 * AANALOG STUDIO — Photochemical Film Shaders (Core A 35mm & Core B Super 8 emulsion)
 *
 *  - filmHalationExtract : Isolates linear specular highlights above threshold (> 1.0) and
 *                          weights backscatter toward deep red-orange (remjet-free base bounce).
 *  - filmDevelop         : Complete sensitometric pipeline:
 *                          linear RGB -> cos^4 optical lens vignette -> stock cast / B&W red filter
 *                          -> additive remjet-free halation + procedural hinge light-seal leak +
 *                             quartz Data Back 7-segment LED date imprint (ALL BEFORE density formation!)
 *                          -> log10 exposure -> 3x3 interlayer spectral crosstalk
 *                          -> per-layer asymmetric H&D curves + DIR inter-image inhibition
 *                          -> density-modulated multi-octave simplex + blue-noise silver grain
 *                          -> live orange-mask negative view OR reversal projection OR
 *                             negative-to-positive RA-4/2383 paper print + optional 35mm rabbet border.
 */

export const FILM_HALATION_EXTRACT_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image;
uniform mat3 u_castMat;
uniform float u_pushGain;
uniform float u_threshold;
uniform vec3 u_halationTint;
uniform float u_bw;
uniform vec3 u_spectral;
uniform vec3 u_bwFilterTint;
uniform float u_bwFilter;

void main() {
  vec3 lin = max(texture(u_image, v_uv).rgb, vec3(0.0));
  lin = max(u_castMat * lin, vec3(0.0)) * u_pushGain;

  float Y;
  if (u_bw > 0.5) {
    vec3 sens = u_spectral * mix(vec3(1.0), u_bwFilterTint, u_bwFilter);
    sens /= max(sens.r + sens.g + sens.b, 1e-4);
    Y = dot(lin, sens);
  } else {
    Y = max(luma(lin), max(lin.r, max(lin.g, lin.b)) * 0.72);
  }

  float knee = 0.12;
  float diff = Y - u_threshold;
  float excess = 0.5 * (diff + sqrt(diff * diff + knee * knee)) - 0.5 * knee;
  excess = max(excess, 0.0);

  float energy = excess / (1.0 + excess * 0.14);
  vec3 srcNorm = lin / max(Y, 1e-4);
  vec3 tint = u_bw > 0.5 ? u_halationTint : u_halationTint * mix(vec3(1.0), clamp(srcNorm, 0.2, 2.0), 0.25);

  fragColor = vec4(tint * energy, 1.0);
}
`;

export const FILM_DEVELOP_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image;
uniform sampler2D u_halo;
uniform vec2 u_resolution;
uniform float u_frame;
uniform float u_grainSeed;

uniform int u_process;        // 0 = negative, 1 = reversal
uniform float u_bw;           // 1 = black & white panchromatic
uniform float u_negativeView; // 1 = live backlit negative viewfinder
uniform float u_developPhase; // < 0 = normal (1.0), 0.0..1.0 = live C-41 chemical bath -> backlit negative -> positive print
uniform mat3 u_castMat;
uniform mat3 u_crosstalkMat;
uniform mat3 u_scanMat;
uniform float u_pushGain;
uniform float u_interimage;

uniform vec4 u_hd0R;
uniform vec2 u_hd1R;
uniform vec4 u_hd0G;
uniform vec2 u_hd1G;
uniform vec4 u_hd0B;
uniform vec2 u_hd1B;

uniform vec3 u_dyeToe;
uniform vec3 u_dyeShoulder;

uniform vec4 u_print0;
uniform vec4 u_print1;
uniform vec3 u_printerLights;

uniform vec3 u_mask;

uniform vec3 u_spectral;
uniform vec3 u_bwFilterTint;
uniform float u_bwFilter;

uniform float u_halationStrength;
uniform vec2 u_frameMM;
uniform float u_grainMicrons;
uniform float u_grainSize;
uniform float u_grainAmount;
uniform float u_grainClump;
uniform float u_grainChroma;

// Physical camera-body & darkroom film extras
uniform float u_vignette;     // cos^4 rangefinder optical corner falloff (0..1.5)
uniform float u_bloom;        // vintage Pro-Mist spherical optical highlight mist (0..1.5)
uniform float u_chromaFringe; // subtle radial rangefinder lateral CA (0..1.5)
uniform float u_lightLeak;    // organic film-back hinge light-seal leak (0..1.5)
uniform float u_filmBorder;   // 1 = 35mm film gate rabbet border
uniform float u_dateMode;     // 0 = off, 1 = 'YY MM DD, 2 = MM DD 'YY
uniform vec4 u_dateA;         // (y1, y2, m1, m2)
uniform vec2 u_dateB;         // (d1, d2)

vec3 evalFilmHD(vec3 x) {
  return vec3(
    hdCurve(x.r, u_hd0R.x, u_hd0R.y, u_hd0R.z, u_hd0R.w, u_hd1R.x, u_hd1R.y),
    hdCurve(x.g, u_hd0G.x, u_hd0G.y, u_hd0G.z, u_hd0G.w, u_hd1G.x, u_hd1G.y),
    hdCurve(x.b, u_hd0B.x, u_hd0B.y, u_hd0B.z, u_hd0B.w, u_hd1B.x, u_hd1B.y)
  );
}

// ───────────────────────────── Quartz LED Data Back (7-Segment SDF) ─────────────────────────────

// Bitmask for segments: 0:top, 1:topR, 2:botR, 3:bot, 4:botL, 5:topL, 6:mid
int segMask(int d) {
  if (d == 0) return 63;
  if (d == 1) return 6;
  if (d == 2) return 91;
  if (d == 3) return 79;
  if (d == 4) return 102;
  if (d == 5) return 109;
  if (d == 6) return 125;
  if (d == 7) return 7;
  if (d == 8) return 127;
  if (d == 9) return 111;
  return 0;
}

float sdDigit7(vec2 p, int digit) {
  // Slight classic italic slant like a Contax / Yashica Quartz Data Back
  p.x -= (p.y - 0.5) * 0.14;
  int m = segMask(digit);
  float d = 1e5;
  if ((m & 1)  != 0) d = min(d, sdSegment(p, vec2(0.18, 0.92), vec2(0.82, 0.92)));
  if ((m & 2)  != 0) d = min(d, sdSegment(p, vec2(0.84, 0.88), vec2(0.84, 0.54)));
  if ((m & 4)  != 0) d = min(d, sdSegment(p, vec2(0.84, 0.46), vec2(0.84, 0.12)));
  if ((m & 8)  != 0) d = min(d, sdSegment(p, vec2(0.18, 0.08), vec2(0.82, 0.08)));
  if ((m & 16) != 0) d = min(d, sdSegment(p, vec2(0.16, 0.46), vec2(0.16, 0.12)));
  if ((m & 32) != 0) d = min(d, sdSegment(p, vec2(0.16, 0.88), vec2(0.16, 0.54)));
  if ((m & 64) != 0) d = min(d, sdSegment(p, vec2(0.20, 0.50), vec2(0.80, 0.50)));
  return d;
}

// Evaluates warm glowing amber-red quartz LED date imprint burned onto bottom-right film corner
vec3 quartzDateExposure(vec2 uv) {
  if (u_dateMode < 0.5) return vec3(0.0);
  // Bounding box in bottom-right corner of 35mm frame (inset comfortably inside border)
  vec2 origin = vec2(0.705, 0.062);
  vec2 boxSize = vec2(0.225, 0.044);
  vec2 q = (uv - origin) / boxSize;
  if (q.x < -0.15 || q.x > 1.15 || q.y < -0.5 || q.y > 1.5) return vec3(0.0);

  // 8 character slots across width (e.g. '26 12 15 or 12 15 '26)
  float slotF = q.x * 8.6;
  int slot = int(floor(slotF));
  vec2 lp = vec2(fract(slotF), q.y);

  float d = 1e5;
  int y1 = int(u_dateA.x + 0.5);
  int y2 = int(u_dateA.y + 0.5);
  int m1 = int(u_dateA.z + 0.5);
  int m2 = int(u_dateA.w + 0.5);
  int d1 = int(u_dateB.x + 0.5);
  int d2 = int(u_dateB.y + 0.5);

  if (u_dateMode < 1.5) {
    // Classic Japanese quartz back: 'YY  MM  DD
    if (slot == 0) {
      // Apostrophe mark
      d = sdSegment(lp, vec2(0.72, 0.94), vec2(0.64, 0.72));
    } else if (slot == 1) d = sdDigit7(lp, y1);
    else if (slot == 2) d = sdDigit7(lp, y2);
    else if (slot == 4) d = sdDigit7(lp, m1);
    else if (slot == 5) d = sdDigit7(lp, m2);
    else if (slot == 7) d = sdDigit7(lp, d1);
    else if (slot == 8) d = sdDigit7(lp, d2);
  } else {
    // US style: MM  DD  'YY
    if (slot == 0) d = sdDigit7(lp, m1);
    else if (slot == 1) d = sdDigit7(lp, m2);
    else if (slot == 3) d = sdDigit7(lp, d1);
    else if (slot == 4) d = sdDigit7(lp, d2);
    else if (slot == 6) d = sdSegment(lp, vec2(0.72, 0.94), vec2(0.64, 0.72));
    else if (slot == 7) d = sdDigit7(lp, y1);
    else if (slot == 8) d = sdDigit7(lp, y2);
  }

  // Crisp glowing LED filament + warm soft emulsion halation halo around the quartz imprint
  float core = smoothstep(0.115, 0.042, d);
  float glow = exp(-d * 6.5) * 0.42;
  vec3 ledEmission = vec3(3.4, 0.82, 0.10) * core + vec3(1.6, 0.24, 0.03) * glow;
  return ledEmission;
}

// ───────────────────────────── Procedural Film-Back Hinge Light Leak ─────────────────────────────

vec3 hingeLightLeak(vec2 uv, float strength, float seed) {
  if (strength <= 1e-3) return vec3(0.0);
  float s = fract(seed * 0.137) * 6.28318;
  // Asymmetric vertical curtain of warm fog leaking from right film-door hinge + slight corner flare
  float edgeX = smoothstep(0.54, 1.0, uv.x + 0.08 * sin(uv.y * 4.2 + s));
  float band = exp(-pow((uv.x - (0.86 + 0.06 * sin(s))) / 0.11, 2.0));
  float mottling = 0.65 + 0.35 * snoise2(vec2(uv.x * 3.5, uv.y * 4.0 + s));
  float vertFade = 0.45 + 0.55 * smoothstep(0.05, 0.88, uv.y + 0.12 * cos(s));

  // Primary crimson-orange rear-door leak + hot amber core near the hinge seam
  vec3 crimson = vec3(1.55, 0.24, 0.04) * edgeX * vertFade * mottling;
  vec3 amberCore = vec3(1.90, 0.72, 0.14) * band * smoothstep(0.15, 0.85, uv.y) * mottling;
  // Subtle opposite-corner violet-red fog kiss
  float corner = exp(-length((uv - vec2(0.04, 0.92)) * vec2(2.6, 2.2)) * 2.4);
  vec3 cornerLeak = vec3(0.85, 0.12, 0.22) * corner;

  return (crimson * 0.65 + amberCore * 0.72 + cornerLeak * 0.4) * strength;
}

// ───────────────────────────── Luminance-Modulated Silver-Halide Grain ─────────────────────────────

vec3 silverHalideGrain(vec2 uv, vec3 normDensity, float seed) {
  if (u_grainAmount <= 1e-4) return vec3(0.0);

  vec2 mmPos = uv * u_frameMM;
  float physFreq = 1000.0 / max(u_grainMicrons * max(u_grainSize, 0.25), 2.0);
  float maxSafeFreq = 0.42 * (u_resolution.x / max(u_frameMM.x, 1.0));
  float baseFreq = min(physFreq, maxSafeFreq);
  float fineFreq = min(physFreq * 2.05, maxSafeFreq * 1.45);

  vec2 j0 = hash22(vec2(seed * 1.37, 17.3)) * 127.0;
  vec2 j1 = hash22(vec2(seed * 2.91 + 5.1, 43.7)) * 127.0;
  vec2 j2 = hash22(vec2(seed * 4.13 + 9.7, 89.1)) * 127.0;

  float clumpCoarse = snoise2(mmPos * (baseFreq * 0.48) + j0);
  float clumpMed = snoise2(mmPos * baseFreq + j1);
  float fineCrystal = blueNoise(uv * u_resolution + j2 * 0.5, seed);
  float fineSimplex = snoise2(mmPos * fineFreq + j2);

  float avgD = clamp(dot(normDensity, vec3(0.3333333)), 0.0, 1.0);
  float highlightTight = smoothstep(0.55, 0.95, avgD);
  float midPeak = 0.45 + 0.78 * sin(PI * clamp(avgD, 0.05, 0.95));
  float shadowTaper = smoothstep(0.0, 0.16, avgD) * 0.75 + 0.25;

  float clumpMix = u_grainClump * mix(1.0, 0.32, highlightTight);
  float coarseW = 0.38 * clumpMix;
  float medW = 0.42 * mix(0.85, 0.45, highlightTight);
  float fineW = mix(0.32, 0.72, highlightTight);

  float monoGrain = clumpCoarse * coarseW + clumpMed * medW + (fineCrystal * 0.65 + fineSimplex * 0.35) * fineW;

  vec3 grainVec = vec3(monoGrain);
  if (u_grainChroma > 1e-3 && u_bw < 0.5) {
    float gR = snoise2(mmPos * (baseFreq * 0.92) + j0 + vec2(31.7, 11.3));
    float gG = snoise2(mmPos * (baseFreq * 0.96) + j1 + vec2(71.1, 29.5));
    float gB = snoise2(mmPos * (baseFreq * 0.88) + j2 + vec2(19.3, 67.9));
    vec3 chromaCloud = vec3(gR, gG, gB);
    chromaCloud -= vec3(dot(chromaCloud, vec3(0.3333333)));
    grainVec += chromaCloud * (u_grainChroma * 0.65);
  }

  vec3 chanVar = (0.45 + 0.75 * sin(PI * clamp(normDensity, vec3(0.05), vec3(0.95)))) * shadowTaper;
  return grainVec * chanVar * (u_grainAmount * midPeak * 1.35);
}

void main() {
  // Optional 35mm film gate rabbet border (insets the active frame slightly inside matte film edge)
  vec2 uv = v_uv;
  float borderMask = 1.0;
  if (u_filmBorder > 0.5) {
    vec2 pad = vec2(0.024, 0.036);
    uv = (v_uv - pad) / (1.0 - 2.0 * pad);
    float rough = snoise2(v_uv * 110.0) * 0.0009;
    float sd = sdRoundBox(uv - 0.5, vec2(0.5) - vec2(0.002), 0.012) + rough;
    float aa = max(fwidth(sd), 0.0016);
    borderMask = 1.0 - smoothstep(-aa, aa, sd);
  }

  vec2 sampleUv = clamp(uv, 0.0, 1.0);
  vec3 lin;
  if (u_chromaFringe > 1e-3) {
    // Authentic radial vintage rangefinder lateral chromatic aberration (zero at optical center)
    vec2 radial = sampleUv - 0.5;
    float r2 = dot(radial, radial);
    vec2 shift = radial * (r2 * 0.011 * u_chromaFringe);
    lin.r = max(texture(u_image, clamp(sampleUv + shift, 0.0, 1.0)).r, 0.0);
    lin.g = max(texture(u_image, sampleUv).g, 0.0);
    lin.b = max(texture(u_image, clamp(sampleUv - shift, 0.0, 1.0)).b, 0.0);
  } else {
    lin = max(texture(u_image, sampleUv).rgb, vec3(0.0));
  }
  vec3 halo = max(texture(u_halo, sampleUv).rgb, vec3(0.0));

  // 1. Vintage rangefinder cos^4 optical lens vignetting in linear space
  if (u_vignette > 1e-3) {
    vec2 vp = (sampleUv - 0.5) * vec2(1.0, 0.85);
    float r2 = dot(vp, vp);
    float cos4 = 1.0 / pow(1.0 + r2 * 0.95, 2.0);
    lin *= mix(1.0, cos4, clamp(u_vignette, 0.0, 1.5));
  }

  // 1b. Soft Pro-Mist / Vintage Spherical Optical Glow around bright practicals
  if (u_bloom > 1e-3) {
    float hEnergy = max(halo.r, max(halo.g, halo.b));
    lin += vec3(1.0, 0.94, 0.86) * (hEnergy * 0.24 * u_bloom);
  }

  // 2. Illuminant cast & push exposure
  lin = max(u_castMat * lin, vec3(0.0)) * u_pushGain;

  // 3. Panchromatic spectral sensitivity & deep-red sky filter for B&W stocks
  if (u_bw > 0.5) {
    vec3 sens = u_spectral * mix(vec3(1.0), u_bwFilterTint, u_bwFilter);
    sens /= max(sens.r + sens.g + sens.b, 1e-4);
    lin = vec3(dot(lin, sens));
  }

  // 4. Additive remjet-free halation + film-back light leak BEFORE density formation
  lin += halo * u_halationStrength;
  lin += hingeLightLeak(sampleUv, u_lightLeak, u_grainSeed);

  // 5. Log-10 exposure space + 3x3 interlayer spectral crosstalk
  vec3 logE = log10v(lin + vec3(1e-5));
  vec3 x = logE - vec3(LOG10_MID_GREY);
  x = u_crosstalkMat * x;

  // 5b. Quartz LED Data Back exposure applied after spectral crosstalk so the iconic
  //     amber-red LED imprint stays warm amber-red even on false-color Aerochrome IR,
  //     while still obeying the stock's H&D shoulder, grain, and negative inversion!
  vec3 qDate = quartzDateExposure(sampleUv);
  if (qDate.r + qDate.g + qDate.b > 1e-4) {
    vec3 led = u_bw > 0.5 ? vec3(luma(qDate) * 1.6) : qDate;
    vec3 curE = exp10v(x + vec3(LOG10_MID_GREY));
    x = log10v(curE + led + vec3(1e-5)) - vec3(LOG10_MID_GREY);
  }

  // 6. Asymmetric H&D curves (negative vs reversal)
  vec3 dMin = vec3(u_hd0R.x, u_hd0G.x, u_hd0B.x);
  vec3 dMax = vec3(u_hd0R.y, u_hd0G.y, u_hd0B.y);
  vec3 dRef = evalFilmHD(vec3(0.0));

  float avgX = dot(x, vec3(0.3333333));
  float wToe = smoothstep(0.15, -1.15, avgX);
  float wShoulder = smoothstep(0.15, 1.25, avgX);

  vec3 outLinear;

  if (u_process == 1) {
    vec3 D = evalFilmHD(-x);
    vec3 dRel = D - dRef;
    float dMean = dot(dRel, vec3(0.3333333));
    dRel = dRel + u_interimage * (dRel - vec3(dMean));

    vec3 normExp = clamp((dMax - D) / max(dMax - dMin, vec3(0.1)), 0.0, 1.0);
    vec3 grain = silverHalideGrain(sampleUv, normExp, u_grainSeed);

    float scanDensity = -u_print1.z * 0.30103;
    vec3 Dfinal = dRel + 0.7447275 + scanDensity + grain + wToe * u_dyeToe + wShoulder * u_dyeShoulder;
    vec3 posOut = max(u_scanMat * exp10v(-Dfinal), vec3(0.0));

    if (u_negativeView > 0.5 || (u_developPhase >= 0.0 && u_developPhase < 0.999)) {
      vec3 Dneg = evalFilmHD(x) + grain;
      vec3 negT = exp10v(-max(Dneg - dMin * 0.55, vec3(0.0)));
      vec3 negBase = u_bw > 0.5 ? vec3(0.92, 0.93, 0.96) : u_mask;
      vec3 negFull = negT * negBase * 2.25;
      if (u_negativeView > 0.5) {
        outLinear = negFull;
      } else {
        // 0.0..0.38: latent orange/silver base emerges in chemical bath -> 0.38..0.58: backlit negative -> 0.58..1.0: positive reversal
        float bath = smoothstep(0.0, 0.38, u_developPhase);
        vec3 baseTint = negBase * 0.92;
        vec3 negStage = mix(baseTint, negFull, bath);
        float invertT = smoothstep(0.56, 1.0, u_developPhase);
        outLinear = mix(negStage, posOut, invertT);
      }
    } else {
      outLinear = posOut;
    }
  } else {
    vec3 D = evalFilmHD(x);
    vec3 dRel = D - dRef;
    float dMean = dot(dRel, vec3(0.3333333));
    dRel = dRel + u_interimage * (dRel - vec3(dMean));

    vec3 normExp = clamp((D - dMin) / max(dMax - dMin, vec3(0.1)), 0.0, 1.0);
    vec3 grain = silverHalideGrain(sampleUv, normExp, u_grainSeed);
    vec3 Dgrained = D + grain;
    vec3 dRelGrained = dRel + grain;

    vec3 negT = exp10v(-max(Dgrained - dMin * 0.55, vec3(0.0)));
    vec3 negFull = negT * u_mask * 2.35;

    if (u_negativeView > 0.5) {
      outLinear = negFull;
    } else {
      float pMin = u_print0.x;
      float pMax = u_print0.y;
      float pGamma = u_print0.z;
      float pToe = u_print0.w;
      float pSh = u_print1.x;
      vec3 logEPaper = -dRelGrained - (u_print1.z * 0.30103 / max(pGamma, 0.5)) + u_printerLights;

      float pMid = hdCurve(0.0, pMin, pMax, pGamma, pToe, pSh, 0.0);
      vec3 P = vec3(
        hdCurve(logEPaper.r, pMin, pMax, pGamma, pToe, pSh, 0.0),
        hdCurve(logEPaper.g, pMin, pMax, pGamma, pToe, pSh, 0.0),
        hdCurve(logEPaper.b, pMin, pMax, pGamma, pToe, pSh, 0.0)
      );

      vec3 Pshifted = (P - vec3(pMid)) + vec3(0.7447275) + wToe * u_dyeToe + wShoulder * u_dyeShoulder;
      vec3 posOut = exp10v(-Pshifted);

      if (u_bw < 0.5) {
        float Y = luma(posOut);
        posOut = mix(vec3(Y), posOut, u_print1.y);
      } else {
        posOut = vec3(luma(posOut));
      }
      posOut = max(u_scanMat * posOut, vec3(0.0));

      if (u_developPhase >= 0.0 && u_developPhase < 0.999) {
        // Real C-41 chemical emergence: pale orange film base -> full silver/dye negative -> RA-4 positive inversion
        float bath = smoothstep(0.0, 0.38, u_developPhase);
        vec3 baseFog = u_mask * (u_bw > 0.5 ? 0.65 : 0.95);
        vec3 negEmerged = mix(baseFog, negFull, bath);
        // Subtle chemical sheen / density build as silver halides reduce in developer
        float invertT = smoothstep(0.56, 1.0, u_developPhase);
        outLinear = mix(negEmerged, posOut, invertT);
      } else {
        outLinear = posOut;
      }
    }
  }

  // Apply 35mm film rabbet border with warm edge scatter bleed when enabled
  if (u_filmBorder > 0.5) {
    vec3 rabbet = vec3(0.006, 0.005, 0.0045);
    vec3 edgeBleed = halo * vec3(1.0, 0.42, 0.12) * (1.0 - borderMask) * 0.25;
    outLinear = mix(rabbet + edgeBleed, outLinear, borderMask);
  }

  fragColor = vec4(outLinear, 1.0);
}
`;
