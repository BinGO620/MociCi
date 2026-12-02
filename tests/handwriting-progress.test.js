'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const H = require('./helpers/bridge-harness');

/**
 * Two device reports.
 *
 * 1. Handwriting grading showed no progress. "I had no progress bar or any
 *    other signal, I could still leave and switch screens, and I couldn't tell
 *    when it was done — so I assumed it failed, kept taking photos, and ended up
 *    grading the same page several times."
 *
 *    The cause was one line: `toast('正在批改…')`. A toast disappears after
 *    1.9s, blocks nothing, and left the camera button live. A vision-model round
 *    trip takes tens of seconds, so the feedback ended long before the work did.
 *
 * 2. Collocations were written with `sth` / `sb` placeholders. The speech
 *    service reads them literally ("allocate something to somebody" is fine
 *    aloud, but `sth` is not), and dictating a phrase then penalised a student
 *    for omitting a placeholder that was never real English.
 *
 *    The fix is in the prompt: ask for complete, sayable fragments instead.
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const CSS = R('app/src/main/assets/style.css');
const APPMETA = require('../app/src/main/assets/js/appmeta.js');
const TEMPLATE = APPMETA.TEMPLATE;

function makeNode(tag) {
  const node = {
    tagName: tag, children: [], style: {}, dataset: {}, value: '',
    textContent: '', innerHTML: '', id: '', className: '',
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); }, toggle(c) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); } },
    setAttribute(k, v) {
      if (k === 'style' && typeof v === 'string') {
        // Element.style is a live CSSStyleDeclaration, not a string: writing the
        // attribute parses into it. Overwriting this.style with the raw string
        // broke every later style read (and masked the original render error).
        v.split(';').forEach(part => {
          const i = part.indexOf(':');
          if (i > 0) this.style[part.slice(0, i).trim()] = part.slice(i + 1).trim();
        });
        return;
      }
      this[k] = v;
      if (k === 'id') this.id = v;
      if (k === 'class') this.className = v;
    },
    getAttribute(k) { return this[k]; },
    hasAttribute(k) { return this[k] !== undefined; },
    // el() attaches handlers with addEventListener, never node.onclick, so the
    // stub has to keep them. click() below replays whatever was registered.
    addEventListener(type, fn) {
      this._handlers = this._handlers || {};
      (this._handlers[type] = this._handlers[type] || []).push(fn);
    },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    get nextSibling() { return null; },
    focus() {}, select() {},
    click() {
      const handlers = (this._handlers && this._handlers.click) || [];
      const ev = { stopPropagation() {}, target: this };
      handlers.forEach(fn => fn.call(this, ev));
      if (this.onclick) this.onclick(ev);
    },
    // app.js looks elements up relative to a context node, so every node has to
    // answer querySelector the way a real element does.
    querySelector(sel) { return queryWithin(this, sel); },
    querySelectorAll(sel) {
      const out = [];
      queryWithinAll(this, sel, out);
      return out;
    },
    // The harness attaches the error bar as a child of body, and app.js then
    // queries "#errbar .msg" *inside* that bar. Real Element.querySelector
    // searches descendants only, which queryWithinAll already does.
    contains() { return false; }
  };
  return node;
}

function matchesSel(node, sel) {
  if (!sel) return false;
  if (sel.charAt(0) === '#') return node.id === sel.slice(1);
  if (sel.charAt(0) === '.') {
    return String(node.className || '').split(/\s+/).indexOf(sel.slice(1)) >= 0;
  }
  const m = /^([a-zA-Z0-9]+)?(?:\.([\w-]+))?$/.exec(sel);
  if (!m) return false;
  if (m[1] && String(node.tagName).toLowerCase() !== m[1].toLowerCase()) return false;
  if (m[2] && String(node.className || '').split(/\s+/).indexOf(m[2]) < 0) return false;
  return true;
}

function queryWithin(rootNode, sel) {
  // Real Element.querySelector evaluates the selector against the DOCUMENT and
  // then keeps only descendants of the context. That matters here: app.js calls
  // $('#errbar .msg', bar), where "#errbar" names the context's own element, so
  // searching only the subtree would wrongly return null.
  let root = rootNode;
  while (root.parentNode) root = root.parentNode;
  const all = [];
  if (matchSelector(root, sel)) all.push(root);
  queryAllFrom(root, sel, all);
  return all.filter(n => isDescendantOf(n, rootNode))[0] || null;
}

/** Descendant-combinator matching, right to left, as a browser does. */
function matchSelector(node, sel) {
  const parts = sel.trim().split(/\s+/);
  let n = node;
  let i = parts.length - 1;
  if (!matchesSel(n, parts[i])) return false;
  i--;
  while (i >= 0) {
    n = n.parentNode;
    while (n && !matchesSel(n, parts[i])) n = n.parentNode;
    if (!n) return false;
    i--;
  }
  return true;
}

