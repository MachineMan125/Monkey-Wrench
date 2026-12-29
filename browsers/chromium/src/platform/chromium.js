/*
 * Monkey Wrench — Chromium platform layer (Chrome, Brave, Edge, Thorium, Vivaldi, Opera).
 * Loaded after background.js in the service worker (shares its scope).
 *
 * Differences from Firefox, and how they're handled:
 *  - The background is a service worker: no DOM, no XMLHttpRequest, no blob: URLs.
 *    GM_xmlhttpRequest uses fetch(); the clipboard and large downloads go through an
 *    offscreen document (small downloads use data: URLs).
 *  - No blocking webRequest. Headers fetch() can't set (Referer, Cookie, User-Agent,
 *    Origin...) are applied with short-lived declarativeNetRequest session rules, and
 *    .user.js links are redirected to the install page with a dynamic rule.
 */
/* global B, INSTALL_PAGE, FILE_PAGES, FORBIDDEN_HEADER, b64FromBuffer, decodeBody, errMsg */
'use strict';

const INSTALL_RULE_ID = 1;
const XHR_RULE_BASE = 100000;
const XHR_RULE_SPAN = 100000;
let xhrRuleSeq = 0;
const DNR_METHODS = ['connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put'];

function dnr() { try { return B.declarativeNetRequest || null; } catch (e) { return null; } }
function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Session rule that applies headers fetch() isn't allowed to set, for one request. */
async function addHeaderRule(url, method, set) {
  const api = dnr();
  const mods = Object.entries(set).map(([header, value]) => ({ header, operation: 'set', value }));
  // Extension fetches carry "Origin: chrome-extension://…", which some servers reject.
  if (!('origin' in set) && !/^(GET|HEAD)$/.test(method)) mods.push({ header: 'origin', operation: 'remove' });
  if (!mods.length || !api) return 0;
  const target = String(url).replace(/#.*$/, '');
  const condition = { tabIds: [-1], resourceTypes: ['xmlhttprequest'], isUrlFilterCaseSensitive: true };
  const m = method.toLowerCase();
  if (DNR_METHODS.includes(m)) condition.requestMethods = [m];
  const re = '^' + escapeRegex(target) + '$';
  let useRegex = re.length < 1800;
  if (useRegex && api.isRegexSupported) {
    try { useRegex = !!(await api.isRegexSupported({ regex: re })).isSupported; } catch (e) { useRegex = false; }
  }
  if (useRegex) condition.regexFilter = re;
  else condition.urlFilter = '|' + target.replace(/[*^|]/g, '*') + '|';
  const id = XHR_RULE_BASE + (xhrRuleSeq++ % XHR_RULE_SPAN);
  await api.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{ id, priority: 2, action: { type: 'modifyHeaders', requestHeaders: mods }, condition }]
  });
  return id;
}
/*
 * Session rules match on URL and method only, so a request that needs one must have the URL to
 * itself until its headers have gone out. Requests that don't need a rule can share the URL
 * with each other, but not with one that does (v0.7.0, B15: they used to pick up its Cookie).
 */
const urlQueues = new Map();   // key -> [{ alone, active, start }]
function pumpUrlQueue(q) {
  for (const w of q) {
    if (w.active) { if (w.alone) return; continue; }
    if (w.alone && w !== q[0]) return;
    w.active = true;
    w.start();
    if (w.alone) return;
  }
}
/** Resolves to a release function once the request may be sent. */
function acquireUrl(key, alone) {
  const q = urlQueues.get(key) || [];
  urlQueues.set(key, q);
  return new Promise((resolve) => {
    const w = { alone, active: false };
    const release = () => {
      const i = q.indexOf(w);
      if (i < 0) return;
      q.splice(i, 1);
      if (q.length) pumpUrlQueue(q); else if (urlQueues.get(key) === q) urlQueues.delete(key);
    };
    w.start = () => resolve(release);
    q.push(w);
    pumpUrlQueue(q);
  });
}
const SHARED_HOLD = 3000;      // a plain request has certainly been sent by then
function needsHeaderRule(method, forbidden) {
  return Object.keys(forbidden).length > 0 || !/^(GET|HEAD)$/.test(method);
}

