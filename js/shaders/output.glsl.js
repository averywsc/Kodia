/**
 * AANALOG STUDIO — Output & Grain Microscope Loupe Shaders
 *
 *  - present : Display transform (RGBA16F linear -> highlight shoulder ODT -> sRGB) with
 *              hardware-accelerated 400% Grain Microscope Loupe + live Split-Screen
 *              Raw vs. Developed wiper inside the lens.
 *  - encode  : Clean full-resolution sRGB 8-bit export transform (used by readImageData / baking).
 */

export const PRESENT_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image; // Developed linear RGBA16F
uniform sampler2D u_raw;   // Raw pre-emulation linear RGBA16F
uniform vec2 u_resolution; // Present viewport dimensions (px)
uniform vec2 u_imageSize;

uniform float u_loupeEnabled;
uniform vec2 u_loupeCenter; // Image UV (GL orientation)
uniform float u_loupeZoom;  // 1.0 .. 6.0 (600%)
uniform float u_loupeRadius; // Fraction of shorter viewport edge
uniform float u_loupeSplit; // Wiper position [0..1] across lens diameter (left = raw, right = dev)
uniform float u_compare;    // 1 = full-frame Before (Raw) | After (Developed) split compare
uniform float u_viewZoom;   // 1.0 .. 6.0 full-canvas pan & zoom for inspecting silver-halide grain
uniform vec2 u_viewPan;     // Focal center in image UV [0..1]
uniform vec2 u_rawScale;    // Optional alignment transform when frame is inset (Super 8 overscan)
uniform vec2 u_rawOffset;

// Triangular-PDF 8-bit output dither removes banding in deep film shadow toes
vec3 dither8(vec3 srgb, vec2 fragPx) {
  float n1 = interleavedGradientNoise(fragPx, 1.0);
  float n2 = interleavedGradientNoise(fragPx, 2.0);
  return clamp(srgb + (n1 - n2) * (0.75 / 255.0), 0.0, 1.0);
}

vec3 toDisplay(vec3 lin) {
  return linearToSrgb(displayToneMap(max(lin, vec3(0.0))));
}

