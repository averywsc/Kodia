/**
 * AANALOG STUDIO — Non-Destructive Re-Develop Console (#redevelop)
 *
 * Opens any still or reel from the Light Table alongside its preserved raw original:
 *  - Dedicated live WebGL2 RGBA16F preview rendering through the exact same GPU shaders
 *  - Built-in 400% Grain Microscope Loupe with live Split-Screen Raw vs. Developed wiper
 *  - Full non-destructive controls (Scan Exposure, Temp/Tint, Stock, Halation, Grain Size/Amt,
 *    Super 8 Framing/Weave/Flicker, Vidicon Aging/WB/Lag/Burn)
 *  - Video playback toggle for developed Super 8 & Vidicon reels
 *  - Full-resolution BAKE & SAVE + direct PNG / WebM / RAW export
 */
import { FILM_STOCKS, SUPER8_FRAMING, SUPER8_STOCKS, VIDICON_TUBES, VIDICON_WB } from '../core/Presets.js';
import { createInitialState } from '../core/State.js';
import { deepMergeSchema } from '../core/Store.js';
import { GLContext } from '../gpu/GLContext.js';
import { ProgramLibrary } from '../gpu/ShaderProgram.js';
import { RenderTargetPool } from '../gpu/RenderTargetPool.js';
import { RenderGraph } from '../gpu/RenderGraph.js';
import { registerShaders } from '../shaders/index.js';
import { activeModules, buildPipeline, pipelineSignature } from '../cores/Pipeline.js';
import { decodeDNG } from '../capture/RawDecoder.js';
import { FrameSource } from '../darkroom/FrameSource.js';
import { clear, downloadBlob, formatEV, h } from './dom.js';
import { createDetentSlider, createSection, createSegmentedBank, createToggleSwitch } from './Controls.js';

function cloneParams(p) {
  return JSON.parse(JSON.stringify(p || {}));
}

