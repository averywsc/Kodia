/**
 * AANALOG STUDIO — Unified Render Pipeline Composer
 *
 * One engine, three physical cores, plus the Signal Matrix:
 *   - Dedicated cores:  'film' → ['film35'], 'super8' → ['super8'], 'vidicon' → ['vidicon']
 *   - Signal Matrix:    chains any ordered sequence of ['vidicon', 'super8', 'film35'] so e.g.
 *                       Vidicon tube comet trails print onto 35mm halation film, or Super 8
 *                       runs through a 1978 Vidicon telecine.
 *
 * All live feeds, imported photos, imported videos, and offline darkroom developments build
 * their multi-pass RGBA16F render graph through this single module.
 */
import { EXPOSURE, MATRIX_MODULES, filmFramesPerSecond } from '../core/Presets.js';
import { identity3, mat3ToGL } from '../core/ColorMath.js';
import { appendFilmPasses } from './CoreFilm.js';
import { appendSuper8Passes, super8AspectFor } from './CoreSuper8.js';
import { appendVidiconPasses } from './CoreVidicon.js';

export function activeModules(state) {
  const core = state.app.core;
  if (core === 'film') return ['film35'];
  if (core === 'super8') return ['super8'];
  if (core === 'vidicon') return ['vidicon'];
  const valid = (state.matrix?.chain ?? []).filter((id) => MATRIX_MODULES[id]);
  return valid.length ? valid : ['vidicon', 'film35'];
}

/**
 * Structural key: RenderGraph rebuilds ONLY when this string changes (switching cores,
 * editing the Signal Matrix chain, changing Super 8 framing, or entering/exiting lite mode).
 * Tuning sliders, stocks, tube aging, WB, and negative/positive preview update live via uniforms.
 */
function filmAspectNumber(aspectStr, portrait = false) {
  if (aspectStr === '1:1') return 1;
  if (aspectStr === '4:3') return portrait ? 3 / 4 : 4 / 3;
  if (aspectStr === '2.39:1') return 2.39;
  return portrait ? 2 / 3 : 3 / 2;
}

export function pipelineSignature(state, { mode = 'live', lite = false, portrait = false } = {}) {
  const mods = activeModules(state);
  const s8Framing = mods.includes('super8') ? state.super8.framing : '';
  const fAspect = mods.includes('film35') ? (state.film.aspect || '3:2') : '';
  return `${mode}|${lite ? 1 : 0}|${state.app.core}|${mods.join('>')}|${s8Framing}|${fAspect}|${portrait ? 'P' : 'L'}`;
}

function targetInputAspect(mods, state, source) {
  const portrait = !!(source && source.height > source.width);
  // Imported stills in pure 35mm mode preserve their native aspect ratio unless cropped explicitly
  if (mods.length === 1 && mods[0] === 'film35' && source?.kind === 'image' && (state.film.aspect || '3:2') === '3:2') return 0;
  if (mods[0] === 'super8' || mods.includes('super8')) return 4 / 3;
  if (mods[0] === 'vidicon') return 4 / 3;
  return filmAspectNumber(state.film.aspect, portrait);
}

