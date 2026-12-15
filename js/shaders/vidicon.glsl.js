/**
 * AANALOG STUDIO — Late-70s / Early-80s Vidicon Vacuum-Tube Shaders (Core C)
 *
 *  - vidiconAGC    : 1x1 persistent ping-pong analog RC Auto-Gain Control with asymmetric fast
 *                    pull-down and slower recovery pumping on dark-to-bright transitions.
 *  - vidiconCharge : Persistent RGBA16F ping-pong photoconductive target accumulation modeling
 *                    non-linear persistence:  C_t = max(I_t, C_{t-1} * exp(-dt / tau(L)))
 *                    where dark/midtones discharge in 1-2 frames while specular highlights decay
 *                    exponentially slower, generating authentic luminous comet tails.
 *  - vidiconBurn   : Persistent RGBA16F ping-pong cathode overload tracker. Exceeding burn
 *                    threshold injects persistent magenta-purple (0.88, 0.08, 0.96) vertical or
 *                    diagonal charge-bleed streaks that decay slowly over 4-8 seconds.
 *  - vidiconOutput : NTSC analog tube electronics: Indoor 3200K / Outdoor 5600K white balance,
 *                    horizontal luminance bandwidth roll-off + aperture peaking, narrower chroma
 *                    bandwidth + horizontal chroma phase lag, Anime/Vivid prismatic specular
 *                    trails, 483-line scanlines, photoconductor gamma, and cathode noise.
 */

export const VIDICON_AGC_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image;
uniform sampler2D u_prev;
uniform float u_dt;
uniform float u_agcEnabled;
uniform float u_agcSpeed;
uniform float u_historyValid;

