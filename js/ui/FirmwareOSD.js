/**
 * KODIA — Optical Viewfinder Overlay (#vf-overlay)
 *
 *  - Whisper-subtle framing corners + etched composition guides (Rule of Thirds / Golden / Cross)
 *  - Live frosted RGB exposure histogram (samples rendered frame gently at ~6 Hz when enabled)
 *  - Mechanical self-timer countdown display + Full-frame Compare (Raw | Kodia) labels
 *  - Quiet frosted status pills only for active recording or overrides (Neg, BLC, Locks)
 *  - Interactive AF/AE focus bracket + vertical EV exposure drag ruler
 */
import { formatEV, formatTimecode, h } from './dom.js';

function buildGridSVG(mode) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'vf-grid');
  if (mode === 'thirds') {
    svg.innerHTML = `
      <line x1="33.33" y1="0" x2="33.33" y2="100"/>
      <line x1="66.67" y1="0" x2="66.67" y2="100"/>
      <line x1="0" y1="33.33" x2="100" y2="33.33"/>
      <line x1="0" y1="66.67" x2="100" y2="66.67"/>
    `;
  } else if (mode === 'golden') {
    svg.innerHTML = `
      <line x1="38.2" y1="0" x2="38.2" y2="100"/>
      <line x1="61.8" y1="0" x2="61.8" y2="100"/>
      <line x1="0" y1="38.2" x2="100" y2="38.2"/>
      <line x1="0" y1="61.8" x2="100" y2="61.8"/>
    `;
  } else if (mode === 'cross') {
    svg.innerHTML = `
      <line x1="50" y1="0" x2="50" y2="100"/>
      <line x1="0" y1="50" x2="100" y2="50"/>
    `;
  } else {
    svg.hidden = true;
  }
  return svg;
}

