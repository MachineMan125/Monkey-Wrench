/*
 * Monkey Wrench — script sync between browsers.
 *
 * Loaded after background.js and shares its scope (storage helpers, installScript...).
 *
 * The cloud copy is one JSON document:
 *   { format, version, updatedAt, updatedBy,
 *     scripts: { [uid]: entry }, order: [uid], orderChangedAt, settings, settingsChangedAt }
 * where uid = [namespace, name] (local ids differ per browser) and entry is either
 *   { uid, name, namespace, version, code, installUrl, enabled, settings, modified,
 *     originUrl, changedAt, values, valuesChangedAt }
 * or a deletion marker { uid, deleted: true, deletedAt }.
 *
 * Merging is last-writer-wins per script, with stored values tracked separately from
 * code/settings so a value change on one machine doesn't fight a code edit on another.
 * Deletions travel as markers ("tombstones") that expire after 90 days.
 */
/* global B, fflate, getAllScripts, getScript, putScript, getValues, getSettings, saveSettings,
   getIndex, setIndex, installScript, deleteScript, replaceValues, applyRegistration, syncAll,
   getSyncMeta, patchSyncMeta, scriptUid, recChangedAt, getValuesChangedAt, getValueTimes, fetchText,
   b64FromBuffer, u8FromB64, errMsg, queueValues, ports, post, scheduleRefresh, takeSnapshot, updateBadges, SYNCED_SETTINGS, VERSION */
'use strict';

const SYNC_FILE = 'monkeywrench-sync.json';
const SYNC_FORMAT = 'monkeywrench-sync';
const TOMBSTONE_TTL = 90 * 24 * 3600 * 1000;
const SYNC_DEFAULTS = {
  provider: 'off',          // off | firefox | gdrive | webdav
  autoSync: true,
  intervalMinutes: 30,
  syncValues: true,
  syncSettings: true,
  deviceName: '',
  gdrive: { clientId: '' },
  webdav: { url: '', username: '', password: '' },
  lastSync: 0,
  lastResult: null
};

/* ================================================================ config */

let syncConfigCache = null;
async function getSyncConfig() {
  if (!syncConfigCache) {
    const r = (await B.storage.local.get('syncConfig')).syncConfig || {};
    syncConfigCache = Object.assign({}, SYNC_DEFAULTS, r, {
      gdrive: Object.assign({}, SYNC_DEFAULTS.gdrive, r.gdrive || {}),
      webdav: Object.assign({}, SYNC_DEFAULTS.webdav, r.webdav || {})
    });
  }
  return syncConfigCache;
}
async function saveSyncConfig(patch) {
  const cur = await getSyncConfig();
  const next = Object.assign({}, cur, patch || {});
  if (patch && patch.gdrive) next.gdrive = Object.assign({}, cur.gdrive, patch.gdrive);
  if (patch && patch.webdav) next.webdav = Object.assign({}, cur.webdav, patch.webdav);
  next.intervalMinutes = Math.max(0, Number(next.intervalMinutes) || 0);
  syncConfigCache = next;
  await B.storage.local.set({ syncConfig: next });
  return next;
}
async function getAuth() { return (await B.storage.local.get('syncAuth')).syncAuth || {}; }
async function patchAuth(fn) {
  const a = await getAuth();
  fn(a);
  await B.storage.local.set({ syncAuth: a });
  return a;
}

/* ============================================================= providers */

function emptyDoc() {
  return { format: SYNC_FORMAT, version: 1, updatedAt: 0, updatedBy: '', scripts: {}, order: [], orderChangedAt: 0, settings: null, settingsChangedAt: 0 };
}
/**
 * Reads the cloud copy's text. An empty file counts as "no cloud copy yet" (some servers
 * leave a 0-byte file behind after an interrupted upload); anything that isn't JSON gets
 * an error that says what to do instead of a raw parser message.
 */
async function readCloudText(response, where) {
  const text = await response.text();
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch (e) {
    if (/^\s*</.test(text)) {
      throw new Error(`${where} returned a web page instead of the sync file. Check that the address points to a folder you can read and write.`);
    }
    throw new Error(`The sync file on ${where} is damaged. Open Recovery and choose "Make the cloud match this browser" to replace it.`);
  }
}

/*
 * v0.6.0: optimistic concurrency. Each provider remembers what it read ("rev": an ETag,
 * Drive file version or Firefox Sync head) and refuses to write if the cloud copy changed
 * in between; the sync then re-reads, re-merges and tries again.
 */
class SyncConflict extends Error {
  constructor() { super('The cloud copy changed during sync.'); this.name = 'SyncConflict'; }
}
const lastRev = {};   // provider name -> rev seen by the last read (undefined = unknown)

function checkDoc(doc) {
  if (!doc) return null;
  if (doc.format !== SYNC_FORMAT || typeof doc.scripts !== 'object') throw new Error('The cloud file isn\'t a Monkey Wrench sync file.');
  return Object.assign(emptyDoc(), doc);
}

