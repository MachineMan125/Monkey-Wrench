/* Monkey Wrench — install / update confirmation page */
/* global UI, SKMeta, CodeMirror */
'use strict';

const { B, api, h, toast, applyTheme, isDark, scriptIcon, GRANT_INFO } = UI;
// Firefox passes ?url=<encoded>; Chromium's redirect rule appends #<original URL>.
// A local file picked on the dashboard arrives as ?stash=<key>.
const QS = new URLSearchParams(location.search);
const stashKey = QS.get('stash') || '';
let srcUrl = QS.get('url') ||
  (/^#https?:\/\//i.test(location.hash) ? location.hash.slice(1) : '');

// v0.6.0: never work inside a frame. Any website may load this page (it has to be reachable
// for the .user.js redirect), so a framed copy could be used to trick a click on Install.
const FRAMED = (() => { try { return window.top !== window; } catch (e) { return true; } })();
const EDITOR = B.runtime.getURL('src/editor/editor.html');
let settings = {};

function list(items, empty) {
  if (!items || !items.length) return h('span', { class: 'muted small' }, empty || 'None');
  return h('ul', {}, items.map((x) => h('li', {}, typeof x === 'string' ? h('code', {}, x) : x)));
}

function showSource(code) {
  const card = document.getElementById('sourceCard');
  card.classList.remove('hidden');
  document.getElementById('sourceSize').textContent = (code.length / 1024).toFixed(1) + ' KB';
  CodeMirror(document.getElementById('source'), {
    value: code, mode: 'javascript', theme: 'sk', readOnly: true, lineNumbers: true, lineWrapping: false
  });
}

async function leave() {
  if (history.length > 1) { history.back(); return; }
  try { const tab = await B.tabs.getCurrent(); if (tab) B.tabs.remove(tab.id); } catch (e) { window.close(); }
}

function fail(msg, code) {
  const panel = document.getElementById('panel');
  panel.replaceChildren(
    h('div', { class: 'banner' }, h('div', {},
      h('h3', {}, 'Can\'t install this script'),
      h('p', {}, msg),
      h('p', { class: 'mono small muted' }, srcUrl)
    )),
    h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: leave }, 'Go back'))
  );
  if (code) showSource(code);
}

