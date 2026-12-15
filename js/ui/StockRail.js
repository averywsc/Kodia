/**
 * KODIA — 1-Tap Quick Film Stock & Filter Switcher Rail (.stock-rail)
 *
 * Sits cleanly right beneath the optical viewfinder glass so users on mobile AND desktop can
 * switch 35mm stocks, Super 8 rolls, Vidicon tubes, or Signal Matrix chains in a single tap
 * without opening the inspector drawer.
 */
import { FILM_STOCKS, MATRIX_PATCHES, SUPER8_STOCKS, VIDICON_TUBES } from '../core/Presets.js';
import { clear, h } from './dom.js';

const CHIP_META = {
  // 35mm stocks
  liminal640t: { label: 'Liminal 640T', dot: 'linear-gradient(135deg, #e5a64b, #5cb9c7)' },
  impossible640t: { label: 'Impossible +1', dot: 'linear-gradient(135deg, #e5483f, #e59942)' },
  technoirbw: { label: 'Technoir B&W', dot: 'linear-gradient(135deg, #f2eee6, #5c626c)' },
  portra400: { label: 'Portrait 400', dot: 'linear-gradient(135deg, #f0c29e, #cf8a5e)' },
  gold200: { label: 'Gold 200', dot: 'linear-gradient(135deg, #f5c94c, #d47b26)' },
  velvia50: { label: 'Velvet 50', dot: 'linear-gradient(135deg, #4eb87d, #c94e88)' },
  aerochrome: { label: 'Aerochrome IR', dot: 'linear-gradient(135deg, #e0366c, #3d6fd6)' },
  // Super 8 stocks
  reverie100d: { label: 'Reverie 100D', dot: 'linear-gradient(135deg, #ecc052, #d47a2a)' },
  halide200t: { label: 'Halide 200T', dot: 'linear-gradient(135deg, #6ec4d2, #376d80)' },
  triax7266: { label: 'Triax B&W', dot: 'linear-gradient(135deg, #dedad2, #494e57)' },
  koda40: { label: 'Kodachrome 40', dot: 'linear-gradient(135deg, #e04c38, #e8b848)' },
  // Vidicon tubes
  new: { label: 'New 1982', dot: 'linear-gradient(135deg, #78c984, #3b7d4c)' },
  aged: { label: 'Aged 1978', dot: 'linear-gradient(135deg, #cf56dc, #e5a64b)' },
  anime: { label: 'Anime 1984', dot: 'linear-gradient(135deg, #6ec4d2, #e56bb4)' },
  // Matrix presets
  'tube-to-35': { label: 'Tube → 35mm', dot: 'linear-gradient(135deg, #cf56dc, #e5a64b)' },
  'tube-to-s8': { label: 'Tube → S8', dot: 'linear-gradient(135deg, #6ec4d2, #ecc052)' },
  's8-telecine': { label: 'S8 → Tube', dot: 'linear-gradient(135deg, #e04c38, #6ec4d2)' },
  's8-blowup': { label: 'S8 → 35mm', dot: 'linear-gradient(135deg, #ecc052, #e5483f)' },
  'full-chain': { label: 'Full Chain', dot: 'linear-gradient(135deg, #cf56dc, #4eb87d)' },
};