void main() {
  // 8x8 center-weighted scene average luminance
  float sum = 0.0;
  float wSum = 0.0;
  for (int iy = 0; iy < 8; iy++) {
    for (int ix = 0; ix < 8; ix++) {
      vec2 p = (vec2(float(ix), float(iy)) + 0.5) / 8.0;
      float d = length(p - 0.5);
      float w = 0.35 + 0.65 * exp(-d * d * 5.0);
      vec3 c = max(texture(u_image, p).rgb, vec3(0.0));
      // Tube peak-average detector responds strongly to sudden bright spots entering frame
      float y = mix(luma(c), max(c.r, max(c.g, c.b)), 0.35);
      sum += min(y, 4.0) * w;
      wSum += w;
    }
  }
  float avgLuma = sum / max(wSum, 1e-4);

  // Target operating level ~0.20 linear; analog amplifier range [0.35x .. 3.0x]
  float desiredGain = u_agcEnabled > 0.5
    ? clamp(0.20 / max(avgLuma, 0.025), 0.35, 3.0)
    : 1.0;

  vec4 prev = u_historyValid > 0.5 ? texture(u_prev, vec2(0.5)) : vec4(1.0, avgLuma, 0.0, 1.0);
  float curGain = prev.r;

  // Asymmetric analog RC AGC circuit:
  //   Fast attack (pull-down ~0.22s) on bright glare -> unmistakable exposure dip
  //   Slower release (pump-up ~0.95s) returning from bright to dark -> classic camcorder pump
  float speed = max(u_agcSpeed, 0.15);
  float tau = (desiredGain < curGain ? 0.22 : 0.95) / speed;
  float alpha = 1.0 - exp(-max(u_dt, 0.004) / max(tau, 0.02));
  float nextGain = u_historyValid > 0.5 ? mix(curGain, desiredGain, alpha) : desiredGain;

  fragColor = vec4(nextGain, avgLuma, desiredGain, 1.0);
}
`;

export const VIDICON_CHARGE_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image;
uniform sampler2D u_prev;
uniform sampler2D u_agc;
uniform vec2 u_resolution;

uniform float u_dt;
uniform float u_historyValid;
uniform mat3 u_wbMat;        // Physical Indoor 3200K / Outdoor 5600K tube filter matrix
uniform float u_agcEnabled;

// Tube aging persistence physics
uniform float u_tauDark;      // fast dark/midtone discharge (0.018..0.045 s)
uniform float u_tauHighlight; // slow specular highlight decay (0.11..0.75 s)
uniform float u_lagKnee;      // linear luminance where lag transitions toward tauHighlight
uniform float u_lagGamma;     // non-linear persistence exponent
uniform float u_lagScale;     // user lag multiplier (0..2)
uniform float u_prism;        // Anime/Vivid chromatic prism trail strength (0..1)

void main() {
  vec3 raw = max(texture(u_image, v_uv).rgb, vec3(0.0));

  // Analog AGC exposure gain before photoconductor target
  float agcGain = u_agcEnabled > 0.5 ? texture(u_agc, vec2(0.5)).r : 1.0;
  vec3 current = max(u_wbMat * (raw * agcGain), vec3(0.0));

  if (u_historyValid < 0.5 || u_lagScale <= 1e-3) {
    fragColor = vec4(current, 0.0);
    return;
  }

  // Read previous target charge; in Anime/Vivid mode apply tiny per-channel optical dispersion
  // so moving specular trails spread into subtle prism-like light ribbons
  vec3 prev;
  if (u_prism > 0.01) {
    vec2 px = (1.0 / max(u_resolution, vec2(1.0))) * (1.25 * u_prism);
    prev.r = texture(u_prev, clamp(v_uv - vec2(px.x, -px.y * 0.35), 0.0, 1.0)).r;
    prev.g = texture(u_prev, v_uv).g;
    prev.b = texture(u_prev, clamp(v_uv + vec2(px.x, -px.y * 0.35), 0.0, 1.0)).b;
  } else {
    prev = max(texture(u_prev, v_uv).rgb, vec3(0.0));
  }

  // Non-linear photoconductive target persistence tau(L):
  //   Shadows & midtones discharge rapidly (1-2 frames);
  //   Specular highlights above u_lagKnee persist exponentially longer -> glowing comet tails.
  float Lprev = max(luma(prev), max(prev.r, max(prev.g, prev.b)) * 0.85);
  float hiBase = smoothstep(u_lagKnee * 0.45, u_lagKnee * 2.4, Lprev);
  float hiWeight = hiBase > 1e-5 ? pow(hiBase, max(u_lagGamma, 0.25)) : 0.0;
  float tauBase = mix(u_tauDark, u_tauHighlight, hiWeight) * max(u_lagScale, 0.02);

  // Subtle per-channel persistence spread (warm-to-cool prism tail in Anime/Vivid state)
  vec3 tauVec = vec3(tauBase) * mix(vec3(1.04, 1.0, 0.95), vec3(1.22, 1.0, 0.82), u_prism);
  vec3 decayFactor = exp(-max(u_dt, 0.002) / max(tauVec, vec3(1e-4)));
  vec3 decayed = prev * decayFactor;

  // Core Vidicon charge equation: C_t = max(I_t, C_{t-1} * exp(-dt / tau(L)))
  vec3 charge = max(current, decayed);

  // Store trailing highlight excess in alpha for trail-gain & prism glow in vidiconOutput
  vec3 trailExcess = max(decayed - current, vec3(0.0));
  float trailEnergy = luma(trailExcess);

  fragColor = vec4(charge, trailEnergy);
}
`;

export const VIDICON_BURN_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image;
uniform sampler2D u_prev;
uniform sampler2D u_agc;
uniform vec2 u_resolution;

uniform float u_dt;
uniform float u_historyValid;
uniform float u_agcEnabled;
uniform float u_burnThreshold; // linear overload threshold (6.0 New, 2.4 Aged, 3.2 Anime)
uniform float u_burnGain;      // injection sensitivity
uniform float u_burnDecay;     // slow decay time constant (4.0..8.0 s)
uniform float u_burnAngle;     // vertical/diagonal charge-bleed angle (radians from vertical)
uniform float u_burnScale;     // user burn slider (0..2)

