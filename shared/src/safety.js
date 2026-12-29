/*
 * Monkey Wrench — safety nets (v0.7.0): automatic backups before anything sweeping (R1) and a
 * per-script version history (R2). Loaded after background.js and shares its scope.
 */
/* global B, exportBackup, importItems, deleteScript, getAllScripts, getIndex, setIndex, getScript,
   syncAll, scriptUid, recCache, updateBadges */
'use strict';

/* ------------------------------------------------------- automatic backups */

const SNAP_LABELS = {
  pull: 'Before this browser was made to match the cloud',
  push: 'Cloud copy, before it was replaced by this browser',
  import: 'Before an import',
  update: 'Before a bulk update',
  undo: 'Before a safety backup was restored'
};
const SNAP_KEEP = { pull: 2, push: 2, import: 2, update: 1, undo: 2 };

async function snapList() { return (await B.storage.local.get('snaps')).snaps || []; }

let snapChain = Promise.resolve();
/** Saves everything (scripts, values, settings, order) under a reason; old ones roll off. */
function takeSnapshot(kind, backup) {
  const p = snapChain.then(async () => {
    const data = backup || await exportBackup();
    if (!data.scripts.length) return null;
    const list = await snapList();
    const at = Math.max(Date.now(), ...list.map((s) => s.at + 1));
    list.unshift({ at, kind, count: data.scripts.length });
    const seen = {};
    const keep = [], drop = [];
    for (const s of list) {
      seen[s.kind] = (seen[s.kind] || 0) + 1;
      (seen[s.kind] <= (SNAP_KEEP[s.kind] || 1) ? keep : drop).push(s);
    }
    await B.storage.local.set({ ['snap:' + at]: data, snaps: keep });
    if (drop.length) await B.storage.local.remove(drop.map((s) => 'snap:' + s.at));
    return at;
  });
  snapChain = p.catch(() => {});
  return p;
}

/** Puts a backup back. Local ones restore exactly; a cloud copy only adds or replaces scripts. */
async function restoreSnapshot(at) {
  const entry = (await snapList()).find((s) => s.at === at);
  const data = entry && (await B.storage.local.get('snap:' + at))['snap:' + at];
  if (!data) throw new Error('That safety backup is no longer there.');
  await takeSnapshot('undo');
  const results = await importItems(data.scripts, data.settings || null, 'restore');
  const failed = results.filter((r) => !r.ok);
  if (entry.kind !== 'push') {
    const uidOfItem = (s) => scriptUid({ name: s.name, namespace: s.namespace });
    const want = data.scripts.map(uidOfItem);
    // Only remove extras once everything in the backup is safely back.
    if (!failed.length) {
      for (const r of await getAllScripts()) if (!want.includes(scriptUid(r.meta))) await deleteScript(r.id);
    }
    const byUid = new Map((await getAllScripts()).map((r) => [scriptUid(r.meta), r.id]));
    const order = want.map((u) => byUid.get(u)).filter(Boolean);
    await setIndex(order.concat((await getIndex()).filter((i) => !order.includes(i))));
    await patchSyncMeta((m) => { m.orderChangedAt = Date.now(); });
    await syncAll();
  }
  updateBadges();
  return { restored: results.length - failed.length, total: results.length, errors: failed.map((r) => `${r.name}: ${r.error}`) };
}

/* --------------------------------------------------------- version history */

const HIST_MAX = 20;
const HIST_CHARS = 4000000;      // per script
const HIST_EDIT_GAP = 5 * 60000; // edits saved within this time count as one step

async function getHistory(id) { const k = 'hist:' + id; return (await B.storage.local.get(k))[k] || []; }

/** Keeps the version that is about to be replaced. */
async function pushHistory(rec, reason) {
  const list = await getHistory(rec.id);
  const now = Date.now();
  if (reason === 'edit' && list[0] && list[0].reason === 'edit' && now - list[0].savedAt < HIST_EDIT_GAP) return;
  if (list[0] && list[0].code === rec.code) return;
  list.unshift({ savedAt: now, from: rec.updatedAt || 0, version: rec.meta.version, code: rec.code, reason });
  let chars = 0;
  const keep = list.slice(0, HIST_MAX).filter((h, i) => { chars += h.code.length; return i === 0 || chars <= HIST_CHARS; });
  await B.storage.local.set({ ['hist:' + rec.id]: keep });
}

async function safetyCommand(msg) {
  switch (msg.cmd) {
    case 'safetyList': return (await snapList()).map((s) => Object.assign({ label: SNAP_LABELS[s.kind] || s.kind }, s));
    case 'safetyRestore': return restoreSnapshot(msg.at);
    case 'safetyDelete':
      await B.storage.local.set({ snaps: (await snapList()).filter((s) => s.at !== msg.at) });
      await B.storage.local.remove('snap:' + msg.at);
      return true;
    case 'historyList': return (await getHistory(msg.id)).map(({ code, ...h }) => Object.assign(h, { size: code.length }));
    case 'historyGet': {
      const h = (await getHistory(msg.id)).find((x) => x.savedAt === msg.savedAt);
      if (!h) throw new Error('That version is no longer stored.');
      return h.code;
    }
    default: throw new Error('Unknown command: ' + msg.cmd);
  }
}
