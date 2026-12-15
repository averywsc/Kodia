/**
 * AANALOG STUDIO — UI Orchestrator
 *
 * Mounts every retro camera firmware UI module, connects the external file importer,
 * manages the hardware toast notification rail, and binds ergonomic keyboard shortcuts.
 */
import { mountTelemetry } from './Telemetry.js';
import { mountFirmwareOSD } from './FirmwareOSD.js';
import { mountLoupeHUD } from './Loupe.js';
import { mountViewfinder } from './Viewfinder.js';
import { mountStockRail, cycleActiveLook } from './StockRail.js';
import { mountControlDeck } from './ControlDeck.js';
import { mountTransportBar } from './TransportBar.js';
import { mountRedevelopDeck } from './RedevelopDeck.js';
import { mountLightTable } from './LightTable.js';
import { h } from './dom.js';

export function mountUI(studio) {
  const hudTop = document.getElementById('hud-top');
  const vfEl = document.getElementById('viewfinder');
  const overlayEl = document.getElementById('vf-overlay');
  const deckEl = document.getElementById('control-deck');
  const hudBottom = document.getElementById('hud-bottom');
  const ltEl = document.getElementById('lighttable');
  const redevEl = document.getElementById('redevelop');
  const toastRail = document.getElementById('toast-rail');
  const importInput = document.getElementById('import-input');

  const stageEl = document.getElementById('stage');
  const backdropEl = h('div', {
    class: 'deck-backdrop',
    'aria-hidden': 'true',
    onClick: () => setDeckOpen(false),
  });
  stageEl?.insertBefore(backdropEl, deckEl);

  let telemetryApi = null;
  const setDeckOpen = (open) => {
    deckEl.classList.toggle('is-open', open);
    backdropEl.classList.toggle('is-open', open);
    telemetryApi?.setDeckOpen?.(open);
  };
  const toggleDeck = () => setDeckOpen(!deckEl.classList.contains('is-open'));

  telemetryApi = mountTelemetry(studio, hudTop, { onToggleDeck: toggleDeck });
  const osd = mountFirmwareOSD(studio, overlayEl);
  const loupe = mountLoupeHUD(studio, overlayEl);
  mountViewfinder(studio, vfEl, { osd, loupe });
  mountStockRail(studio, vfEl);
  mountControlDeck(studio, deckEl, { onClose: () => setDeckOpen(false) });
  mountTransportBar(studio, hudBottom);

  let lightTableApi = null;
  const redevelop = mountRedevelopDeck(studio, redevEl, {
    onSaved: () => lightTableApi?.refresh(),
  });
  lightTableApi = mountLightTable(studio, ltEl, { redevelop });

  // External file input (RAW DNG / TIFF / JPEG / PNG / MP4 / MOV / WebM)
  importInput?.addEventListener('change', () => {
    if (importInput.files?.length) {
      studio.importer.importFiles(importInput.files);
      importInput.value = '';
    }
  });

  // Toast Notification Rail
  studio.bus.on('toast', ({ message, level = 'info' }) => {
    if (!toastRail || !message) return;
    const node = h('div', { class: `toast${level !== 'info' ? ` toast--${level}` : ''}` }, message);
    toastRail.appendChild(node);
    while (toastRail.children.length > 3) toastRail.firstChild.remove();
    setTimeout(() => {
      node.classList.add('toast--out');
      setTimeout(() => node.remove(), 260);
    }, 3200);
  });

  // Hardware Keyboard Shortcuts (ignored while typing in an input)
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!studio.store.get('app.powered')) return;

    if (e.key === 'Escape') {
      if (redevelop.isOpen()) {
        redevelop.close();
      } else if (studio.store.get('app.mode') === 'lighttable') {
        studio.setMode('capture');
      } else if (deckEl.classList.contains('is-open')) {
        setDeckOpen(false);
      } else if (studio.store.get('loupe.enabled')) {
        studio.store.set('loupe.enabled', false);
      }
      return;
    }

    if (redevelop.isOpen()) return;

    if (e.key === 'Tab') {
      e.preventDefault();
      studio.setMode(studio.store.get('app.mode') === 'lighttable' ? 'capture' : 'lighttable');
      return;
    }

    if (studio.store.get('app.mode') === 'lighttable') return;

    if (e.code === 'Space') {
      e.preventDefault();
      studio.shutter();
    } else if (e.key === '1') {
      studio.setCore('film');
    } else if (e.key === '2') {
      studio.setCore('super8');
    } else if (e.key === '3') {
      studio.setCore('vidicon');
    } else if (e.key === '4') {
      studio.setCore('matrix');
    } else if (e.key === 'n' || e.key === 'N') {
      studio.toggleView();
    } else if (e.key === 'b' || e.key === 'B') {
      studio.camera.setBLC(!studio.store.get('camera.blc'));
    } else if (e.key === 'l' || e.key === 'L') {
      const next = !studio.store.get('loupe.enabled');
      if (next) studio.store.set('app.compare', false);
      studio.store.set('loupe.enabled', next);
    } else if (e.key === 'c' || e.key === 'C') {
      const next = !studio.store.get('app.compare');
      if (next) studio.store.set('loupe.enabled', false);
      studio.store.set('app.compare', next);
    } else if (e.key === 'g' || e.key === 'G') {
      const order = ['off', 'thirds', 'golden', 'cross'];
      const cur = studio.store.get('app.grid') || 'off';
      studio.store.set('app.grid', order[(order.indexOf(cur) + 1) % order.length]);
    } else if (e.key === 'h' || e.key === 'H') {
      studio.store.toggle('app.histogram');
    } else if (e.key === 'z' || e.key === 'Z') {
      const steps = studio.store.get('camera.hasUltraWide') ? [0.5, 1, 2, 4, 8] : [1, 2, 4, 8];
      const cur = studio.store.get('camera.zoom') || 1;
      const next = steps.find((s) => s > cur + 0.15) ?? steps[0];
      studio.audio.playSwitchDetent(1.05);
      studio.camera.setLens(next);
    } else if (e.key === '[') {
      cycleActiveLook(studio, -1);
    } else if (e.key === ']') {
      cycleActiveLook(studio, 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      studio.camera.nudgeEV(1 / 3);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      studio.camera.nudgeEV(-1 / 3);
    }
  });

  return { osd, loupe, lightTable: lightTableApi, redevelop, toggleDeck };
}
