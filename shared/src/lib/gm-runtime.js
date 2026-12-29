/*
 * Monkey Wrench — GM API runtime.
 *
 * SK_gmRuntime is never called in the background. Its source text (toString) is
 * embedded into every registered user script and runs inside the page's
 * USER_SCRIPT world (or the MAIN world for "@grant none" scripts), so it must be
 * fully self-contained: no references to anything outside its own body.
 *
 *   (SK_gmRuntime)(cfg, userFn, matcher, bridge)
 */
// eslint-disable-next-line no-unused-vars
function SK_gmRuntime(cfg, userFn, matcher, bridge) {
  'use strict';

  try {
    if (!matcher.shouldRun(cfg.rules, location.href)) return;
  } catch (e) { /* fall through and run */ }

  var W = window;
  var info = cfg.info;
  var LOG = '[' + (info.script.name || 'userscript') + ']';
  var grants = {};
  cfg.grants.forEach(function (g) { grants[g] = true; });
  var can = function (g) { return grants[g] === true; };

  var extApi = null;
  try {
    if (cfg.token && typeof browser !== 'undefined' && browser && browser.runtime) extApi = browser;
    else if (cfg.token && typeof chrome !== 'undefined' && chrome && chrome.runtime) extApi = chrome;
  } catch (e) { extApi = null; }
  var rt = extApi && extApi.runtime;
  var instanceId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var ident = { scriptId: cfg.id, token: cfg.token, instanceId: instanceId };

  /* ------------------------------------------------------------- utilities */

  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function same(a, b) { try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; } }
  function absUrl(u) { try { return new URL(String(u), location.href).href; } catch (e) { return String(u); } }

  function b64FromBuffer(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function bufferFromB64(b64) {
    var s = atob(b64), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out.buffer;
  }
  function blobToB64(blob) { return blob.arrayBuffer().then(b64FromBuffer); }
  function dataUrlText(dataUrl) {
    var comma = dataUrl.indexOf(',');
    var head = dataUrl.slice(0, comma), body = dataUrl.slice(comma + 1);
    if (/;base64/i.test(head)) return new TextDecoder('utf-8').decode(new Uint8Array(bufferFromB64(body)));
    return decodeURIComponent(body);
  }
  function whenRoot(fn) {
    var root = document.head || document.body || document.documentElement;
    if (root) return fn(root);
    var obs = new MutationObserver(function () {
      var r = document.head || document.body || document.documentElement;
      if (r) { obs.disconnect(); fn(r); }
    });
    obs.observe(document, { childList: true, subtree: true });
  }

  /* -------------------------------------------------------------- messaging */

  function send(type, data) {
    if (!rt || !rt.sendMessage) return Promise.reject(new Error('Monkey Wrench messaging is unavailable'));
    var msg = { type: type, data: data, scriptId: ident.scriptId, token: ident.token, instanceId: instanceId };
    return Promise.resolve(rt.sendMessage(msg)).then(function (r) {
      if (r && r.error) throw new Error(r.error);
      return r ? r.result : undefined;
    });
  }

  var port = null, keepPort = false, retired = false, seq = 0;
  var handlers = {};           // handle -> { on(msg), gone() }

  function getPort() {
    if (port) return port;
    if (!rt || !rt.connect || retired) return null;
    try { port = rt.connect({ name: 'sk-gm' }); } catch (e) { port = null; return null; }
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(function () {
      port = null;
      lost = true;
      Object.keys(handlers).forEach(function (h) {
        var x = handlers[h];
        if (x && x.gone) { try { x.gone(); } catch (e) { /* ignore */ } }
      });
      if (keepPort || hasPending()) scheduleReconnect();
    });
    port.postMessage({ type: 'hello', scriptId: ident.scriptId, token: ident.token, instanceId: instanceId, menus: menuList() });
    resendPending();
    return port;
  }
  /*
   * Reconnect after the background restarts (Chromium stops an idle service worker). A tab
   * in the background waits until it is shown again, so idle tabs don't keep waking the
   * background up; the fresh 'sync' on reconnect replays any value changes it missed.
   * Pending notification / tab callbacks reconnect at once so their events still arrive.
   */
  var waitVisible = false;
  function scheduleReconnect() {
    var visible = true;
    try { visible = document.visibilityState !== 'hidden'; } catch (e) { /* assume visible */ }
    if (pendingKeep > 0 || visible) {
      setTimeout(function () { if ((keepPort || hasPending()) && !port) getPort(); }, 750);
    } else if (!waitVisible) {
      waitVisible = true;
      document.addEventListener('visibilitychange', function onVis() {
        if (document.visibilityState === 'hidden') return;
        document.removeEventListener('visibilitychange', onVis);
        waitVisible = false;
        if ((keepPort || hasPending()) && !port) getPort();
      });
    }
  }
  function postPort(type, data) {
    var p = getPort();
    if (!p) return false;
    try { p.postMessage({ type: type, data: data }); return true; } catch (e) { return false; }
  }
  function onPortMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.ev === 'sync') {
      if (msg.incognito != null) { try { info.isIncognito = !!msg.incognito; } catch (e) { /* frozen */ } }
      return applySync(msg.values || {});
    }
    if (msg.ev === 'value') return applyRemoteValue(msg.key, msg.oldValue, msg.newValue, msg.deleted);
    if (msg.ev === 'ack') return acknowledge(msg.seq);
    if (msg.ev === 'gone') { retired = true; keepPort = false; pending = Object.create(null); return undefined; }
    if (msg.ev === 'menu') return runMenu(msg.id);
    var h = handlers[msg.handle];
    if (h) { try { h.on(msg); } catch (e) { console.error(LOG, e); } }
  }

  /* ----------------------------------------------------------------- values */

  var values = Object.create(null);
  Object.keys(cfg.values || {}).forEach(function (k) { values[k] = cfg.values[k]; });
  /*
   * v0.7.0 (B13): keys written here that the background hasn't confirmed yet (key -> write
   * number). Until then another tab's change to the same key is older than ours, because ours
   * is stored after it, so it must not replace the value this tab sees.
   */
  var pending = Object.create(null), writeSeq = 0, resends = 0, lost = false;
  var synced = false;
  var listeners = {}, listenerSeq = 0;

  function ensureSync() {
    if (synced || !rt) return;
    synced = true;
    getPort();
  }
  function applySync(fresh) {
    Object.keys(fresh).forEach(function (k) {
      if (k in pending) return;
      var old = values[k];
      if (!same(old, fresh[k])) { values[k] = fresh[k]; fireValue(k, old, fresh[k], true); }
    });
    Object.keys(values).forEach(function (k) {
      if (!(k in pending) && !(k in fresh)) { var old = values[k]; delete values[k]; fireValue(k, old, undefined, true); }
    });
  }
  function hasPending() { return Object.keys(pending).length > 0; }
  function acknowledge(n) {
    resends = 0;
    Object.keys(pending).forEach(function (k) { if (pending[k].n <= n) delete pending[k]; });
  }
  /** After a dropped connection, send unconfirmed writes again (the background skips stale ones). */
  function resendPending() {
    if (!lost) return;
    lost = false;
    var keys = Object.keys(pending);
    if (!keys.length) return;
    if (++resends > 5) { pending = Object.create(null); return; }
    keys.forEach(function (k) {
      var set = {};
      if (k in values) set[k] = values[k];
      try { port.postMessage({ type: 'values', data: { set: set, del: k in values ? [] : [k], seq: pending[k].n, at: pending[k].at } }); } catch (e) { /* next reconnect */ }
    });
  }
  function applyRemoteValue(key, oldValue, newValue, deleted) {
    if (key in pending) return;
    var old = values[key];
    if (deleted) delete values[key]; else values[key] = newValue;
    fireValue(key, old === undefined ? oldValue : old, deleted ? undefined : newValue, true);
  }
  function fireValue(key, oldValue, newValue, remote) {
    Object.keys(listeners).forEach(function (id) {
      var l = listeners[id];
      if (l && l.key === key) {
        try { l.fn.call(W, key, clone(oldValue), clone(newValue), remote); } catch (e) { console.error(LOG, e); }
      }
    });
  }
  function writeValues(changes) {
    ensureSync();
    var set = {}, del = [], n = ++writeSeq, at = Date.now();
    Object.keys(changes).forEach(function (k) {
      var nv = changes[k], old = values[k];
      if (nv === undefined) { delete values[k]; del.push(k); }
      else { nv = clone(nv); values[k] = nv; set[k] = nv; }
      pending[k] = { n: n, at: at };
      if (!same(old, nv)) fireValue(k, old, nv, false);
    });
    var payload = { set: set, del: del, seq: n };
    if (!postPort('values', payload)) {
      send('values', payload).then(function () { acknowledge(n); }, function (e) { acknowledge(n); console.error(LOG, 'Failed to save value:', e); });
    }
  }

  function getValue(key, def) {
    ensureSync();
    key = String(key);
    return key in values ? clone(values[key]) : def;
  }
  function setValue(key, value) { var c = {}; c[String(key)] = value; writeValues(c); }
  function deleteValue(key) { var c = {}; c[String(key)] = undefined; writeValues(c); }
  function listValues() { ensureSync(); return Object.keys(values); }
  function getValues(arg) {
    ensureSync();
    var out = {};
    if (Array.isArray(arg)) arg.forEach(function (k) { if (k in values) out[k] = clone(values[k]); });
    else if (arg && typeof arg === 'object') Object.keys(arg).forEach(function (k) { out[k] = k in values ? clone(values[k]) : arg[k]; });
    else Object.keys(values).forEach(function (k) { out[k] = clone(values[k]); });
    return out;
  }
  function setValues(obj) { if (obj && typeof obj === 'object') writeValues(Object.assign({}, obj)); }
  function deleteValues(keys) {
    var c = {};
    (keys || []).forEach(function (k) { c[String(k)] = undefined; });
    writeValues(c);
  }
  function addValueChangeListener(key, fn) {
    if (typeof fn !== 'function') return undefined;
    var id = ++listenerSeq;
    listeners[id] = { key: String(key), fn: fn };
    keepPort = true;
    ensureSync();
    getPort();
    return id;
  }
  function removeValueChangeListener(id) {
    delete listeners[id];
    refreshKeep();
  }

  /* -------------------------------------------------------------- DOM helpers */

  /*
   * If the page's Content Security Policy blocks an inline <style>/<script> (or a <script
   * src>) that a script added, the browser reports it with a securitypolicyviolation event.
   * We then ask the background to inject the same CSS / code the extension way, which the
   * page's CSP doesn't apply to.
   */
  function cspFallback(el, kind, payload) {
    if (!rt) return;
    var off = function () { try { document.removeEventListener('securitypolicyviolation', onV, true); } catch (e) { /* ignore */ } };
    var onV = function (e) {
      var path = (e.composedPath && e.composedPath()) || [];
      if (e.target !== el && path.indexOf(el) < 0) return;
      off();
      send('injectBlocked', { kind: kind, text: payload.text, url: payload.url }).catch(function (err) {
        console.warn(LOG, 'Blocked by the page\'s Content Security Policy:', err && err.message || err);
      });
    };
    try { document.addEventListener('securitypolicyviolation', onV, true); setTimeout(off, 5000); } catch (e) { /* ignore */ }
  }

  function addStyle(css) {
    var el = document.createElement('style');
    el.textContent = String(css);
    cspFallback(el, 'style', { text: String(css) });
    whenRoot(function (root) { root.appendChild(el); });
    return el;
  }
  function addElement(parent, tag, attrs) {
    if (typeof parent === 'string') { attrs = tag; tag = parent; parent = null; }
    var el = document.createElement(tag);
    var text = null;
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'textContent' || k === 'innerText') { el.textContent = attrs[k]; text = String(attrs[k]); }
      else if (k === 'innerHTML') el.innerHTML = attrs[k];
      else el.setAttribute(k, attrs[k]);
    });
    var t = String(tag).toLowerCase();
    if (t === 'style' && text != null) cspFallback(el, 'style', { text: text });
    else if (t === 'script' && attrs && attrs.src) cspFallback(el, 'scriptSrc', { url: absUrl(attrs.src) });
    else if (t === 'script' && text != null) cspFallback(el, 'script', { text: text });
    if (parent) parent.appendChild(el);
    else whenRoot(function (root) { root.appendChild(el); });
    return el;
  }

  /* -------------------------------------------------------------- resources */

  var resources = cfg.resources || {};
  function getResourceText(name) {
    var r = resources[name];
    if (!r || !r.dataUrl) return null;
    try { return dataUrlText(r.dataUrl); } catch (e) { return null; }
  }
  var blobUrls = {};
  /** Violentmonkey-style: a blob: URL by default, the data: URL when isBlobUrl is false. */
  function getResourceURL(name, isBlobUrl) {
    var r = resources[name];
    if (!r || !r.dataUrl) return null;
    var wantBlob = isBlobUrl == null ? !!cfg.blobResources : !!isBlobUrl;
    if (!wantBlob) return r.dataUrl;
    if (blobUrls[name]) return blobUrls[name];
    try {
      var comma = r.dataUrl.indexOf(',');
      var head = r.dataUrl.slice(5, comma);
      var body = r.dataUrl.slice(comma + 1);
      var bytes = /;base64/i.test(head) ? new Uint8Array(bufferFromB64(body)) : new TextEncoder().encode(decodeURIComponent(body));
      var type = r.mime || head.split(';')[0] || '';
      blobUrls[name] = URL.createObjectURL(new Blob([bytes], { type: type }));
      return blobUrls[name];
    } catch (e) { return r.dataUrl; }
  }

  /* ------------------------------------------------------------ menu commands */

  var menus = {}, menuOrder = [], menuSeq = 0, menuPush = false;
  function menuList() {
    return menuOrder.filter(function (id) { return menus[id]; }).map(function (id) {
      var m = menus[id];
      return { id: id, caption: m.caption, title: m.title, accessKey: m.accessKey, autoClose: m.autoClose };
    });
  }
  function pushMenus() {
    if (menuPush) return;
    menuPush = true;
    Promise.resolve().then(function () {
      menuPush = false;
      if (!postPort('menus', menuList())) console.warn(LOG, 'Menu commands need extension messaging, which is unavailable.');
    });
  }
  function registerMenuCommand(caption, fn, opts) {
    if (typeof opts === 'string') opts = { accessKey: opts };
    opts = opts || {};
    var id = opts.id != null ? String(opts.id) : 'm' + (++menuSeq);
    if (!menus[id]) menuOrder.push(id);
    menus[id] = {
      caption: String(caption), fn: fn, title: opts.title ? String(opts.title) : '',
      accessKey: opts.accessKey ? String(opts.accessKey) : '', autoClose: opts.autoClose !== false
    };
    keepPort = true;
    pushMenus();
    return id;
  }
  function unregisterMenuCommand(id) {
    id = String(id);
    if (!menus[id]) return;
    delete menus[id];
    menuOrder = menuOrder.filter(function (x) { return x !== id; });
    refreshKeep();
    pushMenus();
  }
  function runMenu(id) {
    var m = menus[id];
    if (!m || typeof m.fn !== 'function') return;
    try { m.fn.call(W, new MouseEvent('click')); } catch (e) { console.error(LOG, e); }
  }
  var pendingKeep = 0; // notifications / opened tabs still waiting for a callback
  function hold() { pendingKeep++; keepPort = true; getPort(); }
  function release() { pendingKeep = Math.max(0, pendingKeep - 1); refreshKeep(); }
  function refreshKeep() {
    keepPort = menuOrder.length > 0 || Object.keys(listeners).length > 0 || pendingKeep > 0;
  }

  // Chromium stops an idle background after ~30 s; a ping during long requests keeps it up.
  var activeXhr = 0, pingTimer = null;
  function xhrStarted() {
    activeXhr++;
    if (!pingTimer) pingTimer = setInterval(function () { if (activeXhr > 0) postPort('ping', null); }, 20000);
  }
  function xhrEnded() {
    activeXhr = Math.max(0, activeXhr - 1);
    if (!activeXhr && pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  }

  /* ------------------------------------------------------------------- XHR */

  var XHR_EVENTS = ['onabort', 'onerror', 'onload', 'onloadend', 'onloadstart', 'onprogress', 'onreadystatechange', 'ontimeout'];

  function serializeBody(data) {
    if (data == null) return Promise.resolve(null);
    if (typeof data === 'string') return Promise.resolve({ t: 'text', v: data });
    if (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) return Promise.resolve({ t: 'text', v: data.toString(), ct: 'application/x-www-form-urlencoded;charset=UTF-8' });
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return blobToB64(data).then(function (b64) { return { t: 'blob', b64: b64, type: data.type || '' }; });
    }
    if (data instanceof ArrayBuffer) return Promise.resolve({ t: 'buf', b64: b64FromBuffer(data) });
    if (ArrayBuffer.isView(data)) return Promise.resolve({ t: 'buf', b64: b64FromBuffer(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) });
    if (typeof FormData !== 'undefined' && data instanceof FormData) {
      var entries = [];
      data.forEach(function (v, k) { entries.push([k, v]); });
      return Promise.all(entries.map(function (e) {
        var v = e[1];
        if (typeof v === 'string') return [e[0], v];
        return blobToB64(v).then(function (b64) { return [e[0], { b64: b64, type: v.type || '', name: v.name || 'blob' }]; });
      })).then(function (v) { return { t: 'form', v: v }; });
    }
    if (typeof data === 'object') return Promise.resolve({ t: 'text', v: JSON.stringify(data) });
    return Promise.resolve({ t: 'text', v: String(data) });
  }

  function xmlhttpRequest(details) {
    details = details || {};
    var handle = 'x' + (++seq);
    var aborted = false, done = false, body = null, parts = [];
    var listen = XHR_EVENTS.filter(function (e) { return typeof details[e] === 'function'; }).map(function (e) { return e.slice(2); });
    var responseType = String(details.responseType || '').toLowerCase();

    function buildResponse(d) {
      if (d.chunked) {   // v0.7.0 (B17): a large body arrived in pieces
        if (d.chunked === 'text') d.text = parts.join(''); else d.bytes = parts;
        parts = [];
      }
      if (d.text != null || d.b64 != null || d.bytes) body = d;
      var r = {
        readyState: d.readyState, status: d.status || 0, statusText: d.statusText || '',
        responseHeaders: d.responseHeaders || '', finalUrl: d.finalUrl || '',
        context: details.context, lengthComputable: d.lengthComputable, loaded: d.loaded, total: d.total
      };
      if (d.readyState === 4 && body) {
        if (body.b64 != null || body.bytes) {
          var list = body.bytes || [body.b64 ? bufferFromB64(body.b64) : new ArrayBuffer(0)];
          if (responseType === 'blob') r.response = new Blob(list, { type: body.mime || '' });
          else {
            if (list.length > 1) {
              var whole = new Uint8Array(list.reduce(function (s, x) { return s + x.byteLength; }, 0)), pos = 0;
              list.forEach(function (x) { whole.set(new Uint8Array(x), pos); pos += x.byteLength; });
              list = body.bytes = [whole.buffer];
            }
            r.response = list[0];
          }
          r.responseText = '';
        } else {
          var text = body.text || '';
          r.responseText = text;
          if (responseType === 'json') { try { r.response = JSON.parse(text); } catch (e) { r.response = null; } }
          else if (responseType === 'document') {
            try { r.response = new DOMParser().parseFromString(text, /xml/i.test(body.mime || '') ? 'text/xml' : 'text/html'); } catch (e) { r.response = null; }
            r.responseXML = r.response;
          } else r.response = text;
        }
      }
      return r;
    }
    function fire(name, resp) {
      var fn = details['on' + name];
      if (typeof fn === 'function') { try { fn.call(details, resp); } catch (e) { console.error(LOG, e); } }
    }
    var counted = false, sentViaPort = false;
    function finish() {
      done = true;
      delete handlers[handle];
      if (counted) { counted = false; xhrEnded(); }
    }

    handlers[handle] = {
      on: function (msg) {
        if (msg.ev !== 'xhr' || done) return;
        if (msg.event === 'chunk') { parts.push(msg.data.b64 != null ? bufferFromB64(msg.data.b64) : msg.data.text); return; }
        var resp = buildResponse(msg.data || {});
        fire(msg.event, resp);
        if (msg.event === 'loadend') finish();
      },
      gone: function () {
        if (done) return;
        var resp = buildResponse({ readyState: 4, status: 0, statusText: 'Monkey Wrench connection lost' });
        fire('error', resp); fire('loadend', resp); finish();
      }
    };

    var control = {
      abort: function () {
        if (done || aborted) return;
        aborted = true;
        // Only a request already handed to the background can be aborted there; one still
        // being prepared (or sent one-shot) is finished here so its callbacks always run.
        if (!sentViaPort || !postPort('xhrAbort', { handle: handle })) {
          var resp = buildResponse({ readyState: 4, status: 0, statusText: 'aborted' });
          fire('abort', resp); fire('loadend', resp); finish();
        }
      }
    };

    var url = absUrl(details.url);
    serializeBody(details.data).then(function (data) {
      if (aborted) return;
      var payload = {
        handle: handle, url: url, method: String(details.method || 'GET').toUpperCase(),
        headers: details.headers || {}, data: data, timeout: details.timeout || 0,
        responseType: responseType, overrideMimeType: details.overrideMimeType || '',
        anonymous: !!details.anonymous, user: details.user, password: details.password,
        listen: listen
      };
      if (postPort('xhr', payload)) { sentViaPort = true; counted = true; xhrStarted(); return; }
      // Fallback without ports: one-shot request, final result only.
      send('xhr', payload).then(function (d) {
        if (done) return;
        var resp = buildResponse(d || { readyState: 4 });
        fire(d && d.event ? d.event : 'load', resp); fire('loadend', resp); finish();
      }, function (e) {
        if (done) return;
        var resp = buildResponse({ readyState: 4, status: 0, statusText: String(e && e.message || e) });
        fire('error', resp); fire('loadend', resp); finish();
      });
    }, function (e) {
      if (done) return;
      var resp = buildResponse({ readyState: 4, status: 0, statusText: String(e && e.message || e) });
      fire('error', resp); fire('loadend', resp); finish();
    });
    return control;
  }

  function xmlHttpRequestAsync(details) {
    details = Object.assign({}, details);
    var control;
    var p = new Promise(function (resolve, reject) {
      var ol = details.onload, oe = details.onerror, ot = details.ontimeout, oa = details.onabort;
      details.onload = function (r) { if (ol) ol.call(this, r); resolve(r); };
      details.onerror = function (r) { if (oe) oe.call(this, r); reject(r); };
      details.ontimeout = function (r) { if (ot) ot.call(this, r); reject(r); };
      details.onabort = function (r) { if (oa) oa.call(this, r); reject(r); };
      control = xmlhttpRequest(details);
    });
    p.abort = function () { if (control) control.abort(); };
    return p;
  }

  /* ------------------------------------------------------------- tabs etc. */

  function openInTab(url, opts) {
    if (typeof opts === 'boolean') opts = { active: !opts };
    opts = opts || {};
    var handle = 't' + (++seq);
    var ctl = {
      closed: false, onclose: null, tabId: null,
      close: function () {
        if (ctl.closed) return;
        if (ctl.tabId != null) send('closeTab', { tabId: ctl.tabId }).catch(function () {});
        else ctl._closeWhenReady = true;
      }
    };
    hold();
    handlers[handle] = {
      on: function (msg) {
        if (msg.ev === 'tabClosed') {
          ctl.closed = true;
          delete handlers[handle];
          release();
          if (typeof ctl.onclose === 'function') { try { ctl.onclose(); } catch (e) { console.error(LOG, e); } }
        }
      }
    };
    var payload = {
      handle: handle, url: absUrl(url),
      active: opts.active != null ? !!opts.active : !opts.loadInBackground,
      insert: opts.insert !== false, setParent: !!opts.setParent, incognito: !!opts.incognito
    };
    getPort();
    send('openInTab', payload).then(function (r) {
      ctl.tabId = r && r.tabId;
      if (ctl._closeWhenReady) ctl.close();
    }, function (e) { delete handlers[handle]; release(); console.error(LOG, 'GM_openInTab failed:', e); });
    return ctl;
  }

  function notification(details, title, image, onclick) {
    if (typeof details !== 'object' || details === null) details = { text: String(details), title: title, image: image, onclick: onclick };
    var handle = 'n' + (++seq);
    return new Promise(function (resolve) {
      handlers[handle] = {
        on: function (msg) {
          if (msg.ev === 'notifClick' && typeof details.onclick === 'function') {
            try { details.onclick(); } catch (e) { console.error(LOG, e); }
          }
          if (msg.ev === 'notifDone') {
            delete handlers[handle];
            release();
            if (typeof details.ondone === 'function') { try { details.ondone(!!msg.clicked); } catch (e) { console.error(LOG, e); } }
            resolve(!!msg.clicked);
          }
        },
        // While held, a lost connection is re-established and the click still arrives.
        gone: function () { if (!keepPort) { delete handlers[handle]; release(); resolve(false); } }
      };
      hold();
      var payload = {
        handle: handle, text: String(details.text || details.body || ''), title: details.title ? String(details.title) : '',
        image: details.image ? absUrl(details.image) : '', highlight: !!details.highlight, timeout: details.timeout || 0
      };
      if (!postPort('notification', payload)) {
        delete handlers[handle];
        release();
        send('notification', payload).catch(function (e) { console.error(LOG, e); });
        resolve(false);
      }
    });
  }

  function setClipboard(data, type, cb) {
    var t = type && typeof type === 'object' ? (type.type || type.mimetype || 'text') : (type || 'text');
    var p = send('clipboard', { data: String(data), type: /html/i.test(t) ? 'html' : 'text' });
    p.then(function () { if (typeof cb === 'function') cb(); }, function (e) { console.error(LOG, 'GM_setClipboard failed:', e); });
    return p;
  }

  function download(details, name) {
    if (typeof details !== 'object' || details === null) details = { url: details, name: name };
    var url = String(details.url || '');
    var handle = 'd' + (++seq);
    var settled = false;
    var call = function (fn, arg) { if (typeof fn === 'function') { try { fn.call(details, arg); } catch (e) { console.error(LOG, e); } } };
    handlers[handle] = {
      on: function (msg) {
        if (msg.ev !== 'dl' || settled) return;
        if (msg.event === 'progress') call(details.onprogress, msg.data || {});
      }
    };
    if (typeof details.onprogress === 'function') getPort();
    var prep;
    if (/^blob:/i.test(url)) {
      prep = fetch(url).then(function (r) { return r.blob(); }).then(function (b) {
        return blobToB64(b).then(function (b64) { return { b64: b64, mime: b.type }; });
      });
    } else prep = Promise.resolve({ url: absUrl(url) });
    var p = prep.then(function (src) {
      return send('download', Object.assign(src, {
        handle: handle, name: details.name || '', saveAs: !!details.saveAs, headers: details.headers || null,
        conflictAction: details.conflictAction || '', timeout: Number(details.timeout) || 0,
        progress: typeof details.onprogress === 'function'
      }));
    });
    p.then(function (r) {
      settled = true; delete handlers[handle];
      call(details.onload, r);
    }, function (e) {
      settled = true; delete handlers[handle];
      var msg = String(e && e.message || e);
      var err = { error: msg, details: '' };
      if (msg === 'timeout' && typeof details.ontimeout === 'function') call(details.ontimeout, err);
      else if (msg === 'aborted' && typeof details.onabort === 'function') call(details.onabort, err);
      else if (typeof details.onerror === 'function') call(details.onerror, err);
      else console.error(LOG, 'GM_download failed:', e);
    });
    p.catch(function () { /* reported through the callbacks */ });
    return { abort: function () { if (!settled) send('downloadAbort', { handle: handle }).catch(function () {}); }, promise: p };
  }

  function getTab(cb) { var p = send('getTab'); if (typeof cb === 'function') p.then(cb); return p; }
  function saveTab(obj) { return send('saveTab', clone(obj) || {}); }
  function getTabs(cb) { var p = send('getTabs'); if (typeof cb === 'function') p.then(cb); return p; }
  function log() { console.log.apply(console, [LOG].concat([].slice.call(arguments))); }

  /* ------------------------------------------------------------ assemble API */

  var impl = {
    getvalue: [getValue, function (k, d) { return Promise.resolve(getValue(k, d)); }],
    setvalue: [setValue, function (k, v) { setValue(k, v); return Promise.resolve(); }],
    deletevalue: [deleteValue, function (k) { deleteValue(k); return Promise.resolve(); }],
    listvalues: [listValues, function () { return Promise.resolve(listValues()); }],
    getvalues: [getValues, function (a) { return Promise.resolve(getValues(a)); }],
    setvalues: [setValues, function (o) { setValues(o); return Promise.resolve(); }],
    deletevalues: [deleteValues, function (k) { deleteValues(k); return Promise.resolve(); }],
    addvaluechangelistener: [addValueChangeListener, function (k, f) { return Promise.resolve(addValueChangeListener(k, f)); }],
    removevaluechangelistener: [removeValueChangeListener, function (i) { removeValueChangeListener(i); return Promise.resolve(); }],
    addstyle: [addStyle, function (c) { return Promise.resolve(addStyle(c)); }],
    addelement: [addElement, function (a, b, c) { return Promise.resolve(addElement(a, b, c)); }],
    xmlhttprequest: [xmlhttpRequest, xmlHttpRequestAsync],
    download: [download, function (d, n) {
      var x = download(d, n);
      var pr = x.promise.then(function (r) { return r; });
      pr.abort = x.abort;
      return pr;
    }],
    openintab: [openInTab, function (u, o) { return Promise.resolve(openInTab(u, o)); }],
    notification: [function (a, b, c, d) { notification(a, b, c, d); }, notification],
    setclipboard: [function (a, b, c) { setClipboard(a, b, c); }, setClipboard],
    registermenucommand: [registerMenuCommand, function (a, b, c) { return Promise.resolve(registerMenuCommand(a, b, c)); }],
    unregistermenucommand: [unregisterMenuCommand, function (i) { unregisterMenuCommand(i); return Promise.resolve(); }],
    getresourcetext: [getResourceText, function (n) { return Promise.resolve(getResourceText(n)); }],
    getresourceurl: [getResourceURL, function (n, b) { return Promise.resolve(getResourceURL(n, b)); }],
    log: [log, function () { log.apply(null, arguments); return Promise.resolve(); }],
    gettab: [getTab, getTab],
    savetab: [saveTab, saveTab],
    gettabs: [getTabs, getTabs]
  };

  var GM = { info: info };
  var bySyncName = {};
  cfg.api.forEach(function (row) {
    var canon = row[0], syncName = row[1], asyncName = row[2];
    if (!can(canon) || !impl[canon]) return;
    bySyncName[syncName] = impl[canon][0];
    GM[asyncName] = impl[canon][1];
  });
  if (GM.getResourceUrl) GM.getResourceURL = GM.getResourceUrl;

  var unsafeWin = cfg.world === 'MAIN' ? W : (W.wrappedJSObject || W);
  // v0.7.0 (R3): Chromium has no wrappedJSObject; the bridge stands in for the page's window.
  if (bridge && unsafeWin === W) {
    try { unsafeWin = bridge(cfg.bridge, false) || W; } catch (e) { console.warn(LOG, 'unsafeWindow bridge failed:', e); }
  }

  if (cfg.world !== 'MAIN') {
    if (can('window.close')) {
      try { W.close = function () { send('closeSelf').catch(function () {}); }; } catch (e) { /* ignore */ }
    }
    if (can('window.focus')) {
      try { W.focus = function () { send('focusSelf').catch(function () {}); }; } catch (e) { /* ignore */ }
    }
  }

  var args = cfg.params.map(function (p) {
    if (p === 'GM') return GM;
    if (p === 'GM_info') return info;
    if (p === 'unsafeWindow') return unsafeWin;
    return bySyncName[p];
  });

  /* ---------------------------------------------------- Trusted Types shim */

  /*
   * Sites like YouTube enforce Trusted Types: HTML sinks (innerHTML, insertAdjacentHTML,
   * DOMParser...) refuse plain strings. Chrome exempts extension worlds from this; Firefox
   * applies it to the sandbox too, and a script's own attempt to build a policy through
   * unsafeWindow fails because the page can't call back into the sandbox. So for sandboxed
   * scripts we create one pass-through policy (through the sandbox's own view of
   * window.trustedTypes) and wrap the sinks in the sandbox's view of the DOM prototypes.
   * Those wrappers are expando properties visible only inside the user-script world: page
   * code still gets YouTube's full Trusted Types protection.
   */
  function installTrustedTypesShim() {
    if (cfg.world === 'MAIN') return;
    var g = typeof globalThis !== 'undefined' ? globalThis : W;
    if (g.__mwTrustedTypesDone) return; // once per world, shared by all sandboxed scripts
    g.__mwTrustedTypesDone = true;

    var tt = null;
    try { tt = W.trustedTypes; } catch (e) { tt = null; }
    if (!tt || typeof tt.createPolicy !== 'function') return;
    // Only step in where HTML writes are actually blocked (Firefox sandboxes on sites like
    // YouTube). Chromium exempts the user-script world, so nothing is changed there.
    try { document.createElement('div').innerHTML = '<b></b>'; return; } catch (e) { /* enforced */ }

    var pass = function (s) { return s; };
    var rules = { createHTML: pass, createScript: pass, createScriptURL: pass };
    var policy = null;
    var names = ['monkeywrench', 'monkeywrench-' + Math.random().toString(36).slice(2, 8)];
    for (var i = 0; i < names.length && !policy; i++) {
      try { policy = tt.createPolicy(names[i], rules); } catch (e) { policy = null; }
    }
    if (!policy) {
      console.warn('[Monkey Wrench] This page restricts Trusted Types policy names; scripts that write HTML here may fail.');
      return;
    }

    var html = function (v) { return typeof v === 'string' ? policy.createHTML(v) : v; };
    var js = function (v) { return typeof v === 'string' ? policy.createScript(v) : v; };
    var jsUrl = function (v) { return typeof v === 'string' ? policy.createScriptURL(v) : v; };
    var isScript = function (el) { try { return el instanceof HTMLScriptElement; } catch (e) { return false; } };
    var isFrame = function (el) { try { return el instanceof HTMLIFrameElement; } catch (e) { return false; } };

    function wrapSetter(ctor, prop, conv) {
      try {
        var proto = ctor && ctor.prototype;
        var d = proto && Object.getOwnPropertyDescriptor(proto, prop);
        if (!d || !d.set || d.configurable === false) return;
        Object.defineProperty(proto, prop, {
          configurable: true, enumerable: d.enumerable, get: d.get,
          set: function (v) { d.set.call(this, conv(v, this)); }
        });
      } catch (e) { /* leave this sink alone */ }
    }
    function wrapMethod(ctor, name, conv) {
      try {
        var proto = ctor && ctor.prototype;
        var orig = proto && proto[name];
        if (typeof orig !== 'function') return;
        Object.defineProperty(proto, name, {
          configurable: true, writable: true,
          value: function () {
            var a = Array.prototype.slice.call(arguments);
            return orig.apply(this, conv(a, this));
          }
        });
      } catch (e) { /* leave this sink alone */ }
    }
    var arg = function (n, f) { return function (a) { a[n] = f(a[n]); return a; }; };
    var g0 = function (name) { try { return W[name] || g[name]; } catch (e) { return undefined; } };

    var Element_ = g0('Element'), ShadowRoot_ = g0('ShadowRoot'), Node_ = g0('Node'),
      HTMLElement_ = g0('HTMLElement'), HTMLScriptElement_ = g0('HTMLScriptElement'),
      HTMLIFrameElement_ = g0('HTMLIFrameElement'), Range_ = g0('Range'),
      DOMParser_ = g0('DOMParser'), Document_ = g0('Document');

    // HTML sinks
    wrapSetter(Element_, 'innerHTML', html);
    wrapSetter(Element_, 'outerHTML', html);
    wrapSetter(ShadowRoot_, 'innerHTML', html);
    wrapMethod(Element_, 'insertAdjacentHTML', arg(1, html));
    wrapMethod(Element_, 'setHTMLUnsafe', arg(0, html));
    wrapMethod(ShadowRoot_, 'setHTMLUnsafe', arg(0, html));
    wrapMethod(Range_, 'createContextualFragment', arg(0, html));
    wrapMethod(DOMParser_, 'parseFromString', arg(0, html));
    wrapMethod(Document_, 'write', function (a) { return a.map(html); });
    wrapMethod(Document_, 'writeln', function (a) { return a.map(html); });
    wrapSetter(HTMLIFrameElement_, 'srcdoc', html);
    // Script sinks (e.g. inserting a <script> element into the page)
    wrapSetter(HTMLScriptElement_, 'src', jsUrl);
    wrapSetter(HTMLScriptElement_, 'text', js);
    wrapSetter(Node_, 'textContent', function (v, el) { return isScript(el) ? js(v) : v; });
    wrapSetter(HTMLElement_, 'innerText', function (v, el) { return isScript(el) ? js(v) : v; });
    wrapMethod(Element_, 'setAttribute', function (a, el) {
      var n = String(a[0]).toLowerCase();
      if (n === 'src' && isScript(el)) a[1] = jsUrl(a[1]);
      else if (n === 'srcdoc' && isFrame(el)) a[1] = html(a[1]);
      return a;
    });
  }

  /* ------------------------------------------------------- window.onurlchange */

  // Tampermonkey's single-page-app helper: window.onurlchange = fn, or
  // window.addEventListener('urlchange', fn). The handler gets { url }.
  function installUrlChange() {
    if (cfg.world === 'MAIN' || !can('window.onurlchange')) return;
    var last = location.href;
    var fns = [];
    var origAdd = W.addEventListener, origRemove = W.removeEventListener;
    try {
      W.onurlchange = null;
      W.addEventListener = function (type, fn) {
        if (type === 'urlchange') { if (typeof fn === 'function' && fns.indexOf(fn) < 0) fns.push(fn); return undefined; }
        return origAdd.apply(this || W, arguments);
      };
      W.removeEventListener = function (type, fn) {
        if (type === 'urlchange') { fns = fns.filter(function (f) { return f !== fn; }); return undefined; }
        return origRemove.apply(this || W, arguments);
      };
    } catch (e) { /* leave window alone */ }
    function check() {
      var u = location.href;
      if (u === last) return;
      last = u;
      var ev = { url: u };
      if (typeof W.onurlchange === 'function') { try { W.onurlchange.call(W, ev); } catch (e) { console.error(LOG, e); } }
      fns.slice().forEach(function (f) { try { f.call(W, ev); } catch (e) { console.error(LOG, e); } });
    }
    origAdd.call(W, 'popstate', check);
    origAdd.call(W, 'hashchange', check);
    try { if (W.navigation) W.navigation.addEventListener('navigatesuccess', function () { setTimeout(check, 0); }); } catch (e) { /* ignore */ }
    // history.pushState() in the page's own world can't be observed from here; poll cheaply.
    setInterval(check, 500);
  }

  var running = false;
  function run() {
    try {
      var r = userFn.apply(W, args);
      if (r && typeof r.then === 'function') r.then(null, function (e) { console.error(LOG, e); });
    } catch (e) { console.error(LOG, e); }
  }

  try { installTrustedTypesShim(); } catch (e) { /* never block the script over this */ }
  try { installUrlChange(); } catch (e) { /* ignore */ }

  if (cfg.runAt === 'context-menu') {
    // Runs only when chosen from the browser's context menu (the background fires this event).
    if (cfg.ctxEvent) {
      W.addEventListener('mw-ctx-' + cfg.ctxEvent, function () {
        if (running) return;
        running = true;
        try { run(); } finally { running = false; }
      });
    }
  } else if (cfg.runAt === 'document-body' && !document.body) {
    var obs = new MutationObserver(function () {
      if (document.body) { obs.disconnect(); run(); }
    });
    obs.observe(document.documentElement || document, { childList: true, subtree: true });
  } else {
    run();
  }
}