function removeRule(id) {
  const api = dnr();
  if (id && api) api.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
}

function charsetOf(mime) {
  const m = /charset\s*=\s*"?([\w.:-]+)/i.exec(mime || '');
  return m ? m[1] : '';
}
function decodeText(bytes, mime, override) {
  const label = charsetOf(override) || charsetOf(mime) || 'utf-8';
  try { return new TextDecoder(label).decode(bytes); } catch (e) { return new TextDecoder().decode(bytes); }
}
function concat(chunks, size) {
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/* ---------------------------------------------------------- offscreen */

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
let offscreenReady = null;
function ensureOffscreen() {
  if (!B.offscreen) return Promise.reject(new Error('This browser has no offscreen API (needed for the clipboard).'));
  if (!offscreenReady) {
    offscreenReady = (async () => {
      if (B.runtime.getContexts) {
        const open = await B.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        if (open.length) return;
      }
      try {
        await B.offscreen.createDocument({
          url: OFFSCREEN_URL, reasons: ['CLIPBOARD', 'BLOBS'],
          justification: 'Copy text (GM_setClipboard) and hold large downloads (GM_download) for userscripts'
        });
      } catch (e) {
        if (!/single offscreen|already/i.test(errMsg(e))) throw e;
      }
    })().catch((e) => { offscreenReady = null; throw e; });
  }
  return offscreenReady;
}
/*
 * v0.7.0 (B24): closing the helper page is left to an alarm, because a timer dies with the
 * service worker and the page (with any large file in it) then stayed open.
 */
const OFFSCREEN_ALARM = 'mw-offscreen';
function closeOffscreenSoon() { B.alarms.create(OFFSCREEN_ALARM, { delayInMinutes: 1 }); }
B.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== OFFSCREEN_ALARM) return;
  try {
    // A download may still be reading a blob: URL that lives in the page.
    const busy = await B.downloads.search({ state: 'in_progress' });
    if (busy.some((x) => x.byExtensionId === B.runtime.id)) { closeOffscreenSoon(); return; }
  } catch (e) { /* close it */ }
  offscreenReady = null;
  if (B.offscreen && B.offscreen.closeDocument) B.offscreen.closeDocument().catch(() => {});
});

/* ------------------------------------------------------------ platform */