/* ---- Firefox Sync (storage.sync): small quota, so the document is compressed, chunked,
        and slimmed down if needed (scripts with an install link sync as the link). ---- */

const FF_CHUNK = 7000;        // characters per item (Firefox: 8 KB per item incl. key)
const FF_BUDGET = 94000;      // stay under the 100 KB total quota

function packDoc(doc) {
  const bytes = fflate.deflateSync(fflate.strToU8(JSON.stringify(doc)), { level: 9 });
  return b64FromBuffer(bytes);
}
function unpackDoc(b64) {
  return JSON.parse(fflate.strFromU8(fflate.inflateSync(u8FromB64(b64))));
}

/** Shrink a document until it fits Firefox Sync's quota. Returns { doc, packed, notes }. */
function fitForFirefox(doc) {
  const d = JSON.parse(JSON.stringify(doc));
  const notes = [];
  let packed = packDoc(d);
  if (packed.length <= FF_BUDGET) return { doc: d, packed, notes };

  const alive = Object.values(d.scripts).filter((e) => !e.deleted);
  const bySize = (a, b) => ((b.code || '').length - (a.code || '').length);

  // 1. Scripts that can be re-downloaded: keep only their link.
  let linked = 0;
  for (const e of alive.sort(bySize)) {
    if (e.code && e.installUrl && !e.modified) { e.code = null; e.codeFromUrl = true; linked++; }
  }
  if (linked) notes.push(`${linked} script${linked === 1 ? '' : 's'} with an install link sync as the link and re-download on other browsers.`);
  packed = packDoc(d);
  if (packed.length <= FF_BUDGET) return { doc: d, packed, notes };

  // 2. Drop stored values, largest first.
  const valueSize = (e) => (e.values ? JSON.stringify(e.values).length : 0);
  for (const e of alive.slice().sort((a, b) => valueSize(b) - valueSize(a))) {
    if (!e.values) continue;
    e.values = null; e.valueTimes = null; e.valuesOmitted = true;
    notes.push(`Stored values of "${e.name}" didn't fit in Firefox Sync.`);
    packed = packDoc(d);
    if (packed.length <= FF_BUDGET) return { doc: d, packed, notes };
  }

  // 3. Drop code that can't be re-downloaded, largest first.
  for (const e of alive.sort(bySize)) {
    if (!e.code) continue;
    e.code = null; e.codeOmitted = true;
    notes.push(`"${e.name}" is too large for Firefox Sync; only its settings sync. Use Google Drive or WebDAV to sync it.`);
    packed = packDoc(d);
    if (packed.length <= FF_BUDGET) return { doc: d, packed, notes };
  }
  throw new Error('Too many scripts for Firefox Sync\'s 100 KB limit. Use Google Drive or WebDAV.');
}

const firefoxProvider = {
  label: 'Firefox Sync',
  async read() {
    if (!B.storage.sync) throw new Error('This browser has no sync storage.');
    const head = (await B.storage.sync.get('mw:head'))['mw:head'];
    lastRev.firefox = head ? `${head.updatedAt}:${head.length}` : null;
    if (!head || !head.chunks) return null;
    const keys = [];
    for (let i = 0; i < head.chunks; i++) keys.push('mw:c' + i);
    const got = await B.storage.sync.get(keys);
    const b64 = keys.map((k) => got[k] || '').join('');
    if (b64.length !== head.length) throw new Error('Firefox Sync is still downloading Monkey Wrench data; try again in a minute.');
    return unpackDoc(b64);
  },
  async write(doc) {
    const { packed, notes } = fitForFirefox(doc);
    const items = {};
    const n = Math.ceil(packed.length / FF_CHUNK) || 1;
    for (let i = 0; i < n; i++) items['mw:c' + i] = packed.slice(i * FF_CHUNK, (i + 1) * FF_CHUNK);
    const prev = (await B.storage.sync.get('mw:head'))['mw:head'];
    const rev = prev ? `${prev.updatedAt}:${prev.length}` : null;
    if (lastRev.firefox !== undefined && rev !== lastRev.firefox) throw new SyncConflict();
    items['mw:head'] = { v: 1, chunks: n, length: packed.length, updatedAt: doc.updatedAt };
    try { await B.storage.sync.set(items); }
    catch (e) { throw new Error('Firefox Sync refused the data: ' + errMsg(e)); }
    if (prev && prev.chunks > n) {
      const stale = [];
      for (let i = n; i < prev.chunks; i++) stale.push('mw:c' + i);
      await B.storage.sync.remove(stale);
    }
    return { notes };
  },
  async reset() {
    const head = (await B.storage.sync.get('mw:head'))['mw:head'];
    const keys = ['mw:head'];
    for (let i = 0; head && i < head.chunks; i++) keys.push('mw:c' + i);
    await B.storage.sync.remove(keys);
  }
};

/* ---- Google Drive: the hidden per-app folder (appDataFolder), signed in with the user's
        own OAuth client ID through browser.identity. Access tokens last an hour and are
        renewed silently while the browser is signed in to Google. ---- */