export function cycleActiveLook(studio, dir = 1) {
  const { store, audio } = studio;
  const s = store.state;
  const core = s.app.core;
  if (core === 'film') {
    const ids = Object.keys(FILM_STOCKS);
    const next = ids[(ids.indexOf(s.film.stock) + dir + ids.length) % ids.length];
    store.set('film.stock', next);
    audio.playSwitchDetent(dir > 0 ? 1.08 : 0.94);
  } else if (core === 'super8') {
    const ids = Object.keys(SUPER8_STOCKS);
    const next = ids[(ids.indexOf(s.super8.stock) + dir + ids.length) % ids.length];
    store.set('super8.stock', next);
    audio.playSwitchDetent(dir > 0 ? 1.08 : 0.94);
  } else if (core === 'vidicon') {
    const ids = Object.keys(VIDICON_TUBES);
    const next = ids[(ids.indexOf(s.vidicon.aging) + dir + ids.length) % ids.length];
    store.set('vidicon.aging', next);
    audio.playSwitchDetent(dir > 0 ? 1.08 : 0.94);
  } else {
    const idx = MATRIX_PATCHES.findIndex((p) => p.id === s.matrix.activePatch);
    const next = MATRIX_PATCHES[((idx < 0 ? 0 : idx) + dir + MATRIX_PATCHES.length) % MATRIX_PATCHES.length];
    store.merge('matrix', { chain: next.chain.slice(), activePatch: next.id });
    audio.playSwitchDetent(dir > 0 ? 1.08 : 0.94);
  }
}

export function mountStockRail(studio, vfEl) {
  const { store, audio } = studio;
  const rail = h('div', { class: 'stock-rail', role: 'listbox', 'aria-label': 'Film Looks' });
  rail.addEventListener('pointerdown', (e) => e.stopPropagation());
  vfEl.appendChild(rail);

  let renderedCore = null;
  let chipMap = new Map();

  function entriesForCore(core) {
    if (core === 'film') {
      return Object.values(FILM_STOCKS).map((st) => ({
        id: st.id,
        label: CHIP_META[st.id]?.label || st.short,
        dot: CHIP_META[st.id]?.dot || 'var(--accent)',
        select: () => store.set('film.stock', st.id),
      }));
    }
    if (core === 'super8') {
      return Object.values(SUPER8_STOCKS).map((st) => ({
        id: st.id,
        label: CHIP_META[st.id]?.label || st.short,
        dot: CHIP_META[st.id]?.dot || 'var(--accent)',
        select: () => store.set('super8.stock', st.id),
      }));
    }
    if (core === 'vidicon') {
      return Object.values(VIDICON_TUBES).map((t) => ({
        id: t.id,
        label: CHIP_META[t.id]?.label || t.label,
        dot: CHIP_META[t.id]?.dot || 'var(--cool)',
        select: () => store.set('vidicon.aging', t.id),
      }));
    }
    return MATRIX_PATCHES.map((p) => ({
      id: p.id,
      label: CHIP_META[p.id]?.label || p.name,
      dot: CHIP_META[p.id]?.dot || 'var(--accent)',
      select: () => store.merge('matrix', { chain: p.chain.slice(), activePatch: p.id }),
    }));
  }

  function currentActiveId(s) {
    if (s.app.core === 'film') return s.film.stock;
    if (s.app.core === 'super8') return s.super8.stock;
    if (s.app.core === 'vidicon') return s.vidicon.aging;
    return s.matrix.activePatch;
  }

  function render() {
    const s = store.state;
    const core = s.app.core;

    if (core !== renderedCore) {
      renderedCore = core;
      chipMap = new Map();
      clear(rail);
      for (const item of entriesForCore(core)) {
        const chip = h(
          'button',
          {
            type: 'button',
            role: 'option',
            class: 'stock-chip',
            onClick: () => {
              audio.unlock();
              audio.playSwitchDetent(1.06);
              item.select();
            },
          },
          h('span', { class: 'stock-chip__dot', style: { background: item.dot } }),
          h('span', { class: 'stock-chip__label' }, item.label)
        );
        chipMap.set(item.id, chip);
        rail.appendChild(chip);
      }
    }

    const activeId = currentActiveId(s);
    for (const [id, chip] of chipMap) {
      const on = id === activeId;
      chip.classList.toggle('is-active', on);
      chip.setAttribute('aria-selected', String(on));
    }
  }

  store.subscribeMany(['app.core', 'film.stock', 'super8.stock', 'vidicon.aging', 'matrix.activePatch'], render);
  render();
}
