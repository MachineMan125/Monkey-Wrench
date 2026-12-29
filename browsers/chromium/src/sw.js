/* Monkey Wrench — Chromium service worker entry. Scripts share one global scope, like
   the <script> list in the Firefox manifest. */
importScripts(
  'compat.js',
  '../vendor/fflate.js',
  'lib/meta.js',
  'lib/gm-runtime.js',
  'lib/page-bridge.js',
  'background.js',
  'safety.js',
  'connect-ask.js',
  'platform/chromium.js',
  'sync.js'
);
