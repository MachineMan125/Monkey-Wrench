/*
 * Monkey Wrench — asking about unlisted hosts (v0.7.0, R6). With "Enforce @connect" on, a
 * request to a host the script didn't declare opens a small window instead of just failing.
 * Loaded after background.js and shares its scope.
 */
/* global B, getSettings, getScript, putScript, connectAllowed, hostInList, noteLocalChange */
'use strict';

const CONNECT_PAGE = B.runtime.getURL('src/connect/connect.html');
const ASK_TIMEOUT = 60000;
const ASK_MAX_PER_SCRIPT = 3;
const asks = [];                 // waiting questions, oldest first
let askWindow = null;            // id of the open window
let askOpening = false;

// Answers that last until the browser closes: "<scriptId>|<host>" -> true / false
let askSession = {};
const askSessionReady = B.storage.session.get('connectSession')
  .then((r) => { askSession = Object.assign(r.connectSession || {}, askSession); }).catch(() => {});
function rememberAsk(key, ok) {
  askSession[key] = ok;
  B.storage.session.set({ connectSession: askSession }).catch(() => {});
}
function sessionAllows(scriptId, host) { return askSession[scriptId + '|' + host] === true; }

/** True if the request may go ahead, asking the user when that's allowed and useful. */
async function connectGate(ctx, url) {
  const settings = await getSettings();
  await askSessionReady;
  if (connectAllowed(ctx, url)) return true;
  if (!settings.askConnect) return false;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return false; }
  if (!host || hostInList(host, (ctx.rec.settings || {}).connectDeny)) return false;
  const key = ctx.scriptId + '|' + host;
  if (key in askSession) return askSession[key];
  const same = asks.find((a) => a.key === key);
  if (same) return same.promise;
  if (asks.filter((a) => a.scriptId === ctx.scriptId).length >= ASK_MAX_PER_SCRIPT) return false;
  const ask = { id: crypto.randomUUID(), key, scriptId: ctx.scriptId, name: ctx.rec.meta.name, host, page: ctx.url };
  ask.promise = new Promise((resolve) => { ask.resolve = resolve; });
  ask.timer = setTimeout(() => settleAsk(ask, false), ASK_TIMEOUT);
  asks.push(ask);
  openAskWindow();
  return ask.promise;
}
function settleAsk(ask, ok) {
  const i = asks.indexOf(ask);
  if (i < 0) return;
  asks.splice(i, 1);
  clearTimeout(ask.timer);
  ask.resolve(ok);
  if (!asks.length && askWindow != null) { const w = askWindow; askWindow = null; B.windows.remove(w).catch(() => {}); }
}
async function openAskWindow() {
  if (askWindow != null || askOpening) return;
  askOpening = true;
  try {
    const w = await B.windows.create({ url: CONNECT_PAGE, type: 'popup', width: 480, height: 400 });
    askWindow = w.id;
    if (!asks.length) { askWindow = null; B.windows.remove(w.id).catch(() => {}); }
  } catch (e) { asks.slice().forEach((a) => settleAsk(a, false)); }
  finally { askOpening = false; }
}
B.windows.onRemoved.addListener((id) => {
  if (id !== askWindow) return;
  askWindow = null;
  // Closing the window means "no" for now.
  asks.slice().forEach((a) => { rememberAsk(a.key, false); settleAsk(a, false); });
});

async function connectCommand(msg) {
  if (msg.cmd === 'connectInfo') {
    const a = asks[0];
    return a ? { id: a.id, name: a.name, host: a.host, page: a.page, more: asks.length - 1 } : null;
  }
  if (msg.cmd !== 'connectAnswer') throw new Error('Unknown command: ' + msg.cmd);
  const ask = asks.find((a) => a.id === msg.id);
  if (!ask) return null;
  const ok = msg.answer === 'allow' || msg.answer === 'always';
  if (msg.answer === 'allow' || msg.answer === 'block') rememberAsk(ask.key, ok);
  else {
    const rec = await getScript(ask.scriptId);
    if (rec) {
      const s = Object.assign({}, rec.settings);
      const field = ok ? 'connectAllow' : 'connectDeny';
      const host = msg.answer === 'blockall' ? '*' : ask.host;
      s[field] = Array.from(new Set((s[field] || []).concat(host)));
      rec.settings = s;
      rec.changedAt = Date.now();
      await putScript(rec);
      noteLocalChange();
    }
  }
  if (msg.answer === 'blockall') asks.filter((a) => a.scriptId === ask.scriptId).forEach((a) => settleAsk(a, false));
  settleAsk(ask, ok);
  return connectCommand({ cmd: 'connectInfo' });
}
