/* Monkey Wrench — dashboard */
/* global UI, fflate */
'use strict';

const { B, api, h, sw, timeAgo, toast, applyTheme, scriptIcon, summarizeRules, downloadBlob, PLATFORM } = UI;
const EDITOR = B.runtime.getURL('src/editor/editor.html');
const INSTALL = B.runtime.getURL('src/install/install.html');

let state = null;
let query = '';
let sortMode = 'order';
try { sortMode = localStorage.getItem('mw.sort') || 'order'; } catch (e) { /* storage unavailable */ }
let dragId = null;

/* ------------------------------------------------------------- loading */

async function load() {
  state = await api('state');
  applyTheme(state.settings.editorTheme);
  document.getElementById('globalEnabled').checked = state.settings.enabled;
  document.getElementById('globalLabel').textContent = state.settings.enabled ? 'Enabled' : 'Paused';
  renderSetup();
  renderList();
  renderSettings();
  loadSync().catch((e) => toast(e.message, 'error'));
  loadSnaps().catch((e) => toast(e.message, 'error'));
}

/* --------------------------------------------- safety backups (v0.7.0, R1) */

async function loadSnaps() {
  const list = await api('safetyList');
  const box = document.getElementById('snapList');
  if (!list.length) { box.replaceChildren(h('span', { class: 'muted' }, 'None yet.')); return; }
  box.replaceChildren(...list.map((s) => h('div', { style: 'display:flex;align-items:center;gap:8px;padding:4px 0' },
    h('span', { style: 'flex:1' }, s.label, h('span', { class: 'muted' }, ` · ${timeAgo(s.at)} · ${s.count} script${s.count === 1 ? '' : 's'}`)),
    h('button', { class: 'btn sm', type: 'button', onclick: () => restoreSnap(s.at, s.kind) }, 'Restore'),
    h('button', { class: 'btn sm danger', type: 'button', onclick: async () => {
      if (!confirm('Delete this safety backup?')) return;
      try { await api('safetyDelete', { at: s.at }); await loadSnaps(); } catch (e) { toast(e.message, 'error'); }
    } }, 'Delete'))));
}
async function restoreSnap(at, kind) {
  if (!confirm(kind === 'push'
    ? 'Add the scripts from this old cloud copy back to this browser? Scripts with the same name are replaced; others stay.'
    : 'Put everything back the way it was in this safety backup? Scripts added since then are removed. The current state is saved first.')) return;
  toast('Restoring…');
  try {
    const r = await api('safetyRestore', { at });
    toast(`Restored ${r.restored} of ${r.total}.` + (r.errors.length ? '\n' + r.errors.join('\n') : ''), r.errors.length ? 'error' : '');
    await load();
  } catch (e) { toast(e.message, 'error'); }
}
/** "Undo" button for a message, when a safety backup was made. */
const undoAction = (at) => (at ? { label: 'Undo', run: () => restoreSnap(at) } : undefined);

/* ---------------------------------------------------------- setup banner */

function setupBanner(title, text, steps) {
  return h('div', { class: 'banner' },
    h('img', { src: '../../icons/icon-48.png', width: 40, height: 40, alt: '' }),
    h('div', {}, h('h3', {}, title), text, h('div', { class: 'steps' }, steps))
  );
}

function hostStep(p, numbered) {
  return p.hosts
    ? h('span', { class: 'step-done' }, '✓ Website access granted')
    : h('button', { class: 'btn primary', onclick: async () => {
      try { await B.permissions.request({ origins: ['<all_urls>'] }); } catch (e) { toast(e.message, 'error'); }
      setTimeout(load, 300);
    } }, (numbered ? '1. ' : '') + 'Allow access to websites');
}

/** Chromium hides the userScripts API until the user flips a switch on the extensions page. */
function chromiumMajor() {
  const m = /Chrom(?:e|ium)\/(\d+)/.exec(navigator.userAgent);
  return m ? Number(m[1]) : 0;
}
function pageSeesUserScripts() {
  try {
    const api = globalThis.chrome && globalThis.chrome['userScripts'];
    return !!(api && api.register);
  } catch (e) { return false; }
}
async function recheck() {
  try {
    const r = await api('recheck', { pageSeesApi: pageSeesUserScripts() });
    if (r.reloading) { toast('Restarting Monkey Wrench to finish setup…'); return; }
    if (!r.ok) toast('User scripts are still turned off for Monkey Wrench.', 'error');
    await load();
  } catch (e) { toast(e.message, 'error'); }
}

