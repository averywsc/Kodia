/**
 * AANALOG STUDIO — Calm, Intuitive Right Inspector Panel (#control-deck)
 *
 * Plain, human-friendly tabs (Look · Tune · Camera / Cartridge / Patch) with generous spacing,
 * clean emulsion swatch cards, effortless sliders, and zero visual noise.
 */
import {
  FILM_STOCKS,
  MATRIX_MAX_MODULES,
  MATRIX_MODULES,
  MATRIX_PATCHES,
  SUPER8_FRAMING,
  SUPER8_STOCKS,
  VIDICON_TUBES,
  VIDICON_WB,
} from '../core/Presets.js';
import { createInitialState, developParamsFor } from '../core/State.js';
import { uid } from '../core/Storage.js';
import { clear, formatBytes, formatEV, h } from './dom.js';
import { createDetentSlider, createSection, createSegmentedBank, createToggleSwitch } from './Controls.js';

const DEFAULTS = createInitialState();

const FRIENDLY_NAMES = {
  liminal640t: 'Liminal 640T',
  impossible640t: 'Impossible 640T +1',
  technoirbw: 'Technoir B&W',
  portra400: 'Portrait 400',
  gold200: 'Sunlit Gold 200',
  velvia50: 'Velvet Chrome 50',
  aerochrome: 'Aerochrome IR',
  reverie100d: 'Reverie 100D',
  halide200t: 'Halide 200T',
  triax7266: 'Triax 7266 B&W',
  koda40: 'Kodachrome 40',
  new: 'Brand New Tube',
  aged: 'Aged / Worn Tube',
  anime: 'Anime / Vivid Tube',
  vidicon: 'Vidicon Tube',
  super8: 'Super 8 Gate',
  film35: '35mm Film',
};

const PATCH_NAMES = {
  'tube-to-35': 'Vidicon → 35mm Film',
  'tube-to-s8': 'Vidicon → Super 8',
  's8-telecine': 'Super 8 → Vidicon',
  's8-blowup': 'Super 8 → 35mm Blow-up',
  'full-chain': 'Vidicon → Super 8 → 35mm',
};

const STRIP_COLORS = {
  liminal640t: 'linear-gradient(180deg, #e5a64b 0%, #5cb9c7 100%)',
  impossible640t: 'linear-gradient(180deg, #e5483f 0%, #e59942 100%)',
  technoirbw: 'linear-gradient(180deg, #ece8df 0%, #5e646e 100%)',
  portra400: 'linear-gradient(180deg, #f0c29e 0%, #d4946a 100%)',
  gold200: 'linear-gradient(180deg, #f2c249 0%, #d67e28 100%)',
  velvia50: 'linear-gradient(180deg, #4eb87d 0%, #c94e88 100%)',
  aerochrome: 'linear-gradient(180deg, #e0366c 0%, #3d6fd6 100%)',
  reverie100d: 'linear-gradient(180deg, #ecc052 0%, #d47a2a 100%)',
  halide200t: 'linear-gradient(180deg, #6ec4d2 0%, #376d80 100%)',
  triax7266: 'linear-gradient(180deg, #dedad2 0%, #494e57 100%)',
  koda40: 'linear-gradient(180deg, #e04c38 0%, #e8b848 100%)',
  new: 'linear-gradient(180deg, #78c984 0%, #3b7d4c 100%)',
  aged: 'linear-gradient(180deg, #cf56dc 0%, #e5a64b 100%)',
  anime: 'linear-gradient(180deg, #6ec4d2 0%, #e56bb4 55%, #ecc052 100%)',
};

function createSpoolSVG(ratioRemaining) {
  const rSupply = 6.5 + ratioRemaining * 10.5;
  const rTakeup = 6.5 + (1 - ratioRemaining) * 10.5;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 240 50');
  svg.setAttribute('class', 'spool-svg');
  svg.innerHTML = `
    <line x1="42" y1="8" x2="198" y2="8" stroke="rgba(255,255,255,0.16)" stroke-width="1.5" stroke-dasharray="3 3"/>
    <circle cx="42" cy="26" r="18" fill="#141518" stroke="rgba(255,255,255,0.12)" stroke-width="1.5"/>
    <circle cx="42" cy="26" r="${rSupply.toFixed(1)}" fill="rgba(229,166,75,0.22)" stroke="#e5a64b" stroke-width="1.5"/>
    <circle cx="42" cy="26" r="3.8" fill="#21242a" stroke="rgba(255,255,255,0.35)" stroke-width="1"/>
    <circle cx="198" cy="26" r="18" fill="#141518" stroke="rgba(255,255,255,0.12)" stroke-width="1.5"/>
    <circle cx="198" cy="26" r="${rTakeup.toFixed(1)}" fill="rgba(120,201,132,0.2)" stroke="#78c984" stroke-width="1.5"/>
    <circle cx="198" cy="26" r="3.8" fill="#21242a" stroke="rgba(255,255,255,0.35)" stroke-width="1"/>
    <text x="120" y="24" text-anchor="middle" fill="#a4a9b3" font-family="sans-serif" font-size="10" font-weight="600">Super 8</text>
    <text x="120" y="37" text-anchor="middle" fill="#e5a64b" font-family="monospace" font-size="9.5">50ft roll</text>
  `;
  return svg;
}