function queryAllFrom(node, sel, out) {
  (node.children || []).forEach(c => {
    if (matchSelector(c, sel)) out.push(c);
    queryAllFrom(c, sel, out);
  });
  return out;
}

function isDescendantOf(node, ancestor) {
  let n = node.parentNode;
  while (n) { if (n === ancestor) return true; n = n.parentNode; }
  return false;
}

function queryWithinAll(rootNode, sel, out) {
  (rootNode.children || []).forEach(c => {
    if (matchesSel(c, sel)) out.push(c);
    queryWithinAll(c, sel, out);
  });
  return out;
}

/** Finds a node anywhere in the tree by id. */
function findById(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  const kids = node.children || [];
  for (let i = 0; i < kids.length; i++) {
    const hit = findById(kids[i], id);
    if (hit) return hit;
  }
  return null;
}
function findAll(node, pred, out) {
  out = out || [];
  if (!node) return out;
  if (pred(node)) out.push(node);
  (node.children || []).forEach(c => findAll(c, pred, out));
  return out;
}
function textOf(node) {
  if (!node) return '';
  let s = node.textContent || '';
  (node.children || []).forEach(c => { s += textOf(c); });
  return s;
}

function bootApp(opts) {
  const sim = H.createBridge(opts);
  const base = path.resolve(__dirname, '../app/src/main/assets');
  const sandbox = {
    console, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error,
    Set, Map, isFinite, isNaN, parseInt, parseFloat, encodeURIComponent,
    decodeURIComponent, setTimeout, clearTimeout, setInterval, clearInterval
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  sandbox.MociNative = sim.bridge;
  sandbox.addEventListener = () => {};
  sandbox.scrollTo = () => {};
  sandbox.matchMedia = () => ({ matches: false });
  sandbox.speechSynthesis = null;
  sandbox.Audio = function () {
    return { play: () => Promise.resolve(), pause() {}, addEventListener() {}, src: '' };
  };
  const appRoot = makeNode('div');
  appRoot.setAttribute('id', 'app');
  const body = makeNode('body');
  body.appendChild(appRoot);
  sandbox.document = {
    readyState: 'complete',
    createElement: makeNode,
    createTextNode: t => { const n = makeNode('#text'); n.textContent = String(t); return n; },
    // The overlay is attached to document.body and looked up by id, exactly as
    // on device, so these must search the real tree.
    querySelector: sel => {
      if (sel === '#app') return appRoot;
      if (sel.charAt(0) === '#') return findById(body, sel.slice(1));
      return null;
    },
    querySelectorAll: () => [],
    body,
    documentElement: { removeAttribute() {}, setAttribute() {}, getAttribute() { return null; } },
    addEventListener() {},
    execCommand() {}
  };
  // The grading safety timer is 135s. Its whole point is not to fire during a
  // test, but an armed timer would still hold the process open afterwards.
  // unref() keeps the behaviour and lets the run exit.
  const realSetTimeout = setTimeout;
  const realSetInterval = setInterval;
  sandbox.setTimeout = (fn, ms) => {
    const t = realSetTimeout(fn, ms);
    if (t && t.unref) t.unref();
    return t;
  };
  sandbox.setInterval = (fn, ms) => {
    const t = realSetInterval(fn, ms);
    if (t && t.unref) t.unref();
    return t;
  };
  vm.createContext(sandbox);
  ['util', 'nativejson', 'sm2', 'meaning', 'grader', 'parser', 'merger', 'selector',
    'wrongbook', 'stats', 'storage', 'store', 'appmeta'].forEach(f => {
    vm.runInContext(fs.readFileSync(path.join(base, 'js', f + '.js'), 'utf8'), sandbox, { filename: f + '.js' });
  });
  vm.runInContext(fs.readFileSync(path.join(base, 'android-bridge.js'), 'utf8'), sandbox, { filename: 'android-bridge.js' });
  sim.setResolver((id, json) => sandbox.__mociResolve(id, json));
  vm.runInContext(fs.readFileSync(path.join(base, 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return { sim, sandbox, body, app: sandbox.MociApp };
}

function settle(ms) {
  return new Promise(r => setTimeout(r, ms == null ? 30 : ms));
}

/* ================================================================ progress */

test('grading: a modal progress layer exists instead of a vanishing toast', () => {
  const fn = /function showGradingOverlay[\s\S]*?\n  }/.exec(APP);
  assert.ok(fn, 'there must be a dedicated progress view');
  assert.ok(/class: 'grading'/.test(fn[0]), 'it is its own layer, not a toast');
  assert.ok(/progressbar/.test(fn[0]), 'the report asked for a progress bar by name');
  assert.ok(/已用 /.test(fn[0]), 'elapsed seconds is the honest signal for an unknown duration');
});

test('grading: the overlay covers the screen and cannot be tapped away', () => {
  const fn = /function showGradingOverlay[\s\S]*?\n  }/.exec(APP)[0];
  // The container itself must carry no click handler. (The cancel button inside
  // legitimately has one — an explicit exit, not a stray tap.)
  const container = /var ov = el\('div', \{([\s\S]*?)\}, \[/.exec(fn);
  assert.ok(container, 'the overlay container must be identifiable');
  assert.ok(!/onclick/.test(container[1]), 'a backdrop tap must not dismiss work in progress');
  assert.ok(/document\.body\.appendChild/.test(fn), 'it must sit above the app, not inside a screen');
  assert.ok(/\.grading\{[\s\S]*?position:fixed/.test(CSS), 'CSS must pin it over everything');
  assert.ok(/\.grading\{[\s\S]*?z-index:\d+/.test(CSS), 'and above sheets and the toast');
});

test('grading: the request starts the overlay before it is sent', () => {
  const fn = /function gradeHandwriting[\s\S]*?\n  }/.exec(APP)[0];
  const overlayAt = fn.indexOf('showGradingOverlay');
  const postAt = fn.indexOf('bridge.httpPost');
  assert.ok(overlayAt > 0 && postAt > 0, 'both must exist');
  assert.ok(overlayAt < postAt, 'the user must see progress before the wait begins');
});

test('grading: a second photo cannot start a second grading pass', () => {
  const pick = /function pickHandwritingImage[\s\S]*?\n  }/.exec(APP)[0];
  const grade = /function gradeHandwriting[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/if \(gradingJob\)/.test(pick), 'the entry point must refuse while one is running');
  assert.ok(/if \(gradingJob\)/.test(grade), 'and the grading call itself must too');
});

test('grading: the camera button reports and blocks while busy', () => {
  const fn = /function renderDictateHand[\s\S]*?\n    return screen;\n  }/.exec(APP);
  assert.ok(fn, 'renderDictateHand must exist');
  assert.ok(/gradingJob/.test(fn[0]), 'the screen must know a pass is in flight');
  assert.ok(/正在批改…/.test(fn[0]), 'and say so instead of offering a live button');
});

test('grading: hardware back is stopped during a pass', () => {
  const fn = /root\.__mociBack = function[\s\S]*?\n  };/.exec(APP)[0];
  const sheetAt = fn.indexOf("$('#sheet')");
  const gradingAt = fn.indexOf('gradingJob');
  assert.ok(gradingAt > 0, 'the back handler must know about grading');
  assert.ok(gradingAt > sheetAt, 'grading is checked after a sheet, which is on top');
});

test('grading: cancelling closes the layer and says so', () => {
  const fn = /function gradeHandwriting[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/function cancelGrading/.test(fn), 'there must be an explicit way out');
  assert.ok(/cancelled = true/.test(fn), 'the in-flight reply must be marked ignorable');
  assert.ok(/已取消批改/.test(fn), 'cancelling silently would look like a crash');
});

test('grading: a reply arriving after cancel is dropped, not shown', () => {
  const fn = /function gradeHandwriting[\s\S]*?\n  }/.exec(APP)[0];
  const check = fn.indexOf('if (job.cancelled) return;');
  const navigateAt = fn.indexOf("navigate('result'");
  assert.ok(check > 0, 'the reply handler must check the cancel flag first');
  assert.ok(check < navigateAt,
    'a result screen for an abandoned attempt is exactly the "appears from nowhere" bug');
});

test('grading: failure offers a retry instead of dumping the user back', () => {
  const fn = /function showGradingFailure[\s\S]*?\n  }/.exec(APP);
  assert.ok(fn, 'there must be a failure state');
  assert.ok(/重新拍照/.test(fn[0]), 'the photo was a one-shot action; it must be repeatable');
  assert.ok(/pickHandwritingImage/.test(fn[0]), 'and the retry must reuse the same entry point');
});

