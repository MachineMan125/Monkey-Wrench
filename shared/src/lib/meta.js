/*
 * Monkey Wrench — shared helpers: metadata parsing, URL matching, grants, versions.
 * Loaded by the background script and every extension page. createMatcher() is also
 * embedded (via toString) into each generated user script, so it must stay self-contained.
 */
(function (root) {
  'use strict';

  /* ------------------------------------------------------------------ matching */

  function createMatcher() {
    'use strict';
    var cache = {};
    function esc(s) { return s.replace(/[.+?^${}()|[\]\\\/]/g, '\\$&'); }

    function matchPatternToRegExp(pattern) {
      var key = 'm' + pattern;
      if (key in cache) return cache[key];
      var re = null;
      if (pattern === '<all_urls>') {
        re = /^(?:https?|wss?|ftp):\/\/|^file:\/\//;
      } else {
        var m = /^(\*|http\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(pattern);
        if (m) {
          var scheme = m[1].toLowerCase();
          if (scheme === 'http*') scheme = '*';   // v0.7.0 (B7): Tampermonkey / Violentmonkey form
          var host = m[2].toLowerCase();
          var path = m[3] || '/*';
          var src = '^' + (scheme === '*' ? 'https?' : esc(scheme)) + ':\\/\\/';
          if (host === '*') src += '[^/]*';
          else if (host.indexOf('*.') === 0) src += '(?:[^/:@]+\\.)?' + host.slice(2).split('*').map(esc).join('[^/]*');   // v0.7.1: *.google.*
          else src += host.split('*').map(esc).join('[^/]*');
          if (host && host !== '*' && !/:\d+$/.test(host)) src += '(?::\\d+)?';
          src += path.split('*').map(esc).join('.*') + '$';
          try { re = new RegExp(src); } catch (e) { re = null; }
        }
      }
      cache[key] = re;
      return re;
    }

    function globToRegExp(glob) {
      var key = 'g' + glob;
      if (key in cache) return cache[key];
      var re = null;
      var rx = /^\/(.+)\/([imsuy]*)g?([imsuy]*)$/.exec(glob);
      if (rx) {
        try { re = new RegExp(rx[1], (rx[2] + rx[3]).replace('g', '')); } catch (e) { re = null; }
      } else {
        var src = glob.split('*').map(esc).join('.*');
        // Greasemonkey ".tld" magic: matches any top-level domain (incl. co.uk style)
        src = src.replace(/\\\.tld(?=\\\/|:|$)/gi, '\\.[a-z]{2,24}(?:\\.[a-z]{2})?');
        try { re = new RegExp('^' + src + '$', 'i'); } catch (e) { re = null; }
      }
      cache[key] = re;
      return re;
    }

    function any(list, toRe, url) {
      if (!list) return false;
      for (var i = 0; i < list.length; i++) {
        var r = toRe(list[i]);
        if (r && r.test(url)) return true;
      }
      return false;
    }

    function shouldRun(rules, url) {
      url = String(url);
      var noHash = url.replace(/#.*$/, '');
      if (any(rules.excludeMatch, matchPatternToRegExp, noHash)) return false;
      // v0.7.0 (B18): @include / @exclude are tried with and without the #hash, so a rule with
      // no wildcard still matches https://example.com/page#section.
      if (any(rules.exclude, globToRegExp, url) || any(rules.exclude, globToRegExp, noHash)) return false;
      var hasRules = (rules.match && rules.match.length) || (rules.include && rules.include.length);
      if (!hasRules) return true;
      return any(rules.match, matchPatternToRegExp, noHash) || any(rules.include, globToRegExp, url) || any(rules.include, globToRegExp, noHash);
    }

    return { matchPatternToRegExp: matchPatternToRegExp, globToRegExp: globToRegExp, shouldRun: shouldRun };
  }

  /** True if the browser's userScripts/content-script API accepts this match pattern as-is. */
  function isValidMatchPattern(p) {
    if (p === '<all_urls>') return true;
    if (/^file:\/\/\/.*$/.test(p)) return true;
    return /^(?:\*|https?|wss?|ftp):\/\/(?:\*|\*\.[^/*:]+|[^/*:]+)\/.*$/.test(p);
  }

  /**
   * v0.7.0 (R4): the smallest browser match pattern that covers a @match / @include rule,
   * going by its host, or null when only <all_urls> will do. The runtime still applies the
   * exact rule; this keeps scripts from being loaded into sites they can't match.
   */
  function coarsePattern(p) {
    var m = /^(\*|https?|http\*):\/\/([^/]*)(?:\/.*)?$/i.exec(p);
    if (!m) return null;
    var scheme = m[1].toLowerCase(), host = m[2].toLowerCase().replace(/:(?:\d+|\*)$/, '');
    if (/\.tld$/.test(host)) return null;
    if (host !== '*' && !/^(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(host)) return null;
    return (scheme === 'http*' ? '*' : scheme) + '://' + host + '/*';
  }
  /** Match patterns to register a script with (never narrower than its rules). */
  function registrationMatches(rules) {
    var out = [];
    var all = rules.match.map(function (p) { return isValidMatchPattern(p) ? p : coarsePattern(p); })
      .concat(rules.include.map(coarsePattern));
    if (!all.length) return ['<all_urls>'];
    for (var i = 0; i < all.length; i++) {
      if (!all[i]) return ['<all_urls>'];
      if (out.indexOf(all[i]) < 0) out.push(all[i]);
    }
    return out;
  }

  /* ------------------------------------------------------------------ metadata */

  function parseMeta(code) {
    var block = /(?:^|\n)[ \t]*\/\/[ \t]*==UserScript==[^\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\/\/[ \t]*==\/UserScript==/.exec(code);
    if (!block) return null;
    var meta = {
      name: '', namespace: '', version: '', description: '', author: '',
      icon: '', homepage: '', updateURL: '', downloadURL: '', supportURL: '', license: '',
      runAt: 'document-idle', noframes: false, injectInto: '',
      match: [], include: [], exclude: [], excludeMatch: [],
      grant: [], require: [], resource: [], connect: [], antifeature: [], tag: [],
      locales: {}, other: {},
      metaStr: block[0].replace(/^\n/, '')
    };
    var lines = block[1].split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var m = /^\s*\/\/\s*@(\S+)(?:\s+(.*?))?\s*$/.exec(lines[i]);
      if (!m) continue;
      var parts = m[1].split(':');
      var key = parts[0].toLowerCase();
      var locale = parts[1];
      var value = (m[2] || '').trim();
      if (locale && (key === 'name' || key === 'description')) {
        (meta.locales[locale] = meta.locales[locale] || {})[key] = value;
        continue;
      }
      switch (key) {
        case 'name': case 'namespace': case 'version': case 'description': case 'author': case 'license':
          if (!meta[key]) meta[key] = value; break;
        case 'icon': case 'iconurl': case 'defaulticon': case 'icon64': case 'icon64url':
          if (!meta.icon) meta.icon = value; break;
        case 'homepage': case 'homepageurl': case 'website': case 'source':
          if (!meta.homepage) meta.homepage = value; break;
        case 'updateurl': meta.updateURL = value; break;
        case 'downloadurl': case 'installurl': meta.downloadURL = value; break;
        case 'supporturl': meta.supportURL = value; break;
        case 'run-at': meta.runAt = value.toLowerCase() || 'document-idle'; break;
        case 'noframes': meta.noframes = true; break;
        case 'inject-into': meta.injectInto = value.toLowerCase(); break;
        case 'match': if (value) meta.match.push(value); break;
        case 'include': if (value) meta.include.push(value); break;
        case 'exclude': if (value) meta.exclude.push(value); break;
        case 'exclude-match': if (value) meta.excludeMatch.push(value); break;
        case 'grant': if (value) meta.grant.push(value); break;
        case 'require': if (value) meta.require.push(value); break;
        case 'connect': if (value) meta.connect.push(value); break;
        case 'antifeature': if (value) meta.antifeature.push(value); break;
        case 'tag': if (value) meta.tag.push(value); break;
        case 'resource': {
          var r = /^(\S+)\s+(\S+)/.exec(value);
          if (r) meta.resource.push({ name: r[1], url: r[2] });
          break;
        }
        default:
          (meta.other[key] = meta.other[key] || []).push(value);
      }
    }
    meta.grant = meta.grant.filter(function (g, idx, arr) { return arr.indexOf(g) === idx; });
    return meta;
  }

  /* -------------------------------------------------------------------- grants */

  // canonical (lowercase) -> [GM_ name, GM. name]
  var API = [
    ['getvalue', 'GM_getValue', 'getValue'],
    ['setvalue', 'GM_setValue', 'setValue'],
    ['deletevalue', 'GM_deleteValue', 'deleteValue'],
    ['listvalues', 'GM_listValues', 'listValues'],
    ['getvalues', 'GM_getValues', 'getValues'],
    ['setvalues', 'GM_setValues', 'setValues'],
    ['deletevalues', 'GM_deleteValues', 'deleteValues'],
    ['addvaluechangelistener', 'GM_addValueChangeListener', 'addValueChangeListener'],
    ['removevaluechangelistener', 'GM_removeValueChangeListener', 'removeValueChangeListener'],
    ['addstyle', 'GM_addStyle', 'addStyle'],
    ['addelement', 'GM_addElement', 'addElement'],
    ['xmlhttprequest', 'GM_xmlhttpRequest', 'xmlHttpRequest'],
    ['download', 'GM_download', 'download'],
    ['openintab', 'GM_openInTab', 'openInTab'],
    ['notification', 'GM_notification', 'notification'],
    ['setclipboard', 'GM_setClipboard', 'setClipboard'],
    ['registermenucommand', 'GM_registerMenuCommand', 'registerMenuCommand'],
    ['unregistermenucommand', 'GM_unregisterMenuCommand', 'unregisterMenuCommand'],
    ['getresourcetext', 'GM_getResourceText', 'getResourceText'],
    ['getresourceurl', 'GM_getResourceURL', 'getResourceUrl'],
    ['log', 'GM_log', 'log'],
    ['gettab', 'GM_getTab', 'getTab'],
    ['savetab', 'GM_saveTab', 'saveTab'],
    ['gettabs', 'GM_getTabs', 'getTabs']
  ];
  var CANON = {};
  API.forEach(function (row) { CANON[row[0]] = row; });

  /** Parameter names passed into every user script function, in a fixed order. */
  var GM_PARAMS = ['GM', 'GM_info', 'unsafeWindow'].concat(API.map(function (r) { return r[1]; }));

  function canonicalGrant(g) {
    var low = String(g).trim().toLowerCase();
    if (low === 'unsafewindow' || low === 'window.close' || low === 'window.focus' || low === 'window.onurlchange') return low;
    var base = low.replace(/^gm[._]/, '');
    if (base === 'getresourceurl') return 'getresourceurl';
    return CANON[base] ? base : null;
  }

  /**
   * Work out which APIs a script gets and which JS world it runs in.
   * - "@grant none"          -> page (MAIN) world, no GM APIs
   * - explicit grants        -> isolated USER_SCRIPT world with those APIs (both GM_x and GM.x forms)
   * - no @grant at all       -> auto-detect GM usage in the code; none found = page world
   */
  // Grants that are part of every script or deliberately accepted without an API.
  var IMPLICIT_GRANTS = ['none', 'gm_info', 'gm.info'];

  /**
   * - "@grant none"              -> page (MAIN) world, no GM APIs
   * - only "@grant unsafeWindow" -> page world too: unsafeWindow is then the real page window
   * - other explicit grants      -> isolated USER_SCRIPT world with those APIs
   * - no @grant at all           -> auto-detect GM usage in the code (and its @require
   *                                 libraries, when given); none found = page world
   * "@sandbox raw|JavaScript" asks for the page world, "@sandbox DOM" for the isolated one;
   * "@inject-into page|content" wins over both.
   * `requiresText` (optional) is the concatenated text of the script's @require files.
   */
  function resolveGrants(meta, code, requiresText) {
    var raw = meta.grant.slice();
    var auto = false;
    if (!raw.length) {
      auto = true;
      var seen = {};
      var re = /\bGM[._]([A-Za-z]+)\b|\bunsafeWindow\b/g, m;
      var hay = (code || '') + '\n' + (requiresText || '');
      while ((m = re.exec(hay))) {
        var name = m[1] ? 'GM_' + m[1] : 'unsafeWindow';
        if (!seen[name]) { seen[name] = 1; raw.push(name); }
      }
    }
    var none = raw.some(function (g) { return g.trim().toLowerCase() === 'none'; }) && !auto;
    var grants = [];
    var unsupported = [];
    if (!none) {
      raw.forEach(function (g) {
        var c = canonicalGrant(g);
        if (c && grants.indexOf(c) < 0) grants.push(c);
        else if (!c && IMPLICIT_GRANTS.indexOf(g.trim().toLowerCase()) < 0 && !auto && unsupported.indexOf(g.trim()) < 0) unsupported.push(g.trim());
      });
    }
    var sandbox = ((meta.other && meta.other.sandbox) || [])[0];
    sandbox = sandbox ? String(sandbox).toLowerCase() : '';
    var world;
    if (meta.injectInto === 'page') world = 'MAIN';
    else if (meta.injectInto === 'content') world = 'USER_SCRIPT';
    else if (sandbox === 'raw' || (sandbox === 'javascript' && !grants.some(function (x) { return x !== 'unsafewindow'; }))) world = 'MAIN';
    else if (sandbox === 'dom') world = 'USER_SCRIPT';
    else if (grants.length === 1 && grants[0] === 'unsafewindow') world = 'MAIN';
    else world = grants.length ? 'USER_SCRIPT' : 'MAIN';
    if (world === 'MAIN') grants = [];
    return { grants: grants, world: world, auto: auto, unsupported: unsupported };
  }

  /* ----------------------------------------------------------------- integrity */

  /**
   * Subresource-integrity hashes written after a @require / @resource URL, in either
   * Tampermonkey form (#sha256=<hex or base64>, several joined by "," or ";") or SRI form
   * (#sha384-<base64>). Returns [{ alg: 'SHA-256', value }] (empty when there are none).
   */
  function parseIntegrity(url) {
    var hash = String(url || '').split('#')[1];
    if (!hash) return [];
    var out = [];
    hash.split(/[,;\s]+/).forEach(function (part) {
      var m = /^(sha1|sha256|sha384|sha512|md5)[=-](.+)$/i.exec(part.trim());
      if (!m) return;
      var alg = m[1].toLowerCase();
      out.push({ alg: alg === 'md5' ? 'MD5' : 'SHA-' + alg.slice(3), value: m[2] });
    });
    return out;
  }

  /* ------------------------------------------------------------- update review */

  function isNoneUrl(u) { return /^\s*none\s*$/i.test(u || ''); }

  /**
   * What a new version asks for that the installed one didn't: new APIs, new sites, dropped
   * excludes, new @connect hosts or new code sources.
   * Returns a list of human-readable lines (empty = nothing new).
   */
  function permissionChanges(oldMeta, oldCode, newMeta, newCode) {
    if (!oldMeta) return [];
    var a = resolveGrants(oldMeta, oldCode), b = resolveGrants(newMeta, newCode);
    var out = [];
    var added = function (x, y) { return y.filter(function (v) { return x.indexOf(v) < 0; }); };
    var g = added(a.grants, b.grants);
    if (g.length) out.push('New APIs: ' + g.join(', '));
    var oldSites = oldMeta.match.concat(oldMeta.include);
    var sites = oldSites.length ? added(oldSites, newMeta.match.concat(newMeta.include)) : [];
    if (sites.length) out.push('New sites: ' + sites.join(', '));
    if (!newMeta.match.length && !newMeta.include.length && (oldMeta.match.length || oldMeta.include.length)) out.push('Now runs on every site');
    // v0.7.0 (B21): losing an exclude means running in more places too.
    var ex = added(newMeta.exclude.concat(newMeta.excludeMatch), oldMeta.exclude.concat(oldMeta.excludeMatch));
    if (ex.length) out.push('No longer excluded: ' + ex.join(', '));
    var c = added(oldMeta.connect, newMeta.connect);
    if (c.length) out.push('New @connect hosts: ' + c.join(', '));
    if (b.grants.indexOf('xmlhttprequest') >= 0 && !newMeta.connect.length && oldMeta.connect.length) out.push('Dropped its @connect list (may contact any site)');
    var r = added(oldMeta.require, newMeta.require);
    if (r.length) out.push('Loads new code from: ' + r.join(', '));
    var rs = added(oldMeta.resource.map(function (x) { return x.url; }), newMeta.resource.map(function (x) { return x.url; }));
    if (rs.length) out.push('New resources: ' + rs.join(', '));
    return out;
  }

  /* ------------------------------------------------------------------ versions */

  function comparePart(x, y) {
    var rx = /^(\d*)(\D*)(\d*)(.*)$/;
    var a = rx.exec(x), b = rx.exec(y);
    var n = (parseInt(a[1] || '0', 10)) - (parseInt(b[1] || '0', 10));
    if (n) return n > 0 ? 1 : -1;
    if (a[2] !== b[2]) { if (!a[2]) return 1; if (!b[2]) return -1; return a[2] < b[2] ? -1 : 1; }
    n = (parseInt(a[3] || '0', 10)) - (parseInt(b[3] || '0', 10));
    if (n) return n > 0 ? 1 : -1;
    if (a[4] !== b[4]) { if (!a[4]) return 1; if (!b[4]) return -1; return a[4] < b[4] ? -1 : 1; }
    return 0;
  }

  /** Mozilla-toolkit style version comparison: 1.10 > 1.9, 1.0 > 1.0b2. */
  function compareVersions(a, b) {
    var pa = String(a || '0').trim().split('.'), pb = String(b || '0').trim().split('.');
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var c = comparePart(pa[i] || '0', pb[i] || '0');
      if (c) return c;
    }
    return 0;
  }

  /* ------------------------------------------------------------------- misc */

  function rulesFor(rec) {
    var m = rec.meta, s = rec.settings || {};
    // v0.7.0 (B19): a script with no @match or @include runs everywhere; "Also run on" lines
    // must not turn that into "only there".
    var everywhere = !m.match.length && !m.include.length;
    return {
      match: m.match.slice(),
      include: m.include.concat(everywhere ? [] : s.extraIncludes || []),
      exclude: m.exclude.concat(s.extraExcludes || []),
      excludeMatch: m.excludeMatch.slice()
    };
  }

  var matcher = createMatcher();

  var SKMeta = {
    createMatcher: createMatcher,
    matcher: matcher,
    shouldRun: matcher.shouldRun,
    isValidMatchPattern: isValidMatchPattern,
    registrationMatches: registrationMatches,
    parseMeta: parseMeta,
    resolveGrants: resolveGrants,
    canonicalGrant: canonicalGrant,
    parseIntegrity: parseIntegrity,
    permissionChanges: permissionChanges,
    isNoneUrl: isNoneUrl,
    compareVersions: compareVersions,
    rulesFor: rulesFor,
    API: API,
    GM_PARAMS: GM_PARAMS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = SKMeta;
  else root.SKMeta = SKMeta;
})(typeof globalThis !== 'undefined' ? globalThis : this);
