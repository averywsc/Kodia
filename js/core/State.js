/**
 * AANALOG STUDIO — State schema
 * Single source of truth for every tunable in the instrument. Shaders read these values each
 * frame through pass uniform closures; the develop queue snapshots the relevant subtree into
 * each captured item so re-developing is fully non-destructive.
 */
import { CARTRIDGE, EXPOSURE, formatFootage } from './Presets.js';

export function createInitialState() {
  const isMobile = typeof matchMedia !== 'undefined' && matchMedia('(max-width: 820px), (pointer: coarse)').matches;
  return {
    app: {
      mode: 'capture', // 'capture' | 'lighttable'
      core: 'film', // 'film' | 'super8' | 'vidicon' | 'matrix'
      view: 'positive', // 'positive' | 'negative' (live negative viewfinder)
      powered: false,
      source: 'none', // 'none' | 'pattern' | 'camera' | 'image' | 'video'
      chartMode: 0, // 0 = Nocturnal HDR Cinema Scene, 1 = Studio Calibration Chart
      grid: 'off', // 'off' | 'thirds' | 'golden' | 'cross'
      histogram: false, // live RGB exposure histogram overlay
      compare: false, // live full-frame Raw | Developed split-screen compare
      timer: 0, // self-timer seconds: 0 | 3 | 10
      timerRemaining: 0,
      proMode: false,
      deferred: false, // deferred post-process: lightweight preview while recording, bake at develop
      fastDevelop: false,
      maxPreviewEdge: isMobile ? 1080 : 1440,
      maxDPR: 2,
      haptics: true,
      panel: null, // open control-deck panel id
    },

    loupe: {
      enabled: false,
      x: 0.5, // image uv (GL orientation)
      y: 0.5,
      zoom: 4, // 1…4 (= 400 %)
      radius: 0.18, // fraction of the shorter display edge
      split: 0.5, // wiper position inside the lens (0 = all raw, 1 = all developed)
    },

    camera: {
      active: false,
      status: 'off', // 'off' | 'starting' | 'live' | 'suspended' | 'error'
      error: null,
      facing: 'environment',
      deviceId: null, // only set when the user explicitly picks a device
      activeDeviceId: null,
      label: '',
      mirror: false,
      width: 0,
      height: 0,
      fps: 0,
      audio: false,
      zoom: 1,
      zoomMin: 1,
      zoomMax: 8,
      digitalZoom: 1,
      hasUltraWide: false,
      hasTelephoto: false,
      activeLensRole: 'wide', // 'ultrawide' | 'wide' | 'telephoto'
      lensBaseZoom: 1,
      devices: [], // discovered physical rear/front videoinput devices
      torch: false,
      torchSupported: false,
      focusLock: false,
      exposureLock: false,
      afLockMode: 'none', // 'none' | 'hardware' | 'software'
      aeLockMode: 'none', // 'none' | 'hardware' | 'software'
      focusPoint: { x: 0.5, y: 0.5 }, // sensor coords, top-left origin
      meterPoint: { x: 0.5, y: 0.5 },
      meterSpot: false, // true after explicit tap-to-meter until unlocked/reset
      autoExposure: true, // continuous highlight-protected photographic GPU AE
      ev: 0,
      softwareEV: 0, // portion of EV + BLC + manual offset the input shader must apply
      autoEV: 0, // snapshotted GPU AE offset carried into offline Darkroom develop
      evRange: EXPOSURE.evRange.slice(),
      blc: false,
      blcMode: 'software',
      manual: { enabled: false, iso: null, shutter: null, mode: 'none', ev: 0 },
      isoRange: null,
      shutterRange: null,
      highFps: false,
      maxFps: 30,
      supportsHighFps: false,
      caps: {},
    },

    film: {
      stock: 'liminal640t',
      halation: 1.0,
      grainSize: 1.0,
      grainAmount: 1.0,
      crosstalk: 1.0,
      cast: 1.0, // strength of stock-balance vs scene-illuminant cast
      sceneK: 5600,
      scanExposure: 0,
      scanTemp: 6504,
      scanTint: 0,
      bwFilter: 1.0,
      dateStamp: 'classic', // 'off' | 'classic' ('94 12 15) | 'us' (12 15 '94)
      lightLeak: 0.0, // 0..1.5 procedural hinge light-seal leak in linear exposure
      vignette: 0.35, // 0..1.5 cos^4 optical rangefinder corner falloff
      bloom: 0.25, // 0..1.5 vintage Pro-Mist spherical highlight glow
      chromaFringe: 0.18, // 0..1.5 subtle radial vintage lens lateral CA
      aspect: '3:2', // '3:2' | '1:1' | '4:3' | '2.39:1'
      border: false, // authentic 35mm film rabbet border
      exposuresLeft: 36, // 36-exposure roll counter
    },

    super8: {
      stock: 'reverie100d',
      framing: 'standard',
      fps: 18,
      slowmo: false,
      weave: 1.0,
      flicker: 1.0,
      dust: 1.0,
      halation: 1.0,
      grainSize: 1.0,
      grainAmount: 1.0,
      motorHum: true,
      humLevel: 0.35,
      unlimited: false,
      sceneK: 5600,
      cast: 1.0,
      scanExposure: 0,
      scanTemp: 6504,
      scanTint: 0,
      cartridgeId: null,
    },

    vidicon: {
      aging: 'new',
      wb: 'indoor',
      sceneK: 5000,
      lag: 1.0,
      burn: 1.0,
      agc: true,
      agcSpeed: 1.0,
      sharpness: 1.0,
      chromaLag: 1.0,
      scanlines: 1.0,
      noise: 1.0,
      saturation: 1.0,
      tubeHours: 0,
    },

    matrix: {
      chain: ['vidicon', 'film35'],
      activePatch: 'tube-to-35',
    },

    capture: {
      recording: false,
      kind: null, // 'still' | 'reel' | 'video'
      startedAt: 0,
      elapsed: 0,
      clipFrames: 0,
      busy: false,
    },

    cartridge: {
      id: null,
      stock: null,
      usedFrames: 0,
      capacityFrames: CARTRIDGE.capacityFrames,
      unlimited: false,
      clips: 0,
      leaderPending: true,
      footage: formatFootage(CARTRIDGE.capacityFrames),
    },

    queue: {
      pending: 0,
      developing: null,
      progress: 0,
      order: [],
    },

    library: {
      selected: null,
      filter: 'all',
      redevelop: null, // working params while the Re-Develop deck is open
    },

    telemetry: {
      fps: 0,
      frameMs: 0,
      passes: 0,
      targets: 0,
      gpu: '',
      hdr: true,
      storage: '',
      usage: 0,
      quota: 0,
      tubeTempC: 22,
      tubeWear: 0,
      agcGain: 1,
      warn: null,
    },
  };
}

