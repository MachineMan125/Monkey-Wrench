/*
 * Monkey Wrench — background (event page).
 *
 * Responsibilities:
 *  - store scripts, values and settings (storage.local)
 *  - register enabled scripts with browser.userScripts (one registration per script)
 *  - serve GM API requests coming from user scripts (values, XHR, tabs, notifications...)
 *  - intercept *.user.js navigations and send them to the install page
 *  - periodic update checks
 */
/* global SKMeta, SK_gmRuntime, MW_bridge, takeSnapshot, pushHistory, safetyCommand, connectGate,
   connectCommand, sessionAllows */
'use strict';

const B = browser;
const EXT_ORIGIN = B.runtime.getURL('');
const INSTALL_PAGE = B.runtime.getURL('src/install/install.html');
const DASHBOARD = B.runtime.getURL('src/dashboard/dashboard.html');
const ICON = B.runtime.getURL('icons/icon-96.png');
const CTX_MENU_ROOT = 'mw-ctx-root';
const HANDLER_NAME = 'Monkey Wrench';
/*
 * v0.7.0 (B12): addresses that end in .user.js but show a web page about the file (GitHub,
 * GitLab, Gitea / Forgejo / Codeberg, Bitbucket). These open normally; "Raw" links still install.
 */
// Several short patterns, because Chromium limits the size of each one.
const FILE_PAGES = [
  '^https?://(www\\.)?github\\.com/[^?#]*/(blob|blame|edit|commits|tree)/',
  '^https?://[^?#]*/-/(blob|blame|edit|commits|tree)/',
  '^https?://[^?#]*/(src|_edit|blame|commits)/(branch|commit|tag)/',
  '^https?://bitbucket\\.org/[^?#]*/src/'
];
const VERSION = B.runtime.getManifest().version;

const DEFAULT_SETTINGS = {
  enabled: true,
  updateIntervalHours: 24,
  notifyUpdates: true,
  enforceConnect: false,
  askConnect: true,    // v0.7.0: with enforceConnect on, ask about unlisted hosts instead of just blocking
  siteBlocklist: [],   // v0.5.0: hostnames where no script runs (popup: "Disable on this site")
  interceptInstalls: true,
  showBadge: true,
  closeInstallTab: true,
  editorTheme: 'auto',
  editorTabSize: 2,
  editorLineWrap: false,
  lastUpdateCheck: 0
};

/* ================================================================ storage */

let settingsCache = null;
let indexCache = null;
const recCache = new Map();

