/**
 * AANALOG STUDIO — Multi-Scale Blur Shaders
 *
 * Dual-Filter Kawase pyramid (matching RenderGraph.addPyramid) + separable 9-tap Gaussian.
 * Operates strictly in RGBA16F linear light so specular highlight energy is conserved across
 * all 5 mip octaves without clamping.
 */

export const KAWASE_DOWN_FS = /* glsl */ `
uniform sampler2D u_src;
uniform vec2 u_srcSize;
uniform float u_radius;

void main() {
  vec2 hp = (0.5 * max(u_radius, 0.25)) / max(u_srcSize, vec2(1.0));
  vec4 sum = texture(u_src, v_uv) * 4.0;
  sum += texture(u_src, v_uv + vec2(-hp.x, -hp.y));
  sum += texture(u_src, v_uv + vec2( hp.x, -hp.y));
  sum += texture(u_src, v_uv + vec2(-hp.x,  hp.y));
  sum += texture(u_src, v_uv + vec2( hp.x,  hp.y));
  fragColor = sum * 0.125;
}
`;

export const KAWASE_UP_FS = /* glsl */ `
uniform sampler2D u_src;
uniform sampler2D u_base;
uniform vec2 u_srcSize;
uniform float u_radius;
uniform float u_weight;
uniform float u_srcWeight;
uniform float u_norm;

void main() {
  vec2 hp = (0.5 * max(u_radius, 0.25)) / max(u_srcSize, vec2(1.0));
  vec4 up = vec4(0.0);
  up += texture(u_src, v_uv + vec2(-hp.x * 2.0,  0.0));
  up += texture(u_src, v_uv + vec2( hp.x * 2.0,  0.0));
  up += texture(u_src, v_uv + vec2( 0.0, -hp.y * 2.0));
  up += texture(u_src, v_uv + vec2( 0.0,  hp.y * 2.0));
  up += texture(u_src, v_uv + vec2(-hp.x, -hp.y)) * 2.0;
  up += texture(u_src, v_uv + vec2( hp.x, -hp.y)) * 2.0;
  up += texture(u_src, v_uv + vec2(-hp.x,  hp.y)) * 2.0;
  up += texture(u_src, v_uv + vec2( hp.x,  hp.y)) * 2.0;
  up *= (1.0 / 12.0);

  vec4 base = texture(u_base, v_uv);
  fragColor = (up * u_srcWeight + base * u_weight) * u_norm;
}
`;

export const GAUSSIAN_1D_FS = /* glsl */ `
uniform sampler2D u_src;
uniform vec2 u_srcSize;
uniform vec2 u_dir; // (1,0) horizontal or (0,1) vertical
uniform float u_radius;

void main() {
  vec2 stepUv = (u_dir * max(u_radius, 0.5)) / max(u_srcSize, vec2(1.0));
  // 9-tap Gaussian weights (sigma ~ 2.0)
  vec4 sum = texture(u_src, v_uv) * 0.22702703;
  sum += (texture(u_src, v_uv + stepUv * 1.0) + texture(u_src, v_uv - stepUv * 1.0)) * 0.19459459;
  sum += (texture(u_src, v_uv + stepUv * 2.0) + texture(u_src, v_uv - stepUv * 2.0)) * 0.12162162;
  sum += (texture(u_src, v_uv + stepUv * 3.0) + texture(u_src, v_uv - stepUv * 3.0)) * 0.05405405;
  sum += (texture(u_src, v_uv + stepUv * 4.0) + texture(u_src, v_uv - stepUv * 4.0)) * 0.01621622;
  fragColor = sum;
}
`;