function renderSetup() {
  const box = document.getElementById('setup');
  const p = state.perms;
  box.replaceChildren();
  const ready = p.api && p.hosts && (PLATFORM !== 'chromium' || p.connect);
  if (ready) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');

  if (PLATFORM === 'chromium') {
    const steps = [hostStep(p, !p.hosts)];
    let text;
    if (!p.api) {
      const v = chromiumMajor();
      const toggle = h('li', {}, 'Turn on ', h('b', {}, 'Allow User Scripts'), ' (Chrome / Brave 138 and newer).');
      const dev = h('li', {}, 'On older versions, turn on ', h('b', {}, 'Developer mode'), ' at the top right of the extensions page instead.');
      text = h('div', {},
        h('p', {}, 'Chromium browsers keep user scripts switched off until you allow them for each extension. Scripts won\'t run until you do:'),
        h('ol', { class: 'setup-steps' },
          h('li', {}, 'Click ', h('b', {}, 'Open extension settings'), ' below (Monkey Wrench\'s details page).'),
          v && v < 138 ? dev : toggle,
          v && v < 138 ? toggle : dev,
          h('li', {}, 'Come back here and click ', h('b', {}, 'Check again'), '.')
        )
      );
      steps.push(
        h('button', { class: 'btn primary', onclick: () => api('openExtensionSettings').catch((e) => toast(e.message, 'error')) }, 'Open extension settings'),
        h('button', { class: 'btn', onclick: recheck }, 'Check again')
      );
    } else if (!p.connect) {
      text = h('p', {}, 'User scripts are allowed. Monkey Wrench needs a quick restart to start using them.');
      steps.push(h('button', { class: 'btn primary', onclick: recheck }, 'Restart Monkey Wrench'));
    } else {
      text = h('p', {}, 'Monkey Wrench needs access to websites to run scripts on them.');
    }
    box.append(setupBanner('Finish setting up Monkey Wrench', text, steps));
    return;
  }

  const usBtn = p.userScripts && p.api
    ? h('span', { class: 'step-done' }, '✓ User scripts allowed')
    : h('button', { class: 'btn primary', onclick: async () => {
      try {
        // Firefox requires the userScripts permission to be requested on its own.
        const ok = await B.permissions.request({ permissions: ['userScripts'] });
        if (!ok) toast('Permission was not granted.', 'error');
      } catch (e) { toast(e.message, 'error'); }
      setTimeout(load, 800);
    } }, (p.hosts ? '' : '2. ') + 'Allow user scripts');

  box.append(setupBanner('Finish setting up Monkey Wrench',
    h('p', {}, 'Firefox asks you to approve user scripts separately from installing the extension. Scripts won\'t run until both are allowed.'),
    [hostStep(p, true), usBtn]));
}

/* ------------------------------------------------------------ script list */

function matchesQuery(s) {
  if (!query) return true;
  const hay = [s.name, s.namespace, s.description, s.author, ...(s.match || []), ...(s.include || []), ...(s.tags || [])].join(' ').toLowerCase();
  return query.split(/\s+/).every((q) => hay.includes(q));
}