async function getSettings() {
  if (!settingsCache) {
    const r = await B.storage.local.get('settings');
    settingsCache = Object.assign({}, DEFAULT_SETTINGS, r.settings || {});
  }
  return settingsCache;
}
async function saveSettings(patch, opts = {}) {
  const s = Object.assign({}, await getSettings());
  let syncedChange = false;
  const oldBlocks = s.siteBlocklist || [];
  for (const k of Object.keys(patch || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    if (SYNCED_SETTINGS.includes(k) && s[k] !== patch[k]) syncedChange = true;
    s[k] = patch[k];
  }
  if (patch && patch.siteBlocklist && !opts.fromSync) {
    // v0.7.0 (R8): each site has its own change time, so lists from two browsers can merge.
    const changed = new Set([...oldBlocks, ...s.siteBlocklist].filter((x) => oldBlocks.includes(x) !== s.siteBlocklist.includes(x)));
    if (changed.size) {
      await patchSyncMeta((m) => { for (const x of changed) m.siteTimes[x] = Date.now(); });
      noteLocalChange();
    }
  }
  settingsCache = s;
  await B.storage.local.set({ settings: s });
  if (typeof Platform !== 'undefined' && Platform.settingsChanged) await Platform.settingsChanged(s).catch((e) => console.error('[Monkey Wrench] install links', e));
  if (syncedChange && !opts.fromSync) {
    await patchSyncMeta((m) => { m.settingsChangedAt = Date.now(); });
    noteLocalChange();
  }
  return s;
}

async function getIndex() {
  if (!indexCache) {
    const r = await B.storage.local.get('index');
    indexCache = Array.isArray(r.index) ? r.index : [];
  }
  return indexCache;
}
async function setIndex(ids) {
  indexCache = ids.slice();
  await B.storage.local.set({ index: indexCache });
}
async function getScript(id) {
  if (recCache.has(id)) return recCache.get(id);
  const key = 'script:' + id;
  const rec = (await B.storage.local.get(key))[key] || null;
  if (rec) recCache.set(id, rec);
  return rec;
}
async function getAllScripts() {
  const ids = await getIndex();
  const missing = ids.filter((i) => !recCache.has(i));
  if (missing.length) {
    const got = await B.storage.local.get(missing.map((i) => 'script:' + i));
    for (const i of missing) if (got['script:' + i]) recCache.set(i, got['script:' + i]);
  }
  return ids.map((i) => recCache.get(i)).filter(Boolean);
}
async function putScript(rec) {
  recCache.set(rec.id, rec);
  await B.storage.local.set({ ['script:' + rec.id]: rec });
  const ids = await getIndex();
  if (!ids.includes(rec.id)) await setIndex(ids.concat(rec.id));
}
async function getValues(id) {
  const key = 'values:' + id;
  return (await B.storage.local.get(key))[key] || {};
}

/* ======================================================= sync bookkeeping */

// Settings that follow you between browsers (the global on/off switch stays per-browser;
// disabled sites sync separately, site by site).
const SYNCED_SETTINGS = ['updateIntervalHours', 'notifyUpdates', 'enforceConnect', 'askConnect', 'interceptInstalls',
  'showBadge', 'closeInstallTab', 'editorTheme', 'editorTabSize', 'editorLineWrap'];

let syncMetaCache = null;
async function getSyncMeta() {
  if (!syncMetaCache) {
    const r = (await B.storage.local.get('syncMeta')).syncMeta || {};
    syncMetaCache = Object.assign({ tombstones: {}, orderChangedAt: 0, settingsChangedAt: 0, siteTimes: {} }, r);
  }
  return syncMetaCache;
}
async function patchSyncMeta(fn) {
  const m = await getSyncMeta();
  fn(m);
  await B.storage.local.set({ syncMeta: m });
  return m;
}
/** Identity of a script across browsers (local ids differ per browser). */
function scriptUid(meta) { return JSON.stringify([meta.namespace || '', meta.name || '']); }
function recChangedAt(rec) { return rec.changedAt || rec.updatedAt || rec.installedAt || 0; }
async function getValuesChangedAt(id) {
  const k = 'vchanged:' + id;
  return (await B.storage.local.get(k))[k] || 0;
}
/** Ask the sync module (if configured) to run soon after a user-visible change. */
function noteLocalChange() {
  if (typeof scheduleAutoSync === 'function') scheduleAutoSync();
}

/* ================================================================ helpers */

function randomToken() {
  const a = new Uint8Array(18);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}
function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function u8FromB64(b64) {
  const s = atob(b64 || '');
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
async function blobToDataUrl(blob) {
  const buf = await blob.arrayBuffer();
  return 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + b64FromBuffer(buf);
}
function resolveUrl(u, base) {
  try { return new URL(u, base || undefined).href; } catch (e) { return u; }
}
async function fetchText(url) {
  const r = await fetch(url, { cache: 'no-cache', credentials: 'include' });
  if (!r.ok) throw new Error(`HTTP ${r.status} while fetching ${url}`);
  return r.text();
}
async function fetchDataUrl(url) {
  const r = await fetch(url, { cache: 'no-cache', credentials: 'include' });
  if (!r.ok) throw new Error(`HTTP ${r.status} while fetching ${url}`);
  const blob = await r.blob();
  return { dataUrl: await blobToDataUrl(blob), mime: blob.type || r.headers.get('content-type') || '' };
}

/* ---- v0.6.0: subresource integrity for @require / @resource (#sha256=… or #sha384-…) ---- */

function bytesFromHashValue(v) {
  v = String(v).trim();
  if (/^[0-9a-f]+$/i.test(v) && v.length % 2 === 0 && v.length >= 32) {
    const out = new Uint8Array(v.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(v.substr(i * 2, 2), 16);
    return out;
  }
  return u8FromB64(v.replace(/-/g, '+').replace(/_/g, '/'));
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** Throws if `buf` doesn't match the hashes in the URL's fragment. MD5 alone can't be
    checked (the browser has no MD5); it is skipped with a console note. */
async function verifyIntegrity(url, buf) {
  const hashes = SKMeta.parseIntegrity(url);
  if (!hashes.length) return;
  const usable = hashes.filter((x) => x.alg !== 'MD5');
  if (!usable.length) { console.warn('[Monkey Wrench] MD5 hashes cannot be verified:', url); return; }
  for (const x of usable) {
    const got = new Uint8Array(await crypto.subtle.digest(x.alg, buf));
    let want;
    try { want = bytesFromHashValue(x.value); } catch (e) { throw new Error(`Bad ${x.alg} hash in ${url}`); }
    if (!sameBytes(got, want)) throw new Error(`Integrity check (${x.alg}) failed for ${url.split('#')[0]}`);
  }
}
async function fetchVerified(url) {
  const r = await fetch(url.split('#')[0], { cache: 'no-cache', credentials: 'include' });
  if (!r.ok) throw new Error(`HTTP ${r.status} while fetching ${url.split('#')[0]}`);
  const buf = await r.arrayBuffer();
  await verifyIntegrity(url, buf);
  return { buf, mime: r.headers.get('content-type') || '' };
}
async function fetchRequireText(url) {
  const { buf, mime } = await fetchVerified(url);
  const cs = /charset\s*=\s*"?([\w.:-]+)/i.exec(mime);
  try { return new TextDecoder(cs ? cs[1] : 'utf-8').decode(buf); } catch (e) { return new TextDecoder().decode(buf); }
}
async function fetchResource(url) {
  const { buf, mime } = await fetchVerified(url);
  const type = (mime.split(';')[0] || '').trim() || 'application/octet-stream';
  return { dataUrl: 'data:' + type + ';base64,' + b64FromBuffer(buf), mime: type };
}
/** Runs fn over items, at most `limit` at once; results keep the items' order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
function errMsg(e) { return String((e && e.message) || e); }
function usAvailable() {
  try { return !!(B.userScripts && typeof B.userScripts.register === 'function'); }
  catch (e) { return false; } // Chromium: API hidden until the user allows user scripts
}

/* =========================================================== registration */

const RUN_AT = {
  'document-start': 'document_start',
  'document-body': 'document_start',
  'document-end': 'document_end',
  'document-idle': 'document_idle',
  'context-menu': 'document_idle'
};
/*
 * Registration IDs carry the script's position: "sk-00003-<script id>". Chromium runs
 * scripts registered in one batch sorted by ID, and scripts registered one by one in
 * registration order; with position-prefixed IDs, both give the user's execution order.
 */
const REG_PREFIX = 'sk-';
function regIdFor(rec, position) { return `${REG_PREFIX}${String(position).padStart(5, '0')}-${rec.id}`; }
function isRegOf(regId, scriptId) { return regId.startsWith(REG_PREFIX) && regId.endsWith('-' + scriptId); }
async function findRegId(scriptId) {
  try {
    const all = await B.userScripts.getScripts();
    const r = all.find((x) => isRegOf(x.id, scriptId));
    return r ? r.id : null;
  } catch (e) { return null; }
}

function buildInfo(rec, world) {
  const m = rec.meta;
  return {
    uuid: rec.id,
    script: {
      uuid: rec.id,
      name: m.name, namespace: m.namespace, version: m.version, description: m.description,
      author: m.author, homepage: m.homepage, icon: m.icon, license: m.license,
      matches: m.match, includes: m.include, excludes: m.exclude, 'exclude-match': m.excludeMatch,
      grant: m.grant, require: m.require, connects: m.connect,
      resources: m.resource.map((r) => ({
        name: r.name, url: r.url,
        mimetype: (rec.resources && rec.resources[r.name] && rec.resources[r.name].mime) || ''
      })),
      'run-at': m.runAt, noframes: m.noframes,
      updateURL: m.updateURL, downloadURL: m.downloadURL, supportURL: m.supportURL,
      lastModified: rec.updatedAt
    },
    scriptMetaStr: m.metaStr,
    scriptHandler: HANDLER_NAME,
    version: VERSION,
    scriptWillUpdate: !!updateUrlOf(rec) && (rec.settings || {}).autoUpdate !== false,
    injectInto: world === 'MAIN' ? 'page' : 'content',
    platform: { browserName: Platform.browserName(), os: navigator.platform },
    isIncognito: false
  };
}

/** Script rules plus the user's site blocklist (as exclude patterns). */
function siteBlockPattern(host) { return '*://' + host + '/*'; }
function rulesOf(rec, settings) {
  const rules = SKMeta.rulesFor(rec);
  const hosts = (settings && settings.siteBlocklist) || [];
  if (hosts.length) rules.excludeMatch = rules.excludeMatch.concat(hosts.map(siteBlockPattern));
  return rules;
}

/** The script's update URL, or '' (also for "@updateURL none" / "@downloadURL none"). */
function updateUrlOf(rec) {
  const m = rec.meta;
  if (SKMeta.isNoneUrl(m.updateURL) || SKMeta.isNoneUrl(m.downloadURL)) return '';
  const u = m.updateURL || m.downloadURL || rec.originUrl || '';
  return /^https?:/i.test(u) ? u : '';
}
function requiresTextOf(rec) {
  return Object.values(rec.requires || {}).join('\n');
}
/** Grants and world, with @require libraries counted when the script has no @grant. */
function grantsOf(rec) {
  return SKMeta.resolveGrants(rec.meta, rec.code, rec.meta.grant.length ? '' : requiresTextOf(rec));
}
const VALUE_GRANTS = ['getvalue', 'setvalue', 'deletevalue', 'listvalues', 'getvalues', 'setvalues',
  'deletevalues', 'addvaluechangelistener', 'removevaluechangelistener'];
function usesValues(grants) { return grants.some((g) => VALUE_GRANTS.includes(g)); }
function usesResources(grants) { return grants.includes('getresourcetext') || grants.includes('getresourceurl'); }
function worldIdFor(rec) { return 'mw-' + rec.id; }

// v0.6.0: each sandboxed script gets its own user-script world, so one script can't wrap
// the messaging functions another uses (and read its token). null = not probed yet.
let worldIdSupported = null;
async function probeWorldIds() {
  if (worldIdSupported !== null) return worldIdSupported;
  worldIdSupported = false;
  try {
    if (typeof B.userScripts.configureWorld === 'function') {
      await B.userScripts.configureWorld({ worldId: 'mw-probe', messaging: true });
      worldIdSupported = true;
      if (B.userScripts.resetWorldConfiguration) await B.userScripts.resetWorldConfiguration('mw-probe').catch(() => {});
    }
  } catch (e) { worldIdSupported = false; }
  return worldIdSupported;
}
async function configureScriptWorld(rec) {
  if (!worldIdSupported) return;
  const opts = Object.assign({ messaging: true }, Platform.worldOptions || {}, { worldId: worldIdFor(rec) });
  try { await B.userScripts.configureWorld(opts); }
  catch (e) {
    try { await B.userScripts.configureWorld({ worldId: worldIdFor(rec), messaging: true }); } catch (e2) { /* default world settings apply */ }
  }
}
async function resetScriptWorld(id) {
  if (!worldIdSupported || !B.userScripts.resetWorldConfiguration) return;
  await B.userScripts.resetWorldConfiguration('mw-' + id).catch(() => {});
}

/** v0.7.0 (R3): on Chromium, sandboxed scripts that use unsafeWindow talk to a helper in the page. */
function needsBridge(rec) {
  return !!Platform.needsBridge && grantsOf(rec).world !== 'MAIN' &&
    (/\bunsafeWindow\b/.test(rec.code) || /\bunsafeWindow\b/.test(requiresTextOf(rec)));
}
const BRIDGE_ID = REG_PREFIX + '00000-page-bridge';   // sorts first, so it runs first
let bridgeChannel = '';
async function loadBridgeChannel() {
  if (bridgeChannel || !Platform.needsBridge) return;
  bridgeChannel = (await B.storage.local.get('bridgeChannel')).bridgeChannel || '';
  if (!bridgeChannel) { bridgeChannel = 'b' + randomToken(); await B.storage.local.set({ bridgeChannel }); }
}
function bridgeRegistration(recs, settings) {
  const users = recs.filter(needsBridge);
  if (!users.length) return null;
  const matches = Array.from(new Set(users.flatMap((r) => SKMeta.registrationMatches(rulesOf(r, settings)))));
  return {
    id: BRIDGE_ID, world: 'MAIN', allFrames: true, runAt: 'document_start',
    matches: matches.includes('<all_urls>') ? ['<all_urls>'] : matches,
    js: [{ code: `(${MW_bridge.toString()})(${JSON.stringify(bridgeChannel)}, true);` }]
  };
}

function buildRegistration(rec, values, id) {
  const meta = rec.meta;
  const { grants, world } = grantsOf(rec);
  const rules = rulesOf(rec, settingsCache);   // settingsCache is loaded before any registration
  const isMain = world === 'MAIN';
  if (!rec.ctxNonce) { rec.ctxNonce = randomToken(); putScript(rec).catch(() => {}); }
  const bridged = needsBridge(rec);
  const cfg = {
    id: rec.id,
    token: isMain ? '' : rec.token, // never expose the token to page code
    world,
    grants,
    rules,
    runAt: meta.runAt,
    // Values and resources are baked in only for scripts that can read them.
    values: !isMain && usesValues(grants) ? values : {},
    resources: !isMain && usesResources(grants) ? (rec.resources || {}) : {},
    blobResources: !!Platform.blobResources,
    ctxEvent: meta.runAt === 'context-menu' ? rec.ctxNonce : '',
    info: buildInfo(rec, world),
    bridge: bridged ? bridgeChannel : '',
    params: SKMeta.GM_PARAMS,
    api: SKMeta.API
  };
  const requires = meta.require.map((u) => {
    const text = rec.requires && rec.requires[u];
    if (text == null) return `console.warn(${JSON.stringify('[' + HANDLER_NAME + '] @require not cached: ' + u)});`;
    return `/* @require ${u.replace(/\*\//g, '*\\/')} */\n${text}`;
  }).join('\n;\n');
  // "@top-level-await" lets the script body use await outside any function.
  const tla = !!(meta.other && meta.other['top-level-await']);
  const userFn =
    `function (${SKMeta.GM_PARAMS.join(', ')}) {\n` +
    `return (${tla ? 'async ' : ''}function () {\n${requires}\n;\n${rec.code}\n}).call(this);\n}`;
  const sourceName = encodeURIComponent((meta.name || rec.id).replace(/\s+/g, '_'));
  const code =
    `(${SK_gmRuntime.toString()})(${JSON.stringify(cfg)}, ${userFn}, (${SKMeta.createMatcher.toString()})()${bridged ? ', ' + MW_bridge.toString() : ''});\n` +
    `//# sourceURL=monkeywrench:///${sourceName}.user.js`;

  // Registration-level matching is a coarse pre-filter; the runtime applies the exact rules.
  const reg = {
    id,
    matches: SKMeta.registrationMatches(rules),
    js: [{ code }],
    runAt: RUN_AT[meta.runAt] || 'document_idle',
    allFrames: !meta.noframes,
    world
  };
  if (!isMain && worldIdSupported) reg.worldId = worldIdFor(rec);
  const excl = rules.excludeMatch.filter(SKMeta.isValidMatchPattern);
  if (excl.length) reg.excludeMatches = excl;
  return reg;
}

async function setRecError(rec, msg) {
  if ((rec.lastError || '') === msg || !(await getScript(rec.id))) return;
  rec.lastError = msg;
  await putScript(rec);
}

/*
 * Execution order: the browser injects scripts that share a run-at stage in the order
 * they were registered. So the registration set is rebuilt as a whole, in the user's order,
 * when a script is moved or switched on in the middle of the list. Everything else keeps the
 * other scripts registered: in-place updates (edits, value snapshots, settings, startup) use
 * userScripts.update(), which keeps the slot, and a script at the end is simply added.
 * All registration work is serialized so overlapping changes can't interleave.
 */
let regChain = Promise.resolve();
function serialized(fn) {
  const p = regChain.then(fn, fn);
  regChain = p.catch(() => {});
  return p;
}

async function registerOne(rec, reg) {
  try {
    await B.userScripts.register([reg]);
    await setRecError(rec, '');
  } catch (e) {
    // Most failures are match patterns the browser rejects; fall back to runtime matching.
    const fallback = Object.assign({}, reg, { matches: ['<all_urls>'] });
    delete fallback.excludeMatches;
    try {
      await B.userScripts.register([fallback]);
      await setRecError(rec, '');
    } catch (e2) {
      console.error('[Monkey Wrench] Could not register', rec.meta.name, e2);
      await setRecError(rec, errMsg(e2));
    }
  }
}

/** Turn on GM messaging for the user-script world once per background lifetime. On
    Chromium, user scripts can be allowed at any moment, so this can't wait for startup. */
let worldConfigured = false;
async function ensureWorld() {
  if (worldConfigured || !usAvailable()) return;
  worldConfigured = true;
  await configureWorld();
  updateBadges();
}

/** userScripts.update() leaves out-of-date fields alone unless they are sent, even when empty. */
function forUpdate(reg) { return Object.assign({ excludeMatches: [] }, reg); }   // v0.7.0 (B8)

async function registeredIds() {
  try { return (await B.userScripts.getScripts()).map((x) => x.id); } catch (e) { return []; }
}

async function syncAllNow(force = false) {
  if (!usAvailable()) return;
  await ensureWorld();
  scheduleContextMenus();
  const settings = await getSettings();
  const index = await getIndex();
  const recs = settings.enabled ? (await getAllScripts()).filter((r) => r.enabled) : [];
  await probeWorldIds();
  await loadBridgeChannel();
  for (const r of recs) if (grantsOf(r).world !== 'MAIN') await configureScriptWorld(r);
  const regs = [];
  for (const r of recs) regs.push(buildRegistration(r, await getValues(r.id), regIdFor(r, index.indexOf(r.id) + 1)));
  const bridge = bridgeRegistration(recs, settings);
  const all = bridge ? [bridge].concat(regs) : regs;
  const have = await registeredIds();
  // v0.7.0 (B9): the same scripts in the same places are refreshed without ever removing them.
  if (!force && all.length && have.length === all.length && all.every((r) => have.includes(r.id)) && typeof B.userScripts.update === 'function') {
    try {
      await B.userScripts.update(all.map(forUpdate));
      for (const r of recs) await setRecError(r, '');
      return;
    } catch (e) { /* rebuild below */ }
  }
  // v0.7.0 (B9): everything is ready before the old set goes, so pages miss as little as possible.
  if (have.length) { try { await B.userScripts.unregister(); } catch (e) { /* nothing registered */ } }
  if (!all.length) return;
  try {
    await B.userScripts.register(all); // one call, in order
    for (const r of recs) await setRecError(r, '');
    return;
  } catch (e) {
    // A script the browser rejects; register one at a time (still in order) to isolate it.
    try { await B.userScripts.unregister(); } catch (e2) { /* ignore */ }
  }
  if (bridge) await B.userScripts.register([bridge]).catch((e) => console.error('[Monkey Wrench] page bridge', e));
  for (let i = 0; i < recs.length; i++) await registerOne(recs[i], regs[i]);
}

/** Takes the page helper away once no enabled script uses unsafeWindow. */
async function dropBridge(have) {
  if (!have.includes(BRIDGE_ID)) return;
  const settings = await getSettings();
  if (settings.enabled && bridgeRegistration((await getAllScripts()).filter((r) => r.enabled), settings)) return;
  await B.userScripts.unregister({ ids: [BRIDGE_ID] }).catch(() => {});
}

async function applyRegistrationNow(rec) {
  if (!usAvailable()) return;
  if (!(await getScript(rec.id))) return;   // deleted while this was waiting its turn
  await ensureWorld();
  const have = await registeredIds();
  const id = have.find((x) => isRegOf(x, rec.id)) || null;
  const settings = await getSettings();
  scheduleContextMenus();
  await probeWorldIds();
  await loadBridgeChannel();
  if (grantsOf(rec).world !== 'MAIN') await configureScriptWorld(rec);
  if (!settings.enabled || !rec.enabled) {
    if (id) await B.userScripts.unregister({ ids: [id] }).catch(() => {});
    return dropBridge(have);
  }
  if (typeof B.userScripts.update !== 'function') return syncAllNow();
  const bridge = bridgeRegistration((await getAllScripts()).filter((r) => r.enabled), settings);
  if (bridge && !have.includes(BRIDGE_ID)) return syncAllNow();   // it has to come first
  if (!bridge) await dropBridge(have);
  if (bridge && needsBridge(rec)) await B.userScripts.update([forUpdate(bridge)]).catch(() => {});
  if (!id) {
    // v0.7.0 (B9): a script that runs last can join without disturbing the others. Anywhere
    // else, the set is rebuilt to keep the order.
    const position = (await getIndex()).indexOf(rec.id) + 1;
    const last = Math.max(0, ...have.map((x) => parseInt(x.slice(REG_PREFIX.length), 10) || 0));
    if (position <= last) return syncAllNow();
    return registerOne(rec, buildRegistration(rec, await getValues(rec.id), regIdFor(rec, position)));
  }
  try {
    await B.userScripts.update([forUpdate(buildRegistration(rec, await getValues(rec.id), id))]);
    await setRecError(rec, '');
  } catch (e) {
    await syncAllNow(true);
  }
}

function syncAll(force) { return serialized(() => syncAllNow(force)); }
function applyRegistration(rec) { return serialized(() => applyRegistrationNow(rec)); }

async function configureWorld() {
  if (!usAvailable() || typeof B.userScripts.configureWorld !== 'function') return;
  const opts = Object.assign({ messaging: true }, Platform.worldOptions || {});
  try { await B.userScripts.configureWorld(opts); }
  catch (e) {
    try { await B.userScripts.configureWorld({ messaging: true }); }
    catch (e2) { console.warn('[Monkey Wrench] configureWorld failed', e2); }
  }
}

/*
 * Stored values are baked into a script's registration so GM_getValue works synchronously
 * at document-start. After a write, the registration is refreshed once things go quiet
 * (not on every write), and only for scripts that can read values at all.
 */
const refreshTimers = new Map();
function scheduleRefresh(id) {
  clearTimeout(refreshTimers.get(id));
  refreshTimers.set(id, setTimeout(async () => {
    refreshTimers.delete(id);
    const rec = await getScript(id);
    if (!rec || !rec.enabled) return;
    const g = grantsOf(rec);
    if (g.world === 'MAIN' || !usesValues(g.grants)) return;
    applyRegistration(rec).catch((e) => console.error(e));
  }, 2000));
}

/* ----------------------------------------------- @run-at context-menu (v0.6.0) */

let ctxMenuTimer = null;
function scheduleContextMenus() {
  clearTimeout(ctxMenuTimer);
  ctxMenuTimer = setTimeout(() => { rebuildContextMenus().catch((e) => console.warn('[Monkey Wrench] context menu', e)); }, 100);
}
async function rebuildContextMenus() {
  const cm = B.contextMenus || B.menus;
  if (!cm) return;
  await cm.removeAll();
  const s = await getSettings();
  if (!s.enabled) return;
  const recs = (await getAllScripts()).filter((r) => r.enabled && r.meta.runAt === 'context-menu');
  if (!recs.length) return;
  const nested = recs.length > 1;
  if (nested) cm.create({ id: CTX_MENU_ROOT, title: 'Monkey Wrench', contexts: ['all'] });
  for (const r of recs) {
    const rules = rulesOf(r, s);
    const valid = rules.match.filter(SKMeta.isValidMatchPattern);
    const item = { id: 'mw-ctx:' + r.id, title: r.meta.name, contexts: ['all'] };
    if (rules.include.length === 0 && valid.length && valid.length === rules.match.length) item.documentUrlPatterns = valid;
    if (nested) item.parentId = CTX_MENU_ROOT;
    cm.create(item);
  }
}
const ctxMenusApi = B.contextMenus || B.menus;
if (ctxMenusApi) {
  ctxMenusApi.onClicked.addListener(async (info, tab) => {
    if (!tab || !String(info.menuItemId).startsWith('mw-ctx:')) return;
    const rec = await getScript(String(info.menuItemId).slice(7));
    if (!rec || !rec.ctxNonce) return;
    const url = info.frameUrl || info.pageUrl || tab.url;
    if (!SKMeta.shouldRun(rulesOf(rec, await getSettings()), url)) return;
    try {
      await B.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [info.frameId || 0] },
        func: (name) => { window.dispatchEvent(new CustomEvent(name)); },
        args: ['mw-ctx-' + rec.ctxNonce]
      });
    } catch (e) { console.warn('[Monkey Wrench] could not run', rec.meta.name, e); }
  });
}

/* =========================================================== install/update */

/**
 * Fetch (or reuse) @require and @resource files. `lenient` records failures as warnings
 * instead of failing the whole install (used when restoring backups).
 */
async function loadDependencies(meta, base, prev, refetch, lenient) {
  const requires = {};
  const resources = {};
  const warnings = [];
  // v0.7.0 (R5): downloads run a few at a time; results are stored in the script's own order.
  const texts = await mapLimit(meta.require, 6, async (u) => {
    const old = prev.requires && prev.requires[u];
    if (!refetch && old != null) return old;
    try { return await fetchRequireText(resolveUrl(u, base)); }
    catch (e) {
      const msg = `Could not load @require ${u}: ${errMsg(e)}`;
      if (!lenient) throw new Error(msg);
      if (old != null) return old;
      warnings.push(msg);
      return null;
    }
  });
  meta.require.forEach((u, i) => { if (texts[i] != null) requires[u] = texts[i]; });
  const files = await mapLimit(meta.resource, 6, async (r) => {
    const old = prev.resources && prev.resources[r.name];
    const same = old && old.url === r.url;
    if (!refetch && same) return old;
    try { return Object.assign({ url: r.url }, await fetchResource(resolveUrl(r.url, base))); }
    catch (e) {
      const msg = `Could not load @resource ${r.name}: ${errMsg(e)}`;
      if (!lenient) throw new Error(msg);
      if (same) return old;
      warnings.push(msg);
      return null;
    }
  });
  meta.resource.forEach((r, i) => { if (files[i]) resources[r.name] = files[i]; });
  return { requires, resources, warnings };
}

async function findByIdentity(meta) {
  const all = await getAllScripts();
  return all.find((s) => s.meta.name === meta.name && s.meta.namespace === meta.namespace) || null;
}

/**
 * Install or update a script from source.
 * opts: { id, url, enabled, refetch, modified, values, noMerge, lenient, requires, resources, baseUpdatedAt, force, reason }
 */
const CONFLICT_MSG = 'CONFLICT: This script was changed elsewhere (update, sync or another editor) after you opened it.';
async function installScript(code, opts = {}) {
  const meta = SKMeta.parseMeta(code);
  if (!meta) throw new Error('No // ==UserScript== metadata block was found.');
  if (!meta.name) throw new Error('The metadata block has no @name.');

  let rec = opts.id ? await getScript(opts.id) : null;
  if (opts.id && !rec) throw new Error('That script no longer exists.');
  if (!rec) {
    rec = await findByIdentity(meta);
    if (rec && opts.noMerge) {
      throw new Error(`A script named "${meta.name}" with the same @namespace is already installed. Change @name or @namespace.`);
    }
  } else if (opts.id) {
    const clash = await findByIdentity(meta);
    if (clash && clash.id !== rec.id) {
      throw new Error(`Another installed script already uses @name "${meta.name}" with this @namespace.`);
    }
    // v0.6.0: the editor sends the version it loaded; refuse to overwrite a newer one.
    if (opts.baseUpdatedAt != null && !opts.force && rec.updatedAt && rec.updatedAt !== opts.baseUpdatedAt) {
      throw new Error(CONFLICT_MSG);
    }
  }

  let isNew = !rec;
  if (!rec) {
    rec = {
      id: crypto.randomUUID(), token: randomToken(), enabled: true, installedAt: Date.now(),
      settings: { autoUpdate: true, extraIncludes: [], extraExcludes: [] },
      requires: {}, resources: {}, modified: false, originUrl: ''
    };
  }
  const startedAt = rec.updatedAt;
  const base = opts.url || rec.originUrl || undefined;
  // A backup's cached copies (opts.requires / opts.resources) win over older local ones.
  const prevDeps = {
    requires: Object.assign({}, rec.requires || {}, opts.requires || {}),
    resources: Object.assign({}, rec.resources || {}, opts.resources || {})
  };
  const deps = await loadDependencies(meta, base, prevDeps, !!opts.refetch, !!opts.lenient);

  // v0.7.0 (B5): the downloads above can take a while. Look again before writing, so an edit
  // made meanwhile isn't overwritten and a deleted script doesn't come back.
  if (isNew) {
    const twin = await findByIdentity(meta);
    if (twin && opts.noMerge) throw new Error(`A script named "${meta.name}" with the same @namespace is already installed. Change @name or @namespace.`);
    if (twin) { rec = twin; isNew = false; }
  } else {
    rec = await getScript(rec.id);
    if (!rec) throw new Error('This script was deleted in the meantime, so nothing was saved.');
    if (rec.updatedAt !== startedAt && !opts.force) throw new Error(CONFLICT_MSG);
  }
  const now = Math.max(Date.now(), (rec.updatedAt || 0) + 1);
  const prevVersion = rec.meta ? rec.meta.version : '';
  const prevUid = rec.meta ? scriptUid(rec.meta) : null;
  if (!isNew && rec.code !== code) await pushHistory(rec, opts.reason || 'edit');   // v0.7.0 (R2)

  rec.code = code;
  rec.meta = meta;
  rec.requires = deps.requires;
  rec.resources = deps.resources;
  rec.updatedAt = now;
  rec.lastError = '';
  rec.depWarning = deps.warnings.join(' · ');   // e.g. a @require that couldn't be restored
  if (opts.url) rec.originUrl = opts.url;
  if (opts.enabled != null) rec.enabled = !!opts.enabled;
  if (opts.modified != null) rec.modified = !!opts.modified;
  if (opts.settings) rec.settings = Object.assign({}, rec.settings, opts.settings);
  rec.changedAt = opts.changedAt || now;

  if (!rec.ctxNonce) rec.ctxNonce = randomToken();
  await putScript(rec);
  if (opts.values && typeof opts.values === 'object') {
    const at = opts.valuesChangedAt != null ? opts.valuesChangedAt : now;
    let times = opts.valueTimes;
    if (!times) {   // every key counts as changed now, including ones this replaces or removes
      const old = await getValues(rec.id);
      times = await getValueTimes(rec.id);
      for (const k of [...Object.keys(old), ...Object.keys(opts.values)]) times[k] = at;
    }
    await replaceValues(rec.id, opts.values, at, times);
  }
  // Renaming a script (new @name/@namespace) retires its old identity everywhere.
  const uid = scriptUid(meta);
  await patchSyncMeta((m) => {
    delete m.tombstones[uid];
    if (prevUid && prevUid !== uid) m.tombstones[prevUid] = now;
  });
  await applyRegistration(rec);
  updateBadges();
  if (!opts.fromSync) noteLocalChange();
  return { rec, isNew, prevVersion };
}

async function deleteScript(id, opts = {}) {
  const rec = await getScript(id);
  await serialized(async () => {
    if (usAvailable()) {
      const reg = await findRegId(id);
      if (reg) await B.userScripts.unregister({ ids: [reg] }).catch(() => {});
    }
    recCache.delete(id);
    await B.storage.local.remove(['script:' + id, 'hist:' + id]);
    // v0.7.0 (B23): copies still running in open tabs are told to stop saving.
    for (const ctx of Array.from(ports.values())) if (ctx.scriptId === id) retire(ctx.port);
    await queueValues(id, () => B.storage.local.remove(['values:' + id, 'vchanged:' + id, 'vtimes:' + id]));
    valueQueues.delete(id);
    await resetScriptWorld(id);
    await setIndex((await getIndex()).filter((x) => x !== id));
    if (usAvailable()) await dropBridge(await registeredIds());
  });
  if (rec && rec.meta) {
    const uid = scriptUid(rec.meta);
    await patchSyncMeta((m) => { m.tombstones[uid] = opts.deletedAt || Date.now(); });
  }
  scheduleContextMenus();
  updateBadges();
  if (!opts.fromSync) noteLocalChange();
}

function isMetaOnly(text) {
  const end = text.search(/\/\/\s*==\/UserScript==/);
  if (end < 0) return false;
  const nl = text.indexOf('\n', end);
  return nl < 0 || !/\S/.test(text.slice(nl + 1));
}

async function checkUpdate(rec, { force = false, acceptChanges = false, beforeInstall = null } = {}) {
  const m = rec.meta;
  const startedAt = rec.updatedAt;
  const base = { id: rec.id, name: m.name, version: m.version };
  const checkUrl = updateUrlOf(rec);
  if (!checkUrl) return Object.assign(base, { status: 'no-url' });
  try {
    const text = await fetchText(checkUrl);
    const remote = SKMeta.parseMeta(text);
    if (!remote) return Object.assign(base, { status: 'error', error: 'The update URL returned no metadata.' });
    if (SKMeta.compareVersions(remote.version, m.version) <= 0) return Object.assign(base, { status: 'current' });
    if (rec.modified && !force) return Object.assign(base, { status: 'modified', remoteVersion: remote.version });

    let code = text;
    let dl = m.downloadURL || rec.originUrl || checkUrl;
    if (isMetaOnly(text) || dl !== checkUrl) {
      if (dl === checkUrl) dl = checkUrl.replace(/\.meta\.js(\?|$)/, '.user.js$1');
      code = await fetchText(dl);
    }
    const nm = SKMeta.parseMeta(code);
    if (!nm) return Object.assign(base, { status: 'error', error: 'The download URL returned no metadata.' });
    if (nm.name !== m.name || nm.namespace !== m.namespace) {
      return Object.assign(base, { status: 'error', error: `The update is a different script ("${nm.name}"); not installed.` });
    }
    // v0.7.0 (B14): the update info can be ahead of the file it points to (a slow CDN).
    if (SKMeta.compareVersions(nm.version, m.version) <= 0) {
      return Object.assign(base, { status: 'error', error: `Version ${remote.version} was announced, but the download is still ${nm.version || 'unversioned'}. Try again later.` });
    }
    // v0.6.0: an update that asks for more access waits for the user's OK.
    const changes = SKMeta.permissionChanges(m, rec.code, nm, code);
    if (changes.length && !acceptChanges) return Object.assign(base, { status: 'review', remoteVersion: nm.version, changes });
    if (beforeInstall) await beforeInstall();
    await installScript(code, { id: rec.id, url: dl, refetch: true, modified: false, baseUpdatedAt: startedAt, reason: 'update' });
    return Object.assign(base, { status: 'updated', remoteVersion: nm.version });
  } catch (e) {
    const msg = errMsg(e);
    return Object.assign(base, { status: 'error', error: /^CONFLICT:/.test(msg) ? 'You changed this script while the update was downloading, so your version was kept.' : msg });
  }
}

async function checkAllUpdates({ auto = false, ids = null, force = false, acceptChanges = false } = {}) {
  // v0.7.0 (R1): one safety backup before the first script of a bulk update is replaced.
  let snap = null;
  const beforeInstall = ids ? null : () => snap || (snap = takeSnapshot('update').catch((e) => console.warn('[Monkey Wrench] safety backup failed', e)));
  const todo = (await getAllScripts()).filter((rec) => !(ids && !ids.includes(rec.id)) && !(auto && (rec.settings || {}).autoUpdate === false));
  const results = await mapLimit(todo, 4, (rec) => checkUpdate(rec, { force, acceptChanges: acceptChanges && !auto, beforeInstall }));
  await saveSettings({ lastUpdateCheck: Date.now() });
  const updated = results.filter((r) => r.status === 'updated');
  if (auto && updated.length && (await getSettings()).notifyUpdates) {
    B.notifications.create('sk-updates', {
      type: 'basic', iconUrl: ICON, title: 'Monkey Wrench updated scripts',
      message: updated.map((u) => `${u.name} → ${u.remoteVersion}`).join('\n')
    }).catch(() => {});
  }
  const review = results.filter((r) => r.status === 'review');
  if (auto && review.length) {
    B.notifications.create('sk-review', {
      type: 'basic', iconUrl: ICON, title: 'Script updates need your OK',
      message: review.map((u) => `${u.name} ${u.remoteVersion} asks for more access`).join('\n') + '\nClick to review.'
    }).catch(() => {});
  }
  return results;
}

async function setupAlarm(reset = false) {
  const s = await getSettings();
  const period = Number(s.updateIntervalHours) * 60;
  const existing = await B.alarms.get('sk-update');
  if (!period || period <= 0) { if (existing) await B.alarms.clear('sk-update'); return; }
  if (existing && existing.periodInMinutes === period && !reset) return;
  await B.alarms.clear('sk-update');
  B.alarms.create('sk-update', { delayInMinutes: 10, periodInMinutes: period });
}

B.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith('mw-notif:')) B.notifications.clear(alarm.name.slice(9));
  if (alarm.name === 'sk-update') checkAllUpdates({ auto: true }).catch((e) => console.error(e));
});

