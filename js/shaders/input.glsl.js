/**
 * AANALOG STUDIO — Input, Metering, Nocturnal HDR Cinema Scene & Calibration Chart Shaders
 *
 *  - input       : Source crop/aspect/zoom/mirror/flipY, C1 SDR-to-HDR headroom reconstruction
 *                  above 1.0, monotonic knee-protected BLC (+1.5 EV), software AE hold.
 *  - aeMeter     : 1x1 spot-weighted ping-pong luminance meter for software AE lock.
 *  - testPattern : Dual-mode procedural RGBA16F linear-light source (u_chartMode):
 *                    0 = Nocturnal Tokyo / Neon Rainy Street HDR Cinema Scene (real > 6.0 linear
 *                        tungsten streetlamps, glowing cyan/crimson neon signs, wet asphalt
 *                        reflections, drifting haze, and sweeping passing headlights to showcase
 *                        remjet-free halation, silver grain, S8 weave, and Vidicon comet tails!)
 *                    1 = Studio Optical & Sensitometric Calibration Chart (Macbeth swatches,
 *                        10-stop linear wedge, resolution chirp, orbiting HDR specular lamp).
 */

export const INPUT_FS = /* glsl */ `
#include <common>

uniform sampler2D u_source;
uniform sampler2D u_aeMeter;
uniform vec2 u_sourceSize;
uniform vec2 u_resolution;

uniform float u_flipY;
uniform float u_mirror;
uniform float u_sourceLinear; // 1 = linear float HDR (RAW / cinema scene), 0 = sRGB8 hardware-decoded
uniform float u_decodeSrgb;   // 1 = mobile WebKit RGBA8 fallback requiring shader sRGB->linear decode
uniform float u_digitalZoom;
uniform float u_targetAspect; // <= 0 keeps source aspect, > 0 center-crops to target aspect

uniform float u_baseEV;       // software EV offset excluding software BLC
uniform float u_blcEV;        // > 0 when software BLC (+1.5 EV) is active
uniform float u_blcKnee;      // highlight knee (0.55)
uniform float u_sdrHeadroom;  // synthetic headroom peak (6.0) for 8-bit inputs
uniform float u_aeEnabled;    // 1 = apply live highlight-protected GPU Auto-Exposure from u_aeMeter
uniform float u_aeLock;       // 1 = freeze metered exposure (software AE lock)
uniform float u_hasMeter;     // 1 = u_aeMeter is valid
uniform mat3 u_wbMat;

// Smooth C1 rational inverse-shoulder restoring highlight headroom above 1.0 from 8-bit feeds.
vec3 reconstructHeadroom(vec3 lin, float peak) {
  float Y = luma(lin);
  float knee = 0.78;
  if (Y <= knee || peak <= 1.01) return lin;
  float t = clamp((Y - knee) / (1.0 - knee), 0.0, 1.0);
  float alpha = 1.0 - (1.0 - knee) / max(peak - knee, 0.05);
  float Yhdr = knee + (1.0 - knee) * (t / max(1.0 - alpha * t, 1e-4));
  return lin * (Yhdr / max(Y, 1e-5));
}

// Monotonic knee-protected exposure lift (lifts shadows & midtones while protecting highlights from clipping)
vec3 applyProtectedGain(vec3 lin, float gain, float knee) {
  if (abs(gain - 1.0) <= 1e-4) return lin;
  if (gain < 1.0) return lin * gain;
  float B = gain - 1.0;
  float Y = max(luma(lin), 0.0);
  float effGain = 1.0 + B / (1.0 + Y / max(knee, 0.08));
  return lin * effGain;
}

// Monotonic knee-protected Backlight Compensation (+1.5 EV shadows, protected highlights)
vec3 applyBLC(vec3 lin, float blcEV, float knee) {
  if (blcEV <= 1e-4) return lin;
  return applyProtectedGain(lin, exp2(blcEV), knee);
}

void main() {
  vec2 uv = v_uv;

  float srcAspect = u_sourceSize.x / max(u_sourceSize.y, 1.0);
  float dstAspect = u_targetAspect > 0.0 ? u_targetAspect : (u_resolution.x / max(u_resolution.y, 1.0));
  vec2 centered = uv - 0.5;
  if (srcAspect > dstAspect) {
    centered.x *= dstAspect / srcAspect;
  } else if (srcAspect < dstAspect) {
    centered.y *= srcAspect / dstAspect;
  }

  centered /= max(u_digitalZoom, 1.0);
  uv = centered + 0.5;

  if (u_mirror > 0.5) uv.x = 1.0 - uv.x;
  if (u_flipY > 0.5) uv.y = 1.0 - uv.y;

  vec3 lin = max(texture(u_source, clamp(uv, 0.0, 1.0)).rgb, vec3(0.0));

  if (u_decodeSrgb > 0.5) {
    lin = srgbToLinear(lin);
  }

  if (u_sourceLinear < 0.5) {
    lin = reconstructHeadroom(lin, u_sdrHeadroom);
  }

  // Highlight-protected photographic Auto-Exposure / Software AE-Lock from 1x1 RGBA16F @aeMeter
  // m.r = current smooth scene luma, m.g = locked ref luma, m.b = locked flag, m.a = active AE gain
  if (u_hasMeter > 0.5) {
    vec4 m = texture(u_aeMeter, vec2(0.5));
    if (u_aeEnabled > 0.5 && m.a > 0.05) {
      lin = applyProtectedGain(lin, clamp(m.a, 0.28, 3.8), 0.72);
    } else if (u_aeLock > 0.5 && m.b > 0.5 && m.r > 1e-4 && m.g > 1e-4) {
      float holdGain = clamp(m.g / m.r, 0.25, 4.0);
      lin *= holdGain;
    }
  }

  lin *= exp2(u_baseEV);
  lin = applyBLC(lin, u_blcEV, u_blcKnee);
  lin = max(u_wbMat * lin, vec3(0.0));

  fragColor = vec4(lin, 1.0);
}
`;

