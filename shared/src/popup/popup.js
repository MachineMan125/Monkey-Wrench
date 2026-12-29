/* Monkey Wrench — toolbar popup */
/* global UI, SKMeta */
'use strict';

const { B, api, h, sw, toast, applyTheme, scriptIcon } = UI;
const EDITOR = B.runtime.getURL('src/editor/editor.html');
const DASHBOARD = B.runtime.getURL('src/dashboard/dashboard.html');
let tab = null;
let pageHost = '';          // hostname of the active tab ('' for non-web pages)
let siteBlocked = false;    // v0.5.0: all scripts disabled on this host
const sitePattern = () => '*://' + pageHost + '/*';

function markChanged() { document.getElementById('reloadbar').classList.remove('hidden'); }

function renderSite(state) {
  const box = document.getElementById('site');
  box.replaceChildren();
  if (!pageHost) return;
  siteBlocked = (state.settings.siteBlocklist || []).includes(pageHost);
  box.classList.toggle('blocked', siteBlocked);
  document.getElementById('scripts').classList.toggle('sections-blocked', siteBlocked);
  box.append(
    h('span', { class: 'slabel' }, siteBlocked ? 'All scripts are disabled on this site' : 'Scripts allowed on this site'),
    sw(!siteBlocked, async (on, input) => {
      try {
        const list = await api('siteBlock', { host: pageHost, blocked: !on });
        state.settings.siteBlocklist = list;
        renderSite(state); markChanged();
      } catch (e) { input.checked = !on; toast(e.message, 'error'); }
    }, 'Run scripts on ' + pageHost)
  );
}

async function open(url) {
  await B.tabs.create({ url });
  window.close();
}

/** Rules as if this popup's own "never on this site" excludes were absent, so an excluded
    script stays listed (dimmed) and can be allowed again from here. */
function withoutSiteExcludes(s) {
  const mine = new Set((s.settings && s.settings.extraExcludes) || []);
  return Object.assign({}, s.rules, { exclude: (s.rules.exclude || []).filter((x) => !mine.has(x) || x !== sitePattern()) });
}

/** v0.5.0: one-click "never run this script on this site" (adds or removes an exclude pattern). */
function neverBtn(s) {
  const pat = sitePattern();
  const isOn = () => ((s.settings && s.settings.extraExcludes) || []).includes(pat);
  const btn = h('button', { class: 'nev' + (isOn() ? ' on' : ''), type: 'button',
    title: isOn() ? 'Excluded on ' + pageHost + ' (click to allow again)' : 'Never run this script on ' + pageHost,
    'aria-label': 'Never run ' + s.name + ' on ' + pageHost }, '⊘');
  btn.addEventListener('click', async () => {
    const lists = { extraExcludes: isOn() ? { remove: [pat] } : { add: [pat] } };
    try {
      const sum = await api('scriptSettings', { id: s.id, lists });
      s.settings = sum.settings;
      btn.classList.toggle('on', isOn());
      btn.title = isOn() ? 'Excluded on ' + pageHost + ' (click to allow again)' : 'Never run this script on ' + pageHost;
      markChanged();
    } catch (e) { toast(e.message, 'error'); }
  });
  return btn;
}

function renderScripts(state) {
  const box = document.getElementById('scripts');
  box.replaceChildren();
  const url = tab && tab.url || '';
  const webPage = /^(https?|file|ftp):/i.test(url);
  const matching = webPage
    ? state.scripts.filter((s) => SKMeta.shouldRun(withoutSiteExcludes(s), url)).sort((a, b) => a.position - b.position)
    : [];

  box.append(h('h4', {}, 'Scripts for this page'));
  if (!webPage) { box.append(h('div', { class: 'empty' }, 'Scripts can\'t run on this kind of page.')); return; }
  if (!matching.length) { box.append(h('div', { class: 'empty' }, 'No installed scripts match this page.')); return; }

  for (const s of matching) {
    const excluded = !!pageHost && ((s.settings && s.settings.extraExcludes) || []).includes(sitePattern());
    const row = h('div', { class: 'srow' + (s.enabled && !excluded ? '' : ' off') },
      h('span', { class: 'spos', title: 'Execution order' }, s.position),
      scriptIcon(s, 20),
      h('a', { class: 'sname', href: '#', title: 'Edit ' + s.name, onclick: (e) => { e.preventDefault(); open(EDITOR + '?id=' + s.id); } }, s.name),
      h('span', { class: 'ver' }, s.version ? 'v' + s.version : ''),
      pageHost ? neverBtn(s) : null,
      sw(s.enabled, async (on, input) => {
        try { await api('setEnabled', { id: s.id, enabled: on }); row.classList.toggle('off', !on); markChanged(); }
        catch (e) { input.checked = !on; toast(e.message, 'error'); }
      }, 'Enable ' + s.name)
    );
    box.append(row);
  }
  box.append(h('div', { class: 'muted small', style: 'padding:4px 12px 0' }, 'Toggling takes effect when the page reloads.'));
}