/* =================================================================== badge */

async function updateBadgeForTab(tabId, url) {
  try {
    if (!usAvailable()) {
      await B.action.setBadgeText({ text: '!' });
      await B.action.setBadgeBackgroundColor({ color: '#c2410c' });
      return;
    }
    const s = await getSettings();
    let text = '';
    if (!s.enabled) text = 'off';
    else if (s.showBadge && /^(https?|file|ftp):/i.test(url || '')) {
      const scripts = await getAllScripts();
      const n = scripts.filter((r) => r.enabled && SKMeta.shouldRun(rulesOf(r, s), url)).length;
      text = n ? String(n) : '';
    }
    await B.action.setBadgeText({ tabId, text });
  } catch (e) { /* tab gone */ }
}

let badgeTimer = null;
function updateBadges() {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(async () => {
    try {
      if (usAvailable()) {
        await B.action.setBadgeText({ text: '' });
        await B.action.setBadgeBackgroundColor({ color: '#4338ca' });
      }
      const tabs = await B.tabs.query({});
      for (const t of tabs) await updateBadgeForTab(t.id, t.url);
    } catch (e) { /* ignore */ }
  }, 150);
}

B.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url || info.status === 'loading') updateBadgeForTab(tabId, tab.url);
});
B.tabs.onActivated.addListener(async ({ tabId }) => {
  try { const t = await B.tabs.get(tabId); updateBadgeForTab(tabId, t.url); } catch (e) { /* ignore */ }
});