const Platform = {
  name: 'chromium',
  needsBridge: true,   // no wrappedJSObject: unsafeWindow goes through src/lib/page-bridge.js

  browserName() {
    try {
      if (navigator.brave) return 'brave';
      const ua = navigator.userAgent || '';
      if (/\bEdg\//.test(ua)) return 'edge';
      if (/\bOPR\//.test(ua)) return 'opera';
      if (/\bVivaldi\//.test(ua)) return 'vivaldi';
    } catch (e) { /* ignore */ }
    return 'chrome';
  },

  // Chromium's user-script world otherwise inherits the strict content-script CSP,
  // which would stop scripts that use eval() or new Function().
  worldOptions: { csp: "script-src 'self' 'unsafe-eval' 'unsafe-inline' 'wasm-unsafe-eval'; object-src 'self';" },

  /** GM_xmlhttpRequest via fetch, emulating XHR events. */
  startHttp(d, emit, hooks) {
    const method = String(d.method || 'GET').toUpperCase();
    const binary = d.responseType === 'blob' || d.responseType === 'arraybuffer';
    const listen = new Set(d.listen || []);
    const ctl = new AbortController();
    let aborted = false, timedOut = false, finished = false, timer = null, ruleId = 0;

    const headers = new Headers();
    const forbidden = {};
    let hasContentType = false;
    for (const [name, value] of Object.entries(d.headers || {})) {
      if (value == null) continue;
      if (/^content-type$/i.test(name)) hasContentType = true;
      if (FORBIDDEN_HEADER.test(name)) forbidden[name.toLowerCase()] = String(value);
      else { try { headers.set(name, String(value)); } catch (e) { /* invalid header */ } }
    }
    if (d.data && d.data.ct && !hasContentType) headers.set('Content-Type', d.data.ct);
    if ((d.user || d.password) && !headers.has('authorization')) {
      headers.set('Authorization', 'Basic ' + btoa(unescape(encodeURIComponent(`${d.user || ''}:${d.password || ''}`))));
    }

    const state = { readyState: 1, status: 0, statusText: '', responseHeaders: '', finalUrl: d.url };
    const snap = (extra) => Object.assign({}, state, extra || {});
    const emitIf = (name, payload) => { if (listen.has(name)) emit(name, payload); };
    const end = (event, extra) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      state.readyState = 4;
      emit(event, snap(extra));
      emit('loadend', snap());
    };

    hooks.register({ abort() { if (!finished) { aborted = true; ctl.abort(); } } });
    emitIf('loadstart', snap());
    if (d.timeout > 0) timer = setTimeout(() => { timedOut = true; ctl.abort(); }, d.timeout);

    let unlock = () => {};
    (async () => {
      try {
        const alone = needsHeaderRule(method, forbidden);
        unlock = await acquireUrl(method + ' ' + String(d.url).replace(/#.*$/, ''), alone);
        if (!alone) setTimeout(unlock, SHARED_HOLD);
        if (finished || aborted) return end(timedOut ? 'timeout' : 'abort');
        ruleId = await addHeaderRule(d.url, method, forbidden);
        const init = {
          method, headers, signal: ctl.signal, redirect: 'follow',
          credentials: d.anonymous ? 'omit' : 'include'
        };
        if (!/^(GET|HEAD)$/.test(method) && d.data) init.body = decodeBody(d.data);
        const resp = await fetch(d.url, init);
        // Headers have been sent: free the rule (and the URL) for the next request now.
        removeRule(ruleId); ruleId = 0; unlock();
        // v0.5.0: @connect is re-checked on the final URL after redirects. The request has
        // already been sent, but the script never sees the response.
        if (resp.url && hooks.allow && !hooks.allow(resp.url)) {
          try { resp.body && resp.body.cancel(); } catch (e) { /* ignore */ }
          state.finalUrl = resp.url;
          state.statusText = 'Blocked by @connect rules: ' + resp.url;
          return end('error');
        }
        state.status = resp.status;
        state.statusText = resp.statusText || '';
        state.finalUrl = resp.url || d.url;
        let hdrs = '';
        resp.headers.forEach((v, k) => { hdrs += `${k}: ${v}\r\n`; });
        state.responseHeaders = hdrs;
        const mime = resp.headers.get('content-type') || '';
        state.readyState = 2;
        emitIf('readystatechange', snap());

        let bytes;
        if ((listen.has('progress') || listen.has('readystatechange')) && resp.body && resp.body.getReader) {
          const total = Number(resp.headers.get('content-length')) || 0;
          const reader = resp.body.getReader();
          const chunks = [];
          let loaded = 0;
          state.readyState = 3;
          let first = true;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.byteLength;
            if (first) { emitIf('readystatechange', snap()); first = false; }
            emitIf('progress', snap({ loaded, total, lengthComputable: total > 0 }));
          }
          bytes = concat(chunks, loaded);
        } else {
          bytes = new Uint8Array(await resp.arrayBuffer());
        }
        if (finished) return;
        const body = binary ? { b64: b64FromBuffer(bytes), mime } : { text: decodeText(bytes, mime, d.overrideMimeType), mime };
        state.readyState = 4;
        let sent = false;
        if (listen.has('readystatechange')) { emit('readystatechange', snap(body)); sent = true; }
        end('load', sent ? null : body);
      } catch (e) {
        if (timedOut) end('timeout');
        else if (aborted) end('abort');
        else end('error', { status: 0, statusText: errMsg(e) });
      } finally {
        removeRule(ruleId);
        unlock();
        hooks.done();
      }
    })();
  },

  async setClipboard(data, type) {
    await ensureOffscreen();
    const r = await B.runtime.sendMessage({ target: 'mw-offscreen', cmd: 'copy', data, type });
    closeOffscreenSoon();
    if (!r || !r.ok) throw new Error((r && r.error) || 'Clipboard write failed');
    return true;
  },

  // GM_getResourceURL hands out blob: URLs by default (Violentmonkey behaviour).
  blobResources: true,

  /**
   * Service workers have no blob: URLs. Small files go as data: URLs; anything bigger than
   * 1 MB would hit Chrome's ~2 MB URL limit, so the offscreen document holds it as a blob.
   */
  async localDownloadUrl(bytes, mime) {
    const dataUrl = () => ({ url: 'data:' + mime + ';base64,' + b64FromBuffer(bytes), release() {} });
    if (bytes.byteLength <= 1024 * 1024 || !B.offscreen) return dataUrl();
    try {
      await ensureOffscreen();
      const r = await B.runtime.sendMessage({ target: 'mw-offscreen', cmd: 'blob', b64: b64FromBuffer(bytes), mime });
      if (!r || !r.ok || !r.url) throw new Error((r && r.error) || 'offscreen blob failed');
      closeOffscreenSoon();   // in case nobody gets to release it
      let released = false;
      return {
        url: r.url,
        release() {
          if (released) return;
          released = true;
          B.runtime.sendMessage({ target: 'mw-offscreen', cmd: 'revoke', url: r.url }).catch(() => {});
          closeOffscreenSoon();
        }
      };
    } catch (e) {
      console.warn('[Monkey Wrench] large download falls back to a data: URL', e);
      return dataUrl();
    }
  },

  /** Runs code in the page's own world past its CSP (GM_addElement fallback). Chrome 135+. */
  async execMainWorld(target, code) {
    if (!B.userScripts || typeof B.userScripts.execute !== 'function') {
      throw new Error('Running scripts past this site\'s Content Security Policy needs Chrome 135 or newer.');
    }
    await B.userScripts.execute({ target, js: [{ code }], world: 'MAIN', injectImmediately: true });
  },

  /** Keeps the .user.js redirect rule in step with the "intercept installs" setting. */
  async settingsChanged(s) {
    const api = dnr();
    if (!api) return;
    const addRules = s.interceptInstalls ? [{
      id: INSTALL_RULE_ID,
      priority: 1,
      action: { type: 'redirect', redirect: { regexSubstitution: INSTALL_PAGE + '#\\0' } },
      condition: { regexFilter: '^https?://[^?#]*\\.user\\.js(\\?.*)?$', resourceTypes: ['main_frame'], requestMethods: ['get'] }
    }].concat(FILE_PAGES.map((regexFilter, i) => ({
      id: INSTALL_RULE_ID + 1 + i, priority: 2, action: { type: 'allow' },
      condition: { regexFilter, resourceTypes: ['main_frame'] }
    }))) : [];
    await api.updateDynamicRules({ removeRuleIds: [INSTALL_RULE_ID].concat(FILE_PAGES.map((_, i) => INSTALL_RULE_ID + 1 + i)), addRules });
  },

  async openExtensionSettings() {
    await B.tabs.create({ url: 'chrome://extensions/?id=' + B.runtime.id });
    return true;
  }
};

// Header rules from requests cut short by a service-worker restart.
(() => {
  const api = dnr();
  if (!api || !api.getSessionRules) return;
  api.getSessionRules().then((rules) => {
    const stale = rules.filter((r) => r.id >= XHR_RULE_BASE).map((r) => r.id);
    if (stale.length) return api.updateSessionRules({ removeRuleIds: stale });
    return null;
  }).catch(() => {});
})();
