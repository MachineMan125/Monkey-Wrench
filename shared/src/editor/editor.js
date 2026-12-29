/* Monkey Wrench — script editor */
/* global UI, SKMeta, CodeMirror, acorn */
'use strict';

const { B, api, h, toast, applyTheme, isDark, timeAgo, GRANT_INFO } = UI;
const params = new URLSearchParams(location.search);
let scriptId = params.get('id');
let savedCode = '';
let current = null; // summary of saved script
let loadedAt;       // v0.7.0 (B4): version of the code in this editor; only loading or saving code changes it
const LISTS = ['extraIncludes', 'extraExcludes', 'connectAllow', 'connectDeny'];
let shownSettings = {}, shownValues = {}, shownValuesText = '';
let cm;
let saving = false;
let errorMark = null;

function template(url) {
  let match = 'https://example.com/*';
  try {
    const u = new URL(url);
    if (/^https?:$/.test(u.protocol)) match = `${u.protocol}//${u.host}/*`;
  } catch (e) { /* default */ }
  return [
    '// ==UserScript==',
    '// @name         New script',
    '// @namespace    monkeywrench',
    '// @version      0.1.0',
    '// @description  ',
    '// @author       ',
    `// @match        ${match}`,
    '// @grant        none',
    '// ==/UserScript==',
    '',
    '(function () {',
    "  'use strict';",
    '',
    '  ',
    '})();',
    ''
  ].join('\n');
}

/* ----------------------------------------------------------------- state */

function setDirty() {
  const dirty = cm.getValue() !== savedCode;
  document.getElementById('dirty').classList.toggle('hidden', !dirty);
  document.title = (dirty ? '• ' : '') + (current ? current.name : 'New script') + ' — Monkey Wrench';
  return dirty;
}

function showError(msg) {
  const bar = document.getElementById('errorBar');
  bar.textContent = msg || '';
  bar.classList.toggle('hidden', !msg);
}

function renderHeader() {
  const meta = SKMeta.parseMeta(cm.getValue());
  document.getElementById('scriptName').textContent = (meta && meta.name) || (current && current.name) || 'New script';
  document.getElementById('scriptVersion').textContent = meta && meta.version ? 'v' + meta.version : '';
  const en = document.getElementById('enabled');
  en.disabled = !current;
  en.checked = current ? current.enabled : true;
}

function renderSettings() {
  const s = (current && current.settings) || {};
  shownSettings = { autoUpdate: s.autoUpdate !== false };
  document.getElementById('autoUpdate').checked = shownSettings.autoUpdate;
  for (const k of LISTS) {
    shownSettings[k] = (s[k] || []).slice();
    document.getElementById(k).value = shownSettings[k].join('\n');
  }
  document.getElementById('modifiedNote').classList.toggle('hidden', !(current && current.modified));
  document.getElementById('updateUrlNote').textContent = current && current.updateURL
    ? 'From ' + current.updateURL
    : 'This script has no update URL.';
  document.querySelectorAll('#pane-settings input, #pane-settings textarea, #pane-settings button')
    .forEach((el) => { el.disabled = !current; });
}

function renderInfo() {
  const box = document.getElementById('infoBox');
  box.replaceChildren();
  const meta = SKMeta.parseMeta(cm.getValue());
  if (!meta) { box.append(h('p', { class: 'muted' }, 'No valid metadata block.')); return; }
  const g = SKMeta.resolveGrants(meta, cm.getValue());
  const list = (arr) => arr && arr.length ? h('ul', {}, arr.map((x) => h('li', {}, h('code', {}, x)))) : h('span', { class: 'muted' }, '—');
  const grantLabels = g.grants.map((x) => `${x} — ${GRANT_INFO[x] || ''}`);
  box.append(h('dl', {},
    h('dt', {}, 'Execution order'), h('dd', {}, current ? `#${current.position} — change it by dragging on the dashboard` : 'Added at the end when saved'),
    h('dt', {}, 'Runs in'), h('dd', {}, g.world === 'MAIN' ? 'The page itself (no GM APIs)' : 'Isolated sandbox with GM APIs' + (g.auto ? ' (APIs auto-detected because there is no @grant)' : '')),
    h('dt', {}, 'Run at'), h('dd', {}, meta.runAt + (meta.noframes ? ' · top frame only' : ' · all frames')),
    h('dt', {}, '@match'), h('dd', {}, list(meta.match)),
    h('dt', {}, '@include'), h('dd', {}, list(meta.include)),
    h('dt', {}, '@exclude'), h('dd', {}, list(meta.exclude.concat(meta.excludeMatch))),
    h('dt', {}, 'Granted APIs'), h('dd', {}, list(grantLabels)),
    g.unsupported && g.unsupported.length ? h('dt', {}, 'Not provided') : null,
    g.unsupported && g.unsupported.length ? h('dd', {}, list(g.unsupported)) : null,
    h('dt', {}, '@connect'), h('dd', {}, list(meta.connect)),
    h('dt', {}, '@require'), h('dd', {}, list(meta.require)),
    h('dt', {}, '@resource'), h('dd', {}, list(meta.resource.map((r) => `${r.name}  ${r.url}`))),
    h('dt', {}, 'Installed from'), h('dd', {}, current && current.originUrl ? current.originUrl : '—'),
    h('dt', {}, 'Last updated'), h('dd', {}, current ? timeAgo(current.updatedAt) : 'not saved'),
    h('dt', {}, 'Size'), h('dd', {}, (cm.getValue().length / 1024).toFixed(1) + ' KB')
  ));
}

