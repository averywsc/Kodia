/**
 * AANALOG STUDIO — Core A: 35mm Tungsten Still & Darkroom Pipeline
 *
 * Calibrated physical film sensitometry & remjet-free halation:
 *   - Illuminant cast uses luminance-normalized subtle photographic split (so 3200K tungsten
 *     stock under 5600K daylight renders cinematic cool-cyan shadows & warm amber highlights
 *     rather than an unbalanced blue-channel wash)
 *   - 5-level Kawase mip-pyramid with 4-octave exponential falloff red-orange scatter
 *   - Additive halation exposure applied BEFORE H&D density formation & negative inversion
 */
import { getFilmStock } from '../core/Presets.js';
import { filmCastMatrix, identity3, lerp3, mat3ToGL, normalizeLuminance, scanMatrix } from '../core/ColorMath.js';

function createScratch() {
  return {
    castMat: new Float32Array(9),
    crosstalkMat: new Float32Array(9),
    scanMat: new Float32Array(9),
    hd0R: new Float32Array(4),
    hd1R: new Float32Array(2),
    hd0G: new Float32Array(4),
    hd1G: new Float32Array(2),
    hd0B: new Float32Array(4),
    hd1B: new Float32Array(2),
    print0: new Float32Array(4),
    print1: new Float32Array(4),
    frameMM: new Float32Array(2),
    spectral: new Float32Array(3),
    bwFilterTint: new Float32Array(3),
    dateA: new Float32Array(4),
    dateB: new Float32Array(2),
    weights: new Array(5).fill(1),
  };
}

function packCurve(c, pushGamma, out0, out1) {
  out0[0] = c.dmin;
  out0[1] = c.dmax;
  out0[2] = c.gamma * pushGamma;
  out0[3] = c.toe;
  out1[0] = c.shoulder;
  out1[1] = c.offset;
}

/**
 * Calibrated lab-scanned tungsten/daylight cast: preserves neutral exposure and gives an
 * authentic Frontier/Arriscan photographic balance (~26% of raw Bradford shift) rather than
 * clipping blue by 2.4x.
 */
function calibratedCast(stock, params) {
  if (stock.bw) return identity3();
  const s = (params.cast ?? 1) * 0.26;
  return normalizeLuminance(filmCastMatrix(stock.balanceK, params.sceneK ?? 5600, s));
}

