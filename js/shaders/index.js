/**
 * AANALOG STUDIO — Shader Registry
 * Registers all shared GLSL chunks and fragment programs into the ProgramLibrary.
 */
import { COMMON_GLSL } from './common.glsl.js';
import { INPUT_FS, AE_METER_FS, TEST_PATTERN_FS } from './input.glsl.js';
import { KAWASE_DOWN_FS, KAWASE_UP_FS, GAUSSIAN_1D_FS } from './blur.glsl.js';
import { FILM_HALATION_EXTRACT_FS, FILM_DEVELOP_FS } from './film.glsl.js';
import { SUPER8_GATE_FS } from './super8.glsl.js';
import { VIDICON_AGC_FS, VIDICON_CHARGE_FS, VIDICON_BURN_FS, VIDICON_OUTPUT_FS } from './vidicon.glsl.js';
import { PRESENT_FS, ENCODE_FS } from './output.glsl.js';

export function registerShaders(library) {
  library.chunk('common', COMMON_GLSL);

  // Layer 1: Input, Metering & Calibration
  library.define('input', INPUT_FS);
  library.define('aeMeter', AE_METER_FS);
  library.define('testPattern', TEST_PATTERN_FS);

  // Layer 1: Multi-scale RGBA16F Blur Pyramid
  library.define('kawaseDown', KAWASE_DOWN_FS);
  library.define('kawaseUp', KAWASE_UP_FS);
  library.define('gaussian1D', GAUSSIAN_1D_FS);

  // Layer 2A: 35mm Photochemical Film (also shared with Super 8 stocks)
  library.define('filmHalationExtract', FILM_HALATION_EXTRACT_FS);
  library.define('filmDevelop', FILM_DEVELOP_FS);

  // Layer 2B: Super 8 Optical Gate, Overscan, Vertical Strip & Leader
  library.define('super8Gate', SUPER8_GATE_FS);

  // Layer 2C: Late-70s / Early-80s Vidicon Vacuum-Tube Physics
  library.define('vidiconAGC', VIDICON_AGC_FS);
  library.define('vidiconCharge', VIDICON_CHARGE_FS);
  library.define('vidiconBurn', VIDICON_BURN_FS);
  library.define('vidiconOutput', VIDICON_OUTPUT_FS);

  // Layer 3: Display Transform, 400% Grain Microscope Loupe & 8-bit Export
  library.define('present', PRESENT_FS);
  library.define('encode', ENCODE_FS);
}