export function mountRedevelopDeck(studio, container, { onSaved = null } = {}) {
  const { storage, queue, audio } = studio;

  let currentItem = null;
  let working = null;
  let gpu = null;
  let library = null;
  let pool = null;
  let graph = null;
  let pipeline = null;
  let pipeSig = '';
  let srcTex = null;
  let srcMeta = { width: 1, height: 1, linear: false };
  let chargeSnap = null;
  let burnSnap = null;
  let loupe = { enabled: false, x: 0.5, y: 0.5, zoom: 4, radius: 0.2, split: 0.5 };
  let viewMode = 'positive'; // 'positive' | 'negative' | 'develop' | 'compare'
  let developPhase = 1; // 0..1 live chemical bath -> backlit negative -> positive print
  let devAnimRaf = 0;
  let devSyncTimer = 0;
  let viewZoom = 1; // 1..6 (600% pan & grain inspection)
  let viewPan = [0.5, 0.5];
  let showVideoPlayer = false;
  let videoUrl = null;
  let baking = false;
  let canvasEl = null;

  function stopDevAnim() {
    if (devAnimRaf) cancelAnimationFrame(devAnimRaf);
    devAnimRaf = 0;
    if (devSyncTimer) clearInterval(devSyncTimer);
    devSyncTimer = 0;
  }

  function disposePreview() {
    stopDevAnim();
    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
      videoUrl = null;
    }
    if (srcTex && gpu) gpu.deleteTexture(srcTex);
    srcTex = null;
    graph?.dispose();
    pool?.dispose();
    library?.dispose();
    gpu?.dispose();
    gpu = null;
    library = null;
    pool = null;
    graph = null;
    pipeline = null;
    pipeSig = '';
    chargeSnap = null;
    burnSnap = null;
  }

  function close() {
    disposePreview();
    currentItem = null;
    working = null;
    container.hidden = true;
    clear(container);
  }

  function buildState() {
    const base = createInitialState();
    return deepMergeSchema(base, {
      app: {
        ...base.app,
        core: working.core || 'film',
        view: viewMode === 'negative' ? 'negative' : 'positive',
        compare: viewMode === 'compare',
      },
      camera: { ...base.camera, ...(working.camera || {}), exposureLock: false, aeLockMode: 'none' },
      film: { ...base.film, ...(working.film || {}) },
      super8: { ...base.super8, ...(working.super8 || {}) },
      vidicon: { ...base.vidicon, ...(working.vidicon || {}) },
      matrix: { ...base.matrix, ...(working.matrix || {}) },
      loupe: { ...loupe },
    });
  }

  function clampPan(panX, panY, z) {
    if (z <= 1.001) return [0.5, 0.5];
    const half = 0.5 / z;
    return [Math.max(half, Math.min(1 - half, panX)), Math.max(half, Math.min(1 - half, panY))];
  }

  function renderPreview() {
    if (!gpu || !graph || !srcTex || showVideoPlayer) return;
    gpu.resizeCanvasToDisplay(2);
    const state = buildState();
    const portrait = srcMeta.height > srcMeta.width;
    const sig = pipelineSignature(state, { mode: 'develop', lite: false, portrait });

    if (sig !== pipeSig || !pipeline) {
      graph.reset();
      pipeline = buildPipeline(graph, state, { mode: 'develop', lite: false, caps: gpu.caps });
      graph.keep(pipeline.final, pipeline.raw);
      graph.compile();
      pipeSig = sig;
    }

    const isMobile = typeof matchMedia !== 'undefined' && matchMedia('(max-width: 820px), (pointer: coarse)').matches;
    const maxEdge = Math.min(isMobile ? 1600 : 2048, gpu.caps.maxTextureSize);
    const sc = Math.min(1, maxEdge / Math.max(srcMeta.width, srcMeta.height));
    graph.setSize(Math.max(2, Math.round(srcMeta.width * sc)), Math.max(2, Math.round(srcMeta.height * sc)));
    graph.setExternal('source', srcTex, srcMeta.width, srcMeta.height);

    // Restore frozen Vidicon charge/burn snapshots if captured with the still
    if (pipeline.chargeBuffer && chargeSnap) {
      graph.writePersistent(pipeline.chargeBuffer.slice(1), {
        data: chargeSnap.data,
        width: chargeSnap.meta.width,
        height: chargeSnap.meta.height,
      });
    }
    if (pipeline.burnBuffer && burnSnap) {
      graph.writePersistent(pipeline.burnBuffer.slice(1), {
        data: burnSnap.data,
        width: burnSnap.meta.width,
        height: burnSnap.meta.height,
      });
    }

    const ctx = {
      time: 10,
      dt: chargeSnap ? 0.004 : 1 / 30,
      frame: 1,
      filmFrame: 15,
      grainSeed: ((currentItem?.createdAt ?? 0) % 997) + 13,
      stampDate: currentItem?.createdAt,
      leaderFrame: -1,
      allowNegativeView: true,
      developPhase: viewMode === 'develop' ? developPhase : -1,
      viewZoom,
      viewPan,
      state,
      source: {
        texture: srcTex,
        width: srcMeta.width,
        height: srcMeta.height,
        linear: srcMeta.linear,
        needsSrgbDecode: !!srcMeta.needsSrgbDecode,
        flipY: true,
        mirror: !!working.camera?.mirror,
        kind: 'image',
      },
      fresh: true,
      mode: 'develop',
      live: false,
      recording: false,
      applyCameraProps: !currentItem?.imported,
      caps: gpu.caps,
      pipeline,
    };

    graph.execute(ctx);
    graph.present(pipeline.present, ctx);
  }

  async function open(item, { initialMode = null } = {}) {
    disposePreview();
    currentItem = item;
    working = cloneParams(item.params);
    loupe = { enabled: false, x: 0.5, y: 0.5, zoom: 4, radius: 0.2, split: 0.5 };
    const isReel = item.kind === 'reel' || item.kind === 'video';
    const isPending = item.status === 'queued' || item.status === 'developing';
    viewMode = initialMode || (isPending ? 'develop' : 'positive');
    developPhase = viewMode === 'develop' ? (isPending ? 0.28 : 0.0) : 1.0;
    viewZoom = 1;
    viewPan = [0.5, 0.5];
    showVideoPlayer = false;

    clear(container);
    container.hidden = false;

    const statusBadge = h('span', { class: 'lt-subtitle' }, isPending ? 'Developing negative' : 'Non-destructive edit');

    const viewToggleBtn = isReel
      ? h(
          'button',
          {
            type: 'button',
            class: 'fw-btn',
            onClick: async () => {
              audio.playSwitchDetent(1.0);
              showVideoPlayer = !showVideoPlayer;
              await syncPreviewSurface();
            },
          },
          'Play Reel'
        )
      : null;

    const closeBtn = h(
      'button',
      {
        type: 'button',
        class: 'fw-btn',
        onClick: () => {
          audio.playSwitchDetent(0.85);
          close();
        },
      },
      '← Darkroom'
    );

    const header = h(
      'header',
      { class: 'lt-header' },
      h('div', { class: 'lt-header__left' }, closeBtn, h('span', { class: 'lt-title' }, `Darkroom · ${item.name}`), statusBadge),
      h('div', { class: 'lt-header__right' }, viewToggleBtn)
    );

    // Preview Stage: Live Negative Development + 100%–600% Pinch/Pan Grain Microscope
    canvasEl = h('canvas', { class: 'redev-canvas' });
    const videoEl = h('video', { class: 'redev-video', controls: true, loop: true, playsinline: true, hidden: true });

    const devStageLabel = h('span', { class: 'redev-dev-bar__stage' }, 'C-41 Bath');
    const devSlider = h('input', {
      type: 'range',
      class: 'redev-dev-bar__slider',
      min: '0',
      max: '1',
      step: '0.01',
      value: String(developPhase),
      'aria-label': 'Negative to Positive development progress',
    });

    function stageNameForPhase(p) {
      if (p < 0.34) return 'C-41 Bath';
      if (p < 0.58) return '35mm Negative';
      if (p < 0.96) return 'Printing Positive';
      return 'Developed';
    }

    function syncDevUI() {
      devBar.hidden = viewMode !== 'develop' || showVideoPlayer;
      devStageLabel.textContent = stageNameForPhase(developPhase);
      if (document.activeElement !== devSlider) devSlider.value = String(developPhase);
    }

    function playDevelopAnimation(fromPhase = 0) {
      stopDevAnim();
      developPhase = fromPhase;
      syncDevUI();
      const start = performance.now();
      const dur = 3600;
      const tick = (now) => {
        if (viewMode !== 'develop' || !gpu) {
          devAnimRaf = 0;
          return;
        }
        const t = Math.min(1, (now - start) / dur);
        developPhase = fromPhase + (1 - fromPhase) * t;
        syncDevUI();
        renderPreview();
        if (t < 1) devAnimRaf = requestAnimationFrame(tick);
        else devAnimRaf = 0;
      };
      devAnimRaf = requestAnimationFrame(tick);
    }

    devSlider.addEventListener('input', () => {
      stopDevAnim();
      developPhase = parseFloat(devSlider.value);
      syncDevUI();
      renderPreview();
    });

    const devReplayBtn = h(
      'button',
      {
        type: 'button',
        class: 'vf-loupe-hud__btn is-active',
        onClick: () => {
          audio.playSwitchDetent(1.1);
          playDevelopAnimation(0);
        },
      },
      'Replay'
    );

    const devFastBtn = isPending
      ? h(
          'button',
          {
            type: 'button',
            class: 'vf-loupe-hud__btn is-active',
            onClick: () => {
              audio.playSwitchDetent(1.15);
              queue.fastDevelopAll(item.id);
              playDevelopAnimation(Math.min(developPhase, 0.45));
            },
          },
          'Develop Now'
        )
      : null;

    const devBar = h('div', { class: 'redev-dev-bar', hidden: viewMode !== 'develop' }, devStageLabel, devSlider, devFastBtn || devReplayBtn);

    // Top View Switcher: Positive · Negative · Develop · Split
    const viewBtnDefs = [
      { id: 'positive', label: 'Positive' },
      { id: 'negative', label: 'Negative' },
      { id: 'develop', label: 'Develop' },
      { id: 'compare', label: 'Compare' },
    ];
    const viewBtns = new Map();
    const syncViewBtns = () => {
      for (const [id, b] of viewBtns) {
        const active = id === viewMode;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      syncDevUI();
    };
    const viewBar = h(
      'div',
      { class: 'redev-view-bar', role: 'group', 'aria-label': 'Darkroom View Mode' },
      ...viewBtnDefs.map((d) => {
        const b = h(
          'button',
          {
            type: 'button',
            class: 'vf-loupe-hud__btn',
            onClick: () => {
              audio.playSwitchDetent(1.05);
              stopDevAnim();
              viewMode = d.id;
              if (d.id === 'compare') loupe.enabled = false;
              syncViewBtns();
              syncLoupeUI();
              if (d.id === 'develop') {
                playDevelopAnimation(0);
              } else {
                renderPreview();
              }
            },
          },
          d.label
        );
        viewBtns.set(d.id, b);
        return b;
      })
    );

    // Bottom Grain Zoom (1x · 2x · 4x · 6x) + 400% Split Loupe Bar
    const zoomHint = h('div', { class: 'redev-zoom-hint' }, 'Pinch, scroll, or double-tap to inspect silver grain');
    const zoomPresets = [1, 2, 4, 6];
    const zoomBtns = new Map();
    function syncZoomUI() {
      let best = 1;
      let bestD = Infinity;
      for (const z of zoomPresets) {
        const d = Math.abs(Math.log(viewZoom / z));
        if (d < bestD) {
          bestD = d;
          best = z;
        }
      }
      for (const [z, b] of zoomBtns) {
        const active = z === best;
        b.classList.toggle('is-active', active);
        b.textContent = active && Math.abs(viewZoom - z) > 0.15 ? `${viewZoom.toFixed(1)}×` : `${z}×`;
      }
      zoomHint.textContent = viewZoom > 1.05 ? `${Math.round(viewZoom * 100)}% Grain View · Drag to pan` : 'Pinch, scroll, or double-tap to inspect silver grain';
      canvasEl.style.cursor = loupe.enabled ? 'crosshair' : viewZoom > 1.05 ? 'grab' : 'zoom-in';
    }

    function setGrainZoom(nextZoom, anchorU = null, anchorV = null) {
      const clamped = Math.max(1, Math.min(6, nextZoom));
      if (anchorU != null && anchorV != null && clamped > 1.01) {
        viewPan = clampPan(anchorU, anchorV, clamped);
      } else {
        viewPan = clampPan(viewPan[0], viewPan[1], clamped);
      }
      viewZoom = clamped;
      syncZoomUI();
      renderPreview();
    }

    const loupeToggleBtn = h(
      'button',
      {
        type: 'button',
        class: 'vf-loupe-hud__btn',
        'aria-pressed': 'false',
        onClick: () => {
          audio.playSwitchDetent(1.05);
          loupe.enabled = !loupe.enabled;
          if (loupe.enabled && viewMode === 'compare') {
            viewMode = 'positive';
            syncViewBtns();
          }
          syncLoupeUI();
          renderPreview();
        },
      },
      'Loupe'
    );
    const loupeWiper = h('input', {
      type: 'range',
      class: 'vf-loupe-hud__wiper',
      min: '0',
      max: '1',
      step: '0.01',
      value: '0.5',
      hidden: true,
      'aria-label': 'Split-screen Raw vs Developed wiper',
    });
    const syncLoupeUI = () => {
      loupeToggleBtn.classList.toggle('is-active', loupe.enabled);
      loupeToggleBtn.setAttribute('aria-pressed', String(loupe.enabled));
      loupeToggleBtn.textContent = loupe.enabled ? 'Loupe On' : 'Loupe';
      loupeWiper.hidden = !loupe.enabled;
      syncZoomUI();
    };
    loupeWiper.addEventListener('input', () => {
      loupe.split = parseFloat(loupeWiper.value);
      renderPreview();
    });

    const loupeBar = h(
      'div',
      { class: 'redev-loupe-bar' },
      ...zoomPresets.map((z) => {
        const b = h(
          'button',
          {
            type: 'button',
            class: 'vf-loupe-hud__btn',
            title: z === 1 ? 'Fit frame' : `Inspect grain at ${z * 100}%`,
            onClick: () => {
              audio.playSwitchDetent(z > 1 ? 1.1 : 0.9);
              setGrainZoom(z);
            },
          },
          `${z}×`
        );
        zoomBtns.set(z, b);
        return b;
      }),
      h('span', { class: 'redev-bar-sep' }),
      loupeToggleBtn,
      loupeWiper
    );

    const previewPane = h('div', { class: 'redev-preview' }, canvasEl, videoEl, viewBar, devBar, zoomHint, loupeBar);
    syncViewBtns();
    syncLoupeUI();

    // Multi-touch Pinch-to-Zoom (1x..6x), Drag Pan, Double-Tap 400% Grain Jump, & Loupe Wiper
    const pointers = new Map();
    let dragKind = null; // 'lens' | 'wiper' | 'pan' | 'pinch'
    let panStartClient = [0, 0];
    let panStartUV = [0.5, 0.5];
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let lastTapMs = 0;

    function clientToContentUV(cx, cy) {
      const pt = graph.clientToImage(cx, cy);
      return {
        u: viewPan[0] + (pt.u - 0.5) / viewZoom,
        v: viewPan[1] + (pt.v - 0.5) / viewZoom,
        screenU: pt.u,
        screenV: pt.v,
      };
    }

    canvasEl.addEventListener('pointerdown', (e) => {
      if (!graph) return;
      canvasEl.setPointerCapture?.(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        pinchStartDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        pinchStartZoom = viewZoom;
        dragKind = 'pinch';
        return;
      }

      if (loupe.enabled) {
        const pt = graph.clientToImage(e.clientX, e.clientY);
        const p = graph.presentRect;
        const minDim = Math.max(1, Math.min(p.w, p.h));
        const dx = ((pt.u - loupe.x) * p.w) / minDim;
        const wiperX = -loupe.radius + 2 * loupe.radius * loupe.split;
        dragKind = Math.abs(dx - wiperX) < 0.035 ? 'wiper' : 'lens';
        moveLoupe(e.clientX, e.clientY);
        return;
      }

      // Double-tap / double-click toggles 1x <-> 4x (400% silver grain view) right where you tapped
      const now = performance.now();
      if (now - lastTapMs < 310) {
        lastTapMs = 0;
        audio.playSwitchDetent(viewZoom > 1.5 ? 0.9 : 1.15);
        if (viewZoom > 1.5) {
          setGrainZoom(1, 0.5, 0.5);
        } else {
          const hit = clientToContentUV(e.clientX, e.clientY);
          setGrainZoom(4, hit.u, hit.v);
        }
        return;
      }
      lastTapMs = now;

      if (viewZoom > 1.02) {
        dragKind = 'pan';
        panStartClient = [e.clientX, e.clientY];
        panStartUV = [viewPan[0], viewPan[1]];
        canvasEl.style.cursor = 'grabbing';
      }
    });

    canvasEl.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId) || !graph) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (dragKind === 'pinch' && pointers.size >= 2) {
        const [a, b] = Array.from(pointers.values());
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        setGrainZoom(pinchStartZoom * (dist / pinchStartDist));
        return;
      }
      if (dragKind === 'lens' || dragKind === 'wiper') {
        moveLoupe(e.clientX, e.clientY);
        return;
      }
      if (dragKind === 'pan') {
        const r = canvasEl.getBoundingClientRect();
        const p = graph.presentRect;
        const cssW = Math.max(1, (p.w / Math.max(1, canvasEl.width)) * r.width);
        const cssH = Math.max(1, (p.h / Math.max(1, canvasEl.height)) * r.height);
        const dx = (e.clientX - panStartClient[0]) / (cssW * viewZoom);
        const dy = (e.clientY - panStartClient[1]) / (cssH * viewZoom);
        viewPan = clampPan(panStartUV[0] - dx, panStartUV[1] + dy, viewZoom);
        renderPreview();
      }
    });

    const endDrag = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2 && dragKind === 'pinch') dragKind = null;
      if (pointers.size === 0) {
        dragKind = null;
        syncZoomUI();
      }
    };
    canvasEl.addEventListener('pointerup', endDrag);
    canvasEl.addEventListener('pointercancel', endDrag);

    // Desktop mouse wheel smooth grain zoom toward cursor (1x..6x)
    canvasEl.addEventListener(
      'wheel',
      (e) => {
        if (!graph) return;
        e.preventDefault();
        const hit = clientToContentUV(e.clientX, e.clientY);
        const next = Math.max(1, Math.min(6, viewZoom * Math.exp(-e.deltaY * 0.002)));
        setGrainZoom(next, hit.u, hit.v);
      },
      { passive: false }
    );

    function moveLoupe(cx, cy) {
      if (!graph) return;
      const pt = graph.clientToImage(cx, cy);
      if (dragKind === 'wiper') {
        const p = graph.presentRect;
        const minDim = Math.max(1, Math.min(p.w, p.h));
        const dx = ((pt.u - loupe.x) * p.w) / minDim;
        loupe.split = Math.max(0, Math.min(1, (dx + loupe.radius) / (2 * loupe.radius)));
        loupeWiper.value = String(loupe.split);
      } else {
        loupe.x = Math.max(0.02, Math.min(0.98, pt.u));
        loupe.y = Math.max(0.02, Math.min(0.98, pt.v));
      }
      renderPreview();
    }

    async function syncPreviewSurface() {
      if (!isReel) return;
      if (showVideoPlayer && currentItem.blobs?.developed) {
        if (videoUrl) URL.revokeObjectURL(videoUrl);
        const blob = await storage.getBlob(currentItem.blobs.developed);
        if (blob) {
          videoUrl = URL.createObjectURL(blob);
          videoEl.src = videoUrl;
          videoEl.hidden = false;
          canvasEl.hidden = true;
          loupeBar.hidden = true;
          viewBar.hidden = true;
          devBar.hidden = true;
          zoomHint.hidden = true;
          viewToggleBtn.textContent = 'Live Frame Grade';
          videoEl.play().catch(() => {});
          return;
        }
      }
      showVideoPlayer = false;
      videoEl.pause();
      videoEl.hidden = true;
      canvasEl.hidden = false;
      loupeBar.hidden = false;
      viewBar.hidden = false;
      zoomHint.hidden = false;
      syncDevUI();
      if (viewToggleBtn) viewToggleBtn.textContent = 'Play Reel';
      renderPreview();
    }

    // Build Non-Destructive Controls Sidebar
    const controlsBox = h('div', { class: 'redev-controls' });
    const mods = activeModules(buildState());

    const slider = (obj, key, spec) =>
      createDetentSlider({
        ...spec,
        value: obj[key] ?? spec.defaultValue,
        audio,
        onChange: (v) => {
          obj[key] = v;
          renderPreview();
        },
      }).el;

    if (mods.includes('film35')) {
      working.film = { ...createInitialState().film, ...(working.film || {}) };
      const f = working.film;
      controlsBox.appendChild(
        createSection('35mm Film', null, [
          createSegmentedBank({
            options: Object.values(FILM_STOCKS).map((s) => ({ value: s.id, label: s.short })),
            value: f.stock,
            audio,
            onChange: (v) => {
              f.stock = v;
              renderPreview();
            },
          }).el,
          createSegmentedBank({
            options: [
              { value: '3:2', label: '3:2' },
              { value: '1:1', label: '1:1' },
              { value: '4:3', label: '4:3' },
              { value: '2.39:1', label: '2.39' },
            ],
            value: f.aspect || '3:2',
            audio,
            onChange: (v) => {
              f.aspect = v;
              renderPreview();
            },
          }).el,
          createSegmentedBank({
            options: [
              { value: 'off', label: 'No Date' },
              { value: 'classic', label: "'YY MM DD" },
              { value: 'us', label: "MM DD 'YY" },
            ],
            value: f.dateStamp || 'off',
            audio,
            onChange: (v) => {
              f.dateStamp = v;
              renderPreview();
            },
          }).el,
          slider(f, 'scanExposure', { label: 'Exposure', min: -2.5, max: 2.5, step: 0.1, defaultValue: 0, format: (v) => `${formatEV(v)} EV` }),
          slider(f, 'scanTemp', { label: 'Temperature', min: 3200, max: 9500, step: 100, defaultValue: 6504, format: (v) => `${Math.round(v / 100) * 100}K` }),
          slider(f, 'scanTint', { label: 'Tint', min: -60, max: 60, step: 2, defaultValue: 0, format: (v) => `${v > 0 ? '+' : ''}${Math.round(v)}` }),
          slider(f, 'halation', { label: 'Halation', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'bloom', { label: 'Pro-Mist Bloom', min: 0, max: 1.5, step: 0.05, defaultValue: 0.25, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'grainSize', { label: 'Grain Size', min: 0.5, max: 2.2, step: 0.05, defaultValue: 1, format: (v) => `${v.toFixed(2)}×` }),
          slider(f, 'grainAmount', { label: 'Grain Amount', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'vignette', { label: 'Lens Vignette', min: 0, max: 1.5, step: 0.05, defaultValue: 0.35, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'chromaFringe', { label: 'Chromatic Fringe', min: 0, max: 1.5, step: 0.05, defaultValue: 0.18, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'lightLeak', { label: 'Light Leak', min: 0, max: 1.5, step: 0.05, defaultValue: 0, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'crosstalk', { label: 'Color Crosstalk', min: 0, max: 1.8, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(f, 'cast', { label: 'Tungsten Cast', min: 0, max: 1.5, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          createToggleSwitch({
            label: '35mm Film Border',
            checked: !!f.border,
            audio,
            onChange: (v) => {
              f.border = v;
              renderPreview();
            },
          }).el,
        ])
      );
    }

    if (mods.includes('super8')) {
      working.super8 = { ...createInitialState().super8, ...(working.super8 || {}) };
      const s8 = working.super8;
      controlsBox.appendChild(
        createSection('Super 8', null, [
          createSegmentedBank({
            options: Object.values(SUPER8_STOCKS).map((s) => ({ value: s.id, label: s.short })),
            value: s8.stock,
            audio,
            onChange: (v) => {
              s8.stock = v;
              renderPreview();
            },
          }).el,
          createSegmentedBank({
            options: Object.values(SUPER8_FRAMING).map((f) => ({ value: f.id, label: f.id === 'standard' ? '4:3' : f.id === 'overscan' ? 'Overscan' : 'Strip' })),
            value: s8.framing,
            audio,
            onChange: (v) => {
              s8.framing = v;
              renderPreview();
            },
          }).el,
          slider(s8, 'scanExposure', { label: 'Exposure', min: -2.5, max: 2.5, step: 0.1, defaultValue: 0, format: (v) => `${formatEV(v)} EV` }),
          slider(s8, 'scanTemp', { label: 'Temperature', min: 3200, max: 9500, step: 100, defaultValue: 6504, format: (v) => `${Math.round(v / 100) * 100}K` }),
          slider(s8, 'scanTint', { label: 'Tint', min: -60, max: 60, step: 2, defaultValue: 0, format: (v) => `${v > 0 ? '+' : ''}${Math.round(v)}` }),
          slider(s8, 'weave', { label: 'Gate Weave', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(s8, 'flicker', { label: 'Shutter Flicker', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${(v * 1.5).toFixed(1)}%` }),
          slider(s8, 'halation', { label: 'Gate Halation', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(s8, 'grainAmount', { label: 'Grain Amount', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(s8, 'dust', { label: 'Dust & Scratches', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          createToggleSwitch({
            label: 'Motor Hum in Audio',
            checked: !!s8.motorHum,
            audio,
            onChange: (v) => {
              s8.motorHum = v;
            },
          }).el,
        ])
      );
    }

    if (mods.includes('vidicon')) {
      working.vidicon = { ...createInitialState().vidicon, ...(working.vidicon || {}) };
      const vt = working.vidicon;
      controlsBox.appendChild(
        createSection('Vidicon Tube', null, [
          createSegmentedBank({
            options: Object.values(VIDICON_TUBES).map((t) => ({ value: t.id, label: t.id === 'new' ? 'New' : t.id === 'aged' ? 'Aged' : 'Vivid' })),
            value: vt.aging,
            audio,
            onChange: (v) => {
              vt.aging = v;
              renderPreview();
            },
          }).el,
          createSegmentedBank({
            options: Object.values(VIDICON_WB).map((w) => ({ value: w.id, label: w.id === 'indoor' ? 'Indoor 3200K' : 'Outdoor 5600K' })),
            value: vt.wb,
            audio,
            onChange: (v) => {
              vt.wb = v;
              renderPreview();
            },
          }).el,
          slider(vt, 'lag', { label: 'Comet Trails', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(vt, 'burn', { label: 'Purple Burn-In', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(vt, 'chromaLag', { label: 'Chroma Lag', min: 0, max: 2.5, step: 0.05, defaultValue: 1, format: (v) => `${v.toFixed(2)}×` }),
          slider(vt, 'saturation', { label: 'Saturation', min: 0, max: 2, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(vt, 'scanlines', { label: 'Scanlines', min: 0, max: 1.8, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
          slider(vt, 'noise', { label: 'Tube Noise', min: 0, max: 2.5, step: 0.05, defaultValue: 1, format: (v) => `${Math.round(v * 100)}%` }),
        ])
      );
    }

    // Footer Commit & Full-Resolution Export Buttons
    const bakeBtn = h(
      'button',
      {
        type: 'button',
        class: 'fw-btn fw-btn--primary',
        onClick: async () => {
          if (baking) return;
          baking = true;
          bakeBtn.disabled = true;
          bakeBtn.textContent = 'Developing 0%…';
          try {
            const updated = await queue.redevelop(currentItem.id, cloneParams(working), {
              onProgress: (p) => {
                bakeBtn.textContent = `Developing ${Math.round(p * 100)}%…`;
              },
            });
            currentItem = updated;
            onSaved?.(updated);
            studio.toast('Saved full-resolution re-development', 'info');
          } finally {
            baking = false;
            bakeBtn.disabled = false;
            bakeBtn.textContent = 'Save Re-Develop';
          }
        },
      },
      'Save Re-Develop'
    );

    const exportDevBtn = h(
      'button',
      {
        type: 'button',
        class: 'fw-btn',
        onClick: async () => {
          const key = currentItem.blobs?.developed;
          if (!key) {
            studio.toast('Save re-development first to export', 'warn');
            return;
          }
          const blob = await storage.getBlob(key);
          if (!blob) return;
          const ext = key.split('.').pop() || 'png';
          downloadBlob(blob, `kodia-${currentItem.id}.${ext}`);
        },
      },
      isReel ? 'Export Video' : 'Export PNG'
    );

    const exportRawBtn = h(
      'button',
      {
        type: 'button',
        class: 'fw-btn',
        onClick: async () => {
          const key = currentItem.blobs?.raw;
          const blob = key ? await storage.getBlob(key) : null;
          if (!blob) return;
          const ext = key.split('.').pop() || 'png';
          downloadBlob(blob, `kodia-${currentItem.id}-raw.${ext}`);
        },
      },
      'Export Raw'
    );

    const sidebar = h(
      'aside',
      { class: 'redev-sidebar' },
      controlsBox,
      h('div', { class: 'redev-footer' }, bakeBtn, h('div', { class: 'action-row' }, exportDevBtn, exportRawBtn))
    );

    container.append(header, h('div', { class: 'redev-stage' }, previewPane, sidebar));

    // Boot dedicated WebGL2 preview context and upload the preserved raw negative (or first clip frame)
    try {
      gpu = new GLContext(canvasEl);
      library = new ProgramLibrary(gpu.gl);
      registerShaders(library);
      pool = new RenderTargetPool(gpu);
      graph = new RenderGraph(gpu, pool, library, { label: 'redevelop' });

      const rawBlob = await storage.getBlob(item.blobs.raw);
      if (!rawBlob) throw new Error('Raw source blob not found');

      if (isReel) {
        const fs = await FrameSource.open(rawBlob, { knownDuration: item.duration || 1 });
        const vid = await fs.frameAt(Math.min(0.25, fs.duration * 0.25));
        srcTex = gpu.createTexture({ width: 1, height: 1, format: 'srgb8', filter: 'linear', renderable: false });
        const up = gpu.uploadSource(srcTex, vid, { srgb: true });
        srcMeta = { width: fs.width, height: fs.height, linear: false, needsSrgbDecode: !!up?.needsSrgbDecode };
        fs.dispose();
      } else if (item.rawIsDNG || /\.dng$/i.test(item.blobs.raw)) {
        const raw = decodeDNG(await rawBlob.arrayBuffer(), { maxEdge: 2048 });
        srcTex = gpu.createTexture({ width: 1, height: 1, format: 'rgba16f', filter: 'linear', renderable: false });
        gpu.uploadSource(srcTex, raw, { srgb: false });
        srcMeta = { width: raw.width, height: raw.height, linear: true };
      } else {
        const bmp = await createImageBitmap(rawBlob);
        srcTex = gpu.createTexture({ width: 1, height: 1, format: 'srgb8', filter: 'linear', renderable: false });
        gpu.uploadSource(srcTex, bmp, { srgb: true });
        srcMeta = { width: bmp.width, height: bmp.height, linear: false };
        bmp.close?.();
      }

      if (item.blobs.charge) chargeSnap = await storage.getFloat(item.blobs.charge);
      if (item.blobs.burn) burnSnap = await storage.getFloat(item.blobs.burn);

      if (isReel && item.blobs?.developed) {
        showVideoPlayer = true;
        await syncPreviewSurface();
      } else {
        renderPreview();
      }

      if (viewMode === 'develop' && !showVideoPlayer) {
        if (isPending) {
          const syncPending = async () => {
            if (!gpu || !currentItem || viewMode !== 'develop') return;
            const fresh = await storage.get('items', currentItem.id);
            if (!fresh) return;
            currentItem = fresh;
            if (fresh.status === 'ready') {
              clearInterval(devSyncTimer);
              devSyncTimer = 0;
              statusBadge.textContent = 'Non-destructive edit';
              if (devFastBtn) devFastBtn.replaceWith(devReplayBtn);
              playDevelopAnimation(Math.min(developPhase, 0.56));
              return;
            }
            const now = Date.now();
            const dur = Math.max(1, fresh.developDurationMs || 20000);
            const rem = Math.max(0, (fresh.developReadyAt ?? now) - now);
            // Emerge smoothly into crisp backlit orange-mask 35mm negative (0.05..0.56) while steeping
            developPhase = Math.max(0.06, Math.min(0.56, 0.06 + (1 - rem / dur) * 0.5));
            syncDevUI();
            renderPreview();
          };
          syncPending();
          devSyncTimer = setInterval(syncPending, 120);
        } else {
          playDevelopAnimation(0);
        }
      }
    } catch (err) {
      console.error('[redevelop] preview init failed', err);
      studio.toast(`PREVIEW ERROR — ${err.message}`, 'error');
    }
  }

  return { open, close, isOpen: () => !container.hidden };
}
