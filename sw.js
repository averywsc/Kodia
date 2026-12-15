/**
 * KODIA — Offline PWA Service Worker
 * Network-first with offline cache fallback so updates load cleanly while remaining 100% offline-capable.
 */

const CACHE_NAME = 'kodia-v6';

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/icon.svg',
  './css/tokens.css',
  './css/chassis.css',
  './css/firmware-osd.css',
  './css/controls.css',
  './css/lighttable.css',
  './js/main.js',
  './js/core/EventBus.js',
  './js/core/Store.js',
  './js/core/State.js',
  './js/core/Presets.js',
  './js/core/ColorMath.js',
  './js/core/Storage.js',
  './js/gpu/GLContext.js',
  './js/gpu/ShaderProgram.js',
  './js/gpu/RenderTargetPool.js',
  './js/gpu/RenderGraph.js',
  './js/shaders/index.js',
  './js/shaders/common.glsl.js',
  './js/shaders/input.glsl.js',
  './js/shaders/blur.glsl.js',
  './js/shaders/film.glsl.js',
  './js/shaders/super8.glsl.js',
  './js/shaders/vidicon.glsl.js',
  './js/shaders/output.glsl.js',
  './js/cores/Mechanics.js',
  './js/cores/CoreFilm.js',
  './js/cores/CoreSuper8.js',
  './js/cores/CoreVidicon.js',
  './js/cores/Pipeline.js',
  './js/capture/CameraManager.js',
  './js/capture/RawDecoder.js',
  './js/capture/MediaImporter.js',
  './js/capture/CaptureController.js',
  './js/audio/AudioEngine.js',
  './js/darkroom/CartridgeManager.js',
  './js/darkroom/FrameSource.js',
  './js/darkroom/WebMMuxer.js',
  './js/darkroom/Developer.js',
  './js/darkroom/DevelopQueue.js',
  './js/ui/dom.js',
  './js/ui/Controls.js',
  './js/ui/Telemetry.js',
  './js/ui/FirmwareOSD.js',
  './js/ui/Loupe.js',
  './js/ui/Viewfinder.js',
  './js/ui/StockRail.js',
  './js/ui/ControlDeck.js',
  './js/ui/TransportBar.js',
  './js/ui/LightTable.js',
  './js/ui/RedevelopDeck.js',
  './js/ui/UI.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Network-first with offline cache fallback: always serves fresh updates online while
  // continuing to boot and operate 100% offline with zero network dependencies.
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.ok && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(() => caches.match(event.request))
  );
});
