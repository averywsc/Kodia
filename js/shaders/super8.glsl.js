/**
 * AANALOG STUDIO — Super 8 Gate, Overscan, Vertical Strip & Hand-Scratched Leader Shader
 *
 * Synthesizes:
 *  - Authentic 4:3 Super 8 projection gate with rounded corners & rough aperture edge
 *  - Three framing modes:
 *      0 = Standard 4:3
 *      1 = Full Overscan (rough matte film border + left-edge sprocket perforation + gate scatter)
 *      2 = Vertical Film Strip (previous frame bottom + center frame + next frame top + 3 sprockets)
 *  - Damped-spring mechanical claw weave (X/Y translation + micro-rotation) & 1.5% shutter flicker
 *  - Highlight gate-edge optical scatter from the Kawase highlight pyramid
 *  - Procedural dust specks, gate hairs, and longitudinal emulsion transport scratches
 *  - Procedural 15-frame hand-scratched dusty emulsion countdown leader (frames 0..14 only)
 */

export const SUPER8_GATE_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image; // Center frame (already photochemically developed)
uniform sampler2D u_prev;  // Previous frame on the film strip (for Vertical Film Strip mode)
uniform sampler2D u_next;  // Next frame on the film strip (for Vertical Film Strip mode)
uniform sampler2D u_halo;  // Highlight scatter pyramid for gate-edge optical glow

uniform vec2 u_resolution;
uniform int u_framingMode; // 0 = standard, 1 = overscan, 2 = strip
uniform float u_cornerRadius;
uniform vec2 u_weaveOffset; // sub-pixel/normalized mechanical claw translation
uniform float u_weaveRot;   // micro-rotation in radians (+- 0.18 deg)
uniform float u_flicker;    // rotary shutter exposure multiplier (~1.0 +- 0.015)
uniform float u_dust;       // dust & scratch intensity multiplier
uniform float u_filmFrame;  // discrete cinema frame index
uniform float u_leaderFrame; // 0..14 during new cartridge leader, < 0 otherwise
uniform float u_edgeScatter; // strength of highlight scatter along the metal gate edge