void main() {
  if (u_burnScale <= 1e-3) {
    fragColor = vec4(0.0);
    return;
  }

  vec3 raw = max(texture(u_image, v_uv).rgb, vec3(0.0));
  float agcGain = u_agcEnabled > 0.5 ? texture(u_agc, vec2(0.5)).r : 1.0;
  vec3 lin = raw * agcGain;

  // Overload detection (sunlight, bare bulbs, stage spotlights)
  float peakL = max(luma(lin), max(lin.r, max(lin.g, lin.b)) * 0.90);
  float effThresh = u_burnThreshold / max(u_burnScale, 0.15);
  float overload = max(peakL - effThresh, 0.0);
  float inject = (overload / (1.0 + overload * 0.25)) * u_burnGain * u_burnScale * min(u_dt * 12.0, 1.0);

  // Directional vertical/diagonal charge bleed along deflection vector
  vec2 streakDir = vec2(sin(u_burnAngle), cos(u_burnAngle)) / max(u_resolution, vec2(1.0));
  float prevBurn = 0.0;
  float streakEnergy = 0.0;
  if (u_historyValid > 0.5) {
    float c0 = texture(u_prev, v_uv).r;
    float cUp = texture(u_prev, clamp(v_uv + streakDir * 2.5, 0.0, 1.0)).r;
    float cDn = texture(u_prev, clamp(v_uv - streakDir * 2.5, 0.0, 1.0)).r;
    float cFarUp = texture(u_prev, clamp(v_uv + streakDir * 7.0, 0.0, 1.0)).r;
    float cFarDn = texture(u_prev, clamp(v_uv - streakDir * 7.0, 0.0, 1.0)).r;

    // Asymmetric smear: retains crisp damaged core while bleeding a vertical/diagonal purple streak
    float bleed = max(c0, 0.55 * max(cUp, cDn) + 0.35 * max(cFarUp, cFarDn));
    float decay = exp(-max(u_dt, 0.002) / max(u_burnDecay, 0.5));
    prevBurn = mix(c0, bleed, 0.58) * decay;
    streakEnergy = clamp(texture(u_prev, v_uv).g * decay + max(bleed - c0, 0.0), 0.0, 3.0);
  }

  // Also smear fresh overload immediately into a vertical/diagonal streak so even stationary lamps bleed
  float localStreak = 0.0;
  for (int k = -3; k <= 3; k++) {
    if (k == 0) continue;
    vec2 sp = clamp(v_uv + streakDir * (float(k) * 4.5), 0.0, 1.0);
    vec3 sc = max(texture(u_image, sp).rgb, vec3(0.0)) * agcGain;
    float sPeak = max(luma(sc), max(sc.r, max(sc.g, sc.b)) * 0.90);
    float sOver = max(sPeak - effThresh, 0.0);
    localStreak += (sOver / (1.0 + sOver * 0.25)) * exp(-abs(float(k)) * 0.45);
  }
  float immediateBleed = localStreak * u_burnGain * u_burnScale * 0.14 * min(u_dt * 10.0, 1.0);

  float burn = clamp(max(prevBurn, prevBurn + inject) + immediateBleed, 0.0, 3.5);
  fragColor = vec4(burn, max(streakEnergy, immediateBleed * 2.0), 0.0, 1.0);
}
`;

export const VIDICON_OUTPUT_FS = /* glsl */ `
#include <common>

uniform sampler2D u_charge; // @vidiconCharge (RGB charge, A = highlight trail excess)
uniform sampler2D u_burn;   // @vidiconBurn   (R = persistent purple burn streak energy)
uniform vec2 u_chargeSize;
uniform vec2 u_resolution;
uniform float u_frame;
uniform float u_time;

uniform float u_gamma;           // photoconductor transfer gamma (~0.65)
uniform float u_blackLevel;      // tube dark-current pedestal (0.02..0.05)
uniform float u_trailGain;       // specular comet-tail boost
uniform float u_prism;           // Anime/Vivid prism trail exaggeration (0..1)
uniform vec3 u_burnColor;        // magenta-purple (0.88, 0.08, 0.96)
uniform float u_bandwidthMHz;    // horizontal luminance bandwidth (2.8..5.0 MHz)
uniform float u_chromaBandwidthMHz; // chroma bandwidth (0.9..1.5 MHz)
uniform float u_chromaLagPx;     // chroma phase lag behind luminance edges (px)
uniform float u_sharpness;       // horizontal aperture peaking
uniform float u_saturation;      // analog chroma gain
uniform float u_scanlines;       // 483-line NTSC horizontal scanline visibility
uniform float u_noise;           // cathode pre-amp thermal noise
uniform float u_warmup;          // 0..1 tube filament warmup (cold = dimmer/higher dark current)