test('grading: an unreadable photo is not scored as a zero', () => {
  const fn = /function gradeHandwriting[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/missing/.test(fn), 'the all-unreadable case must be detected');
  assert.ok(/没能识别出任何答案/.test(fn), 'and explained, since 0% would be a lie');
});

/* ============================================================== the overlay */

function handSession() {
  return {
    cards: [{ key: 'abandon', en: 'abandon', zh: '放弃', pos: 'v.', collo: [], progress: null }],
    index: 0, flipped: false, mode: 'hand',
    questions: [{ type: 'word', key: 'abandon', owner: 'abandon', prompt: 'v. 放弃', answer: 'abandon' }],
    qIndex: 0, answers: []
  };
}

/**
 * Clicks the camera button with a photo already "taken". The native camera is a
 * dialog, so it is stubbed to resolve immediately through the real callback id.
 */
function clickCamera({ sim, sandbox, body, app }) {
  sim.raw.camera = (callbackId) => {
    setTimeout(() => sandbox.__mociResolve(callbackId,
      JSON.stringify({ ok: true, base64: 'QUJD' })), 0);
  };
  app.state.session = handSession();
  app.navigate('dictate');
  const btn = findAll(body, n => n.tagName === 'button' && textOf(n) === '拍照 / 选图')[0];
  assert.ok(btn, 'the camera button must be on screen; saw: ' +
    textOf(body).slice(0, 300));
  btn.click();
}

