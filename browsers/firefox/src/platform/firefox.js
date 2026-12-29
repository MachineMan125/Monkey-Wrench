/*
 * Monkey Wrench — Firefox platform layer.
 * Loaded after background.js (shares its scope). Firefox's background is an event page
 * with a DOM, XMLHttpRequest and blocking webRequest.
 */
/* global B, INSTALL_PAGE, FILE_PAGES, settingsCache, FORBIDDEN_HEADER, b64FromBuffer, decodeBody, errMsg */
'use strict';

const MARK = 'X-MonkeyWrench-Request';
const headerOverrides = new Map(); // marker -> { set, anonymous }

const Platform = {
  name: 'firefox',
  browserName: () => 'firefox',
  worldOptions: null,

  /** GM_xmlhttpRequest via XMLHttpRequest; forbidden headers are applied in webRequest. */
  startHttp(d, emit, hooks) {
    const xhr = new XMLHttpRequest();
    const binary = d.responseType === 'blob' || d.responseType === 'arraybuffer';
    const marker = crypto.randomUUID();
    const overrides = { set: {}, anonymous: !!d.anonymous };
    try { xhr.open(d.method || 'GET', d.url, true, d.user || null, d.password || null); }
    catch (e) { return hooks.fail(errMsg(e)); }
    xhr.responseType = binary ? 'arraybuffer' : 'text';
    xhr.withCredentials = !d.anonymous;
    if (d.timeout > 0) xhr.timeout = d.timeout;
    if (d.overrideMimeType) { try { xhr.overrideMimeType(d.overrideMimeType); } catch (e) { /* ignore */ } }

    let hasContentType = false;
    for (const [name, value] of Object.entries(d.headers || {})) {
      if (value == null) continue;
      if (/^content-type$/i.test(name)) hasContentType = true;
      if (FORBIDDEN_HEADER.test(name)) overrides.set[name.toLowerCase()] = String(value);
      else { try { xhr.setRequestHeader(name, String(value)); } catch (e) { /* invalid header */ } }
    }
    if (d.data && d.data.ct && !hasContentType) xhr.setRequestHeader('Content-Type', d.data.ct);
    xhr.setRequestHeader(MARK, marker);
    headerOverrides.set(marker, overrides);

    const listen = new Set(d.listen || []);
    let bodySent = false;
    const snapshot = (extra) => {
      const r = { readyState: xhr.readyState, status: 0, statusText: '', responseHeaders: '', finalUrl: xhr.responseURL || d.url };
      if (xhr.readyState >= 2) {
        try { r.status = xhr.status; r.statusText = xhr.statusText; r.responseHeaders = xhr.getAllResponseHeaders(); } catch (e) { /* ignore */ }
      }
      if (xhr.readyState === 4 && !bodySent) {
        bodySent = true;
        r.mime = (xhr.getResponseHeader && xhr.getResponseHeader('content-type')) || '';
        if (binary) r.b64 = xhr.response ? b64FromBuffer(xhr.response) : '';
        else { try { r.text = xhr.responseText || ''; } catch (e) { r.text = ''; } }
      }
      return Object.assign(r, extra || {});
    };
    const cleanup = () => { hooks.done(); headerOverrides.delete(marker); };
    // v0.5.0: @connect is re-checked on the final URL after redirects. The request has already
    // been sent, but the script never sees the response: it gets an error instead.
    let blocked = '';
    xhr.addEventListener('readystatechange', () => {
      if (blocked || xhr.readyState < 2 || !hooks.allow) return;
      const fin = xhr.responseURL;
      if (fin && !hooks.allow(fin)) { blocked = fin; try { xhr.abort(); } catch (e) { /* ignore */ } }
    });
    const on = (name, always) => xhr.addEventListener(name, (e) => {
      if (blocked && name !== 'abort' && name !== 'loadend') return;
      if (!always && !listen.has(name)) return;
      const extra = name === 'progress' ? { loaded: e.loaded, total: e.total, lengthComputable: e.lengthComputable } : null;
      if (blocked) {
        const r = { readyState: 4, status: 0, statusText: 'Blocked by @connect rules: ' + blocked, responseHeaders: '', finalUrl: blocked, text: '' };
        if (name === 'abort') emit('error', r); else emit(name, r);
      } else emit(name, snapshot(extra));
      if (name === 'loadend') cleanup();
    });
    on('readystatechange', false);
    on('loadstart', false);
    on('progress', false);
    ['load', 'error', 'timeout', 'abort', 'loadend'].forEach((n) => on(n, true));

    hooks.register(xhr);
    try { xhr.send(decodeBody(d.data)); }
    catch (e) { cleanup(); hooks.fail(errMsg(e)); }
  },

  async setClipboard(data, type) {
    if (type === 'html' && typeof ClipboardItem !== 'undefined') {
      try {
        const text = new DOMParser().parseFromString(data, 'text/html').body.textContent || '';
        await navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([data], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' })
        })]);
        return true;
      } catch (e) { /* fall back to text */ }
    }
    try { await navigator.clipboard.writeText(data); return true; } catch (e) { /* fall back */ }
    const ta = document.createElement('textarea');
    ta.value = data;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('Clipboard write failed');
    return true;
  },

  /** Firefox downloads can't take data: URLs, so in-memory content goes through a blob URL. */
  localDownloadUrl(bytes, mime) {
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    return { url, release: () => URL.revokeObjectURL(url) };
  },

  // Firefox may refuse to let a page load blob: URLs made in the user-script sandbox, so
  // GM_getResourceURL keeps returning data: URLs unless the script asks for a blob.
  blobResources: false,

  /** Runs code in the page's own world past its CSP (GM_addElement fallback), where supported. */
  async execMainWorld(target, code) {
    if (!B.userScripts || typeof B.userScripts.execute !== 'function') {
      throw new Error('Firefox can\'t run page scripts past this site\'s Content Security Policy yet; GM_addStyle still works.');
    }
    await B.userScripts.execute({ target, js: [{ code }], world: 'MAIN', injectImmediately: true });
  },

  // The blocking listener below reads settingsCache on every request.
  async settingsChanged() {},

  async openExtensionSettings() {
    await B.tabs.create({ url: 'about:addons' });
    return true;
  }
};