function settingsEdited() {
  if (!current) return false;
  return document.getElementById('autoUpdate').checked !== shownSettings.autoUpdate ||
    LISTS.some((k) => lines(k).join('\n') !== shownSettings[k].join('\n'));
}
function valuesEdited() { return document.getElementById('valuesText').value !== shownValuesText; }

/* ------------------------------------------------------------------ save */

/** v0.6.0: syntax check with acorn before saving (the browser would only fail later, silently). */
function syntaxError(code, meta) {
  if (typeof acorn === 'undefined') return null;
  try {
    acorn.parse(code, {
      ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: !!(meta && meta.other && meta.other['top-level-await'])
    });
    return null;
  } catch (e) { return e; }
}
function markError(err) {
  if (errorMark) { errorMark.clear(); errorMark = null; }
  if (!err || !err.loc) return;
  const line = err.loc.line - 1;
  errorMark = cm.markText({ line, ch: err.loc.column }, { line, ch: err.loc.column + 1 }, { className: 'cm-syntax-error', css: 'background:rgba(220,38,38,.35);' });
  cm.scrollIntoView({ line, ch: err.loc.column }, 80);
}

async function save(opts = {}) {
  const code = cm.getValue();
  const meta = SKMeta.parseMeta(code);
  if (!meta) { showError('Add a // ==UserScript== … // ==/UserScript== block before saving.'); return false; }
  if (!meta.name) { showError('The metadata block needs an @name.'); return false; }
  const err = syntaxError(code, meta);
  markError(err);
  if (err && !opts.ignoreSyntax) {
    const where = err.loc ? `line ${err.loc.line}, column ${err.loc.column + 1}` : 'unknown place';
    showError(`Syntax error at ${where}: ${String(err.message).replace(/\s*\(\d+:\d+\)$/, '')}`);
    if (!confirm(`The script has a syntax error (${where}) and won't run as it is.\n\nSave anyway?`)) return false;
  }
  const btn = document.getElementById('btnSave');
  btn.disabled = true;
  saving = true;
  try {
    try {
      current = await api('saveScript', { id: scriptId, code, baseUpdatedAt: loadedAt, force: !!opts.force });
    } catch (e) {
      if (!/^CONFLICT:/.test(e.message)) throw e;
      if (!confirm(e.message.replace(/^CONFLICT:\s*/, '') + '\n\nOverwrite it with your version? (Cancel keeps the other version; you can copy your edits out first.)')) {
        showError('Not saved: the script was changed elsewhere. Copy your edits, then reload this page to see the newer version.');
        return false;
      }
      current = await api('saveScript', { id: scriptId, code, force: true });
    }
    if (!scriptId) {
      scriptId = current.id;
      history.replaceState(null, '', '?id=' + scriptId);
    }
    savedCode = code;
    loadedAt = current.updatedAt;
    setDirty();
    showError(current.lastError ? 'Registered with a warning: ' + current.lastError : '');
    renderHeader();
    if (!settingsEdited()) renderSettings();
    toast('Saved');
    return true;
  } catch (e) {
    showError(e.message);
    return false;
  } finally {
    btn.disabled = false;
    saving = false;
  }
}