vec2 rotate2D(vec2 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

// Hand-scratched glyph strokes (digits 3, 2, 1 and crosshair) in [-1, 1] space
float scratchDigit(vec2 p, int digit) {
  // Subtle organic hand-drawn wobble
  p += vec2(snoise2(p * 6.0 + 3.1), snoise2(p * 6.0 + 19.7)) * 0.025;
  float d = 1e5;
  if (digit == 3) {
    d = min(d, sdSegment(p, vec2(-0.22,  0.34), vec2( 0.20,  0.36)));
    d = min(d, sdSegment(p, vec2( 0.20,  0.36), vec2( 0.22,  0.04)));
    d = min(d, sdSegment(p, vec2(-0.14,  0.02), vec2( 0.22,  0.04)));
    d = min(d, sdSegment(p, vec2( 0.22,  0.04), vec2( 0.24, -0.34)));
    d = min(d, sdSegment(p, vec2(-0.24, -0.36), vec2( 0.24, -0.34)));
  } else if (digit == 2) {
    d = min(d, sdSegment(p, vec2(-0.22,  0.32), vec2( 0.20,  0.35)));
    d = min(d, sdSegment(p, vec2( 0.20,  0.35), vec2( 0.22,  0.04)));
    d = min(d, sdSegment(p, vec2( 0.22,  0.04), vec2(-0.22, -0.32)));
    d = min(d, sdSegment(p, vec2(-0.22, -0.32), vec2( 0.24, -0.35)));
  } else if (digit == 1) {
    d = min(d, sdSegment(p, vec2(-0.10,  0.24), vec2( 0.04,  0.38)));
    d = min(d, sdSegment(p, vec2( 0.04,  0.38), vec2( 0.02, -0.36)));
    d = min(d, sdSegment(p, vec2(-0.14, -0.36), vec2( 0.18, -0.36)));
  }
  return d;
}

// Procedurally generated 15-frame hand-scratched emulsion countdown leader (frames 0..14 only)
vec3 renderLeader(vec2 fuv, float lf) {
  vec2 p = (fuv - 0.5) * vec2(1.3333, 1.0) * 2.0; // aspect-corrected [-1.33..1.33, -1..1]
  float seed = floor(lf) * 13.7 + 1.0;

  // Dusty amber/chalky leader acetate base with uneven coating mottling
  float mottle = snoise2(fuv * 7.5 + vec2(seed, seed * 0.4)) * 0.5 + 0.5;
  float fineTex = snoise2(fuv * 42.0 + vec2(seed * 3.1, 7.0)) * 0.5 + 0.5;
  vec3 base = mix(vec3(0.28, 0.20, 0.12), vec3(0.58, 0.46, 0.30), mottle * 0.7 + fineTex * 0.3);

  // Splice tape flash on frames 0..1 and tail punch flash on frame 14
  if (lf < 1.5 || lf > 13.5) {
    float leak = exp(-abs(fuv.y - 0.5) * 2.2) * (lf < 1.5 ? 1.8 : 2.6);
    float punch = smoothstep(0.14, 0.11, length(p - vec2(0.0, 0.0)));
    vec3 flash = vec3(1.15, 0.62, 0.20) * leak + vec3(2.4, 2.1, 1.7) * punch;
    base = mix(base, flash, 0.85);
  } else {
    // Countdown numbers: 3 (frames 2..5), 2 (6..9), 1 (10..13)
    int digit = lf < 5.5 ? 3 : (lf < 9.5 ? 2 : 1);
    float phase = fract((lf - 2.0) * 0.25);

    // Hand-scratched radar ring & crosshairs
    float r = length(p);
    float ring1 = smoothstep(0.022, 0.004, abs(r - 0.68 + snoise2(p * 5.0 + seed) * 0.015));
    float ring2 = smoothstep(0.018, 0.004, abs(r - 0.56));
    float crossH = smoothstep(0.014, 0.003, abs(p.y)) * step(abs(p.x), 0.78);
    float crossV = smoothstep(0.014, 0.003, abs(p.x)) * step(abs(p.y), 0.78);

    // Sweeping dark clock-wipe wedge
    float ang = atan(p.x, p.y); // 0 at top, clockwise
    float normAng = fract(ang / TAU);
    float wipe = step(normAng, phase) * step(r, 0.68);
    base *= mix(1.0, 0.62, wipe);

    // Bold grease-pencil / hand-scratched countdown digit
    float dDigit = scratchDigit(p, digit);
    float digitMask = smoothstep(0.068, 0.024, dDigit);
    float scratchCore = smoothstep(0.026, 0.008, dDigit);

    // Dark grease-pencil surround + bright scratched-through clear acetate core
    base = mix(base, vec3(0.03, 0.025, 0.02), clamp(ring1 + ring2 * 0.6 + (crossH + crossV) * 0.5, 0.0, 1.0));
    base = mix(base, vec3(0.04, 0.03, 0.02), digitMask * 0.85);
    base += vec3(1.1, 0.96, 0.78) * scratchCore * 0.9;
  }

  // Heavy longitudinal emulsion scratches & jagged leader scuffs
  for (int i = 0; i < 4; i++) {
    float fi = float(i);
    float sx = hash12(vec2(floor(lf * 0.5) + fi * 17.3, 4.1));
    float wobble = snoise2(vec2(fuv.y * 8.0, fi * 9.0 + seed)) * 0.012;
    float sc = smoothstep(0.005, 0.0008, abs(fuv.x - sx - wobble));
    float bright = hash12(vec2(fi, seed)) > 0.45 ? 1.0 : 0.0;
    base = mix(base, bright > 0.5 ? vec3(1.3, 1.15, 0.9) : vec3(0.02), sc * 0.7);
  }

  // Dense leader dust specks
  float dustCell = hash12(floor(fuv * vec2(120.0, 90.0)) + seed);
  if (dustCell > 0.992) {
    base = mix(base, vec3(0.01), 0.85);
  } else if (dustCell < 0.005) {
    base += vec3(0.85, 0.75, 0.6);
  }

  return base;
}

// Emulsion dust, occasional gate hair, and longitudinal projector transport scratches
vec3 applyDustAndScratches(vec3 col, vec2 fuv, float frame, float amount) {
  if (amount <= 1e-3) return col;

  // Fine transient dust specks (unique per film frame)
  vec2 grid = vec2(96.0, 72.0);
  vec2 cell = floor(fuv * grid);
  vec2 local = fract(fuv * grid) - 0.5;
  float h = hash13(vec3(cell, frame));
  if (h > 1.0 - 0.0022 * amount) {
    vec2 jitter = (hash22(cell + frame) - 0.5) * 0.55;
    float r = 0.08 + 0.22 * hash12(cell * 1.7 + frame);
    float speck = smoothstep(r, r * 0.2, length(local - jitter));
    // Mix of opaque dust on film (dark) and base scratches (bright)
    float isBright = step(0.82, hash12(cell * 3.3 + frame));
    col = mix(col, isBright > 0.5 ? col + vec3(0.45) : col * 0.08, speck * min(amount, 1.5));
  }

  // Persistent faint vertical transport scratch (slowly drifts horizontally over ~20 frames)
  float trackBucket = floor(frame / 18.0);
  float scratchX = hash12(vec2(trackBucket, 91.3));
  float present = step(0.58, hash12(vec2(trackBucket, 14.7)));
  if (present > 0.5) {
    float drift = snoise2(vec2(frame * 0.07, fuv.y * 2.5)) * 0.008;
    float dLine = abs(fuv.x - scratchX - drift);
    float lineMask = smoothstep(0.0022, 0.0004, dLine);
    float seg = smoothstep(0.2, 0.8, snoise2(vec2(fuv.y * 5.0, frame * 0.6)) * 0.5 + 0.5);
    col = mix(col, col * 0.35 + vec3(0.18), lineMask * seg * 0.45 * amount);
  }

  // Subtle corner gate hair flickering intermittently near bottom-right corner
  float hairOn = step(0.75, hash12(vec2(floor(frame / 40.0), 211.0)));
  if (hairOn > 0.5) {
    vec2 hp = fuv - vec2(0.94, 0.08);
    float wave = sin(hp.x * 48.0 + sin(frame * 1.7) * 0.4) * 0.012;
    float dHair = abs(hp.y - wave - hp.x * 0.35);
    float hairMask = smoothstep(0.0024, 0.0005, dHair) * smoothstep(0.08, 0.01, length(hp));
    col *= 1.0 - hairMask * 0.72 * min(amount, 1.5);
  }

  return col;
}

// Compute a rough-edged rounded Super 8 aperture gate mask (1 inside gate, 0 outside)
float gateMask(vec2 fuv, float cornerR, float edgeRoughness) {
  vec2 p = fuv - 0.5;
  // Subtle micro-roughness along filed metal gate perimeter
  float rough = (snoise2(fuv * 95.0) * 0.5 + snoise2(fuv * 210.0) * 0.25) * edgeRoughness;
  float sd = sdRoundBox(p, vec2(0.5, 0.5) - vec2(0.003), cornerR) + rough;
  float aa = max(fwidth(sd), 0.0018);
  return 1.0 - smoothstep(-aa, aa, sd);
}

// Authentic Super 8 single left-edge sprocket perforation (bright backlit projector hole)
vec3 renderSprocket(vec2 uv, vec2 center, vec2 halfSize, float radius, vec2 weave) {
  vec2 p = uv - center - weave * 0.75;
  float rough = snoise2(uv * 130.0) * 0.0008;
  float sd = sdRoundBox(p, halfSize, radius) + rough;
  float aa = max(fwidth(sd), 0.0015);
  float hole = 1.0 - smoothstep(-aa, aa, sd);
  // Subtle film-base thickness bevel & warm projector lamp glow inside the sprocket window
  float bevel = smoothstep(0.012, 0.0, abs(sd)) * 0.16;
  float lampGrad = 0.82 + 0.18 * (1.0 - length((p / max(halfSize, vec2(0.01))) * 0.5));
  vec3 lamp = vec3(1.18, 1.04, 0.84) * lampGrad;
  return lamp * hole + vec3(0.22, 0.17, 0.12) * bevel;
}

vec3 sampleFrame(sampler2D tex, vec2 fuv, float leaderF, bool allowLeader) {
  if (allowLeader && leaderF >= 0.0) {
    return renderLeader(fuv, leaderF);
  }
  return max(texture(tex, clamp(fuv, 0.0, 1.0)).rgb, vec3(0.0));
}

void main() {
  vec2 uv = v_uv;
  // Film base matte black with subtle celluloid texture
  float baseTex = snoise2(uv * 60.0 + vec2(0.0, u_filmFrame * 13.0)) * 0.5 + 0.5;
  vec3 outCol = vec3(0.004, 0.0035, 0.003) * (0.7 + 0.6 * baseTex);

  // Mechanical claw weave applied to film strip coordinates
  vec2 stripUv = rotate2D(uv - 0.5, u_weaveRot) + 0.5 + u_weaveOffset;

  if (u_framingMode == 0) {
    // ── MODE 0: Standard 4:3 Super 8 Gate ──
    // Slight 1.5% overscan zoom inside standard 4:3 so weave never exposes harsh edge clamp
    vec2 fuv = (stripUv - 0.5) * 0.97 + 0.5;
    float mask = gateMask(uv, u_cornerRadius, 0.0012);
    vec3 img = sampleFrame(u_image, fuv, u_leaderFrame, true);
    img = applyDustAndScratches(img, fuv, u_filmFrame, u_dust);
    img *= u_flicker;

    // Gentle Super 8 lens corner illumination falloff (cos^4-like optical vignetting)
    float r2 = dot(uv - 0.5, uv - 0.5);
    img *= mix(1.0, 0.78, smoothstep(0.12, 0.52, r2));

    // Highlight gate-edge optical scatter bleeding across the rounded corner perimeter
    vec3 halo = max(texture(u_halo, clamp(fuv, 0.0, 1.0)).rgb, vec3(0.0));
    float edgeBand = smoothstep(0.18, 0.0, abs(sdRoundBox(uv - 0.5, vec2(0.495), u_cornerRadius)));
    vec3 gateScatter = halo * vec3(1.0, 0.68, 0.42) * edgeBand * (0.28 * u_edgeScatter);

    outCol = mix(outCol, img, mask) + gateScatter * (1.0 - mask * 0.55);
  } else if (u_framingMode == 1) {
    // ── MODE 1: Full Overscan (visible left sprocket perforation + rough film border) ──
    // Frame window sits to the right of the left sprocket perforation strip
    vec2 gateMin = vec2(0.155, 0.055);
    vec2 gateMax = vec2(0.955, 0.945);
    vec2 fuv = (stripUv - gateMin) / (gateMax - gateMin);
    vec2 fixedFuv = (uv - gateMin) / (gateMax - gateMin);

    float inBounds = step(0.0, fixedFuv.x) * step(fixedFuv.x, 1.0) * step(0.0, fixedFuv.y) * step(fixedFuv.y, 1.0);
    float mask = gateMask(fixedFuv, u_cornerRadius * 1.15, 0.0028) * inBounds;

    vec3 img = sampleFrame(u_image, fuv, u_leaderFrame, true);
    img = applyDustAndScratches(img, fuv, u_filmFrame, u_dust);
    img *= u_flicker;

    float r2 = dot(fixedFuv - 0.5, fixedFuv - 0.5);
    img *= mix(1.0, 0.76, smoothstep(0.12, 0.52, r2));

    // Gate-edge highlight scatter spilling out onto the matte-black film border
    vec3 halo = max(texture(u_halo, clamp(fuv, 0.0, 1.0)).rgb, vec3(0.0));
    float sdGate = sdRoundBox(fixedFuv - 0.5, vec2(0.495), u_cornerRadius * 1.15);
    float bleed = exp(-max(sdGate, 0.0) * 26.0) * (1.0 - mask * 0.65);
    vec3 gateScatter = halo * vec3(1.0, 0.64, 0.36) * bleed * (0.38 * u_edgeScatter);

    // Subtle celluloid edge sheen along the right magnetic balance stripe
    float stripe = smoothstep(0.968, 0.975, uv.x) * smoothstep(0.992, 0.985, uv.x);
    outCol += vec3(0.018, 0.012, 0.008) * stripe;

    outCol = mix(outCol, img, mask) + gateScatter;

    // Left-edge Super 8 single sprocket hole centered vertically on the frame
    outCol += renderSprocket(uv, vec2(0.072, 0.50), vec2(0.040, 0.088), 0.012, u_weaveOffset);
  } else {
    // ── MODE 2: Vertical Film Strip (previous frame + center frame + next frame) ──
    // Frame horizontal window leaves room on the left for the sprocket strip
    float xMin = 0.185;
    float xMax = 0.945;

    // Three stacked frames along Y:
    //   Prev (top):    y in [0.765, 1.235]  (bottom ~50% visible in [0.765, 1.0])
    //   Center (mid):  y in [0.265, 0.735]  (full 4:3 frame visible)
    //   Next (bottom): y in [-0.235, 0.235] (top ~50% visible in [0.0, 0.235])
    float frameH = 0.470;
    float pitch = 0.500; // frame height + 0.030 dark inter-frame bar

    float xNorm = (stripUv.x - xMin) / (xMax - xMin);
    float xFixed = (uv.x - xMin) / (xMax - xMin);

    // Evaluate all three slots cleanly
    for (int slot = -1; slot <= 1; slot++) {
      float cy = 0.500 + float(slot) * pitch;
      float yMin = cy - frameH * 0.5;
      vec2 fuv = vec2(xNorm, (stripUv.y - yMin) / frameH);
      vec2 fixedFuv = vec2(xFixed, (uv.y - yMin) / frameH);

      if (fixedFuv.x > -0.05 && fixedFuv.x < 1.05 && fixedFuv.y > -0.05 && fixedFuv.y < 1.05) {
        float mask = gateMask(fixedFuv, u_cornerRadius * 1.1, 0.0026);
        vec3 frameCol;
        if (slot == 1) {
          // Top visible portion = bottom of previous frame
          frameCol = sampleFrame(u_prev, fuv, u_leaderFrame - 1.0, u_leaderFrame >= 1.0);
          frameCol = applyDustAndScratches(frameCol, fuv, max(u_filmFrame - 1.0, 0.0), u_dust);
        } else if (slot == 0) {
          // Center active frame
          frameCol = sampleFrame(u_image, fuv, u_leaderFrame, true);
          frameCol = applyDustAndScratches(frameCol, fuv, u_filmFrame, u_dust);
        } else {
          // Bottom visible portion = top of next frame
          frameCol = sampleFrame(u_next, fuv, u_leaderFrame + 1.0, u_leaderFrame >= 0.0 && u_leaderFrame < 14.0);
          frameCol = applyDustAndScratches(frameCol, fuv, u_filmFrame + 1.0, u_dust);
        }
        frameCol *= u_flicker;
        // Slight projector gate illumination roll-off on the off-gate top/bottom neighbor frames
        float slotDim = slot == 0 ? 1.0 : 0.86;
        frameCol *= slotDim;

        outCol = mix(outCol, frameCol, mask);

        if (slot == 0) {
          vec3 halo = max(texture(u_halo, clamp(fuv, 0.0, 1.0)).rgb, vec3(0.0));
          float sdGate = sdRoundBox(fixedFuv - 0.5, vec2(0.495), u_cornerRadius * 1.1);
          float bleed = exp(-max(sdGate, 0.0) * 24.0) * (1.0 - mask * 0.65);
          outCol += halo * vec3(1.0, 0.64, 0.36) * bleed * (0.35 * u_edgeScatter);
        }
      }
    }

    // Continuous left-edge sprocket perforations aligned with each frame pitch
    outCol += renderSprocket(uv, vec2(0.088, 0.500), vec2(0.044, 0.046), 0.011, u_weaveOffset);
    outCol += renderSprocket(uv, vec2(0.088, 1.000), vec2(0.044, 0.046), 0.011, u_weaveOffset);
    outCol += renderSprocket(uv, vec2(0.088, 0.000), vec2(0.044, 0.046), 0.011, u_weaveOffset);

    // Narrow right celluloid soundtrack stripe
    float stripe = smoothstep(0.962, 0.970, uv.x) * smoothstep(0.988, 0.980, uv.x);
    outCol += vec3(0.018, 0.012, 0.008) * stripe;
  }

  fragColor = vec4(max(outCol, vec3(0.0)), 1.0);
}
`;