export const AE_METER_FS = /* glsl */ `
#include <common>

uniform sampler2D u_source;
uniform sampler2D u_prev;
uniform float u_flipY;
uniform float u_mirror;
uniform float u_sourceLinear;
uniform float u_decodeSrgb;
uniform float u_aeEnabled;
uniform float u_aeStrength; // 1.0 for live camera / media, gentler for studio scenes
uniform float u_aeLock;
uniform float u_spotWeight; // 1.0 = tight spot meter around tap point, 0.0 = center-weighted matrix
uniform vec2 u_meterPoint;
uniform float u_dt;
uniform float u_historyValid;

void main() {
  float logSum = 0.0;
  float wSum = 0.0;
  float peakY = 0.0;
  float brightAccum = 0.0;
  float totalTaps = 0.0;

  // 12x12 (144-tap) photographic center/spot-weighted + highlight-guard photometric meter
  float spotFalloff = mix(4.2, 22.0, clamp(u_spotWeight, 0.0, 1.0));
  float baseWeight = mix(0.28, 0.04, clamp(u_spotWeight, 0.0, 1.0));

  for (int iy = 0; iy < 12; iy++) {
    for (int ix = 0; ix < 12; ix++) {
      vec2 p = (vec2(float(ix), float(iy)) + 0.5) / 12.0;
      float d = length(p - u_meterPoint);
      float w = baseWeight + (1.0 - baseWeight) * exp(-d * d * spotFalloff);

      vec2 suv = p;
      if (u_mirror > 0.5) suv.x = 1.0 - suv.x;
      if (u_flipY > 0.5) suv.y = 1.0 - suv.y;

      vec3 c = max(texture(u_source, suv).rgb, vec3(0.0));
      if (u_decodeSrgb > 0.5) c = srgbToLinear(c);
      float y = luma(c);
      float maxCh = max(c.r, max(c.g, c.b));

      // Guard against pure black letterbox or clipped hot speculars biasing geometric mean
      float yMeter = clamp(y, 0.004, 2.5);
      logSum += log(yMeter) * w;
      wSum += w;

      peakY = max(peakY, maxCh);
      brightAccum += smoothstep(0.76, 0.96, maxCh);
      totalTaps += 1.0;
    }
  }

  float curLuma = exp(logSum / max(wSum, 1e-4));
  float clipFrac = brightAccum / max(totalTaps, 1.0);

  // Target Zone V photographic exposure (0.18 linear middle grey) with natural night/highlight protection
  float targetY = 0.18;
  // Don't over-boost genuinely moody dark scenes into grey mush (keeps rich dark film shadows)
  float adaptiveTarget = mix(0.115, targetY, smoothstep(0.015, 0.11, curLuma));
  float rawGain = clamp(adaptiveTarget / max(curLuma, 0.014), 0.30, 3.6);

  // Highlight protection: pull back gain when large highlight areas risk blowing out
  float hiCeiling = mix(1.45, 0.92, smoothstep(0.04, 0.24, clipFrac));
  float hiGuard = peakY > 0.25 ? min(1.0, hiCeiling / max(peakY * rawGain, 1e-3)) : 1.0;
  float guardedGain = rawGain * mix(1.0, hiGuard, 0.72);

  // Blend by u_aeStrength (0 when disabled, full 1.0 on live camera)
  float targetGain = mix(1.0, clamp(guardedGain, 0.32, 3.4), clamp(u_aeStrength * u_aeEnabled, 0.0, 1.0));

  vec4 prev = u_historyValid > 0.5 ? texture(u_prev, vec2(0.5)) : vec4(curLuma, curLuma, 0.0, targetGain);
  float dt = clamp(u_dt, 0.008, 0.1);
  float prevGain = prev.a > 0.05 ? prev.a : 1.0;

  float locked = u_aeLock > 0.5 ? 1.0 : 0.0;
  float smoothLuma = mix(prev.r, curLuma, 1.0 - exp(-dt * 8.0));
  float refLuma = prev.g;
  float nextGain = prevGain;

  if (locked > 0.5) {
    if (prev.b < 0.5 || u_historyValid < 0.5) {
      refLuma = smoothLuma;
      nextGain = prevGain;
    } else if (u_aeEnabled < 0.5) {
      nextGain = 1.0;
    }
  } else {
    refLuma = smoothLuma;
    // Small 0.07 EV deadband eliminates micro-hunting when handheld
    float ratio = targetGain / max(prevGain, 1e-4);
    if (abs(log2(max(ratio, 1e-4))) > 0.07 || u_historyValid < 0.5) {
      // Fast confident pull-down on bright light (0.18s), smooth organic rise in shadows (0.42s)
      float tau = targetGain < prevGain ? 0.18 : 0.42;
      float alpha = u_historyValid > 0.5 ? (1.0 - exp(-dt / tau)) : 1.0;
      nextGain = exp(mix(log(prevGain), log(targetGain), alpha));
    }
  }

  fragColor = vec4(smoothLuma, refLuma, locked, nextGain);
}
`;

