// 提出ボード（board/）の Service Worker。Web 版（https）でホーム画面に追加したときに、オフラインでも開けるようにする。
// - 範囲は board/ だけ（本体の classroom-app のページ・ファイルは扱わない）。Kizashi Board（app://）では登録しない
// - キャッシュの名前は kzboard-<版>。版は board-core.js の VERSION と同じにする（tests/board-sw.test.js）
// - 古いキャッシュは kzboard- で始まるものだけ消す（本体の classroom-app-… は消さない）
var BOARD_VERSION = '0.2.0';
var CACHE_NAME = 'kzboard-' + BOARD_VERSION;
var ASSETS = ['./', './index.html', './board.css', './board-core.js', './board-ui.js', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(ASSETS.map(function (url) {
        return fetch(url, { cache: 'reload' }).then(function (response) {
          if (!response.ok) throw new Error('fetch failed: ' + url + ' ' + response.status);
          return cache.put(url, response);
        });
      }));
    })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k.indexOf('kzboard-') === 0 && k !== CACHE_NAME; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var scope = self.registration.scope;
  if (String(req.url).indexOf(scope) !== 0) return;   // board/ の外は扱わない
  e.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (cached) {
        if (cached) return cached;
        return fetch(req).catch(function () {
          if (req.mode === 'navigate') return cache.match('./index.html');
          return new Response('', { status: 504, statusText: 'Gateway Timeout (offline)' });
        });
      });
    })
  );
});

self.addEventListener('message', function (e) {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});