B.webRequest.onBeforeSendHeaders.addListener((details) => {
  const headers = details.requestHeaders || [];
  const idx = headers.findIndex((h) => h.name.toLowerCase() === MARK.toLowerCase());
  if (idx < 0) return {};
  const marker = headers[idx].value;
  let out = headers.filter((_, i) => i !== idx);
  const o = headerOverrides.get(marker);
  if (!o) return { requestHeaders: out };
  if (o.anonymous) out = out.filter((h) => h.name.toLowerCase() !== 'cookie');
  if (!('origin' in o.set)) out = out.filter((h) => !(h.name.toLowerCase() === 'origin' && /^moz-extension:/i.test(h.value || '')));
  for (const [name, value] of Object.entries(o.set)) {
    out = out.filter((h) => h.name.toLowerCase() !== name);
    out.push({ name, value });
  }
  return { requestHeaders: out };
}, { urls: ['<all_urls>'], tabId: -1, types: ['xmlhttprequest'] }, ['blocking', 'requestHeaders']);

const FILE_PAGE_RE = new RegExp(FILE_PAGES.join('|'), 'i');
// Send .user.js navigations to the install page.
B.webRequest.onBeforeRequest.addListener((details) => {
  if (details.method !== 'GET' || details.tabId < 0) return {};
  if (settingsCache && !settingsCache.interceptInstalls) return {};
  if (FILE_PAGE_RE.test(details.url)) return {};   // v0.7.0 (B12)
  return { redirectUrl: INSTALL_PAGE + '?url=' + encodeURIComponent(details.url) };
}, { urls: ['*://*/*.user.js', '*://*/*.user.js?*'], types: ['main_frame'] }, ['blocking']);