export function mountControlDeck(studio, container, { onClose = null } = {}) {
  const { store, audio, camera, cartridges, pool } = studio;

  let activeTab = 'look';
  let unsubs = [];

  const mobileTitle = h('span', { class: 'deck-mobile-title' }, '35mm Film');
  const mobileCloseBtn = h(
    'button',
    {
      type: 'button',
      class: 'deck-mobile-close',
      onClick: () => {
        audio.playSwitchDetent(0.9);
        onClose?.();
      },
    },
    'Done'
  );
  const mobileHead = h('div', { class: 'deck-mobile-head' }, mobileTitle, mobileCloseBtn);

  const tabsBar = h('div', { class: 'fw-tabs', role: 'tablist' });
  const body = h('div', { class: 'deck-body' });

  container.append(mobileHead, h('div', { class: 'deck-tabs-wrap' }, tabsBar), body);

  function cleanupSubs() {
    unsubs.forEach((off) => off());
    unsubs = [];
  }

  function bindSlider(path, spec) {
    const defVal = spec.defaultValue ?? path.split('.').reduce((o, k) => o?.[k], DEFAULTS);
    const widget = createDetentSlider({
      ...spec,
      defaultValue: defVal,
      value: store.get(path),
      audio,
      onChange: (v) => {
        if (spec.onSet) spec.onSet(v);
        else store.set(path, v);
      },
    });
    unsubs.push(store.subscribe(path, (v) => widget.setValue(v)));
    return widget.el;
  }

  function bindToggle(path, spec) {
    const widget = createToggleSwitch({
      ...spec,
      checked: spec.checked ?? !!store.get(path),
      audio,
      onChange: (v) => {
        if (spec.onSet) spec.onSet(v);
        else store.set(path, v);
      },
    });
    if (!spec.manualSub) unsubs.push(store.subscribe(path, (v) => widget.setChecked(v)));
    return widget;
  }

  function makeCard({ id, name, spec, desc, active, onClick }) {
    return h(
      'button',
      {
        type: 'button',
        class: `dx-card${active ? ' is-active' : ''}`,
        style: { '--strip-color': STRIP_COLORS[id] || 'var(--accent)' },
        onClick,
      },
      h('span', { class: 'dx-card__swatch' }),
      h(
        'div',
        { class: 'dx-card__body' },
        h('div', { class: 'dx-card__top' }, h('span', { class: 'dx-card__name' }, name), spec ? h('span', { class: 'dx-card__spec' }, spec) : null),
        desc ? h('span', { class: 'dx-card__desc' }, desc) : null
      )
    );
  }

  // ───────────────────────────── Core Builders ─────────────────────────────

  function buildFilmStockSection() {
    const cur = store.get('film.stock');
    const cards = new Map();
    const list = h(
      'div',
      { class: 'dx-list' },
      ...Object.values(FILM_STOCKS).map((st) => {
        const card = makeCard({
          id: st.id,
          name: FRIENDLY_NAMES[st.id] || st.name,
          spec: `ISO ${st.iso}`,
          desc: st.description,
          active: st.id === cur,
          onClick: () => {
            audio.playSwitchDetent(1.05);
            store.set('film.stock', st.id);
          },
        });
        cards.set(st.id, card);
        return card;
      })
    );
    unsubs.push(
      store.subscribe('film.stock', (id) => {
        for (const [k, c] of cards) c.classList.toggle('is-active', k === id);
      })
    );
    return createSection('Film Stock', null, [list]);
  }

  function buildFilmViewToggle() {
    const w = bindToggle('app.view', {
      label: 'Negative Viewfinder',
      sub: 'Preview the backlit orange-mask film negative live',
      variant: 'cyan',
      checked: store.get('app.view') === 'negative',
      manualSub: true,
      onSet: (on) => store.set('app.view', on ? 'negative' : 'positive'),
    });
    unsubs.push(store.subscribe('app.view', (v) => w.setChecked(v === 'negative')));

    const aspectBank = createSegmentedBank({
      options: [
        { value: '3:2', label: '3:2' },
        { value: '1:1', label: '1:1' },
        { value: '4:3', label: '4:3' },
        { value: '2.39:1', label: '2.39' },
      ],
      value: store.get('film.aspect') || '3:2',
      audio,
      onChange: (v) => store.set('film.aspect', v),
    });
    unsubs.push(store.subscribe('film.aspect', (v) => aspectBank.setValue(v)));

    const dateBank = createSegmentedBank({
      options: [
        { value: 'off', label: 'No Date' },
        { value: 'classic', label: "'YY MM DD" },
        { value: 'us', label: "MM DD 'YY" },
      ],
      value: store.get('film.dateStamp') || 'off',
      audio,
      onChange: (v) => store.set('film.dateStamp', v),
    });
    unsubs.push(store.subscribe('film.dateStamp', (v) => dateBank.setValue(v)));

    return createSection('Camera Back & Format', null, [
      aspectBank.el,
      dateBank.el,
      bindToggle('film.border', {
        label: '35mm Film Frame Border',
        sub: 'Subtle organic negative rabbet border',
      }).el,
      w.el,
    ]);
  }

  function buildFilmTuneSections() {
    return [
      createSection('Halation, Grain & Lens', null, [
        bindSlider('film.halation', { label: 'Halation', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.bloom', { label: 'Pro-Mist Bloom', min: 0, max: 1.5, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.grainAmount', { label: 'Grain Amount', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.grainSize', { label: 'Grain Size', min: 0.5, max: 2.2, step: 0.05, format: (v) => `${v.toFixed(2)}×` }),
        bindSlider('film.vignette', { label: 'Lens Vignette', min: 0, max: 1.5, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.chromaFringe', { label: 'Chromatic Fringe', min: 0, max: 1.5, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.lightLeak', { label: 'Light Leak', min: 0, max: 1.5, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.crosstalk', { label: 'Color Crosstalk', min: 0, max: 1.8, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.bwFilter', { label: 'B&W Red Filter', min: 0, max: 1.5, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
      ]),
      createSection('Color & Lab Scan', null, [
        bindSlider('film.scanExposure', { label: 'Scan Exposure', min: -2, max: 2, step: 0.1, format: (v) => `${formatEV(v)} EV` }),
        bindSlider('film.scanTemp', { label: 'Temperature', min: 3200, max: 9500, step: 100, format: (v) => `${Math.round(v / 100) * 100}K` }),
        bindSlider('film.scanTint', { label: 'Tint', min: -60, max: 60, step: 2, format: (v) => `${v > 0 ? '+' : ''}${Math.round(v)}` }),
        bindSlider('film.cast', { label: 'Tungsten Cast', min: 0, max: 1.8, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('film.sceneK', { label: 'Scene Light', min: 2400, max: 8000, step: 100, format: (v) => `${Math.round(v)}K` }),
      ]),
    ];
  }

  function buildSuper8LookSections() {
    const curStock = store.get('super8.stock');
    const cards = new Map();
    const list = h(
      'div',
      { class: 'dx-list' },
      ...Object.values(SUPER8_STOCKS).map((st) => {
        const card = makeCard({
          id: st.id,
          name: FRIENDLY_NAMES[st.id] || st.name,
          spec: `ISO ${st.iso}`,
          desc: st.description,
          active: st.id === curStock,
          onClick: () => {
            audio.playSwitchDetent(1.05);
            store.set('super8.stock', st.id);
          },
        });
        cards.set(st.id, card);
        return card;
      })
    );
    unsubs.push(
      store.subscribe('super8.stock', (id) => {
        for (const [k, c] of cards) c.classList.toggle('is-active', k === id);
      })
    );

    const framingBank = createSegmentedBank({
      options: Object.values(SUPER8_FRAMING).map((f) => ({
        value: f.id,
        label: f.id === 'standard' ? '4:3 Gate' : f.id === 'overscan' ? 'Overscan' : 'Film Strip',
      })),
      value: store.get('super8.framing'),
      audio,
      onChange: (v) => store.set('super8.framing', v),
    });
    unsubs.push(store.subscribe('super8.framing', (v) => framingBank.setValue(v)));

    return [
      createSection('Super 8 Film Stock', null, [list]),
      createSection('Gate Framing', null, [framingBank.el]),
    ];
  }

  function buildSuper8GateSections() {
    const fpsBank = createSegmentedBank({
      options: [
        { value: 16, label: '16 fps' },
        { value: 18, label: '18 fps' },
      ],
      value: store.get('super8.fps'),
      audio,
      onChange: (v) => store.set('super8.fps', v),
    });
    unsubs.push(store.subscribe('super8.fps', (v) => fpsBank.setValue(v)));

    return [
      createSection('Speed & Audio', null, [
        fpsBank.el,
        bindToggle('super8.slowmo', {
          label: '0.25× Slow Motion',
          sub: 'Conforms to 18 fps with quarter-speed audio',
        }).el,
        bindToggle('super8.motorHum', {
          label: 'Motor Hum',
          sub: 'Subtle spring-wound Super 8 transport sound',
        }).el,
        bindSlider('super8.humLevel', { label: 'Hum Volume', min: 0, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
      ]),
      createSection('Gate & Emulsion', null, [
        bindSlider('super8.weave', { label: 'Gate Weave', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('super8.flicker', { label: 'Shutter Flicker', min: 0, max: 2, step: 0.05, format: (v) => `${(v * 1.5).toFixed(1)}%` }),
        bindSlider('super8.dust', { label: 'Dust & Scratches', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('super8.halation', { label: 'Gate Halation', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('super8.grainAmount', { label: 'Grain Amount', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
      ]),
    ];
  }

  function buildSuper8CartridgeSection() {
    const spoolHost = h('div', { class: 'spool-deck' });
    const barFill = h('div', { class: 'cartridge-meter__bar', style: { width: '100%' } });
    const leftStat = h('span', null, '02:30 left');
    const rightStat = h('span', null, '0 clips');
    const bay = h('div', { class: 'cartridge-bay' }, spoolHost, h('div', { class: 'cartridge-meter' }, barFill), h('div', { class: 'cartridge-stats' }, leftStat, rightStat));

    const updateBay = () => {
      const c = store.get('cartridge');
      const rem = Math.max(0, c.capacityFrames - c.usedFrames);
      const ratio = c.unlimited ? 1 : rem / Math.max(1, c.capacityFrames);
      clear(spoolHost);
      spoolHost.appendChild(createSpoolSVG(ratio));
      barFill.style.width = `${(ratio * 100).toFixed(1)}%`;
      leftStat.textContent = c.unlimited ? `Unlimited · ${c.usedFrames}f` : `${c.footage} left`;
      rightStat.textContent = `${c.clips} clip${c.clips === 1 ? '' : 's'}${c.leaderPending ? ' · Leader' : ''}`;
    };
    unsubs.push(store.subscribe('cartridge', updateBay));
    updateBay();

    return [
      createSection('Loaded Cartridge', '2m 30s', [
        bay,
        h(
          'div',
          { class: 'action-row' },
          h('button', { type: 'button', class: 'fw-btn fw-btn--primary', onClick: () => cartridges.ejectAndDevelop() }, 'Develop Roll'),
          h(
            'button',
            {
              type: 'button',
              class: 'fw-btn',
              onClick: () => studio.capture.previewLeader(),
            },
            'Test Leader'
          )
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'fw-btn fw-btn--danger',
            onClick: () => {
              if (confirm('Discard recorded clips on this cartridge and load a fresh roll?')) cartridges.discardAndReload();
            },
          },
          'Discard & Load Fresh Roll'
        ),
        bindToggle('super8.unlimited', { label: 'Unlimited Cartridge', sub: 'Remove the 2m 30s finite roll counter', variant: 'green' }).el,
        bindToggle('app.deferred', { label: 'Deferred Processing', sub: 'Record clean frames first, bake look when developing', variant: 'cyan' }).el,
      ]),
    ];
  }

  function buildVidiconLookSections() {
    const curAging = store.get('vidicon.aging');
    const cards = new Map();
    const descs = {
      new: 'Crisp 1982 broadcast tube with tight trails and clean resolution.',
      aged: 'Heavy glowing comet trails, sensitive purple burn streaks, softer horizontal detail.',
      anime: 'Vivid color saturation with exaggerated prism specular trails.',
    };
    const list = h(
      'div',
      { class: 'dx-list' },
      ...Object.values(VIDICON_TUBES).map((t) => {
        const card = makeCard({
          id: t.id,
          name: FRIENDLY_NAMES[t.id] || t.label,
          spec: `${t.year}`,
          desc: descs[t.id] || '',
          active: t.id === curAging,
          onClick: () => {
            audio.playSwitchDetent(1.05);
            store.set('vidicon.aging', t.id);
          },
        });
        cards.set(t.id, card);
        return card;
      })
    );
    unsubs.push(
      store.subscribe('vidicon.aging', (id) => {
        for (const [k, c] of cards) c.classList.toggle('is-active', k === id);
      })
    );

    const wbBank = createSegmentedBank({
      options: Object.values(VIDICON_WB).map((w) => ({
        value: w.id,
        label: w.id === 'indoor' ? 'Indoor 3200K' : 'Outdoor 5600K',
      })),
      value: store.get('vidicon.wb'),
      audio,
      onChange: (v) => store.set('vidicon.wb', v),
    });
    unsubs.push(store.subscribe('vidicon.wb', (v) => wbBank.setValue(v)));

    return [
      createSection('Tube Condition', null, [list]),
      createSection('White Balance', null, [
        wbBank.el,
        bindSlider('vidicon.sceneK', { label: 'Ambient Light', min: 2600, max: 7500, step: 100, format: (v) => `${Math.round(v)}K` }),
        h(
          'button',
          {
            type: 'button',
            class: 'fw-btn',
            style: { marginTop: '4px' },
            onClick: () => {
              audio.playCartridgeLatch();
              for (const key of Array.from(pool.persist.keys())) {
                if (key.includes('Charge') || key.includes('Burn') || key.includes('AGC')) pool.resetPersistent(key);
              }
              studio.toast('Tube target cleared', 'info');
            },
          },
          'Clear Burn & Trails'
        ),
      ]),
    ];
  }

  function buildVidiconTuneSections() {
    return [
      createSection('Tube Persistence & Burn', null, [
        bindSlider('vidicon.lag', { label: 'Comet Trails', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('vidicon.burn', { label: 'Purple Burn-In', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindToggle('vidicon.agc', { label: 'Auto-Gain Control (AGC)', sub: 'Vintage exposure pumping on bright transitions', variant: 'cyan' }).el,
        bindSlider('vidicon.agcSpeed', { label: 'AGC Speed', min: 0.25, max: 2.5, step: 0.05, format: (v) => `${v.toFixed(2)}×` }),
      ]),
      createSection('Analog Video Signal', null, [
        bindSlider('vidicon.chromaLag', { label: 'Chroma Lag', min: 0, max: 2.5, step: 0.05, format: (v) => `${v.toFixed(2)}×` }),
        bindSlider('vidicon.saturation', { label: 'Color Saturation', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('vidicon.sharpness', { label: 'Sharpness', min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('vidicon.scanlines', { label: 'Scanlines', min: 0, max: 1.8, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
        bindSlider('vidicon.noise', { label: 'Tube Noise', min: 0, max: 2.5, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
      ]),
    ];
  }

  function buildMatrixPatchSection() {
    const chainBox = h('div', { class: 'matrix-chain' });
    const renderChain = () => {
      clear(chainBox);
      const chain = store.get('matrix.chain') || [];
      chain.forEach((modId, i) => {
        const mod = MATRIX_MODULES[modId];
        if (!mod) return;
        chainBox.appendChild(
          h(
            'div',
            { class: 'matrix-node' },
            h('span', { class: 'matrix-node__idx' }, `${i + 1}`),
            h('span', { class: 'matrix-node__name' }, FRIENDLY_NAMES[modId] || mod.label),
            h(
              'div',
              { class: 'matrix-node__ops' },
              h(
                'button',
                {
                  type: 'button',
                  disabled: i === 0,
                  onClick: () => {
                    audio.playSwitchDetent(1.05);
                    const next = chain.slice();
                    [next[i - 1], next[i]] = [next[i], next[i - 1]];
                    store.merge('matrix', { chain: next, activePatch: 'custom' });
                  },
                },
                '↑'
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: i === chain.length - 1,
                  onClick: () => {
                    audio.playSwitchDetent(0.95);
                    const next = chain.slice();
                    [next[i + 1], next[i]] = [next[i], next[i + 1]];
                    store.merge('matrix', { chain: next, activePatch: 'custom' });
                  },
                },
                '↓'
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: chain.length <= 1,
                  onClick: () => {
                    audio.playSwitchDetent(0.8);
                    store.merge('matrix', { chain: chain.filter((_, idx) => idx !== i), activePatch: 'custom' });
                  },
                },
                '×'
              )
            )
          )
        );
        if (i < chain.length - 1) chainBox.appendChild(h('div', { class: 'matrix-wire' }, '↓'));
      });
    };
    unsubs.push(store.subscribe('matrix.chain', renderChain));
    renderChain();

    const addRow = h(
      'div',
      { class: 'action-row' },
      ...Object.values(MATRIX_MODULES).map((m) =>
        h(
          'button',
          {
            type: 'button',
            class: 'fw-btn',
            style: { marginTop: '4px' },
            onClick: () => {
              const chain = store.get('matrix.chain') || [];
              if (chain.length >= MATRIX_MAX_MODULES) {
                studio.toast(`Up to ${MATRIX_MAX_MODULES} modules in a chain`, 'warn');
                return;
              }
              if (chain.includes(m.id)) {
                studio.toast(`${FRIENDLY_NAMES[m.id]} is already in the chain`, 'warn');
                return;
              }
              audio.playSwitchDetent(1.1);
              store.merge('matrix', { chain: [...chain, m.id], activePatch: 'custom' });
            },
          },
          `+ ${m.id === 'film35' ? '35mm' : m.id === 'super8' ? 'S8' : 'Tube'}`
        )
      )
    );

    const patchCards = h(
      'div',
      { class: 'dx-list' },
      ...MATRIX_PATCHES.map((p) => {
        const btn = makeCard({
          id: 'liminal640t',
          name: PATCH_NAMES[p.id] || p.name,
          spec: `${p.chain.length} stages`,
          active: store.get('matrix.activePatch') === p.id,
          onClick: () => {
            audio.playSwitchDetent(1.1);
            store.merge('matrix', { chain: p.chain.slice(), activePatch: p.id });
          },
        });
        unsubs.push(store.subscribe('matrix.activePatch', (id) => btn.classList.toggle('is-active', id === p.id)));
        return btn;
      })
    );

    return [
      createSection('Signal Chain', null, [chainBox, addRow]),
      createSection('Presets', null, [patchCards]),
    ];
  }

  function buildCameraAndPrefsSections() {
    const storageVal = h('span', { class: 'fw-section__badge' }, 'Local');
    const syncStorage = () => {
      const t = store.get('telemetry');
      storageVal.textContent = `${formatBytes(t.usage)}`;
    };
    unsubs.push(store.subscribe('telemetry', syncStorage));
    syncStorage();

    const resBank = createSegmentedBank({
      options: [
        { value: 1080, label: '1080p' },
        { value: 1440, label: '1440p' },
        { value: 2160, label: '4K' },
      ],
      value: store.get('app.maxPreviewEdge'),
      audio,
      onChange: (v) => store.set('app.maxPreviewEdge', v),
    });
    unsubs.push(store.subscribe('app.maxPreviewEdge', (v) => resBank.setValue(v)));

    const gridBank = createSegmentedBank({
      options: [
        { value: 'off', label: 'Off' },
        { value: 'thirds', label: '3×3' },
        { value: 'golden', label: 'Golden' },
        { value: 'cross', label: 'Cross' },
      ],
      value: store.get('app.grid') || 'off',
      audio,
      onChange: (v) => store.set('app.grid', v),
    });
    unsubs.push(store.subscribe('app.grid', (v) => gridBank.setValue(v)));

    const timerBank = createSegmentedBank({
      options: [
        { value: 0, label: 'Off' },
        { value: 3, label: '3s' },
        { value: 10, label: '10s' },
      ],
      value: store.get('app.timer') || 0,
      audio,
      onChange: (v) => store.set('app.timer', v),
    });
    unsubs.push(store.subscribe('app.timer', (v) => timerBank.setValue(v)));

    // Saved Custom Film Recipes (persisted locally in Storage 'patches')
    const recipeList = h('div', { class: 'dx-list' });
    const loadRecipes = async () => {
      const patches = await studio.storage.getAll('patches');
      clear(recipeList);
      if (!patches.length) {
        recipeList.appendChild(h('span', { class: 'hw-toggle__sub' }, 'Save your current stock, lens, and tuning as a custom recipe.'));
        return;
      }
      for (const p of patches.reverse()) {
        recipeList.appendChild(
          h(
            'div',
            { class: 'matrix-node' },
            h(
              'button',
              {
                type: 'button',
                style: { flex: 1, textAlign: 'left', background: 'transparent', border: 0, cursor: 'pointer', padding: 0 },
                onClick: () => {
                  audio.playSwitchDetent(1.1);
                  store.batch(() => {
                    if (p.params?.core) store.set('app.core', p.params.core);
                    if (p.params?.film) store.merge('film', p.params.film);
                    if (p.params?.super8) store.merge('super8', p.params.super8);
                    if (p.params?.vidicon) store.merge('vidicon', p.params.vidicon);
                    if (p.params?.matrix) store.merge('matrix', p.params.matrix);
                  });
                  studio.toast(`Loaded recipe "${p.name}"`, 'info');
                },
              },
              h('div', { class: 'matrix-node__name' }, p.name),
              h('div', { class: 'hw-toggle__sub' }, `${(p.params?.core || 'film').toUpperCase()}`)
            ),
            h(
              'div',
              { class: 'matrix-node__ops' },
              h(
                'button',
                {
                  type: 'button',
                  title: 'Delete recipe',
                  onClick: async () => {
                    audio.playSwitchDetent(0.8);
                    await studio.storage.delete('patches', p.id);
                    loadRecipes();
                  },
                },
                '×'
              )
            )
          )
        );
      }
    };
    loadRecipes();

    const saveRecipeBtn = h(
      'button',
      {
        type: 'button',
        class: 'fw-btn fw-btn--primary',
        onClick: async () => {
          const name = prompt('Name this custom Kodia recipe:', `${store.get('app.core') === 'film' ? store.get('film.stock') : store.get('app.core')} look`);
          if (!name || !name.trim()) return;
          audio.playSwitchDetent(1.15);
          await studio.storage.put('patches', {
            id: uid('rcp'),
            name: name.trim(),
            params: developParamsFor(store.state, store.get('app.core')),
          });
          studio.toast(`Saved recipe "${name.trim()}"`, 'info');
          loadRecipes();
        },
      },
      'Save Current Look as Recipe'
    );

    // Lens & Multi-Camera Switcher (1x · 2x · 4x Tele · 8x Tele + physical camera picker)
    const lensOpts = [
      ...(store.get('camera.hasUltraWide') ? [{ value: 0.5, label: '0.5×' }] : []),
      { value: 1, label: '1×' },
      { value: 2, label: '2×' },
      { value: 4, label: '4× Tele' },
      { value: 8, label: '8× Tele' },
    ];
    const nearestLens = (z) => {
      let best = 1;
      let dist = Infinity;
      for (const o of lensOpts) {
        const d = Math.abs(Math.log((z || 1) / o.value));
        if (d < dist) {
          dist = d;
          best = o.value;
        }
      }
      return best;
    };
    const lensBank = createSegmentedBank({
      options: lensOpts,
      value: nearestLens(store.get('camera.zoom')),
      audio,
      onChange: (v) => camera.setLens(v),
    });
    unsubs.push(store.subscribe('camera.zoom', (z) => lensBank.setValue(nearestLens(z))));

    const deviceList = h('div', { class: 'dx-list' });
    const renderDevices = () => {
      clear(deviceList);
      const devices = store.get('camera.devices') || [];
      const activeId = store.get('camera.activeDeviceId');
      if (devices.length <= 1) return;
      for (const d of devices) {
        const active = d.deviceId === activeId;
        deviceList.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: `fw-btn${active ? ' fw-btn--primary' : ''}`,
              style: { textAlign: 'left', height: '34px', fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              onClick: () => {
                audio.playSwitchDetent(1.05);
                camera.selectDevice(d.deviceId).catch((err) => studio.toast(err.userMessage ?? err.message, 'warn'));
              },
            },
            d.label
          )
        );
      }
    };
    unsubs.push(store.subscribe('camera.devices', renderDevices));
    unsubs.push(store.subscribe('camera.activeDeviceId', renderDevices));
    renderDevices();

    return [
      createSection('Lens & Telephoto', null, [
        lensBank.el,
        deviceList,
      ]),
      createSection('Viewfinder Tools', null, [
        h('div', { class: 'detent__row' }, h('span', { class: 'detent__label' }, 'Composition Grid')),
        gridBank.el,
        h('div', { class: 'detent__row', style: { marginTop: '4px' } }, h('span', { class: 'detent__label' }, 'Self-Timer')),
        timerBank.el,
        bindToggle('app.histogram', {
          label: 'Live RGB Histogram',
          sub: 'Real-time exposure & highlight headroom scope',
          variant: 'cyan',
        }).el,
      ]),
      createSection('Saved Film Recipes', null, [recipeList, saveRecipeBtn]),
      createSection('Exposure & Focus', null, [
        bindToggle('camera.autoExposure', {
          label: 'Auto Exposure',
          sub: 'Highlight-protected center & tap-to-meter exposure',
          variant: 'green',
        }).el,
        bindSlider('camera.ev', {
          label: 'Exposure',
          min: -3,
          max: 3,
          step: 1 / 3,
          defaultValue: 0,
          format: (v) => `${formatEV(v)} EV`,
          onSet: (v) => camera.setEV(v),
        }),
        bindToggle('camera.blc', {
          label: 'Backlight Compensation',
          sub: '+1.5 EV shadow lift with highlight protection',
          variant: 'cyan',
          onSet: (on) => camera.setBLC(on),
        }).el,
        bindToggle('camera.focusLock', {
          label: 'Focus Lock',
          variant: 'green',
          onSet: (on) => camera.setFocusLock(on),
        }).el,
        bindToggle('camera.exposureLock', {
          label: 'Exposure Lock',
          variant: 'green',
          onSet: (on) => camera.setExposureLock(on),
        }).el,
        bindToggle('camera.torch', {
          label: 'Flashlight / Torch',
          onSet: (on) => camera.setTorch(on),
        }).el,
      ]),
      createSection('Darkroom & Device', storageVal.textContent, [
        bindToggle('app.fastDevelop', {
          label: 'Fast Develop',
          sub: 'Develop photos & reels immediately without waiting',
          variant: 'green',
        }).el,
        bindToggle('app.deferred', {
          label: 'Deferred Processing',
          sub: 'Lighter preview while recording on older devices',
          variant: 'cyan',
        }).el,
        bindToggle('app.haptics', {
          label: 'Camera Sounds',
          sub: 'Subtle mechanical shutter and switch audio',
        }).el,
        h('div', { class: 'detent__row', style: { marginTop: '4px' } }, h('span', { class: 'detent__label' }, 'Preview Quality'), storageVal),
        resBank.el,
        h(
          'button',
          {
            type: 'button',
            class: 'fw-btn fw-btn--danger',
            onClick: async () => {
              if (!confirm('Clear all saved photos, reels, and cartridges from this device?')) return;
              await studio.storage.wipe();
              location.reload();
            },
          },
          'Clear Local Storage'
        ),
      ]),
    ];
  }

  // ───────────────────────────── Friendly Tabs per Mode ─────────────────────────────

  function tabsForCore(core) {
    if (core === 'film') {
      return [
        { id: 'look', label: 'Film', render: () => [buildFilmStockSection(), buildFilmViewToggle()] },
        { id: 'tune', label: 'Tune', render: () => buildFilmTuneSections() },
        { id: 'cam', label: 'Camera', render: () => buildCameraAndPrefsSections() },
      ];
    }
    if (core === 'super8') {
      return [
        { id: 'look', label: 'Stock', render: () => buildSuper8LookSections() },
        { id: 'tune', label: 'Gate', render: () => buildSuper8GateSections() },
        { id: 'reel', label: 'Roll', render: () => buildSuper8CartridgeSection() },
        { id: 'cam', label: 'Camera', render: () => buildCameraAndPrefsSections() },
      ];
    }
    if (core === 'vidicon') {
      return [
        { id: 'look', label: 'Tube', render: () => buildVidiconLookSections() },
        { id: 'tune', label: 'Signal', render: () => buildVidiconTuneSections() },
        { id: 'cam', label: 'Camera', render: () => buildCameraAndPrefsSections() },
      ];
    }
    return [
      { id: 'look', label: 'Chain', render: () => buildMatrixPatchSection() },
      { id: 'm35', label: '35mm', render: () => [buildFilmStockSection(), ...buildFilmTuneSections()] },
      { id: 'ms8', label: 'S8', render: () => [...buildSuper8LookSections(), ...buildSuper8GateSections()] },
      { id: 'mvt', label: 'Tube', render: () => [...buildVidiconLookSections(), ...buildVidiconTuneSections()] },
      { id: 'cam', label: 'Prefs', render: () => buildCameraAndPrefsSections() },
    ];
  }

  const CORE_TITLES = { film: '35mm Film', super8: 'Super 8', vidicon: 'Vidicon Tube', matrix: 'Signal Matrix' };

  function renderDeck() {
    cleanupSubs();
    const core = store.get('app.core');
    mobileTitle.textContent = CORE_TITLES[core] || 'Controls';
    const tabs = tabsForCore(core);
    if (!tabs.some((t) => t.id === activeTab)) activeTab = tabs[0].id;
    const current = tabs.find((t) => t.id === activeTab) ?? tabs[0];

    clear(tabsBar);
    tabs.forEach((t) => {
      tabsBar.appendChild(
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: `fw-tab${t.id === current.id ? ' is-active' : ''}`,
            'aria-selected': String(t.id === current.id),
            onClick: () => {
              if (activeTab === t.id) return;
              audio.playSwitchDetent(1.0);
              activeTab = t.id;
              renderDeck();
            },
          },
          t.label
        )
      );
    });

    clear(body);
    body.append(...current.render());
  }

  store.subscribe('app.core', () => {
    activeTab = 'look';
    renderDeck();
  });
  renderDeck();
}
