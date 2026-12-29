/* Monkey Wrench — "may this script contact this host?" window (v0.7.0, R6) */
/* global UI */
'use strict';

const { api, h, applyTheme } = UI;
const box = document.getElementById('box');
let shown = '';

function render(q) {
  if (!q) { window.close(); return; }
  if (q.id === shown) return;
  shown = q.id;
  let page = '';
  try { page = new URL(q.page).host; } catch (e) { /* unknown page */ }
  const btn = (text, answer) => h('button', { class: 'btn', disabled: true, onclick: () => answerWith(q.id, answer) }, text);
  const buttons = [btn('Allow for now', 'allow'), btn('Always allow', 'always'), btn('Block for now', 'block'), btn('Always block', 'never')];
  const all = h('button', { class: 'btn sm ghost', disabled: true, onclick: () => answerWith(q.id, 'blockall') }, 'Block every host this script didn\'t list');
  box.replaceChildren(
    h('h1', {}, `“${q.name}” wants to contact a site it didn't list`),
    h('code', { class: 'host' }, q.host),
    h('p', { class: 'muted small' }, (page ? `Running on ${page}. ` : '') + '"For now" lasts until you close the browser. You can change saved answers in the script\'s Settings tab.'),
    h('div', { class: 'grid' }, buttons), all,
    h('p', { class: 'muted small' }, q.more ? `${q.more} more waiting.` : '')
  );
  // The window can pop up mid-click or mid-keystroke, so the buttons wake up after a moment.
  setTimeout(() => [...buttons, all].forEach((b) => { b.disabled = false; }), 600);
}
async function answerWith(id, answer) {
  box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  render(await api('connectAnswer', { id, answer }).catch(() => null));
}
api('state').then((s) => applyTheme(s.settings.editorTheme)).catch(() => {});
const poll = () => api('connectInfo').then(render).catch(() => window.close());
poll();
setInterval(poll, 5000);   // also keeps the background awake while the question is open
