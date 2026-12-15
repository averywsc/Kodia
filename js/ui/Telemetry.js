/**
 * AANALOG STUDIO — Calm Top Navigation & Live Readout Bar (#hud-top)
 *
 *  - Left:   Clean Aanalog wordmark + quiet status dot (pulses crimson while recording)
 *  - Center: Sleek segmented mode pill (35mm · Super 8 · Vidicon · Matrix)
 *  - Right:  Single crisp status pill (stock/footage/temp + EV) & mobile menu toggle
 */
import { getFilmStock, getSuper8Stock, getTube } from '../core/Presets.js';
import { activeModules } from '../cores/Pipeline.js';
import { formatEV, h } from './dom.js';

const CORE_LABELS = [
  { id: 'film', label: '35mm' },
  { id: 'super8', label: 'Super 8' },
  { id: 'vidicon', label: 'Vidicon' },
  { id: 'matrix', label: 'Matrix' },
];

export function mountTelemetry(studio, container, { onToggleDeck }) {
  const { store, audio } = studio;

  const dot = h('span', { class: 'brand-dot' });
  const ribbon = h('span', { class: 'heritage-ribbon', 'aria-hidden': 'true' }, h('span'), h('span'), h('span'), h('span'));
  const brand = h('div', { class: 'brand-plate' }, ribbon, h('span', { class: 'brand-name' }, 'Kodia'), dot);

  const coreBtns = new Map();
  const coreDial = h(
    'nav',
    { class: 'core-dial', 'aria-label': 'Camera Modes' },
    ...CORE_LABELS.map(({ id, label }) => {
      const btn = h(
        'button',
        {
          type: 'button',
          class: 'core-btn',
          onClick: () => {
            if (studio.setCore(id)) audio.playSwitchDetent(1.05);
          },
        },
        label
      );
      coreBtns.set(id, btn);
      return btn;
    })
  );

  const mainStat = h('span', { class: 'status-pill__main' }, 'Liminal 640T');
  const subStat = h('span', { class: 'status-pill__accent' }, 'ISO 640');
  const evStat = h('span', { class: 'status-pill__hide-md' }, '±0.0 EV');

  const statusPill = h(
    'div',
    { class: 'status-pill' },
    mainStat,
    h('span', { class: 'status-pill__sep' }),
    subStat,
    h('span', { class: 'status-pill__sep status-pill__hide-md' }),
    evStat
  );

  const deckBtn = h(
    'button',
    {
      type: 'button',
      class: 'deck-toggle-btn',
      onClick: () => {
        audio.playSwitchDetent(1.0);
        onToggleDeck?.();
      },
    },
    'Controls'
  );

  container.append(brand, coreDial, h('div', { class: 'top-right' }, statusPill, deckBtn));

  const render = () => {
    const s = store.state;
    const core = s.app.core;
    document.getElementById('app')?.setAttribute('data-core', core);

    for (const [id, btn] of coreBtns) btn.classList.toggle('is-active', id === core);
    dot.classList.toggle('brand-dot--rec', s.capture.recording);

    if (core === 'film') {
      const st = getFilmStock(s.film.stock);
      const expLeft = s.film.exposuresLeft ?? 36;
      mainStat.textContent = st.short;
      subStat.textContent = s.app.view === 'negative' ? 'Negative' : `${expLeft} exp · ISO ${st.iso}`;
      subStat.className = s.app.view === 'negative' ? 'status-pill__cool' : 'status-pill__accent';
    } else if (core === 'super8') {
      const st = getSuper8Stock(s.super8.stock);
      mainStat.textContent = `${st.short} · ${s.super8.fps}fps`;
      subStat.textContent = s.cartridge.footage;
      const low = !s.cartridge.unlimited && s.cartridge.capacityFrames - s.cartridge.usedFrames < 270;
      subStat.className = low ? 'status-pill__warn' : 'status-pill__accent';
    } else if (core === 'vidicon') {
      const tube = getTube(s.vidicon.aging);
      mainStat.textContent = `Vidicon ${tube.year}`;
      subStat.textContent = `${s.telemetry.tubeTempC.toFixed(0)}°C · ${s.vidicon.wb === 'indoor' ? '3200K' : '5600K'}`;
      subStat.className = 'status-pill__cool';
    } else {
      const mods = activeModules(s);
      mainStat.textContent = mods.map((m) => (m === 'film35' ? '35mm' : m === 'super8' ? 'S8' : 'Tube')).join(' → ');
      subStat.textContent = `${mods.length} stages`;
      subStat.className = 'status-pill__accent';
    }

    evStat.textContent = `${formatEV(s.camera.ev)} EV${s.camera.blc ? ' · BLC' : ''}`;
  };

  store.subscribeMany(
    ['app.core', 'app.view', 'film.stock', 'film.exposuresLeft', 'super8', 'vidicon', 'matrix', 'camera.ev', 'camera.blc', 'capture.recording', 'cartridge', 'telemetry.tubeTempC'],
    render
  );
  render();

  return {
    setDeckOpen: (open) => {
      deckBtn.classList.toggle('is-active', !!open);
      deckBtn.setAttribute('aria-expanded', String(!!open));
    },
  };
}