const SORTERS = {
  order: (a, b) => a.position - b.position,
  name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.position - b.position,
  updated: (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
  enabled: (a, b) => (b.enabled - a.enabled) || a.position - b.position
};

/** Drag-to-reorder only makes sense when the list shows every script in execution order. */
function canDrag() { return sortMode === 'order' && !query; }

function renderList() {
  const list = document.getElementById('list');
  list.replaceChildren();
  const scripts = state.scripts.filter(matchesQuery).sort(SORTERS[sortMode] || SORTERS.order);
  document.getElementById('orderHint').classList.toggle('hidden', state.scripts.length < 2);

  if (!state.scripts.length) {
    list.append(h('div', { class: 'empty' },
      h('h3', {}, 'No scripts yet'),
      h('p', {}, 'Open a .user.js link, write a new script, or import a backup.'),
      h('a', { class: 'btn', href: 'https://greasyfork.org/', target: '_blank', rel: 'noopener' }, 'Browse Greasy Fork')
    ));
    return;
  }
  if (!scripts.length) { list.append(h('div', { class: 'empty' }, 'No scripts match your search.')); return; }

  for (const s of scripts) list.append(renderRow(s));
}

function renderRow(s) {
  const chips = [];
  chips.push(h('span', {}, '⌖ ' + summarizeRules(s.rules || s)));
  chips.push(h('span', { title: new Date(s.updatedAt).toLocaleString() }, 'Updated ' + timeAgo(s.updatedAt)));
  if (s.world === 'MAIN') chips.push(h('span', { class: 'chip', title: 'Runs directly in the page (no GM APIs)' }, 'page'));
  if (s.runAt && s.runAt !== 'document-idle') chips.push(h('span', { class: 'chip' }, s.runAt.replace('document-', '@')));
  if (s.grants.includes('xmlhttprequest')) chips.push(h('span', { class: 'chip warn', title: 'Can make cross-site requests' }, 'XHR'));
  if (s.modified) chips.push(h('span', { class: 'chip accent', title: 'Edited locally; automatic updates are paused' }, 'edited'));
  if (s.settings && s.settings.autoUpdate === false) chips.push(h('span', { class: 'chip' }, 'no auto-update'));
  if (s.antifeature && s.antifeature.length) chips.push(h('span', { class: 'chip danger', title: s.antifeature.join(', ') }, 'antifeature'));

  const handle = h('span', {
    class: 'handle' + (canDrag() ? '' : ' off'),
    title: 'Drag to change execution order', 'aria-hidden': 'true'
  }, '⠿');
  const pos = h('input', {
    type: 'number', class: 'pos', min: 1, max: state.scripts.length, value: s.position,
    title: 'Execution order — type a new position and press Enter', 'aria-label': 'Execution order for ' + s.name
  });
  pos.addEventListener('change', () => {
    const n = parseInt(pos.value, 10);
    if (!Number.isFinite(n) || n === s.position) { pos.value = s.position; return; }
    moveTo(s.id, n);
  });
  pos.addEventListener('keydown', (e) => { if (e.key === 'Enter') pos.blur(); });

  const row = h('div', { class: 'row-script' + (s.enabled ? '' : ' disabled'), dataset: { id: s.id } },
    h('div', { class: 'order' }, handle, pos),
    sw(s.enabled, async (on, input) => {
      try {
        const updated = await api('setEnabled', { id: s.id, enabled: on });
        Object.assign(s, updated);
        row.classList.toggle('disabled', !on);
      } catch (e) { input.checked = !on; toast(e.message, 'error'); }
    }, 'Enable ' + s.name),
    scriptIcon(s),
    h('div', { class: 'info' },
      h('div', { class: 'title' },
        h('a', { class: 'name', href: EDITOR + '?id=' + s.id }, s.name),
        h('span', { class: 'muted small' }, s.version ? 'v' + s.version : ''),
        s.author ? h('span', { class: 'muted small' }, 'by ' + s.author) : null
      ),
      s.description ? h('div', { class: 'desc', title: s.description }, s.description) : null,
      h('div', { class: 'meta' }, chips),
      s.lastError ? h('div', { class: 'error' }, '⚠ ' + s.lastError) : null
    ),
    h('div', { class: 'actions' },
      s.homepage && /^https?:/i.test(s.homepage) ? h('a', { class: 'btn sm ghost', href: s.homepage, target: '_blank', rel: 'noopener', title: 'Homepage' }, 'Home') : null,
      s.updateURL ? h('button', { class: 'btn sm ghost', title: 'Check this script for updates', onclick: (e) => checkUpdates([s.id], e.currentTarget, s.modified) }, 'Update') : null,
      h('button', { class: 'btn sm ghost', title: 'Save this script as a .user.js file', onclick: () => exportScripts([s]) }, 'Save'),
      h('a', { class: 'btn sm', href: EDITOR + '?id=' + s.id }, 'Edit'),
      h('button', { class: 'btn sm danger', onclick: () => removeScript(s) }, 'Delete')
    )
  );
  if (canDrag()) wireDrag(row, handle, s);
  return row;
}

/* ------------------------------------------------------- execution order */

function orderedIds() {
  return state.scripts.slice().sort(SORTERS.order).map((x) => x.id);
}

async function applyOrder(ids, movedId) {
  try {
    state.scripts = await api('reorder', { ids });
    renderList();
    const moved = state.scripts.find((x) => x.id === movedId);
    if (moved) toast(`${moved.name} now runs #${moved.position}`);
  } catch (e) {
    toast(e.message, 'error');
    renderList();
  }
}

function moveTo(id, position) {
  const ids = orderedIds().filter((x) => x !== id);
  const at = Math.max(0, Math.min(ids.length, position - 1));
  ids.splice(at, 0, id);
  return applyOrder(ids, id);
}

function clearDropMarks() {
  document.querySelectorAll('.drop-before, .drop-after').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
}

function wireDrag(row, handle, s) {
  // Only the handle starts a drag, so text in the row stays selectable.
  handle.addEventListener('mousedown', () => { row.draggable = true; });
  row.addEventListener('mouseup', () => { row.draggable = false; });
  row.addEventListener('dragstart', (e) => {
    dragId = s.id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-mw-script', s.id);
    row.classList.add('dragging');
  });
  row.addEventListener('dragend', () => {
    dragId = null;
    row.draggable = false;
    row.classList.remove('dragging');
    clearDropMarks();
  });
  row.addEventListener('dragover', (e) => {
    if (!dragId || dragId === s.id) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const r = row.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    clearDropMarks();
    row.classList.add(after ? 'drop-after' : 'drop-before');
  });
  row.addEventListener('drop', (e) => {
    if (!dragId || dragId === s.id) return;
    e.preventDefault();
    e.stopPropagation();
    const after = row.classList.contains('drop-after');
    const moving = dragId;
    clearDropMarks();
    const ids = orderedIds().filter((x) => x !== moving);
    const idx = ids.indexOf(s.id) + (after ? 1 : 0);
    ids.splice(idx, 0, moving);
    applyOrder(ids, moving);
  });
}

async function removeScript(s) {
  if (!confirm(`Delete "${s.name}"? Its stored values are deleted too.`)) return;
  try {
    await api('delete', { id: s.id });
    state.scripts = state.scripts.filter((x) => x.id !== s.id);
    renderList();
    toast(`Deleted ${s.name}`);
  } catch (e) { toast(e.message, 'error'); }
}

async function checkUpdates(ids, btn, modified) {
  let force = false;
  if (ids && modified) force = confirm('This script was edited locally. Overwrite your edits if a newer version exists?');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  try {
    let results = await api('checkUpdates', { ids, force });
    // v0.6.0: updates that ask for more access are installed only after an OK.
    const review = results.filter((r) => r.status === 'review');
    if (review.length) {
      const text = review.map((r) => `${r.name} ${r.version || '?'} → ${r.remoteVersion}:\n  • ${r.changes.join('\n  • ')}`).join('\n\n');
      if (confirm(`${review.length === 1 ? 'This update asks' : 'These updates ask'} for more than the installed version:\n\n${text}\n\nInstall ${review.length === 1 ? 'it' : 'them'}?`)) {
        const again = await api('checkUpdates', { ids: review.map((r) => r.id), force, acceptChanges: true });
        const byId = new Map(again.map((r) => [r.id, r]));
        results = results.map((r) => byId.get(r.id) || r);
      }
    }
    const updated = results.filter((r) => r.status === 'updated');
    const errors = results.filter((r) => r.status === 'error');
    const held = results.filter((r) => r.status === 'modified');
    const waiting = results.filter((r) => r.status === 'review');
    const lines = [];
    if (waiting.length) lines.push('Not installed (needs your OK): ' + waiting.map((r) => `${r.name} ${r.remoteVersion}`).join(', '));
    if (updated.length) lines.push('Updated: ' + updated.map((r) => `${r.name} → ${r.remoteVersion}`).join(', '));
    if (held.length) lines.push('Skipped (edited locally): ' + held.map((r) => `${r.name} (${r.remoteVersion} available)`).join(', '));
    if (errors.length) lines.push('Failed: ' + errors.map((r) => `${r.name}: ${r.error}`).join('; '));
    if (!lines.length) lines.push(results.length ? 'Everything is up to date.' : 'No scripts have an update URL.');
    toast(lines.join('\n'), errors.length && !updated.length ? 'error' : '');
    await load();
  } catch (e) { toast(e.message, 'error'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
}

/* --------------------------------------------------------- import/export */

const td = new TextDecoder('utf-8');

/** Violentmonkey stores values as type-prefixed strings. */
function vmValue(v) {
  if (typeof v !== 'string' || !v) return v;
  const t = v[0], rest = v.slice(1);
  try {
    if (t === 's') return rest;
    if (t === 'n') return Number(rest);
    if (t === 'b') return rest === 'true';
    if (t === 'o') return JSON.parse(rest);
    if (t === 'u') return undefined;
    return JSON.parse(v);
  } catch (e) { return v; }
}

/** Where a script was installed from, so it keeps updating even without an @updateURL. */
function linkOrNone(u) { return /^https?:\/\//i.test(u || '') ? String(u).split('#')[0] : undefined; }

function readZip(u8) {
  const files = fflate.unzipSync(u8);
  const text = (name) => (files[name] ? td.decode(files[name]) : null);
  const json = (name) => { const t = text(name); if (t == null) return null; try { return JSON.parse(t); } catch (e) { return null; } };

  const ours = json('monkeywrench-backup.json');
  if (ours && ours.format === 'monkeywrench-backup') return { items: ours.scripts || [], settings: ours.settings };

  const vm = json('violentmonkey');
  const items = [];
  for (const name of Object.keys(files)) {
    if (!/\.user\.js$/i.test(name)) continue;
    const base = name.replace(/\.user\.js$/i, '');
    const item = { code: text(name), name: base };
    // Tampermonkey zip: <name>.options.json / <name>.storage.json
    const tmStore = json(base + '.storage.json');
    if (tmStore) item.values = tmStore.data || tmStore;
    const tmOpts = json(base + '.options.json');
    if (tmOpts) {
      const en = tmOpts.enabled != null ? tmOpts.enabled : tmOpts.settings && tmOpts.settings.enabled;
      if (en != null) item.enabled = !!en;
      item.originUrl = linkOrNone(tmOpts.meta && tmOpts.meta.file_url);   // v0.7.0 (R9)
    }
    // Violentmonkey zip: single "violentmonkey" JSON with config and values
    if (vm && vm.scripts && vm.scripts[base]) {
      const info = vm.scripts[base];
      if (info.config && info.config.enabled != null) item.enabled = !!info.config.enabled;
      item.originUrl = linkOrNone(info.custom && info.custom.lastInstallURL);
      if (info.config && info.config.shouldUpdate != null) item.settings = { autoUpdate: !!info.config.shouldUpdate };
      const uri = info.props && info.props.uri;
      if (uri && vm.values && vm.values[uri]) {
        item.values = {};
        for (const [k, v] of Object.entries(vm.values[uri])) {
          const dv = vmValue(v);
          if (dv !== undefined) item.values[k] = dv;
        }
      }
    }
    items.push(item);
  }
  return { items };
}

function readJson(text) {
  const data = JSON.parse(text);
  if (data && data.format === 'monkeywrench-backup') return { items: data.scripts || [], settings: data.settings };
  // Tampermonkey "export to file" JSON
  if (data && Array.isArray(data.scripts)) {
    return {
      items: data.scripts.map((s) => {
        let code = s.source || s.code || '';
        if (code && !/==UserScript==/.test(code)) {
          try { code = td.decode(Uint8Array.from(atob(code), (c) => c.charCodeAt(0))); } catch (e) { /* leave as is */ }
        }
        return { code, name: s.name, enabled: s.enabled !== false, originUrl: linkOrNone(s.file_url), values: (s.storage && (s.storage.data || s.storage)) || undefined };
      })
    };
  }
  throw new Error('Unrecognized JSON file');
}

async function importFiles(files) {
  const items = [];
  let settings = null;
  for (const f of files) {
    try {
      if (/\.zip$/i.test(f.name)) {
        const r = readZip(new Uint8Array(await f.arrayBuffer()));
        items.push(...r.items);
        if (r.settings) settings = r.settings;
      } else if (/\.json$/i.test(f.name) || (/\.txt$/i.test(f.name) && /^\s*\{/.test(await f.slice(0, 64).text()))) {
        const r = readJson(await f.text());
        items.push(...r.items);
        if (r.settings) settings = r.settings;
      } else {
        items.push({ code: await f.text(), name: f.name });
      }
    } catch (e) {
      toast(`${f.name}: ${e.message}`, 'error');
    }
  }
  if (!items.length) { toast('Nothing to import.', 'error'); return; }
  if (settings && !confirm('This backup includes Monkey Wrench settings. Apply them too?')) settings = null;
  toast(`Importing ${items.length} script${items.length === 1 ? '' : 's'}…`);
  try {
    const { results, undo } = await api('import', { items, settings });
    const ok = results.filter((r) => r.ok), bad = results.filter((r) => !r.ok);
    let msg = `Imported ${ok.length} of ${results.length}.`;
    if (bad.length) msg += '\n' + bad.map((r) => `${r.name}: ${r.error}`).join('\n');
    const warned = ok.filter((r) => r.warning);
    if (warned.length) msg += '\n' + warned.map((r) => `${r.name}: ${r.warning}`).join('\n');
    toast(msg, bad.length && !ok.length ? 'error' : '', undoAction(ok.length ? undo : null));
    await load();
  } catch (e) { toast(e.message, 'error'); }
}

/** A file name every system accepts, and that `used` doesn't hold yet (case-insensitive). */
function fileBase(text, used) {
  const base = String(text || 'script').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80) || 'script';
  let name = base, n = 2;
  while (used.has(name.toLowerCase())) name = `${base} (${n++})`;
  used.add(name.toLowerCase());
  return name;
}
/** The local date (v0.7.0, B25), not the UTC one. */
function dateStamp() {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

async function exportAll() {
  try {
    const backup = await api('export');
    const enc = new TextEncoder();
    const files = { 'monkeywrench-backup.json': enc.encode(JSON.stringify(backup, null, 2)) };
    const used = new Set();
    for (const s of backup.scripts) {
      files[`${fileBase(s.name, used)}.user.js`] = enc.encode(s.code);
    }
    const zip = fflate.zipSync(files, { level: 6 });
    downloadBlob(new Blob([zip], { type: 'application/zip' }), `monkeywrench-backup-${dateStamp()}.zip`);
  } catch (e) { toast(e.message, 'error'); }
}

/* ---- v0.8.0: plain .user.js files, for computers that can't sync ---- */

/** { script id: updatedAt of the copy last exported }. Kept in this browser only. */
function exportedTimes() {
  try { return JSON.parse(localStorage.getItem('mw.exported')) || {}; } catch (e) { return {}; }
}
function rememberExported(recs) {
  try {
    const times = exportedTimes();
    for (const r of recs) times[r.id] = r.updatedAt;
    const live = new Set(state.scripts.map((s) => s.id));
    for (const id of Object.keys(times)) if (!live.has(id)) delete times[id];
    localStorage.setItem('mw.exported', JSON.stringify(times));
  } catch (e) { /* storage unavailable: everything counts as changed */ }
}

/** One script is saved as a .user.js file, several as a .zip in execution order. */
async function exportScripts(scripts) {
  try {
    const recs = [];
    for (const s of scripts.slice().sort(SORTERS.order)) recs.push((await api('getScript', { id: s.id })).rec);
    const used = new Set();
    const nameOf = (r) => fileBase(r.meta.name + (r.meta.version ? '-' + r.meta.version : ''), used) + '.user.js';
    if (recs.length === 1) {
      downloadBlob(new Blob([recs[0].code], { type: 'text/javascript' }), nameOf(recs[0]));
    } else {
      const enc = new TextEncoder();
      const files = {};
      for (const r of recs) files[nameOf(r)] = enc.encode(r.code);
      downloadBlob(new Blob([fflate.zipSync(files, { level: 6 })], { type: 'application/zip' }), `monkeywrench-scripts-${dateStamp()}.zip`);
    }
    rememberExported(recs);
    toast(recs.length === 1 ? `Exported ${recs[0].meta.name}` : `Exported ${recs.length} scripts`);
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

function openExportDialog() {
  if (!state) return;
  if (!state.scripts.length) { toast('There are no scripts to export.', 'error'); return; }
  const times = exportedTimes();
  const rows = state.scripts.slice().sort(SORTERS.order).map((s) => {
    const box = h('input', { type: 'checkbox', checked: true });
    const changed = times[s.id] !== s.updatedAt;
    const note = !changed ? '' : times[s.id] ? 'changed' : 'not exported yet';
    return { s, box, changed, el: h('label', {}, box,
      h('span', { class: 'export-name' }, s.name, h('span', { class: 'muted small' }, s.version ? ' v' + s.version : '')),
      h('span', { class: 'muted small' }, note)) };
  });
  const go = document.getElementById('exportGo');
  const picked = () => rows.filter((r) => r.box.checked).map((r) => r.s);
  const refresh = () => {
    const n = picked().length;
    go.disabled = !n;
    go.textContent = n === 1 ? 'Save 1 script' : `Save ${n} scripts`;
  };
  const pick = (test) => { for (const r of rows) r.box.checked = test(r); refresh(); };
  const changedCount = rows.filter((r) => r.changed).length;
  const changedBtn = document.getElementById('exportChangedBtn');
  changedBtn.textContent = `Changed since last export (${changedCount})`;
  changedBtn.disabled = !changedCount;
  changedBtn.onclick = () => pick((r) => r.changed);
  document.getElementById('exportAllBtn').onclick = () => pick(() => true);
  document.getElementById('exportNoneBtn').onclick = () => pick(() => false);
  const list = document.getElementById('exportList');
  list.replaceChildren(...rows.map((r) => r.el));
  list.onchange = refresh;
  const dialog = document.getElementById('exportDialog');
  go.onclick = async () => {
    go.disabled = true;
    if (await exportScripts(picked())) dialog.close(); else refresh();
  };
  refresh();
  dialog.showModal();
}

/* ------------------------------------------------------------- settings */

/* v0.5.0: hosts where every script is disabled (managed from the popup; removable here). */
function renderSiteBlocks() {
  const box = document.getElementById('siteBlockList');
  box.replaceChildren();
  const list = (state.settings.siteBlocklist || []).slice().sort();
  if (!list.length) { box.append(h('span', { class: 'muted' }, 'None.')); return; }
  for (const host of list) {
    box.append(h('div', { style: 'display:flex;align-items:center;gap:8px;padding:3px 0' },
      h('code', { style: 'flex:1' }, host),
      h('button', { class: 'btn sm', type: 'button', onclick: async () => {
        try { state.settings.siteBlocklist = await api('siteBlock', { host, blocked: false }); renderSiteBlocks(); toast('Scripts allowed again on ' + host); }
        catch (e) { toast(e.message, 'error'); }
      } }, 'Allow again')));
  }
}

/* v0.5.1: which scripts would run on a URL, and why not (shared with the toolbar popup). */
function testUrl() {
  const out = document.getElementById('testResult');
  const raw = document.getElementById('testUrl').value.trim();
  if (!raw) { out.replaceChildren(); return; }
  UI.renderExplain(out, UI.explainUrl(state, raw), document.getElementById('testAll').checked);
}
document.getElementById('testAll').addEventListener('change', testUrl);
document.getElementById('testUrl').addEventListener('input', testUrl);

function renderSettings() {
  const form = document.getElementById('settingsForm');
  const s = state.settings;
  for (const el of form.elements) {
    if (!el.name || !(el.name in s)) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else el.value = String(s[el.name]);
  }
  renderSiteBlocks();
  document.getElementById('lastCheck').textContent = 'Last checked: ' + timeAgo(s.lastUpdateCheck);
  const p = state.perms;
  document.getElementById('platformInfo').textContent = [
    'v' + state.version,
    p.api ? 'userScripts API ✓' : 'userScripts API ✗',
    p.connect ? 'live channel ✓' : 'live channel ✗ (menus & live values limited)',
    p.messaging ? 'messaging ✓' : 'messaging ✗'
  ].join(' · ');
}

async function saveSetting(el) {
  const val = el.type === 'checkbox' ? el.checked : (el.tagName === 'SELECT' && /^\d+$/.test(el.value) ? Number(el.value) : el.value);
  try {
    state.settings = await api('saveSettings', { settings: { [el.name]: val } });
    if (el.name === 'editorTheme') applyTheme(val);
    toast('Saved');
  } catch (e) { toast(e.message, 'error'); }
}


/* ------------------------------------------------------------------ sync */

const $ = (id) => document.getElementById(id);
const PROVIDER_LABEL = { off: 'Off', firefox: PLATFORM === 'chromium' ? 'browser sync' : 'Firefox Sync', gdrive: 'Google Drive', webdav: 'WebDAV' };
if (PLATFORM === 'chromium') {
  document.getElementById('bsLabel').textContent = 'Browser sync';
  document.getElementById('bsDesc').textContent = 'Uses the Google account signed in to this browser. No setup, 100 KB limit.';
}
let syncState = null;

async function loadSync() {
  syncState = await api('syncState');
  renderSync();
}

function resultLines(r) {
  const parts = [];
  if (r.pulled.length) parts.push('↓ Received: ' + r.pulled.join(', '));
  if (r.pushed.length) parts.push('↑ Sent: ' + r.pushed.join(', '));
  if (r.deletedHere.length) parts.push('Removed here: ' + r.deletedHere.join(', '));
  if (r.deletedThere.length) parts.push('Removed elsewhere: ' + r.deletedThere.join(', '));
  return parts;
}

/*
 * v0.7.0 (B20): this page redraws whenever anything changes, so fields someone is typing in
 * are left alone until they are saved.
 */
const typed = new Set();
['gdClientId', 'wdUrl', 'wdUser', 'wdPass', 'optDevice'].forEach((id) => $(id).addEventListener('input', () => typed.add(id)));
function fill(id, value) { if (!typed.has(id)) $(id).value = value; }

function renderSync() {
  if (!syncState) return;
  const c = syncState.config;
  const on = c.provider !== 'off';
  document.querySelectorAll('input[name="provider"]').forEach((r) => {
    r.checked = r.value === c.provider;
    if (r.value === 'firefox') r.disabled = !syncState.firefoxAvailable;
  });
  document.querySelectorAll('.pane-provider').forEach((p) => p.classList.toggle('hidden', p.dataset.for !== c.provider));
  document.querySelectorAll('.pane-on').forEach((p) => p.classList.toggle('hidden', !on));
  $('btnSyncNow').disabled = !on || syncState.running || (c.provider === 'gdrive' && !syncState.gdriveConnected);

  fill('gdClientId', c.gdrive.clientId || '');
  $('gdRedirect').textContent = syncState.redirectUrl || '(not available in this browser)';
  $('gdState').textContent = syncState.gdriveConnected ? '✓ Connected to Google Drive' : (c.gdrive.clientId ? 'Not connected yet' : 'Add your client ID first (see below)');
  $('btnGdConnect').disabled = !c.gdrive.clientId;
  $('btnGdConnect').textContent = syncState.gdriveConnected ? 'Reconnect' : 'Connect Google Drive';
  $('btnGdDisconnect').classList.toggle('hidden', !syncState.gdriveConnected);
  if (c.provider === 'gdrive' && !c.gdrive.clientId) $('gdGuide').open = true;

  fill('wdUrl', c.webdav.url || '');
  fill('wdUser', c.webdav.username || '');
  fill('wdPass', '');
  $('wdPass').placeholder = c.webdav.hasPassword ? '•••••••• (saved)' : '';

  $('optValues').checked = !!c.syncValues;
  $('optSettings').checked = !!c.syncSettings;
  $('optAuto').checked = !!c.autoSync;
  $('optInterval').value = String(c.intervalMinutes || 30);
  $('optInterval').disabled = !c.autoSync;
  fill('optDevice', c.deviceName || '');

  const r = c.lastResult;
  let status = on ? `Using ${PROVIDER_LABEL[c.provider]}. ` : 'Sync is off. Pick where to keep the synced copy.';
  if (on) status += c.lastSync ? `Last synced ${timeAgo(c.lastSync)}.` : 'Not synced yet.';
  if (on && r && r.failed) status += ' The last attempt failed.';
  if (c.provider === 'webdav' && syncState.insecureWebdav) status += ' Warning: this WebDAV address uses plain http, so your password and scripts travel unencrypted.';
  $('syncStatus').textContent = status;

  const box = $('syncResult');
  box.replaceChildren();
  box.classList.add('hidden');
  box.classList.remove('bad');
  if (on && r && r.provider === c.provider || on && r && r.failed) {
    box.classList.remove('hidden');
    if (r.failed) {
      box.classList.add('bad');
      box.append(h('b', {}, 'Sync failed: '), r.errors[0] || 'unknown error');
    } else {
      const lines = resultLines(r);
      box.append(h('div', {}, h('b', {}, `Last sync (${timeAgo(r.at)}): `), lines.length ? '' : 'everything was already in sync.'));
      if (lines.length) box.append(h('ul', {}, lines.map((l) => h('li', {}, l))));
      if (r.errors.length) box.append(h('div', { class: 'muted' }, 'Couldn\'t sync:'), h('ul', {}, r.errors.map((e) => h('li', {}, e))));
      if (r.notes.length) box.append(h('ul', { class: 'muted' }, r.notes.map((n) => h('li', {}, n))));
    }
  }
}

async function saveSync(patch, quiet) {
  try {
    syncState = await api('syncSaveConfig', { patch });
    if (patch.gdrive) typed.delete('gdClientId');
    if (patch.webdav) ['wdUrl', 'wdUser', 'wdPass'].forEach((id) => typed.delete(id));
    if ('deviceName' in patch) typed.delete('optDevice');
    renderSync();
    if (!quiet) toast('Saved');
  } catch (e) { toast(e.message, 'error'); }
}

async function runSyncUI(mode) {
  const btn = $('btnSyncNow');
  btn.disabled = true;
  btn.textContent = 'Syncing…';
  try {
    const r = await api('syncNow', { mode });
    if (r.failed) toast('Sync failed: ' + r.errors[0], 'error');
    else {
      const lines = resultLines(r);
      toast(lines.length ? lines.join('\n') : 'Everything is in sync.', '', undoAction(r.undo));
    }
    await load();
  } catch (e) { toast(e.message, 'error'); }
  finally {
    btn.textContent = 'Sync now';
    await loadSync().catch(() => {});
  }
}

document.querySelectorAll('input[name="provider"]').forEach((radio) => radio.addEventListener('change', () => {
  if (radio.checked) saveSync({ provider: radio.value }, true);
}));
$('btnSyncNow').addEventListener('click', () => runSyncUI('merge'));
$('btnGdSave').addEventListener('click', () => saveSync({ gdrive: { clientId: $('gdClientId').value.trim() } }));
$('btnGdConnect').addEventListener('click', async () => {
  const id = $('gdClientId').value.trim();
  if (id !== (syncState.config.gdrive.clientId || '')) await saveSync({ gdrive: { clientId: id } }, true);
  try {
    syncState = await api('syncConnectGoogle');
    renderSync();
    toast('Connected to Google Drive');
    runSyncUI('merge');
  } catch (e) { toast(e.message, 'error'); }
});
$('btnGdDisconnect').addEventListener('click', async () => {
  try { syncState = await api('syncDisconnectGoogle'); renderSync(); toast('Disconnected'); }
  catch (e) { toast(e.message, 'error'); }
});
$('btnCopyRedirect').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('gdRedirect').textContent); toast('Copied'); }
  catch (e) { toast('Select the address and copy it manually.', 'error'); }
});
$('btnWdSave').addEventListener('click', () => {
  const url = $('wdUrl').value.trim();
  if (url && !/^https?:\/\//i.test(url)) { toast('The folder URL must start with https://', 'error'); return; }
  if (/^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.|\[::1\])/i.test(url) &&
      !confirm('This address uses plain http. Your WebDAV password and your scripts would travel unencrypted, readable by anyone on the network.\n\nUse it anyway? (https is strongly recommended.)')) return;
  saveSync({ webdav: { url, username: $('wdUser').value.trim(), password: $('wdPass').value } });
});
$('optValues').addEventListener('change', (e) => saveSync({ syncValues: e.target.checked }, true));
$('optSettings').addEventListener('change', (e) => saveSync({ syncSettings: e.target.checked }, true));
$('optAuto').addEventListener('change', (e) => saveSync({ autoSync: e.target.checked }, true));
$('optInterval').addEventListener('change', (e) => saveSync({ intervalMinutes: Number(e.target.value) }, true));
$('optDevice').addEventListener('change', (e) => saveSync({ deviceName: e.target.value.trim() }, true));
$('btnPull').addEventListener('click', () => {
  if (confirm('Make this browser match the cloud copy?\n\nScripts that exist only in this browser will be removed, and anything that differs is replaced with the cloud version.')) runSyncUI('pull');
});
$('btnPush').addEventListener('click', () => {
  if (confirm('Make the cloud copy match this browser?\n\nScripts that exist only in the cloud will be removed from it, so other browsers will drop them on their next sync.')) runSyncUI('push');
});
$('btnResetCloud').addEventListener('click', async () => {
  if (!confirm('Delete the cloud copy? Scripts in your browsers are not affected; the next sync uploads a fresh copy.')) return;
  try { await api('syncResetCloud'); toast('Cloud copy deleted'); await loadSync(); }
  catch (e) { toast(e.message, 'error'); }
});

/* --------------------------------------------------------------- wiring */

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'view-' + name));
}