// Sample composite target signal (charge + comet trail + purple burn-in) in linear light
vec3 sampleTarget(vec2 uv) {
  vec4 ch = texture(u_charge, clamp(uv, 0.0, 1.0));
  vec3 c = max(ch.rgb, vec3(0.0));
  float trail = ch.a;

  // Boost specular comet trail luminance (especially expressive in Aged & Anime/Vivid)
  if (trail > 1e-4) {
    float boost = max(u_trailGain - 0.5, 0.0) * 0.85;
    c += c * min(trail * boost, 2.2);
  }

  // Anime/Vivid prismatic specular dispersion on moving comet trails
  if (u_prism > 0.01 && trail > 0.01) {
    vec2 disp = vec2(3.2 * u_prism / max(u_chargeSize.x, 1.0), 0.0);
    float tR = texture(u_charge, clamp(uv - disp * 1.4, 0.0, 1.0)).a;
    float tG = trail;
    float tB = texture(u_charge, clamp(uv + disp * 1.4, 0.0, 1.0)).a;
    vec3 prismGlow = vec3(tR * 1.15, tG * 0.95, tB * 1.25) * vec3(1.0, 0.72, 1.15);
    c += prismGlow * (0.55 * u_prism);
  }

  // Inject persistent magenta-purple cathode burn-in streaks (0.88, 0.08, 0.96)
  float burn = texture(u_burn, clamp(uv, 0.0, 1.0)).r;
  if (burn > 1e-4) {
    // At low/mid damage: unmistakable deep magenta-purple streak; at extreme overload: pale violet core
    vec3 core = mix(u_burnColor, vec3(1.0, 0.72, 1.0), smoothstep(0.9, 2.6, burn));
    c += core * burn * 1.15;
  }

  return c;
}

// Antimony trisulfide photoconductor transfer (preserves > 1.0 headroom for Signal Matrix chaining)
vec3 tubeTransfer(vec3 lin) {
  vec3 x = max(lin, vec3(0.0));
  // Softly compress sub-1.0 shadows with photoconductor gamma while keeping > 1.0 linear headroom
  vec3 mid = pow(max(x / 0.18, vec3(1e-6)), vec3(mix(1.0, u_gamma, 0.55))) * 0.18;
  vec3 high = x;
  vec3 shaped = mix(mid, high, smoothstep(0.4, 1.6, luma(x)));
  float coldPedestal = mix(0.025, 0.0, u_warmup);
  return shaped * mix(0.75, 1.0, u_warmup) + vec3(u_blackLevel + coldPedestal) * vec3(0.95, 0.98, 1.08);
}

