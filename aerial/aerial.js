/* Aerial - podcasts & radio. Web page version (https://desafimager.github.io/desafimager/aerial/).
   Until 0.64 Aerial was a Tampermonkey userscript; it is now this page plus a small helper userscript
   (aerial.user.js) that only fetches what web pages may not read themselves. Data lives in this page's
   IndexedDB. Version: see AERIAL_VERSION. */

(function () {
  'use strict';
  const AERIAL_VERSION = '1.10.0';

  /* ---------- storage: this page's IndexedDB ('aerial' database, one record per saved value) ---------- */
  // Every saved value (the list of shows, each show's episodes, positions, settings) is its own record, so
  // saving one show writes only that show. Inside Tampermonkey every save rewrote all of Aerial's data,
  // which is what made weak devices run out of memory. Values are the same JSON text as before, so a
  // library handed over from the userscript or restored from a backup is used as it is.
  const kvReady = new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open('aerial', 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('storage unavailable'));
  });
  function kvRun(mode, fn) {
    return kvReady.then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const r = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(r ? r.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('storage error'));
    }));
  }
  const kvGet = (key) => kvRun('readonly', (st) => st.get(key));
  const kvSet = (key, value) => kvRun('readwrite', (st) => st.put(value, key));
  const kvDelete = (key) => kvRun('readwrite', (st) => st.delete(key));
  const kvKeys = () => kvRun('readonly', (st) => st.getAllKeys());

  function storeGet(key, fallback) {
    return kvGet(key).then((r) => (r === undefined ? fallback : JSON.parse(r))).catch(() => fallback);
  }
  // Writes are coalesced per key and stringified once, shortly after the last
  // change (feeds carry every episode + cached covers, so serialising them on
  // each tweak was the main source of jank). Whatever is still pending is
  // flushed the moment the page is hidden or closed, so nothing is lost.
  // A pass writes about 600 KB at most and leaves the rest for the next pass a moment later, so a weak
  // device never has many big shows in flight at once. flushWrites(true) (page hidden or closing) writes
  // everything at once.
  const pendingWrites = new Map();
  let writeTimer = null;
  const WRITE_BUDGET = 600 * 1024;
  function flushWrites(all) {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
    const results = [];
    let written = 0;
    for (const [key, value] of [...pendingWrites]) {
      if (all !== true && written >= WRITE_BUDGET) break;
      pendingWrites.delete(key);
      try {
        const text = JSON.stringify(typeof value === 'function' ? value() : value); // a function is called now: the state at write time is saved
        written += text.length;
        results.push(kvSet(key, text).catch(() => {}));
      } catch (e) { /* ignore */ }
    }
    if (pendingWrites.size) writeTimer = setTimeout(flushWrites, 400);
    return Promise.all(results);
  }
  function storeSet(key, value) {
    pendingWrites.set(key, value); // latest reference wins; stringified at flush time
    if (!writeTimer) writeTimer = setTimeout(flushWrites, 600);
  }
  function storeDelete(key) {
    pendingWrites.delete(key); // a write still waiting must not bring the key back
    kvDelete(key).catch(() => {});
  }

  /* ---------- state ---------- */
  const state = {
    feeds: [],    // { id, url, title, artwork, skipStart, skipEnd, episodes: [{title, url, pubDate}] }
    radios: [],   // { id, name, url }
    played: {},   // { [episodeUrl]: true }
    progress: {}, // { [episodeUrl]: seconds }
    tab: 'podcasts',
    libraryView: 'small-grid', // 'list' | 'small-grid' | 'grid-4'
    radioView: 'list', // 'list' | 'small-grid' | 'grid-4'
    librarySort: 'manual',     // 'manual' | 'newest' | 'alpha' — display order only, persisted
    libraryReorderMode: false, // toggled in-session only, not persisted
    radioReorderMode: false, // toggled in-session only, not persisted
    lite: false,   // "Light" display for slow devices: no animations, gradients or shadows (per browser)
    proxy: '',     // optional address of your own proxy, used without the helper for servers that refuse web pages
    episodeFilterQuery: '',
    episodePage: 0,
    openFeedId: null, // set when viewing a single show's episode list
    nowPlaying: null, // { title, url, artwork, kind: 'podcast'|'radio', epUrl, feedId }
    buffering: false, // transient, not persisted — true while the current audio is (re)connecting
    episodeSearch: { open: false, query: '' }, // cross-library episode search panel (transient)
    radioFavOnly: false,   // transient — Radio tab shows only favorites
    reconnectAt: 0,        // transient — epoch ms of the next radio reconnect attempt
    reconnectFailed: false, // transient — radio gave up reconnecting
    skipEndsAt: 0, // transient — epoch ms when the current radio skip-start ends (0 = none)
    stationNowPlayingText: null, // transient — best-effort track/programme text for the current radio stream
    podcastSearch: { query: '', results: null, loading: false },
    radioSearch: { query: '', results: null, loading: false },
  };

  function uid() { return Math.random().toString(36).slice(2, 10); }

  /* ---------- how shows are saved ----------
     aerial_shows      small list: one entry per show with its title, URL and settings (no episodes)
     aerial_show_<id>  that show's episodes and its cached cover
     Changing a speed, a skip setting or the order rewrites only the small list, and a show with new
     episodes rewrites only itself. Up to v0.52 everything sat in one value, "aerial_feeds", which had
     to be rewritten in full for any change; it is converted once on start (see migrateFeedStorage). */
  const SHOW_INDEX_KEY = 'aerial_shows';
  const LEGACY_FEEDS_KEY = 'aerial_feeds';
  const showKey = (id) => 'aerial_show_' + id;
  let legacyFeedStorage = false; // true only if the conversion could not be verified: keep saving the old way
  let needsFeedMigration = false;

  // Saves the small list of shows (titles, settings, order).
  function saveFeeds() {
    if (legacyFeedStorage) { storeSet(LEGACY_FEEDS_KEY, state.feeds); return; }
    storeSet(SHOW_INDEX_KEY, () => state.feeds.map(({ episodes, artworkCached, artworkCachedFor, ...meta }) => meta));
  }

  // Saves one show's episodes and cached cover.
  function saveShow(feed) {
    if (!state.feeds.includes(feed)) return; // removed while a refresh or cover download was still running
    if (legacyFeedStorage) { saveFeeds(); return; }
    storeSet(showKey(feed.id), () => ({ episodes: feed.episodes, artworkCached: feed.artworkCached, artworkCachedFor: feed.artworkCachedFor }));
  }

  // Storage keys are built from the id, so every show needs one of its own.
  function ensureFeedIds() {
    const seen = new Set();
    state.feeds.forEach((feed) => {
      if (!feed.id || seen.has(feed.id)) feed.id = uid();
      seen.add(feed.id);
      if (!Array.isArray(feed.episodes)) feed.episodes = [];
    });
  }

  async function loadFeeds() {
    const index = await storeGet(SHOW_INDEX_KEY, null);
    if (Array.isArray(index)) {
      const data = await Promise.all(index.map((meta) => storeGet(showKey(meta.id), null)));
      return index.map((meta, i) => {
        const d = data[i] || {};
        const feed = { ...meta, episodes: Array.isArray(d.episodes) ? d.episodes : [] }; // a missing list is refetched by the refresh
        if (d.artworkCached) { feed.artworkCached = d.artworkCached; feed.artworkCachedFor = d.artworkCachedFor; }
        return feed;
      });
    }
    const legacy = await storeGet(LEGACY_FEEDS_KEY, []);
    const feeds = Array.isArray(legacy) ? legacy : [];
    needsFeedMigration = feeds.length > 0;
    return feeds;
  }

  // One-time conversion from the single "aerial_feeds" value. The old value is deleted only after
  // everything has been written and read back correctly; on any doubt it is left untouched, this
  // session keeps saving the old way, and the conversion is tried again on the next start.
  async function migrateFeedStorage() {
    try {
      state.feeds.forEach(saveShow);
      saveFeeds(); // queued last, so the list only ever exists once every show has been written
      await flushWrites(true);
      const index = await storeGet(SHOW_INDEX_KEY, null);
      const data = await Promise.all(state.feeds.map((feed) => storeGet(showKey(feed.id), null)));
      const ok = Array.isArray(index) && index.length === state.feeds.length
        && state.feeds.every((feed, i) => index[i].id === feed.id && data[i] && Array.isArray(data[i].episodes) && data[i].episodes.length === feed.episodes.length);
      if (!ok) throw new Error('read-back check failed');
      storeDelete(LEGACY_FEEDS_KEY);
    } catch (e) {
      legacyFeedStorage = true;
      storeDelete(SHOW_INDEX_KEY); // must not look converted on the next start
    }
    needsFeedMigration = false;
  }

  const saveRadios = () => storeSet('aerial_radios', state.radios);
  // The show grid itself is on screen: not one show's page, and not the all-episodes search
  // (a redraw there would rebuild the text box and drop the keyboard mid-typing).
  const libraryVisible = () => state.tab === 'podcasts' && !state.openFeedId && !state.episodeSearch.open;
  const isCurrentEpisode = (url) => !!(state.nowPlaying && state.nowPlaying.epUrl === url);
  const isCurrentStation = (url) => !!(state.nowPlaying && state.nowPlaying.kind === 'radio' && state.nowPlaying.url === url);

  function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatDate(pubDateStr) {
    const d = new Date(pubDateStr);
    if (isNaN(d.getTime())) return '';
    const opts = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString(undefined, opts);
  }

  // Escape text put into an HTML/XML template, in text or attribute position alike.
  const ESC_CHARS = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  function esc(str) {
    return String(str == null ? '' : str).replace(/[&<>"]/g, (ch) => ESC_CHARS[ch]);
  }

  // Some stations are registered with UTF-8 text that was misread as Latin-1/Windows-1252 ("×©×œ×•×" instead
  // of "שלום"). If undoing that yields non-Latin letters (e.g. Hebrew), use the repaired text; otherwise keep it.
  const CP1252_EXTRA = { 0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F };
  function fixMojibake(str) {
    const text = String(str == null ? '' : str);
    if (!/[\u00c2-\u00f4]/.test(text)) return text;
    try {
      const bytes = Uint8Array.from(text, (ch) => {
        const n = ch.charCodeAt(0);
        if (n < 256) return n;
        if (CP1252_EXTRA[n]) return CP1252_EXTRA[n];
        throw new Error('not a misread string');
      });
      let fixed;
      try {
        fixed = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch (e) {
        // the last character may have lost an invisible byte: decode leniently and drop the broken tail
        fixed = new TextDecoder('utf-8').decode(bytes).replace(/\uFFFD/g, '');
        if (!/[\u0590-\u05ff\u0600-\u06ff\u0400-\u04ff]/.test(fixed) || fixed.length < text.length / 4) return text;
      }
      return /[\u0250-\uffff]/.test(fixed) ? fixed : text;
    } catch (e) {
      return text;
    }
  }

  /* ---------- fetch + RSS parsing ---------- */
  // One GET through the userscript manager (no CORS limits). Resolves with the response on a 2xx status.
  /* ---------- network: through the Aerial helper, directly, or through your own proxy ----------
     A web page may only read answers from servers that allow it (CORS), and most podcast feeds, covers
     and radio status pages do not. The Groovy helper userscript (Tampermonkey) makes such requests for
     the page. Without it, the server is tried directly and then, if one is set in Settings, your proxy.
     Playing audio needs none of this: the browser's player may load audio from anywhere. */
  // The error for servers that refuse web pages, when neither the helper nor a proxy can step in.
  function helperNeeded() {
    const err = new Error('this server does not let web pages read it. Install the helper (the “Groovy” script in Tampermonkey), or set a proxy in Settings → Connection.');
    err.needsHelper = true;
    return err;
  }
  const helper = { version: null, seq: 0, pending: new Map() };
  let helperFound;
  const helperReady = new Promise((r) => { helperFound = r; }); // true once the helper said hello, false after 1.5 s without
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data || e.data.aerialHelper !== 'out' || typeof e.data.json !== 'string') return;
    let msg;
    try { msg = JSON.parse(e.data.json); } catch (x) { return; }
    if (msg.type === 'hello') { helper.version = msg.version || '?'; helperFound(true); return; }
    const call = helper.pending.get(msg.id);
    if (!call) return;
    helper.pending.delete(msg.id);
    if (msg.error) call.reject(new Error(msg.error));
    else call.resolve(Object.assign({}, msg.result, { body: e.data.body }));
  });
  setTimeout(() => helperFound(false), 1500);
  window.postMessage({ aerialHelper: 'in', json: JSON.stringify({ type: 'hello' }) }, location.origin);

  function helperCall(type, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++helper.seq;
      helper.pending.set(id, { resolve, reject });
      window.postMessage({ aerialHelper: 'in', json: JSON.stringify(Object.assign({ type, id }, args)) }, location.origin);
      setTimeout(() => { if (helper.pending.delete(id)) reject(new Error('timed out')); }, timeoutMs || 60000);
    });
  }

  const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return ''; } };
  const directRefused = new Set(); // hosts that did not let this page read them (this session)

  // One request, any status. Resolves { status, responseText | response, responseHeaders, finalUrl, wholeFile }.
  async function rawRequest(url, opts = {}) {
    if (helper.version) {
      const r = await helperCall('request', { url, responseType: opts.responseType, headers: opts.headers, timeout: opts.timeout, probe: !!opts.probe }, (opts.timeout || 45000) + 5000);
      return { status: r.status, finalUrl: r.finalUrl, responseHeaders: r.responseHeaders || '', wholeFile: r.wholeFile, responseText: typeof r.body === 'string' ? r.body : undefined, response: r.body };
    }
    const host = hostOf(url);
    if (!directRefused.has(host)) {
      try { return await fetchOnce(url, url, opts, false); } catch (e) {
        if (/timed out/.test(e.message)) throw e;
        directRefused.add(host); // a refused read looks like a network error to the page
      }
    }
    if (state.proxy) return fetchOnce(state.proxy + encodeURIComponent(url), url, opts, true);
    throw helperNeeded();
  }

  async function fetchOnce(fetchUrl, originalUrl, { responseType, headers, timeout, probe }, viaProxy) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeout || 45000);
    try {
      const res = await fetch(fetchUrl, { headers: headers || {}, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
      const out = {
        status: res.status,
        finalUrl: viaProxy ? (res.headers.get('x-final-url') || originalUrl) : res.url,
        responseHeaders: [...res.headers].map(([k, v]) => k + ': ' + v).join('\r\n'),
      };
      // a check needs only the start: stop on a whole big file, and on a live stream (no length, never ends)
      const len = res.headers.get('content-length');
      if (probe && res.status === 200 && (len === null || +len > 2e6) && !/mpegurl|xml|json|html|text/i.test(res.headers.get('content-type') || '')) { out.wholeFile = true; ctl.abort(); return out; }
      if (responseType === 'blob') out.response = await res.blob();
      else if (responseType === 'arraybuffer') out.response = await res.arrayBuffer();
      else out.responseText = await res.text();
      return out;
    } catch (e) {
      throw new Error(timedOut ? 'timed out' : 'network error');
    } finally {
      clearTimeout(timer);
    }
  }

  function netRequest(url, { responseType, headers, timeout, allowNotModified } = {}) {
    return rawRequest(url, { responseType, headers, timeout }).then((res) => {
      if ((res.status >= 200 && res.status < 300) || (allowNotModified && res.status === 304)) return res;
      throw new Error('HTTP ' + res.status);
    });
  }

  // The time limit matters: a server that never answers would otherwise hold up a whole refresh forever.
  function fetchText(url, timeout = 45000) {
    return netRequest(url, { timeout }).then((res) => res.responseText);
  }

  function fetchJson(url, headers) {
    return netRequest(url, { headers, timeout: 20000 }).then((res) => JSON.parse(res.responseText));
  }

  // Runs fn over items with at most `limit` of them in flight at once.
  async function runPool(items, limit, fn) {
    const queue = items.slice();
    const worker = async () => { while (queue.length) await fn(queue.shift()); };
    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  }

  // Show notes as plain text. Done with string replacements instead of an HTML parser: a feed has
  // hundreds of episodes, and building a document for each one was the most expensive part of a refresh.
  const NAMED_ENTITIES = { amp: 38, lt: 60, gt: 62, quot: 34, apos: 39, nbsp: 160, ndash: 8211, mdash: 8212, hellip: 8230, lsquo: 8216, rsquo: 8217, ldquo: 8220, rdquo: 8221, laquo: 171, raquo: 187, bull: 8226, middot: 183, copy: 169, reg: 174, trade: 8482, deg: 176, euro: 8364, pound: 163, times: 215 };
  const entityCache = new Map();
  let entityDecoder = null;
  function decodeEntity(whole, body) {
    if (body[0] === '#') {
      const n = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : whole;
    }
    if (NAMED_ENTITIES[body]) return String.fromCharCode(NAMED_ENTITIES[body]);
    if (!entityCache.has(body)) { // rare names: let the browser decode it once
      entityDecoder = entityDecoder || document.createElement('textarea');
      entityDecoder.innerHTML = whole;
      entityCache.set(body, entityDecoder.value);
    }
    return entityCache.get(body);
  }
  // Light display keeps only the start of each episode's show notes (less memory on weak devices).
  const LITE_NOTES = 600;
  function trimNotes(episodes) {
    for (const e of episodes) if (e.description && e.description.length > LITE_NOTES) e.description = e.description.slice(0, LITE_NOTES) + '...';
  }

  function stripHtml(str) {
    if (!str) return '';
    if (str.indexOf('<') < 0 && str.indexOf('&') < 0) return str.replace(/\s+/g, ' ').trim();
    return str
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<\/?(br|p|div|li|ul|ol|h[1-6]|tr|td|th|table|blockquote|section|article|hr)\b[^>]*>/gi, ' ') // block breaks become spaces
      .replace(/<[^>]*>/g, '') // inline tags vanish without a space
      .replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, decodeEntity)
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Episodes can carry their own cover: <itunes:image href>, or Media RSS
  // <media:thumbnail url> / <media:content medium="image" url>.
  function parseEpisodeArtwork(item) {
    const itunesImg = item.getElementsByTagName('itunes:image')[0];
    if (itunesImg && itunesImg.getAttribute('href')) return itunesImg.getAttribute('href').trim();
    const thumb = item.getElementsByTagName('media:thumbnail')[0];
    if (thumb && thumb.getAttribute('url')) return thumb.getAttribute('url').trim();
    const mediaImg = Array.from(item.getElementsByTagName('media:content')).find((m) =>
      m.getAttribute('url') && (m.getAttribute('medium') === 'image' || /^image\//.test(m.getAttribute('type') || '')));
    return mediaImg ? mediaImg.getAttribute('url').trim() : null;
  }

  function parseFeed(xmlText, feedUrl) {
    const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
    const channelTitleEl = doc.querySelector('channel > title');
    const title = (channelTitleEl ? channelTitleEl.textContent : feedUrl).trim();

    let artwork = null;
    const imageUrlEl = doc.querySelector('channel > image > url');
    if (imageUrlEl) artwork = imageUrlEl.textContent.trim();
    if (!artwork) {
      const itunesImageEls = doc.getElementsByTagName('itunes:image');
      if (itunesImageEls.length) artwork = itunesImageEls[0].getAttribute('href');
    }

    let description = '';
    const descEl = doc.querySelector('channel > description');
    if (descEl) description = descEl.textContent.trim();
    if (!description) {
      const summaryEls = doc.getElementsByTagName('itunes:summary');
      if (summaryEls.length) description = summaryEls[0].textContent.trim();
    }
    description = stripHtml(description);

    const episodes = Array.from(doc.querySelectorAll('item')).map((item) => {
      const enclosure = item.querySelector('enclosure');
      const titleEl = item.querySelector('title');
      const dateEl = item.querySelector('pubDate');
      let epDescription = '';
      const epDescEl = item.querySelector('description');
      if (epDescEl) epDescription = epDescEl.textContent.trim();
      if (!epDescription) {
        const epSummaryEls = item.getElementsByTagName('itunes:summary');
        if (epSummaryEls.length) epDescription = epSummaryEls[0].textContent.trim();
      }
      const epArtwork = parseEpisodeArtwork(item);
      let epDuration = 0;
      const durEls = item.getElementsByTagName('itunes:duration');
      if (durEls.length) {
        const parts = durEls[0].textContent.trim().split(':').map(Number);
        if (parts.length && parts.every((n) => isFinite(n))) epDuration = parts.reduce((acc, n) => acc * 60 + n, 0);
      }
      return {
        title: (titleEl ? titleEl.textContent : 'Untitled').trim(),
        pubDate: dateEl ? dateEl.textContent : '',
        url: enclosure ? enclosure.getAttribute('url') : null,
        description: stripHtml(epDescription),
        ...(epDuration > 0 ? { duration: Math.round(epDuration) } : {}),
        // stored only when it differs from the show's cover, to keep saved feeds small
        ...(epArtwork && epArtwork !== artwork ? { artwork: epArtwork } : {}),
      };
    }).filter((ep) => ep.url);

    const stamps = new Map(episodes.map((ep) => [ep, Date.parse(ep.pubDate)]));
    episodes.sort((a, b) => (stamps.get(b) - stamps.get(a)) || 0);

    // studio / author: channel-level itunes:author, else the owner's name
    let author = '';
    const channelEl = doc.querySelector('channel');
    if (channelEl) {
      const kids = Array.from(channelEl.children);
      const authorEl = kids.find((k) => k.tagName === 'itunes:author');
      if (authorEl) author = authorEl.textContent.trim();
      if (!author) {
        const ownerEl = kids.find((k) => k.tagName === 'itunes:owner');
        const nameEl = ownerEl && Array.from(ownerEl.children).find((k) => k.tagName === 'itunes:name');
        if (nameEl) author = nameEl.textContent.trim();
      }
    }

    return { title, artwork, description, episodes, author };
  }

  function makeFeed(parsed, source, fallbackTitle) {
    return { id: uid(), ...source, title: parsed.title || fallbackTitle || '', artwork: parsed.artwork, description: parsed.description, author: parsed.author || '', episodes: parsed.episodes, skipStart: 0, skipEnd: 0, hasNew: false, episodeSort: 'new-old' };
  }

  function registerFeeds(feeds) {
    state.feeds.push(...feeds);
    ensureFeedIds();
    feeds.forEach(saveShow);
    saveFeeds();
    render();
    feeds.forEach((feed) => cacheFeedArtwork(feed));
  }

  async function addFeed(url) {
    registerFeeds([makeFeed(parseFeed(await fetchText(url), url), { url })]);
  }

  function removeFeed(id) {
    state.feeds = state.feeds.filter((f) => f.id !== id);
    storeDelete(showKey(id));
    saveFeeds();
    render();
  }

  // Show notes are left out on purpose: when only their wording differs (for example after a change in how
  // they are cleaned up), rewriting every show is not worth it. New notes come in with the next real change.
  const EPISODE_FIELDS = ['url', 'title', 'pubDate', 'duration', 'artwork'];
  function sameEpisodes(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      for (const key of EPISODE_FIELDS) if (a[i][key] !== b[i][key]) return false;
    }
    return true;
  }

  // Merges a freshly parsed feed into the saved one. Changed episodes are saved for that show alone;
  // returns true when anything changed, so the caller knows the list of shows needs saving too.
  function applyParsedFeedUpdate(feed, parsed) {
    if (state.lite) trimNotes(parsed.episodes);
    let changed = false;
    if (!sameEpisodes(feed.episodes, parsed.episodes)) {
      const existingUrls = new Set(feed.episodes.map((e) => e.url));
      // a show with no stored list (just restored from a backup) gets its list, not a "new" dot
      if (feed.episodes.length && parsed.episodes.some((e) => !existingUrls.has(e.url))) feed.hasNew = true;
      feed.episodes = parsed.episodes;
      saveShow(feed);
      changed = true;
    }
    for (const key of ['title', 'artwork', 'description', 'author']) {
      if (parsed[key] && parsed[key] !== feed[key]) { feed[key] = parsed[key]; changed = true; }
    }
    cacheFeedArtwork(feed); // no-op if the artwork URL hasn't changed since it was cached
    return changed;
  }

  // A cheap fingerprint of a feed's episode list, taken from the raw text without parsing it: how many
  // <item>s, plus the first three and the last enclosure address. If it matches the one from the last full
  // read, no episode was added or removed. (A full read still happens at least once a day, which also picks
  // up edited titles and show notes.)
  // True when the feed's <item> count and the scanned addresses match the stored episodes: then the stored
  // list is already right and the feed need not be read in full (used once, when no fingerprint exists yet).
  function fingerprintMatchesStored(feed, fingerprint) {
    const parts = fingerprint.split('|');
    if (+parts[0] !== feed.episodes.length) return false;
    const urls = new Set(feed.episodes.map((e) => e.url));
    return parts.slice(1).filter(Boolean).every((u) => urls.has(u.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, decodeEntity)));
  }

  function feedFingerprint(text) {
    let count = 0;
    for (let i = text.indexOf('<item'); i !== -1; i = text.indexOf('<item', i + 5)) {
      const c = text.charCodeAt(i + 5);
      if (c === 62 || c === 32 || c === 9 || c === 10 || c === 13) count++; // "<item>" or "<item ...", not "<itemFoo"
    }
    const re = /<enclosure\b[^>]*?\burl\s*=\s*["']([^"']+)["']/gi;
    const urls = [];
    let m;
    while (urls.length < 3 && (m = re.exec(text))) urls.push(m[1]);
    re.lastIndex = Math.max(0, text.lastIndexOf('<enclosure'));
    m = re.exec(text);
    return count + '|' + urls.join('|') + '|' + (m ? m[1] : '');
  }
  const FULL_READ_EVERY = 24 * 3600 * 1000;
  const headerValue = (headers, name) => ((new RegExp('^' + name + ':\\s*(.+)$', 'im').exec(headers || '') || [])[1] || '').trim();
  // Lets the screen respond between feeds: each full read is one long piece of work.
  const pause = () => new Promise((r) => (window.requestIdleCallback ? requestIdleCallback(() => r(), { timeout: 300 }) : setTimeout(r, 30)));

  // Resolves true when the show changed (episodes, details, or what is remembered for the next check).
  async function refreshFeed(feed) {
    if (feed.local) return false; // loaded from a local file - nothing to refetch over the network
    try {
      const headers = {};
      if (feed.episodes.length) { // with nothing stored, "not modified" would leave the show empty
        if (feed.etag) headers['If-None-Match'] = feed.etag;
        if (feed.lastModified) headers['If-Modified-Since'] = feed.lastModified;
      }
      const res = await netRequest(feed.url, { headers, timeout: 45000, allowNotModified: true });
      if (res.status === 304) return false; // the server says nothing changed
      const text = res.responseText || '';
      const etag = headerValue(res.responseHeaders, 'etag'), lastModified = headerValue(res.responseHeaders, 'last-modified');
      let metaChanged = false;
      if ((etag || undefined) !== feed.etag) { feed.etag = etag || undefined; metaChanged = true; }
      if ((lastModified || undefined) !== feed.lastModified) { feed.lastModified = lastModified || undefined; metaChanged = true; }
      const fingerprint = feedFingerprint(text);
      if (fingerprint === feed.fingerprint && feed.episodes.length && Date.now() - (feed.readAt || 0) < FULL_READ_EVERY) return metaChanged;
      if (!feed.fingerprint && feed.episodes.length && fingerprintMatchesStored(feed, fingerprint)) {
        feed.fingerprint = fingerprint;
        feed.readAt = Date.now();
        return true; // only the small list of shows is saved
      }
      await pause();
      const parsed = parseFeed(text, feed.url);
      // An answer with no episodes for a show that has some is not the feed (Wi-Fi login page,
      // error page served as "200 OK"): keep what we have instead of emptying the show.
      if (!parsed.episodes.length && feed.episodes.length) return metaChanged;
      applyParsedFeedUpdate(feed, parsed);
      feed.fingerprint = fingerprint;
      feed.readAt = Date.now();
      return true;
    } catch (e) {
      return false; // feed temporarily unreachable; keep existing cached data
    }
  }

  async function refreshAllFeeds() {
    let changed = false;
    await runPool(state.feeds, state.lite ? 1 : 2, async (feed) => { if (await refreshFeed(feed)) changed = true; });
    if (!changed) return;
    saveFeeds();
    renderTabs();
    if (libraryVisible()) render();
  }

  async function importOpml(file) {
    const doc = new DOMParser().parseFromString(await file.text(), 'text/xml');
    const known = new Set(state.feeds.map((f) => f.url));
    const urls = [];
    let skipped = 0, failed = 0;
    doc.querySelectorAll('outline[xmlUrl]').forEach((outline) => {
      const url = outline.getAttribute('xmlUrl');
      if (!url || known.has(url)) { skipped++; return; }
      known.add(url);
      urls.push(url);
    });
    // fetched a few at a time, then added in the order of the file
    const fetched = new Array(urls.length);
    await runPool(urls.map((url, i) => ({ url, i })), 4, async ({ url, i }) => {
      try { fetched[i] = makeFeed(parseFeed(await fetchText(url), url), { url }); } catch (e) { failed++; }
    });
    const added = fetched.filter(Boolean);
    if (added.length) registerFeeds(added);
    alert(`Import done: ${added.length} added, ${skipped} already had, ${failed} failed.`);
  }

  function shareLink(title, url, what) {
    if (navigator.share) {
      navigator.share({ title, url }).catch(() => {});
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(() => alert(what + ' link copied to clipboard.')).catch(() => alert('Could not copy link.'));
    } else {
      alert(url);
    }
  }

  function shareShow(feed) {
    if (feed.local) { alert('This show was loaded from a local file, so it has no link to share.'); return; }
    shareLink(feed.title, feed.url, 'Feed');
  }

  function shareEpisode(ep) { shareLink(ep.title, ep.url, 'Episode'); }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000); // some mobile browsers start the download a moment after the click
  }

  const today = () => new Date().toISOString().slice(0, 10);

  function exportAllOpml() {
    const items = state.feeds.filter((f) => !f.local).map((f) => `<outline text="${esc(f.title)}" title="${esc(f.title)}" type="rss" xmlUrl="${esc(f.url)}"/>`).join('\n');
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
<head><title>Groovy Subscriptions</title></head>
<body>
${items}
</body>
</opml>`;
    saveBlob(new Blob([opml], { type: 'text/x-opml' }), 'groovy-subscriptions-' + today() + '.opml');
  }

  async function downloadEpisodeAudio(ep) {
    const res = await netRequest(ep.url, { responseType: 'blob' });
    let ext = 'mp3';
    try { ext = (/\.([a-z0-9]{2,4})$/i.exec(new URL(ep.url).pathname) || [])[1] || 'mp3'; } catch (e) { /* keep mp3 */ }
    // letters and digits of any alphabet are kept, so a non-Latin title doesn't collapse to "-"
    const name = (ep.title || '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'episode';
    saveBlob(res.response, name + '.' + ext);
  }

  // Cached covers are large and are rebuilt automatically from the cover URLs, so they stay out of the backup.
  function withoutCachedCovers(list) {
    return list.map(({ artworkCached, artworkCachedFor, ...rest }) => rest);
  }

  // The backup keeps the shows and their settings, not their episode lists (with all the show notes these
  // are most of the size): a restore reads every feed again. What was remembered about the last read goes
  // too, so that read is a full one.
  function showsForBackup() {
    return withoutCachedCovers(state.feeds).map(({ episodes, etag, lastModified, fingerprint, readAt, ...rest }) => rest);
  }

  function exportBackup() {
    const backup = {
      version: 1,
      exportedAt: new Date().toISOString(),
      feeds: showsForBackup(),
      radios: withoutCachedCovers(state.radios),
      played: state.played,
      progress: state.progress,
    };
    saveBlob(new Blob([JSON.stringify(backup)], { type: 'application/json' }), 'groovy-backup-' + today() + '.json'); // compact, no indentation
  }

  async function importBackup(file) {
    const text = await file.text();
    const backup = JSON.parse(text);
    if (!backup || !Array.isArray(backup.feeds)) throw new Error('Not a valid Groovy backup file');
    const replacedIds = state.feeds.map((f) => f.id);
    state.feeds = backup.feeds || [];
    ensureFeedIds();
    const keptIds = new Set(state.feeds.map((f) => f.id));
    replacedIds.forEach((id) => { if (!keptIds.has(id)) storeDelete(showKey(id)); }); // shows the backup doesn't contain
    state.radios = backup.radios || [];
    state.played = backup.played || {};
    state.progress = backup.progress || {};
    forgetPositionNote(); // positions now come from the backup
    state.feeds.forEach(saveShow);
    saveFeeds();
    saveRadios();
    storeSet('aerial_played', state.played);
    storeSet('aerial_progress', state.progress);
    render();
    cacheAllFeedArtwork().catch(() => {}); // covers were left out of the backup; fetch them again
    cacheAllStationArtwork().catch(() => {});
    // backups from 1.3 on have no episode lists: read the feeds now (older backups have them, and a
    // normal check is enough)
    if (state.feeds.some((f) => !f.episodes.length)) refreshAllFeeds().catch(() => {});
  }

  function addRadio(name, url, artwork, altUrl) {
    const station = { id: uid(), name: fixMojibake(name), url, artwork: artwork || null };
    if (altUrl && altUrl !== url) station.altUrls = [altUrl]; // backup stream tried when the main one drops
    state.radios.push(station);
    saveRadios();
    render();
    cacheStationArtwork(station).catch(() => {});
  }

  function removeRadio(id) {
    state.radios = state.radios.filter((r) => r.id !== id);
    saveRadios();
    render();
  }

  /* ---------- search (discovery) ---------- */
  async function searchPodcastsItunes(query) {
    const data = await fetchJson('https://itunes.apple.com/search?media=podcast&limit=25&term=' + encodeURIComponent(query));
    return (data.results || []).filter((r) => r.feedUrl).map((r) => ({
      title: r.collectionName || r.trackName,
      artist: r.artistName,
      feedUrl: r.feedUrl,
      artwork: r.artworkUrl600 || r.artworkUrl100,
    }));
  }

  async function fetchFeedDescription(feedUrl) {
    const text = await fetchText(feedUrl);
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const descEl = doc.querySelector('channel > description') || doc.getElementsByTagName('itunes:summary')[0];
    return descEl ? stripHtml(descEl.textContent.trim()) : '';
  }

  async function searchStations(query) {
    const data = await fetchJson('https://de1.api.radio-browser.info/json/stations/search?limit=25&hidebroken=true&name=' + encodeURIComponent(query), { 'User-Agent': 'GroovyUserscript/1.0' });
    return (Array.isArray(data) ? data : []).filter((s) => s.url_resolved || s.url).map((s) => ({
      name: fixMojibake(s.name),
      url: s.url_resolved || s.url,
      favicon: s.favicon,
      altUrl: (s.url && s.url_resolved && s.url !== s.url_resolved) ? s.url : null,
    }));
  }

  /* ---------- dynamic accent color from artwork ---------- */
  function hslToHex(h, s, l) {
    function hue2rgb(p, q, t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    let r, g, b;
    if (s === 0) { r = g = b = l; }
    else {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    const toHex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
    return '#' + toHex(r) + toHex(g) + toHex(b);
  }

  function gentleHexFromRgb(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        case b: h = (r - g) / d + 4; break;
      }
      h /= 6;
    }
    const gentleS = Math.min(s * 0.5, 0.4);
    const gentleL = Math.min(Math.max(l, 0.55), 0.72);
    return hslToHex(h, gentleS, gentleL);
  }

  // Downloads an image and returns a small JPEG copy (data URL). The download is decoded straight from
  // memory, not first turned into a text copy 1.3x its size, and files over 12 MB are not decoded at all.
  const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
  async function fetchSmallImage(imageUrl, size) {
    if (!imageUrl) throw new Error('no url');
    const res = await netRequest(imageUrl, { responseType: 'blob', timeout: 30000 });
    let blob = res.response;
    if (!blob || !blob.size || blob.size > MAX_IMAGE_BYTES) throw new Error('image missing or too large');
    if (!/^image\//.test(blob.type)) blob = new Blob([blob], { type: 'image/jpeg' }); // servers that say octet-stream: the browser still detects the real format
    const url = URL.createObjectURL(blob);
    try { return await resizeImageDataUrl(url, size); } finally { URL.revokeObjectURL(url); }
  }

  function extractAccentColorFromDataUrl(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl) { resolve(null); return; }
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 24;
          canvas.height = 24;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, 24, 24);
          const data = ctx.getImageData(0, 0, 24, 24).data;
          let r = 0, g = 0, b = 0, n = 0;
          for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
          resolve(gentleHexFromRgb(r / n, g / n, b / n));
        } catch (e) { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  function resizeImageDataUrl(dataUrl, maxSize) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
          const w = Math.max(1, Math.round(img.naturalWidth * scale));
          const h = Math.max(1, Math.round(img.naturalHeight * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.82));
        } catch (e) { resolve(dataUrl); } // canvas export failed — fall back to the unresized copy
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  // Many covers finish caching within moments of each other; redraw once.
  let renderTimer = null;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => { renderTimer = null; render(); }, 300);
  }

  // Cover art would otherwise be re-fetched from the network on every app open. Once per show or
  // station (or whenever its artwork URL changes) it is fetched (through the helper when present), shrunk to
  // thumbnail size and saved on the item itself; every view draws artworkCached ahead of artwork.
  const artworkInFlight = new WeakSet(); // refresh and start-up caching can ask for the same cover at once
  async function cacheArtwork(item, size, save, isVisible) {
    const src = item.artwork;
    if (!src || item.artworkCachedFor === src || artworkInFlight.has(item)) return;
    artworkInFlight.add(item);
    try {
      const resized = await fetchSmallImage(src, size);
      if (!resized) return;
      item.artworkCached = resized;
      item.artworkCachedFor = src;
      save(item);
      if (isVisible()) scheduleRender();
    } catch (e) {
      // couldn't fetch/resize — views fall back to the live artwork URL
    } finally {
      artworkInFlight.delete(item);
    }
  }

  const cacheFeedArtwork = (feed) => cacheArtwork(feed, 300, saveShow, libraryVisible);
  const cacheStationArtwork = (station) => cacheArtwork(station, 200, saveRadios, () => state.tab === 'radios');
  const cacheAllFeedArtwork = () => runPool(state.feeds, 1, cacheFeedArtwork); // one image in memory at a time
  const cacheAllStationArtwork = () => runPool(state.radios, 1, cacheStationArtwork);

  /* ---------- shared player ---------- */
  const audio = new Audio();
  audio.preload = 'none';

  let outputVolume = 1;  // what the listener is meant to hear
  let skipQuiet = false; // a radio skip-start is holding the sound down (see applyStationSkipStart)
  function applyVolume() {
    audio.volume = skipQuiet ? Math.min(outputVolume, SKIP_VOLUME) : outputVolume;
  }
  function setOutputVolume(v) {
    outputVolume = v;
    applyVolume();
  }

  let seeking = false;
  let currentSeekTrackEl = null;

  function seekRatioFromEvent(e) {
    if (!currentSeekTrackEl) return 0;
    const rect = currentSeekTrackEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    return Math.min(1, Math.max(0, rect.width ? x / rect.width : 0));
  }

  window.addEventListener('pointerup', (e) => {
    if (!seeking) return;
    seeking = false;
    if (isFinite(audio.duration)) audio.currentTime = seekRatioFromEvent(e) * audio.duration;
  });
  // A touch the system takes over (gesture, notification shade) ends with pointercancel, not pointerup;
  // without this the seek bar stayed "held" and the position stopped updating and saving.
  window.addEventListener('pointercancel', () => { seeking = false; });

  /* ---------- shared drag-to-reorder (list rows or grid tiles, mouse + touch) ---------- */
  let dragReorderState = null; // { el, containerEl, placeholder, pointerId, offsetX, offsetY, onDrop }

  function startDragReorder(e, itemEl, containerEl, onDrop) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const rect = itemEl.getBoundingClientRect();
    const placeholder = document.createElement('div');
    placeholder.className = 'ar-drag-placeholder';
    placeholder.style.width = rect.width + 'px';
    placeholder.style.height = rect.height + 'px';
    itemEl.parentNode.insertBefore(placeholder, itemEl);
    itemEl.classList.add('ar-dragging');
    itemEl.style.position = 'fixed';
    itemEl.style.left = rect.left + 'px';
    itemEl.style.top = rect.top + 'px';
    itemEl.style.width = rect.width + 'px';
    itemEl.style.margin = '0';
    // reparent under the app root (not document.body) so themed CSS custom
    // properties (--ar-*) still cascade to the floating tile while it drags
    document.getElementById('aerial-app').appendChild(itemEl);
    dragReorderState = {
      el: itemEl,
      containerEl,
      placeholder,
      pointerId: e.pointerId,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
      onDrop,
    };
  }

  window.addEventListener('pointermove', (e) => {
    const d = dragReorderState;
    if (!d || e.pointerId !== d.pointerId) return;
    e.preventDefault();
    d.el.style.left = (e.clientX - d.offsetX) + 'px';
    d.el.style.top = (e.clientY - d.offsetY) + 'px';
    const prevVisibility = d.el.style.visibility;
    d.el.style.visibility = 'hidden'; // exclude the floating tile from the hit-test below
    const under = document.elementFromPoint(e.clientX, e.clientY);
    d.el.style.visibility = prevVisibility;
    const targetItem = under && under.closest('[data-reorder-item]');
    if (!targetItem || targetItem === d.placeholder || !d.containerEl.contains(targetItem)) return;
    const rect = targetItem.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    let before;
    if (Math.abs(e.clientY - midY) > rect.height * 0.25) {
      before = e.clientY < midY;
    } else {
      before = e.clientX < (rect.left + rect.width / 2);
    }
    d.containerEl.insertBefore(d.placeholder, before ? targetItem : targetItem.nextSibling);
  });

  function endDragReorder(e) {
    const d = dragReorderState;
    if (!d || e.pointerId !== d.pointerId) return;
    d.placeholder.parentNode.insertBefore(d.el, d.placeholder);
    d.placeholder.remove();
    d.el.style.position = '';
    d.el.style.left = '';
    d.el.style.top = '';
    d.el.style.width = '';
    d.el.style.margin = '';
    d.el.classList.remove('ar-dragging');
    const newOrder = Array.from(d.containerEl.children)
      .map((c) => c.getAttribute('data-reorder-item'))
      .filter(Boolean);
    dragReorderState = null;
    d.onDrop(newOrder);
  }

  window.addEventListener('pointerup', endDragReorder);
  window.addEventListener('pointercancel', endDragReorder);

  function reorderById(list, orderedIds) {
    const byId = new Map(list.map((x) => [x.id, x]));
    const placed = new Set(orderedIds);
    return orderedIds.map((id) => byId.get(id)).filter(Boolean).concat(list.filter((x) => !placed.has(x.id)));
  }

  function applyFeedOrder(orderedIds) {
    state.feeds = reorderById(state.feeds, orderedIds);
    saveFeeds();
    render();
  }

  function applyRadioOrder(orderedIds) {
    state.radios = reorderById(state.radios, orderedIds);
    saveRadios();
    render();
  }

  // The small cover saved for the show or station, if any.
  function savedCoverFor(np) {
    const owner = np.kind === 'podcast' ? feedForNowPlaying(np) : state.radios.find((r) => r.url === np.url);
    return (owner && owner.artworkCached) || null;
  }

  // The notification / lock screen only ever gets a small copy of the cover. Given the original address,
  // the browser downloads and decodes the full image itself (covers can be 3000 px, about 36 MB once
  // decoded), which can be enough to make a weak device close the browser while playing.
  function updateMediaSessionMetadata(np) {
    if (!('mediaSession' in navigator)) return;
    const art = np.artwork && np.artwork.startsWith('data:') ? np.artwork : savedCoverFor(np);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: fixMojibake(np.title),
        artist: np.kind === 'radio' ? 'Radio' : 'Podcast',
        album: 'Groovy',
        artwork: art ? [{ src: art, type: 'image/jpeg' }] : [],
      });
    } catch (e) { /* ignore */ }
  }

  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => resumeAudio());
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    try {
      navigator.mediaSession.setActionHandler('seekbackward', () => skip(-15));
      navigator.mediaSession.setActionHandler('seekforward', () => skip(30));
    } catch (e) { /* older browsers may not support these */ }
    try { navigator.mediaSession.setActionHandler('nexttrack', () => playNextManual()); } catch (e) { /* not supported */ }
  }

  // Cover for the Android notification / lock screen. The raw image can be huge (some shows ship 3000px
  // covers) or have a wrong content type, and then Android silently shows no cover, so it is always
  // re-encoded as a 512px JPEG. If the original can't be fetched or decoded, the show's cached cover is used.
  let npArtCache = { src: null, small: null }; // consecutive episodes of one show share a cover: fetch it once
  function refineNowPlayingVisuals(np) {
    if (!np.artwork) return;
    const src = np.artwork;
    const owner = np.kind === 'podcast' ? feedForNowPlaying(np) : state.radios.find((r) => r.url === np.url);
    const smallCover = owner && owner.artworkCached && owner.artworkCachedFor === src ? Promise.resolve(owner.artworkCached) // the show's own cover: already saved small
      : npArtCache.src === src ? Promise.resolve(npArtCache.small)
      : fetchSmallImage(src, 512) // an episode with its own picture
        .catch(() => null)
        .then((small) => { if (small) npArtCache = { src, small }; return small; });
    smallCover.then((small) => {
      if (!state.nowPlaying || state.nowPlaying.url !== np.url) return null;
      const feed = np.kind === 'podcast' ? feedForNowPlaying(np) : null;
      const art = small || (feed && feed.artworkCached) || null;
      if (!art) return null;
      updateMediaSessionMetadata({ ...state.nowPlaying, artwork: art });
      return state.lite ? null : extractAccentColorFromDataUrl(art);
    }).then((hex) => {
      if (hex && state.nowPlaying && state.nowPlaying.url === np.url && playerEl) {
        setAccent(hex);
      }
    }).catch(() => {});
  }

  // Live streams can't be seeked past an ad/jingle intro, so the intro is silenced for the station's
  // configured time instead. Shared by every path that can start radio audio (fresh tap, resume from
  // pause, lock-screen/hardware play button) so none of them skip it.
  // It is silenced by volume, not with the "muted" switch. To the browser a muted player is not playing
  // sound: with the screen off or the browser in the background it gets no media notification, the page
  // is put to sleep, and the timer that should end the mute never runs, so the station never starts.
  // At this volume the player still counts as playing. The end of the skip is also checked from the
  // audio's own progress events, which keep arriving where timers are slowed down or stopped.
  const SKIP_VOLUME = 0.001; // -60 dB: not audible
  let skipUnmuteTimer = null, skipTicker = null;

  function applyStationSkipStart(url) {
    const station = state.radios.find((s) => s.url === url);
    const skipSeconds = station ? (station.skipStart || 0) : 0;
    if (skipSeconds <= 0) return;
    stopSkipCountdown();
    skipQuiet = true;
    applyVolume();
    state.skipEndsAt = Date.now() + skipSeconds * 1000;
    skipUnmuteTimer = setTimeout(stopSkipCountdown, skipSeconds * 1000);
    // 1s ticker just refreshes the status line's remaining-seconds number
    skipTicker = setInterval(updateStationStatusLine, 1000);
    updateStationStatusLine();
  }

  // Ends the skip and brings the sound back. (Pausing ends it too; resumeAudio() applies it again.)
  function stopSkipCountdown() {
    if (skipUnmuteTimer) { clearTimeout(skipUnmuteTimer); skipUnmuteTimer = null; }
    if (skipTicker) { clearInterval(skipTicker); skipTicker = null; }
    state.skipEndsAt = 0;
    if (skipQuiet) { skipQuiet = false; applyVolume(); }
    updateStationStatusLine();
  }

  function endSkipIfDue() {
    if (state.skipEndsAt && Date.now() >= state.skipEndsAt) stopSkipCountdown();
  }

  function skipSecondsLeft() {
    if (!state.skipEndsAt) return 0;
    return Math.max(0, Math.ceil((state.skipEndsAt - Date.now()) / 1000));
  }

  // The one status line under the station name shows "Buffering…" while
  // connecting, then whatever now-playing text we have (if any) once actual
  // audio is flowing — never both, buffering always wins while it's true.
  function updateStationStatusLine() {
    if (!elBuffering) return;
    let text = '';
    if (state.nowPlaying && state.nowPlaying.kind === 'radio') {
      const left = skipSecondsLeft();
      const reconnectLeft = state.reconnectAt ? Math.max(0, Math.ceil((state.reconnectAt - Date.now()) / 1000)) : 0;
      if (reconnectLeft > 0) text = 'Reconnecting… ' + reconnectLeft + 's';
      else if (state.reconnectFailed) text = 'Connection lost — tap play to retry';
      else if (state.buffering) text = 'Buffering…' + (left > 0 ? ' ' + left + 's' : '');
      else if (left > 0) text = 'Skipping intro… ' + left + 's';
      else text = state.stationNowPlayingText || '';
    }
    // The station's current track scrolls when it is too long (like long titles); status messages stay still.
    const isTrack = !!text && text === state.stationNowPlayingText;
    const key = (isTrack ? 't:' : 's:') + text;
    if (elBuffering.dataset.shown === key) return;
    elBuffering.dataset.shown = key;
    elBuffering.style.display = text ? 'block' : 'none';
    let track = elBuffering.querySelector('.ar-status-track');
    if (!track) {
      elBuffering.textContent = '';
      track = document.createElement('div');
      track.className = 'ar-title-marquee-track ar-status-track';
      elBuffering.appendChild(track);
    }
    if (isTrack) setupMarquee(track, elBuffering, text);
    else { track.classList.remove('ar-marquee-active'); track.textContent = text; }
  }

  function setBuffering(v) {
    state.buffering = v;
    updateStationStatusLine();
  }

  function setStationNowPlayingText(text) {
    state.stationNowPlayingText = text || null;
    updateStationStatusLine();
  }

  // Best-effort only: works when a station happens to run a standard
  // Icecast2 server exposing /status-json.xsl at the same origin as its
  // stream URL. Most stations (especially larger/commercial ones) won't
  // expose this, or run something else entirely — fails silently either way.
  let nowPlayingMetaTimer = null;

  function stopNowPlayingMeta() {
    if (nowPlayingMetaTimer) { clearInterval(nowPlayingMetaTimer); nowPlayingMetaTimer = null; }
    setStationNowPlayingText(null);
  }

  async function pollStationNowPlaying(streamUrl) {
    let origin, path;
    try {
      const u = new URL(streamUrl);
      origin = u.origin;
      path = u.pathname;
    } catch (e) { return; }
    try {
      const text = await fetchText(origin + '/status-json.xsl', 10000);
      const data = JSON.parse(text);
      let sources = data && data.icestats ? data.icestats.source : null;
      if (!sources) return;
      if (!Array.isArray(sources)) sources = [sources];
      const match = sources.find((s) => s.listenurl && path && s.listenurl.indexOf(path) !== -1) || (sources.length === 1 ? sources[0] : null);
      if (!match) return;
      let nowText = match.title || match.yp_currently_playing || '';
      if (!nowText && match.artist) nowText = match.song ? (match.artist + ' \u2014 ' + match.song) : match.artist;
      // still the same station? (async fetch may resolve after switching away)
      if (state.nowPlaying && state.nowPlaying.kind === 'radio' && state.nowPlaying.url === streamUrl) {
        setStationNowPlayingText(nowText ? fixMojibake(nowText.trim()) : null);
      }
    } catch (e) {
      // no status-json.xsl at that origin, blocked, or unrecognized shape — fine, just skip it
    }
  }

  function startNowPlayingMeta(streamUrl) {
    stopNowPlayingMeta();
    pollStationNowPlaying(streamUrl);
    // nobody can read the track line while the screen is off; it is fetched again on return (see visibilitychange)
    nowPlayingMetaTimer = setInterval(() => { if (!document.hidden) pollStationNowPlaying(streamUrl); }, 20000);
  }

  function play({ title, url, artwork, kind, epUrl, feedId }) {
    saveProgressNow(true); // remember where the outgoing episode was left
    progressReady = false;
    pendingSeek = null;
    state.nowPlaying = { title, url, artwork, kind, epUrl, feedId };
    storeSet('aerial_now_playing', state.nowPlaying);
    stopSkipCountdown();
    resetReconnect();
    wantRadio = (kind === 'radio');
    radioHadSound = false;
    playErrorShownFor = null;
    const showOfEp = kind === 'podcast' ? state.feeds.find((f) => f.id === feedId) : null;
    setNoReferrer(!!(showOfEp && showOfEp.noReferrer));
    directRetries = 0;
    if (showOfEp && showOfEp.directFile) {
      setAudioToDirectFile(url, true); // the address is looked up first (see below)
    } else {
      audio.src = url;
      applyPlaybackRate();
      audio.play().catch(() => {});
    }
    setBuffering(kind === 'radio');
    stopNowPlayingMeta();
    if (kind === 'radio') {
      applyStationSkipStart(url);
      startNowPlayingMeta(url);
    }
    setAccent('#3a6df0');
    renderPlayerShell();
    syncPlaybackUI();
    updateMediaSessionMetadata(state.nowPlaying);
    refineNowPlayingVisuals(state.nowPlaying);
  }

  // Resuming (row tap, mini-player button, or lock-screen/hardware play) is
  // a separate path from a fresh play() — same audio element, no new src —
  // so it needs its own call to re-apply the station's skip-start mute.
  function resumeAudio() {
    const cur = state.nowPlaying;
    if (cur && cur.kind === 'podcast' && audio.error) { // it failed before (perhaps fixed since): start it afresh
      play({ title: cur.title, url: cur.url, artwork: cur.artwork, kind: 'podcast', epUrl: cur.epUrl, feedId: cur.feedId });
      return;
    }
    if (state.nowPlaying && state.nowPlaying.kind === 'radio') {
      const needsFreshConnection = state.reconnectFailed || !!audio.error;
      resetReconnect();
      wantRadio = true;
      if (needsFreshConnection) { audio.src = state.nowPlaying.url; radioHadSound = false; }
      setBuffering(true);
      applyStationSkipStart(state.nowPlaying.url);
      startNowPlayingMeta(state.nowPlaying.url);
    }
    audio.play().catch(() => {});
  }

  function togglePlay() {
    if (!state.nowPlaying) return;
    if (audio.paused || audio.error) resumeAudio(); // after a failed load the player can still claim to be playing
    else audio.pause();
  }

  function skip(delta) {
    if (!state.nowPlaying || state.nowPlaying.kind !== 'podcast') return;
    const d = isFinite(audio.duration) ? audio.duration : Infinity;
    audio.currentTime = Math.min(Math.max(0, audio.currentTime + delta), d);
  }

  function currentFeed() {
    const np = state.nowPlaying;
    if (!np || np.kind !== 'podcast') return null;
    return feedForNowPlaying(np);
  }

  // Updates now-playing highlight/icon on whatever episode or station rows are
  // currently rendered, without rebuilding the list (avoids re-drawing artwork).
  const playIconShown = new WeakMap(); // button -> true when it shows the pause icon
  function setPlayIcon(btn, pause) {
    if (playIconShown.get(btn) === pause) return; // unchanged: leave the DOM alone
    playIconShown.set(btn, pause);
    btn.innerHTML = pause ? ICON_PAUSE : ICON_PLAY;
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function syncPlaybackUI() {
    refreshEpisodeStamps();
    const playing = !audio.paused;
    document.querySelectorAll('.ar-episode[data-ep-url]').forEach((rowEl) => {
      const url = rowEl.getAttribute('data-ep-url');
      const isPlayed = !!state.played[url];
      const hasProgress = !isPlayed && state.progress[url] > 5;
      const isNowPlaying = isCurrentEpisode(url);
      const showingPause = isNowPlaying && playing;
      rowEl.classList.toggle('ar-now-playing', isNowPlaying);
      rowEl.classList.toggle('ar-played', isPlayed);
      const btn = rowEl.querySelector('.ar-row-play-btn');
      if (btn) {
        setPlayIcon(btn, showingPause);
        btn.title = showingPause ? 'Pause' : (isPlayed ? 'Play again' : (hasProgress ? 'Resume' : 'Play'));
      }
    });
    document.querySelectorAll('.ar-card[data-station-url]').forEach((cardEl) => {
      const isNowPlaying = isCurrentStation(cardEl.getAttribute('data-station-url'));
      cardEl.classList.toggle('ar-now-playing', isNowPlaying);
      const btn = cardEl.querySelector('.ar-row-play-btn');
      if (btn) setPlayIcon(btn, isNowPlaying && playing);
    });
  }

  // The order a show's episodes are listed in, following its Newest/Oldest-first setting.
  // Sorted by publish date when every episode has one; otherwise the feed's own order is kept.
  // The episode list and "next episode" both use this, so they can never disagree.
  // The result is remembered per episode array (a refresh that brings changes installs a new array),
  // so paging, filtering and "next episode" don't re-parse every date. Callers must not modify it.
  const episodeIndexCache = new WeakMap(); // feed.episodes -> { desc, asc, latest }
  function episodeIndex(feed) {
    let idx = episodeIndexCache.get(feed.episodes);
    if (!idx) {
      const items = feed.episodes.map((e, i) => ({ e, i, t: Date.parse(e.pubDate) }));
      let latest = 0;
      for (const x of items) if (x.t > latest) latest = x.t;
      if (items.every((x) => isFinite(x.t))) items.sort((a, b) => (b.t - a.t) || (a.i - b.i)); // newest first
      idx = { desc: items.map((x) => x.e), asc: null, latest };
      episodeIndexCache.set(feed.episodes, idx);
    }
    return idx;
  }

  function orderedEpisodes(feed) {
    const idx = episodeIndex(feed);
    if ((feed.episodeSort || 'new-old') !== 'old-new') return idx.desc;
    if (!idx.asc) idx.asc = idx.desc.slice().reverse();
    return idx.asc;
  }

  const latestEpisodeTime = (feed) => episodeIndex(feed).latest;

  const urlNoQuery = (u) => String(u || '').split(/[?#]/)[0];

  // Which show an episode belongs to: the saved feedId, or (older saved sessions) by finding the episode.
  function feedForNowPlaying(np) {
    if (!np) return null;
    const byId = np.feedId && state.feeds.find((f) => f.id === np.feedId);
    if (byId) return byId;
    const feed = state.feeds.find((f) => f.episodes.some((e) => e.url === np.epUrl)) || null;
    if (feed) np.feedId = feed.id; // remember it: this runs on every progress tick, the search only once
    return feed;
  }

  // Next episode after the one playing, in the show's listed order. The playing episode is found by
  // URL, then by URL without tracking parameters, then by title (some hosts rotate episode URLs
  // between feed refreshes). With the "Unplayed only" filter on, played episodes are skipped.
  function findNextEpisode(feed, epUrl, title) {
    if (!feed) return null;
    const list = orderedEpisodes(feed);
    let idx = list.findIndex((e) => e.url === epUrl);
    if (idx === -1) idx = list.findIndex((e) => urlNoQuery(e.url) === urlNoQuery(epUrl));
    if (idx === -1 && title) idx = list.findIndex((e) => e.title === title);
    if (idx === -1) return null;
    for (let i = idx + 1; i < list.length; i++) {
      if (!list[i].url) continue;
      if (feed.episodeFilter === 'unplayed' && state.played[list[i].url]) continue;
      return list[i];
    }
    return null;
  }

  /* ---------- playback speed (remembered per show) ---------- */
  const SPEEDS = [0.8, 1, 1.25, 1.5, 1.75, 2];
  let speedBtn = null;

  function currentSpeed() {
    const np = state.nowPlaying;
    if (!np || np.kind !== 'podcast') return 1;
    const feed = currentFeed();
    return (feed && feed.speed) || 1;
  }

  function applyPlaybackRate() {
    const r = currentSpeed();
    // defaultPlaybackRate survives the audio element reloading a new src
    audio.defaultPlaybackRate = r;
    audio.playbackRate = r;
    try { audio.preservesPitch = true; } catch (e) { /* not supported */ }
  }

  function updateSpeedLabel() {
    if (!speedBtn) return;
    const r = currentSpeed();
    speedBtn.textContent = String(+r.toFixed(2)) + '\u00D7';
    speedBtn.classList.toggle('ar-on', r !== 1);
  }

  function cycleSpeed() {
    const feed = currentFeed();
    if (!feed) return;
    const cur = feed.speed || 1;
    const i = SPEEDS.findIndex((v) => Math.abs(v - cur) < 0.01);
    feed.speed = SPEEDS[(i + 1) % SPEEDS.length];
    saveFeeds();
    applyPlaybackRate();
    updateSpeedLabel();
  }

  /* ---------- bottom sheet (used by the episode check) ---------- */
  function closeSheet() {
    const sheet = document.getElementById('ar-sheet');
    if (sheet) sheet.remove();
    const back = document.getElementById('ar-sheet-backdrop');
    if (back) back.remove();
  }

  function openSheet(contentEl) {
    closeSheet();
    const backdrop = el('<div id="ar-sheet-backdrop" class="ar-sheet-backdrop"></div>');
    backdrop.onclick = closeSheet;
    const sheet = el('<div id="ar-sheet" class="ar-sheet"></div>');
    sheet.appendChild(contentEl);
    sheet.style.bottom = (npOpen ? 24 : playerEl.offsetHeight + 8) + 'px';
    const host = playerEl.parentNode || document.body; // same root, so theme variables apply
    host.appendChild(backdrop);
    host.appendChild(sheet);
  }

  function playEpisode(ep, feed) {
    play({ title: ep.title, url: ep.url, artwork: ep.artwork || feed.artwork, kind: 'podcast', epUrl: ep.url, feedId: feed.id });
  }

  // Decided at tap time: the row may have been drawn before this episode started playing.
  function toggleEpisode(ep, feed) {
    if (isCurrentEpisode(ep.url)) togglePlay();
    else playEpisode(ep, feed);
  }

  // Lock-screen / headset "next": the next episode of the show
  function playNextManual() {
    const np = state.nowPlaying;
    if (!np || np.kind !== 'podcast') return;
    const feed = feedForNowPlaying(np);
    const next = feed && findNextEpisode(feed, np.epUrl, np.title);
    if (next) playEpisode(next, feed);
  }

  // Date plus the remembered listening position, e.g. "Sep 12 \u00B7 12:34 / 45:00",
  // "Sep 12 \u00B7 Played", or "Sep 12 \u00B7 45:00" (length) when untouched.
  function episodeStamp(dateStr, url, duration) {
    const parts = [];
    if (dateStr) parts.push(dateStr);
    if (state.played[url]) parts.push('Played');
    else if (state.progress[url] > 5) parts.push(formatTime(state.progress[url]) + (duration ? ' / ' + formatTime(duration) : ''));
    else if (duration) parts.push(formatTime(duration));
    return parts.join(' \u00B7 ');
  }

  function refreshEpisodeStamps() {
    document.querySelectorAll('.ar-episode[data-ep-url] .ar-ep-date').forEach((elDate) => {
      const row = elDate.closest('.ar-episode');
      elDate.textContent = episodeStamp(elDate.dataset.date || '', row.getAttribute('data-ep-url'), +elDate.dataset.duration || 0);
    });
  }

  function finishEpisode() {
    const np = state.nowPlaying;
    progressReady = false; // the queued 'pause' event must not re-save a near-end position
    audio.pause();
    setBuffering(false);
    stopNowPlayingMeta();
    if (np && np.epUrl) {
      state.played[np.epUrl] = true;
      delete state.progress[np.epUrl];
      forgetPositionNote(np.epUrl);
      storeSet('aerial_played', state.played);
      storeSet('aerial_progress', state.progress);
      syncPlaybackUI();
    }
    // playlist behavior: keep going through the same show in whatever order
    // its episode list is currently sorted (newest-first or oldest-first)
    if (np && np.kind === 'podcast') {
      const feed = feedForNowPlaying(np);
      const next = feed && feed.autoNext !== false && findNextEpisode(feed, np.epUrl, np.title);
      if (next) {
        playEpisode(next, feed);
      }
    }
  }

  /* ---------- "Check this episode": why does an episode not play on this device? ---------- */
  let playErrorShownFor = null; // episode whose error was already shown (once per start)
  let noReferrerMeta = null;

  // Some hosts refuse audio requested from another website's page. With this on, the browser does not tell
  // the server which page asked (set per show by the check when that turns out to be the cause).
  // Removing the tag would not bring the browser's normal behaviour back (the page keeps the last policy),
  // so the tag stays and only its value is switched.
  function setNoReferrer(on) {
    if (!noReferrerMeta) {
      if (!on) return;
      noReferrerMeta = document.createElement('meta');
      noReferrerMeta.name = 'referrer';
      document.head.appendChild(noReferrerMeta);
    }
    noReferrerMeta.content = on ? 'no-referrer' : 'strict-origin-when-cross-origin';
  }

  // Some hosts (seen with Podbean on mobile Edge) refuse the browser's own player at the episode address,
  // while a request through the userscript manager is answered and redirected to the actual file. For such
  // shows ("directFile", switched on by "Check this episode" when it proves to help) the actual address is
  // looked up first and the player is given that. These addresses can expire, so they are looked up again
  // for every start, and once more if the player reports an error.
  let directRetries = 0;
  async function setAudioToDirectFile(url, playNow) {
    const np = state.nowPlaying;
    const res = await probeServer(url);
    if (state.nowPlaying !== np) return; // something else was started meanwhile
    audio.src = (!res.error && res.status < 400 && res.finalUrl) ? res.finalUrl : url;
    applyPlaybackRate();
    if (playNow) audio.play().catch(() => {});
  }

  function mediaErrorText(err) {
    const code = err && err.code;
    const what = { 1: 'stopped', 2: 'network error while loading', 3: 'the file could not be decoded', 4: 'the browser refused the file or its address' }[code] || 'unknown error';
    return what + (err && err.message ? ' \u2013 ' + err.message : '');
  }

  // What the server sends, asked through the helper (no browser restrictions) or directly: the first 4 KB.
  async function probeServer(url) {
    try {
      const res = await rawRequest(url, { headers: { Range: 'bytes=0-4095' }, responseType: 'arraybuffer', timeout: 20000, probe: true });
      return { status: res.status, headers: res.responseHeaders, finalUrl: res.finalUrl, wholeFile: res.wholeFile, bytes: res.response instanceof ArrayBuffer ? new Uint8Array(res.response).slice(0, 16) : null };
    } catch (e) {
      if (e.needsHelper) return { error: 'this server does not let web pages read it; the helper or a proxy is needed for this check' };
      return { error: /timed out/.test(e.message) ? 'no answer within 20 seconds' : 'network error (no connection, or blocked on the way)' };
    }
  }


  function sniff(bytes) {
    if (!bytes || !bytes.length) return '';
    const txt = String.fromCharCode(...bytes.slice(0, 8));
    if (txt.startsWith('ID3') || (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)) return 'MP3 audio';
    if (txt.slice(4, 8) === 'ftyp') return 'MP4/M4A audio';
    if (txt.startsWith('OggS')) return 'Ogg audio';
    if (txt.startsWith('fLaC')) return 'FLAC audio';
    if (txt.startsWith('RIFF')) return 'WAV audio';
    if (/^\s*</.test(txt)) return 'a web page (HTML), not audio';
    return 'unknown data';
  }

  // Can this browser's own player load the episode? (Metadata only, sound off, a separate player.)
  function probeBrowser(url, noReferrer) {
    return new Promise((resolve) => {
      const wasOn = !!(noReferrerMeta && noReferrerMeta.content === 'no-referrer');
      if (noReferrer) setNoReferrer(true);
      const a = new Audio();
      a.muted = true;
      a.preload = 'metadata';
      let timer = null;
      const end = (r) => {
        clearTimeout(timer);
        a.onloadedmetadata = a.onerror = null;
        a.removeAttribute('src');
        try { a.load(); } catch (e) { /* ignore */ }
        if (noReferrer && !wasOn) setNoReferrer(false);
        resolve(r);
      };
      timer = setTimeout(() => end({ ok: false, text: 'nothing loaded within 20 seconds' }), 20000);
      a.onloadedmetadata = () => end({ ok: true, duration: a.duration });
      a.onerror = () => end({ ok: false, code: a.error && a.error.code, text: mediaErrorText(a.error) });
      a.src = url;
    });
  }

  async function checkEpisode(ep, feed) {
    const box = document.createElement('div');
    box.appendChild(el('<div class="ar-sheet-title">Check this episode</div>'));
    const verdictEl = el('<div class="ar-check-verdict">Checking\u2026 (up to 40 seconds)</div>');
    const detailsEl = el('<pre class="ar-check-details"></pre>');
    box.appendChild(verdictEl);
    box.appendChild(detailsEl);
    openSheet(box);
    const lines = [];
    const add = (t) => { lines.push(t); detailsEl.textContent = lines.join('\n'); };
    const host = (u) => { try { return new URL(u).host; } catch (e) { return '?'; } };
    add('Show: ' + feed.title);
    add('Episode: ' + ep.title);
    add('Address: ' + ep.url);
    add('Device: ' + navigator.userAgent);
    if (/^http:/i.test(ep.url)) add('Note: plain http address (Groovy runs on https)');

    const net = await probeServer(ep.url);
    if (net.error) add('Server: ' + net.error);
    else {
      add('Server: HTTP ' + net.status + (net.status === 206 ? ' (partial, as asked)' : '') + (net.wholeFile ? ' (whole file offered; stopped)' : ''));
      if (net.finalUrl && net.finalUrl !== ep.url) add('Redirected to: ' + host(net.finalUrl) + ' \u2013 ' + net.finalUrl);
      add('Type: ' + (headerValue(net.headers, 'content-type') || '?') + ', size: ' + (headerValue(net.headers, 'content-range') || headerValue(net.headers, 'content-length') || '?'));
      if (net.bytes) add('Starts with: ' + sniff(net.bytes));
    }
    const browser = await probeBrowser(ep.url, false);
    add('This browser\u2019s player: ' + (browser.ok ? 'loads it (length ' + formatTime(browser.duration) + ')' : browser.text));
    let fixed = false;
    if (!browser.ok) {
      const nr = await probeBrowser(ep.url, true);
      add('Without telling the server which page asks: ' + (nr.ok ? 'loads it' : nr.text));
      if (nr.ok) {
        feed.noReferrer = true;
        saveFeeds();
        fixed = 'referrer';
      }
    }
    if (!browser.ok && !fixed && net.finalUrl && net.finalUrl !== ep.url && !net.error && net.status < 400) {
      let direct = await probeBrowser(net.finalUrl, false);
      add('Playing from the actual file address: ' + (direct.ok ? 'loads it' : direct.text));
      let noRef = false;
      if (!direct.ok) {
        direct = await probeBrowser(net.finalUrl, true);
        noRef = direct.ok;
        add('...and without telling the server which page asks: ' + (direct.ok ? 'loads it' : direct.text));
      }
      if (direct.ok) {
        feed.directFile = true;
        if (noRef) feed.noReferrer = true;
        saveFeeds();
        fixed = 'direct';
      }
    }

    let verdict;
    const sniffed = net.bytes ? sniff(net.bytes) : '';
    if (browser.ok) verdict = 'This episode loads fine in this browser right now. If it still does not play, the problem may come and go (busy server or connection); tell me what you see.';
    else if (fixed === 'referrer') verdict = 'Fixed: the server refuses audio requested from another website\u2019s page. Groovy now leaves that out for every episode of this show. Try playing again.';
    else if (fixed === 'direct') verdict = 'Fixed: this browser\u2019s player is refused at the episode address, but the actual file (where that address leads) plays. For this show Groovy now looks up the actual file before playing. Try playing again.';
    else if (net.error) verdict = 'The server could not be reached from this device (' + net.error + '). It may be down, or blocked on this network.';
    else if (net.status === 401 || net.status === 403) verdict = 'The server refuses this file (HTTP ' + net.status + '). Hosts do this for some regions, browsers or expired private links; the same address can work on another device.';
    else if (net.status === 404 || net.status === 410) verdict = 'The file is no longer on the server (HTTP ' + net.status + '). The show may have removed or moved it.';
    else if (net.status >= 400) verdict = 'The server answers with an error (HTTP ' + net.status + ').';
    else if (/web page/.test(sniffed)) verdict = 'The server sends a web page instead of audio (often an \u201Copen in our app\u201D, login or region page), so there is nothing to play here.';
    else if (browser.code === 3) verdict = 'The file arrives but this browser cannot decode it, although the server says it is ' + (sniffed || 'audio') + '. Another browser on this device may manage it.';
    else verdict = 'The server sends ' + (sniffed || 'the file') + ', but this browser\u2019s player still refuses it (' + browser.text + '). Copy the report and send it to me.';
    verdictEl.textContent = verdict;
    const copy = el('<button class="ar-btn" style="width:100%;margin-top:10px;">Copy report</button>');
    copy.onclick = () => {
      const text = verdict + '\n\n' + lines.join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => { copy.textContent = 'Copied \u2713'; }).catch(() => alert(text));
      else alert(text);
    };
    box.appendChild(copy);
  }

  // Can this browser's own player start a live stream? (A separate, silent player; it really starts the
  // stream, because some servers send nothing useful until playback begins.)
  function probeStream(url, noReferrer, AudioIn) {
    return new Promise((resolve) => {
      const wasOn = !!(noReferrerMeta && noReferrerMeta.content === 'no-referrer');
      if (noReferrer) setNoReferrer(true);
      const a = new (AudioIn || Audio)();
      a.muted = true;
      a.preload = 'auto';
      let timer = null;
      const end = (r) => {
        clearTimeout(timer);
        a.onplaying = a.ontimeupdate = a.onerror = null;
        a.pause();
        a.removeAttribute('src');
        try { a.load(); } catch (e) { /* ignore */ }
        if (noReferrer && !wasOn) setNoReferrer(false);
        resolve(r);
      };
      timer = setTimeout(() => end({ ok: false, text: 'no sound within 15 seconds (' + mediaStateText(a) + ')' }), 15000);
      a.ontimeupdate = () => { if (a.currentTime > 0.5) end({ ok: true }); };
      a.onerror = () => end({ ok: false, code: a.error && a.error.code, text: mediaErrorText(a.error) });
      a.src = url;
      a.play().catch((e) => { if (e && e.name !== 'AbortError') end({ ok: false, text: 'play() refused: ' + e.name + ' ' + (e.message || '') }); });
    });
  }

  // A player in an empty page outside Aerial's folder: the offline cache (service worker) has no say there.
  function playerOutsideCache() {
    return new Promise((resolve) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;';
      f.setAttribute('aria-hidden', 'true');
      const t = setTimeout(() => resolve(null), 10000);
      f.onload = () => {
        clearTimeout(t);
        try { resolve({ Audio: f.contentWindow.Audio, controlled: !!f.contentWindow.navigator.serviceWorker.controller, done: () => f.remove() }); }
        catch (e) { resolve(null); }
      };
      f.src = new URL('../blank.html', location.href).href;
      document.body.appendChild(f);
    });
  }

  function mediaStateText(a) {
    const ns = ['empty', 'idle', 'loading', 'no source'][a.networkState] || a.networkState;
    const rs = ['nothing', 'metadata', 'current frame', 'future data', 'enough data'][a.readyState] || a.readyState;
    let buf = 0;
    try { if (a.buffered.length) buf = a.buffered.end(a.buffered.length - 1); } catch (e) { /* ignore */ }
    return 'network: ' + ns + ', ready: ' + rs + ', buffered: ' + buf.toFixed(1) + ' s, position: ' + (a.currentTime || 0).toFixed(1) + ' s' + (a.error ? ', error: ' + mediaErrorText(a.error) : '');
  }

  async function checkStation(r) {
    const box = document.createElement('div');
    box.appendChild(el('<div class="ar-sheet-title">Check this station</div>'));
    const verdictEl = el('<div class="ar-check-verdict">Checking… (up to a minute)</div>');
    const detailsEl = el('<pre class="ar-check-details"></pre>');
    box.appendChild(verdictEl);
    box.appendChild(detailsEl);
    openSheet(box);
    const lines = [];
    const add = (t) => { lines.push(t); detailsEl.textContent = lines.join('\n'); };
    const host = (u) => { try { return new URL(u).host; } catch (e) { return '?'; } };
    const url = r.url;
    const isHttp = /^http:/i.test(url);
    const isHls = /\.m3u8(\?|$)/i.test(url);
    add('Station: ' + r.name);
    add('Address: ' + url);
    if (r.altUrls && r.altUrls.length) add('Backup: ' + r.altUrls.join(', '));
    add('Groovy ' + AERIAL_VERSION + ', helper: ' + (helper.version ? helper.version : 'not found'));
    add('Device: ' + navigator.userAgent);
    if (isHttp) add('Note: plain http address; Groovy runs on https, where browsers block it or try https instead');
    if (isHls) add('HLS stream (.m3u8); this browser says it can play HLS: ' + (audio.canPlayType('application/vnd.apple.mpegurl') || 'no'));
    if (r.skipStart) add('Skip start: ' + r.skipStart + ' s');
    const np = state.nowPlaying;
    if (np && np.kind === 'radio' && radioStreamUrls(url).includes(np.url)) {
      add('Main player: ' + (audio.paused ? 'paused' : 'playing') + ', ' + mediaStateText(audio) + (state.buffering ? ', shows Buffering' : ''));
    }

    const net = await probeServer(url);
    if (net.error) add('Server: ' + net.error);
    else {
      add('Server: HTTP ' + net.status + (net.wholeFile ? ' (live stream or long file; stopped after the start)' : ''));
      if (net.finalUrl && net.finalUrl !== url) add('Redirected to: ' + host(net.finalUrl) + ' – ' + net.finalUrl);
      add('Type: ' + (headerValue(net.headers, 'content-type') || '?') + (headerValue(net.headers, 'icy-name') ? ', name: ' + headerValue(net.headers, 'icy-name') : ''));
      if (net.bytes) add('Starts with: ' + sniff(net.bytes));
    }
    const browser = await probeStream(url, false);
    add('This browser’s player: ' + (browser.ok ? 'plays it' : browser.text));
    let outside = null;
    if (!browser.ok && navigator.serviceWorker && navigator.serviceWorker.controller) {
      const o = await playerOutsideCache();
      if (!o) add('Outside the offline cache: could not open the test page');
      else {
        outside = await probeStream(url, false, o.Audio);
        o.done();
        add('Outside the offline cache' + (o.controlled ? ' (still under it!)' : '') + ': ' + (outside.ok ? 'plays it' : outside.text));
      }
    }

    let fixed = false;
    if (!browser.ok && isHttp) {
      const httpsUrl = url.replace(/^http:/i, 'https:');
      const sec = await probeStream(httpsUrl, false);
      add('Same address with https: ' + (sec.ok ? 'plays it' : sec.text));
      if (sec.ok) {
        const old = r.url;
        r.url = httpsUrl;
        saveRadios();
        if (np && np.kind === 'radio' && np.url === old) { np.url = httpsUrl; storeSet('aerial_now_playing', np); }
        fixed = 'https';
      }
    }
    if (!browser.ok && !fixed && net.finalUrl && net.finalUrl !== url && !net.error && net.status < 400) {
      const direct = await probeStream(net.finalUrl, false);
      add('Playing from the address it leads to: ' + (direct.ok ? 'plays it' : direct.text));
    }
    if (!browser.ok && !fixed) {
      const nr = await probeStream(url, true);
      add('Without telling the server which page asks: ' + (nr.ok ? 'plays it' : nr.text));
    }

    let verdict;
    const sniffed = net.bytes ? sniff(net.bytes) : '';
    if (browser.ok) verdict = 'This station plays in this browser right now. If it stays on Buffering in Groovy, copy the report and send it to me.';
    else if (outside && outside.ok) verdict = 'Found it: the stream plays from a page outside Groovy\u2019s offline cache, but not inside it. Copy the report and send it to me.';
    else if (fixed === 'https') verdict = 'Fixed: this station also broadcasts on https, which this browser accepts. Groovy now uses the https address. Try playing again.';
    else if (isHttp) verdict = 'This station only has a plain http address, which this browser does not play on an https page. Look for an https address of the station (for example with the station search in Settings), or send me the report.';
    else if (net.error) verdict = 'The server could not be reached from this device (' + net.error + '). The address may be out of date, or the server down.';
    else if (net.status >= 400) verdict = 'The server refuses the stream (HTTP ' + net.status + '). The address may be out of date, or limited to some regions or apps.';
    else if (/web page/.test(sniffed)) verdict = 'The server sends a web page instead of audio, so there is nothing to play at this address.';
    else verdict = 'The server answers, but this browser’s player does not start it (' + browser.text + '). Copy the report and send it to me.';
    verdictEl.textContent = verdict;
    const copy = el('<button class="ar-btn" style="width:100%;margin-top:10px;">Copy report</button>');
    copy.onclick = () => {
      const text = verdict + '\n\n' + lines.join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => { copy.textContent = 'Copied ✓'; }).catch(() => alert(text));
      else alert(text);
    };
    box.appendChild(copy);
    if (fixed) render();
  }

  /* ---------- radio: auto-reconnect + backup streams ---------- */
  // A station refused outright (bad address, certificate, format) before any sound since it was started:
  // once the backup stream (if any) failed too, say so instead of retrying behind "Buffering".
  let radioHadSound = false;
  function radioRefused() {
    const np = state.nowPlaying;
    if (radioHadSound || !audio.error || audio.error.code !== 4 || !np || np.kind !== 'radio') return false;
    const urls = radioStreamUrls(np.url);
    const i = urls.indexOf(audio.src);
    if (i >= 0 && i < urls.length - 1) { audio.src = urls[i + 1]; audio.play().catch(() => {}); return true; }
    wantRadio = false;
    resetReconnect();
    setBuffering(false);
    stopSkipCountdown();
    syncPlaybackUI();
    if (document.hidden) return true;
    const st = state.radios.find((r) => r.url === np.url);
    const box = document.createElement('div');
    box.appendChild(el('<div class="ar-sheet-title">Can\u2019t play this station</div>'));
    const msg = el('<div class="ar-sheet-empty"></div>');
    msg.textContent = 'The browser refused the stream (' + mediaErrorText(audio.error) + '). \u201CCheck this station\u201D finds out why.';
    box.appendChild(msg);
    if (st) {
      const btn = el('<button class="ar-btn" style="width:100%;margin-top:10px;">Check this station</button>');
      btn.onclick = () => checkStation(st);
      box.appendChild(btn);
    }
    openSheet(box);
    return true;
  }

  // wantRadio = "the listener expects live audio right now". It turns off on any pause
  // (by the user, for example), so we only ever reconnect streams that dropped on their own.
  let wantRadio = false;
  let reconnectTimer = null, reconnectTicker = null, stallTimer = null, reconnectAttempt = 0;
  const RECONNECT_MAX = 6;
  const STALL_MS = 20000;

  function radioStreamUrls(url) {
    const st = state.radios.find((r) => r.url === url);
    return [url, ...((st && st.altUrls) || [])].filter(Boolean);
  }

  function clearReconnect() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (reconnectTicker) { clearInterval(reconnectTicker); reconnectTicker = null; }
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
    state.reconnectAt = 0;
  }

  function resetReconnect() {
    clearReconnect();
    reconnectAttempt = 0;
    state.reconnectFailed = false;
  }

  function scheduleReconnect() {
    const np = state.nowPlaying;
    if (!wantRadio || !np || np.kind !== 'radio' || reconnectTimer) return;
    if (reconnectAttempt >= RECONNECT_MAX) {
      wantRadio = false;
      clearReconnect();
      state.reconnectFailed = true;
      setBuffering(false);
      return;
    }
    const delay = Math.min(Math.pow(2, reconnectAttempt), 16) * 1000; // 1s, 2s, 4s, 8s, 16s, 16s
    reconnectAttempt++;
    const attempt = reconnectAttempt;
    state.reconnectAt = Date.now() + delay;
    reconnectTicker = setInterval(updateStationStatusLine, 1000);
    updateStationStatusLine();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (reconnectTicker) { clearInterval(reconnectTicker); reconnectTicker = null; }
      state.reconnectAt = 0;
      const cur = state.nowPlaying;
      if (!wantRadio || !cur || cur.kind !== 'radio') { updateStationStatusLine(); return; }
      const urls = radioStreamUrls(cur.url);
      audio.src = urls[attempt % urls.length]; // attempt 1 tries the backup stream first when there is one
      audio.play().catch(() => {});
      setBuffering(true);
    }, delay);
  }

  audio.addEventListener('error', () => {
    if (wantRadio && radioRefused()) return;
    if (wantRadio) { scheduleReconnect(); return; }
    const np = state.nowPlaying;
    if (!np || np.kind !== 'podcast' || !audio.error || audio.error.code === 1) return; // 1 = stopped on purpose
    const npShow = feedForNowPlaying(np);
    if (npShow && npShow.directFile && directRetries < 1) { // also with the screen off
      directRetries++;
      saveProgressNow(true);
      progressReady = false; // the position is applied again once the new address has loaded
      setAudioToDirectFile(np.url, true);
      return;
    }
    if (document.hidden || playErrorShownFor === np.epUrl) return;
    playErrorShownFor = np.epUrl;
    const feed = feedForNowPlaying(np);
    const ep = feed && feed.episodes.find((e) => e.url === np.epUrl);
    const box = document.createElement('div');
    box.appendChild(el('<div class="ar-sheet-title">Can\u2019t play this episode</div>'));
    const msg = el('<div class="ar-sheet-empty"></div>');
    msg.textContent = 'The browser could not load it (' + mediaErrorText(audio.error) + '). \u201CCheck this episode\u201D finds out why, and fixes it if it can.';
    box.appendChild(msg);
    if (ep) {
      const btn = el('<button class="ar-btn" style="width:100%;margin-top:10px;">Check this episode</button>');
      btn.onclick = () => checkEpisode(ep, feed);
      box.appendChild(btn);
    }
    openSheet(box);
  });
  audio.addEventListener('waiting', () => {
    setBuffering(true);
    const np = state.nowPlaying;
    if (!wantRadio || !np || np.kind !== 'radio' || stallTimer) return;
    // a live stream that stays stuck this long is reconnected
    stallTimer = setTimeout(() => { stallTimer = null; if (wantRadio && !audio.paused) scheduleReconnect(); }, STALL_MS);
  });
  audio.addEventListener('playing', () => {
    setBuffering(false);
    if (state.nowPlaying && state.nowPlaying.kind === 'radio') radioHadSound = true;
    if (state.nowPlaying && state.nowPlaying.kind === 'radio') resetReconnect(); // audio is flowing again: forget earlier failures
  });

  let lastProgressSave = 0, lastProgressStore = 0;

  // While an episode plays, its position is noted every few seconds in localStorage (tiny and synchronous,
  // so it survives an abrupt close). It goes into the main storage on pause, episode change, leaving the
  // page, or every 5 minutes; on start the noted position is taken over.
  const POSITION_NOTE = 'aerial_position';
  const PROGRESS_STORE_EVERY = 5 * 60 * 1000;
  function notePosition(epUrl, seconds) {
    try { localStorage.setItem(POSITION_NOTE, JSON.stringify({ url: epUrl, t: seconds })); } catch (e) { /* storage full or blocked: the 5-minute save still runs */ }
  }
  function forgetPositionNote(epUrl) {
    try {
      const n = JSON.parse(localStorage.getItem(POSITION_NOTE) || 'null');
      if (n && (!epUrl || n.url === epUrl)) localStorage.removeItem(POSITION_NOTE);
    } catch (e) { /* ignore */ }
  }
  function takeOverPositionNote() {
    try {
      const n = JSON.parse(localStorage.getItem(POSITION_NOTE) || 'null');
      if (n && n.url && n.t > 0 && !state.played[n.url] && state.progress[n.url] !== n.t) {
        state.progress[n.url] = n.t;
        storeSet('aerial_progress', state.progress);
      }
    } catch (e) { /* ignore */ }
  }

  // progressReady is true only once the loaded file's metadata has arrived and the
  // resume seek has been applied. Until then audio.currentTime is 0 (or belongs to the
  // previous episode), so saving it would wipe the remembered position.
  let progressReady = false;
  let pendingSeek = null;

  // store: also write it to the userscript storage now (pause, episode change, leaving the page).
  function saveProgressNow(store) {
    const np = state.nowPlaying;
    if (!progressReady || !np || np.kind !== 'podcast' || !np.epUrl) return;
    if (!isFinite(audio.currentTime)) return;
    state.progress[np.epUrl] = audio.currentTime;
    notePosition(np.epUrl, audio.currentTime);
    lastProgressSave = Date.now();
    if (store || Date.now() - lastProgressStore > PROGRESS_STORE_EVERY) {
      storeSet('aerial_progress', state.progress);
      lastProgressStore = Date.now();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveProgressNow(true); // save first, then flush, so the position reaches storage before the page goes away
      flushWrites(true);
      return;
    }
    // Visible again: catch up on what was delayed or deliberately skipped while hidden.
    endSkipIfDue();
    updatePlayerProgress();
    refreshEpisodeStamps();
    if (nowPlayingMetaTimer && state.nowPlaying) pollStationNowPlaying(state.nowPlaying.url);
  });
  window.addEventListener('pagehide', () => { saveProgressNow(true); flushWrites(true); });

  audio.addEventListener('play', () => {
    // replaying a file that already finished loading (no new metadata event is coming)
    if (!progressReady && audio.readyState >= 1 && state.nowPlaying && state.nowPlaying.kind === 'podcast') progressReady = true;
    updatePlayPauseIcon();
    syncPlaybackUI();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });
  audio.addEventListener('pause', () => {
    if (!audio.error) { wantRadio = false; clearReconnect(); } // a pause after a stream error is a drop, not a choice
    saveProgressNow(true); // exact stop position, not the last 5-second tick
    updatePlayPauseIcon();
    syncPlaybackUI();
    setBuffering(false);
    stopSkipCountdown();
    stopNowPlayingMeta();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  });

  audio.addEventListener('loadedmetadata', () => {
    applyPlaybackRate();
    const np = state.nowPlaying;
    if (np && np.kind === 'podcast') {
      const feed = currentFeed();
      const skipStart = feed ? (feed.skipStart || 0) : 0;
      const saved = (np.epUrl && state.progress[np.epUrl]) || 0;
      const startAt = Math.max(saved, skipStart);
      pendingSeek = null;
      if (startAt > 0 && startAt < audio.duration - 5) {
        audio.currentTime = startAt;
        pendingSeek = startAt; // verified once the browser can actually play (see canplay)
      }
      progressReady = true;
    }
    updatePlayerProgress();
  });

  // Some browsers ignore a seek made this early; if we're still near the start, seek again once.
  audio.addEventListener('canplay', () => {
    if (pendingSeek != null) {
      const target = pendingSeek;
      pendingSeek = null;
      if (Math.abs(audio.currentTime - target) > 2) audio.currentTime = target;
    }
  });

  audio.addEventListener('timeupdate', () => {
    endSkipIfDue(); // radio skip-start: does not depend on a timer having fired
    if (seeking) return;
    const np = state.nowPlaying;
    if (np && np.kind === 'podcast' && progressReady && isFinite(audio.duration)) {
      const feed = currentFeed();
      const skipEnd = feed ? (feed.skipEnd || 0) : 0;
      if (skipEnd > 0 && audio.duration - audio.currentTime <= skipEnd) {
        finishEpisode();
        return;
      }
    }
    updatePlayerProgress();
    if (np && np.epUrl && Date.now() - lastProgressSave > 5000) {
      saveProgressNow();
      if (!document.hidden) refreshEpisodeStamps();
    }
  });

  audio.addEventListener('ended', () => {
    const np = state.nowPlaying;
    if (np && np.kind === 'radio' && wantRadio) { scheduleReconnect(); return; } // a live stream should never end
    finishEpisode();
  });

  /* ---------- rendering ---------- */
  let listEl, playerEl, elPlayPause, elSeekFill, elElapsed, elDuration, elBuffering;

  function injectStyles() {
    const css = `
      #aerial-app {
        --ar-bg:#0b0b0d; --ar-bg-alt:#141417; --ar-card-bg:#16161a; --ar-surface:#1a1a1e; --ar-surface-2:#232327;
        --ar-placeholder-bg:#2a2a2e; --ar-text:#eee; --ar-text-muted:#9a9aa0; --ar-text-muted-2:#8a8a90;
        --ar-text-faint:#6a6a70; --ar-brand:#3a6df0; --ar-danger:#ff6b6b; --ar-badge:#ff5a5f;
        --ar-now-playing-bg:rgba(58,109,240,0.16); --ar-now-playing-text:#8fa8ff; --ar-shadow:rgba(0,0,0,0.35);
        font-family: -apple-system, system-ui, sans-serif; background:var(--ar-bg); color:var(--ar-text); min-height:100vh; padding-bottom:140px; box-sizing:border-box;
        max-width:1100px; margin:0 auto;
      }
      #aerial-app.ar-theme-light {
        --ar-bg:#f5f5f7; --ar-bg-alt:#ffffff; --ar-card-bg:#ffffff; --ar-surface:#ececef; --ar-surface-2:#e2e2e6;
        --ar-placeholder-bg:#d8d8dc; --ar-text:#1a1a1e; --ar-text-muted:#6b6b70; --ar-text-muted-2:#85858a;
        --ar-text-faint:#9a9aa0; --ar-danger:#d92d2d; --ar-badge:#e0393f;
        --ar-now-playing-bg:rgba(58,109,240,0.12); --ar-now-playing-text:#2a52c7; --ar-shadow:rgba(0,0,0,0.15);
      }
      #aerial-app * { box-sizing: border-box; }
      .ar-tabs { display:flex; align-items:center; gap:8px; padding:12px; position:sticky; top:0; background:var(--ar-bg); z-index:2; }
      .ar-tab { position:relative; flex:1; display:flex; align-items:center; justify-content:center; padding:11px; border-radius:8px; background:var(--ar-surface); color:var(--ar-text); }
      .ar-tab svg { width:20px; height:20px; }
      .ar-tab.active { background:var(--ar-brand); color:#fff; }
      .ar-list { padding: 0 12px; }
      .ar-card { background:var(--ar-card-bg); border-radius:10px; padding:12px; margin-bottom:10px; color:var(--ar-text); }
      .ar-new-badge { position:absolute; top:-4px; right:-4px; width:13px; height:13px; border-radius:50%; background:var(--ar-badge); border:2px solid var(--ar-bg); }
      .ar-reorder-overlay { position:absolute; top:4px; right:4px; z-index:1; }
      .ar-reorder-overlay button { width:26px; height:26px; border-radius:50%; background:rgba(0,0,0,0.55); color:#fff; border:none; font-size:13px; line-height:1; display:flex; align-items:center; justify-content:center; padding:0; }
      .ar-drag-handle { cursor:grab; touch-action:none; -webkit-user-select:none; user-select:none; }
      .ar-drag-handle:active { cursor:grabbing; }
      .ar-dragging { opacity:.85; box-shadow:0 8px 24px rgba(0,0,0,0.4); }
      .ar-drag-placeholder { border:2px dashed var(--ar-placeholder-bg); border-radius:10px; background:var(--ar-surface); }
      .ar-view-toggle { display:flex; gap:8px; padding:4px 12px 12px; justify-content:flex-end; }
      .ar-view-btn { background:var(--ar-surface); border:none; color:var(--ar-text-muted); border-radius:8px; width:34px; height:34px; display:flex; align-items:center; justify-content:center; flex-shrink:0; }
      .ar-view-btn svg { width:16px; height:16px; }
      .ar-view-btn.ar-sort-lib-btn { width:auto; padding:0 10px; font-size:12px; }
      .ar-view-btn.active { background:var(--ar-brand); color:#fff; }
      .ar-small-grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(75px, 1fr)); gap:10px; padding:0 12px 16px; }
      .ar-small-grid.ar-grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); gap:10px; }
      .ar-small-grid-item { position:relative; cursor:pointer; }
      .ar-small-grid-art { width:100%; aspect-ratio:1/1; border-radius:8px; object-fit:cover; background:var(--ar-placeholder-bg); display:block; }
      /* desktop (mouse): one medium cover size, between the phone's small covers and 4 per row */
      @media (hover: hover) and (pointer: fine) {
        .ar-small-grid, .ar-small-grid.ar-grid-4 { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap:14px; }
      }
      .ar-now-playing { background: var(--ar-now-playing-bg); border-radius:8px; }
      .ar-now-playing .ar-ep-title { color:var(--ar-now-playing-text); font-weight:600; }
      .ar-card.ar-now-playing { background: var(--ar-now-playing-bg); }
      .ar-detail-toprow { display:flex; justify-content:space-between; padding:12px 12px 0; }
      .ar-detail-header { display:flex; align-items:center; gap:14px; padding:14px 12px 12px; }
      .ar-back-btn { background:var(--ar-surface); border:none; color:var(--ar-text); border-radius:8px; padding:8px 10px; font-size:13px; flex-shrink:0; }
      .ar-detail-art { width:88px; height:88px; border-radius:12px; object-fit:cover; background:var(--ar-placeholder-bg); flex-shrink:0; }
      .ar-detail-title { font-size:18px; font-weight:600; flex:1; line-height:1.3; white-space:normal; overflow:visible; color:var(--ar-text); }
      .ar-menu-btn { background:var(--ar-surface); border:none; color:var(--ar-text); border-radius:8px; padding:8px 12px; font-size:16px; flex-shrink:0; }
      .ar-detail-menu { padding: 0 12px 16px; }
      .ar-menu-section { margin-bottom:12px; }
      .ar-menu-item { display:block; width:100%; text-align:left; background:var(--ar-card-bg); border:none; color:var(--ar-text); border-radius:8px; padding:11px 12px; font-size:13px; margin-bottom:8px; }
      .ar-menu-item-danger { color:var(--ar-danger); }
      .ar-feed-description { padding: 0 12px 4px; font-size:12px; color:var(--ar-text-muted); line-height:1.45; overflow:hidden; display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; }
      .ar-feed-description.ar-desc-expanded { -webkit-line-clamp:unset; display:block; }
      .ar-desc-toggle { display:block; background:none; border:none; padding:0; margin:0 12px 14px; font-size:12px; font-weight:600; color:var(--ar-brand); }
      .ar-sort-row { display:flex; align-items:center; justify-content:space-between; padding:0 12px 10px; gap:10px; }
      .ar-pagination-inline { display:flex; align-items:center; }
      .ar-pagination { display:flex; align-items:center; gap:8px; }
      .ar-pagination .ar-sort-btn { padding:6px 10px; }
      .ar-pagination-label { font-size:12px; color:var(--ar-text-muted); white-space:nowrap; }
      .ar-sort-btn:disabled { opacity:.4; }
      .ar-page-input { width:40px; text-align:center; padding:4px 2px; }
      .ar-sort-btn { background:var(--ar-surface); border:none; color:var(--ar-text-muted); border-radius:8px; padding:6px 10px; font-size:12px; }
      .ar-row-play-btn { background:var(--ar-surface-2); color:var(--ar-text); border:none; border-radius:50%; width:32px; height:32px; flex-shrink:0; display:flex; align-items:center; justify-content:center; }
      .ar-row-play-btn svg { width:14px; height:14px; }
      .ar-ep-menu-btn { background:none; border:none; color:var(--ar-text-muted); font-size:16px; padding:4px 6px; flex-shrink:0; }
      .ar-ep-menu { padding:0 0 10px 0; display:flex; flex-wrap:wrap; gap:8px; }
      .ar-ep-description { padding:0 0 10px 0; font-size:12px; color:var(--ar-text-muted); line-height:1.45; }
      .ar-ep-menu .ar-menu-item { margin-bottom:0; flex:1 1 40%; }
      .ar-skip-settings { display:flex; gap:16px; font-size:12px; color:var(--ar-text-muted); margin-bottom:4px; }
      .ar-skip-settings label { display:flex; align-items:center; gap:6px; }
      .ar-skip-input { width:56px; background:var(--ar-surface); border:1px solid var(--ar-placeholder-bg); color:var(--ar-text); border-radius:6px; padding:4px 6px; font-size:12px; }
      .ar-episode { padding:8px 0; border-top:1px solid var(--ar-surface-2); font-size:13px; display:flex; justify-content:space-between; align-items:center; gap:8px; }
      .ar-episode:first-child { border-top:none; }
      .ar-ep-meta { display:flex; flex-direction:column; gap:2px; flex:1; min-width:0; }
      .ar-ep-title { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:var(--ar-text); }
      .ar-ep-date { font-size:11px; color:var(--ar-text-muted-2); }
      .ar-played .ar-ep-title, .ar-played .ar-ep-date { opacity:.5; }
      .ar-search-art { width:40px; height:40px; border-radius:6px; object-fit:cover; background:var(--ar-placeholder-bg); flex-shrink:0; }
      .ar-search-desc { font-size:12px; line-height:1.4; color:var(--ar-text-muted); padding:0 0 10px 48px; }
      .ar-station-icon { display:flex; align-items:center; justify-content:center; color:var(--ar-text-faint); }
      .ar-station-icon svg { width:20px; height:20px; }
      .ar-btn { background:var(--ar-brand); color:#fff; border:none; border-radius:8px; padding:8px 12px; font-size:13px; flex-shrink:0; }
      .ar-btn:disabled { background:var(--ar-placeholder-bg); color:var(--ar-text-muted); }
      .ar-add-row { display:flex; gap:8px; padding: 12px; }
      .ar-add-row input { flex:1; background:var(--ar-surface); border:1px solid var(--ar-placeholder-bg); color:var(--ar-text); border-radius:8px; padding:8px; font-size:13px; min-width:0; }
      #ar-player { position:fixed; left:0; right:0; bottom:0; max-width:1100px; margin:0 auto; background:var(--ar-bg-alt); padding:10px 14px; gap:8px; border-top:1px solid var(--ar-surface-2); display:none; flex-direction:column; --ar-accent:var(--ar-brand); }
      .ar-player-row1 { display:flex; align-items:center; gap:10px; }
      .ar-title-marquee-wrap { flex:1; overflow:hidden; white-space:nowrap; min-width:0; }
      .ar-title-marquee-track { display:inline-flex; font-size:13px; color:var(--ar-text); }
      .ar-buffering-label { font-size:11px; color:var(--ar-text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .ar-buffering-label .ar-status-track { display:block; font-size:inherit; color:inherit; overflow:hidden; text-overflow:ellipsis; }
      .ar-buffering-label .ar-status-track.ar-marquee-active { display:inline-flex; overflow:visible; }
      .ar-title-marquee-track span { white-space:nowrap; }
      @keyframes ar-marquee { from { transform:translateX(0); } to { transform:translateX(var(--ar-marquee-distance, -100px)); } }
      .ar-title-marquee-track.ar-marquee-active { animation-name:ar-marquee; animation-timing-function:linear; animation-iteration-count:infinite; }
      .ar-art { width:40px; height:40px; border-radius:6px; object-fit:cover; background:var(--ar-placeholder-bg); flex-shrink:0; }
      .ar-icon-btn { background:var(--ar-accent, var(--ar-brand)); border:none; color:#fff; border-radius:50%; width:36px; height:36px; flex-shrink:0; display:flex; align-items:center; justify-content:center; box-shadow:0 2px 8px var(--ar-shadow); }
      .ar-icon-btn svg { width:16px; height:16px; }
      .ar-skip-btn { background:var(--ar-surface-2); border:none; color:var(--ar-text); border-radius:16px; padding:6px 10px; font-size:11px; flex-shrink:0; }
      .ar-ep-show { font-size:11px; color:var(--ar-text-muted-2); }
      .ar-player-row3 { display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap; }
      .ar-skip-btn.ar-on { background:var(--ar-accent, var(--ar-brand)); color:#fff; }
      .ar-sheet-backdrop { position:fixed; inset:0; z-index:90; }
      .ar-sheet { position:fixed; left:10px; right:10px; max-width:600px; margin:0 auto; max-height:55vh; overflow:auto; z-index:91; background:var(--ar-surface); border-radius:14px; padding:12px; box-shadow:0 6px 24px var(--ar-shadow); }
      .ar-sheet-title { font-size:12px; text-transform:uppercase; letter-spacing:.03em; color:var(--ar-text-muted); margin-bottom:8px; }
      .ar-sheet-empty { font-size:13px; color:var(--ar-text-muted); padding:6px 0; line-height:1.45; }
      .ar-check-verdict { font-size:14px; line-height:1.45; color:var(--ar-text); margin-bottom:10px; }
      .ar-check-details { font-size:11px; line-height:1.4; color:var(--ar-text-muted); white-space:pre-wrap; word-break:break-all; margin:0; font-family:ui-monospace, monospace; }
      .ar-seek-row { display:flex; align-items:center; gap:8px; font-size:11px; color:var(--ar-text-muted); }
      .ar-seek-track { position:relative; flex:1; height:20px; display:flex; align-items:center; touch-action:none; cursor:pointer; }
      .ar-seek-bg { position:absolute; left:0; right:0; height:4px; border-radius:2px; background:var(--ar-placeholder-bg); }
      .ar-seek-fill { position:absolute; left:0; height:4px; border-radius:2px; background:var(--ar-accent, var(--ar-brand)); width:0%; }
      .ar-settings-section { padding: 0 12px 24px; }
      .ar-settings-label { font-size:11px; color:var(--ar-text-muted); text-transform:uppercase; letter-spacing:.03em; margin-bottom:8px; }
      .ar-settings-group-header { font-size:15px; font-weight:600; color:var(--ar-text); padding:16px 12px 10px; display:flex; justify-content:space-between; align-items:center; cursor:pointer; }
      .ar-settings-group-header:first-child { padding-top:4px; }
      .ar-group-arrow { color:var(--ar-text-muted); font-size:12px; }
      .ar-theme-toggle { display:flex; gap:8px; }
      .ar-update { position:fixed; left:50%; top:10px; transform:translateX(-50%); z-index:60; display:flex; align-items:center; gap:10px; padding:8px 8px 8px 14px; border-radius:999px; background:var(--ar-surface); color:var(--ar-text); font-size:13px; box-shadow:0 4px 16px rgba(0,0,0,.35); }
      .ar-update .ar-btn { padding:6px 12px; }
      .ar-lite-note { font-size:12px; color:var(--ar-text-muted); line-height:1.4; margin-top:8px; }
      #aerial-app.ar-lite *, #aerial-app.ar-lite *::before, #aerial-app.ar-lite *::after { animation:none !important; transition:none !important; box-shadow:none !important; }
      #aerial-app.ar-lite .ar-np { background:var(--ar-bg); }
      #aerial-app.ar-lite .ar-title-marquee-track { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      #aerial-app.ar-lite .ar-dragging { opacity:1; }
      .ar-theme-btn { flex:1; background:var(--ar-surface); border:none; color:var(--ar-text-muted); border-radius:8px; padding:10px; font-size:13px; }
      .ar-theme-btn.active { background:var(--ar-brand); color:#fff; }
      .ar-player-row1 .ar-art, .ar-player-row1 .ar-title-marquee-wrap { cursor:pointer; }
      .ar-np { position:fixed; inset:0; z-index:80; overflow-y:auto; overscroll-behavior:contain; color:var(--ar-text); --ar-accent:var(--ar-brand);
        background:var(--ar-bg); background:linear-gradient(180deg, color-mix(in srgb, var(--ar-accent) 62%, var(--ar-bg)) 0%, var(--ar-bg) 80%); }
      .ar-np-inner { min-height:100%; max-width:520px; margin:0 auto; padding:10px 22px 28px; display:flex; flex-direction:column; gap:16px; }
      .ar-np-top { display:flex; align-items:center; justify-content:space-between; touch-action:none; }
      .ar-np-close { background:none; border:none; color:var(--ar-text); width:40px; height:40px; padding:0; display:flex; align-items:center; justify-content:center; }
      .ar-np-close svg { width:26px; height:26px; }
      .ar-np-kind { font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:var(--ar-text-muted); }
      .ar-np-top-spacer { width:40px; }
      .ar-np-art-wrap { flex:1; min-height:0; display:flex; align-items:center; justify-content:center; touch-action:none; }
      .ar-np-art { width:min(100%, 42vh); aspect-ratio:1/1; border-radius:14px; object-fit:cover; background:var(--ar-placeholder-bg); box-shadow:0 14px 40px var(--ar-shadow); }
      .ar-np-art.ar-station-icon svg { width:35%; height:35%; }
      .ar-np-title .ar-title-marquee-track { font-size:20px; font-weight:700; }
      .ar-np-sub { display:block; max-width:100%; background:none; border:none; padding:0; margin-top:4px; font-size:14px; text-align:left; color:var(--ar-text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ar-np-status { font-size:13px; margin-top:4px; min-height:17px; }
      .ar-np-seek { display:flex; flex-direction:column; gap:2px; }
      .ar-np .ar-seek-track { flex:none; height:28px; }
      .ar-np .ar-seek-bg, .ar-np .ar-seek-fill { height:5px; border-radius:3px; }
      .ar-np-times { display:flex; justify-content:space-between; font-size:12px; color:var(--ar-text-muted); }
      .ar-np-controls { display:flex; align-items:center; justify-content:center; gap:14px; }
      .ar-np-ctl { background:none; border:none; color:var(--ar-text); width:52px; height:52px; border-radius:50%; padding:0; font-size:15px; font-weight:600; display:flex; align-items:center; justify-content:center; }
      .ar-np-ctl svg { width:28px; height:28px; }
      .ar-np-play { width:68px; height:68px; }
      .ar-np-play svg { width:30px; height:30px; }
      .ar-np-extras { display:flex; justify-content:center; flex-wrap:wrap; gap:10px; }
      .ar-np-extras .ar-skip-btn { padding:9px 14px; font-size:13px; }
      @keyframes ar-np-grow { from { transform:scale(.1); opacity:0; } to { transform:none; opacity:1; } }
      @keyframes ar-np-shrink { from { transform:none; opacity:1; } to { transform:scale(.1); opacity:0; } }
      .ar-np-opening { animation:ar-np-grow .24s cubic-bezier(.2,.8,.2,1); }
      .ar-np-closing { animation:ar-np-shrink .18s ease-in forwards; pointer-events:none; }
      @media (prefers-reduced-motion: reduce) { .ar-np-opening, .ar-np-closing { animation:none; } }
      @media (hover: hover) {
        .ar-small-grid-item:hover .ar-small-grid-art { filter: brightness(1.12); }
        .ar-card:hover { filter: brightness(1.08); }
        .ar-btn:hover, .ar-row-play-btn:hover, .ar-icon-btn:hover, .ar-tab:not(.active):hover, .ar-view-btn:not(.active):hover { filter: brightness(1.15); cursor: pointer; }
        .ar-small-grid-item, .ar-card { cursor: pointer; }
      }
    `;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  function el(html) {
    const wrap = document.createElement('div');
    wrap.innerHTML = html.trim();
    return wrap.firstChild;
  }

  function applyStationArt(imgEl, artwork) {
    function showIconFallback() {
      const iconSpan = document.createElement('span');
      iconSpan.className = imgEl.className + ' ar-station-icon';
      iconSpan.innerHTML = ICON_RADIO;
      imgEl.replaceWith(iconSpan);
    }
    if (!artwork) { showIconFallback(); return; }
    imgEl.onerror = showIconFallback;
  }

  function render() {
    listEl.innerHTML = '';
    try {
      if (state.tab === 'podcasts') {
        if (state.openFeedId) renderFeedDetail();
        else if (state.episodeSearch.open) renderAllEpisodeSearch();
        else renderLibrary();
      } else if (state.tab === 'radios') {
        renderRadios();
      } else {
        renderSettings();
      }
    } catch (err) {
      showFatalError(err);
    }
    // Library and Radio reuse their built views; bring the now-playing marks up to date in case
    // playback changed while that view was off screen.
    syncPlaybackUI();
  }

  function openFeed(feed, filterQuery) {
    if (feed.hasNew) { feed.hasNew = false; saveFeeds(); renderTabs(); }
    state.openFeedId = feed.id;
    state.episodeFilterQuery = filterQuery || '';
    state.episodePage = 0;
    render();
  }

  function renderAllEpisodeSearch() {
    const top = el('<div class="ar-detail-toprow"><button class="ar-back-btn">\u2190 Back</button></div>');
    top.querySelector('.ar-back-btn').onclick = () => { state.episodeSearch.open = false; render(); };
    listEl.appendChild(top);
    const row = el('<div class="ar-add-row"><input id="ar-all-ep-search" placeholder="Search episodes in all shows"></div>');
    const input = row.querySelector('input');
    input.value = state.episodeSearch.query;
    listEl.appendChild(row);
    const results = el('<div class="ar-list"></div>');
    listEl.appendChild(results);

    const MAX_RESULTS = 40;
    function fill() {
      results.innerHTML = '';
      const q = state.episodeSearch.query.trim().toLowerCase();
      if (q.length < 2) {
        results.appendChild(el('<div class="ar-sheet-empty" style="padding:8px 14px;">Type at least 2 letters. Searches episode titles and descriptions across every show.</div>'));
        return;
      }
      // a case-insensitive pattern searches the text in place (lower-casing every description made a copy of it per keystroke)
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const hits = [];
      state.feeds.forEach((feed) => {
        feed.episodes.forEach((ep) => {
          const inTitle = re.test(ep.title);
          if (inTitle || (ep.description && re.test(ep.description))) hits.push({ feed, ep, inTitle, t: Date.parse(ep.pubDate) });
        });
      });
      hits.sort((a, b) => (b.inTitle - a.inTitle) || (b.t - a.t) || 0);
      if (!hits.length) {
        results.appendChild(el('<div class="ar-sheet-empty" style="padding:8px 14px;">No matching episodes.</div>'));
        return;
      }
      hits.slice(0, MAX_RESULTS).forEach(({ feed, ep }) => {
        const isNowPlaying = !!(state.nowPlaying && state.nowPlaying.epUrl === ep.url);
        const showingPause = isNowPlaying && !audio.paused;
        const isPlayed = !!state.played[ep.url];
        const wrap = el(`
          <div class="ar-episode-wrap">
            <div class="ar-episode${isPlayed ? ' ar-played' : ''}${isNowPlaying ? ' ar-now-playing' : ''}" data-ep-url="${esc(ep.url)}">
              <div class="ar-ep-meta" style="cursor:pointer;">
                <span class="ar-ep-title" dir="auto"></span>
                <span class="ar-ep-show" dir="auto"></span>
                <span class="ar-ep-date"></span>
              </div>
              <button class="ar-row-play-btn" title="${showingPause ? 'Pause' : 'Play'}">${showingPause ? ICON_PAUSE : ICON_PLAY}</button>
            </div>
          </div>`);
        wrap.querySelector('.ar-ep-title').textContent = ep.title;
        wrap.querySelector('.ar-ep-show').textContent = feed.title;
        const dateEl = wrap.querySelector('.ar-ep-date');
        dateEl.dataset.date = formatDate(ep.pubDate);
        dateEl.dataset.duration = String(ep.duration || 0);
        dateEl.textContent = episodeStamp(formatDate(ep.pubDate), ep.url, ep.duration);
        wrap.querySelector('.ar-ep-meta').onclick = () => { // open the show, pre-filtered to this search
          state.episodeSearch.open = false;
          openFeed(feed, state.episodeSearch.query.trim());
        };
        wrap.querySelector('.ar-row-play-btn').onclick = () => toggleEpisode(ep, feed);
        results.appendChild(wrap);
      });
      if (hits.length > MAX_RESULTS) {
        results.appendChild(el('<div class="ar-sheet-empty" style="padding:8px 14px;">Showing the first ' + MAX_RESULTS + ' of ' + hits.length + ' matches. Refine the search to narrow it down.</div>'));
      }
    }

    let t = null;
    input.oninput = () => {
      state.episodeSearch.query = input.value;
      clearTimeout(t);
      t = setTimeout(fill, 200);
    };
    fill();
  }

  /* ---------- one button for choosing the library / radio layout ---------- */
  // A desktop browser (mouse pointer) has one medium cover size instead of "Small covers" and "4 per row".
  const isDesktop = () => !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches);

  function viewOptions() { // built lazily: the icon constants are defined further down
    if (isDesktop()) {
      return [
        { id: 'list', label: 'List', icon: ICON_VIEW_LIST },
        { id: 'small-grid', label: 'Covers', icon: ICON_VIEW_SMALL_GRID },
      ];
    }
    return [
      { id: 'list', label: 'List', icon: ICON_VIEW_LIST },
      { id: 'small-grid', label: 'Small covers', icon: ICON_VIEW_SMALL_GRID },
      { id: 'grid-4', label: '4 per row', icon: ICON_VIEW_GRID4 },
    ];
  }

  // One tap = next layout (List -> Small covers -> 4 per row -> List ...; on desktop List <-> Covers)
  function makeViewButton(current, onPick) {
    const opts = viewOptions();
    if (current === 'grid-4' && !opts.some((o) => o.id === 'grid-4')) current = 'small-grid'; // shown as Covers on desktop
    const i = Math.max(0, opts.findIndex((o) => o.id === current));
    const cur = opts[i];
    const next = opts[(i + 1) % opts.length];
    const btn = el('<button class="ar-view-btn ar-view-menu-btn"></button>');
    btn.innerHTML = cur.icon;
    btn.title = 'Layout: ' + cur.label + ' (tap for ' + next.label + ')';
    btn.onclick = () => onPick(next.id);
    return btn;
  }

  function renderLibraryViewToggle() {
    const toggle = el(`
      <div class="ar-view-toggle">
        <span class="ar-view-slot"></span>
        <button class="ar-view-btn ar-sort-lib-btn"></button>
        <button class="ar-view-btn ar-ep-search-btn" title="Search all episodes"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><line x1="16.5" y1="16.5" x2="21" y2="21"></line></svg></button>
        <button class="ar-view-btn ar-reorder-toggle-btn" title="Reorder shows">\u2195</button>
      </div>`);
    toggle.querySelector('.ar-ep-search-btn').onclick = () => {
      state.episodeSearch.open = true;
      render();
    };
    toggle.querySelector('.ar-view-slot').replaceWith(makeViewButton(state.libraryView, (id) => {
      state.libraryView = id;
      storeSet('aerial_library_view', state.libraryView);
      render();
    }));
    const sortBtn = toggle.querySelector('.ar-sort-lib-btn');
    const sortIdx = Math.max(0, SORT_OPTIONS.findIndex((o) => o.id === state.librarySort));
    const sortNext = SORT_OPTIONS[(sortIdx + 1) % SORT_OPTIONS.length];
    sortBtn.textContent = SORT_OPTIONS[sortIdx].label;
    sortBtn.title = 'Sort: ' + SORT_OPTIONS[sortIdx].label + ' (tap for ' + sortNext.label + ')';
    if (state.librarySort !== 'manual') sortBtn.classList.add('active');
    sortBtn.onclick = () => {
      state.librarySort = sortNext.id;
      if (state.librarySort !== 'manual') state.libraryReorderMode = false; // can't drag a sorted list
      storeSet('aerial_library_sort', state.librarySort);
      render();
    };
    const reorderBtn = toggle.querySelector('.ar-reorder-toggle-btn');
    if (state.libraryReorderMode) reorderBtn.classList.add('active');
    reorderBtn.onclick = () => {
      state.libraryReorderMode = !state.libraryReorderMode;
      if (state.libraryReorderMode && state.librarySort !== 'manual') { // reorder works on the manual order
        state.librarySort = 'manual';
        storeSet('aerial_library_sort', state.librarySort);
      }
      render();
    };
    listEl.appendChild(toggle);
  }

  let libraryViewCache = { fingerprint: null, el: null };

  const SORT_OPTIONS = [
    { id: 'manual', label: 'Manual' },
    { id: 'newest', label: 'Newest' },
    { id: 'alpha', label: 'A\u2013Z' },
  ];

  const cmpText = (a, b) => (a || '').localeCompare(b || '', undefined, { numeric: true, sensitivity: 'base' });
  const sortTitle = (f) => (f.title || '').replace(/^(the|a|an)\s+/i, '');

  // The order shows are displayed in. "Manual" is the drag-to-reorder order stored in state.feeds;
  // the other sorts only change what is shown and never touch the stored order.
  function libraryFeeds() {
    if (state.libraryReorderMode || state.librarySort === 'manual') return state.feeds;
    const list = state.feeds.slice();
    if (state.librarySort === 'newest') {
      const t = new Map(list.map((f) => [f.id, latestEpisodeTime(f)]));
      list.sort((a, b) => (t.get(b.id) - t.get(a.id)) || cmpText(sortTitle(a), sortTitle(b)));
    } else if (state.librarySort === 'alpha') {
      list.sort((a, b) => cmpText(sortTitle(a), sortTitle(b)));
    }
    return list;
  }

  function libraryFingerprint(feeds) {
    return state.libraryView + '::' + state.libraryReorderMode + '::' + state.librarySort + '::' + feeds.map((f) => [f.id, f.artwork || '', f.artworkCachedFor === f.artwork ? 1 : 0, f.title, f.hasNew ? 1 : 0].join('\u0001')).join('\u0002');
  }

  function renderLibrary() {
    renderLibraryViewToggle();
    const feeds = libraryFeeds();
    const fp = libraryFingerprint(feeds);
    if (libraryViewCache.fingerprint === fp && libraryViewCache.el) {
      listEl.appendChild(libraryViewCache.el);
      return;
    }
    const container = state.libraryView === 'list' ? buildLibraryListView(feeds)
      : buildCoverView(state.libraryView, feeds, { reorder: state.libraryReorderMode, applyOrder: applyFeedOrder, onOpen: openFeed, fixArt: hideBrokenImage });
    libraryViewCache = { fingerprint: fp, el: container };
    listEl.appendChild(container);
  }

  function hideBrokenImage(img, artwork) {
    if (!artwork) img.style.visibility = 'hidden';
    img.onerror = () => { img.style.visibility = 'hidden'; };
  }

  function bindReorderHandle(item, id, container, applyOrder) {
    item.style.cursor = 'default';
    item.setAttribute('data-reorder-item', id);
    item.querySelector('.ar-drag-handle').addEventListener('pointerdown', (e) => startDragReorder(e, item, container, applyOrder));
  }

  // Cover tiles for Library and Radio: small grid or 4 per row. The title shows on hover (desktop).
  // items: [{ id, title, artwork, artworkCached, hasNew }]
  function buildCoverView(layout, items, { reorder, applyOrder, onOpen, fixArt }) {
    const container = el('<div class="ar-small-grid' + (layout === 'grid-4' ? ' ar-grid-4' : '') + '"></div>');
    const overlay = reorder ? '<span class="ar-reorder-overlay"><button class="ar-drag-handle" title="Drag to reorder">\u283F</button></span>' : '';
    items.forEach((it) => {
      const src = it.artworkCached || it.artwork || '';
      const badge = it.hasNew ? '<span class="ar-new-badge"></span>' : '';
      const item = el(`
        <div class="ar-small-grid-item" title="${esc(it.title)}">
          <img class="ar-small-grid-art" src="${esc(src)}" loading="lazy" decoding="async">
          ${badge}
          ${overlay}
        </div>`);
      fixArt(item.querySelector('img'), it.artwork);
      if (reorder) bindReorderHandle(item, it.id, container, applyOrder);
      else item.onclick = () => onOpen(it);
      container.appendChild(item);
    });
    return container;
  }

  function buildLibraryListView(feeds) {
    const wrap = el('<div class="ar-list"></div>');
    const reorder = state.libraryReorderMode;
    feeds.forEach((feed) => {
      const row = el(`
        <div class="ar-card" style="display:flex; align-items:center; gap:12px; cursor:pointer;">
          <div style="position:relative; flex-shrink:0;">
            <img class="ar-search-art" src="${esc(feed.artworkCached || feed.artwork || '')}" loading="lazy" decoding="async">
            ${feed.hasNew ? '<span class="ar-new-badge"></span>' : ''}
          </div>
          <span dir="auto" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;">${esc(feed.title)}</span>
          ${reorder ? '<button class="ar-sort-btn ar-drag-handle" title="Drag to reorder">\u283F</button>' : ''}
        </div>`);
      hideBrokenImage(row.querySelector('.ar-search-art'), feed.artwork);
      if (reorder) bindReorderHandle(row, feed.id, wrap, applyFeedOrder);
      else row.onclick = () => openFeed(feed);
      wrap.appendChild(row);
    });
    return wrap;
  }

  function renderFeedDetail() {
    const feed = state.feeds.find((f) => f.id === state.openFeedId);
    if (!feed) { state.openFeedId = null; renderLibrary(); return; }

    const toprow = el(`
      <div class="ar-detail-toprow">
        <button class="ar-back-btn">\u2190 Back</button>
        <button class="ar-menu-btn">\u22EE</button>
      </div>`);
    toprow.querySelector('.ar-back-btn').onclick = () => { state.openFeedId = null; render(); };
    listEl.appendChild(toprow);

    const header = el(`
      <div class="ar-detail-header">
        <img class="ar-detail-art" src="${esc(feed.artworkCached || feed.artwork || '')}">
        <span class="ar-detail-title" dir="auto">${esc(feed.title)}</span>
      </div>`);
    hideBrokenImage(header.querySelector('.ar-detail-art'), feed.artwork);
    listEl.appendChild(header);

    if (feed.description) {
      const descEl = document.createElement('div');
      descEl.className = 'ar-feed-description';
      descEl.textContent = feed.description;
      listEl.appendChild(descEl);
      if (descEl.scrollHeight > descEl.clientHeight + 1) {
        const toggle = document.createElement('button');
        toggle.className = 'ar-desc-toggle';
        toggle.textContent = 'Show more';
        toggle.onclick = () => {
          const expanded = descEl.classList.toggle('ar-desc-expanded');
          toggle.textContent = expanded ? 'Show less' : 'Show more';
        };
        listEl.appendChild(toggle);
      }
    }

    const menu = el(`
      <div class="ar-detail-menu" style="display:none;">
        <div class="ar-menu-section">
          <div class="ar-settings-label">Skip settings</div>
          <div class="ar-skip-settings">
            <label>Skip start <input type="number" min="0" class="ar-skip-input" id="ar-skip-start" value="${feed.skipStart || 0}"> s</label>
            <label>Skip end <input type="number" min="0" class="ar-skip-input" id="ar-skip-end" value="${feed.skipEnd || 0}"> s</label>
          </div>
        </div>
        <button class="ar-menu-item" id="ar-auto-next">${feed.autoNext === false ? 'Auto-play next episode: Off' : 'Auto-play next episode: On'}</button>
        <button class="ar-menu-item" id="ar-share-show" style="${feed.local ? 'display:none;' : ''}">Share</button>
        <button class="ar-menu-item ar-menu-item-danger" id="ar-remove-show">Remove show</button>
      </div>`);
    toprow.querySelector('.ar-menu-btn').onclick = () => {
      menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
    };
    [['#ar-skip-start', 'skipStart'], ['#ar-skip-end', 'skipEnd']].forEach(([sel, key]) => {
      menu.querySelector(sel).onchange = (e) => {
        feed[key] = Math.max(0, parseInt(e.target.value, 10) || 0);
        saveFeeds();
      };
    });
    menu.querySelector('#ar-auto-next').onclick = (e) => {
      feed.autoNext = feed.autoNext === false; // undefined/true -> off, off -> on
      saveFeeds();
      e.target.textContent = feed.autoNext === false ? 'Auto-play next episode: Off' : 'Auto-play next episode: On';
    };
    menu.querySelector('#ar-share-show').onclick = () => shareShow(feed);
    menu.querySelector('#ar-remove-show').onclick = () => {
      if (confirm('Remove \u201C' + feed.title + '\u201D and its episodes from Groovy?')) removeFeed(feed.id);
    };
    listEl.appendChild(menu);

    const filterRow = el(`
      <div class="ar-add-row">
        <input id="ar-episode-filter" placeholder="Search episodes" value="${esc(state.episodeFilterQuery)}">
      </div>`);
    const filterInput = filterRow.querySelector('#ar-episode-filter');
    listEl.appendChild(filterRow);

    const sortRow = el(`
      <div class="ar-sort-row">
        <div class="ar-pagination-inline" id="ar-pagination-inline"></div>
        <button class="ar-sort-btn" id="ar-episode-unplayed">${feed.episodeFilter === 'unplayed' ? 'Unplayed only' : 'All episodes'}</button>
        <button class="ar-sort-btn" id="ar-episode-sort">${(feed.episodeSort || 'new-old') === 'new-old' ? 'Newest first \u2193' : 'Oldest first \u2191'}</button>
      </div>`);
    listEl.appendChild(sortRow);
    const paginationContainer = sortRow.querySelector('#ar-pagination-inline');

    const epsWrap = el('<div class="ar-list"></div>');
    listEl.appendChild(epsWrap);

    function renderEpisodeList() {
      epsWrap.innerHTML = '';
      let displayEpisodes = orderedEpisodes(feed);
      const q = state.episodeFilterQuery.trim().toLowerCase();
      if (feed.episodeFilter === 'unplayed') displayEpisodes = displayEpisodes.filter((ep) => !state.played[ep.url]);
      if (q) displayEpisodes = displayEpisodes.filter((ep) => ep.title.toLowerCase().includes(q));
      if (!displayEpisodes.length) {
        epsWrap.appendChild(el('<div style="color:var(--ar-text-muted);font-size:13px;padding:8px 0;">No matching episodes.</div>'));
      }
      const pageSize = 20;
      const totalPages = Math.max(1, Math.ceil(displayEpisodes.length / pageSize));
      if (state.episodePage >= totalPages) state.episodePage = totalPages - 1;
      if (state.episodePage < 0) state.episodePage = 0;
      const pageEpisodes = displayEpisodes.slice(state.episodePage * pageSize, (state.episodePage + 1) * pageSize);
      pageEpisodes.forEach((ep) => {
        const isPlayed = !!state.played[ep.url];
        const hasProgress = !isPlayed && state.progress[ep.url] > 5;
        const hint = isPlayed ? 'Play again' : (hasProgress ? 'Resume' : 'Play');
        const isNowPlaying = !!(state.nowPlaying && state.nowPlaying.epUrl === ep.url);
        const showingPause = isNowPlaying && !audio.paused;
        const wrap = el(`
          <div class="ar-episode-wrap">
            <div class="ar-episode${isPlayed ? ' ar-played' : ''}${isNowPlaying ? ' ar-now-playing' : ''}" data-ep-url="${esc(ep.url)}">
              <div class="ar-ep-meta">
                <span class="ar-ep-title" dir="auto">${esc(ep.title)}</span>
                <span class="ar-ep-date" data-date="${esc(formatDate(ep.pubDate))}" data-duration="${ep.duration || 0}">${esc(episodeStamp(formatDate(ep.pubDate), ep.url, ep.duration))}</span>
              </div>
              <button class="ar-ep-menu-btn" title="More">\u22EE</button>
              <button class="ar-row-play-btn" title="${showingPause ? 'Pause' : hint}">${showingPause ? ICON_PAUSE : ICON_PLAY}</button>
            </div>
            <div class="ar-ep-description" style="display:none;"></div>
            <div class="ar-ep-menu" style="display:none;">
              <button class="ar-menu-item" data-act="share">Share</button>
              <button class="ar-menu-item" data-act="download">Download</button>
              <button class="ar-menu-item" data-act="check">Check this episode</button>
            </div>
          </div>`);
        if (ep.description) {
          const descPanel = wrap.querySelector('.ar-ep-description');
          descPanel.textContent = ep.description;
          const metaEl = wrap.querySelector('.ar-ep-meta');
          metaEl.style.cursor = 'pointer';
          metaEl.onclick = () => {
            descPanel.style.display = descPanel.style.display === 'none' ? 'block' : 'none';
          };
        }
        const epMenu = wrap.querySelector('.ar-ep-menu');
        wrap.querySelector('.ar-ep-menu-btn').onclick = () => {
          epMenu.style.display = epMenu.style.display === 'none' ? 'flex' : 'none';
        };
        const act = (name) => wrap.querySelector('[data-act="' + name + '"]');
        act('share').onclick = () => shareEpisode(ep);
        act('check').onclick = () => checkEpisode(ep, feed);
        const dlBtn = act('download');
        dlBtn.onclick = () => {
          dlBtn.disabled = true;
          dlBtn.textContent = 'Downloading\u2026';
          downloadEpisodeAudio(ep).then(() => {
            dlBtn.disabled = false;
            dlBtn.textContent = 'Download';
          }).catch((e) => {
            dlBtn.disabled = false;
            dlBtn.textContent = 'Download';
            alert('Download failed: ' + e.message);
          });
        };
        wrap.querySelector('.ar-row-play-btn').onclick = () => toggleEpisode(ep, feed);
        epsWrap.appendChild(wrap);
      });
      paginationContainer.innerHTML = '';
      if (totalPages > 1) {
        const pager = el(`
          <div class="ar-pagination">
            <button class="ar-sort-btn" id="ar-prev-page">\u2190</button>
            <input type="number" class="ar-skip-input ar-page-input" id="ar-page-input" min="1" max="${totalPages}" value="${state.episodePage + 1}">
            <span class="ar-pagination-label">/ ${totalPages}</span>
            <button class="ar-sort-btn" id="ar-next-page">\u2192</button>
          </div>`);
        const prevBtn = pager.querySelector('#ar-prev-page');
        const nextBtn = pager.querySelector('#ar-next-page');
        const pageInput = pager.querySelector('#ar-page-input');
        prevBtn.disabled = state.episodePage <= 0;
        nextBtn.disabled = state.episodePage >= totalPages - 1;
        prevBtn.onclick = () => { state.episodePage -= 1; renderEpisodeList(); };
        nextBtn.onclick = () => { state.episodePage += 1; renderEpisodeList(); };
        function jumpToPage() {
          let target = parseInt(pageInput.value, 10);
          if (!isFinite(target)) target = state.episodePage + 1;
          target = Math.min(Math.max(1, target), totalPages);
          state.episodePage = target - 1;
          renderEpisodeList();
        }
        pageInput.onchange = jumpToPage;
        pageInput.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); jumpToPage(); } };
        paginationContainer.appendChild(pager);
      }
    }

    filterInput.oninput = () => {
      state.episodeFilterQuery = filterInput.value;
      state.episodePage = 0;
      renderEpisodeList();
    };
    sortRow.querySelector('#ar-episode-unplayed').onclick = (e) => {
      feed.episodeFilter = feed.episodeFilter === 'unplayed' ? 'all' : 'unplayed';
      saveFeeds();
      state.episodePage = 0;
      e.target.textContent = feed.episodeFilter === 'unplayed' ? 'Unplayed only' : 'All episodes';
      renderEpisodeList();
    };
    sortRow.querySelector('#ar-episode-sort').onclick = () => {
      feed.episodeSort = (feed.episodeSort || 'new-old') === 'new-old' ? 'old-new' : 'new-old';
      saveFeeds();
      state.episodePage = 0;
      renderEpisodeList();
      sortRow.querySelector('#ar-episode-sort').textContent = (feed.episodeSort === 'new-old') ? 'Newest first \u2193' : 'Oldest first \u2191';
    };

    renderEpisodeList();
  }

  let radioViewCache = { fingerprint: null, el: null };

  function radioFingerprint() {
    return state.radioView + '::' + state.radioReorderMode + '::' + state.radioFavOnly + '::' + state.radios.map((r) => [r.id, r.artwork || '', r.artworkCachedFor === r.artwork ? 1 : 0, r.name, r.fav ? 1 : 0].join('\u0001')).join('\u0002');
  }

  // Favorites-only filter never applies in reorder mode (reorder works on the full list).
  function visibleRadios() {
    if (state.radioReorderMode) return state.radios;
    const favs = state.radios.filter((r) => r.fav);
    return state.radioFavOnly ? favs : favs.concat(state.radios.filter((r) => !r.fav)); // favorites pinned to the top
  }

  function renderRadioViewToggle() {
    const toggle = el(`
      <div class="ar-view-toggle">
        <span class="ar-view-slot"></span>
        <button class="ar-view-btn ar-fav-filter-btn" title="Favorites only">\u2605</button>
        <button class="ar-view-btn ar-reorder-toggle-btn" title="Reorder stations">\u2195</button>
      </div>`);
    const favBtn = toggle.querySelector('.ar-fav-filter-btn');
    if (state.radioFavOnly) favBtn.classList.add('active');
    favBtn.onclick = () => { state.radioFavOnly = !state.radioFavOnly; render(); };
    toggle.querySelector('.ar-view-slot').replaceWith(makeViewButton(state.radioView, (id) => {
      state.radioView = id;
      storeSet('aerial_radio_view', state.radioView);
      render();
    }));
    const reorderBtn = toggle.querySelector('.ar-reorder-toggle-btn');
    if (state.radioReorderMode) reorderBtn.classList.add('active');
    reorderBtn.onclick = () => {
      state.radioReorderMode = !state.radioReorderMode;
      render();
    };
    listEl.appendChild(toggle);
  }

  function renderRadios() {
    renderRadioViewToggle();
    if (state.radioFavOnly && !state.radioReorderMode && !state.radios.some((r) => r.fav)) {
      listEl.appendChild(el('<div class="ar-sheet-empty" style="padding:8px 14px;">No favorites yet. Open a station\u2019s \u22EE menu in list view and choose \u201CAdd to favorites\u201D.</div>'));
      return;
    }
    const fp = radioFingerprint();
    if (radioViewCache.fingerprint === fp && radioViewCache.el) {
      listEl.appendChild(radioViewCache.el);
      return;
    }
    const container = (state.radioView === 'list' || !['small-grid', 'grid-4'].includes(state.radioView)) ? buildRadioListView()
      : buildCoverView(state.radioView, visibleRadios().map((r) => ({ id: r.id, title: (r.fav ? '\u2605 ' : '') + r.name, artwork: r.artwork, artworkCached: r.artworkCached, station: r })),
        { reorder: state.radioReorderMode, applyOrder: applyRadioOrder, onOpen: (it) => stationPlayHandler(it.station)(), fixArt: applyStationArt });
    radioViewCache = { fingerprint: fp, el: container };
    listEl.appendChild(container);
  }

  function stationPlayHandler(r) {
    return () => {
      if (isCurrentStation(r.url)) { togglePlay(); return; }
      play({ title: r.name, url: r.url, artwork: r.artwork || null, kind: 'radio', epUrl: null, feedId: null });
    };
  }

  function buildRadioListView() {
    const wrap = el('<div class="ar-list"></div>');
    const reorder = state.radioReorderMode;
    visibleRadios().forEach((r) => {
      const isNowPlaying = isCurrentStation(r.url);
      const showingPause = isNowPlaying && !audio.paused;
      const stationWrap = el(`
        <div class="ar-episode-wrap">
          <div class="ar-card${isNowPlaying ? ' ar-now-playing' : ''}" data-station-url="${esc(r.url)}" style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
            <span style="display:flex; align-items:center; gap:10px; min-width:0;">
              <img class="ar-search-art" src="${esc(r.artworkCached || r.artwork || '')}" loading="lazy" decoding="async">
              <span dir="auto" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${r.fav ? '\u2605 ' : ''}${esc(r.name)}</span>
            </span>
            ${reorder ? '<button class="ar-sort-btn ar-drag-handle" title="Drag to reorder">\u283F</button>' : `
              <span style="display:flex; gap:10px; align-items:center; flex-shrink:0;">
                <button class="ar-row-play-btn" title="${showingPause ? 'Pause' : 'Play'}">${showingPause ? ICON_PAUSE : ICON_PLAY}</button>
                <button class="ar-ep-menu-btn" title="More">\u22EE</button>
              </span>`}
          </div>
          <div class="ar-ep-menu" style="display:none;">
            <div class="ar-skip-settings">
              <label>Skip start <input type="number" min="0" class="ar-skip-input" data-act="skip-start" value="${r.skipStart || 0}"> s</label>
            </div>
            <button class="ar-menu-item" data-act="fav">${r.fav ? 'Remove from favorites' : 'Add to favorites'}</button>
            <button class="ar-menu-item" data-act="alt">${(r.altUrls && r.altUrls.length) ? 'Change backup stream' : 'Add backup stream'}</button>
            <button class="ar-menu-item" data-act="cover">${r.artwork ? 'Change cover' : 'Add cover'}</button>
            <button class="ar-menu-item" data-act="check">Check this station</button>
            <button class="ar-menu-item ar-menu-item-danger" data-act="remove">Remove station</button>
          </div>
        </div>`);
      const img = stationWrap.querySelector('.ar-search-art');
      applyStationArt(img, r.artwork);
      if (reorder) {
        bindReorderHandle(stationWrap, r.id, wrap, applyRadioOrder);
      } else {
        stationWrap.querySelector('.ar-row-play-btn').onclick = stationPlayHandler(r);
        const menuPanel = stationWrap.querySelector('.ar-ep-menu');
        stationWrap.querySelector('.ar-ep-menu-btn').onclick = () => {
          menuPanel.style.display = menuPanel.style.display === 'none' ? 'flex' : 'none';
        };
        const act = (name) => stationWrap.querySelector('[data-act="' + name + '"]');
        act('skip-start').onchange = (e) => {
          r.skipStart = Math.max(0, parseInt(e.target.value, 10) || 0);
          saveRadios();
        };
        act('cover').onclick = () => {
          const url = prompt('Image URL for ' + r.name + ':', r.artwork || '');
          if (url !== null && url.trim()) {
            r.artwork = url.trim();
            saveRadios();
            render();
            cacheStationArtwork(r).catch(() => {});
          }
        };
        act('check').onclick = () => { menuPanel.style.display = 'none'; checkStation(r); };
        act('fav').onclick = () => {
          r.fav = !r.fav;
          saveRadios();
          render();
        };
        act('alt').onclick = () => {
          const cur = (r.altUrls && r.altUrls[0]) || '';
          const url = prompt('Backup stream URL for ' + r.name + ' (used if the main stream drops; empty to remove):', cur);
          if (url === null) return;
          r.altUrls = url.trim() ? [url.trim()] : [];
          saveRadios();
          render();
        };
        act('remove').onclick = () => {
          if (confirm('Remove \u201C' + r.name + '\u201D from your stations?')) removeRadio(r.id);
        };
      }
      wrap.appendChild(stationWrap);
    });
    return wrap;
  }

  function attachSeekHandlers(trackEl) {
    function preview(ratio) {
      if (elSeekFill) setSeekWidth(ratio);
      if (elElapsed && isFinite(audio.duration)) elElapsed.textContent = formatTime(ratio * audio.duration);
    }
    trackEl.addEventListener('pointerdown', (e) => {
      currentSeekTrackEl = trackEl;
      seeking = true;
      preview(seekRatioFromEvent(e));
    });
    trackEl.addEventListener('pointermove', (e) => {
      if (!seeking || currentSeekTrackEl !== trackEl) return;
      preview(seekRatioFromEvent(e));
    });
  }

  function setupMarquee(track, wrap, text) {
    track.classList.remove('ar-marquee-active');
    track.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    span.dir = 'auto';
    track.appendChild(span);
    const overflow = track.scrollWidth > wrap.clientWidth;
    if (!overflow || state.lite) return; // Light display: a cut-off title instead of a scrolling one
    const gap = 40;
    const singleWidth = track.scrollWidth;
    const span2 = document.createElement('span');
    span2.textContent = text;
    span2.dir = 'auto';
    span2.style.marginLeft = gap + 'px';
    track.appendChild(span2);
    const totalWidth = singleWidth + gap;
    track.style.setProperty('--ar-marquee-distance', '-' + totalWidth + 'px');
    const speed = 40; // px/sec
    track.style.animationDuration = (totalWidth / speed) + 's';
    track.classList.add('ar-marquee-active');
  }

  function renderPlayerShell() {
    closeSheet();
    playerEl.innerHTML = '';
    const np = state.nowPlaying;
    if (!np) { playerEl.style.display = 'none'; return; }
    playerEl.style.display = 'flex';

    const row1 = el('<div class="ar-player-row1"></div>');
    row1.onclick = (e) => { if (!e.target.closest('button')) openNowPlaying(); }; // cover or title, not the buttons
    const art = document.createElement('img');
    art.className = 'ar-art';
    row1.appendChild(art);
    if (np.artwork) {
      art.src = np.artwork;
      art.onerror = () => { if (np.kind === 'radio') applyStationArt(art, null); else art.style.visibility = 'hidden'; };
    } else if (np.kind === 'radio') {
      applyStationArt(art, null);
    } else {
      art.style.visibility = 'hidden';
    }

    const titleWrap = document.createElement('div');
    titleWrap.className = 'ar-title-marquee-wrap';
    const titleTrack = document.createElement('div');
    titleTrack.className = 'ar-title-marquee-track';
    titleWrap.appendChild(titleTrack);
    if (np.kind === 'radio') {
      elBuffering = document.createElement('div');
      elBuffering.className = 'ar-buffering-label';
      titleWrap.appendChild(elBuffering);
    } else {
      elBuffering = null;
    }
    row1.appendChild(titleWrap);
    updateStationStatusLine();

    if (np.kind === 'podcast') {
      const back = el('<button class="ar-skip-btn">-15s</button>');
      back.onclick = () => skip(-15);
      row1.appendChild(back);
    }

    const playBtn = document.createElement('button');
    playBtn.className = 'ar-icon-btn';
    setPlayIcon(playBtn, !audio.paused);
    playBtn.onclick = togglePlay;
    row1.appendChild(playBtn);
    elPlayPause = playBtn;

    if (np.kind === 'podcast') {
      const fwd = el('<button class="ar-skip-btn">+30s</button>');
      fwd.onclick = () => skip(30);
      row1.appendChild(fwd);
    }

    playerEl.appendChild(row1);
    setupMarquee(titleTrack, titleWrap, fixMojibake(np.title));

    if (np.kind === 'podcast') {
      const seekRow = el(`
        <div class="ar-seek-row">
          <span class="ar-elapsed">0:00</span>
          <div class="ar-seek-track"><div class="ar-seek-bg"></div><div class="ar-seek-fill"></div></div>
          <span class="ar-duration">0:00</span>
        </div>`);
      playerEl.appendChild(seekRow);
      elElapsed = seekRow.querySelector('.ar-elapsed');
      elDuration = seekRow.querySelector('.ar-duration');
      elSeekFill = seekRow.querySelector('.ar-seek-fill');
      seekWidthShown = '';
      attachSeekHandlers(seekRow.querySelector('.ar-seek-track'));
    } else {
      elElapsed = elDuration = elSeekFill = null;
    }

    if (np.kind === 'podcast') {
      const row3 = el('<div class="ar-player-row3"></div>');
      speedBtn = el('<button class="ar-skip-btn" title="Playback speed"></button>');
      speedBtn.onclick = cycleSpeed;
      row3.appendChild(speedBtn);
      playerEl.appendChild(row3);
    } else {
      speedBtn = null;
    }
    updateSpeedLabel();

    updatePlayerProgress();
    if (npOpen) buildNowPlayingView(np);
  }

  /* ---------- Now Playing view (full screen; opens from the cover or title in the bar) ----------
     While it is open it covers the bar, so instead of keeping two sets of controls in step, the
     player's live references (play button, seek bar, time labels, status line, speed button)
     are simply pointed at the view's elements. renderPlayerShell() always
     rebuilds the bar first, which points them back when the view is closed. */
  let npEl = null, npOpen = false, accentColor = '#3a6df0';

  function setAccent(hex) {
    accentColor = hex;
    if (playerEl) playerEl.style.setProperty('--ar-accent', hex);
    if (npEl) npEl.style.setProperty('--ar-accent', hex);
  }

  function buildNowPlayingView(np) {
    if (npEl) npEl.remove();
    const isPodcast = np.kind === 'podcast';
    const feed = isPodcast ? feedForNowPlaying(np) : null;
    npEl = el(`
      <div class="ar-np">
        <div class="ar-np-inner">
          <div class="ar-np-top">
            <button class="ar-np-close" title="Close">${ICON_CHEVRON_DOWN}</button>
            <span class="ar-np-kind">${isPodcast ? 'Podcast' : 'Radio'}</span>
            <span class="ar-np-top-spacer"></span>
          </div>
          <div class="ar-np-art-wrap"><img class="ar-np-art"></div>
          <div class="ar-np-meta">
            <div class="ar-title-marquee-wrap ar-np-title"><div class="ar-title-marquee-track"></div></div>
            <button class="ar-np-sub" dir="auto"></button>
            ${isPodcast ? '' : '<div class="ar-buffering-label ar-np-status"></div>'}
          </div>
          ${isPodcast ? `
          <div class="ar-np-seek">
            <div class="ar-seek-track"><div class="ar-seek-bg"></div><div class="ar-seek-fill"></div></div>
            <div class="ar-np-times"><span class="ar-elapsed">0:00</span><span class="ar-duration">0:00</span></div>
          </div>` : ''}
          <div class="ar-np-controls">
            ${isPodcast ? '<span class="ar-np-ctl"></span><button class="ar-np-ctl" data-act="back" title="Back 15 seconds">-15</button>' : ''}
            <button class="ar-icon-btn ar-np-play"></button>
            ${isPodcast ? '<button class="ar-np-ctl" data-act="fwd" title="Forward 30 seconds">+30</button><button class="ar-np-ctl" data-act="next" title="Next episode">' + ICON_NEXT + '</button>' : ''}
          </div>
          <div class="ar-np-extras"></div>
        </div>
      </div>`);
    npEl.style.setProperty('--ar-accent', accentColor);
    const q = (sel) => npEl.querySelector(sel);

    // cover: the full-size image, then the show's small cached copy, then an icon / nothing
    const art = q('.ar-np-art');
    const cached = (feed && feed.artworkCached) || '';
    const noArt = () => { if (isPodcast) art.style.visibility = 'hidden'; else applyStationArt(art, null); };
    if (np.artwork || cached) {
      art.src = np.artwork || cached;
      art.onerror = () => {
        if (cached && art.getAttribute('src') !== cached) art.src = cached;
        else { art.onerror = null; noArt(); }
      };
    }

    const sub = q('.ar-np-sub');
    if (feed) {
      sub.textContent = feed.title;
      sub.title = 'Open this show';
      sub.onclick = () => { // like tapping the album name in a music app
        closeNowPlaying();
        state.tab = 'podcasts';
        state.episodeSearch.open = false;
        renderTabs();
        openFeed(feed);
      };
    } else {
      sub.textContent = isPodcast ? '' : 'Live radio';
      sub.disabled = true;
    }

    q('.ar-np-close').onclick = () => closeNowPlaying();
    q('.ar-np-play').onclick = togglePlay;
    if (isPodcast) {
      q('[data-act="back"]').onclick = () => skip(-15);
      q('[data-act="fwd"]').onclick = () => skip(30);
      q('[data-act="next"]').onclick = playNextManual;
    }

    // swipe down on the top strip or the cover closes the view
    let swipeY = null;
    [q('.ar-np-top'), q('.ar-np-art-wrap')].forEach((zone) => {
      zone.addEventListener('pointerdown', (e) => { swipeY = e.clientY; });
      zone.addEventListener('pointerup', (e) => { if (swipeY != null && e.clientY - swipeY > 70) closeNowPlaying(); swipeY = null; });
      zone.addEventListener('pointercancel', () => { swipeY = null; });
    });

    // from here on the live player references belong to the view
    elPlayPause = q('.ar-np-play');
    setPlayIcon(elPlayPause, !audio.paused);
    elBuffering = q('.ar-np-status');
    elElapsed = q('.ar-elapsed');
    elDuration = q('.ar-duration');
    elSeekFill = q('.ar-seek-fill');
    seekWidthShown = '';
    if (isPodcast) attachSeekHandlers(q('.ar-seek-track'));
    const extras = q('.ar-np-extras');
    const addExtra = (title, onClick) => {
      const b = el('<button class="ar-skip-btn"></button>');
      b.title = title;
      b.onclick = onClick;
      extras.appendChild(b);
      return b;
    };
    speedBtn = isPodcast ? addExtra('Playback speed', cycleSpeed) : null;

    (playerEl.parentNode || document.body).appendChild(npEl); // inside the app root, so theme colours apply
    if (!np.artwork && !cached) noArt(); // needs the image to be in the page already
    setupMarquee(q('.ar-title-marquee-track'), q('.ar-np-title'), fixMojibake(np.title));
    updateStationStatusLine();
    updateSpeedLabel();
    updatePlayerProgress();
  }

  // Centre of the cover in the bar: the view grows out of it and shrinks back into it.
  function miniCoverOrigin() {
    const cover = playerEl.querySelector('.ar-art');
    if (!cover) return '50% 100%';
    const r = cover.getBoundingClientRect();
    return (r.left + r.width / 2) + 'px ' + (r.top + r.height / 2) + 'px';
  }

  function openNowPlaying() {
    if (npOpen || !state.nowPlaying) return;
    const origin = miniCoverOrigin();
    npOpen = true;
    try { history.pushState({ aerialNowPlaying: true }, ''); } catch (e) { /* Back just won't close it */ }
    document.body.style.overflow = 'hidden'; // the page behind must not scroll
    renderPlayerShell(); // builds the view
    npEl.style.transformOrigin = origin;
    npEl.classList.add('ar-np-opening');
  }

  // viaBack: the browser's Back already removed our history entry.
  function closeNowPlaying(viaBack) {
    if (!npOpen) return;
    npOpen = false;
    document.body.style.overflow = '';
    const leaving = npEl;
    npEl = null;
    renderPlayerShell(); // the bar gets the live controls back
    if (leaving) {
      leaving.style.transformOrigin = miniCoverOrigin();
      leaving.classList.remove('ar-np-opening');
      leaving.classList.add('ar-np-closing');
      setTimeout(() => leaving.remove(), 180);
    }
    if (!viaBack) {
      try { if (history.state && history.state.aerialNowPlaying) history.back(); } catch (e) { /* ignore */ }
    }
  }

  window.addEventListener('popstate', () => closeNowPlaying(true)); // Back button / back gesture
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && npOpen) closeNowPlaying(); });

  function updatePlayPauseIcon() {
    if (elPlayPause) setPlayIcon(elPlayPause, !audio.paused);
  }

  let seekWidthShown = '';
  function setSeekWidth(ratio) {
    const width = (Math.min(1, Math.max(0, ratio)) * 100).toFixed(2) + '%';
    if (width === seekWidthShown) return;
    seekWidthShown = width;
    elSeekFill.style.width = width;
  }

  // Fires about four times a second during playback, so it only writes what actually changed, and
  // nothing at all while the page is hidden (screen off, other tab); it is redrawn on return.
  function updatePlayerProgress() {
    if (!elSeekFill || document.hidden) return;
    const dur = audio.duration;
    const cur = audio.currentTime;
    if (isFinite(dur) && dur > 0) {
      setSeekWidth(cur / dur);
      setText(elDuration, formatTime(dur));
    }
    setText(elElapsed, formatTime(cur));
  }

  const ICON_RADIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 16.1C3.7 14.9 3 13.5 3 12c0-1.5.7-2.9 1.9-4.1"></path><path d="M7.8 13.2a2.8 2.8 0 0 1 0-2.4"></path><circle cx="12" cy="12" r="1.5"></circle><path d="M16.2 8.1c1.2 1.2 1.9 2.6 1.9 3.9s-.7 2.7-1.9 3.9"></path><path d="M19.1 5.2C21 7.1 22 9.5 22 12s-1 4.9-2.9 6.8"></path></svg>';
  // Tab icons: headphones with a G (Podcasts) and a G sending out waves (Radio), matching the Groovy icons
  const ICON_TAB_PODCASTS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13v-1a8 8 0 0 1 16 0v1"></path><rect x="1.6" y="13" width="4.2" height="8" rx="1.8"></rect><rect x="18.2" y="13" width="4.2" height="8" rx="1.8"></rect><path d="M14.09 13.72A3.4 3.4 0 1 0 15.40 16.40H12.40"></path></svg>';
  const ICON_TAB_RADIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.6 9.7A6.2 6.2 0 1 0 16.5 14.3H11.4"></path><path d="M15.6 5.4a4.2 4.2 0 0 1 3 3"></path><path d="M16.4 1.9a7.6 7.6 0 0 1 5.7 5.7"></path></svg>';
  const ICON_SETTINGS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>';
  const ICON_VIEW_LIST = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"></line><line x1="4" y1="12" x2="20" y2="12"></line><line x1="4" y1="18" x2="20" y2="18"></line></svg>';
  const ICON_VIEW_SMALL_GRID = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="4" height="4"></rect><rect x="10" y="3" width="4" height="4"></rect><rect x="17" y="3" width="4" height="4"></rect><rect x="3" y="10" width="4" height="4"></rect><rect x="10" y="10" width="4" height="4"></rect><rect x="17" y="10" width="4" height="4"></rect><rect x="3" y="17" width="4" height="4"></rect><rect x="10" y="17" width="4" height="4"></rect><rect x="17" y="17" width="4" height="4"></rect></svg>';
  const ICON_VIEW_GRID4 = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="2" y="9" width="4" height="6" rx="1"></rect><rect x="7.5" y="9" width="4" height="6" rx="1"></rect><rect x="13" y="9" width="4" height="6" rx="1"></rect><rect x="18.5" y="9" width="4" height="6" rx="1"></rect></svg>';
  const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"></path></svg>';
  const ICON_CHEVRON_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>';
  const ICON_NEXT = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5v14l10-7z"></path><rect x="17" y="5" width="2.5" height="14" rx="1"></rect></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"></rect><rect x="14" y="5" width="4" height="14" rx="1"></rect></svg>';

  function renderTabs() {
    const tabsEl = document.getElementById('ar-tabs');
    tabsEl.innerHTML = '';
    const anyNewPodcasts = state.feeds.some((f) => f.hasNew);
    [['podcasts', ICON_TAB_PODCASTS, anyNewPodcasts], ['radios', ICON_TAB_RADIO, false], ['settings', ICON_SETTINGS, false]].forEach(([key, icon, showBadge]) => {
      const tab = el(`<div class="ar-tab${state.tab === key ? ' active' : ''}">${icon}${showBadge ? '<span class="ar-new-badge"></span>' : ''}</div>`);
      tab.onclick = () => { state.tab = key; state.openFeedId = null; renderTabs(); render(); };
      tabsEl.appendChild(tab);
    });
  }

  const openSettingsGroups = new Set(); // this session only
  function buildSettingsGroup(title) {
    const open = openSettingsGroups.has(title);
    const header = el(`
      <div class="ar-settings-group-header">
        <span>${title}</span>
        <span class="ar-group-arrow">${open ? '▾' : '▸'}</span>
      </div>`);
    const body = document.createElement('div');
    body.style.display = open ? 'block' : 'none';
    header.onclick = () => {
      const opening = body.style.display === 'none';
      body.style.display = opening ? 'block' : 'none';
      header.querySelector('.ar-group-arrow').textContent = opening ? '▾' : '▸';
      if (opening) openSettingsGroups.add(title); else openSettingsGroups.delete(title);
    };
    return { header, body };
  }

  // Click `button` to choose a file, then hand it to `handler` (which also resets the input so the same file can be re-picked).
  function bindFilePicker(button, input, handler) {
    button.onclick = () => input.click();
    input.onchange = () => {
      const file = input.files[0];
      if (file) handler(file, input);
      else input.value = '';
    };
  }

  // Shared by the podcast and station searches in Settings.
  function bindSearch(section, inputSel, buttonSel, searchState, searchFn) {
    const input = section.querySelector(inputSel);
    const run = () => {
      const q = input.value.trim();
      if (!q) return;
      searchState.query = q;
      searchState.loading = true;
      render();
      searchFn(q).then((results) => {
        searchState.loading = false;
        searchState.results = results;
        render();
      }).catch((e) => {
        searchState.loading = false;
        render();
        alert('Search failed: ' + e.message);
      });
    };
    section.querySelector(buttonSel).onclick = run;
    input.onkeydown = (e) => { if (e.key === 'Enter') run(); };
  }

  function renderSettings() {
    if (state.podcastSearch.loading || state.podcastSearch.results) {
      renderPodcastSearchPanel();
      return;
    }
    if (state.radioSearch.loading || state.radioSearch.results) {
      renderStationSearchPanel();
      return;
    }

    const podcastsGroup = buildSettingsGroup('Podcasts');
    listEl.appendChild(podcastsGroup.header);
    listEl.appendChild(podcastsGroup.body);

    const searchSection = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Search podcasts</div>
        <div class="ar-add-row">
          <input id="ar-podcast-search" placeholder="Search podcasts" value="${esc(state.podcastSearch.query)}">
          <button class="ar-btn" id="ar-podcast-search-btn">Search</button>
        </div>
      </div>`);
    podcastsGroup.body.appendChild(searchSection);
    bindSearch(searchSection, '#ar-podcast-search', '#ar-podcast-search-btn', state.podcastSearch, searchPodcastsItunes);

    const section1 = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Add podcast by URL</div>
        <div class="ar-add-row">
          <input id="ar-feed-input" placeholder="Paste RSS feed URL">
          <button class="ar-btn" id="ar-add-feed">Add</button>
        </div>
      </div>`);
    podcastsGroup.body.appendChild(section1);
    section1.querySelector('#ar-add-feed').onclick = () => {
      const input = section1.querySelector('#ar-feed-input');
      const url = input.value.trim();
      if (!url) return;
      addFeed(url).catch((e) => alert('Failed to load feed: ' + e.message));
      input.value = '';
    };

    const section2 = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Import / Export OPML</div>
        <button class="ar-btn" id="ar-import-opml" style="width:100%;margin-bottom:8px;">Import OPML</button>
        <button class="ar-btn" id="ar-export-opml" style="width:100%;">Export OPML</button>
        <input type="file" id="ar-opml-file" accept=".opml,.xml,text/xml" style="display:none;">
      </div>`);
    podcastsGroup.body.appendChild(section2);
    section2.querySelector('#ar-export-opml').onclick = () => exportAllOpml();
    bindFilePicker(section2.querySelector('#ar-import-opml'), section2.querySelector('#ar-opml-file'), (file, input) => {
      importOpml(file).catch((e) => alert('Import failed: ' + e.message));
      input.value = '';
    });

    const radioGroup = buildSettingsGroup('Radio');
    listEl.appendChild(radioGroup.header);
    listEl.appendChild(radioGroup.body);

    const stationSearchSection = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Search radio stations</div>
        <div class="ar-add-row">
          <input id="ar-radio-search" placeholder="Search stations" value="${esc(state.radioSearch.query)}">
          <button class="ar-btn" id="ar-radio-search-btn">Search</button>
        </div>
      </div>`);
    radioGroup.body.appendChild(stationSearchSection);
    bindSearch(stationSearchSection, '#ar-radio-search', '#ar-radio-search-btn', state.radioSearch, searchStations);

    const section3 = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Add radio station by URL</div>
        <div class="ar-add-row" style="flex-direction:column;">
          <input id="ar-radio-name" placeholder="Station name">
          <input id="ar-radio-url" placeholder="Stream URL">
          <input id="ar-radio-art" placeholder="Image URL (optional)">
          <button class="ar-btn" id="ar-add-radio">Add</button>
        </div>
      </div>`);
    radioGroup.body.appendChild(section3);
    section3.querySelector('#ar-add-radio').onclick = () => {
      const nameInput = section3.querySelector('#ar-radio-name');
      const urlInput = section3.querySelector('#ar-radio-url');
      const artInput = section3.querySelector('#ar-radio-art');
      const name = nameInput.value.trim();
      const url = urlInput.value.trim();
      if (!name || !url) return;
      addRadio(name, url, artInput.value.trim() || null);
      nameInput.value = '';
      urlInput.value = '';
      artInput.value = '';
    };

    renderConnectionSettings();

    const generalGroup = buildSettingsGroup('General');
    listEl.appendChild(generalGroup.header);
    listEl.appendChild(generalGroup.body);

    const section4 = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Backup</div>
        <button class="ar-btn" id="ar-export-backup" style="width:100%;margin-bottom:8px;">Export Backup</button>
        <button class="ar-btn" id="ar-import-backup" style="width:100%;">Restore Backup</button>
        <input type="file" id="ar-backup-file" accept=".json,application/json" style="display:none;">
      </div>`);
    generalGroup.body.appendChild(section4);
    section4.querySelector('#ar-export-backup').onclick = () => exportBackup();
    bindFilePicker(section4.querySelector('#ar-import-backup'), section4.querySelector('#ar-backup-file'), (file, input) => {
      if (confirm('This replaces your current library, stations, and progress with the backup. Continue?')) {
        importBackup(file).then(() => alert('Backup restored.')).catch((e) => alert('Restore failed: ' + e.message));
      }
      input.value = '';
    });

    const liteSection = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Display</div>
        <div class="ar-theme-toggle">
          <button class="ar-theme-btn" data-lite="0">Full</button>
          <button class="ar-theme-btn" data-lite="1">Light</button>
        </div>
        <div class="ar-lite-note">Light is for slow devices: no animations, scrolling titles, colour gradients or shadows; feeds are checked one at a time and only the start of each episode's show notes is kept. Set on each device separately.</div>
      </div>`);
    generalGroup.body.appendChild(liteSection);
    liteSection.querySelectorAll('.ar-theme-btn').forEach((btn) => {
      if ((btn.dataset.lite === '1') === state.lite) btn.classList.add('active');
      btn.onclick = () => {
        state.lite = btn.dataset.lite === '1';
        storeSet('aerial_lite', state.lite);
        if (state.lite) state.feeds.forEach((f) => trimNotes(f.episodes));
        applyTheme();
        if (state.nowPlaying) { if (state.lite) setAccent('#3a6df0'); renderPlayerShell(); refineNowPlayingVisuals(state.nowPlaying); }
        render();
      };
    });
  }

  // Settings > Connection: is the helper there, the optional proxy, and the old copy in Tampermonkey.
  function renderConnectionSettings() {
    const group = buildSettingsGroup('Connection');
    listEl.appendChild(group.header);
    listEl.appendChild(group.body);
    const status = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Helper (“Groovy” in Tampermonkey)</div>
        <div class="ar-lite-note ar-helper-status"></div>
      </div>`);
    status.querySelector('.ar-helper-status').innerHTML = helper.version
      ? 'Connected (version ' + esc(helper.version) + '). Feeds, covers and station info load through it.'
      : 'Not found. Feeds and covers from servers that do not let web pages read them will not load, unless a proxy is set below. <a href="../aerial.user.js" target="_blank" rel="noopener" style="color:var(--ar-brand);">Install the helper</a> in Tampermonkey (or Violentmonkey).';
    group.body.appendChild(status);

    const proxy = el(`
      <div class="ar-settings-section">
        <div class="ar-settings-label">Proxy (optional, for browsers without the helper)</div>
        <div class="ar-add-row">
          <input id="ar-proxy-input" placeholder="https://your-proxy.workers.dev/?url=" spellcheck="false">
          <button class="ar-btn" id="ar-proxy-save">Save</button>
        </div>
        <div class="ar-lite-note">The address of your own proxy; Groovy adds the requested address to its end. Steps: <a href="proxy.html" target="_blank" rel="noopener" style="color:var(--ar-brand);">setting up a free proxy</a>.</div>
      </div>`);
    const input = proxy.querySelector('#ar-proxy-input');
    input.value = state.proxy;
    proxy.querySelector('#ar-proxy-save').onclick = () => {
      state.proxy = input.value.trim();
      storeSet('aerial_proxy', state.proxy);
      directRefused.clear();
      proxy.querySelector('#ar-proxy-save').textContent = 'Saved \u2713';
    };
    group.body.appendChild(proxy);

    if (helper.version) {
      const old = el(`
        <div class="ar-settings-section">
          <div class="ar-settings-label">Old copy in Tampermonkey</div>
          <div class="ar-lite-note ar-old-copy">Checking\u2026</div>
        </div>`);
      group.body.appendChild(old);
      const line = old.querySelector('.ar-old-copy');
      helperCall('old-keys', {}, 20000).then((r) => {
        const keys = (r.keys || []).filter((k) => /^aerial_/.test(k));
        if (!keys.length) { line.textContent = 'None left.'; return; }
        line.textContent = 'The library saved by the old Aerial script (' + keys.length + ' items, about ' + Math.max(1, Math.round((r.size || 0) / 1e6)) + ' MB) is still in Tampermonkey. Aerial no longer uses it; deleting it frees memory for the add-on. ';
        const del = el('<button class="ar-btn">Delete old copy</button>');
        del.onclick = () => {
          if (!confirm('Delete the old Aerial data from Tampermonkey? This page keeps its own copy.')) return;
          helperCall('old-delete', {}, 30000).then(() => { line.textContent = 'Deleted.'; }).catch(() => { line.textContent = 'Could not delete it.'; });
        };
        line.appendChild(del);
      }).catch(() => { line.textContent = 'Could not ask the helper.'; });
    }
  }

  // Back button + "Searching…" / "No results." handling shared by both search panels.
  // Returns the results container, or null while still loading.
  function beginSearchPanel(searchState) {
    const backBtn = el('<button class="ar-btn" style="margin:0 12px 10px;">\u2190 Back to Settings</button>');
    backBtn.onclick = () => { searchState.results = null; render(); };
    listEl.appendChild(backBtn);
    if (searchState.loading) {
      listEl.appendChild(el('<div style="padding:0 12px;color:var(--ar-text-muted);font-size:13px;">Searching\u2026</div>'));
      return null;
    }
    const resultsWrap = el('<div class="ar-list"></div>');
    if (!searchState.results.length) resultsWrap.appendChild(el('<div style="color:var(--ar-text-muted);font-size:13px;">No results.</div>'));
    return resultsWrap;
  }

  function renderPodcastSearchPanel() {
    const resultsWrap = beginSearchPanel(state.podcastSearch);
    if (!resultsWrap) return;
    state.podcastSearch.results.forEach((r) => {
      const already = state.feeds.some((f) => f.url === r.feedUrl);
      const wrap = el(`
        <div class="ar-episode-wrap">
          <div class="ar-episode">
            <img class="ar-search-art" src="${esc(r.artwork || '')}" loading="lazy" decoding="async">
            <div class="ar-ep-meta">
              <span class="ar-ep-title" dir="auto">${esc(r.title)}</span>
              <span class="ar-ep-date" dir="auto">${esc(r.artist)}</span>
            </div>
            <button class="ar-sort-btn ar-search-desc-toggle" title="Description">\u25BE</button>
            <button class="ar-btn">${already ? 'Added' : 'Add'}</button>
          </div>
          <div class="ar-search-desc" style="display:none;"></div>
        </div>`);
      const row = wrap.querySelector('.ar-episode');
      hideBrokenImage(row.querySelector('.ar-search-art'), r.artwork);
      const descToggle = row.querySelector('.ar-search-desc-toggle');
      const descPanel = wrap.querySelector('.ar-search-desc');
      descToggle.onclick = () => {
        const opening = descPanel.style.display === 'none';
        descPanel.style.display = opening ? 'block' : 'none';
        descToggle.textContent = opening ? '\u25B4' : '\u25BE';
        if (!opening) return;
        if (r.description !== undefined) {
          descPanel.textContent = r.description || 'No description available.';
          return;
        }
        descPanel.textContent = 'Loading\u2026';
        fetchFeedDescription(r.feedUrl).then((desc) => {
          r.description = desc;
          if (descPanel.style.display !== 'none') descPanel.textContent = desc || 'No description available.';
        }).catch(() => {
          r.description = '';
          if (descPanel.style.display !== 'none') descPanel.textContent = 'Could not load description.';
        });
      };
      const btn = row.querySelector('.ar-btn');
      if (already) {
        btn.disabled = true;
      } else {
        btn.onclick = () => {
          btn.disabled = true;
          btn.textContent = 'Adding\u2026';
          addFeed(r.feedUrl).catch((e) => {
            btn.disabled = false;
            btn.textContent = 'Add';
            alert('Failed to add: ' + e.message);
          });
        };
      }
      resultsWrap.appendChild(wrap);
    });
    listEl.appendChild(resultsWrap);
  }

  function renderStationSearchPanel() {
    const resultsWrap = beginSearchPanel(state.radioSearch);
    if (!resultsWrap) return;
    state.radioSearch.results.forEach((s) => {
      const already = state.radios.some((r) => r.url === s.url);
      const row = el(`
        <div class="ar-episode">
          <img class="ar-search-art" src="${esc(s.favicon || '')}" loading="lazy" decoding="async">
          <div class="ar-ep-meta">
            <span class="ar-ep-title" dir="auto">${esc(s.name)}</span>
          </div>
          <button class="ar-btn">${already ? 'Added' : 'Add'}</button>
        </div>`);
      const img = row.querySelector('.ar-search-art');
      applyStationArt(img, s.favicon);
      const btn = row.querySelector('button');
      if (already) btn.disabled = true;
      else btn.onclick = () => { addRadio(s.name, s.url, s.favicon, s.altUrl); };
      resultsWrap.appendChild(row);
    });
    listEl.appendChild(resultsWrap);
  }

  /* ---------- boot ---------- */
  // Dark or light, following the device's own setting (changes while the app is open are picked up too).
  const lightQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function applyTheme() {
    const root = document.getElementById('aerial-app');
    if (!root) return;
    const light = !!(lightQuery && lightQuery.matches);
    root.classList.toggle('ar-theme-light', light);
    root.classList.toggle('ar-lite', state.lite);
    const bg = light ? '#f5f5f7' : '#0b0b0d';
    document.documentElement.style.background = bg;
    document.body.style.background = bg;
  }
  if (lightQuery) {
    try { lightQuery.addEventListener('change', applyTheme); }
    catch (e) { try { lightQuery.addListener(applyTheme); } catch (e2) { /* very old browsers: no live switching */ } }
  }

  // The app icon as a PNG data URL (PNG favicons work everywhere; SVG ones are ignored by some mobile browsers).
  function drawAppIcon(size) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const g = canvas.getContext('2d');
    g.scale(size / 24, size / 24);
    const box = (x, y, w, h, r) => { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h); };
    g.fillStyle = '#3a6df0';
    box(0, 0, 24, 24, 5);
    g.fill();
    g.strokeStyle = '#fff';
    g.lineWidth = 2;
    g.lineCap = g.lineJoin = 'round';
    g.stroke(new Path2D('M4 14v-2a8 8 0 0 1 16 0v2'));
    box(2, 14, 5, 7, 2); g.stroke();
    box(17, 14, 5, 7, 2); g.stroke();
    return canvas.toDataURL('image/png');
  }

  function ensurePageChrome() {
    document.title = 'Groovy';
    // If the page already declares an icon, leave it alone: replacing it is what made the tab icon vanish
    // after clearing browser data (the browser could no longer fall back to a cached copy of the original).
    if (document.querySelector('link[rel~="icon"][href]')) return;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
      + '<rect width="24" height="24" rx="5" fill="#3a6df0"/>'
      + '<g fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M4 14v-2a8 8 0 0 1 16 0v2"></path>'
      + '<rect x="2" y="14" width="5" height="7" rx="2"></rect>'
      + '<rect x="17" y="14" width="5" height="7" rx="2"></rect>'
      + '</g></svg>';
    let png = null;
    try { png = drawAppIcon(64); } catch (e) { /* no canvas: fall back to the SVG icon */ }
    const addLink = (rel, href, type) => {
      const link = document.createElement('link');
      link.rel = rel;
      if (type) link.type = type;
      link.href = href;
      document.head.appendChild(link);
    };
    if (png) {
      addLink('icon', png, 'image/png');
      try { addLink('apple-touch-icon', drawAppIcon(180)); } catch (e) { /* optional */ }
    } else {
      addLink('icon', 'data:image/svg+xml,' + encodeURIComponent(svg), 'image/svg+xml');
    }
  }

  // A note in the middle of the screen while the library is handed over on first start.
  function startupNote(text) {
    let n = document.getElementById('ar-startup-note');
    if (!text) { if (n) n.remove(); return; }
    if (!n) {
      n = document.createElement('div');
      n.id = 'ar-startup-note';
      n.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;font:15px/1.5 system-ui,sans-serif;color:#e8e8ea;background:#0b0b0d;z-index:2147483647;';
      document.documentElement.appendChild(n);
    }
    n.textContent = text;
  }

  // First start of the page: the library saved by the Aerial userscript (up to 0.64) is in Tampermonkey's
  // storage, which only the helper can read. It is copied over value by value, unchanged. The copy in
  // Tampermonkey stays until it is deleted in Settings.
  async function takeOverFromUserscript() {
    const [shows, done] = await Promise.all([kvGet('aerial_shows').catch(() => null), kvGet('aerial_handover').catch(() => null)]);
    if (shows != null || done != null) return; // this page already has a library (or was handed one)
    if (!(await helperReady)) return;
    let keys = [];
    try { keys = ((await helperCall('old-keys', {}, 20000)).keys || []).filter((k) => /^aerial_/.test(k)); } catch (e) { return; }
    if (!keys.length) return;
    for (let i = 0; i < keys.length; i++) {
      startupNote('Moving your library from Tampermonkey\u2026 ' + (i + 1) + ' / ' + keys.length);
      try {
        const r = await helperCall('old-get', { key: keys[i] }, 60000);
        if (typeof r.body === 'string') await kvSet(keys[i], r.body);
      } catch (e) { /* one value failed: the rest still comes over */ }
    }
    await kvSet('aerial_handover', JSON.stringify(Date.now()));
    startupNote('');
  }

  // Asks the browser not to clear Aerial's storage on its own when space runs low (once there is a library).
  function keepStorage() {
    try {
      if (navigator.storage && navigator.storage.persisted) navigator.storage.persisted().then((p) => p || navigator.storage.persist()).catch(() => {});
    } catch (e) { /* ignore */ }
  }

  // Offline start and updates: the service worker keeps the page; when a new version has been downloaded
  // in the background it says so, and Reload switches to it.
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'updated') showUpdateNote(); });
  }
  let updateWaiting = false; // the note arrived before the app was on screen
  function showUpdateNote() {
    const root = document.getElementById('aerial-app');
    if (!root) { updateWaiting = true; return; }
    updateWaiting = false;
    if (document.getElementById('ar-update')) return;
    const note = el('<div id="ar-update" class="ar-update">Groovy was updated <button class="ar-btn">Reload</button></div>');
    note.querySelector('button').onclick = () => { saveProgressNow(true); flushWrites(true).then(() => location.reload()); };
    root.appendChild(note);
  }

  // The old Aerial userscript (0.64 and earlier) also runs on this page until it is updated to the helper;
  // it replaces the whole page with its own app. Then say what to do.
  function watchForOldUserscript() {
    new MutationObserver(() => {
      if (document.getElementById('ar-old-script')) return;
      const mine = document.querySelector('#aerial-app[data-page]');
      if (mine && document.body.contains(mine)) return;
      const bar = document.createElement('div');
      bar.id = 'ar-old-script';
      bar.style.cssText = 'position:fixed;left:8px;right:8px;top:8px;padding:12px 14px;border-radius:12px;background:#3a6df0;color:#fff;font:14px/1.45 system-ui,sans-serif;z-index:2147483647;';
      bar.innerHTML = 'Tampermonkey still has the old Aerial script, which replaced this page. Update it to the new small helper: <a style="color:#fff;font-weight:600" href="../aerial.user.js">install the update</a>, then reload this page.';
      document.documentElement.appendChild(bar);
    }).observe(document.body, { childList: true });
  }

  async function init() {
    ensurePageChrome();
    registerServiceWorker();
    await takeOverFromUserscript();
    // Start every storage read at once (each is its own storage request).
    const dataRead = Promise.all([
      loadFeeds(),
      storeGet('aerial_radios', []),
      storeGet('aerial_played', {}),
      storeGet('aerial_progress', {}),
      storeGet('aerial_library_view', 'small-grid'),
      storeGet('aerial_radio_view', 'list'),
      storeGet('aerial_now_playing', null),
      storeGet('aerial_library_sort', 'manual'),
      storeGet('aerial_lite', false),
      storeGet('aerial_proxy', ''),
    ]);
    injectStyles();
    const root = document.createElement('div');
    root.id = 'aerial-app';
    root.dataset.page = AERIAL_VERSION; // lets this page notice when the old userscript replaces it
    root.innerHTML = `
      <div class="ar-tabs" id="ar-tabs"></div>
      <div id="ar-list"></div>
      <div id="ar-player"></div>
    `;
    document.body.innerHTML = '';
    document.body.appendChild(root);
    watchForOldUserscript();
    if (updateWaiting) showUpdateNote();
    listEl = document.getElementById('ar-list');
    playerEl = document.getElementById('ar-player');
    applyTheme();
    let [feeds, radios, played, progress, libraryView, radioView, nowPlaying, librarySort, lite, proxy] = await dataRead;
    state.proxy = proxy || '';
    state.lite = !!lite;
    applyTheme();
    state.librarySort = SORT_OPTIONS.some((o) => o.id === librarySort) ? librarySort : 'manual';
    // Local audiobooks/music (0.56-0.59) are gone: forget the file that was playing.
    if (nowPlaying && nowPlaying.kind === 'local') { nowPlaying = null; storeDelete('aerial_now_playing'); }
    removeOldData(played, progress);
    state.feeds = Array.isArray(feeds) ? feeds : [];
    ensureFeedIds();
    if (state.lite) state.feeds.forEach((f) => trimNotes(f.episodes));
    state.radios = Array.isArray(radios) ? radios : [];
    // repair names saved earlier with garbled (misread UTF-8) text
    let namesFixed = false;
    state.radios.forEach((r) => { const fixed = fixMojibake(r.name); if (fixed !== r.name) { r.name = fixed; namesFixed = true; } });
    if (namesFixed) saveRadios();
    state.played = played || {};
    state.progress = progress || {};
    takeOverPositionNote();
    // "Big covers" was removed in 1.1: those layouts become small covers.
    const fixView = (v, key) => { if (v !== 'big-grid') return v; storeSet(key, 'small-grid'); return 'small-grid'; };
    state.libraryView = fixView(libraryView, 'aerial_library_view');
    state.radioView = fixView(radioView, 'aerial_radio_view');

    // Restore the last player state, paused (avoids autoplay blocks). preload='metadata' fetches only the
    // duration; the loadedmetadata handler then seeks to the saved position so the seek bar is right immediately.
    if (nowPlaying && nowPlaying.url) {
      nowPlaying.title = fixMojibake(nowPlaying.title); // a title saved before the repair existed may still be garbled
      state.nowPlaying = nowPlaying;
      audio.preload = 'metadata';
      const restoredShow = nowPlaying.kind === 'podcast' ? state.feeds.find((f) => f.id === nowPlaying.feedId) : null;
      setNoReferrer(!!(restoredShow && restoredShow.noReferrer));
      if (restoredShow && restoredShow.directFile) setAudioToDirectFile(nowPlaying.url, false);
      else audio.src = nowPlaying.url;
      updateMediaSessionMetadata(nowPlaying);
      refineNowPlayingVisuals(nowPlaying);
    }

    renderTabs();
    render();
    renderPlayerShell();
    if (needsFeedMigration) await migrateFeedStorage(); // before the refresh, so nothing else is saving meanwhile
    if (state.feeds.length || state.radios.length) keepStorage();
    // The library is on screen from saved data; checking the feeds waits a moment so opening stays smooth.
    setTimeout(() => {
      refreshAllFeeds().catch(showFatalError).then(() => cacheAllFeedArtwork()).catch(() => {});
      cacheAllStationArtwork().catch(() => {});
    }, 1500);
  }

  // Storage left by features that no longer exist: the audio effects (up to 0.54) and the local
  // audiobooks/music tabs (0.56-0.59: album lists, covers, layouts, positions, and the copies and folder
  // permissions kept in this page's IndexedDB). Nothing here touches podcasts or stations.
  function removeOldData(played, progress) {
    storeDelete('aerial_fx');
    const dropLocal = (map, key) => {
      if (!map) return;
      const keys = Object.keys(map).filter((k) => k.startsWith('local:'));
      if (!keys.length) return;
      keys.forEach((k) => delete map[k]);
      storeSet(key, map);
    };
    dropLocal(played, 'aerial_played');
    dropLocal(progress, 'aerial_progress');
    // also the saved data of features removed in 1.1: queue, recent stations, theme choice
    const dropKeys = (keys) => (keys || []).forEach((k) => { if (/^aerial_(local|lcover_|queue$|recent_stations$|theme$)/.test(k)) storeDelete(k); });
    kvKeys().then(dropKeys).catch(() => {});
    try {
      if (window.indexedDB && indexedDB.databases) {
        indexedDB.databases().then((dbs) => {
          if (dbs.some((d) => d.name === 'aerial-local')) indexedDB.deleteDatabase('aerial-local');
        }).catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  function showFatalError(err) {
    try {
      const msg = (err && err.stack) ? err.stack : String(err);
      const banner = document.createElement('div');
      banner.style.cssText = 'background:#3a0d0d;color:#fff;padding:14px;font-family:monospace;font-size:11px;white-space:pre-wrap;word-break:break-word;position:relative;z-index:999;';
      banner.textContent = 'Groovy hit an error:\n' + msg;
      document.body.insertBefore(banner, document.body.firstChild);
    } catch (e) { /* nothing more we can do */ }
  }

  window.addEventListener('error', (e) => showFatalError(e.error || e.message));
  window.addEventListener('unhandledrejection', (e) => showFatalError(e.reason));

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { init().catch(showFatalError); });
  } else {
    init().catch(showFatalError);
  }
})();
