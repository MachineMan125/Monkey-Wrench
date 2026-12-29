/* Monkey Wrench — shared helpers for extension pages */
'use strict';

const UI = (() => {
  const B = browser;

  async function api(cmd, data) {
    const r = await B.runtime.sendMessage(Object.assign({ cmd }, data || {}));
    if (!r) throw new Error('No response from the background script');
    if (r.error) throw new Error(r.error);
    return r.result;
  }

  /** Tiny DOM builder: h('div', {class: 'x', onclick: fn}, 'text', child) */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'checked' || k === 'value' || k === 'disabled' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function sw(checked, onchange, label) {
    const input = h('input', { type: 'checkbox', checked, 'aria-label': label || 'Enabled' });
    input.addEventListener('change', () => onchange(input.checked, input));
    return h('label', { class: 'switch', title: label || '' }, input, h('span'));
  }

  function timeAgo(ts) {
    if (!ts) return 'never';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    const m = Math.round(s / 60); if (m < 60) return m + ' min ago';
    const hr = Math.round(m / 60); if (hr < 24) return hr + ' h ago';
    const d = Math.round(hr / 24); if (d < 30) return d + (d === 1 ? ' day ago' : ' days ago');
    return new Date(ts).toLocaleDateString();
  }

  /** `action` ({ label, run }) adds a button and keeps the message up longer. */
  function toast(msg, kind, action) {
    let box = document.getElementById('toasts');
    if (!box) { box = h('div', { id: 'toasts' }); document.body.append(box); }
    const t = h('div', { class: 'toast' + (kind === 'error' ? ' error' : '') }, msg);
    if (action) t.append(h('button', { class: 'btn sm toast-action', onclick: () => { t.remove(); action.run(); } }, action.label));
    box.append(t);
    setTimeout(() => t.remove(), action ? 15000 : kind === 'error' ? 7000 : 3200);
  }

  function applyTheme(pref) {
    const root = document.documentElement;
    if (pref === 'light' || pref === 'dark') root.dataset.theme = pref;
    else delete root.dataset.theme;
  }
  function isDark() {
    const t = document.documentElement.dataset.theme;
    if (t) return t === 'dark';
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function scriptIcon(s, size) {
    const letter = (s.name || '?').trim().charAt(0).toUpperCase() || '?';
    const fallback = h('div', { class: 'icon-fallback' }, letter);
    if (size) { fallback.style.width = fallback.style.height = size + 'px'; }
    if (!s.icon || !/^(https?:|data:image\/)/i.test(s.icon)) return fallback;
    const img = h('img', { class: 'icon-img', src: s.icon, alt: '', referrerpolicy: 'no-referrer' });
    if (size) { img.style.width = img.style.height = size + 'px'; }
    img.addEventListener('error', () => img.replaceWith(fallback));
    return img;
  }

  function summarizeRules(s) {
    const list = [].concat(s.match || [], s.include || []);
    if (!list.length) return 'All sites';
    const hosts = list.map((p) => {
      if (p === '<all_urls>' || p === '*' || p === '*://*/*' || p === 'http*://*/*' || p === 'http*://*') return 'All sites';
      const m = /^[^:]*:\/\/([^/]+)/.exec(p);
      if (m) return m[1];
      if (/^\/.*\/[a-z]*$/i.test(p)) return 'regex';
      return p;
    });
    const uniq = [...new Set(hosts)];
    if (uniq.includes('All sites')) return 'All sites';
    return uniq.length > 3 ? uniq.slice(0, 3).join(', ') + ` +${uniq.length - 3}` : uniq.join(', ');
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  const GRANT_INFO = {
    getvalue: 'Store data', setvalue: 'Store data', deletevalue: 'Store data', listvalues: 'Store data',
    getvalues: 'Store data', setvalues: 'Store data', deletevalues: 'Store data',
    addvaluechangelistener: 'Watch stored data', removevaluechangelistener: 'Watch stored data',
    addstyle: 'Add CSS to pages', addelement: 'Add elements to pages',
    xmlhttprequest: 'Make cross-site requests', download: 'Download files', openintab: 'Open tabs',
    notification: 'Show notifications', setclipboard: 'Write to clipboard',
    registermenucommand: 'Add menu commands', unregistermenucommand: 'Add menu commands',
    getresourcetext: 'Read bundled resources', getresourceurl: 'Read bundled resources', log: 'Log to console',
    gettab: 'Per-tab storage', savetab: 'Per-tab storage', gettabs: 'Per-tab storage',
    unsafewindow: 'Access page JavaScript (unsafeWindow)', 'window.close': 'Close its tab',
    'window.focus': 'Focus its tab', 'window.onurlchange': 'URL change events (single-page sites)'
  };

  /** Extension pages: tag <html> with the platform so .only-firefox / .only-chromium text shows. */
  const PLATFORM = /^chrome-extension:/.test(location.href) ? 'chromium' : 'firefox';
  document.documentElement.dataset.platform = PLATFORM;

  /*
   * v0.5.1: "Which scripts run on this URL, and why not?" Shared by the popup and the dashboard.
   * Returns every script in execution order with a status:
   *   runs | off (script switched off) | user (excluded by its "Never run on" list) |
   *   site (host disabled) | global (Monkey Wrench off) | nomatch (rules don't match the URL)
   */
  function explainUrl(state, rawUrl) {
    let u;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) ? rawUrl : 'https://' + rawUrl); } catch (e) { return null; }
    const web = /^(https?|file|ftp):$/.test(u.protocol);
    const host = u.hostname.toLowerCase();
    const siteOff = web && (state.settings.siteBlocklist || []).includes(host);
    const globalOn = state.settings.enabled !== false;
    const out = [];
    let n = 0;
    for (const s of state.scripts.slice().sort((a, b) => a.position - b.position)) {
      const mine = new Set((s.settings && s.settings.extraExcludes) || []);
      const base = Object.assign({}, s.rules, { exclude: (s.rules.exclude || []).filter((x) => !mine.has(x)) });
      let status;
      if (!web || !SKMeta.shouldRun(base, u.href)) status = 'nomatch';
      else if (!SKMeta.shouldRun(s.rules, u.href)) status = 'user';
      else if (!globalOn) status = 'global';
      else if (siteOff) status = 'site';
      else if (!s.enabled) status = 'off';
      else { status = 'runs'; n++; }
      out.push({ script: s, status, order: status === 'runs' ? n : 0 });
    }
    return { url: u.href, host, web, results: out };
  }
  const WHY = {
    off: 'script is switched off', user: 'excluded by its "Never run on" list', site: 'scripts are disabled on this site',
    global: 'Monkey Wrench is switched off', nomatch: "doesn't match this URL"
  };
  function renderExplain(box, info, showAll) {
    box.replaceChildren();
    if (!info) { box.append(h('div', { class: 'muted' }, 'Not a valid URL.')); return; }
    if (!info.web) { box.append(h('div', { class: 'muted' }, "Scripts can't run on this kind of page.")); return; }
    const shown = info.results.filter((r) => showAll || r.status !== 'nomatch');
    if (!shown.length) box.append(h('div', { class: 'muted' }, 'No installed script matches this URL.'));
    for (const r of shown) {
      const runs = r.status === 'runs';
      box.append(h('div', { style: 'padding:2px 0;' + (runs ? '' : 'opacity:.6') },
        h('b', {}, runs ? r.order + '. ' : '– '), r.script.name + (r.script.version ? ' v' + r.script.version : ''),
        runs ? null : h('span', { class: 'muted' }, '  (' + WHY[r.status] + ')')));
    }
    const hidden = info.results.length - info.results.filter((r) => r.status !== 'nomatch').length;
    if (!showAll && hidden) box.append(h('div', { class: 'muted', style: 'padding-top:4px' }, hidden + ' other script' + (hidden === 1 ? '' : 's') + " don't match."));
  }

  return { explainUrl, renderExplain, B, api, h, sw, timeAgo, toast, applyTheme, isDark, scriptIcon, summarizeRules, downloadBlob, GRANT_INFO, PLATFORM };
})();
