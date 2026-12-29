/* Monkey Wrench — lets shared code use the `browser` namespace on Chromium too.
   Chromium's MV3 `chrome.*` APIs return promises, so they can stand in directly. */
if (typeof globalThis.browser === 'undefined' && typeof globalThis.chrome !== 'undefined') {
  globalThis.browser = globalThis.chrome;
}