/* ============================================================ value store */

const valueQueues = new Map();
function queueValues(id, fn) {
  const prev = valueQueues.get(id) || Promise.resolve();
  const next = prev.then(fn, fn);
  valueQueues.set(id, next.catch(() => {}));
  return next;
}

function writeValues(scriptId, data, originInstance) {
  return queueValues(scriptId, async () => {
    if (!(await getScript(scriptId))) return;   // v0.7.0 (B23)
    const ack = () => { if (data && data.seq) postToInstance(originInstance, { ev: 'ack', seq: data.seq }); };
    const cur = await getValues(scriptId);
    const changes = [];
    if (data && data.at) {
      // Sent again after a dropped connection: a newer change made elsewhere stays.
      const known = await getValueTimes(scriptId);
      const stale = (k) => (known[k] || 0) >= data.at;
      data = { seq: data.seq, set: Object.fromEntries(Object.entries(data.set || {}).filter(([k]) => !stale(k))), del: (data.del || []).filter((k) => !stale(k)) };
    }
    for (const [k, v] of Object.entries((data && data.set) || {})) {
      changes.push({ key: k, oldValue: cur[k], newValue: v, deleted: false });
      cur[k] = v;
    }
    for (const k of (data && data.del) || []) {
      if (k in cur) { changes.push({ key: k, oldValue: cur[k], deleted: true }); delete cur[k]; }
    }
    if (!changes.length) return ack();
    const now = Date.now();
    const times = await getValueTimes(scriptId);
    for (const c of changes) times[c.key] = now;   // deletions keep their time (a tombstone)
    await B.storage.local.set({ ['values:' + scriptId]: cur, ['vchanged:' + scriptId]: now, ['vtimes:' + scriptId]: times });
    for (const ctx of ports.values()) {
      if (ctx.scriptId !== scriptId || ctx.instanceId === originInstance) continue;
      for (const c of changes) post(ctx, { ev: 'value', key: c.key, oldValue: c.oldValue, newValue: c.newValue, deleted: c.deleted });
    }
    ack();
    scheduleRefresh(scriptId);
  });
}