document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  showTab(t.dataset.tab);
  history.replaceState(null, '', '#' + t.dataset.tab);
}));

document.getElementById('globalEnabled').addEventListener('change', async (e) => {
  try {
    await api('setGlobal', { enabled: e.target.checked });
    document.getElementById('globalLabel').textContent = e.target.checked ? 'Enabled' : 'Paused';
  } catch (err) { e.target.checked = !e.target.checked; toast(err.message, 'error'); }
});

const sortSel = document.getElementById('sort');
sortSel.value = SORTERS[sortMode] ? sortMode : 'order';
sortSel.addEventListener('change', () => {
  sortMode = sortSel.value;
  try { localStorage.setItem('mw.sort', sortMode); } catch (e) { /* ignore */ }
  renderList();
});

document.getElementById('search').addEventListener('input', (e) => {
  query = e.target.value.trim().toLowerCase();
  renderList();
});

document.getElementById('btnNew').addEventListener('click', () => B.tabs.create({ url: EDITOR + '?new=1' }));
document.getElementById('btnImport').addEventListener('click', () => document.getElementById('fileInput').click());
document.getElementById('fileInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) importFiles(files);
});
document.getElementById('btnExport').addEventListener('click', exportAll);
document.getElementById('btnExportScripts').addEventListener('click', openExportDialog);
document.getElementById('exportCancel').addEventListener('click', () => document.getElementById('exportDialog').close());
// v0.6.0: review a local .user.js on the install page instead of installing it blind.
document.getElementById('btnLocal').addEventListener('click', () => document.getElementById('localInput').click());
document.getElementById('localInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const key = await api('stashInstall', { code: await f.text(), name: f.name });
    B.tabs.create({ url: INSTALL + '?stash=' + encodeURIComponent(key) });
  } catch (err) { toast(err.message, 'error'); }
});
document.getElementById('btnUpdates').addEventListener('click', (e) => checkUpdates(null, e.currentTarget));

