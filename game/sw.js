// 729797932dea174e87
self.addEventListener("install", e => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
// Автономный пакет игры. Навигация сохраняет исходный URL со своим mode,
// но в Cache Storage попадает только общая сборка без запроса и данных Telegram.
(() => {
  const NAME = "kladovaya-vydoh-v1";
  const SHELL = "/vydoh/play.html";
  const PREVIOUS = "/vydoh/.previous";
  const ASSET = /^\/vydoh\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:webp|png|woff2|js|css|webmanifest)$/;
  const LIMIT = 12 * 1024 * 1024;
  const HTML_LIMIT = 128 * 1024;
  const ORIGIN = self.location.origin;
  const PRACTICE_URL = "https://soloveyska1.github.io/vydoh/";
  const PRACTICE = new URL(PRACTICE_URL).origin === ORIGIN || self.registration?.scope === ORIGIN + "/vydoh/";
  let pending;

  function parse(html) {
    const raw = html.match(/<script\b[^>]*\bid=["']vydoh-offline["'][^>]*>([^<]*)<\/script>/i);
    if (!raw) throw new Error("manifest");
    const { version, assets, hashes } = JSON.parse(raw[1]);
    if (!version || !Array.isArray(assets) || !assets.length || assets.length > 80 ||
        !assets.some(path => typeof path === "string" && path.endsWith(".js")) ||
        new Set(assets).size !== assets.length) throw new Error("manifest");
    const files = new Map();
    for (const path of assets) {
      if (typeof path !== "string" || !ASSET.test(path) || !/^[a-f0-9]{64}$/.test(hashes?.[path])) {
        throw new Error("manifest");
      }
      files.set(path, ORIGIN + path + "?sha256=" + hashes[path]);
    }
    return { version, files, hashes };
  }

  async function entry(cache, slot, complete) {
    const page = await cache.match(slot);
    if (!page) return null;
    const html = await page.text();
    let data;
    try { data = parse(html); } catch { return null; }
    if (complete) {
      const saved = new Set((await cache.keys()).map(key => key.url));
      for (const key of data.files.values()) if (!saved.has(key)) return null;
    }
    return { ...data, html, bytes: Number(page.headers.get("x-vydoh-bytes")) };
  }

  function pageResponse({ html, bytes }) {
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "x-vydoh-bytes": String(bytes) },
    });
  }

  async function ready(cache) {
    return await entry(cache, SHELL, true) ?? await entry(cache, PREVIOUS, true);
  }

  async function status() {
    try {
      const active = await ready(await caches.open(NAME));
      return { ok: true, cached: !!active, bytes: active?.bytes ?? 0 };
    } catch {
      return { ok: false, cached: false, reason: "storage" };
    }
  }

  async function download(path, signal, maxBytes) {
    const response = await fetch(path, {
      credentials: "omit", mode: "same-origin", referrerPolicy: "no-referrer",
      cache: "no-cache", redirect: "error", signal,
    });
    const type = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || response.redirected || /private|no-store/i.test(response.headers.get("cache-control") ?? "") ||
        (path === SHELL ? !/^text\/html\b/i.test(type) : /^text\/html\b/i.test(type))) {
      throw new Error("unavailable");
    }
    if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("size");
    const body = await response.arrayBuffer();
    if (!body.byteLength || body.byteLength > maxBytes) throw new Error("size");
    return { body, type };
  }

  async function prune(cache) {
    const keep = new Set([ORIGIN + SHELL, ORIGIN + PREVIOUS]);
    for (const slot of [SHELL, PREVIOUS]) {
      const data = await entry(cache, slot);
      if (data) for (const key of data.files.values()) keep.add(key);
    }
    for (const key of await cache.keys()) if (!keep.has(key.url)) await cache.delete(key);
  }

  async function refresh() {
    const cache = await caches.open(NAME);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const { body } = await download(SHELL, controller.signal, HTML_LIMIT);
      const html = new TextDecoder().decode(body);
      const next = parse(html);
      const active = await ready(cache);
      if (active?.html === html) return { ok: true, cached: true, bytes: active.bytes };
      let bytes = body.byteLength;
      const queue = [...next.files];

      // Совпадающие хеши разных релизов используют одну запись на диске.
      // Открытых соединений мало даже на телефоне с медленным интернетом.
      async function saveFiles() {
        while (queue.length && !controller.signal.aborted) {
          const [path, key] = queue.shift();
          const existing = await cache.match(key);
          if (existing) {
            bytes += Number(existing.headers.get("x-vydoh-bytes"));
          } else {
            const file = await download(path, controller.signal, LIMIT - bytes);
            bytes += file.body.byteLength;
            if (bytes > LIMIT) throw new Error("size");
            const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", file.body));
            const hash = Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
            if (hash !== next.hashes[path]) throw new Error("integrity");
            await cache.put(key, new Response(file.body, { headers: {
              "content-type": file.type, "x-vydoh-bytes": String(file.body.byteLength),
            } }));
          }
          if (bytes > LIMIT) throw new Error("size");
        }
      }

      const workers = Array.from({ length: 3 }, saveFiles);
      try { await Promise.all(workers); } catch (error) {
        controller.abort();
        await Promise.allSettled(workers);
        throw error;
      }
      if (controller.signal.aborted) throw new Error("timeout");
      // До этой операции предыдущий пакет целиком рабочий. На случай
      // открытой вкладки сохраняем также её JS и CSS ещё на один релиз.
      if (active) await cache.put(PREVIOUS, pageResponse(active));
      await cache.put(SHELL, pageResponse({ html, bytes }));
      return { ok: true, cached: true, bytes };
    } finally {
      clearTimeout(timer);
      await prune(cache).catch(() => undefined);
    }
  }

  function prepare() {
    if (!pending) {
      pending = refresh().catch(async error => ({
        ...await status(), ok: false,
        reason: error?.name === "QuotaExceededError" ? "storage" : "unavailable",
      })).finally(() => { pending = null; });
    }
    return pending;
  }

  async function resource(request, path) {
    try {
      const cache = await caches.open(NAME);
      for (const slot of [SHELL, PREVIOUS]) {
        const key = (await entry(cache, slot))?.files.get(path);
        const hit = key && await cache.match(key);
        if (hit) return hit;
      }
    } catch { /* При недоступном хранилище браузера остаётся сеть. */ }
    return fetch(request);
  }

  function localPage(body, status = 200) {
    return new Response(`<!doctype html><html lang="ru"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
      <meta name="robots" content="noindex"><title>Выдох с Листиком</title>${body}</html>`, {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });
  }

  function mobileGame(url) {
    // В запросе SW нет фрагмента URL. Подменяем только явный игровой
    // запуск. Обычный вход и команды из одного хеша разбирает mobile-entry.
    const start = url.searchParams.get("tgWebAppStartParam") || url.searchParams.get("startapp");
    if (!start || !/^(?:vydoh|igra|game)(?:_c\d+(?:-l\d+)?)?$/i.test(start)) return null;
    const target = new URL("/vydoh", ORIGIN);
    for (const key of ["mode", "sprint"]) {
      const value = url.searchParams.get(key);
      if (value) target.searchParams.set(key, value);
    }
    if (/_c/i.test(start)) target.searchParams.set("tgWebAppStartParam", start);
    for (const [key, value] of url.searchParams) {
      if (/^utm_/.test(key) && value) target.searchParams.set(key, value);
    }
    // Адрес собирается только из локального пути и закодированных параметров.
    // Telegram-фрагмент переносит сам браузер, не отдавая его сети.
    const path = JSON.stringify(target.pathname + target.search);
    return localPage(`<script>location.replace(${path}+location.hash)</script>`);
  }

  function retryPage() {
    const alternate = PRACTICE ? "" : `
      <a href="${PRACTICE_URL}" rel="noreferrer noopener">Открыть тренировку</a>
      <small>У тренировки свой прогресс на этом устройстве. Кубок доступен в основной игре.</small>`;
    return localPage(`<style>
      body{margin:0;display:grid;place-items:center;min-height:100vh;min-height:100dvh;
        background:radial-gradient(ellipse at top,#234782,#0c1038 80%);color:white;font:16px/1.45 system-ui,sans-serif}
      main{max-width:22rem;text-align:center;padding:24px}h1{font-size:26px;line-height:1.15}
      p,small{color:#d5e7ff}small{display:block;font-size:14px}
      button,a{display:block;box-sizing:border-box;width:100%;margin:12px auto;padding:14px;
        font:inherit;font-weight:700;border-radius:16px;border:0;text-decoration:none}
      button{color:#371c00;background:#ffda58;cursor:pointer}a{color:white;background:#34579b}
      </style><main><b>Выдох с Листиком</b><h1>Не удалось загрузить игру</h1>
      <p>Проверь подключение. Для первого запуска нужен интернет.</p>
      <button onclick="location.reload()">Повторить</button>${alternate}</main>`, 503);
  }

  async function navigate(request) {
    // Запускаем проверенный комплект сразу. Проверку обновления держит
    // event.waitUntil, открытая игра его не ждёт.
    const saved = await caches.open(NAME).then(ready).catch(() => null);
    if (saved) return { response: pageResponse(saved), refresh: true };
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, 5000);
      });
      const network = fetch(request, { signal: controller.signal }).catch(() => null);
      const response = await Promise.race([network, deadline]);
      if (!response || response.status >= 500) return { response: retryPage() };
      return { response, refresh: response.ok };
    } finally {
      clearTimeout(timer);
    }
  }

  self.addEventListener("message", event => {
    const type = event.data?.type;
    if (type !== "CACHE_VYDOH" && type !== "VYDOH_STATUS") return;
    event.stopImmediatePropagation();
    const result = type === "CACHE_VYDOH" ? prepare() : status();
    event.waitUntil(result.then(info => event.ports?.[0]?.postMessage(info)));
  });

  self.addEventListener("fetch", event => {
    const req = event.request;
    if (req.method !== "GET") return;
    const url = new URL(req.url);
    if (url.origin !== ORIGIN) return;
    if (!PRACTICE && req.mode === "navigate" && (url.pathname === "/mobile" || url.pathname === "/mobile/")) {
      const launch = mobileGame(url);
      if (launch) event.respondWith(launch);
      return;
    }
    if (!url.pathname.startsWith("/vydoh")) return;
    if (req.mode === "navigate" && ["/vydoh", "/vydoh/", SHELL].includes(url.pathname)) {
      const result = navigate(req);
      event.respondWith(result.then(data => data.response));
      event.waitUntil(result.then(data => data.refresh ? prepare() : undefined));
    } else if (ASSET.test(url.pathname) && !url.search && !req.headers.has("range")) {
      event.respondWith(resource(req, url.pathname));
    }
  });
})();
