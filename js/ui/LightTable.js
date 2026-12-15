/**
 * AANALOG STUDIO — 5500K Illuminated Darkroom Light Table (#lighttable)
 *
 * Displays all developed stills & stitched reels alongside their paired raw originals:
 *  - Filter tabs: ALL · 35MM · SUPER 8 · VIDICON · MATRIX
 *  - Live asynchronous Developing Queue progress bars with instant FAST DEVELOP bypass
 *  - Inline RAW / DEV toggle on every contact-sheet frame card
 *  - Click any developed item to enter the Non-Destructive Re-Develop Console
 */
import { clear, downloadBlob, formatBytes, h } from './dom.js';

export function mountLightTable(studio, container, { redevelop }) {
  const { store, storage, queue, bus, audio } = studio;

  let items = [];
  let filter = 'all';
  let refreshTimer = 0;
  const viewModes = new Map(); // itemId -> 'print' | 'negative' | 'raw'

  const countBadge = h('span', { class: 'lt-subtitle' }, '0 items');
  const storageBadge = h('span', { class: 'lt-subtitle' }, 'On-device');

  const fastBtn = h(
    'button',
    {
      type: 'button',
      class: 'fw-btn fw-btn--primary',
      onClick: () => {
        audio.playSwitchDetent(1.15);
        queue.fastDevelopAll();
        studio.toast('Developing queued items now', 'info');
      },
    },
    'Develop All Now'
  );

  const backBtn = h(
    'button',
    {
      type: 'button',
      class: 'fw-btn',
      onClick: () => {
        audio.playSwitchDetent(0.9);
        studio.setMode('capture');
      },
    },
    '← Camera'
  );

  const filterDefs = [
    { id: 'all', label: 'All' },
    { id: 'film', label: '35mm' },
    { id: 'super8', label: 'Super 8' },
    { id: 'vidicon', label: 'Vidicon' },
    { id: 'matrix', label: 'Matrix' },
  ];
  const filterBtns = new Map();
  const filterBar = h(
    'div',
    { class: 'lt-filters' },
    ...filterDefs.map((f) => {
      const b = h(
        'button',
        {
          type: 'button',
          class: `lt-filter-btn${f.id === filter ? ' is-active' : ''}`,
          onClick: () => {
            audio.playSwitchDetent(1.0);
            filter = f.id;
            for (const [k, btn] of filterBtns) btn.classList.toggle('is-active', k === filter);
            renderGrid();
          },
        },
        f.label
      );
      filterBtns.set(f.id, b);
      return b;
    })
  );

  const header = h(
    'header',
    { class: 'lt-header' },
    h('div', { class: 'lt-header__left' }, backBtn, h('span', { class: 'lt-title' }, 'Darkroom'), countBadge, storageBadge),
    h('div', { class: 'lt-header__right' }, filterBar, fastBtn)
  );

  const body = h('div', { class: 'lt-body' });
  container.append(header, body);

  async function loadItems() {
    items = (await storage.getAll('items')).reverse(); // newest first
    renderGrid();
  }

  async function resolveCardImage(imgEl, item, mode) {
    let key = null;
    if (mode === 'negative') {
      key = item.blobs?.negThumb || item.blobs?.thumb || (item.kind === 'still' && !item.rawIsDNG ? item.blobs?.raw : null);
    } else if (mode === 'raw') {
      key = item.blobs?.rawThumb || (item.kind === 'still' && !item.rawIsDNG ? item.blobs?.raw : null) || item.blobs?.thumb;
    } else {
      key = item.blobs?.thumb || item.blobs?.developed || (item.kind === 'still' && !item.rawIsDNG ? item.blobs?.raw : null);
    }
    if (!key) return;
    const url = await storage.blobURL(key);
    if (url && imgEl.isConnected) imgEl.src = url;
  }

  function bathStageLabel(pct) {
    if (pct < 34) return 'C-41 Developer Bath';
    if (pct < 60) return 'Bleach & Fixer';
    if (pct < 86) return 'Negative Wash';
    return 'Printing Positive';
  }

  function renderGrid() {
    const visible = filter === 'all' ? items : items.filter((i) => i.core === filter);
    const pendingCount = items.filter((i) => i.status === 'queued' || i.status === 'developing').length;
    const t = store.get('telemetry');

    countBadge.textContent = `${visible.length} item${visible.length === 1 ? '' : 's'}${pendingCount ? ` · ${pendingCount} developing` : ''}`;
    storageBadge.textContent = `${formatBytes(t.usage)} local`;
    fastBtn.hidden = pendingCount === 0;

    clear(body);

    // Show Active Loaded Super 8 Cartridge right at the top of Darkroom whenever clips are recorded!
    const activeCart = studio.cartridges?.active;
    const hasCartClips = !!(activeCart && activeCart.clips?.length > 0 && (filter === 'all' || filter === 'super8'));
    if (hasCartClips) {
      const clips = activeCart.clips;
      const totalSec = clips.reduce((acc, c) => acc + (c.duration || 0), 0);
      const lastClip = clips[clips.length - 1];
      const cartThumb = h('img', { class: 'lt-cart-banner__img', alt: 'Super 8 clip preview' });
      if (lastClip?.blobs?.thumb) {
        storage.blobURL(lastClip.blobs.thumb).then((u) => {
          if (u && cartThumb.isConnected) cartThumb.src = u;
        });
      }
      const cartBanner = h(
        'div',
        { class: 'lt-cart-banner' },
        lastClip?.blobs?.thumb ? cartThumb : null,
        h(
          'div',
          { class: 'lt-cart-banner__info' },
          h('div', { class: 'lt-cart-banner__title' }, `Super 8 Roll in Camera · ${clips.length} clip${clips.length === 1 ? '' : 's'}`),
          h('div', { class: 'lt-cart-banner__sub' }, `${activeCart.stock.toUpperCase()} · ${totalSec.toFixed(1)}s recorded — eject to bake Super 8 film & save`)
        ),
        h(
          'div',
          { class: 'lt-cart-banner__actions' },
          h(
            'button',
            {
              type: 'button',
              class: 'fw-btn fw-btn--primary',
              onClick: async () => {
                audio.playSwitchDetent(1.15);
                const item = await studio.cartridges.ejectAndDevelop();
                if (item) {
                  await queue.fastDevelopAll(item.id);
                  await loadItems();
                }
              },
            },
            'Develop Roll Now'
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'fw-btn',
              onClick: async () => {
                const key = lastClip?.blobs?.video;
                const blob = key ? await storage.getBlob(key) : null;
                if (!blob) return;
                const ext = key.split('.').pop() || 'mp4';
                downloadBlob(blob, `kodia-super8-${lastClip.id}.${ext}`);
              },
            },
            'Save Raw Clip'
          )
        )
      );
      body.appendChild(cartBanner);
    }

    if (!visible.length && !hasCartClips) {
      body.appendChild(
        h(
          'div',
          { class: 'lt-empty' },
          h(
            'div',
            { class: 'lt-empty__box' },
            h('p', { style: { color: 'var(--text)', fontWeight: '600', fontSize: '15px', margin: '0 0 8px' } }, 'Your Darkroom is empty'),
            h('p', { style: { margin: '0 0 18px', fontSize: '13px', color: 'var(--text-secondary)' } }, 'Shoot 35mm frames, record Super 8 or Vidicon video, or drop a RAW/photo/video into the camera.'),
            h(
              'button',
              {
                type: 'button',
                class: 'fw-btn fw-btn--primary',
                onClick: () => studio.setMode('capture'),
              },
              'Back to Camera'
            )
          )
        )
      );
      return;
    }
    if (!visible.length) return;

    const grid = h('div', { class: 'lt-grid' });
    const now = Date.now();
    const activeDevId = store.get('queue.developing');
    const activeProg = store.get('queue.progress');

    for (const item of visible) {
      const isPending = item.status === 'queued' || item.status === 'developing';
      const isReel = item.kind === 'reel' || item.kind === 'video';
      const hasNeg = !!(item.blobs?.negThumb || item.core === 'film' || item.core === 'super8');
      const cardMode = isPending ? (hasNeg ? 'negative' : 'print') : (viewModes.get(item.id) || 'print');

      const img = h('img', { class: 'lt-card__img', alt: item.name });
      resolveCardImage(img, item, cardMode);

      const remSec = Math.max(0, Math.ceil(((item.developReadyAt ?? 0) - now) / 1000));
      const durMs = Math.max(1, item.developDurationMs || 1);
      const elapsedRatio = item.developReadyAt ? Math.max(0, Math.min(0.88, 1 - Math.max(0, item.developReadyAt - now) / durMs)) : 0;
      const pct = Math.round((item.id === activeDevId ? Math.max(activeProg, elapsedRatio) : elapsedRatio) * 100);

      const statePill = isPending
        ? h('span', { class: 'lt-pill lt-pill--amber' }, `${bathStageLabel(pct)} · ${remSec > 0 ? `${remSec}s` : `${pct}%`}`)
        : h(
            'span',
            { class: `lt-pill ${cardMode === 'raw' ? 'lt-pill--cyan' : cardMode === 'negative' ? 'lt-pill--amber' : 'lt-pill--green'}` },
            cardMode === 'raw' ? 'Raw Original' : cardMode === 'negative' ? '35mm Negative' : isReel ? 'Reel Ready' : 'Developed'
          );

      const coreName = item.core === 'film' ? '35mm' : item.core === 'super8' ? 'Super 8' : item.core === 'vidicon' ? 'Vidicon' : 'Matrix';
      const corePill = h('span', { class: 'lt-pill' }, `${coreName}${isReel ? ' · Video' : ''}`);

      let devOverlay = null;
      if (isPending) {
        devOverlay = h(
          'div',
          { class: 'lt-card__dev-strip' },
          h(
            'div',
            { class: 'lt-dev-strip__row' },
            h('span', { class: 'lt-dev-strip__label' }, isReel ? 'Developing reel…' : 'Tap negative to watch & zoom grain'),
            h(
              'button',
              {
                type: 'button',
                class: 'fw-btn fw-btn--primary',
                style: { flex: '0 0 auto', height: '26px', padding: '0 10px', fontSize: '11px' },
                onClick: (e) => {
                  e.stopPropagation();
                  audio.playSwitchDetent(1.15);
                  queue.fastDevelopAll(item.id);
                },
              },
              'Develop Now'
            )
          ),
          h('div', { class: 'lt-dev-bar' }, h('div', { class: 'lt-dev-bar__fill', style: { width: `${Math.max(8, pct)}%` } }))
        );
      }

      const mediaBox = h(
        'div',
        {
          class: `lt-card__media${cardMode === 'negative' ? ' lt-card__media--negative' : ''}`,
          onClick: () => {
            if (isPending && isReel) return;
            audio.playSwitchDetent(1.1);
            redevelop.open(item, { initialMode: isPending ? 'develop' : cardMode === 'negative' ? 'negative' : 'positive' });
          },
        },
        img,
        cardMode === 'negative' ? h('div', { class: 'lt-sprockets lt-sprockets--top', 'aria-hidden': 'true' }) : null,
        cardMode === 'negative' ? h('div', { class: 'lt-sprockets lt-sprockets--bot', 'aria-hidden': 'true' }) : null,
        h('div', { class: 'lt-card__badges' }, corePill, statePill),
        devOverlay
      );

      const nextModeLabel = cardMode === 'print' ? (hasNeg ? 'Neg' : 'Raw') : cardMode === 'negative' ? 'Raw' : 'Print';
      const modeBtn = h(
        'button',
        {
          type: 'button',
          class: 'fw-btn',
          disabled: isPending,
          title: 'Cycle Print · 35mm Negative · Raw Original',
          onClick: () => {
            audio.playSwitchDetent(1.0);
            const order = hasNeg ? ['print', 'negative', 'raw'] : ['print', 'raw'];
            const next = order[(order.indexOf(cardMode) + 1) % order.length];
            viewModes.set(item.id, next);
            renderGrid();
          },
        },
        nextModeLabel
      );

      const redevBtn = h(
        'button',
        {
          type: 'button',
          class: 'fw-btn fw-btn--primary',
          disabled: isPending && isReel,
          onClick: () => {
            audio.playSwitchDetent(1.05);
            redevelop.open(item, { initialMode: isPending ? 'develop' : cardMode === 'negative' ? 'negative' : 'positive' });
          },
        },
        isPending ? 'Watch Dev' : 'Inspect'
      );

      const exportBtn = h(
        'button',
        {
          type: 'button',
          class: 'fw-btn',
          disabled: !item.blobs?.developed && !item.blobs?.raw,
          onClick: async () => {
            const key = item.blobs?.developed || item.blobs?.raw;
            if (!key) return;
            const blob = await storage.getBlob(key);
            if (!blob) return;
            const ext = key.split('.').pop() || (isReel ? 'mp4' : 'png');
            const suffix = item.blobs?.developed ? '' : '-raw';
            await downloadBlob(blob, `kodia-${item.id}${suffix}.${ext}`);
          },
        },
        item.blobs?.developed ? 'Save' : 'Save Raw'
      );

      const delBtn = h(
        'button',
        {
          type: 'button',
          class: 'fw-btn fw-btn--danger',
          style: { flex: '0 0 auto', padding: '0 11px' },
          title: 'Delete item and raw original',
          onClick: async () => {
            if (!confirm(`Delete "${item.name}" and its raw original from this device?`)) return;
            audio.playSwitchDetent(0.75);
            await storage.deleteRecord('items', item.id);
            await loadItems();
          },
        },
        '×'
      );

      const dims = item.width && item.height ? `${item.width}×${item.height}` : '';
      const card = h(
        'article',
        { class: 'lt-card' },
        mediaBox,
        h(
          'div',
          { class: 'lt-card__meta' },
          h('div', { class: 'lt-card__title-row' }, h('span', { class: 'lt-card__name' }, item.name), h('span', { class: 'lt-card__dims' }, dims)),
          h('div', { class: 'lt-card__actions' }, redevBtn, modeBtn, exportBtn, delBtn)
        )
      );
      grid.appendChild(card);
    }
    body.appendChild(grid);
  }

  function setVisible(open) {
    container.hidden = !open;
    document.getElementById('app')?.setAttribute('data-mode', open ? 'lighttable' : 'capture');
    clearInterval(refreshTimer);
    if (open) {
      loadItems();
      // Keep live countdown timers smoothly ticking while Light Table is open
      refreshTimer = setInterval(() => {
        if (!container.hidden && items.some((i) => i.status === 'queued' || i.status === 'developing')) {
          renderGrid();
        }
      }, 500);
    }
  }

  store.subscribe('app.mode', (mode) => setVisible(mode === 'lighttable'));
  bus.on('queue:enqueued', () => {
    if (!container.hidden) loadItems();
  });
  bus.on('queue:ready', () => {
    if (!container.hidden) loadItems();
  });
  bus.on('cartridge:clip', () => {
    if (!container.hidden) loadItems();
  });
  bus.on('storage:changed', (ev) => {
    if (!container.hidden && (ev?.store === 'items' || ev?.store === 'cartridges')) loadItems();
  });

  return { refresh: loadItems };
}
