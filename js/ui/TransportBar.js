/**
 * KODIA — Adaptive Bottom Camera Control Dock (#hud-bottom)
 *
 *  Desktop (> 900px):
 *   - Left:   Source pill (Camera · Scene · Import, plus Flip when camera is active)
 *   - Center: Smooth zoom pill (− 1.0× +) · Iconic Brass-Ring Shutter · Snap (cine modes)
 *   - Right:  Quiet pill toggles (Negative · BLC · Compare · Loupe · Darkroom)
 *
 *  Mobile / Tablet (<= 900px):
 *   - Row 1: Smooth scrollable utility pill strip (Camera · Scene · Import · Flip · Neg · BLC · Compare · Loupe · Snap)
 *   - Row 2: Native 3-column camera grip (Zoom left · Dead-center 60px Shutter · Darkroom right)
 */
import { activeModules } from '../cores/Pipeline.js';
import { h } from './dom.js';

export function mountTransportBar(studio, container) {
  const { store, camera, audio } = studio;

  const makeKey = (label, { onClick, extraClass = '', title = '' } = {}) => {
    const labelEl = h('span', null, label);
    const btn = h(
      'button',
      {
        type: 'button',
        class: `hw-key${extraClass ? ` ${extraClass}` : ''}`,
        title: title || label,
        onClick: () => {
          audio.unlock();
          audio.playSwitchDetent(1.0);
          onClick?.();
        },
      },
      labelEl
    );
    return { btn, labelEl };
  };

  // ── Source Switcher ──
  const camKey = makeKey('Camera', {
    title: 'Use live camera',
    onClick: async () => {
      if (camera.active) {
        studio.useCamera();
        return;
      }
      try {
        await camera.start({ audio: true });
        studio.useCamera();
      } catch (err) {
        studio.toast(err.userMessage ?? err.message, 'warn');
      }
    },
  });

  const sceneKey = makeKey('Scene', {
    title: 'Switch between live HDR Night Scene and Studio Chart',
    onClick: () => {
      if (store.get('app.source') === 'pattern') {
        const next = store.get('app.chartMode') ? 0 : 1;
        store.set('app.chartMode', next);
        studio.toast(next ? 'Switched to Studio Calibration Chart' : 'Switched to HDR Night Scene', 'info');
      } else {
        studio.usePattern();
      }
    },
  });

  const importKey = makeKey('Import', {
    title: 'Import DNG RAW, photo, or video',
    onClick: () => document.getElementById('import-input')?.click(),
  });

  const flipKey = makeKey('Flip', {
    title: 'Flip front / rear camera',
    onClick: () => camera.switchFacing().catch((err) => studio.toast(err.userMessage ?? err.message, 'warn')),
  });

  const sourceCluster = h('div', { class: 'source-cluster' }, camKey.btn, sceneKey.btn, importKey.btn);

  // ── Zoom Pill · Iconic Shutter · Still Snap ──
  const zoomValEl = h(
    'button',
    {
      type: 'button',
      class: 'zoom-rocker__val',
      title: 'Tap to cycle 1× · 2× · 4× · 8× telephoto',
      style: { background: 'transparent', border: 0, cursor: 'pointer', padding: 0 },
      onClick: () => {
        audio.unlock();
        audio.playSwitchDetent(1.05);
        const steps = store.get('camera.hasUltraWide') ? [0.5, 1, 2, 4, 8] : [1, 2, 4, 8];
        const cur = store.get('camera.zoom') || 1;
        const next = steps.find((s) => s > cur + 0.15) ?? steps[0];
        camera.setLens(next);
      },
    },
    '1.0×'
  );
  const bindRocker = (btn, dir) => {
    const start = (e) => {
      e.preventDefault();
      audio.unlock();
      audio.playSwitchDetent(dir > 0 ? 1.1 : 0.9);
      camera.zoomRocker(dir);
    };
    const stop = () => camera.zoomRocker(0);
    btn.addEventListener('pointerdown', start);
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('pointercancel', stop);
  };
  const wideBtn = h('button', { type: 'button', class: 'zoom-rocker__btn', title: 'Zoom out (hold)' }, '−');
  const teleBtn = h('button', { type: 'button', class: 'zoom-rocker__btn', title: 'Zoom in (hold)' }, '+');
  bindRocker(wideBtn, -1);
  bindRocker(teleBtn, +1);
  const zoomRocker = h('div', { class: 'zoom-rocker' }, wideBtn, zoomValEl, teleBtn);

  const shutterBtn = h(
    'button',
    {
      type: 'button',
      class: 'shutter-btn',
      'aria-label': 'Shutter',
      title: 'Take Photo / Record (Space)',
      onClick: () => {
        audio.unlock();
        studio.shutter();
      },
    },
    h('span', { class: 'shutter-btn__dish' })
  );

  const snapKey = makeKey('Snap', {
    title: 'Capture still photo (keeps live Vidicon comet trails)',
    onClick: () => studio.capture.captureStill(),
  });

  // ── Quick Toggles & Darkroom ──
  const negKey = makeKey('Negative', {
    extraClass: 'hw-key--cyan',
    title: 'Toggle live negative preview (N)',
    onClick: () => studio.toggleView(),
  });

  const blcKey = makeKey('BLC', {
    extraClass: 'hw-key--cyan',
    title: 'Backlight compensation +1.5 EV (B)',
    onClick: () => camera.setBLC(!store.get('camera.blc')),
  });

  const compareKey = makeKey('Compare', {
    title: 'Full-frame Raw vs Kodia split-screen (C)',
    onClick: () => {
      const next = !store.get('app.compare');
      if (next) store.set('loupe.enabled', false);
      store.set('app.compare', next);
    },
  });

  const loupeKey = makeKey('Loupe', {
    title: '400% grain microscope (L)',
    onClick: () => {
      const next = !store.get('loupe.enabled');
      if (next) store.set('app.compare', false);
      store.set('loupe.enabled', next);
    },
  });

  const queueBadge = h('span', { class: 'hw-key__badge', hidden: true }, '0');
  const thumbImg = h('img', { class: 'darkroom-thumb__img', alt: '', hidden: true });
  const darkroomBtn = h(
    'button',
    {
      type: 'button',
      class: 'darkroom-thumb-btn',
      title: 'Open Darkroom Light Table (Tab)',
      onClick: () => {
        audio.unlock();
        audio.playSwitchDetent(1.0);
        studio.setMode(store.get('app.mode') === 'lighttable' ? 'capture' : 'lighttable');
      },
    },
    thumbImg,
    h('span', { style: { paddingLeft: '4px' } }, 'Darkroom'),
    queueBadge
  );

  async function refreshLastThumb() {
    try {
      const all = await studio.storage.getAll('items');
      const last = all[all.length - 1];
      const cartClips = studio.cartridges?.active?.clips || [];
      const lastClip = cartClips[cartClips.length - 1];
      const useClip = lastClip && (!last || (lastClip.createdAt ?? 0) >= (last.createdAt ?? 0));
      let key = null;
      if (useClip && lastClip.blobs?.thumb) {
        key = lastClip.blobs.thumb;
      } else {
        const isPending = last?.status === 'queued' || last?.status === 'developing';
        key = isPending
          ? (last?.blobs?.negThumb || last?.blobs?.thumb || (last?.kind === 'still' && !last?.rawIsDNG ? last?.blobs?.raw : null))
          : (last?.blobs?.thumb || last?.blobs?.developed || (last?.kind === 'still' && !last?.rawIsDNG ? last?.blobs?.raw : null));
      }
      if (!key) {
        thumbImg.hidden = true;
        return;
      }
      const url = await studio.storage.blobURL(key);
      if (url) {
        thumbImg.src = url;
        thumbImg.hidden = false;
      }
    } catch {
      /* ignore */
    }
  }
  studio.bus.on('capture:still', refreshLastThumb);
  studio.bus.on('capture:video', refreshLastThumb);
  studio.bus.on('capture:clip', refreshLastThumb);
  studio.bus.on('queue:ready', refreshLastThumb);
  studio.bus.on('storage:changed', (ev) => {
    if (ev?.store === 'items' || ev?.store === 'cartridges') refreshLastThumb();
  });
  refreshLastThumb();

  // ── Adaptive Desktop 1-Row vs Mobile 2-Row Camera Grip ──
  const leftBank = h('div', { class: 'transport-left' });
  const centerBank = h('div', { class: 'transport-center' });
  const rightBank = h('div', { class: 'transport-right' });

  const mobileStrip = h('div', { class: 'transport-strip' });
  const mobileMainLeft = h('div', { class: 'transport-main__left' });
  const mobileMainCenter = h('div', { class: 'transport-main__center' });
  const mobileMainRight = h('div', { class: 'transport-main__right' });
  const mobileMain = h('div', { class: 'transport-main' }, mobileMainLeft, mobileMainCenter, mobileMainRight);

  const mq = typeof matchMedia !== 'undefined' ? matchMedia('(max-width: 900px)') : { matches: false };

  function syncDockLayout() {
    if (mq.matches) {
      container.classList.add('is-mobile-dock');
      mobileStrip.replaceChildren(sourceCluster, flipKey.btn, negKey.btn, blcKey.btn, compareKey.btn, loupeKey.btn, snapKey.btn);
      mobileMainLeft.replaceChildren(zoomRocker);
      mobileMainCenter.replaceChildren(shutterBtn);
      mobileMainRight.replaceChildren(darkroomBtn);
      container.replaceChildren(mobileStrip, mobileMain);
    } else {
      container.classList.remove('is-mobile-dock');
      leftBank.replaceChildren(sourceCluster, flipKey.btn);
      centerBank.replaceChildren(zoomRocker, shutterBtn, snapKey.btn);
      rightBank.replaceChildren(negKey.btn, blcKey.btn, compareKey.btn, loupeKey.btn, darkroomBtn);
      container.replaceChildren(leftBank, centerBank, rightBank);
    }
  }

  mq.addEventListener?.('change', syncDockLayout);
  syncDockLayout();

  const render = () => {
    const s = store.state;
    const core = s.app.core;
    const mods = activeModules(s);
    const isCineShutter = core === 'super8' || core === 'vidicon' || (core === 'matrix' && !(mods.length === 1 && mods[0] === 'film35'));

    camKey.btn.classList.toggle('is-active', s.app.source === 'camera');
    sceneKey.btn.classList.toggle('is-active', s.app.source === 'pattern' || s.app.source === 'none');
    sceneKey.labelEl.textContent = s.app.chartMode ? 'Chart' : 'Scene';
    importKey.btn.classList.toggle('is-active', s.app.source === 'image' || s.app.source === 'video');
    flipKey.btn.hidden = !s.camera.active;

    zoomValEl.textContent = `${(s.camera.zoom || 1).toFixed(1)}×`;

    shutterBtn.classList.toggle('shutter-btn--cine', isCineShutter);
    shutterBtn.classList.toggle('is-recording', s.capture.recording);
    shutterBtn.disabled = s.capture.busy;
    snapKey.btn.hidden = !isCineShutter || s.capture.recording;

    negKey.btn.hidden = core !== 'film';
    negKey.btn.classList.toggle('is-active', s.app.view === 'negative');
    blcKey.btn.classList.toggle('is-active', s.camera.blc);
    compareKey.btn.classList.toggle('is-active', s.app.compare);
    loupeKey.btn.classList.toggle('is-active', s.loupe.enabled);
    darkroomBtn.classList.toggle('is-active', s.app.mode === 'lighttable');

    const pending = (s.queue.pending || 0) + (s.cartridge?.clips || 0);
    queueBadge.hidden = pending <= 0;
    queueBadge.textContent = String(pending);
  };

  store.subscribeMany(['app', 'camera', 'capture', 'cartridge', 'loupe', 'queue', 'matrix'], render);
  render();
}