/** Subtrees mirrored into on-device storage between sessions. */
export const PERSISTED_PATHS = Object.freeze([
  'app.core',
  'app.view',
  'app.grid',
  'app.histogram',
  'app.timer',
  'app.proMode',
  'app.deferred',
  'app.fastDevelop',
  'app.maxPreviewEdge',
  'app.haptics',
  'camera.facing',
  'camera.deviceId',
  'film',
  'super8',
  'vidicon',
  'matrix',
]);

/** The parameter subtree a captured item snapshots for its development. */
export function developParamsFor(state, core = state.app.core) {
  const base = {
    core,
    view: 'positive',
    camera: {
      mirror: state.camera.mirror,
      digitalZoom: state.camera.digitalZoom,
      softwareEV: state.camera.softwareEV,
      autoEV: state.camera.autoEV || 0,
      blc: state.camera.blc,
    },
  };
  switch (core) {
    case 'film':
      return { ...base, film: { ...state.film } };
    case 'super8':
      return { ...base, super8: { ...state.super8 } };
    case 'vidicon':
      return { ...base, vidicon: { ...state.vidicon } };
    case 'matrix':
      return {
        ...base,
        matrix: { ...state.matrix, chain: state.matrix.chain.slice() },
        film: { ...state.film },
        super8: { ...state.super8 },
        vidicon: { ...state.vidicon },
      };
    default:
      return base;
  }
}
