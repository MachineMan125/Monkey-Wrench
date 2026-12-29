/*
 * Monkey Wrench — unsafeWindow bridge for Chromium (v0.7.0, R3).
 *
 * Chromium keeps sandboxed scripts and the page in separate JavaScript worlds that share only
 * the DOM. MW_bridge runs once in the page's world (isPage = true, as the first registered
 * script) and once per sandboxed script that uses unsafeWindow. The two sides talk through
 * synchronous DOM events with an unguessable name:
 *   - page objects and functions appear in the sandbox as Proxies that forward every operation;
 *   - DOM nodes cross as themselves (each side gets its own view of the same node);
 *   - sandbox functions appear in the page as ordinary functions that call back;
 *   - plain sandbox objects and arrays are copied into the page.
 * The page only ever gets what a script hands it; no GM function or token crosses.
 *
 * Like the GM runtime this is embedded with toString(), so it must stay self-contained.
 */
// eslint-disable-next-line no-unused-vars
function MW_bridge(ch, isPage) {
  'use strict';
  // Captured now, so a page that later replaces these can't interfere with the bridge.
  var D = document, W = window, CE = CustomEvent, ME = MouseEvent, SR = ShadowRoot, PR = Promise, ER = Error;
  var O = Object, A = Array, RF = Reflect, SY = Symbol, MP = Map, JSs = JSON.stringify, JSp = JSON.parse;
  var AB = ArrayBuffer;
  var toStr = O.prototype.toString;
  var dispatch = EventTarget.prototype.dispatchEvent, listen = EventTarget.prototype.addEventListener;
  var nodeType = O.getOwnPropertyDescriptor(Node.prototype, 'nodeType').get;
  var rootOf = Node.prototype.getRootNode;
  var OUT = ch + (isPage ? 'p' : 's'), IN = ch + (isPage ? 's' : 'p');
  var me = isPage ? '' : Math.random().toString(36).slice(2) + Date.now().toString(36);
  var inbox = [], reply = null;

  function isNode(v) { try { RF.apply(nodeType, v, []); return true; } catch (e) { return false; } }
  function tag(v) { return RF.apply(toStr, v, []).slice(8, -1); }

  /* ---- transport ---- */

  function post(msg, box) {
    var i, n, root;
    for (i = 0; i < box.nodes.length; i++) {
      n = box.nodes[i];
      root = null;
      try { root = RF.apply(rootOf, n, []); } catch (e) { /* not in a tree */ }
      // relatedTarget would be retargeted to the host for nodes inside a shadow tree.
      if (root instanceof SR && n.isConnected) RF.apply(dispatch, n, [new ME(OUT + 'n', { bubbles: true, composed: true })]);
      else RF.apply(dispatch, D, [new ME(OUT + 'n', { relatedTarget: n })]);
    }
    RF.apply(dispatch, D, [new CE(OUT, { detail: box.raw.length ? { m: JSs(msg), r: box.raw } : JSs(msg) })]);
  }
  RF.apply(listen, D, [IN + 'n', function (e) { inbox[inbox.length] = e.relatedTarget || e.composedPath()[0]; }, true]);
  RF.apply(listen, D, [IN, function (e) {
    var nodes = inbox, d = e.detail, msg;
    inbox = [];
    try { msg = JSp(typeof d === 'string' ? d : d.m); } catch (x) { return; }
    var box = { nodes: nodes, raw: (d && d.r) || [] };
    if (!isPage && msg.i !== me) return;              // meant for another script
    if (msg.t === 'r') { reply = { msg: msg, box: box }; return; }
    answer(msg, box);
  }, true]);

  function answer(msg, box) {
    var out = { nodes: [], raw: [] }, r = { t: 'r', i: msg.i };
    try {
      var side = sideFor(msg.i);
      var args = decode(side, msg.a, box);
      r.v = encode(side, isPage ? pageOp(side, msg.o, args) : RF.apply(side.fns.get(args[0]), args[1], args[2]), out);
    } catch (e) {
      out = { nodes: [], raw: [] };
      r = { t: 'r', i: msg.i, x: errorInfo(e) };
    }
    post(r, out);
  }
  function errorInfo(e) {
    try { if (e && typeof e === 'object' && 'message' in e) return { n: String(e.name || 'Error'), m: String(e.message), s: String(e.stack || '') }; } catch (x) { /* odd object */ }
    return { n: 'Error', m: String(e), s: '' };
  }
  function request(id, op, args) {
    var out = { nodes: [], raw: [] }, side = sideFor(id);
    var msg = { t: 'q', i: id, o: op, a: encode(side, args, out) };
    reply = null;
    post(msg, out);
    var r = reply;
    reply = null;
    if (!r) throw new ER('The page side of unsafeWindow is not available here.');
    if (r.msg.x) {
      var err = new ER(r.msg.x.m);
      try { err.name = r.msg.x.n; if (r.msg.x.s) err.stack = r.msg.x.s; } catch (x) { /* keep defaults */ }
      throw err;
    }
    return decode(side, r.msg.v, r.box);
  }

  /* ---- per-script tables ---- */

  var sides = new MP(), lists = new WeakSet();
  function sideFor(id) {
    var s = sides.get(id);
    if (!s) {
      s = { id: id, objs: new MP(), ids: new WeakMap(), fns: new MP(), fnIds: new WeakMap(), stubs: new MP(), next: 1 };
      if (isPage) { s.objs.set(0, W); s.ids.set(W, 0); }
      sides.set(id, s);
    }
    return s;
  }

  /* ---- values ---- */

  function symOut(s) {
    var i, names = O.getOwnPropertyNames(SY);
    for (i = 0; i < names.length; i++) if (typeof SY[names[i]] === 'symbol' && SY[names[i]] === s) return { y: names[i] };
    var k = SY.keyFor(s);
    return k === undefined ? { u: 1 } : { Y: k };
  }
  function fnRef(side, f) {
    var id = side.fnIds.get(f);
    if (!id) { id = side.next++; side.fnIds.set(f, id); side.fns.set(id, f); }
    return id;
  }

  function encode(side, value, out) {
    var seen = new MP(), count = 0;
    function enc(v) {
      var t = typeof v, i, k, a, keys;
      if (v === null || t === 'boolean' || t === 'string') return v;
      if (t === 'number') return v === v && v !== Infinity && v !== -Infinity && !(v === 0 && 1 / v < 0) ? v : { n: 1 / v === -Infinity ? '-0' : String(v) };
      if (t === 'undefined') return { u: 1 };
      if (t === 'bigint') return { b: String(v) };
      if (t === 'symbol') return symOut(v);
      if (lists.has(v)) { a = []; for (i = 0; i < v.length; i++) a[i] = enc(v[i]); return { L: a }; }
      if (isPage) {
        if (side.ids.has(v)) return ref(v);
        var own = side.stubBack && side.stubBack.get(v);
        if (own) return { c: own };                    // the script's own function, back to it
      } else {
        if (remote.has(v)) return { h: remote.get(v) };
        if (v === W) return { h: 0 };
        if (t === 'function') return { c: fnRef(side, v) };
      }
      if (isNode(v)) { out.nodes[out.nodes.length] = v; return { d: out.nodes.length - 1 }; }
      var g = tag(v);
      if (g === 'ArrayBuffer' || g === 'Blob' || g === 'File') { out.raw[out.raw.length] = v; return { r: out.raw.length - 1 }; }
      if (isPage) return ref(v);

      // Sandbox objects are copied into the page.
      if (v === W.location || v === W.history || v === W.navigator) return { g: v === W.location ? 'location' : v === W.history ? 'history' : 'navigator' };
      if (v instanceof PR) return { p: fnRef(side, function (ok, no) { v.then(ok, no); }) };
      if (g === 'Date' || g === 'RegExp' || g === 'Map' || g === 'Set' || AB.isView(v)) {
        try { structuredClone(v); out.raw[out.raw.length] = v; return { r: out.raw.length - 1 }; } catch (e) { /* copied below */ }
      }
      if (g === 'URL' || g === 'URLSearchParams') return { U: [g, String(v)] };
      if (g === 'Headers' || g === 'FormData') { a = []; v.forEach(function (x, n) { a.push([n, x]); }); return { U: [g, enc(a)] }; }
      if (v instanceof ER) return { E: [String(v.name), String(v.message), String(v.stack || '')] };
      if (seen.has(v)) return { s: seen.get(v) };
      seen.set(v, count++);
      if (A.isArray(v) || g === 'Arguments') {
        a = [];
        for (i = 0; i < v.length; i++) a[i] = enc(v[i]);
        return { A: a };
      }
      a = [];
      keys = O.keys(v);
      for (i = 0; i < keys.length; i++) { k = keys[i]; a[a.length] = [k, enc(v[k])]; }
      return { o: a };
    }
    function ref(v) {
      var id = side.ids.get(v);
      if (id === undefined) { id = side.next++; side.ids.set(v, id); side.objs.set(id, v); }
      return { h: id, k: typeof v === 'function' ? 'f' : A.isArray(v) ? 'a' : 'o' };
    }
    return enc(value);
  }

  function decode(side, value, box) {
    var made = [];
    function dec(v) {
      var i, a, o;
      if (v === null || typeof v !== 'object') return v;
      if ('L' in v) { a = []; for (i = 0; i < v.L.length; i++) a[i] = dec(v.L[i]); return a; }
      if ('u' in v) return undefined;
      if ('n' in v) return v.n === '-0' ? -0 : Number(v.n);
      if ('b' in v) return BigInt(v.b);
      if ('y' in v) return SY[v.y];
      if ('Y' in v) return SY.for(v.Y);
      if ('d' in v) return box.nodes[v.d];
      if ('r' in v) return box.raw[v.r];
      if ('g' in v) return W[v.g];
      if ('h' in v) return isPage ? side.objs.get(v.h) : proxyFor(v.h, v.k);
      if ('c' in v) return isPage ? stub(side, v.c) : side.fns.get(v.c);
      if ('p' in v) { var start = stub(side, v.p); return new PR(function (ok, no) { start(ok, no); }); }
      if ('U' in v) {
        if (v.U[0] === 'URL' || v.U[0] === 'URLSearchParams') return new W[v.U[0]](v.U[1]);
        o = new W[v.U[0]]();
        dec(v.U[1]).forEach(function (x) { o.append(x[0], x[1]); });
        return o;
      }
      if ('E' in v) { o = new ER(v.E[1]); try { o.name = v.E[0]; o.stack = v.E[2]; } catch (e) { /* keep */ } return o; }
      if ('s' in v) return made[v.s];
      if ('A' in v) { a = []; made[made.length] = a; for (i = 0; i < v.A.length; i++) a[i] = dec(v.A[i]); return a; }
      o = {}; made[made.length] = o;
      for (i = 0; i < v.o.length; i++) {
        O.defineProperty(o, v.o[i][0], { value: dec(v.o[i][1]), writable: true, enumerable: true, configurable: true });
      }
      return o;
    }
    return dec(value);
  }

  /** Page side: an ordinary function that runs a sandbox function. Same function -> same stub. */
  function stub(side, id) {
    var f = side.stubs.get(id);
    if (f) return f;
    f = function () {
      var a = [id, this, list(arguments)];
      return request(side.id, 'cb', args(a));
    };
    side.stubs.set(id, f);
    (side.stubBack = side.stubBack || new WeakMap()).set(f, id);
    return f;
  }
  function list(x) { var a = [], i; for (i = 0; i < x.length; i++) a[i] = x[i]; return args(a); }
  function args(a) { lists.add(a); return a; }   // sent as a list, not as an array object

  /* ---- page side: carrying out operations ---- */

  function pageOp(side, op, a) {
    var o = a[0], d;
    switch (op) {
      case 'ping': return true;
      case 'get': return RF.get(o, a[1]);
      case 'set': return RF.set(o, a[1], a[2]);
      case 'has': return RF.has(o, a[1]);
      case 'del': return RF.deleteProperty(o, a[1]);
      case 'keys': return args(RF.ownKeys(o));
      case 'proto': return RF.getPrototypeOf(o);
      case 'def': return RF.defineProperty(o, a[1], a[2]);
      case 'desc':
        d = RF.getOwnPropertyDescriptor(o, a[1]);
        return d ? args(['value' in d ? 1 : 0, d.value, !!d.writable, d.get, d.set, !!d.enumerable]) : null;
      case 'apply': return RF.apply(o, a[1], a[2]);
      case 'new': return RF.construct(o, a[1]);
      case 'free': side.ids.delete(side.objs.get(o)); side.objs.delete(o); return true;
      default: throw new ER('Unknown bridge operation');
    }
  }
  if (isPage) return null;

  /* ---- sandbox side: Proxies for page objects ---- */

  var remote = new WeakMap();   // proxy -> id
  var live = new MP();          // id -> WeakRef(proxy)
  var ask = function (op, a) { return request(me, op, args(a)); };
  var gone = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(function (id) {
    var w = live.get(id);
    if (w && w.deref()) return;            // handed out again meanwhile
    live.delete(id);
    try { ask('free', [id]); } catch (e) { /* page is going away */ }
  }) : null;

  var traps = {
    get: function (t, k) {
      var d = O.getOwnPropertyDescriptor(t, k);
      if (d && !d.configurable && 'value' in d && !d.writable) return d.value;
      return ask('get', [self(t), k]);
    },
    set: function (t, k, v) { return ask('set', [self(t), k, v]); },
    has: function (t, k) {
      var own = O.getOwnPropertyDescriptor(t, k);
      return !!(own && !own.configurable) || ask('has', [self(t), k]);
    },
    deleteProperty: function (t, k) { return ask('del', [self(t), k]); },
    getPrototypeOf: function (t) { return ask('proto', [self(t)]); },
    setPrototypeOf: function () { return false; },
    preventExtensions: function () { return false; },
    defineProperty: function (t, k, d) {
      var ok = ask('def', [self(t), k, d]);
      if (ok && d.configurable === false) O.defineProperty(t, k, d);
      return ok;
    },
    ownKeys: function (t) {
      var keys = ask('keys', [self(t)]).filter(function (k) { return k !== undefined; });
      RF.ownKeys(t).forEach(function (k) {
        if (!O.getOwnPropertyDescriptor(t, k).configurable && keys.indexOf(k) < 0) keys.push(k);
      });
      return keys;
    },
    getOwnPropertyDescriptor: function (t, k) {
      var own = O.getOwnPropertyDescriptor(t, k), fixed = own && !own.configurable;
      if (fixed && !('value' in own && own.writable)) return own;
      var d = ask('desc', [self(t), k]);
      if (!d) return fixed ? own : undefined;
      if (fixed) return { value: d[1], writable: true, enumerable: own.enumerable, configurable: false };
      return d[0] ? { value: d[1], writable: d[2], enumerable: d[5], configurable: true }
        : { get: d[3], set: d[4], enumerable: d[5], configurable: true };
    },
    apply: function (t, self_, a) { return ask('apply', [self(t), self_, list(a)]); },
    construct: function (t, a) { return ask('new', [self(t), list(a)]); }
  };
  var selves = new WeakMap();   // proxy target -> proxy
  function self(t) { return selves.get(t); }
  function proxyFor(id, kind) {
    var w = live.get(id), p = w && w.deref();
    if (p) return p;
    var target = kind === 'f' ? function () {} : kind === 'a' ? [] : {};
    p = new Proxy(target, traps);
    selves.set(target, p);
    remote.set(p, id);
    live.set(id, new WeakRef(p));
    if (gone && id) gone.register(p, id);
    return p;
  }

  try { if (ask('ping', []) !== true) return null; } catch (e) { return null; }

  /*
   * Page scripts hang their own methods on elements (YouTube's player API, for one). Nodes stay
   * real nodes here, so a property the sandbox's view doesn't have is looked up on the page's
   * view, through a Proxy placed behind Node.prototype. Only this script's world is affected.
   */
  try {
    var ET = EventTarget.prototype;
    O.setPrototypeOf(Node.prototype, new Proxy(O.create(ET), {
      get: function (t, k, receiver) {
        if (k in ET || typeof k !== 'string') return RF.get(ET, k, receiver);
        if (!isNode(receiver)) return undefined;
        try { return ask('get', [receiver, k]); } catch (e) { return undefined; }
      }
    }));
  } catch (e) { /* page methods on elements stay out of reach */ }

  var root = proxyFor(0, 'o');
  live.set(0, { deref: function () { return root; } });
  return root;
}
if (typeof module !== 'undefined' && module.exports) module.exports = { MW_bridge: MW_bridge };
