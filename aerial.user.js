// ==UserScript==
// @name         Aerial
// @namespace    aerial-app
// @version      1.1.0
// @description  Helper for the Aerial web page: loads podcast feeds, covers and radio info that servers do not let web pages read, and hands the library of the old Aerial userscript over to the page.
// @match        https://desafimager.github.io/desafimager/aerial/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @connect      *
// @run-at       document-start
// @updateURL    https://desafimager.github.io/desafimager/aerial.user.js
// @downloadURL  https://desafimager.github.io/desafimager/aerial.user.js
// ==/UserScript==

/* Aerial itself is now a web page (https://desafimager.github.io/desafimager/aerial/). This helper only
   does what the page cannot:
   - requests to servers that refuse web pages (CORS): feeds, covers, iTunes / Radio-Browser search,
     radio "now playing" info, "Check this episode";
   - reading the library the old Aerial userscript (up to 0.64) saved in Tampermonkey, so the page can
     take it over on its first start, and deleting that old copy when asked from the page's Settings.
   It keeps the same name and namespace as the old script, so installing it replaces the old app in place
   and its saved data stays readable. The page and the helper talk through window.postMessage. */
(function () {
  'use strict';
  const VERSION = '1.1.0';
  const ORIGIN = location.origin;
  const isOld = (k) => /^aerial_/.test(k);
  const later = (v) => (v && typeof v.then === 'function' ? v : Promise.resolve(v)); // GM_* may be sync or async

  // Replies carry their details as JSON text and the content (text, Blob or ArrayBuffer) separately.
  function reply(obj, body) {
    window.postMessage({ aerialHelper: 'out', json: JSON.stringify(obj), body: body === undefined ? null : body }, ORIGIN);
  }

  function request(msg) {
    const rt = msg.responseType === 'blob' || msg.responseType === 'arraybuffer' ? msg.responseType : undefined;
    let done = false, req = null;
    const finish = (result, body, error) => {
      if (done) return;
      done = true;
      if (error) reply({ id: msg.id, error });
      else reply({ id: msg.id, result }, body);
    };
    const details = {
      method: 'GET',
      url: msg.url,
      headers: msg.headers || {},
      timeout: msg.timeout || 45000,
      onload: (res) => finish({ status: res.status, finalUrl: res.finalUrl || msg.url, responseHeaders: res.responseHeaders || '' }, rt ? res.response : res.responseText),
      onerror: () => finish(null, null, 'network error'),
      ontimeout: () => finish(null, null, 'timed out'),
      onabort: () => finish(null, null, 'stopped'),
    };
    if (rt) details.responseType = rt;
    if (msg.probe) {
      // "Check this episode": a server that ignores the requested range would send the whole (often
      // 100 MB+) file, so stop as soon as the headers say so.
      // A live radio stream has no length at all and never ends: stop on those too.
      details.onreadystatechange = (res) => {
        const len = (/^content-length:\s*(\d+)/im.exec(res.responseHeaders || '') || [])[1];
        if (res.readyState >= 2 && res.status === 200 && (len === undefined || +len > 2e6) && !/^content-type:.*(mpegurl|xml|json|html|text)/im.test(res.responseHeaders || '')) {
          finish({ status: 200, finalUrl: res.finalUrl || msg.url, responseHeaders: res.responseHeaders || '', wholeFile: true }, null);
          try { req && req.abort(); } catch (e) { /* ignore */ }
        }
      };
    }
    try { req = GM_xmlhttpRequest(details); } catch (e) { finish(null, null, String((e && e.message) || e)); }
  }

  async function oldKeys(msg) {
    const keys = ((await later(GM_listValues())) || []).filter(isOld);
    let size = 0;
    for (const k of keys) {
      const v = await later(GM_getValue(k));
      if (typeof v === 'string') size += v.length;
    }
    reply({ id: msg.id, result: { keys, size } });
  }

  async function oldGet(msg) {
    if (!isOld(msg.key)) { reply({ id: msg.id, error: 'not an Aerial value' }); return; }
    const v = await later(GM_getValue(msg.key));
    reply({ id: msg.id, result: {} }, typeof v === 'string' ? v : (v === undefined ? null : JSON.stringify(v)));
  }

  async function oldDelete(msg) {
    const keys = ((await later(GM_listValues())) || []).filter(isOld);
    for (const k of keys) await later(GM_deleteValue(k));
    reply({ id: msg.id, result: { deleted: keys.length } });
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.origin !== ORIGIN || !d || d.aerialHelper !== 'in' || typeof d.json !== 'string') return;
    let msg;
    try { msg = JSON.parse(d.json); } catch (x) { return; }
    const run = { hello: () => reply({ type: 'hello', version: VERSION }), request, 'old-keys': oldKeys, 'old-get': oldGet, 'old-delete': oldDelete }[msg.type];
    if (!run) return;
    Promise.resolve().then(() => run(msg)).catch((err) => reply({ id: msg.id, error: String((err && err.message) || err) }));
  });

  reply({ type: 'hello', version: VERSION }); // in case the page is already listening; it also asks
})();
