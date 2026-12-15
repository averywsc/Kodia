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
  let showVideoPlayer = false;
  let videoUrl = null;
  let baking = false;
  let canvasEl = null;

  function disposePreview() {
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
      app: { ...base.app, core: working.core || 'film', view: 'positive' },
      camera: { ...base.camera, ...(working.camera || {}), exposureLock: false, aeLockMode: 'none' },
      film: { ...base.film, ...(working.film || {}) },
      super8: { ...base.super8, ...(working.super8 || {}) },
      vidicon: { ...base.vidicon, ...(working.vidicon || {}) },
      matrix: { ...base.matrix, ...(working.matrix || {}) },
      loupe: { ...loupe },
    });
  }

  function renderPreview() {
    if (!gpu || !graph || !srcTex || showVideoPlayer) return;
    gpu.resizeCanvasToDisplay(2);
    const state = buildState();
    const sig = pipelineSignature(state, { mode: 'develop', lite: false });

    if (sig !== pipeSig || !pipeline) {
      graph.reset();
      pipeline = buildPipeline(graph, state, { mode: 'develop', lite: false, caps: gpu.caps });
      graph.keep(pipeline.final, pipeline.raw);
      graph.compile();
      pipeSig = sig;
    }

    const maxEdge = Math.min(1440, gpu.caps.maxTextureSize);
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

  async function open(item) {
    disposePreview();
    currentItem = item;
    working = cloneParams(item.params);
    loupe = { enabled: false, x: 0.5, y: 0.5, zoom: 4, radius: 0.2, split: 0.5 };
    const isReel = item.kind === 'reel' || item.kind === 'video';
    showVideoPlayer = false;

    clear(container);
    container.hidden = false;

    const statusBadge = h('span', { class: 'lt-subtitle' }, 'Non-destructive edit');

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
      h('div', { class: 'lt-header__left' }, closeBtn, h('span', { class: 'lt-title' }, `Re-Develop · ${item.name}`), statusBadge),
      h('div', { class: 'lt-header__right' }, viewToggleBtn)
    );

    // Preview Stage with Interactive 400% Grain Microscope Loupe
    canvasEl = h('canvas', { class: 'redev-canvas' });
    const videoEl = h('video', { class: 'redev-video', controls: true, loop: true, playsinline: true, hidden: true });

    const loupeToggleBtn = h(
      'button',
      {
        type: 'button',
        class: 'vf-loupe-hud__btn',
        'aria-pressed': 'false',
        onClick: () => {
          audio.playSwitchDetent(1.05);
          loupe.enabled = !loupe.enabled;
          loupeToggleBtn.classList.toggle('is-active', loupe.enabled);
          loupeToggleBtn.setAttribute('aria-pressed', String(loupe.enabled));
          loupeToggleBtn.textContent = loupe.enabled ? 'Loupe 400% On' : 'Loupe 400%';
          renderPreview();
        },
      },
      'Loupe 400%'
    );
    const loupeWiper = h('input', {
      type: 'range',
      class: 'vf-loupe-hud__wiper',
      min: '0',
      max: '1',
      step: '0.01',
      value: '0.5',
      'aria-label': 'Split-screen Raw vs Developed wiper',
    });
    loupeWiper.addEventListener('input', () => {
      if (!loupe.enabled) {
        loupe.enabled = true;
        loupeToggleBtn.classList.add('is-active');
        loupeToggleBtn.setAttribute('aria-pressed', 'true');
        loupeToggleBtn.textContent = 'Loupe 400% On';
      }
      loupe.split = parseFloat(loupeWiper.value);
      renderPreview();
    });

    const loupeBar = h(
      'div',
      { class: 'redev-loupe-bar' },
      loupeToggleBtn,
      h('span', { class: 'vf-loupe-hud__tag' }, 'Raw'),
      loupeWiper,
      h('span', { class: 'vf-loupe-hud__tag', style: { color: 'var(--accent)' } }, 'Film')
    );

    const previewPane = h('div', { class: 'redev-preview' }, canvasEl, videoEl, loupeBar);

    // Drag inside preview pane to position the 400% Grain Microscope Loupe or slide its wiper
    let dragKind = null;
    canvasEl.addEventListener('pointerdown', (e) => {
      if (!loupe.enabled || !graph) return;
      canvasEl.setPointerCapture?.(e.pointerId);
      const pt = graph.clientToImage(e.clientX, e.clientY);
      const p = graph.presentRect;
      const minDim = Math.max(1, Math.min(p.w, p.h));
      const dx = ((pt.u - loupe.x) * p.w) / minDim;
      const wiperX = -loupe.radius + 2 * loupe.radius * loupe.split;
      dragKind = Math.abs(dx - wiperX) < 0.03 ? 'wiper' : 'lens';
      moveLoupe(e.clientX, e.clientY);
    });
    canvasEl.addEventListener('pointermove', (e) => {
      if (!dragKind) return;
      moveLoupe(e.clientX, e.clientY);
    });
    const endDrag = () => {
      dragKind = null;
    };
    canvasEl.addEventListener('pointerup', endDrag);
    canvasEl.addEventListener('pointercancel', endDrag);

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
          viewToggleBtn.textContent = 'LIVE GPU FRAME GRADE';
          videoEl.play().catch(() => {});
          return;
        }
      }
      showVideoPlayer = false;
      videoEl.pause();
      videoEl.hidden = true;
      canvasEl.hidden = false;
      loupeBar.hidden = false;
      if (viewToggleBtn) viewToggleBtn.textContent = 'PLAY DEVELOPED REEL';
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

      renderPreview();
    } catch (err) {
      console.error('[redevelop] preview init failed', err);
      studio.toast(`PREVIEW ERROR — ${err.message}`, 'error');
    }
  }

  return { open, close, isOpen: () => !container.hidden };
}