const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const GDRIVE_API = 'https://www.googleapis.com/drive/v3';
const GDRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

function gdriveRedirectUrl() {
  try { return B.identity.getRedirectURL(); } catch (e) { return ''; }
}

async function gdriveAuthorize(interactive) {
  const cfg = await getSyncConfig();
  const clientId = (cfg.gdrive.clientId || '').trim();
  if (!clientId) throw new Error('Add your Google OAuth client ID in the Sync tab first.');
  if (!B.identity || !B.identity.launchWebAuthFlow) throw new Error('This browser doesn\'t support extension sign-in (identity API).');
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'token',
    redirect_uri: gdriveRedirectUrl(),
    scope: GDRIVE_SCOPE,
    include_granted_scopes: 'true'
  });
  if (!interactive) params.set('prompt', 'none');
  let responseUrl;
  try {
    responseUrl = await B.identity.launchWebAuthFlow({ url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params, interactive: !!interactive });
  } catch (e) {
    throw new Error(interactive ? 'Google sign-in was cancelled or failed: ' + errMsg(e) : 'Google sign-in expired. Click "Connect Google Drive" in the Sync tab.');
  }
  const hash = new URLSearchParams(String(responseUrl).split('#')[1] || '');
  if (hash.get('error')) throw new Error('Google sign-in failed: ' + hash.get('error'));
  const token = hash.get('access_token');
  if (!token) throw new Error('Google didn\'t return an access token.');
  const expiresIn = Number(hash.get('expires_in')) || 3600;
  await patchAuth((a) => { a.gdrive = Object.assign({}, a.gdrive, { accessToken: token, expiresAt: Date.now() + expiresIn * 1000 }); });
  return token;
}

async function gdriveToken(interactive) {
  const a = await getAuth();
  const t = a.gdrive;
  if (t && t.accessToken && t.expiresAt > Date.now() + 60000) return t.accessToken;
  return gdriveAuthorize(interactive);
}

async function gdriveFetch(url, init, interactive) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await gdriveToken(interactive);
    const r = await fetch(url, Object.assign({}, init, {
      headers: Object.assign({ Authorization: 'Bearer ' + token }, (init && init.headers) || {}),
      credentials: 'omit', cache: 'no-store'
    }));
    if (r.status === 401 && attempt === 0) {
      await patchAuth((a) => { if (a.gdrive) a.gdrive.accessToken = ''; });
      continue;
    }
    if (!r.ok) {
      let detail = '';
      try { detail = (await r.json()).error.message; } catch (e) { /* ignore */ }
      throw new Error(`Google Drive error ${r.status}${detail ? ': ' + detail : ''}`);
    }
    return r;
  }
  throw new Error('Google Drive rejected the sign-in.');
}

async function gdriveVersion(id, interactive) {
  const r = await gdriveFetch(`${GDRIVE_API}/files/${id}?fields=version`, {}, interactive);
  return String((await r.json()).version || '');
}
async function gdriveFileId(interactive, fresh) {
  const a = await getAuth();
  if (!fresh && a.gdrive && a.gdrive.fileId) return a.gdrive.fileId;
  const q = encodeURIComponent(`name='${SYNC_FILE}' and trashed=false`);
  const r = await gdriveFetch(`${GDRIVE_API}/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc&pageSize=10`, {}, interactive);
  const files = (await r.json()).files || [];
  const id = files.length ? files[0].id : null;
  if (id) await patchAuth((x) => { x.gdrive = Object.assign({}, x.gdrive, { fileId: id }); });
  return id;
}