void main() {
  float vZoom = max(u_viewZoom, 1.0);
  vec2 vPan = vZoom > 1.001 ? u_viewPan : vec2(0.5);
  vec2 viewUv = vPan + (v_uv - 0.5) / vZoom;
  float inFrame = step(0.0, viewUv.x) * step(viewUv.x, 1.0) * step(0.0, viewUv.y) * step(viewUv.y, 1.0);
  vec3 devLin = inFrame > 0.5 ? texture(u_image, clamp(viewUv, 0.0, 1.0)).rgb : vec3(0.012);
  vec3 srgb = inFrame > 0.5 ? toDisplay(devLin) : vec3(0.035);

  // Full-frame live Before / After split-screen comparison (left = raw sensor, right = developed)
  if (u_compare > 0.5 && u_loupeEnabled < 0.5) {
    vec2 rawUv = (viewUv - u_rawOffset) / max(u_rawScale, vec2(1e-4));
    float inRaw = inFrame * step(0.0, rawUv.x) * step(rawUv.x, 1.0) * step(0.0, rawUv.y) * step(rawUv.y, 1.0);
    vec3 rawSrgb = inRaw > 0.5 ? toDisplay(texture(u_raw, clamp(rawUv, 0.0, 1.0)).rgb) : vec3(0.035);
    float pxW = 1.0 / max(u_resolution.x, 1.0);
    float side = smoothstep(-pxW, pxW, v_uv.x - 0.5);
    srgb = mix(rawSrgb, srgb, side);
    float divider = smoothstep(pxW * 2.2, pxW * 0.5, abs(v_uv.x - 0.5));
    srgb = mix(srgb, vec3(0.88, 0.65, 0.34), divider * 0.9);
  }

  if (u_loupeEnabled > 0.5) {
    float minDim = max(min(u_resolution.x, u_resolution.y), 1.0);
    vec2 aspectScale = u_resolution / minDim;
    vec2 delta = (v_uv - u_loupeCenter) * aspectScale;
    float dist = length(delta);
    float r = max(u_loupeRadius, 0.06);
    float pxWidth = 1.0 / minDim;

    // Soft optical bezel drop shadow outside the loupe ring
    if (dist >= r && dist < r + 0.025) {
      float shadow = smoothstep(r + 0.025, r, dist);
      srgb *= mix(1.0, 0.42, shadow * 0.75);
    }

    if (dist < r) {
      // Magnify up to 600% around the loupe focal point (respecting canvas zoom & pan)
      vec2 loupeImgCenter = vPan + (u_loupeCenter - 0.5) / vZoom;
      vec2 zoomUv = loupeImgCenter + (v_uv - u_loupeCenter) / max(u_loupeZoom * vZoom, 1.0);
      vec2 rawUv = (zoomUv - u_rawOffset) / max(u_rawScale, vec2(1e-4));

      float inImg = step(0.0, zoomUv.x) * step(zoomUv.x, 1.0) * step(0.0, zoomUv.y) * step(zoomUv.y, 1.0);
      float inRaw = step(0.0, rawUv.x) * step(rawUv.x, 1.0) * step(0.0, rawUv.y) * step(rawUv.y, 1.0);

      vec3 zDev = inImg > 0.5 ? toDisplay(texture(u_image, clamp(zoomUv, 0.0, 1.0)).rgb) : vec3(0.03);
      vec3 zRaw = inRaw > 0.5 ? toDisplay(texture(u_raw, clamp(rawUv, 0.0, 1.0)).rgb) : vec3(0.03);

      // Vertical split wiper across lens diameter: left = RAW sensor, right = DEVELOPED emulation
      float wiperX = mix(-r, r, clamp(u_loupeSplit, 0.0, 1.0));
      float side = smoothstep(-pxWidth * 0.8, pxWidth * 0.8, delta.x - wiperX);
      vec3 lensCol = mix(zRaw, zDev, side);

      // Subtle optical lens edge darkening inside glass rim
      float glassVig = mix(1.0, 0.88, smoothstep(r * 0.72, r, dist));
      lensCol *= glassVig;

      // Crisp split-screen wiper hairline + calibrated scale ticks
      float dWiper = abs(delta.x - wiperX);
      float wiperLine = smoothstep(pxWidth * 1.6, pxWidth * 0.5, dWiper);
      float tick = smoothstep(pxWidth * 1.4, pxWidth * 0.4, abs(fract(delta.y * 28.0 + 0.5) - 0.5) / 28.0)
                 * step(dWiper, 0.008);
      lensCol = mix(lensCol, vec3(0.98, 0.72, 0.36), clamp(wiperLine * 0.88 + tick * 0.45, 0.0, 1.0));

      // Subtle center focus crosshairs inside microscope lens
      float crossH = smoothstep(pxWidth * 1.2, pxWidth * 0.4, abs(delta.y)) * step(abs(delta.x), 0.014) * step(0.004, abs(delta.x));
      float crossV = smoothstep(pxWidth * 1.2, pxWidth * 0.4, abs(delta.x)) * step(abs(delta.y), 0.014) * step(0.004, abs(delta.y));
      lensCol = mix(lensCol, vec3(0.95, 0.94, 0.90), clamp(crossH + crossV, 0.0, 1.0) * 0.45);

      srgb = lensCol;
    }

    // Precision machined outer metallic ring + warm amber inner hairline
    float outerRing = smoothstep(pxWidth * 3.0, pxWidth * 1.0, abs(dist - r));
    float innerAmber = smoothstep(pxWidth * 1.5, pxWidth * 0.4, abs(dist - (r - pxWidth * 2.5)));
    srgb = mix(srgb, vec3(0.16, 0.17, 0.19), outerRing * 0.92);
    srgb = mix(srgb, vec3(0.95, 0.67, 0.32), innerAmber * 0.80);
  }

  fragColor = vec4(dither8(srgb, gl_FragCoord.xy), 1.0);
}
`;

export const ENCODE_FS = /* glsl */ `
#include <common>

uniform sampler2D u_image;

vec3 dither8(vec3 srgb, vec2 fragPx) {
  float n1 = interleavedGradientNoise(fragPx, 1.0);
  float n2 = interleavedGradientNoise(fragPx, 2.0);
  return clamp(srgb + (n1 - n2) * (0.75 / 255.0), 0.0, 1.0);
}

void main() {
  vec3 lin = max(texture(u_image, v_uv).rgb, vec3(0.0));
  vec3 srgb = linearToSrgb(displayToneMap(lin));
  fragColor = vec4(dither8(srgb, gl_FragCoord.xy), 1.0);
}
`;