export function appendEmulsionPasses(
  graph,
  inputName,
  {
    prefix = 'film',
    getStock,
    getParams,
    allowNegativeView = true,
    is35mm = false,
    keepHalo = false,
  }
) {
  const scratch = createScratch();
  const extractOut = `${prefix}.haloExtract`;
  const haloOut = `${prefix}.halo`;
  const devOut = `${prefix}.develop`;

  const halationEnabled = (ctx) => {
    const stock = getStock(ctx.state);
    const p = getParams(ctx.state);
    return (stock.halation?.strength ?? 0) * (p.halation ?? 1) > 1e-3 || (is35mm && (p.bloom ?? 0) > 1e-3);
  };

  graph.addPass({
    name: `${prefix}.haloExtract`,
    output: extractOut,
    program: 'filmHalationExtract',
    inputs: { u_image: inputName },
    size: { of: inputName, scale: 0.5 },
    format: 'rgba16f',
    enabled: halationEnabled,
    uniforms: (ctx) => {
      const stock = getStock(ctx.state);
      const p = getParams(ctx.state);
      mat3ToGL(calibratedCast(stock, p), scratch.castMat);
      const pushGain = Math.pow(2, (stock.push ?? 0) * 0.28);
      const spec = stock.spectral ?? [0.28, 0.54, 0.18];
      const filt = stock.filter ?? [1, 1, 1];
      scratch.spectral[0] = spec[0];
      scratch.spectral[1] = spec[1];
      scratch.spectral[2] = spec[2];
      scratch.bwFilterTint[0] = filt[0];
      scratch.bwFilterTint[1] = filt[1];
      scratch.bwFilterTint[2] = filt[2];
      return {
        u_castMat: scratch.castMat,
        u_pushGain: pushGain,
        u_threshold: stock.halation.threshold,
        u_halationTint: stock.halation.tint,
        u_bw: stock.bw ? 1 : 0,
        u_spectral: scratch.spectral,
        u_bwFilterTint: scratch.bwFilterTint,
        u_bwFilter: p.bwFilter ?? 1,
      };
    },
  });

  graph.addPyramid({
    name: `${prefix}.pyramid`,
    input: extractOut,
    output: haloOut,
    levels: 5,
    format: 'rgba16f',
    enabled: halationEnabled,
    radius: (ctx, level) => {
      const stock = getStock(ctx.state);
      return (stock.halation?.radius ?? 1.0) * (1.1 + level * 0.26);
    },
    weights: (ctx, n) => {
      const stock = getStock(ctx.state);
      const f = stock.halation?.falloff ?? 0.62;
      // Tight glowing fiery inner core + 4 broad exponential falloff octaves
      scratch.weights[0] = 0.55;
      let acc = 1.0;
      for (let i = 1; i < n; i++) {
        scratch.weights[i] = acc;
        acc *= f;
      }
      return scratch.weights;
    },
  });

  graph.addPass({
    name: `${prefix}.develop`,
    output: devOut,
    program: 'filmDevelop',
    inputs: { u_image: inputName, u_halo: haloOut },
    size: { of: inputName },
    format: 'rgba16f',
    uniforms: (ctx, g) => {
      const stock = getStock(ctx.state);
      const p = getParams(ctx.state);
      mat3ToGL(calibratedCast(stock, p), scratch.castMat);

      const xtalkAmt = stock.bw ? 0 : (p.crosstalk ?? 1);
      mat3ToGL(lerp3(identity3(), stock.crosstalk, Math.max(0, Math.min(2, xtalkAmt))), scratch.crosstalkMat);
      mat3ToGL(normalizeLuminance(scanMatrix(p.scanTemp ?? 6504, p.scanTint ?? 0)), scratch.scanMat);

      const pg = stock.pushGamma ?? 1.0;
      packCurve(stock.curves.r, pg, scratch.hd0R, scratch.hd1R);
      packCurve(stock.curves.g, pg, scratch.hd0G, scratch.hd1G);
      packCurve(stock.curves.b, pg, scratch.hd0B, scratch.hd1B);

      // Calibrate print gamma for photographic latitude (deep velvety blacks without crushing shadows)
      const pr = stock.print ?? { dmin: 0.05, dmax: 2.95, gamma: 2.55, toe: 0.32, shoulder: 0.24, lights: [0, 0, 0], saturation: 1 };
      scratch.print0[0] = pr.dmin;
      scratch.print0[1] = pr.dmax;
      scratch.print0[2] = pr.gamma * 0.78;
      scratch.print0[3] = pr.toe * 1.15;
      scratch.print1[0] = pr.shoulder * 1.25;
      scratch.print1[1] = pr.saturation ?? 1.0;
      scratch.print1[2] = p.scanExposure ?? 0;
      scratch.print1[3] = 0;

      const [inW, inH] = g.sizeOf(inputName);
      if (is35mm && inH > inW) {
        scratch.frameMM[0] = stock.frameMM[1];
        scratch.frameMM[1] = stock.frameMM[0];
      } else {
        scratch.frameMM[0] = stock.frameMM[0];
        scratch.frameMM[1] = stock.frameMM[1];
      }

      const spec = stock.spectral ?? [0.28, 0.54, 0.18];
      const filt = stock.filter ?? [1, 1, 1];
      scratch.spectral[0] = spec[0];
      scratch.spectral[1] = spec[1];
      scratch.spectral[2] = spec[2];
      scratch.bwFilterTint[0] = filt[0];
      scratch.bwFilterTint[1] = filt[1];
      scratch.bwFilterTint[2] = filt[2];

      const negView = (allowNegativeView || ctx.allowNegativeView) && ctx.state.app.view === 'negative';
      const developPhase = ctx.developPhase != null ? ctx.developPhase : -1;
      const grainSeed =
        ctx.grainSeed != null
          ? ctx.grainSeed
          : ctx.source?.kind === 'image' && ctx.mode === 'live'
            ? 17.0
            : (ctx.filmFrame ?? ctx.frame ?? 0) + 1.0;

      // Pack quartz Data Back digits from current date (or captured item timestamp during develop)
      const now = new Date(ctx.stampDate ?? Date.now());
      const yy = now.getFullYear() % 100;
      const mm = now.getMonth() + 1;
      const dd = now.getDate();
      scratch.dateA[0] = Math.floor(yy / 10);
      scratch.dateA[1] = yy % 10;
      scratch.dateA[2] = Math.floor(mm / 10);
      scratch.dateA[3] = mm % 10;
      scratch.dateB[0] = Math.floor(dd / 10);
      scratch.dateB[1] = dd % 10;
      const dateMode = is35mm
        ? (p.dateStamp === 'classic' ? 1 : p.dateStamp === 'us' ? 2 : 0)
        : 0;

      return {
        u_process: stock.process === 'reversal' ? 1 : 0,
        u_bw: stock.bw ? 1 : 0,
        u_negativeView: negView ? 1 : 0,
        u_developPhase: developPhase,
        u_castMat: scratch.castMat,
        u_crosstalkMat: scratch.crosstalkMat,
        u_scanMat: scratch.scanMat,
        u_pushGain: Math.pow(2, (stock.push ?? 0) * 0.28),
        u_interimage: stock.interimage ?? 0,
        u_hd0R: scratch.hd0R,
        u_hd1R: scratch.hd1R,
        u_hd0G: scratch.hd0G,
        u_hd1G: scratch.hd1G,
        u_hd0B: scratch.hd0B,
        u_hd1B: scratch.hd1B,
        u_dyeToe: stock.dyeImpurity.toe,
        u_dyeShoulder: stock.dyeImpurity.shoulder,
        u_print0: scratch.print0,
        u_print1: scratch.print1,
        u_printerLights: pr.lights ?? [0, 0, 0],
        u_mask: stock.mask ?? [0.95, 0.58, 0.36],
        u_spectral: scratch.spectral,
        u_bwFilterTint: scratch.bwFilterTint,
        u_bwFilter: p.bwFilter ?? 1,
        u_halationStrength: (stock.halation?.strength ?? 0) * (p.halation ?? 1) * 1.95,
        u_frameMM: scratch.frameMM,
        u_grainMicrons: stock.grain.microns,
        u_grainSize: p.grainSize ?? 1,
        u_grainAmount: stock.grain.amount * (p.grainAmount ?? 1) * 0.72,
        u_grainClump: stock.grain.clump,
        u_grainChroma: stock.grain.chroma,
        u_grainSeed: grainSeed,
        u_vignette: is35mm ? (p.vignette ?? 0.35) : 0,
        u_bloom: is35mm ? (p.bloom ?? 0.25) : 0,
        u_chromaFringe: is35mm ? (p.chromaFringe ?? 0.18) : 0,
        u_lightLeak: is35mm ? (p.lightLeak ?? 0) : 0,
        u_filmBorder: is35mm && p.border ? 1 : 0,
        u_dateMode: dateMode,
        u_dateA: scratch.dateA,
        u_dateB: scratch.dateB,
      };
    },
  });

  if (keepHalo) graph.keep(haloOut);
  return { output: devOut, halo: haloOut };
}

export function appendFilmPasses(graph, inputName, state, opts = {}) {
  const prefix = opts.prefix ?? 'film35';
  const { output } = appendEmulsionPasses(graph, inputName, {
    prefix,
    getStock: (s) => getFilmStock(s.film.stock),
    getParams: (s) => s.film,
    allowNegativeView: opts.mode !== 'develop',
    is35mm: true,
  });
  return {
    output,
    aspect: 3 / 2,
    temporal: 'still',
    rawAlign: { scale: [1, 1], offset: [0, 0] },
  };
}
