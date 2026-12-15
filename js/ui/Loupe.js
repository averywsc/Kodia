/**
 * AANALOG STUDIO — 400% Grain Microscope Loupe HUD & Pointer Controller
 *
 * Interactive floating microscope control bar inside the viewfinder:
 *  - Magnification selector: 200% · 300% · 400%
 *  - Live Split-Screen Raw vs. Developed wiper slider (0..1)
 *  - Direct canvas hit-testing so dragging the lens moves the focal center while grabbing the
 *    amber wiper line slides the Raw|Developed comparison right inside the magnifying glass.
 */
import { h } from './dom.js';

export function mountLoupeHUD(studio, overlayEl) {
  const { store, audio } = studio;

  const zoomBtns = new Map();
  const zooms = [
    { val: 2, label: '200%' },
    { val: 3, label: '300%' },
    { val: 4, label: '400%' },
  ];

  const wiperInput = h('input', {
    type: 'range',
    class: 'vf-loupe-hud__wiper',
    min: '0',
    max: '1',
    step: '0.01',
    value: String(store.get('loupe.split')),
    'aria-label': 'Raw vs Developed wiper',
  });
  wiperInput.addEventListener('input', () => {
    store.set('loupe.split', parseFloat(wiperInput.value));
  });

  const hud = h(
    'div',
    { class: 'vf-loupe-hud', hidden: true },
    h('span', { class: 'vf-loupe-hud__tag vf-loupe-hud__lead' }, 'Loupe'),
    ...zooms.map((z) => {
      const btn = h(
        'button',
        {
          type: 'button',
          class: 'vf-loupe-hud__btn',
          onClick: () => {
            audio.playSwitchDetent(1.05);
            store.set('loupe.zoom', z.val);
          },
        },
        z.label
      );
      zoomBtns.set(z.val, btn);
      return btn;
    }),
    h('span', { class: 'vf-loupe-hud__tag' }, 'Raw'),
    wiperInput,
    h('span', { class: 'vf-loupe-hud__tag', style: { color: 'var(--accent)' } }, 'Film'),
    h(
      'button',
      {
        type: 'button',
        class: 'vf-loupe-hud__btn',
        title: 'Close Loupe',
        onClick: () => {
          audio.playSwitchDetent(0.85);
          store.set('loupe.enabled', false);
        },
      },
      '×'
    )
  );

  // Prevent clicks on the HUD from triggering viewfinder tap-to-focus
  hud.addEventListener('pointerdown', (e) => e.stopPropagation());
  overlayEl.appendChild(hud);

  const render = () => {
    const lp = store.get('loupe');
    hud.hidden = !lp.enabled;
    for (const [v, b] of zoomBtns) b.classList.toggle('is-active', Math.abs(lp.zoom - v) < 0.1);
    if (document.activeElement !== wiperInput) wiperInput.value = String(lp.split);
  };

  store.subscribe('loupe', render);
  render();

  /**
   * Determine if a pointer at (clientX, clientY) hits the vertical split wiper line inside
   * the circular lens, returning 'wiper' or 'lens'.
   */
  function hitTest(clientX, clientY) {
    const lp = store.get('loupe');
    const pt = studio.graph.clientToImage(clientX, clientY);
    const p = studio.graph.presentRect;
    const minDim = Math.max(1, Math.min(p.w, p.h));
    const dx = ((pt.u - lp.x) * p.w) / minDim;
    const dy = ((pt.v - lp.y) * p.h) / minDim;
    const dist = Math.hypot(dx, dy);
    const r = lp.radius;
    const wiperX = -r + 2 * r * lp.split;
    if (dist <= r && Math.abs(dx - wiperX) < 0.028) return 'wiper';
    return 'lens';
  }

  function dragTo(mode, clientX, clientY) {
    const lp = store.get('loupe');
    const pt = studio.graph.clientToImage(clientX, clientY);
    if (mode === 'wiper') {
      const p = studio.graph.presentRect;
      const minDim = Math.max(1, Math.min(p.w, p.h));
      const dx = ((pt.u - lp.x) * p.w) / minDim;
      const r = lp.radius;
      const split = Math.max(0, Math.min(1, (dx + r) / (2 * r)));
      store.set('loupe.split', split);
    } else {
      store.merge('loupe', {
        x: Math.max(0.02, Math.min(0.98, pt.u)),
        y: Math.max(0.02, Math.min(0.98, pt.v)),
      });
    }
  }

  return { hitTest, dragTo };
}
