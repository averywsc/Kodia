/**
 * AANALOG STUDIO — Core C: Late-70s / Early-80s Vidicon Vacuum-Tube Pipeline
 *
 * Implements the full photoconductive tube & NTSC analog electronics chain:
 *   1. @vtAGC    (1x1 RGBA16F ping-pong): Asymmetric analog RC Auto-Gain Control pumping
 *   2. @vtCharge (full-res RGBA16F ping-pong): Non-linear photoconductive target persistence
 *      C_t = max(I_t, C_{t-1} * exp(-dt / tau(L))) generating authentic comet tails
 *   3. @vtBurn   (half-res RGBA16F ping-pong): Overload purple damage streaks (0.88, 0.08, 0.96)
 *      advecting along vertical/diagonal scan axis and decaying over 4-8 seconds
 *   4. vtOutput  (full-res RGBA16F): Horizontal luminance bandwidth roll-off, aperture peaking,
 *      chroma phase lag, 483-line scanlines, cathode noise & 3200K/5600K white-balance switch
 */
import { VIDICON, VIDICON_WB, getTube } from '../core/Presets.js';
import { filmCastMatrix, mat3ToGL, normalizeLuminance } from '../core/ColorMath.js';
import { evaluateTubeThermal } from './Mechanics.js';

export function appendVidiconPasses(graph, inputName, state, opts = {}) {
  const prefix = opts.prefix ?? 'vt';
  const persistPrefix = opts.persistPrefix ?? '';
  const agcBuf = `@${persistPrefix}${prefix}AGC`;
  const chargeBuf = `@${persistPrefix}${prefix}Charge`;
  const burnBuf = `@${persistPrefix}${prefix}Burn`;
  const outName = `${prefix}.output`;

  const wbMat = new Float32Array(9);
  const burnColor = new Float32Array(VIDICON.burnColor);

  // Pass 1: 1x1 analog RC Auto-Gain Control meter
  graph.addPass({
    name: `${prefix}.agc`,
    output: agcBuf,
    program: 'vidiconAGC',
    inputs: { u_image: inputName, u_prev: agcBuf },
    size: [1, 1],
    format: 'rgba16f',
    filter: 'nearest',
    uniforms: (ctx) => ({
      u_agcEnabled: ctx.state.vidicon.agc ? 1 : 0,
      u_agcSpeed: ctx.state.vidicon.agcSpeed ?? 1,
    }),
  });

  // Pass 2: Persistent RGBA16F photoconductive target charge accumulation
  graph.addPass({
    name: `${prefix}.charge`,
    output: chargeBuf,
    program: 'vidiconCharge',
    inputs: { u_image: inputName, u_prev: chargeBuf, u_agc: agcBuf },
    size: { of: inputName },
    format: 'rgba16f',
    uniforms: (ctx) => {
      const vt = ctx.state.vidicon;
      const tube = getTube(vt.aging);
      const wb = VIDICON_WB[vt.wb] ?? VIDICON_WB.indoor;
      // Calibrated broadcast tube 3200K/5600K white-balance switch (luminance-normalized)
      mat3ToGL(normalizeLuminance(filmCastMatrix(wb.kelvin, vt.sceneK ?? 5000, 0.34)), wbMat);

      return {
        u_wbMat: wbMat,
        u_agcEnabled: vt.agc ? 1 : 0,
        u_tauDark: tube.tauDark,
        u_tauHighlight: tube.tauHighlight,
        u_lagKnee: tube.lagKnee,
        u_lagGamma: tube.lagGamma,
        u_lagScale: vt.lag ?? 1,
        u_prism: tube.prism,
      };
    },
  });

  // Pass 3: Persistent magenta-purple cathode burn-in & directional charge bleed (half res)
  graph.addPass({
    name: `${prefix}.burn`,
    output: burnBuf,
    program: 'vidiconBurn',
    inputs: { u_image: inputName, u_prev: burnBuf, u_agc: agcBuf },
    size: { of: inputName, scale: 0.5 },
    format: 'rgba16f',
    uniforms: (ctx) => {
      const vt = ctx.state.vidicon;
      const tube = getTube(vt.aging);
      return {
        u_agcEnabled: vt.agc ? 1 : 0,
        u_burnThreshold: tube.burnThreshold,
        u_burnGain: tube.burnGain,
        u_burnDecay: tube.burnDecay,
        u_burnAngle: tube.burnAngle,
        u_burnScale: vt.burn ?? 1,
      };
    },
  });

  // Pass 4: Analog NTSC tube readout (horizontal bandwidth, chroma phase lag, scanlines, noise)
  graph.addPass({
    name: `${prefix}.output`,
    output: outName,
    program: 'vidiconOutput',
    inputs: { u_charge: chargeBuf, u_burn: burnBuf },
    size: { of: inputName },
    format: 'rgba16f',
    uniforms: (ctx) => {
      const vt = ctx.state.vidicon;
      const tube = getTube(vt.aging);
      const thermal = evaluateTubeThermal(ctx.time ?? 0, vt.aging, vt.tubeHours ?? 0);
      return {
        u_gamma: tube.gamma,
        u_blackLevel: tube.blackLevel,
        u_trailGain: tube.trailGain,
        u_prism: tube.prism,
        u_burnColor: burnColor,
        u_bandwidthMHz: tube.bandwidthMHz,
        u_chromaBandwidthMHz: tube.chromaBandwidthMHz,
        u_chromaLagPx: tube.chromaLagPx * (vt.chromaLag ?? 1),
        u_sharpness: tube.sharpness * (vt.sharpness ?? 1),
        u_saturation: tube.saturation * (vt.saturation ?? 1),
        u_scanlines: vt.scanlines ?? 1,
        u_noise: tube.noise * (vt.noise ?? 1),
        u_warmup: ctx.mode === 'develop' ? 1.0 : thermal.warmup,
      };
    },
  });

  return {
    output: outName,
    aspect: 4 / 3,
    temporal: 'tube',
    chargeBuffer: chargeBuf,
    burnBuffer: burnBuf,
    agcBuffer: agcBuf,
    rawAlign: { scale: [1, 1], offset: [0, 0] },
  };
}