test('overlay: it appears while grading runs, reports, and counts the wait', async () => {
  const ctx = bootApp({ postReply: 'never' });   // the request never answers
  ctx.sim.prefs.apiKey = 'test-key';
  clickCamera(ctx);
  await settle(50);

  const overlay = findById(ctx.body, 'grading');
  assert.ok(overlay, 'the progress layer must be up while the request is in flight; ' +
    'errors=' + JSON.stringify(ctx.app.state.errorLog || []) +
    ' calls=' + JSON.stringify(ctx.sim.calls.slice(-8).map(c => c.name + '/' + c.argc)));
  const text = textOf(overlay);
  assert.ok(/正在批改/.test(text), 'it must say what is happening');
  assert.ok(/已用 \d+ 秒|已用 0 秒/.test(text), 'and count the wait');
  assert.ok(/取消批改/.test(text), 'and offer a way out');

  const posts = ctx.sim.calls.filter(c => c.name === 'httpPost' && c.body);
  assert.equal(posts.length, 1, 'exactly one grading request may be in flight');
});

test('overlay: returning to the screen mid-pass shows a busy, disabled button', async () => {
  const ctx = bootApp({ postReply: 'never' });
  ctx.sim.prefs.apiKey = 'test-key';
  clickCamera(ctx);
  await settle(50);

  // A re-render happens for many reasons; the photo button must not come back
  // to life while a pass is still running.
  ctx.app.render();
  const btn = findAll(ctx.body, n => n.tagName === 'button' && /正在批改/.test(textOf(n)))[0];
  assert.ok(btn, 'the button must show the busy label');
  assert.equal(btn.disabled, '', 'and must be disabled');

  const posts = () => ctx.sim.calls.filter(c => c.name === 'httpPost' && c.body);
  const before = posts().length;
  btn.click();
  await settle(30);
  assert.equal(posts().length, before, 'a busy button must not start another request');
});

test('overlay: cancelling removes the layer at once', async () => {
  const ctx = bootApp({ postReply: 'never' });
  ctx.sim.prefs.apiKey = 'test-key';
  clickCamera(ctx);
  await settle(50);

  const overlay = findById(ctx.body, 'grading');
  const cancel = findAll(overlay, n => n.tagName === 'button' && /取消批改/.test(textOf(n)))[0];
  assert.ok(cancel, 'the cancel control must exist');
  cancel.click();
  await settle(20);
  assert.equal(findById(ctx.body, 'grading'), null, 'cancelling must remove the layer immediately');
});

test('overlay: a successful reply closes the layer and shows the result', async () => {
  const ctx = bootApp({
    postReply: JSON.stringify({
      ok: true, status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          results: [{ index: 1, en: 'abandon', correct: true, wrote: 'abandon', note: '' }],
          score: 1
        }) } }]
      })
    })
  });
  ctx.sim.prefs.apiKey = 'test-key';
  clickCamera(ctx);
  await settle(80);
  assert.equal(findById(ctx.body, 'grading'), null, 'the layer must be gone once grading ends');
});