/** Per-key last-change times (deleted keys keep theirs), for merging values in sync. */
async function getValueTimes(id) {
  const k = 'vtimes:' + id;
  return (await B.storage.local.get(k))[k] || {};
}
async function replaceValues(scriptId, values, changedAt, times, onlyIfChangedAt) {
  const done = await queueValues(scriptId, async () => {
    if (!(await getScript(scriptId))) return false;
    if (onlyIfChangedAt != null && (await getValuesChangedAt(scriptId)) !== onlyIfChangedAt) return false;
    const at = changedAt || Date.now();
    let t = times;
    if (!t) {  // a manual edit: every key that differs counts as changed now
      const before = await getValues(scriptId);
      t = await getValueTimes(scriptId);
      const keys = new Set([...Object.keys(before), ...Object.keys(values || {})]);
      for (const key of keys) if (JSON.stringify(before[key]) !== JSON.stringify((values || {})[key])) t[key] = at;
    }
    await B.storage.local.set({ ['values:' + scriptId]: values || {}, ['vchanged:' + scriptId]: at, ['vtimes:' + scriptId]: t });
    return true;
  });
  if (!done) return;
  for (const ctx of ports.values()) if (ctx.scriptId === scriptId) post(ctx, { ev: 'sync', values: values || {} });
  scheduleRefresh(scriptId);
}

/* ========================================================= user-script IPC */

const ports = new Map(); // instanceId -> ctx

function makeCtx(rec, instanceId, sender, port) {
  return {
    rec, scriptId: rec.id, instanceId, port,
    tab: sender.tab || null,
    tabId: sender.tab ? sender.tab.id : -1,
    frameId: sender.frameId || 0,
    url: sender.url || (sender.tab && sender.tab.url) || '',
    menus: []
  };
}
async function validate(msg, sender) {
  if (!msg || typeof msg.scriptId !== 'string' || typeof msg.token !== 'string' || !msg.token) return null;
  const rec = await getScript(msg.scriptId);
  if (!rec || rec.token !== msg.token) return null;
  // With per-script worlds, a message must also come from that script's own world.
  const w = sender && sender.userScriptWorldId;
  if (typeof w === 'string' && w && w !== worldIdFor(rec)) return null;
  return rec;
}
function post(ctx, msg) {
  if (!ctx || !ctx.port) return false;
  try { ctx.port.postMessage(msg); return true; } catch (e) { return false; /* disconnected, or too large */ }
}
/** Tells a script copy that it is no longer installed, so it stops reconnecting. */
function retire(port) {
  try { port.postMessage({ ev: 'gone' }); port.disconnect(); } catch (e) { /* already closed */ }
}
function postToInstance(instanceId, msg) { post(ports.get(instanceId), msg); }
/** Like postToInstance, but waits briefly for a script that is reconnecting (Chromium restarts). */
function deliver(instanceId, msg, tries = 15) {
  const ctx = ports.get(instanceId);
  if (ctx) return post(ctx, msg);
  if (tries > 0) setTimeout(() => deliver(instanceId, msg, tries - 1), 200);
}

function sanitizeMenus(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 100).map((m) => ({
    id: String(m.id), caption: String(m.caption || '').slice(0, 200),
    title: String(m.title || '').slice(0, 300), accessKey: String(m.accessKey || '').slice(0, 1),
    autoClose: m.autoClose !== false
  }));
}

// Chromium only exposes these once user scripts are allowed; if the user allows them while
// the extension is running, it has to restart to listen (see 'recheck').
const IPC_READY = !!B.runtime.onUserScriptConnect;
if (B.runtime.onUserScriptConnect) {
  B.runtime.onUserScriptConnect.addListener((port) => {
    let chain = Promise.resolve();
    let ctx = null;
    let dead = false;
    port.onMessage.addListener((msg) => {
      chain = chain.then(async () => {
        if (dead) return;
        if (!ctx) {
          const rec = msg && msg.type === 'hello' ? await validate(msg, port.sender) : null;
          if (!rec) { dead = true; retire(port); return; }
          ctx = makeCtx(rec, String(msg.instanceId), port.sender || {}, port);
          ctx.menus = sanitizeMenus(msg.menus);
          ports.set(ctx.instanceId, ctx);
          post(ctx, { ev: 'sync', values: await getValues(rec.id), incognito: !!(ctx.tab && ctx.tab.incognito) });
          return;
        }
        ctx.rec = await getScript(ctx.scriptId);
        if (!ctx.rec) { dead = true; ports.delete(ctx.instanceId); retire(port); return; }
        await handleScriptRequest(ctx, msg && msg.type, msg && msg.data, true);
      }).catch((e) => console.error('[Monkey Wrench] port request failed', e));
    });
    port.onDisconnect.addListener(() => {
      dead = true;
      if (ctx) { ports.delete(ctx.instanceId); cleanupInstance(ctx.instanceId); }
    });
  });
}

if (B.runtime.onUserScriptMessage) {
  B.runtime.onUserScriptMessage.addListener((msg, sender, sendResponse) => {
    (async () => {
      const rec = await validate(msg, sender);
      if (!rec) return { error: 'Unauthorized' };
      const ctx = ports.get(String(msg.instanceId)) || makeCtx(rec, String(msg.instanceId), sender || {}, null);
      ctx.rec = rec;
      try { return { result: await handleScriptRequest(ctx, msg.type, msg.data, false) }; }
      catch (e) { return { error: errMsg(e) }; }
    })().then(sendResponse);
    return true; // async response (Chromium needs this; Firefox accepts it)
  });
}

function cleanupInstance(instanceId) {
  for (const [key, xhr] of xhrs) {
    if (key.startsWith(instanceId + ':')) { try { xhr.abort(); } catch (e) { /* ignore */ } xhrs.delete(key); }
  }
  for (const [key, dl] of downloads) {
    if (key.startsWith(instanceId + ':')) dl.instanceGone = true;
  }
}

