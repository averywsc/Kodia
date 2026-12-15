/**
 * AANALOG STUDIO — Interactive Viewfinder Gesture Controller
 *
 *  - Single tap: Tap-to-focus & tap-to-meter at the exact optical point
 *  - Press-and-hold (420ms): Locks independent Focus & Exposure (AF-L / AE-L)
 *  - Vertical drag while locked: Smooth EV compensation (-3 .. +3 EV) with live ruler
 *  - Two-finger pinch / mouse wheel: Smooth optical + digital zoom
 *  - Grain Microscope Loupe active: Drag lens anywhere or grab the Raw|Dev wiper directly
 *  - Drag-and-drop: Drop RAW DNG / photo / video files directly onto the viewfinder
 */

export function mountViewfinder(studio, vfEl, { osd, loupe }) {
  const { store, camera, audio } = studio;

  const pointers = new Map();
  let holdTimer = 0;
  let primaryId = null;
  let startX = 0;
  let startY = 0;
  let startEV = 0;
  let mode = 'idle'; // 'idle' | 'pending' | 'ev-drag' | 'loupe-lens' | 'loupe-wiper' | 'pinch'
  let pinchStartDist = 0;
  let pinchStartZoom = 1;

  const frameEl = vfEl.querySelector('.vf-frame') || vfEl;
  const localCSS = (e) => {
    const r = frameEl.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  vfEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('button, input, .vf-loupe-hud, .vf-video-bar, .vf-lens-bar, .stock-rail')) return;
    vfEl.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-finger pinch zoom
    if (pointers.size === 2) {
      clearTimeout(holdTimer);
      mode = 'pinch';
      const [a, b] = Array.from(pointers.values());
      pinchStartDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      pinchStartZoom = store.get('camera.zoom') || 1;
      return;
    }

    if (pointers.size > 1) return;
    primaryId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    startEV = store.get('camera.ev') || 0;

    // 400% Grain Microscope Loupe takes pointer priority when active
    if (store.get('loupe.enabled')) {
      const hit = loupe.hitTest(e.clientX, e.clientY);
      mode = hit === 'wiper' ? 'loupe-wiper' : 'loupe-lens';
      loupe.dragTo(hit, e.clientX, e.clientY);
      return;
    }

    mode = 'pending';
    const css = localCSS(e);

    // Press-and-hold (420ms) engages independent AF + AE lock
    clearTimeout(holdTimer);
    holdTimer = setTimeout(async () => {
      if (mode !== 'pending') return;
      const pt = studio.graph.clientToImage(startX, startY);
      const sx = Math.max(0, Math.min(1, pt.u));
      const sy = Math.max(0, Math.min(1, 1 - pt.v)); // GL bottom-left -> sensor top-left
      await camera.focusAt(sx, sy);
      await camera.meterAt(sx, sy);
      await camera.setLocks(true);
      audio.playSwitchDetent(1.3);
      osd.showReticleAt(css.x, css.y, { locked: true, tag: 'AF / AE Locked', persist: true });
      studio.toast('Focus & exposure locked — drag vertically to adjust EV', 'info');
    }, 420);
  });

  vfEl.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (mode === 'pinch' && pointers.size >= 2) {
      const [a, b] = Array.from(pointers.values());
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      camera.setZoom(pinchStartZoom * (dist / pinchStartDist), { glide: false });
      return;
    }

    if (e.pointerId !== primaryId) return;

    if (mode === 'loupe-lens' || mode === 'loupe-wiper') {
      loupe.dragTo(mode === 'loupe-wiper' ? 'wiper' : 'lens', e.clientX, e.clientY);
      return;
    }

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    // Vertical drag adjusts EV compensation when locked (or on pronounced vertical swipe)
    if (mode === 'pending' && Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
      clearTimeout(holdTimer);
      if (store.get('camera.exposureLock') || store.get('camera.focusLock') || Math.abs(dy) > 22) {
        mode = 'ev-drag';
      }
    }

    if (mode === 'ev-drag') {
      const deltaEV = (-dy / 160) * 3.0;
      const snapped = Math.round((startEV + deltaEV) * 3) / 3;
      camera.setEV(snapped);
      const css = localCSS({ clientX: startX, clientY: startY });
      const locked = store.get('camera.focusLock') || store.get('camera.exposureLock');
      osd.showReticleAt(css.x, css.y, { locked, tag: locked ? 'AF / AE Locked' : 'Exposure', evDrag: true, persist: locked });
    }
  });

  const endPointer = async (e) => {
    pointers.delete(e.pointerId);
    if (e.pointerId !== primaryId) {
      if (pointers.size < 2 && mode === 'pinch') mode = 'idle';
      return;
    }
    clearTimeout(holdTimer);

    if (mode === 'pending') {
      const moved = Math.hypot(e.clientX - startX, e.clientY - startY);
      if (moved < 10) {
        // Quick tap: unlock if currently locked, else tap-to-focus & meter
        if (store.get('camera.focusLock') || store.get('camera.exposureLock')) {
          await camera.setLocks(false);
          audio.playSwitchDetent(0.85);
          osd.hideReticle();
          studio.toast('Focus & exposure unlocked', 'info');
        } else {
          const pt = studio.graph.clientToImage(e.clientX, e.clientY);
          if (pt.inside) {
            const sx = pt.u;
            const sy = 1 - pt.v;
            const css = localCSS(e);
            audio.playSwitchDetent(1.0);
            osd.showReticleAt(css.x, css.y, { locked: false, tag: 'Focus' });
            await camera.focusAt(sx, sy);
            await camera.meterAt(sx, sy);
          }
        }
      }
    } else if (mode === 'ev-drag' && !store.get('camera.focusLock') && !store.get('camera.exposureLock')) {
      const css = localCSS({ clientX: startX, clientY: startY });
      osd.showReticleAt(css.x, css.y, { locked: false, tag: 'EV SET' });
    }

    primaryId = null;
    mode = 'idle';
  };

  vfEl.addEventListener('pointerup', endPointer);
  vfEl.addEventListener('pointercancel', endPointer);

  // Smooth desktop mouse wheel zoom
  vfEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (store.get('loupe.enabled')) {
        const cur = store.get('loupe.zoom');
        const next = Math.max(1.5, Math.min(6.0, cur - Math.sign(e.deltaY) * 0.5));
        store.set('loupe.zoom', next);
        return;
      }
      const cur = store.get('camera.zoom') || 1;
      const factor = Math.exp(-e.deltaY * 0.0016);
      camera.setZoom(cur * factor, { glide: true });
    },
    { passive: false }
  );

  // Drag-and-drop external RAW / JPEG / PNG / MP4 / MOV directly onto the viewfinder
  vfEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    vfEl.classList.add('is-dragover');
  });
  vfEl.addEventListener('dragleave', () => vfEl.classList.remove('is-dragover'));
  vfEl.addEventListener('drop', (e) => {
    e.preventDefault();
    vfEl.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.length) {
      studio.importer.importFiles(e.dataTransfer.files);
    }
  });
}