void main() {
  float tx = 1.0 / max(u_chargeSize.x, 1.0);

  // 1. Horizontal luminance bandwidth roll-off (NTSC active line 52.6 us, ~80 TVL/MHz).
  //    Lower MHz (2.8 MHz Aged) spreads the horizontal beam wider; 5.0 MHz New stays tight.
  float lumaRadiusPx = clamp((5.5 - u_bandwidthMHz) * 0.95 + 0.35, 0.35, 3.8);
  vec3 c0 = tubeTransfer(sampleTarget(v_uv));
  vec3 cL1 = tubeTransfer(sampleTarget(v_uv - vec2(tx * lumaRadiusPx * 1.0, 0.0)));
  vec3 cR1 = tubeTransfer(sampleTarget(v_uv + vec2(tx * lumaRadiusPx * 1.0, 0.0)));
  vec3 cL2 = tubeTransfer(sampleTarget(v_uv - vec2(tx * lumaRadiusPx * 2.0, 0.0)));
  vec3 cR2 = tubeTransfer(sampleTarget(v_uv + vec2(tx * lumaRadiusPx * 2.0, 0.0)));

  vec3 yiq0 = rgbToYiq(c0);
  float yBlur =
    yiq0.x * 0.36 +
    (rgbToYiq(cL1).x + rgbToYiq(cR1).x) * 0.24 +
    (rgbToYiq(cL2).x + rgbToYiq(cR2).x) * 0.08;

  // Horizontal analog aperture peaking (slight overshoot/ringing on crisp luminance edges)
  float edgeDetail = yiq0.x - yBlur;
  float Y = max(yBlur + edgeDetail * (u_sharpness * 0.65), 0.0);

  // 2. Narrow horizontal chroma bandwidth + physical chroma phase lag!
  //    Sample I/Q shifted backward along the horizontal scan direction so color trails
  //    visibly behind sharp luminance edges.
  float chromaRadiusPx = clamp((2.2 - u_chromaBandwidthMHz) * 2.8 + 1.2, 1.0, 5.5);
  vec2 lagUv = v_uv - vec2(tx * u_chromaLagPx, 0.0);
  vec2 iq = vec2(0.0);
  iq += rgbToYiq(tubeTransfer(sampleTarget(lagUv))).yz * 0.32;
  iq += rgbToYiq(tubeTransfer(sampleTarget(lagUv - vec2(tx * chromaRadiusPx, 0.0)))).yz * 0.22;
  iq += rgbToYiq(tubeTransfer(sampleTarget(lagUv + vec2(tx * chromaRadiusPx, 0.0)))).yz * 0.22;
  iq += rgbToYiq(tubeTransfer(sampleTarget(lagUv - vec2(tx * chromaRadiusPx * 2.0, 0.0)))).yz * 0.12;
  iq += rgbToYiq(tubeTransfer(sampleTarget(lagUv + vec2(tx * chromaRadiusPx * 2.0, 0.0)))).yz * 0.12;

  iq *= u_saturation;

  vec3 rgb = max(yiqToRgb(vec3(Y, iq)), vec3(0.0));

  // 3. Authentic 483-active-line NTSC scanline structure + slight alternating field interlace
  if (u_scanlines > 1e-3) {
    float fieldShift = mod(u_frame, 2.0) * 0.5;
    float scanPhase = (v_uv.y * 483.0 * 0.5 + fieldShift) * TAU;
    float scanWave = 0.5 + 0.5 * sin(scanPhase);
    // Brighter scanlines bloom thicker, reducing scanline gap in highlights just like a real CRT/tube
    float beamSpread = smoothstep(0.1, 1.2, Y);
    float depth = mix(0.14, 0.03, beamSpread) * u_scanlines;
    rgb *= 1.0 - depth * (1.0 - scanWave);
  }

  // 4. Cathode pre-amplifier thermal noise (horizontally correlated analog video snow)
  if (u_noise > 1e-4) {
    vec2 nCoord = vec2(floor(v_uv.x * u_resolution.x * 0.5), floor(v_uv.y * 483.0));
    float nY = (hash13(vec3(nCoord, u_frame)) - 0.5) * 2.0;
    float nC = (hash13(vec3(floor(nCoord.x * 0.35), nCoord.y, u_frame + 37.0)) - 0.5) * 2.0;
    vec3 snow = yiqToRgb(vec3(nY * 0.75, nC * 0.35, -nC * 0.25));
    // Video pre-amp noise is most visible in darker regions
    float darkVis = mix(1.0, 0.35, smoothstep(0.1, 0.9, Y));
    rgb = max(rgb + snow * (u_noise * darkVis), vec3(0.0));
  }

  // 5. Subtle 1970s electron-beam focus & corner shading falloff (Vidicon circular target shading)
  vec2 centered = (v_uv - 0.5) * vec2(1.0, 0.85);
  float r2 = dot(centered, centered);
  rgb *= mix(1.0, 0.80, smoothstep(0.16, 0.55, r2));

  fragColor = vec4(max(rgb, vec3(0.0)), 1.0);
}
`;
