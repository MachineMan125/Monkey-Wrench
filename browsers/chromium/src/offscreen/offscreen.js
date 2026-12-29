/* Monkey Wrench — offscreen helper (Chromium). The service worker has no DOM, clipboard
   or blob: URLs, so GM_setClipboard and large GM_download files are handled here. */
'use strict';

function copy(data, type) {
  const text = type === 'html'
    ? (new DOMParser().parseFromString(data, 'text/html').body.textContent || '')
    : data;
  const onCopy = (e) => {
    e.clipboardData.setData('text/plain', text);
    if (type === 'html') e.clipboardData.setData('text/html', data);
    e.preventDefault();
  };
  document.addEventListener('copy', onCopy);
  const ta = document.getElementById('ta');
  ta.value = text;
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } finally { document.removeEventListener('copy', onCopy); }
  if (!ok) throw new Error('Clipboard write failed');
}

function blobUrl(b64, mime) {
  const s = atob(b64 || '');
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'mw-offscreen') return undefined;
  if (sender.id !== chrome.runtime.id) return undefined;
  try {
    if (msg.cmd === 'copy') copy(String(msg.data == null ? '' : msg.data), msg.type);
    else if (msg.cmd === 'blob') { sendResponse({ ok: true, url: blobUrl(msg.b64, msg.mime) }); return undefined; }
    else if (msg.cmd === 'revoke') { if (/^blob:/.test(msg.url || '')) URL.revokeObjectURL(msg.url); }
    sendResponse({ ok: true });
  } catch (e) {
    sendResponse({ ok: false, error: String((e && e.message) || e) });
  }
  return undefined;
});