export function mountFirmwareOSD(studio, overlayEl) {
  const { store, bus } = studio;

  const gridHost = h('div', { style: { position: 'absolute', inset: '0', pointerEvents: 'none' } });

  const optics = h(
    'div',
    { class: 'vf-optics' },
    h('span', { class: 'vf-corner vf-corner--tl' }),
    h('span', { class: 'vf-corner vf-corner--tr' }),
    h('span', { class: 'vf-corner vf-corner--bl' }),
    h('span', { class: 'vf-corner vf-corner--br' })
  );

  const tallyText = h('span', null, 'REC 00:00');
  const tallyEl = h('span', { class: 'vf-pill vf-pill--rec', hidden: true }, h('span', { class: 'vf-tally__dot' }), tallyText);
  const developRollBtn = h(
    'button',
    {
      type: 'button',
      class: 'vf-pill vf-pill--action',
      hidden: true,
      title: 'Eject & develop recorded Super 8 clips into Darkroom',
      onClick: async (e) => {
        e.stopPropagation();
        studio.audio.unlock();
        studio.audio.playSwitchDetent(1.15);
        const item = await studio.cartridges.ejectAndDevelop();
        if (item) {
          await studio.queue.fastDevelopAll(item.id);
          studio.setMode('lighttable');
        }
      },
    },
    'Develop Roll'
  );
  developRollBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  const flagsEl = h('div', { class: 'vf-flags' });
  const topOsd = h('div', { class: 'vf-top-osd' }, h('div', { class: 'vf-flags' }, tallyEl, developRollBtn), flagsEl);

  // Live RGB Exposure Histogram Widget
  const histCanvas = h('canvas', { width: '132', height: '46' });
  const histBox = h('div', { class: 'vf-histogram', hidden: true }, histCanvas);
  const histCtx = histCanvas.getContext('2d');
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = 48;
  sampleCanvas.height = 36;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  const binsR = new Uint32Array(32);
  const binsG = new Uint32Array(32);
  const binsB = new Uint32Array(32);

  function drawHistogram() {
    if (!store.get('app.histogram') || store.get('app.mode') !== 'capture') return;
    const src = studio.canvas;
    if (!src || !src.width || !src.height) return;
    try {
      sampleCtx.drawImage(src, 0, 0, 48, 36);
      const { data } = sampleCtx.getImageData(0, 0, 48, 36);
      binsR.fill(0);
      binsG.fill(0);
      binsB.fill(0);
      for (let i = 0; i < data.length; i += 4) {
        binsR[data[i] >> 3]++;
        binsG[data[i + 1] >> 3]++;
        binsB[data[i + 2] >> 3]++;
      }
      let peak = 1;
      for (let b = 1; b < 31; b++) {
        if (binsR[b] > peak) peak = binsR[b];
        if (binsG[b] > peak) peak = binsG[b];
        if (binsB[b] > peak) peak = binsB[b];
      }
      const w = histCanvas.width;
      const ht = histCanvas.height;
      histCtx.clearRect(0, 0, w, ht);
      histCtx.globalCompositeOperation = 'lighter';
      const drawChannel = (bins, color) => {
        histCtx.fillStyle = color;
        histCtx.beginPath();
        histCtx.moveTo(0, ht);
        for (let i = 0; i < 32; i++) {
          const x = (i / 31) * w;
          const y = ht - Math.min(1, bins[i] / (peak * 1.12)) * (ht - 3);
          histCtx.lineTo(x, y);
        }
        histCtx.lineTo(w, ht);
        histCtx.closePath();
        histCtx.fill();
      };
      drawChannel(binsR, 'rgba(226, 94, 78, 0.55)');
      drawChannel(binsG, 'rgba(128, 206, 138, 0.55)');
      drawChannel(binsB, 'rgba(98, 174, 214, 0.55)');
      histCtx.globalCompositeOperation = 'source-over';
    } catch {
      /* ignore cross-origin or transient canvas read */
    }
  }
  setInterval(drawHistogram, 180);

  // Optical / Telephoto Lens Selector Pill (0.5x when available · 1x · 2x · 4x · 8x)
  const LENS_DEFS = [
    { factor: 0.5, label: '.5×', title: '0.5× Ultra Wide', ultraOnly: true },
    { factor: 1, label: '1×', title: '1× Main Wide Lens' },
    { factor: 2, label: '2×', title: '2× Medium' },
    { factor: 4, label: '4×', title: '4× Telephoto' },
    { factor: 8, label: '8×', title: '8× Super Telephoto' },
  ];
  const lensBtns = LENS_DEFS.map((def) => {
    const btn = h(
      'button',
      {
        type: 'button',
        class: 'vf-lens-btn',
        title: def.title,
        'aria-label': def.title,
        hidden: !!def.ultraOnly,
        onClick: () => {
          studio.audio.unlock();
          studio.audio.playSwitchDetent(def.factor >= 4 ? 1.15 : def.factor < 1 ? 0.85 : 1.0);
          studio.camera.setLens(def.factor);
        },
      },
      def.label
    );
    return { ...def, btn };
  });
  const lensBar = h('div', { class: 'vf-lens-bar', role: 'group', 'aria-label': 'Camera Lens Zoom' }, ...lensBtns.map((b) => b.btn));
  lensBar.addEventListener('pointerdown', (e) => e.stopPropagation());

  // Full-Frame Compare Labels
  const compareLabels = h(
    'div',
    { class: 'vf-compare-labels', hidden: true },
    h('span', { class: 'vf-pill' }, 'Raw'),
    h('span', { class: 'vf-pill vf-pill--accent' }, 'Kodia')
  );

  // Mechanical Self-Timer Countdown Overlay
  const countdownEl = h('div', { class: 'vf-countdown', hidden: true }, '');

  // Interactive Focus Reticle & Vertical EV Drag Ruler
  const reticleTag = h('span', { class: 'vf-reticle__tag' }, 'Focus');
  const evThumb = h('span', { class: 'vf-ev-ruler__thumb', style: { top: '50%' } });
  const evRulerVal = h('span', { class: 'vf-ev-ruler__val' }, '0.0');
  const evRuler = h(
    'div',
    { class: 'vf-ev-ruler' },
    h('span', { class: 'vf-ev-ruler__val' }, '+3'),
    h('div', { class: 'vf-ev-ruler__track' }, evThumb),
    evRulerVal
  );
  const reticle = h('div', { class: 'vf-reticle' }, h('div', { class: 'vf-reticle__frame' }), reticleTag, evRuler);

  // Imported Media Pill
  const vidPlayBtn = h(
    'button',
    {
      type: 'button',
      onClick: () => {
        studio.source.media?.togglePlay?.();
        updateVideoBar();
      },
    },
    'Pause'
  );
  const vidName = h('span', { class: 'vf-video-bar__name' }, '');
  const vidExitBtn = h(
    'button',
    {
      type: 'button',
      onClick: () => {
        if (studio.camera.active) studio.useCamera();
        else studio.usePattern();
      },
    },
    'Close'
  );
  const videoBar = h('div', { class: 'vf-video-bar', hidden: true }, vidName, vidPlayBtn, vidExitBtn);
  videoBar.addEventListener('pointerdown', (e) => e.stopPropagation());

  const flashEl = h('div', { class: 'vf-shutter-flash' });
  const dropEl = h('div', { class: 'vf-dropzone' }, 'Drop photo, RAW DNG, or video to load');

  overlayEl.append(gridHost, optics, topOsd, histBox, lensBar, compareLabels, countdownEl, reticle, videoBar, flashEl, dropEl);

  let hideReticleTimer = 0;

  function showReticleAt(cssX, cssY, { locked = false, tag = 'Focus', evDrag = false, persist = false } = {}) {
    clearTimeout(hideReticleTimer);
    reticle.style.left = `${cssX}px`;
    reticle.style.top = `${cssY}px`;
    reticleTag.textContent = tag;
    reticle.classList.add('is-visible');
    reticle.classList.toggle('is-locked', locked);
    reticle.classList.toggle('is-ev-drag', evDrag);
    reticle.classList.toggle('is-flip-ruler', cssX > (overlayEl.clientWidth || 320) - 96);
    updateEVRuler();
    if (!locked && !persist) {
      hideReticleTimer = setTimeout(() => reticle.classList.remove('is-visible'), 1900);
    }
  }

  function hideReticle() {
    clearTimeout(hideReticleTimer);
    reticle.classList.remove('is-visible', 'is-locked', 'is-ev-drag');
  }

  function updateEVRuler() {
    const ev = store.get('camera.ev');
    const pct = ((3 - ev) / 6) * 100;
    evThumb.style.top = `${Math.max(6, Math.min(94, pct))}%`;
    evRulerVal.textContent = formatEV(ev);
  }

  function updateVideoBar() {
    const src = studio.source;
    const imported = src.kind === 'video' || src.kind === 'image';
    videoBar.hidden = !imported;
    if (!imported) return;
    vidName.textContent = src.media?.name || src.kind;
    vidPlayBtn.hidden = src.kind !== 'video';
    if (src.kind === 'video') vidPlayBtn.textContent = src.media?.video?.paused ? 'Play' : 'Pause';
  }

  let lastGrid = null;
  function render() {
    const s = store.state;
    const core = s.app.core;
    const rec = s.capture.recording;

    if (s.app.grid !== lastGrid) {
      lastGrid = s.app.grid;
      gridHost.replaceChildren(buildGridSVG(lastGrid));
    }

    histBox.hidden = !s.app.histogram;
    compareLabels.hidden = !s.app.compare || s.loupe.enabled;
    lensBar.hidden = s.loupe.enabled || s.app.compare;

    // Update 1x / 2x / 4x / 8x lens bar active highlight & live readout
    const curZoom = s.camera.zoom || 1;
    const visibleLenses = lensBtns.filter((b) => {
      const show = !b.ultraOnly || !!s.camera.hasUltraWide;
      b.btn.hidden = !show;
      return show;
    });
    let best = visibleLenses[0];
    let bestDist = Infinity;
    for (const item of visibleLenses) {
      const d = Math.abs(Math.log(curZoom / item.factor));
      if (d < bestDist) {
        bestDist = d;
        best = item;
      }
    }
    for (const item of visibleLenses) {
      const active = item === best;
      item.btn.classList.toggle('is-active', active);
      item.btn.setAttribute('aria-pressed', String(active));
      if (active && Math.abs(curZoom - item.factor) > 0.14) {
        item.btn.textContent = `${curZoom.toFixed(1)}×`;
      } else {
        item.btn.textContent = item.label;
      }
    }

    countdownEl.hidden = !(s.app.timerRemaining > 0);
    if (s.app.timerRemaining > 0) countdownEl.textContent = String(s.app.timerRemaining);

    optics.style.opacity = core === 'super8' && s.super8.framing !== 'standard' ? '0' : '0.45';

    tallyEl.hidden = !rec;
    const cartClips = s.cartridge?.clips || 0;
    developRollBtn.hidden = rec || core !== 'super8' || cartClips <= 0;
    if (!developRollBtn.hidden) {
      developRollBtn.textContent = `Develop Roll (${cartClips})`;
    }
    if (rec) {
      const fps = core === 'super8' ? (s.super8.fps || 18) : 30;
      const lf = studio.capture?.leaderFrame ?? -1;
      tallyText.textContent = lf >= 0 ? `Leader ${lf + 1}/15` : `REC ${formatTimecode(s.capture.elapsed, fps)}`;
    }

    flagsEl.replaceChildren();
    const pushPill = (txt, cls = '') => flagsEl.appendChild(h('span', { class: `vf-pill${cls ? ` vf-pill--${cls}` : ''}` }, txt));
    if (core === 'film' && s.app.view === 'negative') pushPill('Negative', 'cool');
    if (s.camera.blc) pushPill('BLC +1.5', 'cool');
    if (core === 'super8' && s.super8.slowmo) pushPill('0.25× Slow-Mo', 'accent');
    if (s.app.timer > 0 && !rec) pushPill(`${s.app.timer}s Timer`, 'accent');
    if (s.camera.focusLock || s.camera.exposureLock) {
      pushPill([s.camera.focusLock ? 'AF Lock' : '', s.camera.exposureLock ? 'AE Lock' : ''].filter(Boolean).join(' · '), 'ok');
    }

    updateEVRuler();
    updateVideoBar();
  }

  bus.on('capture:flash', () => {
    flashEl.classList.remove('is-firing');
    void flashEl.offsetWidth;
    flashEl.classList.add('is-firing');
  });

  store.subscribeMany(
    ['app.core', 'app.view', 'app.source', 'app.grid', 'app.histogram', 'app.compare', 'app.timer', 'app.timerRemaining', 'loupe.enabled', 'camera', 'cartridge', 'super8.framing', 'super8.slowmo', 'super8.fps', 'capture'],
    render
  );
  bus.on('source:changed', render);
  render();

  return { showReticleAt, hideReticle, updateEVRuler };
}