async function render(code) {
  const meta = SKMeta.parseMeta(code);
  if (!meta) return fail('The file doesn\'t contain a // ==UserScript== metadata block.', code);
  if (!meta.name) return fail('The metadata block has no @name.', code);

  const existing = await api('findExisting', { name: meta.name, namespace: meta.namespace });
  const g = SKMeta.resolveGrants(meta, code);
  const changes = existing ? await api('permissionChanges', { code }).catch(() => []) : [];

  let status, verb;
  if (!existing) { status = h('span', { class: 'chip accent' }, 'New install'); verb = 'Install'; }
  else {
    const c = SKMeta.compareVersions(meta.version, existing.version);
    if (c > 0) { status = h('span', { class: 'chip ok' }, `Update ${existing.version || '?'} → ${meta.version || '?'}`); verb = 'Update'; }
    else if (c === 0) { status = h('span', { class: 'chip' }, 'Already installed — reinstall'); verb = 'Reinstall'; }
    else { status = h('span', { class: 'chip warn' }, `Downgrade ${existing.version} → ${meta.version}`); verb = 'Downgrade'; }
  }

  const runsOn = [].concat(meta.match, meta.include);
  const excludes = [].concat(meta.exclude, meta.excludeMatch);
  const perms = g.world === 'MAIN'
    ? [h('span', {}, 'None — runs directly in the page')]
    : g.grants.map((x) => h('span', { class: 'perm' }, h('code', {}, x), h('span', { class: 'muted small' }, GRANT_INFO[x] || '')));

  const warnings = [];
  if (g.auto && g.world !== 'MAIN') warnings.push('No @grant line — APIs were detected from the code: ' + g.grants.join(', ') + '.');
  if (meta.antifeature.length) warnings.push('The author declares antifeatures: ' + meta.antifeature.join(', ') + '.');
  if (g.grants.includes('xmlhttprequest') && !meta.connect.length) {
    warnings.push(settings.enforceConnect
      ? 'No @connect list: with "enforce @connect" on, this script can only contact the site it runs on.'
      : 'This script can contact any website (no @connect list).');
  }
  if (g.unsupported && g.unsupported.length) {
    warnings.push('Monkey Wrench doesn\'t provide ' + g.unsupported.join(', ') + '. Parts of the script that use ' + (g.unsupported.length === 1 ? 'it' : 'them') + ' will fail.');
  }
  if (meta.runAt === 'context-menu') warnings.push('Runs only when you pick it from the right-click menu.');
  if (existing && existing.modified) warnings.push('You edited the installed copy. Installing replaces your edits.');
  if (!runsOn.length) warnings.push('No @match or @include — this script runs on every site.');
  const panel = document.getElementById('panel');
  const installBtn = h('button', { class: 'btn primary' }, verb);
  const editAfter = h('input', { type: 'checkbox' });

  panel.replaceChildren(
    h('div', { class: 'head' },
      scriptIcon({ name: meta.name, icon: meta.icon }),
      h('div', {},
        h('h1', {}, meta.name),
        h('div', { class: 'sub' },
          meta.version ? h('span', {}, 'v' + meta.version) : null,
          meta.author ? h('span', {}, 'by ' + meta.author) : null,
          status,
          meta.homepage && /^https?:/i.test(meta.homepage) ? h('a', { href: meta.homepage, target: '_blank', rel: 'noopener' }, 'Homepage') : null
        )
      )
    ),
    meta.description ? h('p', { class: 'desc' }, meta.description) : null,
    changes.length ? h('div', { class: 'banner warnbox' }, h('div', {}, h('h3', {}, 'This version asks for more than the installed one'), h('ul', {}, changes.map((w) => h('li', {}, w))))) : null,
    warnings.length ? h('div', { class: 'banner warnbox' }, h('div', {}, h('h3', {}, 'Heads up'), h('ul', {}, warnings.map((w) => h('li', {}, w))))) : null,
    h('div', { class: 'grid' },
      h('div', {}, h('h4', {}, 'Runs on'), list(runsOn, 'All sites')),
      excludes.length ? h('div', {}, h('h4', {}, 'Except'), list(excludes)) : null,
      h('div', {}, h('h4', {}, 'Permissions'), list(perms)),
      meta.connect.length ? h('div', {}, h('h4', {}, 'Connects to'), list(meta.connect)) : null,
      meta.require.length ? h('div', {}, h('h4', {}, 'Loads code from'), list(meta.require)) : null,
      meta.resource.length ? h('div', {}, h('h4', {}, 'Resources'), list(meta.resource.map((r) => `${r.name}: ${r.url}`))) : null,
      h('div', {}, h('h4', {}, 'Runs at'), h('span', {}, meta.runAt + (meta.noframes ? ' (top frame only)' : ''))),
      h('div', {}, h('h4', {}, 'Source'), h('span', { class: 'mono small' }, srcUrl || 'Local file'))
    ),
    h('div', { class: 'actions' },
      installBtn,
      h('button', { class: 'btn', onclick: leave }, 'Cancel'),
      h('span', { class: 'spacer' }),
      h('label', { class: 'small muted' }, editAfter, ' Open in editor after install')
    )
  );

  installBtn.addEventListener('click', async () => {
    installBtn.disabled = true;
    installBtn.textContent = 'Installing…';
    try {
      const r = await api('install', { code, url: srcUrl || undefined });
      if (stashKey) api('dropStash', { key: stashKey }).catch(() => {});
      const done = h('div', { class: 'done' }, '✓ ' + (r.isNew ? 'Installed' : 'Updated') + ' ' + r.summary.name + (r.summary.version ? ' v' + r.summary.version : ''));
      if (r.summary.lastError) done.append(h('span', { class: 'chip danger' }, r.summary.lastError));
      installBtn.closest('.actions').replaceWith(h('div', { class: 'actions' }, done,
        h('span', { class: 'spacer' }),
        h('a', { class: 'btn', href: EDITOR + '?id=' + r.summary.id }, 'Edit'),
        h('button', { class: 'btn', onclick: leave }, 'Close')
      ));
      if (editAfter.checked) { location.href = EDITOR + '?id=' + r.summary.id; return; }
      if (settings.closeInstallTab) setTimeout(leave, 1200);
    } catch (e) {
      installBtn.disabled = false;
      installBtn.textContent = verb;
      toast(e.message, 'error');
    }
  });
  // Not focused, and only clickable after a moment, so a stray click or Enter pressed for
  // something else can't install the script.
  installBtn.disabled = true;
  setTimeout(() => { installBtn.disabled = false; }, 1000);
  showSource(code);
}

(async () => {
  try {
    const st = await api('state');
    settings = st.settings;
    applyTheme(settings.editorTheme);
    document.documentElement.classList.toggle('dark', isDark());
  } catch (e) { /* defaults */ }
  if (FRAMED) {
    document.body.replaceChildren(h('p', { style: 'padding:12px;font:14px sans-serif' }, 'Monkey Wrench can\'t show its install page inside another page. Open the script link directly.'));
    return;
  }
  let code;
  if (stashKey) {
    const st = await api('takeStash', { key: stashKey }).catch(() => null);
    if (!st) return fail('This local file is no longer available. Pick it again on the dashboard.');
    code = st.code;
    srcUrl = '';
    document.getElementById('srcUrl').textContent = st.name || 'Local file';
  } else {
    document.getElementById('srcUrl').textContent = srcUrl;
    if (!/^https?:\/\//i.test(srcUrl)) return fail('Only http(s) links can be installed from this page.');
    try { code = (await api('fetchScript', { url: srcUrl })).code; }
    catch (e) { return fail(e.message); }
  }
  render(code).catch((e) => fail(e.message, code));
})();