const gdriveProvider = {
  label: 'Google Drive',
  async read(interactive) {
    let id = await gdriveFileId(interactive);
    lastRev.gdrive = null;
    if (!id) return null;
    try {
      lastRev.gdrive = await gdriveVersion(id, interactive);
      const r = await gdriveFetch(`${GDRIVE_API}/files/${id}?alt=media`, {}, interactive);
      return await readCloudText(r, 'Google Drive');
    } catch (e) {
      if (/ 404/.test(errMsg(e))) { // stale cached id
        await patchAuth((a) => { if (a.gdrive) a.gdrive.fileId = ''; });
        id = await gdriveFileId(interactive);
        lastRev.gdrive = null;
        if (!id) return null;
        lastRev.gdrive = await gdriveVersion(id, interactive);
        return readCloudText(await gdriveFetch(`${GDRIVE_API}/files/${id}?alt=media`, {}, interactive), 'Google Drive');
      }
      throw e;
    }
  },
  async write(doc, interactive) {
    const body = JSON.stringify(doc);
    const id = await gdriveFileId(interactive);
    // Drive has no conditional upload; compare the file version just before writing.
    if (lastRev.gdrive !== undefined) {
      if (id) { if ((await gdriveVersion(id, interactive)) !== lastRev.gdrive) throw new SyncConflict(); }
      else if (await gdriveFileId(interactive, true)) throw new SyncConflict();
    }
    if (id) {
      await gdriveFetch(`${GDRIVE_UPLOAD}/files/${id}?uploadType=media`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body
      }, interactive);
      return {};
    }
    const boundary = 'mw' + Math.random().toString(36).slice(2);
    const multipart =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify({ name: SYNC_FILE, parents: ['appDataFolder'], mimeType: 'application/json' }) +
      `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
    const r = await gdriveFetch(`${GDRIVE_UPLOAD}/files?uploadType=multipart&fields=id`, {
      method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body: multipart
    }, interactive);
    const created = await r.json();
    await patchAuth((a) => { a.gdrive = Object.assign({}, a.gdrive, { fileId: created.id }); });
    return {};
  },
  async reset(interactive) {
    const id = await gdriveFileId(interactive);
    if (id) await gdriveFetch(`${GDRIVE_API}/files/${id}`, { method: 'DELETE' }, interactive);
    await patchAuth((a) => { if (a.gdrive) a.gdrive.fileId = ''; });
  }
};

/* ---- WebDAV: Nextcloud, ownCloud, NAS boxes, Koofr, etc. ---- */

async function webdavTarget() {
  const cfg = await getSyncConfig();
  const w = cfg.webdav;
  if (!/^https?:\/\//i.test(w.url || '')) throw new Error('Enter your WebDAV folder URL in the Sync tab.');
  const folder = w.url.replace(/\/*$/, '/');
  const headers = {};
  if (w.username || w.password) {
    headers.Authorization = 'Basic ' + btoa(unescape(encodeURIComponent(`${w.username}:${w.password}`)));
  }
  return { folder, file: folder + SYNC_FILE, headers };
}
function webdavError(r, what) {
  if (r.status === 401 || r.status === 403) return new Error('The WebDAV server rejected the username or password.');
  return new Error(`WebDAV ${what} failed (HTTP ${r.status}).`);
}
const webdavProvider = {
  label: 'WebDAV',
  async read() {
    const t = await webdavTarget();
    const r = await fetch(t.file, { headers: t.headers, credentials: 'omit', cache: 'no-store' });
    if (r.status === 404) { lastRev.webdav = null; return null; }
    if (!r.ok) throw webdavError(r, 'download');
    lastRev.webdav = r.headers.get('ETag') || undefined;
    return readCloudText(r, 'the WebDAV server');
  },
  /** Throws SyncConflict unless the file still has the ETag we read. */
  async unchanged(t) {
    const r = await fetch(t.file, { headers: t.headers, credentials: 'omit', cache: 'no-store' });
    if (!r.ok || r.headers.get('ETag') !== lastRev.webdav) throw new SyncConflict();
  },
  async write(doc) {
    const t = await webdavTarget();
    // If-Match / If-None-Match make the server refuse the upload if someone else wrote first.
    const cond = {};
    // v0.7.0 (B10): a weak ETag (W/"…") never satisfies If-Match, so it's compared by hand.
    const weak = /^W\//.test(lastRev.webdav || '');
    if (weak) await this.unchanged(t);
    else if (lastRev.webdav) cond['If-Match'] = lastRev.webdav;
    else if (lastRev.webdav === null) cond['If-None-Match'] = '*';
    const put = () => fetch(t.file, {
      method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, cond, t.headers),
      body: JSON.stringify(doc), credentials: 'omit'
    });
    let r = await put();
    if (r.status === 412) {
      if (!cond['If-Match']) throw new SyncConflict();
      // Some servers alter the ETag when they compress a reply and then don't recognize it.
      await this.unchanged(t);
      delete cond['If-Match'];
      r = await put();
    }
    if (r.status === 409 || r.status === 404) { // folder missing: create it once
      await fetch(t.folder, { method: 'MKCOL', headers: t.headers, credentials: 'omit' });
      r = await put();
    }
    if (!r.ok) throw webdavError(r, 'upload');
    return {};
  },
  async reset() {
    const t = await webdavTarget();
    await fetch(t.file, { method: 'DELETE', headers: t.headers, credentials: 'omit' });
  }
};

// Tests register extra providers here.
const SYNC_PROVIDERS = { firefox: firefoxProvider, gdrive: gdriveProvider, webdav: webdavProvider };

/* ================================================================ engine */

function httpUrl(u) { return /^https?:\/\//i.test(u || '') ? u : ''; }
/** v0.7.0 (B22): JSON with sorted keys. Browsers store object keys in different orders. */
function stableJson(v) {
  return JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
}
const sameJson = (a, b) => stableJson(a) === stableJson(b);

/**
 * v0.6.0: merge stored values key by key. Each side has values plus per-key change times
 * (a key with a time but no value was deleted then). The newer change wins per key; equal
 * times fall back to a stable comparison so every browser picks the same winner.
 */
function mergeValues(lv, lt, rv, rt, now) {
  lv = lv || {}; rv = rv || {}; lt = lt || {}; rt = rt || {};
  const keys = new Set([...Object.keys(lv), ...Object.keys(rv), ...Object.keys(lt), ...Object.keys(rt)]);
  const values = {}, times = {};
  for (const k of keys) {
    const lTime = lt[k] || (k in lv ? 1 : 0), rTime = rt[k] || (k in rv ? 1 : 0);
    let useRemote = rTime > lTime;
    if (rTime === lTime) useRemote = stableJson([k in rv, rv[k]]) > stableJson([k in lv, lv[k]]);
    const [v, t, has] = useRemote ? [rv[k], rTime, k in rv] : [lv[k], lTime, k in lv];
    if (has) values[k] = v;
    if (t && (has || now - t < TOMBSTONE_TTL)) times[k] = t;   // old deletion markers expire
  }
  return { values, times };
}

/**
 * v0.7.0 (B2): merge the cloud's values into what is stored at this moment, in the script's
 * own write queue, so values saved while the sync was busy are kept.
 */
function mergeStoredValues(id, rv, rt, now) {
  return queueValues(id, async () => {
    const lv = await getValues(id), lt = await getValueTimes(id);
    const m = mergeValues(lv, lt, rv, rt, now);
    m.at = Math.max(0, ...Object.values(m.times));
    m.changed = !sameJson(m.values, lv);
    if (m.changed || !sameJson(m.times, lt)) {
      await B.storage.local.set({ ['values:' + id]: m.values, ['vchanged:' + id]: m.at || now, ['vtimes:' + id]: m.times });
    }
    if (m.changed) {
      for (const ctx of ports.values()) if (ctx.scriptId === id) post(ctx, { ev: 'sync', values: m.values });
      scheduleRefresh(id);
    }
    return m;
  });
}

async function localEntry(rec, cfg) {
  const m = rec.meta;
  const e = {
    uid: scriptUid(m), name: m.name, namespace: m.namespace, version: m.version,
    code: rec.code, installUrl: httpUrl(m.downloadURL) || httpUrl(rec.originUrl),
    enabled: !!rec.enabled, settings: rec.settings || {}, modified: !!rec.modified,
    originUrl: rec.originUrl || '', changedAt: recChangedAt(rec)
  };
  if (cfg.syncValues) {
    e.values = await getValues(rec.id);
    e.valuesChangedAt = await getValuesChangedAt(rec.id);
    e.valueTimes = await getValueTimes(rec.id);
  }
  return e;
}

async function codeForEntry(entry) {
  if (entry.code) return entry.code;
  if (entry.codeFromUrl && entry.installUrl) return fetchText(entry.installUrl);
  return null;
}

/**
 * mode: 'merge' (default), 'pull' (cloud copy wins, this browser matches it),
 *       'push' (this browser wins, cloud copy matches it).
 */
async function syncOnce(mode, interactive, attempt = 0) {
  const cfg = await getSyncConfig();
  const provider = SYNC_PROVIDERS[cfg.provider];
  if (!provider) throw new Error('Sync is turned off.');

  const now = Date.now();
  const result = { at: now, provider: cfg.provider, mode, pulled: [], pushed: [], deletedHere: [], deletedThere: [], errors: [], notes: [] };
  let remoteRaw;
  try { remoteRaw = await provider.read(interactive); }
  catch (e) {
    // "Make the cloud match this browser" replaces a damaged cloud copy.
    if (mode !== 'push' || !/damaged|web page/.test(errMsg(e))) throw e;
    remoteRaw = null;
  }
  const remote = checkDoc(remoteRaw) || emptyDoc();
  const before = JSON.stringify(remote);
  const inCloud = Object.values(remote.scripts).filter((e) => !e.deleted);
  if (mode === 'pull' && !inCloud.length) {
    // v0.7.0 (B1): matching an absent or empty cloud copy would delete every script here, and
    // then in every other browser.
    throw new Error('There are no scripts in the cloud copy, so nothing was changed here. Check the sync settings, or use "Sync now" to upload the scripts in this browser first.');
  }
  // v0.7.0 (R1): keep what a one-sided sync is about to replace.
  if (attempt === 0 && mode === 'pull') result.undo = await takeSnapshot('pull');
  if (attempt === 0 && mode === 'push' && inCloud.length) await takeSnapshot('push', cloudBackup(inCloud));
  const meta = await getSyncMeta();

  const local = new Map(); // uid -> rec
  for (const rec of await getAllScripts()) local.set(scriptUid(rec.meta), rec);
  const uids = new Set([...local.keys(), ...Object.keys(remote.scripts), ...Object.keys(meta.tombstones)]);

  for (const uid of uids) {
    const rec = local.get(uid);
    const R = remote.scripts[uid];
    const tomb = meta.tombstones[uid];
    const seenAt = rec && rec.updatedAt, seenChange = rec && recChangedAt(rec);
    const label = (rec && rec.meta.name) || (R && R.name) || JSON.parse(uid)[1];
    try {
      if (rec) {
        const L = await localEntry(rec, cfg);
        if (!R) {
          if (mode === 'pull') { await deleteScript(rec.id, { fromSync: true }); result.deletedHere.push(label); }
          else { remote.scripts[uid] = L; result.pushed.push(label); }
          continue;
        }
        if (R.deleted) {
          if (mode === 'pull' || (mode !== 'push' && R.deletedAt >= L.changedAt)) {
            await deleteScript(rec.id, { fromSync: true, deletedAt: R.deletedAt });
            result.deletedHere.push(label);
          } else { remote.scripts[uid] = L; result.pushed.push(label); }
          continue;
        }
        // Both alive: code / on-off / per-script settings
        const remoteWins = mode === 'pull' || (mode !== 'push' && R.changedAt > L.changedAt);
        const localWins = mode === 'push' || (mode !== 'pull' && L.changedAt > R.changedAt);
        let entry = Object.assign({}, R);
        if (remoteWins && R.changedAt !== L.changedAt || mode === 'pull') {
          const code = await codeForEntry(R);
          if (code && code !== rec.code) {
            await installScript(code, {
              id: rec.id, url: R.originUrl || undefined, enabled: R.enabled, settings: R.settings,
              modified: R.modified, changedAt: R.changedAt, fromSync: true,
              baseUpdatedAt: seenAt, reason: 'sync'
            });
          } else {
            const fresh = await getScript(rec.id);
            if (!fresh || recChangedAt(fresh) !== seenChange) throw new Error('changed here while syncing; the next sync picks it up');
            fresh.enabled = !!R.enabled;
            fresh.settings = Object.assign({}, fresh.settings, R.settings || {});
            fresh.modified = !!R.modified;
            fresh.changedAt = R.changedAt;
            await putScript(fresh);
            await applyRegistration(fresh);
          }
          result.pulled.push(label);
        } else if (localWins) {
          const keepValues = { values: entry.values, valuesChangedAt: entry.valuesChangedAt, valueTimes: entry.valueTimes, valuesOmitted: entry.valuesOmitted };
          entry = Object.assign({}, L, keepValues);
          result.pushed.push(label);
        }
        // Stored values, tracked separately
        if (cfg.syncValues && mode === 'merge' && R.values && !R.valuesOmitted && R.valueTimes) {
          // Key-by-key merge (both sides are v0.6.0 or newer)
          const m = await mergeStoredValues(rec.id, R.values, R.valueTimes, now);
          const at = m.at;
          if (m.changed && !result.pulled.includes(label)) result.pulled.push(label + ' (values)');
          if (!sameJson(m.values, R.values) || !sameJson(m.times, R.valueTimes)) {
            entry.values = m.values;
            entry.valueTimes = m.times;
            entry.valuesChangedAt = at;
            if (!sameJson(m.values, R.values) && !result.pushed.includes(label)) result.pushed.push(label + ' (values)');
          }
        } else if (cfg.syncValues) {
          const lv = L.valuesChangedAt || 0, rv = R.valuesChangedAt || 0;
          const pullValues = R.values && !R.valuesOmitted && (mode === 'pull' || (mode !== 'push' && rv > lv));
          const pushValues = mode === 'push' || (mode !== 'pull' && lv > rv) ||
            (!R.values && !R.valuesOmitted && L.values && Object.keys(L.values).length > 0) ||
            (mode === 'merge' && R.values && !R.valueTimes && rv === lv);   // upgrade the cloud copy
          if (pullValues) {
            await replaceValues(rec.id, R.values, rv, R.valueTimes || Object.fromEntries(Object.keys(R.values).map((k) => [k, rv])), mode === 'pull' ? null : lv);
            if (!result.pulled.includes(label)) result.pulled.push(label + ' (values)');
          } else if (pushValues) {
            entry.values = L.values;
            entry.valuesChangedAt = lv;
            entry.valueTimes = L.valueTimes;
            delete entry.valuesOmitted;
            if (!result.pushed.includes(label)) result.pushed.push(label + ' (values)');
          }
        }
        remote.scripts[uid] = entry;
        continue;
      }

      // Not installed here
      if (tomb && mode !== 'pull') {
        if (R && !R.deleted && R.changedAt > tomb && mode !== 'push') {
          // edited elsewhere after we deleted it: bring it back
          await installFromEntry(R);
          result.pulled.push(label);
        } else if (!R || !R.deleted) {
          remote.scripts[uid] = { uid, name: label, deleted: true, deletedAt: tomb };
          result.deletedThere.push(label);
        }
        continue;
      }
      if (R && !R.deleted) {
        if (mode === 'push') {
          remote.scripts[uid] = { uid, name: label, deleted: true, deletedAt: now };
          result.deletedThere.push(label);
        } else {
          await installFromEntry(R);
          result.pulled.push(label);
        }
      }
    } catch (e) {
      result.errors.push(`${label}: ${errMsg(e).replace(/^CONFLICT:.*/, 'changed here while syncing; the next sync picks it up')}`);
    }
  }

  // Execution order
  const idByUid = new Map();
  for (const rec of await getAllScripts()) idByUid.set(scriptUid(rec.meta), rec.id);
  // On a tie (e.g. nobody has reordered yet) the cloud order wins, so browsers converge.
  const remoteOrderWins = mode === 'pull' || (mode !== 'push' && (remote.orderChangedAt || 0) >= meta.orderChangedAt);
  if (remoteOrderWins && remote.order && remote.order.length) {
    const rank = new Map(remote.order.map((u, i) => [u, i]));
    const ids = await getIndex();
    const uidOf = new Map([...idByUid].map(([u, id]) => [id, u]));
    // Scripts the cloud order knows are rearranged into the slots they occupy here;
    // scripts it doesn't know yet (new or just renamed on this browser) keep their place.
    const known = ids.filter((id) => rank.has(uidOf.get(id)));
    const knownSorted = known.slice().sort((a, b) => rank.get(uidOf.get(a)) - rank.get(uidOf.get(b)));
    let k = 0;
    const sorted = ids.map((id) => (rank.has(uidOf.get(id)) ? knownSorted[k++] : id));
    if (sorted.join() !== ids.join()) { await setIndex(sorted); await syncAll(); result.notes.push('Execution order updated from the cloud.'); }
    await patchSyncMeta((m) => { m.orderChangedAt = remote.orderChangedAt; });
  } else {
    remote.orderChangedAt = Math.max(meta.orderChangedAt, remote.orderChangedAt || 0);
  }
  const uidById = new Map([...idByUid].map(([u, id]) => [id, u]));
  remote.order = (await getIndex()).map((id) => uidById.get(id)).filter(Boolean);

  // Settings
  if (cfg.syncSettings) {
    const remoteSettingsWin = remote.settings && (mode === 'pull' || (mode !== 'push' && remote.settingsChangedAt > meta.settingsChangedAt));
    if (remoteSettingsWin) {
      const patch = {};
      for (const k of SYNCED_SETTINGS) if (k in remote.settings) patch[k] = remote.settings[k];
      await saveSettings(patch, { fromSync: true });
      await patchSyncMeta((m) => { m.settingsChangedAt = remote.settingsChangedAt; });
      if (typeof setupAlarm === 'function') await setupAlarm(true);
    } else if (!remote.settings || meta.settingsChangedAt > remote.settingsChangedAt || mode === 'push') {
      const s = await getSettings();
      remote.settings = {};
      for (const k of SYNCED_SETTINGS) remote.settings[k] = s[k];
      remote.settingsChangedAt = meta.settingsChangedAt || now;
    }
  }

  // v0.7.0 (R8): sites with scripts disabled, merged one site at a time like stored values
  if (cfg.syncSettings) {
    const asValues = (list) => Object.fromEntries((list || []).map((x) => [x, true]));
    const here = (await getSettings()).siteBlocklist || [];
    const lv = asValues(here), R = remote.siteBlocks || { hosts: [], times: {} };
    let m = mergeValues(lv, meta.siteTimes, asValues(R.hosts), R.times, now);
    if (mode === 'pull' && remote.siteBlocks) m = { values: asValues(R.hosts), times: R.times || {} };
    if (mode === 'push') m = { values: lv, times: Object.assign({}, meta.siteTimes) };
    const hosts = Object.keys(m.values).sort();
    if (!sameJson(hosts, here.slice().sort())) {
      await saveSettings({ siteBlocklist: hosts }, { fromSync: true });
      await syncAll();
    }
    if (!sameJson(m.times, meta.siteTimes)) await patchSyncMeta((x) => { x.siteTimes = m.times; });
    if (hosts.length || Object.keys(m.times).length || remote.siteBlocks) {
      const next = { hosts, times: m.times };
      if (!sameJson(next, remote.siteBlocks)) remote.siteBlocks = next;
    }
  }

  // Expire old deletion markers (cloud and local)
  for (const [uid, e] of Object.entries(remote.scripts)) {
    if (e.deleted && now - e.deletedAt > TOMBSTONE_TTL) delete remote.scripts[uid];
  }
  await patchSyncMeta((m) => {
    for (const [uid, t] of Object.entries(m.tombstones)) if (now - t > TOMBSTONE_TTL) delete m.tombstones[uid];
  });

  // Upload if anything changed
  if (JSON.stringify(remote) !== before) {
    remote.updatedAt = now;
    remote.updatedBy = cfg.deviceName || 'Monkey Wrench ' + VERSION;
    const w = await provider.write(remote, interactive);
    if (w && w.notes) result.notes.push(...w.notes);
    result.uploaded = true;
  }
  updateBadges();
  return result;
}

/** Cloud scripts in backup form, for the safety backup taken before they are replaced. */
function cloudBackup(entries) {
  return {
    format: 'monkeywrench-backup', version: 2, exportedAt: new Date().toISOString(), settings: null,
    scripts: entries.filter((e) => e.code).map((e) => ({
      name: e.name, namespace: e.namespace, code: e.code, enabled: e.enabled, originUrl: e.originUrl || '',
      settings: e.settings || {}, modified: !!e.modified, values: e.values || undefined, valueTimes: e.valueTimes || undefined
    }))
  };
}

async function installFromEntry(R) {
  const code = await codeForEntry(R);
  if (!code) throw new Error('its code isn\'t in the cloud copy (too large for Firefox Sync); install it here manually');
  await installScript(code, {
    url: R.originUrl || undefined, enabled: R.enabled, settings: R.settings, modified: R.modified,
    changedAt: R.changedAt, values: R.values && !R.valuesOmitted ? R.values : undefined,
    valuesChangedAt: R.valuesChangedAt, valueTimes: R.valueTimes || undefined, fromSync: true, reason: 'sync'
  });
}

let syncInFlight = null;
let syncInFlightMode = '';
function runSync({ mode = 'merge', interactive = false } = {}) {
  // Joining a running sync is fine for the same mode; a different one (e.g. "make the cloud
  // match this browser" during an automatic merge) runs right after it instead.
  if (syncInFlight) {
    if (syncInFlightMode === mode) return syncInFlight;
    return syncInFlight.catch(() => {}).then(() => runSync({ mode, interactive }));
  }
  syncInFlightMode = mode;
  syncInFlight = (async () => {
    let result;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          result = await syncOnce(mode, interactive, attempt);
          if (attempt) result.notes.push('Another browser synced at the same time; its changes were merged too.');
          break;
        }
        catch (e) {
          if (!(e instanceof SyncConflict) || attempt >= 2) throw e;
          await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500));
        }
      }
    } catch (e) {
      result = { at: Date.now(), mode, failed: true, errors: [errMsg(e)], pulled: [], pushed: [], deletedHere: [], deletedThere: [], notes: [] };
    }
    await saveSyncConfig({ lastResult: result, lastSync: result.failed ? (await getSyncConfig()).lastSync : result.at });
    return result;
  })().finally(() => { syncInFlight = null; });
  return syncInFlight;
}

/* ============================================================ scheduling */

function scheduleAutoSync() {
  getSyncConfig().then((cfg) => {
    if (cfg.provider === 'off' || !cfg.autoSync) return;
    B.alarms.get('mw-sync-soon').then((a) => {
      if (!a) B.alarms.create('mw-sync-soon', { delayInMinutes: 1 });
    });
  }).catch(() => {});
}

async function setupSyncAlarm() {
  const cfg = await getSyncConfig();
  await B.alarms.clear('mw-sync');
  if (cfg.provider !== 'off' && cfg.autoSync && cfg.intervalMinutes > 0) {
    B.alarms.create('mw-sync', { delayInMinutes: Math.min(5, cfg.intervalMinutes), periodInMinutes: cfg.intervalMinutes });
  }
}

B.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'mw-sync' || alarm.name === 'mw-sync-soon') runSync({}).catch(() => {});
});
B.runtime.onStartup.addListener(() => { scheduleAutoSync(); setupSyncAlarm().catch(() => {}); });

/* ============================================================== commands */

async function syncPublicState() {
  const cfg = await getSyncConfig();
  const auth = await getAuth();
  const safe = JSON.parse(JSON.stringify(cfg));
  safe.webdav.hasPassword = !!cfg.webdav.password;
  safe.webdav.password = '';
  return {
    config: safe,
    redirectUrl: gdriveRedirectUrl(),
    // Basic auth over plain http sends the password readable by anyone on the network.
    insecureWebdav: /^http:\/\//i.test(cfg.webdav.url || '') && !/^http:\/\/(localhost|127\.|\[::1\])/i.test(cfg.webdav.url) && !!(cfg.webdav.username || cfg.webdav.password),
    gdriveConnected: !!(auth.gdrive && auth.gdrive.accessToken),
    firefoxAvailable: !!B.storage.sync,
    running: !!syncInFlight
  };
}

async function syncCommand(msg) {
  switch (msg.cmd) {
    case 'syncState': return syncPublicState();
    case 'syncSaveConfig': {
      const patch = Object.assign({}, msg.patch || {});
      // An empty password field means "keep the saved one".
      if (patch.webdav && !patch.webdav.password) delete patch.webdav.password;
      const before = await getSyncConfig();
      if (patch.gdrive && patch.gdrive.clientId !== undefined && patch.gdrive.clientId !== before.gdrive.clientId) {
        await patchAuth((a) => { a.gdrive = {}; });
      }
      await saveSyncConfig(patch);
      await setupSyncAlarm();
      return syncPublicState();
    }
    case 'syncConnectGoogle': {
      await gdriveAuthorize(true);
      return syncPublicState();
    }
    case 'syncDisconnectGoogle': {
      const a = await getAuth();
      const token = a.gdrive && a.gdrive.accessToken;
      if (token) fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(token), { method: 'POST', credentials: 'omit' }).catch(() => {});
      await patchAuth((x) => { x.gdrive = {}; });
      return syncPublicState();
    }
    case 'syncNow': return runSync({ mode: msg.mode || 'merge', interactive: true });
    case 'syncResetCloud': {
      const cfg = await getSyncConfig();
      const p = SYNC_PROVIDERS[cfg.provider];
      if (!p) throw new Error('Sync is turned off.');
      await p.reset(true);
      return true;
    }
    default: throw new Error('Unknown command: ' + msg.cmd);
  }
}
