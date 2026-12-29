/*
 * Monkey Wrench — Ladybird shim.
 * Ladybird has no Manifest V3 userScripts API yet, so this provides the parts
 * Monkey Wrench uses on top of Manifest V2 contentScripts.register().
 */
'use strict';
const MWLB = (() => {
  const N = browser;
  const EXT = N.runtime.getURL('');
  const regs = new Map();   // id -> registration
  let handles = [];         // live contentScripts handles
  let chain = Promise.resolve();

  /* "@grant none" scripts want the page's own window: inject a <script>, and if the
     site's CSP refuses it, run in the content-script world instead. */
  function wrap(code, world, pageOnly) {
    if (world !== 'MAIN') return code;
    const inPage = 'document.currentScript.setAttribute("data-mw-ran","1");\n' + code;
    return `(function () {
  var s = null;
  try {
    s = document.createElement('script');
    s.textContent = ${JSON.stringify(inPage)};
    (document.head || document.documentElement).appendChild(s);
    s.remove();
  } catch (e) { /* Trusted Types or no document element */ }
  if (!${!!pageOnly} && (!s || !s.hasAttribute('data-mw-ran'))) {
${code}
  }
})();`;
  }

  /* contentScripts has no update(), so every change re-registers the set in ID order. */
  function apply() {
    const run = async () => {
      const old = handles;
      handles = [];
      for (const h of old) { try { await h.unregister(); } catch (e) { console.warn('[MW shim]', e); } }
      for (const r of Array.from(regs.values()).sort((a, b) => (a.id < b.id ? -1 : 1))) {
        const o = {
          matches: r.matches, allFrames: !!r.allFrames, runAt: r.runAt || 'document_idle',
          // 0.7.3: the page helper is useless outside the page's world, so it has no fallback.
          js: r.js.map((j) => ({ code: wrap(j.code, r.world, /page-bridge$/.test(r.id)) }))
        };
        if (r.excludeMatches && r.excludeMatches.length) o.excludeMatches = r.excludeMatches;
        try { handles.push(await N.contentScripts.register(o)); }
        catch (e) { console.error('[MW shim] could not register', r.id, e); }
      }
    };
    chain = chain.then(run, run);
    return chain;
  }

  const userScripts = {
    async register(list) { for (const r of list) regs.set(r.id, r); await apply(); },
    async update(list) { for (const r of list) regs.set(r.id, Object.assign({}, regs.get(r.id), r)); await apply(); },
    async unregister(filter) {
      if (filter && filter.ids) filter.ids.forEach((id) => regs.delete(id));
      else regs.clear();
      await apply();
    },
    async getScripts() { return Array.from(regs.values()); }
  };

  /* Without a user-script world, script messages arrive on the ordinary events. */
  const fromPage = (sender) => !!sender && sender.id === N.runtime.id && !String(sender.url || '').startsWith(EXT);
  const onUserScriptMessage = {
    addListener(fn) {
      N.runtime.onMessage.addListener((msg, sender, reply) =>
        (fromPage(sender) && msg && typeof msg.scriptId === 'string' ? fn(msg, sender, reply) : undefined));
    }
  };
  const onUserScriptConnect = N.runtime.onConnect && {
    addListener(fn) {
      N.runtime.onConnect.addListener((port) => { if (port.name === 'sk-gm' && fromPage(port.sender)) fn(port); });
    }
  };

  const overlay = (target, extra) => new Proxy({}, {
    get(_, key) {
      if (key in extra) return extra[key];
      const v = target[key];
      return typeof v === 'function' ? v.bind(target) : v;
    }
  });
  const permissions = N.permissions && overlay(N.permissions, {
    contains: (p) => (p.permissions && p.permissions.includes('userScripts')
      ? Promise.resolve(true) : N.permissions.contains(p))
  });

  return {
    browser: overlay(N, {
      userScripts,
      runtime: overlay(N.runtime, { onUserScriptMessage, onUserScriptConnect }),
      action: N.browserAction,
      permissions
    })
  };
})();