/* v0.6.0: notice changes made elsewhere (auto-update, sync, another editor tab). */
B.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !scriptId || saving || !current) return;
  const ch = changes['script:' + scriptId];
  if (!ch) return;
  if (!ch.newValue) { showError('This script was deleted elsewhere. Saving will fail; copy your edits if you need them.'); return; }
  // On/off and settings changed elsewhere (popup, dashboard) show up here too.
  current = Object.assign({}, current, { enabled: ch.newValue.enabled, settings: ch.newValue.settings || {}, modified: !!ch.newValue.modified });
  renderHeader();
  if (!settingsEdited()) renderSettings();
  if (ch.newValue.updatedAt === loadedAt) return;
  if (ch.newValue.code === cm.getValue()) { loadedAt = ch.newValue.updatedAt; savedCode = ch.newValue.code; setDirty(); return; }
  if (!setDirty()) {
    // Nothing unsaved here: just show the new version.
    api('getScript', { id: scriptId }).then((r) => {
      current = r.summary;
      savedCode = r.rec.code;
      loadedAt = r.rec.updatedAt;
      const pos = cm.getCursor();
      cm.setValue(savedCode);
      cm.setCursor(pos);
      setDirty(); renderHeader();
      toast('Reloaded: the script was updated elsewhere.');
    }).catch(() => {});
  } else {
    showError('This script was changed elsewhere (update, sync or another tab) while you were editing. Saving will ask before overwriting it.');
  }
});

async function closeEditor() {
  try {
    const tab = await B.tabs.getCurrent();
    if (history.length > 1) history.back();
    else if (tab) B.tabs.remove(tab.id);
  } catch (e) { location.href = '../dashboard/dashboard.html'; }
}

/* ---------------------------------------------------------------- values */

async function loadValues() {
  shownValues = scriptId ? (await api('getScript', { id: scriptId })).values : {};
  shownValuesText = JSON.stringify(shownValues, null, 2);
  document.getElementById('valuesText').value = shownValuesText;
}

/** v0.7.0 (B4): saves the difference from what was shown, not the whole object. */
async function saveValues() {
  if (!scriptId) { toast('Save the script first.', 'error'); return; }
  let values;
  try { values = JSON.parse(document.getElementById('valuesText').value || '{}'); }
  catch (e) { toast('Invalid JSON: ' + e.message, 'error'); return; }
  if (!values || typeof values !== 'object' || Array.isArray(values)) { toast('Values must be a JSON object.', 'error'); return; }
  const set = {};
  for (const k of Object.keys(values)) if (!(k in shownValues) || JSON.stringify(values[k]) !== JSON.stringify(shownValues[k])) set[k] = values[k];
  const del = Object.keys(shownValues).filter((k) => !(k in values));
  try {
    await api('patchValues', { id: scriptId, set, del });
    await loadValues();
    toast('Values saved');
  } catch (e) { toast(e.message, 'error'); }
}
async function clearValues() {
  if (!scriptId) return;
  try { await api('setValues', { id: scriptId, values: {} }); await loadValues(); toast('Values deleted'); }
  catch (e) { toast(e.message, 'error'); }
}

/* --------------------------------------------------------------- history */

const WHY_REPLACED = { edit: 'replaced by an edit', update: 'replaced by an update', sync: 'replaced by sync', install: 'replaced by a reinstall', import: 'replaced by an import', restore: 'replaced by a restored backup' };
async function renderHistory() {
  const box = document.getElementById('historyBox');
  const list = scriptId ? await api('historyList', { id: scriptId }) : [];
  if (!list.length) { box.replaceChildren(h('p', { class: 'muted' }, 'No earlier versions yet.')); return; }
  box.replaceChildren(...list.map((v) => h('div', { class: 'hist-row' },
    h('span', {}, h('b', {}, v.version ? 'v' + v.version : 'No version'), h('span', { class: 'muted small' }, ` · ${(v.size / 1024).toFixed(1)} KB · ${WHY_REPLACED[v.reason] || 'replaced'} ${timeAgo(v.savedAt)}`)),
    h('button', { class: 'btn sm', title: new Date(v.savedAt).toLocaleString(), onclick: () => openVersion(v) }, 'Open in editor'))));
}
async function openVersion(v) {
  if (setDirty() && !confirm('Replace your unsaved changes in the editor with this version?')) return;
  try {
    const code = await api('historyGet', { id: scriptId, savedAt: v.savedAt });
    showTab('code');
    cm.setValue(code);
    toast(`Showing ${v.version ? 'v' + v.version : 'the earlier version'}. Press Save to go back to it.`);
  } catch (e) { toast(e.message, 'error'); }
}