/** v0.7.0 (R7): scripts that run only inside frames (embedded players, ads, widgets…). */
async function renderFrames(state) {
  const box = document.getElementById('frames');
  box.replaceChildren();
  if (!tab || !/^https?:/i.test(tab.url || '')) return;
  const urls = await api('frames', { tabId: tab.id }).catch(() => []);
  const rows = [];
  for (const s of state.scripts.slice().sort((a, b) => a.position - b.position)) {
    if (s.noframes || SKMeta.shouldRun(withoutSiteExcludes(s), tab.url)) continue;
    const hosts = [...new Set(urls.filter((u) => SKMeta.shouldRun(s.rules, u)).map((u) => new URL(u).hostname))]
      .filter((x) => !(state.settings.siteBlocklist || []).includes(x));
    if (!hosts.length) continue;
    const row = h('div', { class: 'srow' + (s.enabled ? '' : ' off') },
      h('span', { class: 'spos', title: 'Execution order' }, s.position), scriptIcon(s, 20),
      h('a', { class: 'sname', href: '#', title: 'Runs in: ' + hosts.join(', '), onclick: (e) => { e.preventDefault(); open(EDITOR + '?id=' + s.id); } }, s.name),
      h('span', { class: 'ver' }, hosts[0] + (hosts.length > 1 ? ` +${hosts.length - 1}` : '')),
      sw(s.enabled, async (on, input) => {
        try { await api('setEnabled', { id: s.id, enabled: on }); row.classList.toggle('off', !on); markChanged(); }
        catch (e) { input.checked = !on; toast(e.message, 'error'); }
      }, 'Enable ' + s.name));
    rows.push(row);
  }
  if (rows.length) box.append(h('h4', {}, 'Scripts in frames on this page'), ...rows);
}

async function renderMenus() {
  const box = document.getElementById('menus');
  box.replaceChildren();
  if (!tab) return;
  let groups = [];
  try { groups = await api('menus', { tabId: tab.id }); } catch (e) { return; }
  if (!groups.length) return;
  box.append(h('h4', {}, 'Commands'));
  const seen = new Set();
  for (const g of groups) {
    const key = g.scriptId + ':' + g.menus.map((m) => m.caption).join('|');
    if (seen.has(key)) continue; // same script in several frames with identical menus
    seen.add(key);
    if (groups.length > 1) box.append(h('div', { class: 'mgroup' }, g.name + (g.frameId ? ' (frame)' : '')));
    for (const m of g.menus) {
      box.append(h('button', {
        class: 'menu-btn', title: m.title || '',
        onclick: async () => {
          await api('runMenu', { instanceId: g.instanceId, id: m.id });
          if (m.autoClose) window.close();
        }
      }, m.caption, m.accessKey ? h('span', { class: 'key' }, m.accessKey.toUpperCase()) : null));
    }
  }
  // access keys
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
    // Typing in a text field (e.g. the URL checker) must not trigger menu commands.
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    for (const g of groups) {
      const m = g.menus.find((x) => x.accessKey && x.accessKey.toLowerCase() === e.key.toLowerCase());
      if (m) { api('runMenu', { instanceId: g.instanceId, id: m.id }).then(() => { if (m.autoClose) window.close(); }); return; }
    }
  });
}

(async () => {
  [tab] = await B.tabs.query({ active: true, currentWindow: true });
  const state = await api('state');
  applyTheme(state.settings.editorTheme);

  const global = document.getElementById('globalEnabled');
  global.checked = state.settings.enabled;
  global.addEventListener('change', async () => {
    try { await api('setGlobal', { enabled: global.checked }); markChanged(); }
    catch (e) { global.checked = !global.checked; toast(e.message, 'error'); }
  });

  if (!state.perms.api || !state.perms.hosts) {
    document.getElementById('setup').classList.remove('hidden');
    document.getElementById('btnSetup').addEventListener('click', () => open(DASHBOARD + '#welcome'));
  }

  try {
    const u = new URL(tab.url);
    document.getElementById('host').textContent = u.host || u.protocol;
    if (/^https?:$/.test(u.protocol)) pageHost = u.hostname.toLowerCase();
  } catch (e) { /* ignore */ }

  renderSite(state);
  renderScripts(state);

  // v0.5.1: URL checker on the toolbar button. Starts with this tab's URL; type any other URL to try it.
  const tBox = document.getElementById('tester'), tUrl = document.getElementById('testUrl'),
    tAll = document.getElementById('testAll'), tOut = document.getElementById('testResult'), tBtn = document.getElementById('btnTest');
  const runCheck = () => UI.renderExplain(tOut, UI.explainUrl(state, tUrl.value.trim()), tAll.checked);
  tBtn.addEventListener('click', () => {
    const open = tBox.classList.toggle('hidden') === false;
    tBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) { if (!tUrl.value) tUrl.value = (tab && tab.url) || ''; runCheck(); tUrl.focus(); tUrl.select(); }
  });
  tUrl.addEventListener('input', runCheck);
  tAll.addEventListener('change', runCheck);
  document.getElementById('btnReload').addEventListener('click', async () => {
    try { await B.tabs.reload(tab.id); } catch (e) { /* ignore */ }
    window.close();
  });
  renderMenus();
  renderFrames(state);

  document.getElementById('btnDash').addEventListener('click', () => open(DASHBOARD));
  document.getElementById('btnNew').addEventListener('click', () => open(EDITOR + '?new=1&url=' + encodeURIComponent(tab && tab.url || '')));
  document.getElementById('btnUpdates').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const r = await api('checkUpdates', {});
      const n = r.filter((x) => x.status === 'updated').length;
      const review = r.filter((x) => x.status === 'review').length;
      const parts = [n ? `Updated ${n} script${n === 1 ? '' : 's'}` : (review ? '' : 'All scripts are up to date')];
      if (review) parts.push(`${review} update${review === 1 ? ' asks' : 's ask'} for more access — review on the dashboard`);
      toast(parts.filter(Boolean).join('. '));
    } catch (err) { toast(err.message, 'error'); }
    btn.disabled = false; btn.textContent = 'Updates';
  });
})().catch((e) => toast(e.message, 'error'));