export const TEST_PATTERN_FS = /* glsl */ `
#include <common>

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_chartMode; // 0 = Nocturnal Neon & Tungsten HDR Cinema Scene, 1 = Studio Test Chart

vec3 chartSwatch(int idx) {
  if (idx == 0) return vec3(0.14, 0.06, 0.04);
  if (idx == 1) return vec3(0.54, 0.29, 0.21);
  if (idx == 2) return vec3(0.10, 0.21, 0.44);
  if (idx == 3) return vec3(0.08, 0.16, 0.05);
  if (idx == 4) return vec3(0.24, 0.21, 0.48);
  if (idx == 5) return vec3(0.12, 0.48, 0.42);
  if (idx == 6) return vec3(0.68, 0.20, 0.03);
  if (idx == 7) return vec3(0.08, 0.11, 0.42);
  if (idx == 8) return vec3(0.52, 0.08, 0.12);
  if (idx == 9) return vec3(0.12, 0.04, 0.18);
  if (idx == 10) return vec3(0.32, 0.52, 0.05);
  return vec3(0.76, 0.36, 0.03);
}

// Smooth volumetric lamp glow + intense > 1.0 linear filament core
vec3 lampGlow(vec2 p, vec2 pos, float coreR, float falloff, vec3 tint, float coreGain, float haloGain) {
  float d = length(p - pos);
  float core = smoothstep(coreR * 1.6, coreR * 0.35, d);
  float halo = exp(-d * falloff) * haloGain + exp(-d * falloff * 0.28) * (haloGain * 0.22);
  return tint * (core * coreGain + halo);
}

// Cinematic nocturnal Tokyo / rainy neon diner HDR scene rendered natively in RGBA16F linear light
vec3 renderCinemaScene(vec2 uv, vec2 p, float t) {
  float horizonY = 0.37;
  // Subtle handheld breathing sway
  vec2 camSway = vec2(sin(t * 0.42) * 0.008, cos(t * 0.31) * 0.005);
  vec2 sp = p + camSway;
  float sy = uv.y + camSway.y;

  // 1. Deep twilight indigo-slate sky with warm sodium city horizon glow & drifting clouds
  vec3 skyTop = vec3(0.016, 0.036, 0.095);
  vec3 skyMid = vec3(0.035, 0.072, 0.145);
  vec3 skyHor = vec3(0.16, 0.095, 0.065);
  float skyT = clamp((sy - horizonY) / (1.0 - horizonY), 0.0, 1.0);
  vec3 sky = mix(skyHor, skyMid, smoothstep(0.0, 0.42, skyT));
  sky = mix(sky, skyTop, smoothstep(0.35, 1.0, skyT));

  // Subtle drifting night cloud mist
  float cloud = snoise2(vec2(sp.x * 2.2 + t * 0.015, sy * 4.5)) * 0.5 + 0.5;
  float cloud2 = snoise2(vec2(sp.x * 5.0 - t * 0.02, sy * 9.0)) * 0.5 + 0.5;
  sky += vec3(0.045, 0.032, 0.042) * smoothstep(0.35, 0.9, cloud * 0.65 + cloud2 * 0.35) * (1.0 - skyT * 0.7);

  // Distant soft city bokeh horizon lights
  vec3 scene = sky;
  for (int i = 0; i < 9; i++) {
    float fi = float(i);
    float bx = -0.62 + fi * 0.155 + sin(fi * 3.7) * 0.03;
    float by = -0.08 + hash12(vec2(fi, 4.1)) * 0.10;
    vec3 bCol = mod(fi, 3.0) < 0.5 ? vec3(1.0, 0.58, 0.24)
              : mod(fi, 3.0) < 1.5 ? vec3(0.22, 0.82, 1.0)
              : vec3(1.0, 0.24, 0.30);
    float r = 0.022 + 0.016 * hash12(vec2(fi, 9.2));
    float d = length(sp - vec2(bx, by));
    float bokeh = smoothstep(r, r * 0.62, d) * 0.42 + exp(-d * 18.0) * 0.12;
    scene += bCol * bokeh * smoothstep(horizonY - 0.03, horizonY + 0.04, sy);
  }

  // 2. Architectural silhouettes (left ramen/diner block + right mid-rise tower + power lines)
  float leftBldg = step(sp.x, -0.22) * step(sy, 0.86);
  float rightBldg = step(0.26, sp.x) * step(sy, 0.90);
  float midTower = step(-0.22, sp.x) * step(sp.x, 0.26) * step(sy, 0.54 + 0.06 * step(0.0, sp.x));
  float bldgMask = max(max(leftBldg, rightBldg), midTower) * step(horizonY, sy);

  // Subtle architectural concrete wall texture + warm ambient bounce on facade
  float wallNoise = snoise2(sp * 36.0) * 0.5 + 0.5;
  vec3 facade = vec3(0.018, 0.022, 0.030) * (0.75 + 0.45 * wallNoise);
  // Warm bounce near left storefront window & cool cyan bounce near right neon sign
  facade += vec3(0.14, 0.075, 0.028) * exp(-length(sp - vec2(-0.42, 0.06)) * 3.8);
  facade += vec3(0.02, 0.11, 0.14) * exp(-length(sp - vec2(0.42, 0.16)) * 3.6);
  scene = mix(scene, facade, bldgMask);

  // Lit apartment & diner windows on left and right buildings
  if (leftBldg > 0.5 && sy > horizonY) {
    // Ground-floor warm tungsten diner window (cozy golden interior)
    float dWin = sdRoundBox(sp - vec2(-0.44, -0.02), vec2(0.17, 0.095), 0.006);
    if (dWin < 0.0) {
      float mullions = step(0.008, abs(fract((sp.x + 0.44) * 9.0) - 0.5));
      float gradY = smoothstep(-0.12, 0.08, sp.y);
      vec3 interior = mix(vec3(0.24, 0.11, 0.04), vec3(1.15, 0.68, 0.26), gradY);
      // Warm glowing hanging pendant bulb inside diner window (> 3.0 linear!)
      interior += lampGlow(sp, vec2(-0.44, 0.03), 0.016, 22.0, vec3(1.0, 0.84, 0.55), 4.2, 0.55);
      // Silhouette of a seated diner figure inside window
      float fig = smoothstep(0.042, 0.034, length((sp - vec2(-0.39, -0.065)) * vec2(1.1, 0.85)));
      interior *= mix(1.0, 0.18, fig);
      scene = mix(scene, interior * mix(0.2, 1.0, mullions), smoothstep(0.004, -0.004, dWin));
    }
    // Upper apartment windows (warm & cool tungsten mix)
    vec2 wGrid = vec2(sp.x + 0.66, sy - 0.55);
    vec2 wCell = floor(wGrid * vec2(8.0, 9.0));
    vec2 wLoc = fract(wGrid * vec2(8.0, 9.0)) - 0.5;
    if (wGrid.y > 0.0 && wGrid.y < 0.26 && sp.x < -0.25) {
      float lit = step(0.45, hash12(wCell + 11.3));
      float pane = smoothstep(0.34, 0.30, abs(wLoc.x)) * smoothstep(0.36, 0.32, abs(wLoc.y));
      vec3 wTint = hash12(wCell + 3.1) > 0.35 ? vec3(0.75, 0.46, 0.18) : vec3(0.26, 0.45, 0.58);
      scene += wTint * pane * lit * 0.65;
    }
  }

  if (rightBldg > 0.5 && sy > horizonY) {
    vec2 wGrid = vec2(sp.x - 0.28, sy - 0.45);
    vec2 wCell = floor(wGrid * vec2(9.0, 10.0));
    vec2 wLoc = fract(wGrid * vec2(9.0, 10.0)) - 0.5;
    if (wGrid.y > 0.0 && wGrid.y < 0.40 && sp.x > 0.30) {
      float lit = step(0.52, hash12(wCell + 41.7));
      float pane = smoothstep(0.32, 0.28, abs(wLoc.x)) * smoothstep(0.34, 0.30, abs(wLoc.y));
      vec3 wTint = hash12(wCell + 19.2) > 0.4 ? vec3(0.85, 0.52, 0.22) : vec3(0.28, 0.55, 0.68);
      scene += wTint * pane * lit * 0.55;
    }
  }

  // Overhead silhouetted utility cables curving across the twilight sky
  if (sy > horizonY) {
    for (int k = 0; k < 2; k++) {
      float fk = float(k);
      float sag = 0.72 + fk * 0.07 - 0.075 * cos(sp.x * 2.1 + fk * 0.4);
      float wire = smoothstep(0.0028, 0.0008, abs(sy - sag));
      scene *= 1.0 - wire * 0.78;
    }
  }

  // 3. Glowing Vertical Neon Signage on right building (crisp electric cyan + crimson-orange)
  if (sy > horizonY - 0.02) {
    float signBox = sdRoundBox(sp - vec2(0.35, 0.16), vec2(0.052, 0.145), 0.01);
    float border = smoothstep(0.007, 0.0015, abs(signBox));
    float flicker = 0.94 + 0.06 * sin(t * 37.0 + sin(t * 7.0) * 4.0);
    // Electric cyan neon border + hot vermilion horizontal bars inside
    scene += vec3(0.08, 0.92, 1.0) * (border * 3.4 + exp(-abs(signBox) * 26.0) * 0.35) * flicker;

    float bar1 = sdSegment(sp, vec2(0.325, 0.23), vec2(0.375, 0.23));
    float bar2 = sdSegment(sp, vec2(0.325, 0.16), vec2(0.375, 0.16));
    float bar3 = sdSegment(sp, vec2(0.325, 0.09), vec2(0.375, 0.09));
    float bars = min(bar1, min(bar2, bar3));
    scene += vec3(1.0, 0.18, 0.10) * (smoothstep(0.0085, 0.002, bars) * 4.6 + exp(-bars * 32.0) * 0.38);

    // Warm glowing red-amber lantern hanging outside left diner
    vec2 lanternPos = vec2(-0.24, 0.14 + sin(t * 1.4) * 0.005);
    float dLan = length((sp - lanternPos) * vec2(1.25, 0.85));
    float lanBody = smoothstep(0.032, 0.014, dLan);
    scene += vec3(1.0, 0.36, 0.10) * (lanBody * 4.5 + exp(-dLan * 16.0) * 0.55);
  }

  // 4. Primary Overhead Practical Tungsten Streetlamp (> 7.5 linear HDR — iconic 35mm red halation!)
  vec2 poleTop = vec2(-0.18, 0.32);
  if (sy > horizonY) {
    float pole = smoothstep(0.006, 0.002, sdSegment(sp, vec2(-0.23, -0.14), vec2(-0.23, 0.34)));
    float arm = smoothstep(0.005, 0.0015, sdSegment(sp, vec2(-0.23, 0.34), poleTop));
    scene *= 1.0 - max(pole, arm) * 0.85;
  }
  scene += lampGlow(sp, poleTop, 0.022, 11.0, vec3(1.0, 0.88, 0.68), 7.8, 0.52);

  // Secondary distant cool mercury-vapor streetlamp on right
  vec2 lampR = vec2(0.21, 0.20);
  scene += lampGlow(sp, lampR, 0.015, 14.0, vec3(0.74, 0.92, 1.0), 5.6, 0.32);

  // 5. Sweeping Passing Vehicle Headlights & Red Taillight Orb (> 6.5 linear HDR!)
  //    Drags across the horizon so Vidicon instantly draws luminous comet tails & purple burn streaks!
  float passPhase = fract(t * 0.22);
  float carX = mix(-0.78, 0.78, passPhase);
  float carY = -0.095 + sin(t * 2.4) * 0.003;
  // Warm twin headlights + ruby taillight trailing slightly behind
  vec2 head1 = vec2(carX, carY);
  vec2 head2 = vec2(carX + 0.065, carY - 0.004);
  vec2 tail1 = vec2(mix(0.72, -0.72, fract(t * 0.17 + 0.45)), -0.082);
  scene += lampGlow(sp, head1, 0.013, 18.0, vec3(1.0, 0.94, 0.80), 6.8, 0.28);
  scene += lampGlow(sp, head2, 0.011, 20.0, vec3(1.0, 0.90, 0.72), 5.8, 0.22);
  scene += lampGlow(sp, tail1, 0.012, 18.0, vec3(1.0, 0.12, 0.08), 5.2, 0.30);

  // 6. Rain-Slicked Wet Asphalt Foreground with Streaked Specular Reflections
  if (sy < horizonY) {
    float depth = clamp((horizonY - sy) / horizonY, 0.005, 1.0);
    // Perspective asphalt grain + subtle rain puddle ripples
    vec2 roadUv = vec2(sp.x / (depth + 0.18), 1.0 / (depth + 0.08));
    float tarmac = snoise2(roadUv * vec2(18.0, 6.0)) * 0.5 + 0.5;
    float puddle = smoothstep(0.32, 0.68, snoise2(roadUv * vec2(3.2, 1.8) + 4.0) * 0.5 + 0.5);
    float ripple = snoise2(vec2(roadUv.x * 16.0, roadUv.y * 28.0 + t * 1.4)) * 0.014 * puddle;

    // Dark wet asphalt base
    vec3 road = vec3(0.012, 0.015, 0.022) * (0.7 + 0.5 * tarmac);

    // Vertically stretched anisotropic specular reflections of every practical light source!
    float specBoost = mix(0.28, 1.0, puddle) * smoothstep(0.0, 0.12, depth);
    // Streetlamp golden reflection column
    float dRefLamp = abs((sp.x + ripple) - poleTop.x);
    road += vec3(1.0, 0.74, 0.38) * exp(-dRefLamp * (15.0 - depth * 7.0)) * exp(-depth * 2.1) * (1.35 * specBoost);
    // Diner warm amber window pool
    float dRefDiner = abs((sp.x + ripple) - (-0.44));
    road += vec3(0.95, 0.45, 0.14) * exp(-dRefDiner * 7.5) * exp(-depth * 2.4) * (0.65 * specBoost);
    // Right neon cyan + crimson reflection columns
    float dRefNeon = abs((sp.x + ripple) - 0.35);
    road += vec3(0.10, 0.85, 0.98) * exp(-dRefNeon * 11.0) * exp(-depth * 1.8) * (0.95 * specBoost);
    road += vec3(1.0, 0.18, 0.12) * exp(-dRefNeon * 18.0) * exp(-depth * 2.6) * (0.75 * specBoost);
    // Passing headlights & taillight reflections racing across wet tarmac!
    float dRefHead = abs((sp.x + ripple) - (carX + 0.03));
    road += vec3(1.0, 0.90, 0.72) * exp(-dRefHead * 16.0) * exp(-depth * 1.6) * (1.65 * specBoost);
    float dRefTail = abs((sp.x + ripple) - tail1.x);
    road += vec3(1.0, 0.12, 0.08) * exp(-dRefTail * 18.0) * exp(-depth * 2.2) * (1.15 * specBoost);

    // Painted center street lane dashes receding to horizon
    float lane = smoothstep(0.018, 0.006, abs(sp.x / (depth + 0.22))) * step(0.45, fract(roadUv.y * 0.45));
    road += vec3(0.14, 0.12, 0.09) * lane * smoothstep(0.04, 0.3, depth);

    // Blend clean wet curb transition at horizon
    scene = mix(scene, road, smoothstep(horizonY, horizonY - 0.008, sy));
  }

  // Subtle atmospheric night rain streaks catching the streetlamp cone
  vec2 rainCoord = vec2(sp.x * 52.0 + sy * 6.0, sy * 14.0 + t * 9.5);
  float rainCell = hash12(floor(rainCoord));
  if (rainCell > 0.965) {
    vec2 rf = fract(rainCoord) - 0.5;
    float streak = smoothstep(0.12, 0.02, abs(rf.x)) * smoothstep(0.45, 0.05, abs(rf.y));
    float lampLit = exp(-length(sp - poleTop) * 2.2) + exp(-length(sp - vec2(0.35, 0.16)) * 2.4);
    scene += vec3(0.75, 0.80, 0.90) * streak * (0.04 + 0.26 * lampLit);
  }

  return max(scene, vec3(0.0));
}

// Technical optical & sensitometric calibration chart (when u_chartMode > 0.5)
vec3 renderStudioChart(vec2 uv, vec2 p, float t) {
  vec3 col = mix(vec3(0.025, 0.028, 0.036), vec3(0.08, 0.14, 0.28), smoothstep(0.35, 0.95, uv.y));
  vec2 grid = abs(fract(p * 10.0 - 0.5) - 0.5) / max(fwidth(p * 10.0), vec2(1e-4));
  col += vec3(0.015) * (1.0 - min(min(grid.x, grid.y), 1.0));

  col += lampGlow(p, vec2(-0.34, 0.24), 0.024, 10.0, vec3(1.0, 0.88, 0.68), 7.5, 0.42);
  float ang = t * 1.15;
  col += lampGlow(p, vec2(cos(ang) * 0.36, 0.06 + sin(ang * 2.0) * 0.12), 0.015, 16.0, vec3(1.0, 0.95, 0.86), 6.8, 0.32);

  if (uv.y > 0.10 && uv.y < 0.19 && uv.x > 0.10 && uv.x < 0.90) {
    float tx = (uv.x - 0.10) / 0.80;
    float ev = mix(-5.0, 1.4, floor(tx * 10.0) / 9.0);
    col = vec3(0.18 * exp2(ev));
  }
  if (uv.y > 0.22 && uv.y < 0.34 && uv.x > 0.10 && uv.x < 0.90) {
    float tx = (uv.x - 0.10) / 0.80;
    col = chartSwatch(clamp(int(floor(tx * 12.0)), 0, 11));
  }
  if (uv.x > 0.10 && uv.x < 0.38 && uv.y > 0.38 && uv.y < 0.47) {
    float tx = (uv.x - 0.10) / 0.28;
    col = vec3(mix(0.02, 0.65, 0.5 + 0.5 * sin(tx * mix(6.0, 90.0, tx * tx) * TAU)));
  }
  if (uv.x > 0.42 && uv.x < 0.62 && uv.y > 0.38 && uv.y < 0.47) {
    col = vec3(0.18);
  }
  return max(col, vec3(0.0));
}

void main() {
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = (v_uv - 0.5) * vec2(aspect, 1.0);
  vec3 col = u_chartMode > 0.5 ? renderStudioChart(v_uv, p, u_time) : renderCinemaScene(v_uv, p, u_time);
  fragColor = vec4(col, 1.0);
}
`;