const urlDialog = document.getElementById('urlDialog');
document.getElementById('btnUrl').addEventListener('click', () => {
  document.getElementById('urlInput').value = '';
  urlDialog.showModal();
});
urlDialog.addEventListener('close', () => {
  const url = document.getElementById('urlInput').value.trim();
  if (urlDialog.returnValue === 'ok' && /^https?:\/\//i.test(url)) {
    B.tabs.create({ url: INSTALL + '?url=' + encodeURIComponent(url) });
  }
});

document.getElementById('settingsForm').addEventListener('change', (e) => { if (e.target.name) saveSetting(e.target); });
document.getElementById('btnResync').addEventListener('click', async (e) => {
  e.currentTarget.disabled = true;
  try { await api('resync'); toast('All scripts re-registered.'); await load(); }
  catch (err) { toast(err.message, 'error'); }
  finally { e.currentTarget.disabled = false; }
});

// drag & drop import
let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer && e.dataTransfer.types || [])].includes('Files')) return;
  dragDepth++; document.body.classList.add('dragging');
});
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const files = [...(e.dataTransfer && e.dataTransfer.files || [])];
  if (files.length) importFiles(files);
});

// keep in sync with changes from other tabs/pages
let reloadTimer = null;
function reloadSoon() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    // Not in the middle of a drag or while a position is being typed.
    if (dragId || (document.activeElement && document.activeElement.classList.contains('pos'))) { reloadSoon(); return; }
    load().catch(() => {});
  }, 300);
}
B.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.syncConfig || changes.snaps) { reloadSoon(); return; }
  if (Object.keys(changes).some((k) => k === 'index' || k === 'settings' || k.startsWith('script:'))) {
    reloadSoon();
  }
});
B.permissions.onAdded.addListener(() => setTimeout(load, 500));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && PLATFORM === 'chromium' && state && !(state.perms.api && state.perms.connect)) {
    if (pageSeesUserScripts()) recheck(); else load().catch(() => {});
  }
});

const initial = location.hash.replace('#', '');
showTab(['settings', 'help', 'sync'].includes(initial) ? initial : 'scripts');
load().then(() => {
  // Opened from the "updates need your OK" notification
  if (initial === 'updates') { history.replaceState(null, '', '#scripts'); checkUpdates(null, document.getElementById('btnUpdates')); }
}).catch((e) => toast(e.message, 'error'));