async function handleScriptRequest(ctx, type, data, viaPort) {
  data = data || {};
  switch (type) {
    case 'values': return writeValues(ctx.scriptId, data, ctx.instanceId);
    case 'menus': ctx.menus = sanitizeMenus(data); return undefined;
    case 'ping': return undefined; // keeps Chromium's background awake during long requests
    case 'xhr':
      if (viaPort) {
        startXhr(ctx, data, (event, payload) => postXhr(ctx, data.handle, event, payload));
        return undefined;
      }
      return xhrOnce(ctx, data);
    case 'xhrAbort': {
      const x = xhrs.get(ctx.instanceId + ':' + data.handle);
      if (x) x.abort();
      return undefined;
    }
    case 'openInTab': return openTab(ctx, data);
    case 'closeTab': return closeTab(ctx, data);
    case 'notification': return showNotification(ctx, data);
    case 'clipboard': return setClipboard(data);
    case 'download': return doDownload(ctx, data);
    case 'downloadAbort': {
      const dl = downloads.get(ctx.instanceId + ':' + data.handle);
      if (dl) dl.abort();
      return undefined;
    }
    case 'injectBlocked': return injectBlocked(ctx, data);
    case 'getTab': return getTabData(ctx);
    case 'saveTab': return saveTabData(ctx, data);
    case 'getTabs': return getTabsData(ctx);
    case 'closeSelf':
      if (ctx.tabId >= 0 && ctx.frameId === 0) await B.tabs.remove(ctx.tabId);
      return undefined;
    case 'focusSelf':
      if (ctx.tab) {
        const t = await B.tabs.update(ctx.tabId, { active: true });
        await B.windows.update((t || await freshTab(ctx)).windowId, { focused: true });
      }
      return undefined;
    default:
      throw new Error('Unknown request: ' + type);
  }
}

/* ------------------------------------------------------------------- XHR */

const xhrs = new Map();            // `${instanceId}:${handle}` -> { abort() }
const FORBIDDEN_HEADER = /^(?:accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|user-agent|proxy-.*|sec-.*)$/i;

/** Is `host` in a list of hosts? Accepts example.com, *.example.com, * and subdomains. */
function hostInList(host, list) {
  return (list || []).some((c) => {
    c = String(c).toLowerCase().replace(/^\*\./, '');   // v0.7.0 (R6)
    return c === '*' || host === c || host.endsWith('.' + c);
  });
}
/** The answer that's known right now; connectGate() also asks the user. */
function connectAllowed(ctx, url) {
  if (!settingsCache || !settingsCache.enforceConnect) return true;
  const list = ctx.rec.meta.connect || [];
  let host = '', pageHost = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return false; }
  try { pageHost = new URL(ctx.url).hostname.toLowerCase(); } catch (e) { /* ignore */ }
  if (host === pageHost) return true;
  const own = ctx.rec.settings || {};
  if (hostInList(host, own.connectDeny)) return false;
  // v0.5.0: no @connect means the page's own host only ("self" is covered above).
  return hostInList(host, list) || hostInList(host, own.connectAllow) || sessionAllows(ctx.scriptId, host);
}

function decodeBody(b) {
  if (!b) return null;
  switch (b.t) {
    case 'text': return b.v;
    case 'blob': return new Blob([u8FromB64(b.b64)], { type: b.type || '' });
    case 'buf': return u8FromB64(b.b64);
    case 'form': {
      const fd = new FormData();
      for (const [k, v] of b.v || []) {
        if (typeof v === 'string') fd.append(k, v);
        else fd.append(k, new Blob([u8FromB64(v.b64)], { type: v.type || '' }), v.name || 'blob');
      }
      return fd;
    }
    default: return null;
  }
}

/** Validates a GM_xmlhttpRequest and hands it to the platform's HTTP implementation. */
function startXhr(ctx, d, emit) {
  const fail = (text) => {
    const r = { readyState: 4, status: 0, statusText: text, responseHeaders: '', finalUrl: d.url, text: '' };
    emit('error', r);
    emit('loadend', r);
  };
  if (!/^(https?|ftp|data):/i.test(String(d.url))) return fail('Unsupported URL: ' + d.url);
  const key = ctx.instanceId + ':' + d.handle;
  let aborted = false;
  xhrs.set(key, { abort() { aborted = true; } });   // until the request itself takes over
  connectGate(ctx, d.url).then((ok) => {
    if (aborted) {
      xhrs.delete(key);
      const r = { readyState: 4, status: 0, statusText: 'aborted', responseHeaders: '', finalUrl: d.url, text: '' };
      emit('abort', r);
      return emit('loadend', r);
    }
    if (!ok) { xhrs.delete(key); return fail('Blocked by @connect rules: ' + d.url); }
    Platform.startHttp(d, emit, {
      register: (ctl) => xhrs.set(key, ctl),
      done: () => xhrs.delete(key),
      // v0.5.0: re-checked after redirects. This one is blocked, but the question is asked
      // so the next try can go through.
      allow: (finalUrl) => {
        if (connectAllowed(ctx, finalUrl)) return true;
        connectGate(ctx, finalUrl).catch(() => {});
        return false;
      },
      fail
    });
    return undefined;
  }).catch((e) => { xhrs.delete(key); fail(errMsg(e)); });
  return undefined;
}

/*
 * v0.7.0 (B17): the browser refuses messages over 64 MB, so large bodies go in pieces.
 */
const XHR_PIECE = 8 * 1024 * 1024;   // characters; a multiple of 4, so base64 pieces decode alone
function postXhr(ctx, handle, event, payload) {
  const send = (ev, data) => post(ctx, { ev: 'xhr', handle, event: ev, data });
  const kind = payload && payload.b64 && payload.b64.length > XHR_PIECE ? 'b64' : payload && payload.text && payload.text.length > XHR_PIECE ? 'text' : '';
  if (!kind) {
    if (!send(event, payload) && ports.get(ctx.instanceId) === ctx) send('error', { readyState: 4, status: 0, statusText: 'The response could not be delivered.' });
    return;
  }
  const body = payload[kind];
  for (let i = 0; i < body.length;) {
    let end = Math.min(body.length, i + XHR_PIECE);
    // Don't split a character that takes two code units.
    if (kind === 'text' && end < body.length && (body.charCodeAt(end - 1) & 0xFC00) === 0xD800) end--;
    send('chunk', { [kind]: body.slice(i, end) });
    i = end;
  }
  const rest = Object.assign({}, payload, { chunked: kind });
  delete rest[kind];
  send(event, rest);
}

function xhrOnce(ctx, d) {
  return new Promise((resolve) => {
    let terminal = 'load';
    let last = null;
    startXhr(ctx, Object.assign({}, d, { listen: [] }), (event, payload) => {
      if (event !== 'loadend') { terminal = event; last = Object.assign({}, last || {}, payload); return; }
      resolve(Object.assign({}, payload, last || {}, { event: terminal }));
    });
  });
}

/* ------------------------------------------------------------------ tabs */

/** A Map mirrored to storage.session, so it survives a Chromium service-worker restart. */
function sessionMap(name) {
  const mem = new Map();
  let loaded = null;
  const load = () => loaded || (loaded = B.storage.session.get(name).then((r) => {
    for (const [k, v] of Object.entries(r[name] || {})) if (!mem.has(k)) mem.set(k, v);
  }).catch(() => {}));
  const save = () => B.storage.session.set({ [name]: Object.fromEntries(mem) }).catch(() => {});
  return {
    async get(k) { await load(); return mem.get(String(k)); },
    async set(k, v) { await load(); mem.set(String(k), v); save(); },
    async delete(k) { await load(); const had = mem.delete(String(k)); if (had) save(); return had; }
  };
}

const openedTabs = sessionMap('openedTabs'); // tabId -> { instanceId, handle, scriptId }

/** v0.7.0 (B11): the tab as it is now; it may have moved since the script connected. */
async function freshTab(ctx) {
  if (ctx.tabId < 0) return null;
  try { ctx.tab = await B.tabs.get(ctx.tabId); } catch (e) { /* closing: use what we know */ }
  return ctx.tab;
}

async function openTab(ctx, d) {
  await freshTab(ctx);
  const props = { url: String(d.url || 'about:blank'), active: d.active !== false };
  if (ctx.tab) {
    props.windowId = ctx.tab.windowId;
    if (d.insert) props.index = ctx.tab.index + 1;
    if (d.setParent) props.openerTabId = ctx.tab.id;
    if (ctx.tab.cookieStoreId && ctx.tab.cookieStoreId !== 'firefox-default') props.cookieStoreId = ctx.tab.cookieStoreId;
  }
  let tab;
  try { tab = await B.tabs.create(props); }
  catch (e) { delete props.cookieStoreId; delete props.openerTabId; delete props.windowId; delete props.index; tab = await B.tabs.create(props); }
  await openedTabs.set(tab.id, { instanceId: ctx.instanceId, handle: d.handle, scriptId: ctx.scriptId });
  return { tabId: tab.id };
}

async function closeTab(ctx, d) {
  const o = await openedTabs.get(d.tabId);
  if (o && o.scriptId === ctx.scriptId) await B.tabs.remove(d.tabId);
}

B.tabs.onRemoved.addListener(async (tabId) => {
  const o = await openedTabs.get(tabId);
  if (o) { await openedTabs.delete(tabId); deliver(o.instanceId, { ev: 'tabClosed', handle: o.handle }); }
  try {
    await changeTabData((all) => { if (!all[tabId]) return false; delete all[tabId]; return true; });
  } catch (e) { /* ignore */ }
});

// v0.7.0 (B16): changes take turns, so two scripts saving at once don't undo each other.
let tabDataChain = Promise.resolve();
function changeTabData(fn) {
  const p = tabDataChain.then(async () => {
    const all = await tabDataAll();
    if (fn(all) !== false) await B.storage.session.set({ tabData: all });
  });
  tabDataChain = p.catch(() => {});
  return p;
}
async function tabDataAll() {
  return (await B.storage.session.get('tabData')).tabData || {};
}
async function getTabData(ctx) {
  const all = await tabDataAll();
  return (all[ctx.tabId] && all[ctx.tabId][ctx.scriptId]) || {};
}
async function saveTabData(ctx, data) {
  if (ctx.tabId < 0) return;
  await changeTabData((all) => {
    all[ctx.tabId] = all[ctx.tabId] || {};
    all[ctx.tabId][ctx.scriptId] = data || {};
  });
}
async function getTabsData(ctx) {
  const all = await tabDataAll();
  const out = {};
  for (const tabId of Object.keys(all)) if (all[tabId][ctx.scriptId]) out[tabId] = all[tabId][ctx.scriptId];
  return out;
}

/* --------------------------------------------------------- notifications */

const notifs = sessionMap('notifs'); // notificationId -> info