export function buildPipeline(graph, state, { mode = 'live', lite = false } = {}) {
  const mods = activeModules(state);
  const persistPrefix = mode === 'develop' ? 'dev_' : '';
  const aeMeterBuf = `@${persistPrefix}aeMeter`;

  const wbIdentity = mat3ToGL(identity3());
  const meterPoint = new Float32Array([0.5, 0.5]);
  const loupeCenter = new Float32Array([0.5, 0.5]);
  const rawScale = new Float32Array([1, 1]);
  const rawOffset = new Float32Array([0, 0]);

  // ── Layer 1A: 1x1 Software AE-Lock Meter (runs only when software AE lock is engaged) ──
  graph.addPass({
    name: 'input.aeMeter',
    output: aeMeterBuf,
    program: 'aeMeter',
    inputs: { u_source: 'source', u_prev: aeMeterBuf },
    size: [1, 1],
    format: 'rgba16f',
    filter: 'nearest',
    enabled: (ctx) => ctx.mode === 'live' && ctx.state.camera.aeLockMode === 'software',
    uniforms: (ctx) => {
      const mp = ctx.state.camera.meterPoint ?? { x: 0.5, y: 0.5 };
      meterPoint[0] = mp.x;
      meterPoint[1] = 1.0 - mp.y; // sensor top-left -> GL bottom-left
      return {
        u_flipY: ctx.source.flipY ? 1 : 0,
        u_mirror: ctx.source.mirror ? 1 : 0,
        u_aeLock: ctx.state.camera.exposureLock ? 1 : 0,
        u_meterPoint: meterPoint,
      };
    },
  });

  // ── Layer 1B: Shared Linear-Light Input Conditioning (RGBA16F) ──
  graph.addPass({
    name: 'input.linear',
    output: 'linear',
    program: 'input',
    inputs: { u_source: 'source' },
    size: (ctx, g) => {
      const aspect = targetInputAspect(mods, ctx.state, ctx.source);
      const w = g.width;
      const h = g.height;
      if (aspect <= 0) return [w, h];
      const curAspect = w / Math.max(h, 1);
      if (Math.abs(curAspect - aspect) < 0.02) return [w, h];
      // Preserve longest edge while conforming internal FBO aspect to the physical camera gate
      if (curAspect > aspect) return [Math.max(2, Math.round(h * aspect)), h];
      return [w, Math.max(2, Math.round(w / aspect))];
    },
    format: 'rgba16f',
    uniforms: (ctx, g) => {
      const cam = ctx.state.camera;
      const isLive = ctx.mode === 'live';
      const applyCameraCrop = isLive || ctx.applyCameraProps;
      const softwareBLC = cam.blc && cam.blcMode === 'software';
      const blcEV = softwareBLC ? EXPOSURE.blcEV : 0;
      const baseEV = (cam.softwareEV ?? 0) - blcEV;
      const aeSoft = isLive && cam.exposureLock && cam.aeLockMode === 'software';
      const hasMeter = aeSoft && g.has(aeMeterBuf);

      const u = {
        u_flipY: ctx.source.flipY ? 1 : 0,
        u_mirror: ctx.source.mirror ? 1 : 0,
        u_sourceLinear: ctx.source.linear ? 1 : 0,
        u_decodeSrgb: ctx.source.needsSrgbDecode ? 1 : 0,
        u_digitalZoom: applyCameraCrop ? (cam.digitalZoom ?? 1) : 1,
        u_targetAspect: targetInputAspect(mods, ctx.state, ctx.source),
        u_baseEV: baseEV,
        u_blcEV: blcEV,
        u_blcKnee: EXPOSURE.blcKnee,
        u_sdrHeadroom: EXPOSURE.sdrHeadroom,
        u_aeLock: aeSoft ? 1 : 0,
        u_hasMeter: hasMeter ? 1 : 0,
        u_wbMat: wbIdentity,
      };
      if (hasMeter) u.u_aeMeter = aeMeterBuf;
      return u;
    },
  });

  // ── Layer 2: Chain Active Physical Emulation Core(s) ──
  let cursor = 'linear';
  let aspect = null;
  let temporal = 'still';
  let chargeBuffer = null;
  let burnBuffer = null;
  let rawAlign = { scale: [1, 1], offset: [0, 0] };

  mods.forEach((modId, index) => {
    const prefix = mods.length > 1 ? `m${index}_${modId}` : modId;
    let res;
    if (modId === 'film35') {
      res = appendFilmPasses(graph, cursor, state, { prefix, persistPrefix, mode, lite });
    } else if (modId === 'super8') {
      res = appendSuper8Passes(graph, cursor, state, { prefix, persistPrefix, mode, lite });
    } else if (modId === 'vidicon') {
      res = appendVidiconPasses(graph, cursor, state, { prefix, persistPrefix, mode, lite });
    }
    if (!res) return;
    cursor = res.output;
    if (res.aspect) aspect = res.aspect;
    if (res.rawAlign && (res.rawAlign.scale[0] !== 1 || res.rawAlign.scale[1] !== 1)) {
      rawAlign = res.rawAlign;
    }
    if (res.chargeBuffer) chargeBuffer = res.chargeBuffer;
    if (res.burnBuffer) burnBuffer = res.burnBuffer;

    // Temporal priority: 'tube' (continuous 60Hz charge decay) > 'cine' (16/18 fps hold) > 'still'
    if (res.temporal === 'tube') temporal = 'tube';
    else if (res.temporal === 'cine' && temporal !== 'tube') temporal = 'cine';
  });

  rawScale[0] = rawAlign.scale[0];
  rawScale[1] = rawAlign.scale[1];
  rawOffset[0] = rawAlign.offset[0];
  rawOffset[1] = rawAlign.offset[1];

  // ── Layer 3: Display Present Spec (Display Transform + 400% Grain Microscope Loupe) ──
  const present = {
    program: 'present',
    inputs: { u_image: cursor, u_raw: 'linear' },
    fit: 'contain',
    aspect: (ctx) => {
      if (mods.includes('super8')) return super8AspectFor(ctx.state.super8.framing);
      if (mods.length === 1 && mods[0] === 'film35') {
        if (ctx.source?.kind === 'image' && (ctx.state.film.aspect || '3:2') === '3:2') {
          return ctx.source.width / Math.max(ctx.source.height, 1);
        }
        const portrait = !!(ctx.source && ctx.source.height > ctx.source.width);
        return filmAspectNumber(ctx.state.film.aspect, portrait);
      }
      return aspect ?? 4 / 3;
    },
    uniforms: (ctx) => {
      const lp = ctx.state.loupe;
      loupeCenter[0] = lp.x;
      loupeCenter[1] = lp.y;
      return {
        u_loupeEnabled: lp.enabled ? 1 : 0,
        u_loupeCenter: loupeCenter,
        u_loupeZoom: lp.zoom,
        u_loupeRadius: lp.radius,
        u_loupeSplit: lp.split,
        u_compare: ctx.state.app.compare ? 1 : 0,
        u_rawScale: rawScale,
        u_rawOffset: rawOffset,
      };
    },
  };

  return {
    final: cursor,
    raw: 'linear',
    present,
    temporal,
    aspect,
    modules: mods,
    chargeBuffer,
    burnBuffer,
    cadence: (s) => {
      if (!mods.includes('super8')) return 30;
      // During live preview, display at nominal 16/18 fps; slowmo captures higher rate during recording
      return s.capture.recording && s.super8.slowmo
        ? filmFramesPerSecond(s.super8.fps, true)
        : s.super8.fps || 18;
    },
  };
}
