/**
 * AANALOG STUDIO — Core B: Super 8 Cartridge Motion Picture Pipeline
 *
 * Combines:
 *  - Authentic Super 8 photochemical stock development (Reverie 100D, Halide 200T, Triax 7266)
 *    using physical 5.79 × 4.01 mm emulsion geometry
 *  - Damped-spring mechanical claw gate weave & 1.5% rotary shutter flicker (GateMechanics)
 *  - Three framing modes:
 *      · Standard 4:3   (aspect 4:3)
 *      · Full Overscan  (aspect ~1.22, visible left sprocket + rough border + gate scatter)
 *      · Vertical Strip (aspect ~0.64, continuous 3-frame strip via @s8Prev1/@s8Prev2)
 *  - 15-frame hand-scratched dusty emulsion countdown leader ONLY at cartridge frame 0..14
 *  - Lightweight Deferred Post-Process preview mode while recording on thermal/older devices
 */
import { SUPER8, getSuper8Stock } from '../core/Presets.js';
import { appendEmulsionPasses } from './CoreFilm.js';
import { GateMechanics } from './Mechanics.js';

export function super8AspectFor(framing) {
  if (framing === 'strip') return 0.64;
  if (framing === 'overscan') return 1.22;
  return SUPER8.gateAspect;
}

export function super8RawAlignFor(framing) {
  if (framing === 'overscan') {
    return { scale: [0.80, 0.89], offset: [0.155, 0.055] };
  }
  if (framing === 'strip') {
    return { scale: [0.76, 0.47], offset: [0.185, 0.265] };
  }
  return { scale: [1, 1], offset: [0, 0] };
}

export function appendSuper8Passes(graph, inputName, state, opts = {}) {
  const prefix = opts.prefix ?? 's8';
  const persistPrefix = opts.persistPrefix ?? '';
  const framing = state.super8.framing ?? 'standard';
  const framingMode = framing === 'strip' ? 2 : framing === 'overscan' ? 1 : 0;
  const lite = !!opts.lite;

  const mechanics = new GateMechanics();
  const prev1Name = `@${persistPrefix}${prefix}Prev1`;
  const prev2Name = `@${persistPrefix}${prefix}Prev2`;

  let emulsionOut = inputName;
  let haloOut = null;

  // In Deferred Post-Process recording mode (lite=true), skip heavy halation/grain during live
  // capture to guarantee zero dropped frames; the full pipeline bakes when developing the reel.
  if (!lite) {
    const res = appendEmulsionPasses(graph, inputName, {
      prefix: `${prefix}.stock`,
      getStock: (s) => getSuper8Stock(s.super8.stock),
      getParams: (s) => s.super8,
      allowNegativeView: false,
    });
    emulsionOut = res.output;
    haloOut = res.halo;
  }

  const gateOut = `${prefix}.gate`;
  const gateSize = (ctx, g) => {
    const [w, h] = g.sizeOf(emulsionOut);
    if (framingMode === 2) {
      // Vertical film strip: tall portrait output maintaining crisp center-frame pixel density
      const stripW = Math.max(2, Math.round(w * 0.92));
      const stripH = Math.max(2, Math.round(stripW / super8AspectFor('strip')));
      const maxEdge = ctx.caps?.maxTextureSize ?? 4096;
      const clampScale = Math.min(1, maxEdge / Math.max(stripW, stripH));
      return [Math.round(stripW * clampScale), Math.round(stripH * clampScale)];
    }
    if (framingMode === 1) {
      // Overscan widens canvas slightly for the left sprocket border
      return [Math.max(2, Math.round(h * super8AspectFor('overscan'))), h];
    }
    return [w, h];
  };

  // Gate & mechanical transport pass
  graph.addPass({
    name: `${prefix}.gate`,
    output: gateOut,
    program: 'super8Gate',
    inputs: haloOut ? { u_image: emulsionOut, u_halo: haloOut } : { u_image: emulsionOut },
    size: gateSize,
    format: 'rgba16f',
    uniforms: (ctx, g) => {
      const s8 = ctx.state.super8;
      // Quantize film frame cleanly even when chained with Vidicon ('tube' runs at 60Hz)
      const fps = s8.fps || 18;
      const filmFrame =
        ctx.pipeline?.temporal === 'tube' && ctx.mode === 'live'
          ? Math.floor((ctx.time ?? 0) * fps)
          : (ctx.filmFrame ?? ctx.frame ?? 0);

      const mech = mechanics.evaluate(filmFrame, fps, s8.weave, s8.flicker);

      // Hand-scratched 15-frame countdown leader plays ONLY at cartridge frame 0..14
      let leaderFrame = -1;
      if (ctx.leaderFrame != null && ctx.leaderFrame >= 0 && ctx.leaderFrame < SUPER8.leaderFrames) {
        leaderFrame = ctx.leaderFrame;
      }

      const uniforms = {
        u_framingMode: framingMode,
        u_cornerRadius: SUPER8.cornerRadius,
        u_weaveOffset: mech.offset,
        u_weaveRot: mech.rotation,
        u_flicker: mech.flicker,
        u_dust: lite ? 0 : (s8.dust ?? 1),
        u_filmFrame: filmFrame,
        u_leaderFrame: leaderFrame,
        u_edgeScatter: haloOut ? 1.0 : 0.0,
      };

      // In Vertical Film Strip mode, dynamically bind real previous/center/next frames once primed
      if (framingMode === 2) {
        const hasPrev1 = g.has(prev1Name);
        const hasPrev2 = g.has(prev2Name);
        uniforms.u_prev = hasPrev2 ? prev2Name : hasPrev1 ? prev1Name : emulsionOut;
        uniforms.u_image = hasPrev1 ? prev1Name : emulsionOut;
        uniforms.u_next = emulsionOut;
      } else {
        uniforms.u_prev = emulsionOut;
        uniforms.u_next = emulsionOut;
      }

      return uniforms;
    },
  });

  // Shift persistent film-strip frame history AFTER gate draws (only in Vertical Film Strip mode)
  if (framingMode === 2) {
    graph.addPass({
      name: `${prefix}.shiftPrev2`,
      output: prev2Name,
      program: 'copy',
      inputs: { u_image: emulsionOut },
      size: { of: emulsionOut },
      format: 'rgba16f',
      uniforms: (ctx, g) => ({
        u_image: g.has(prev1Name) ? prev1Name : emulsionOut,
      }),
    });

    graph.addPass({
      name: `${prefix}.shiftPrev1`,
      output: prev1Name,
      program: 'copy',
      inputs: { u_image: emulsionOut },
      size: { of: emulsionOut },
      format: 'rgba16f',
    });
  }

  return {
    output: gateOut,
    aspect: super8AspectFor(framing),
    temporal: 'cine',
    rawAlign: super8RawAlignFor(framing),
  };
}