/* --------------------------------------------------------------- startup */

function showTab(name) {
  document.querySelectorAll('.etab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('hidden', p.id !== 'pane-' + name));
  if (name === 'code') cm.refresh();
  if (name === 'history') renderHistory().catch((e) => toast(e.message, 'error'));
  if (name === 'values' && !valuesEdited()) loadValues().catch((e) => toast(e.message, 'error'));
  if (name === 'info') renderInfo();
}

async function init() {
  const st = await api('state');
  applyTheme(st.settings.editorTheme);
  document.documentElement.classList.toggle('dark', isDark());
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => document.documentElement.classList.toggle('dark', isDark()));

  let code;
  if (scriptId) {
    const r = await api('getScript', { id: scriptId });
    current = r.summary;
    code = r.rec.code;
    loadedAt = r.rec.updatedAt;
  } else {
    code = template(params.get('url') || '');
  }
  savedCode = scriptId ? code : '';

  const tab = Number(st.settings.editorTabSize) || 2;
  cm = CodeMirror(document.getElementById('editor'), {
    value: code,
    mode: 'javascript',
    theme: 'sk',
    lineNumbers: true,
    lineWrapping: !!st.settings.editorLineWrap,
    indentUnit: tab,
    tabSize: tab,
    indentWithTabs: false,
    matchBrackets: true,
    autoCloseBrackets: true,
    styleActiveLine: true,
    foldGutter: true,
    gutters: ['CodeMirror-linenumbers', 'CodeMirror-foldgutter'],
    keyMap: 'sublime',
    extraKeys: {
      'Ctrl-S': () => { save(); },
      'Cmd-S': () => { save(); },
      Tab: (c) => (c.somethingSelected() ? c.indentSelection('add') : c.replaceSelection(' '.repeat(tab))),
      'Ctrl-/': 'toggleComment',
      'Cmd-/': 'toggleComment'
    }
  });
  cm.on('change', () => { setDirty(); renderHeader(); });
  if (!scriptId) {
    const line = cm.lineCount() - 3;
    cm.setCursor({ line, ch: 2 });
  }
  cm.focus();

  renderHeader();
  renderSettings();
  setDirty();
  if (current && current.lastError) showError('Registration problem: ' + current.lastError);
}

document.querySelectorAll('.etab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
document.getElementById('btnSave').addEventListener('click', save);
document.getElementById('btnSaveClose').addEventListener('click', async () => { if (await save()) closeEditor(); });
document.getElementById('enabled').addEventListener('change', async (e) => {
  if (!scriptId) return;
  try { current = await api('setEnabled', { id: scriptId, enabled: e.target.checked }); toast(e.target.checked ? 'Enabled' : 'Disabled'); }
  catch (err) { e.target.checked = !e.target.checked; toast(err.message, 'error'); }
});

function lines(id) {
  return document.getElementById(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
}
async function saveScriptSettings(extra) {
  try {
    const lists = {};
    for (const k of LISTS) {
      const now = lines(k), was = shownSettings[k];
      lists[k] = { add: now.filter((x) => !was.includes(x)), remove: was.filter((x) => !now.includes(x)) };
    }
    const autoUpdate = document.getElementById('autoUpdate').checked;
    current = await api('scriptSettings', Object.assign({
      id: scriptId, lists, settings: autoUpdate !== shownSettings.autoUpdate ? { autoUpdate } : {}
    }, extra || {}));
    renderSettings();
    toast('Settings saved');
  } catch (e) { toast(e.message, 'error'); }
}
document.getElementById('btnSaveSettings').addEventListener('click', () => saveScriptSettings());
document.getElementById('btnResume').addEventListener('click', () => saveScriptSettings({ resetModified: true }));

document.getElementById('btnReloadValues').addEventListener('click', () => loadValues().catch((e) => toast(e.message, 'error')));
document.getElementById('btnSaveValues').addEventListener('click', () => saveValues());
document.getElementById('btnClearValues').addEventListener('click', () => {
  if (confirm('Delete all stored values for this script?')) clearValues();
});

window.addEventListener('beforeunload', (e) => {
  if (cm && (setDirty() || settingsEdited() || valuesEdited())) { e.preventDefault(); e.returnValue = ''; }
});

init().catch((e) => { showError(e.message); });