async function showNotification(ctx, d) {
  const id = 'skn-' + crypto.randomUUID();
  const base = { type: 'basic', title: d.title || ctx.rec.meta.name || 'Userscript', message: d.text || '', iconUrl: ICON };
  let iconUrl = ICON;
  await getSettings();
  if (d.image) {
    if (/^data:/i.test(d.image)) iconUrl = d.image;
    else if (/^https?:/i.test(d.image) && connectAllowed(ctx, d.image)) {
      try { iconUrl = (await fetchDataUrl(d.image)).dataUrl; } catch (e) { iconUrl = ICON; }
    }
  }
  try { await B.notifications.create(id, Object.assign({}, base, { iconUrl })); }
  catch (e) { await B.notifications.create(id, base); }
  await notifs.set(id, {
    instanceId: ctx.instanceId, handle: d.handle, tabId: ctx.tabId,
    windowId: ctx.tab && ctx.tab.windowId, highlight: !!d.highlight, clicked: false
  });
  // v0.7.0 (B24): an idle background is stopped after about 30 s, taking its timers with it.
  if (d.timeout > 20000) B.alarms.create('mw-notif:' + id, { when: Date.now() + d.timeout });
  else if (d.timeout > 0) setTimeout(() => B.notifications.clear(id), d.timeout);
}

B.notifications.onClicked.addListener(async (id) => {
  if (id === 'sk-updates' || id === 'sk-review') { openDashboard(id === 'sk-review' ? 'updates' : ''); B.notifications.clear(id); return; }
  const n = await notifs.get(id);
  if (!n) return;
  n.clicked = true;
  await notifs.set(id, n);
  if (n.highlight && n.tabId >= 0) {
    try {
      const t = await B.tabs.update(n.tabId, { active: true });
      const win = t ? t.windowId : n.windowId;
      if (win != null) await B.windows.update(win, { focused: true });
    } catch (e) { /* ignore */ }
  }
  deliver(n.instanceId, { ev: 'notifClick', handle: n.handle });
  B.notifications.clear(id);
});
B.notifications.onClosed.addListener(async (id) => {
  const n = await notifs.get(id);
  if (!n) return;
  await notifs.delete(id);
  deliver(n.instanceId, { ev: 'notifDone', handle: n.handle, clicked: n.clicked });
});

/* ------------------------------------------------------ clipboard/download */

function setClipboard(d) {
  return Platform.setClipboard(String(d.data == null ? '' : d.data), d.type === 'html' ? 'html' : 'text');
}

function sanitizeFilename(name) {
  return String(name || '')
    .replace(/[\\:*?"<>|\u0000-\u001f]/g, '_')
    .split('/').filter((p) => p && p !== '.' && p !== '..').join('/')
    .slice(0, 240);
}

const downloads = new Map(); // `${instanceId}:${handle}` -> { abort(), instanceGone }

/**
 * Resolves when the download completes; rejects with 'aborted' / 'timeout' / the browser's
 * reason. Reports progress every half second when asked, by polling downloads.search().
 */
function waitDownload(id, ctx, d) {
  return new Promise((resolve, reject) => {
    const key = ctx.instanceId + ':' + d.handle;
    let timer = null, poll = null, done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      B.downloads.onChanged.removeListener(l);
      clearTimeout(timer); clearInterval(poll);
      downloads.delete(key);
      fn(arg);
    };
    const l = (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === 'complete') finish(resolve, { id });
      else if (delta.state.current === 'interrupted') {
        const why = (delta.error && delta.error.current) || 'Download interrupted';
        finish(reject, new Error(entry.reason || why));
      }
    };
    const entry = {
      reason: '',
      abort() { entry.reason = 'aborted'; B.downloads.cancel(id).catch(() => {}); finish(reject, new Error('aborted')); }
    };
    downloads.set(key, entry);
    B.downloads.onChanged.addListener(l);
    // It may have finished before the listener was attached.
    B.downloads.search({ id }).then(([it]) => {
      if (it && it.state === 'complete') finish(resolve, { id });
      else if (it && it.state === 'interrupted') finish(reject, new Error(it.error || 'Download interrupted'));
    }).catch(() => {});
    if (d.timeout > 0) {
      timer = setTimeout(() => { entry.reason = 'timeout'; B.downloads.cancel(id).catch(() => {}); finish(reject, new Error('timeout')); }, d.timeout);
    }
    // Asking about the download also keeps Chromium's background awake until it ends.
    {
      poll = setInterval(async () => {
        try {
          const [it] = await B.downloads.search({ id });
          if (!it || done || !d.progress) return;
          const total = it.totalBytes > 0 ? it.totalBytes : 0;
          deliver(ctx.instanceId, { ev: 'dl', handle: d.handle, event: 'progress',
            data: { loaded: it.bytesReceived || 0, total, lengthComputable: total > 0 } }, 0);
        } catch (e) { /* ignore */ }
      }, d.progress ? 500 : 20000);
    }
  });
}

async function doDownload(ctx, d) {
  let url = d.url;
  let local = null; // { url, release() } for content we hold in memory
  if (d.b64 != null) local = await Platform.localDownloadUrl(u8FromB64(d.b64), d.mime || 'application/octet-stream');
  else if (/^data:/i.test(url || '')) {
    const blob = await (await fetch(url)).blob();
    local = await Platform.localDownloadUrl(new Uint8Array(await blob.arrayBuffer()), blob.type || 'application/octet-stream');
  } else if (/^https?:/i.test(url || '') && !(await connectGate(ctx, url))) {
    throw new Error('Blocked by @connect rules: ' + url);
  }
  if (local) url = local.url;
  if (!url) throw new Error('No download URL');
  const opts = { url };
  const name = sanitizeFilename(d.name);
  if (name) opts.filename = name;
  if (d.saveAs) opts.saveAs = true;
  if (['uniquify', 'overwrite', 'prompt'].includes(d.conflictAction)) opts.conflictAction = d.conflictAction;
  if (d.headers && !local) opts.headers = Object.entries(d.headers).map(([n, v]) => ({ name: n, value: String(v) }));
  let id;
  try { id = await B.downloads.download(opts); }
  catch (e) {
    // v0.7.0 (B24): cancelling "Save as" is an answer, not a reason to ask again.
    if (/cancel/i.test(errMsg(e))) throw new Error('aborted');
    if (!opts.headers) throw e;
    delete opts.headers;
    id = await B.downloads.download(opts);
  }
  try { return await waitDownload(id, ctx, d); }
  finally { if (local) setTimeout(() => local.release(), 60000); }
}

/* ------------------------------------------------- CSP fallback (v0.6.0) */

/** GM_addStyle / GM_addElement content the page's CSP blocked, injected the extension way. */
async function injectBlocked(ctx, d) {
  if (ctx.tabId < 0) throw new Error('No tab to inject into');
  const target = { tabId: ctx.tabId, frameIds: [ctx.frameId || 0] };
  if (d.kind === 'style') {
    await B.scripting.insertCSS({ target, css: String(d.text || ''), origin: 'USER' });
    return true;
  }
  let code = String(d.text || '');
  if (d.kind === 'scriptSrc') {
    if (!/^https?:/i.test(d.url || '')) throw new Error('Unsupported script URL');
    if (!(await connectGate(ctx, d.url))) throw new Error('Blocked by @connect rules: ' + d.url);
    code = await fetchText(d.url);
  }
  if (!Platform.execMainWorld) throw new Error('This browser can\'t run page scripts past the site\'s Content Security Policy.');
  await Platform.execMainWorld(target, code);
  return true;
}

/* ======================================================= extension pages */

function summary(rec) {
  const m = rec.meta;
  const g = grantsOf(rec);
  return {
    id: rec.id, position: (indexCache || []).indexOf(rec.id) + 1, enabled: rec.enabled, name: m.name, namespace: m.namespace, version: m.version,
    description: m.description, author: m.author, icon: m.icon, homepage: m.homepage,
    supportURL: m.supportURL, runAt: m.runAt, noframes: m.noframes, grants: g.grants, world: g.world, autoGrant: g.auto, unsupported: g.unsupported,
    match: m.match, include: m.include, exclude: m.exclude, excludeMatch: m.excludeMatch,
    rules: SKMeta.rulesFor(rec), connect: m.connect, tags: m.tag, antifeature: m.antifeature,
    updatedAt: rec.updatedAt, installedAt: rec.installedAt, lastError: [rec.lastError, rec.depWarning].filter(Boolean).join(' · '),
    modified: !!rec.modified, originUrl: rec.originUrl || '', updateURL: updateUrlOf(rec),
    settings: rec.settings || {}, size: rec.code.length
  };
}

async function permissionState() {
  let userScripts = false, hosts = false;
  try { userScripts = await B.permissions.contains({ permissions: ['userScripts'] }); } catch (e) { /* ignore */ }
  try { hosts = await B.permissions.contains({ origins: ['<all_urls>'] }); } catch (e) { /* ignore */ }
  return {
    userScripts, hosts, api: usAvailable(),
    connect: IPC_READY, messaging: !!B.runtime.onUserScriptMessage
  };
}

async function exportBackup() {
  const items = [];
  for (const r of await getAllScripts()) {
    items.push({
      name: r.meta.name, namespace: r.meta.namespace, code: r.code, enabled: r.enabled,
      originUrl: r.originUrl || '', settings: r.settings || {}, modified: !!r.modified,
      values: await getValues(r.id), valueTimes: await getValueTimes(r.id),
      // v0.6.0: cached libraries and resources, so a restore works offline
      requires: r.requires || {}, resources: r.resources || {}
    });
  }
  const settings = Object.assign({}, await getSettings());
  delete settings.lastUpdateCheck;
  return { format: 'monkeywrench-backup', version: 2, exportedAt: new Date().toISOString(), settings, scripts: items };
}

async function importItems(items, settings, reason = 'import') {
  // Settings first, so the scripts are registered under them (global switch, blocked sites).
  if (settings && typeof settings === 'object') {
    await saveSettings(settings);
    await setupAlarm(true);
  }
  const results = [];
  for (const it of items || []) {
    try {
      const hasCache = !!(it.requires || it.resources);
      const { rec, isNew } = await installScript(String(it.code || ''), {
        url: it.originUrl || undefined,
        // v0.8.0: a plain .user.js file doesn't say on or off, so an installed script stays as it is.
        enabled: it.enabled != null ? !!it.enabled : undefined,
        values: it.values || undefined,
        // v0.7.0 (B3): restored values count as changed now. With their old times, the next
        // sync would see newer values in the cloud and undo the restore.
        settings: it.settings || undefined,
        modified: it.modified != null ? !!it.modified : undefined,
        requires: it.requires || undefined,
        resources: it.resources || undefined,
        refetch: !hasCache,   // backups with cached copies don't need the network
        lenient: true, reason
      });
      results.push({ name: rec.meta.name, ok: true, isNew, warning: rec.depWarning || '' });
    } catch (e) {
      results.push({ name: it.name || '(unnamed)', ok: false, error: errMsg(e) });
    }
  }
  await syncAll();
  updateBadges();
  return results;
}

function openDashboard(hash) {
  B.tabs.create({ url: DASHBOARD + (hash ? '#' + hash : '') });
}

/** v0.7.0 (R7): addresses of the frames inside a tab, for the popup. */
async function frameUrls(tabId) {
  const found = await Promise.race([
    B.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: () => location.href }),
    new Promise((r) => setTimeout(() => r([]), 1500))
  ]).catch(() => []);
  return Array.from(new Set(found.filter((x) => x && x.frameId && /^https?:/i.test(x.result || '')).map((x) => x.result)));
}

async function pageCommand(msg) {
  await getIndex(); // summaries read positions from the index cache
  switch (msg.cmd) {
    case 'state': {
      const scripts = await getAllScripts();
      return {
        scripts: scripts.map(summary), settings: await getSettings(), perms: await permissionState(),
        version: VERSION, platform: Platform.name, browser: Platform.browserName()
      };
    }
    case 'getScript': {
      const rec = await getScript(msg.id);
      if (!rec) throw new Error('Script not found');
      return { rec: Object.assign({}, rec, { token: undefined }), summary: summary(rec), values: await getValues(rec.id) };
    }
    case 'saveScript': {
      const existing = msg.id ? await getScript(msg.id) : null;
      const code = String(msg.code || '');
      // Saving unchanged code (a reflex Ctrl+S) doesn't count as an edit.
      const edited = !!existing && code !== existing.code;
      const { rec } = await installScript(code, {
        id: msg.id || undefined,
        noMerge: !msg.id,
        modified: existing ? !!existing.modified || (edited && !!existing.originUrl) : false,
        baseUpdatedAt: msg.baseUpdatedAt != null ? msg.baseUpdatedAt : undefined,
        force: !!msg.force
      });
      return summary(rec);
    }
    case 'permissionChanges': {
      const meta = SKMeta.parseMeta(String(msg.code || ''));
      if (!meta) return [];
      const rec = await findByIdentity(meta);
      return rec ? SKMeta.permissionChanges(rec.meta, rec.code, meta, String(msg.code || '')) : [];
    }
    case 'stashInstall': {
      // A local file picked on the dashboard, shown on the install page for review.
      const key = 'pending-' + randomToken();
      await B.storage.session.set({ [key]: { code: String(msg.code || ''), name: String(msg.name || '') } });
      return key;
    }
    case 'takeStash': {
      const key = String(msg.key || '');
      if (!/^pending-[0-9a-f]+$/.test(key)) return null;
      const v = (await B.storage.session.get(key))[key] || null;
      return v;
    }
    case 'dropStash': {
      const key = String(msg.key || '');
      if (/^pending-[0-9a-f]+$/.test(key)) await B.storage.session.remove(key);
      return true;
    }
    case 'install': {
      const r = await installScript(String(msg.code || ''), { url: msg.url || undefined, refetch: true, modified: false, reason: 'install' });
      return { summary: summary(r.rec), isNew: r.isNew, prevVersion: r.prevVersion };
    }
    case 'fetchScript': return { code: await fetchText(msg.url) };
    case 'findExisting': {
      const rec = await findByIdentity({ name: msg.name, namespace: msg.namespace });
      return rec ? summary(rec) : null;
    }
    case 'setEnabled': {
      const rec = await getScript(msg.id);
      if (!rec) throw new Error('Script not found');
      rec.enabled = !!msg.enabled;
      rec.changedAt = Date.now();
      await putScript(rec);
      await applyRegistration(rec);
      updateBadges();
      noteLocalChange();
      return summary(rec);
    }
    case 'delete': await deleteScript(msg.id); return true;
    case 'reorder': {
      const ids = await getIndex();
      const order = (msg.ids || []).filter((i) => ids.includes(i));
      await setIndex(order.concat(ids.filter((i) => !order.includes(i))));
      await patchSyncMeta((m) => { m.orderChangedAt = Date.now(); });
      noteLocalChange();
      await syncAll(); // re-register so injection follows the new order
      return (await getAllScripts()).map(summary);
    }
    case 'siteBlock': {
      // Turn every script on or off for one hostname (exact host; subdomains are separate).
      const host = String(msg.host || '').trim().toLowerCase();
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || host.length > 253) throw new Error('Not a site hostname: ' + host);
      const cur = (await getSettings()).siteBlocklist || [];
      const next = msg.blocked ? Array.from(new Set(cur.concat(host))) : cur.filter((h) => h !== host);
      await saveSettings({ siteBlocklist: next });
      await syncAll();   // re-register in order with the new excludes
      updateBadges();
      return next;
    }
    case 'setGlobal': {
      await saveSettings({ enabled: !!msg.enabled });
      await syncAll();
      updateBadges();
      return true;
    }
    case 'saveSettings': {
      const s = await saveSettings(msg.settings);
      await setupAlarm(true);
      updateBadges();
      return s;
    }
    case 'scriptSettings': {
      const rec = await getScript(msg.id);
      if (!rec) throw new Error('Script not found');
      const s = Object.assign({}, rec.settings, msg.settings || {});
      s.extraIncludes = (s.extraIncludes || []).map(String).filter(Boolean);
      s.extraExcludes = (s.extraExcludes || []).map(String).filter(Boolean);
      // v0.7.0 (B4): lists change line by line, so a page that was opened earlier can't put
      // back an old copy. { extraExcludes: { add: [...], remove: [...] } }
      for (const k of ['extraIncludes', 'extraExcludes', 'connectAllow', 'connectDeny']) {
        const c = msg.lists && msg.lists[k];
        if (!c) continue;
        const add = (c.add || []).map(String).filter(Boolean), remove = c.remove || [];
        s[k] = Array.from(new Set((s[k] || []).filter((x) => !remove.includes(x)).concat(add)));
      }
      rec.settings = s;
      if (msg.resetModified) rec.modified = false;
      rec.changedAt = Date.now();
      await putScript(rec);
      await applyRegistration(rec);
      updateBadges();
      noteLocalChange();
      return summary(rec);
    }
    // v0.7.0 (B4): only the keys edited in the Values tab.
    case 'patchValues': await writeValues(msg.id, { set: msg.set || {}, del: msg.del || [] }, ''); return true;
    case 'setValues': await replaceValues(msg.id, msg.values || {}); return true;
    case 'checkUpdates': return checkAllUpdates({ ids: msg.ids || null, force: !!msg.force, acceptChanges: !!msg.acceptChanges });
    case 'export': return exportBackup();
    case 'import': {
      const undo = await takeSnapshot('import');
      return { results: await importItems(msg.items, msg.settings), undo };
    }
    case 'frames': return frameUrls(msg.tabId);
    case 'menus': {
      const out = [];
      for (const ctx of ports.values()) {
        if (ctx.tabId !== msg.tabId || !ctx.menus.length) continue;
        out.push({ instanceId: ctx.instanceId, scriptId: ctx.scriptId, name: ctx.rec.meta.name, frameId: ctx.frameId, menus: ctx.menus });
      }
      out.sort((a, b) => a.frameId - b.frameId);
      return out;
    }
    case 'runMenu': postToInstance(msg.instanceId, { ev: 'menu', id: msg.id }); return true;
    case 'resync': await configureWorld(); await syncAll(true); updateBadges(); return true;
    case 'recheck': {
      // After the user allows user scripts: start using them, restarting if this
      // background context came up before the API existed.
      if (usAvailable() && IPC_READY) { worldIdSupported = null; await fullInit(); return { ok: true }; }
      if (msg.pageSeesApi || usAvailable()) {
        await B.storage.local.set({ reopenDashboard: true });
        setTimeout(() => B.runtime.reload(), 100);
        return { reloading: true };
      }
      return { ok: false };
    }
    case 'openExtensionSettings': return Platform.openExtensionSettings();
    default:
      if (/^(safety|history)/.test(msg.cmd)) return safetyCommand(msg);
      if (msg.cmd.startsWith('connect')) return connectCommand(msg);
      if (msg.cmd.startsWith('sync') && typeof syncCommand === 'function') return syncCommand(msg);
      throw new Error('Unknown command: ' + msg.cmd);
  }
}

B.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== B.runtime.id || !String(sender.url || '').startsWith(EXT_ORIGIN)) return undefined;
  if (!msg || typeof msg.cmd !== 'string') return undefined;
  pageCommand(msg).then((result) => ({ result }), (e) => ({ error: errMsg(e) })).then(sendResponse);
  return true;
});

/* ================================================================ startup */

async function fullInit() {
  const settings = await getSettings();
  if (Platform.settingsChanged) await Platform.settingsChanged(settings).catch(() => {});
  if (usAvailable()) {
    await configureWorld();
    await syncAll();
  }
  await setupAlarm();
  if (typeof setupSyncAlarm === 'function') await setupSyncAlarm().catch(() => {});
  scheduleContextMenus();
  updateBadges();
}

/** Values that older versions could leave behind for deleted scripts (B23). */
async function removeLeftovers() {
  const ids = await getIndex();
  const keys = Object.keys(await B.storage.local.get(null));
  const dead = keys.filter((k) => { const m = /^(?:values|vchanged|vtimes|hist):(.+)$/.exec(k); return m && !ids.includes(m[1]); });
  if (dead.length) await B.storage.local.remove(dead);
}

B.runtime.onStartup.addListener(() => { fullInit().catch((e) => console.error(e)); });

B.runtime.onInstalled.addListener((details) => {
  fullInit().catch((e) => console.error(e));
  if (details.reason === 'update') removeLeftovers().catch(() => {});
  if (details.reason === 'install') openDashboard('welcome');
});

B.permissions.onAdded.addListener((p) => {
  if (p.permissions && p.permissions.includes('userScripts')) {
    if (!usAvailable()) { B.runtime.reload(); return; }
    fullInit().catch((e) => console.error(e));
  }
});
B.permissions.onRemoved.addListener(() => updateBadges());

// Warm the settings cache so the blocking install interceptor can read it synchronously.
getSettings();

// Reopen the dashboard after a restart the user asked for (see 'recheck').
B.storage.local.get('reopenDashboard').then((r) => {
  if (!r.reopenDashboard) return;
  B.storage.local.remove('reopenDashboard');
  fullInit().catch((e) => console.error(e));
  openDashboard();
});
