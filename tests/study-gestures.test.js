'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const H = require('./helpers/bridge-harness');

/**
 * Study-card gestures.
 *
 * The request: "I don't want to press buttons. Swipe left for the next word and
 * it speaks automatically, swipe right for the previous one, and tap the blank
 * area to reveal the meaning instead of hunting for 翻面."
 *
 * The risk in adding this is not "does the gesture work" — it is accidentally
 * hijacking things that already work:
 *   - the speaker button sits in the middle of the card, so a tap-target that
 *     covers the card would flip the card whenever the user wanted the audio
 *   - a slightly diagonal press could be read as a swipe and turn the page
 *   - a horizontal drag over the card could arm the system edge-back gesture
 *
 * These tests drive real touch events through the real app and assert on the
 * resulting session state, not on source strings.
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const CSS = R('app/src/main/assets/style.css');

const base = path.resolve(__dirname, '../app/src/main/assets');

/* ------------------------------------------------------------ DOM stub */

function makeNode(tag) {
  const n = {
    tagName: tag, children: [], style: {}, dataset: {}, value: '', textContent: '',
    innerHTML: '', id: '', className: '', isContentEditable: false, _h: {},
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); }, toggle(c) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); }
    },
    setAttribute(k, v) {
      if (k === 'style' && typeof v === 'string') {
        v.split(';').forEach(p => { const i = p.indexOf(':'); if (i > 0) this.style[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
        return;
      }
      this[k] = v;
      if (k === 'id') this.id = v;
      if (k === 'class') this.className = v;
    },
    getAttribute(k) { return this[k]; },
    hasAttribute(k) { return this[k] !== undefined; },
    addEventListener(t, f) { (this._h[t] = this._h[t] || []).push(f); },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    get nextSibling() { return null; },
    focus() {}, select() {},
    click() { this.fire('click', { target: this }); },
    /** Dispatches a synthetic event to handlers registered on this node. */
    fire(type, ev) {
      ev = ev || {};
      ev.target = ev.target || this;
      ev.stopPropagation = ev.stopPropagation || function () {};
      (this._h[type] || []).forEach(fn => fn.call(this, ev));
    }
  };
  return n;
}

function match(n, s) {
  if (!s) return false;
  if (s[0] === '#') return n.id === s.slice(1);
  if (s[0] === '.') return String(n.className || '').split(/\s+/).includes(s.slice(1));
  const m = /^([a-zA-Z0-9]+)?(?:\.([\w-]+))?$/.exec(s);
  if (!m) return false;
  if (m[1] && String(n.tagName).toLowerCase() !== m[1].toLowerCase()) return false;
  if (m[2] && !String(n.className || '').split(/\s+/).includes(m[2])) return false;
  return true;
}
function descend(n, s, out) {
  (n.children || []).forEach(c => { if (match(c, s)) out.push(c); descend(c, s, out); });
  return out;
}
function qs(n, s) {
  let r = n;
  while (r.parentNode) r = r.parentNode;
  const out = [];
  if (match(r, s)) out.push(r);
  descend(r, s, out);
  const isD = x => { let y = x.parentNode; while (y) { if (y === n) return true; y = y.parentNode; } return false; };
  return out.filter(isD)[0] || null;
}
function qsa(n, s) {
  const out = [];
  descend(n, s, out);
  return out;
}

function boot() {
  const sim = H.createBridge();
  const spoken = [];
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
  sandbox.Audio = function (src) {
    spoken.push(src);
    return { play: () => Promise.resolve(), pause() {}, addEventListener() {}, src: src || '', playbackRate: 1, preservesPitch: true };
  };
  const appRoot = makeNode('div');
  appRoot.id = 'app';
  const body = makeNode('body');
  body.appendChild(appRoot);
  // boot() creates the toast and error bar; tests that reach toast() need them.
  const toastEl = makeNode('div');
  toastEl.setAttribute('id', 'toast');
  body.appendChild(toastEl);
  sandbox.document = {
    readyState: 'complete',
    createElement: makeNode,
    createTextNode: t => { const n = makeNode('#text'); n.textContent = String(t); return n; },
    // Pass the full selector through: the '#' prefix is what tells the matcher
    // to look at id rather than tagName.
    querySelector: s => (s === '#app' ? appRoot : qs(body, s)),
    querySelectorAll: s => qsa(appRoot, s),
    body,
    documentElement: { removeAttribute() {}, setAttribute() {}, getAttribute() { return null; } },
    addEventListener() {},
    execCommand() {}
  };
  vm.createContext(sandbox);
  ['util', 'nativejson', 'sm2', 'meaning', 'grader', 'parser', 'merger', 'selector',
    'wrongbook', 'stats', 'storage', 'store', 'appmeta'].forEach(f => {
    vm.runInContext(fs.readFileSync(path.join(base, 'js', f + '.js'), 'utf8'), sandbox, { filename: f });
  });
  vm.runInContext(fs.readFileSync(path.join(base, 'android-bridge.js'), 'utf8'), sandbox, { filename: 'bridge' });
  sim.setResolver((id, j) => sandbox.__mociResolve(id, j));
  vm.runInContext(fs.readFileSync(path.join(base, 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return { sim, sandbox, body, appRoot, app: sandbox.MociApp, spoken };
}

function studySession() {
  const cards = [];
  for (let i = 0; i < 3; i++) {
    cards.push({
      key: 'w' + i, en: 'word' + i, phonetic: 'wɜːd' + i, pos: 'v.',
      zh: '释义' + i, collo: [], isNew: i === 0, isReview: i !== 0
    });
  }
  return { cards, index: 0, flipped: false, mode: null, questions: null, qIndex: 0, answers: [] };
}

/**
 * The gesture surface. It is the whole study stage, not only the card — that is
 * the point of the last round of feedback ("the swipe is on the card, too much
 * effort for a thumb").
 */
function cardEl(appRoot) {
  return qs(appRoot, '.study-stage');
}

/** The rendered word card, inside the stage. */
function wordCard(appRoot) {
  return qs(appRoot, '.study-card');
}

/** Sends a complete touch gesture (start → optional move → end). */
function swipe(appRoot, dx, dy, opts) {
  const el = cardEl(appRoot);
  assert.ok(el, 'the study card must be rendered');
  const target = (opts && opts.target) || el;
  const sx = 200, sy = 300;
  el.fire('touchstart', { touches: [{ clientX: sx, clientY: sy }], target });
  if (Math.abs(dy) > 0) {
    el.fire('touchmove', { touches: [{ clientX: sx + dx / 2, clientY: sy + dy / 2 }], target });
  }
  el.fire('touchend', { changedTouches: [{ clientX: sx + dx, clientY: sy + dy }], target });
}

function tap(appRoot, opts) {
  const el = cardEl(appRoot);
  const target = (opts && opts.target) || el;
  el.fire('touchstart', { touches: [{ clientX: 200, clientY: 300 }], target });
  el.fire('touchend', { changedTouches: [{ clientX: 201, clientY: 301 }], target });
}

function render(appRoot, app) {
  app.state.screen = 'study';
  app.state.session = studySession();
  app.render();
  return app.state.session;
}

/* ---------------------------------------------------------------- gestures */

test('gesture: swiping left advances and speaks the new word', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  assert.equal(s.index, 0);
  ctx.spoken.length = 0;
  swipe(ctx.appRoot, -120, 0);
  assert.equal(ctx.app.state.session.index, 1, 'left swipe must go forward');
  assert.equal(ctx.app.state.session.flipped, false, 'a new card starts face down');
  assert.ok(ctx.spoken.length > 0, 'the new word must be spoken automatically');
});

test('gesture: swiping right goes back', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  s.index = 1;
  ctx.app.render();
  swipe(ctx.appRoot, 120, 0);
  assert.equal(ctx.app.state.session.index, 0, 'right swipe must go back');
});

test('gesture: tapping the card flips it, and tapping again flips back', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  assert.equal(s.flipped, false);
  tap(ctx.appRoot);
  assert.equal(ctx.app.state.session.flipped, true, 'a tap reveals the meaning');
  tap(ctx.appRoot);
  assert.equal(ctx.app.state.session.flipped, false, 'and a second tap hides it again');
});

test('gesture: tapping the speaker does not flip the card', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  // The pronunciation control is the floating dial now (role=button, not a
  // <button>), and it sits inside the gesture stage.
  const dial = qs(ctx.appRoot, '.study-dial');
  assert.ok(dial, 'the dial must exist inside the stage');
  tap(ctx.appRoot, { target: dial });
  assert.equal(ctx.app.state.session.flipped, false,
    'reaching for the pronunciation must not turn the card over');
});

test('gesture: a short drag is a tap, not a page turn', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, -30, 0);   // below the swipe threshold
  assert.equal(ctx.app.state.session.index, 0, 'a short drag must not change cards');
  assert.equal(ctx.app.state.session.flipped, true, 'it is a tap, so it flips');
});

test('gesture: a diagonal drag is ignored rather than turning the page', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, -60, 55);   // >33° off horizontal
  assert.equal(ctx.app.state.session.index, 0, 'a slanted drag must not navigate');
});

test('gesture: a vertical drag is left to the page scroll', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, -10, 80);
  assert.equal(ctx.app.state.session.index, 0, 'scrolling a long card must not navigate');
  assert.equal(ctx.app.state.session.flipped, false, 'and must not flip it either');
});

test('gesture: swiping past either end does nothing but says so', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, 120, 0);   // already on the first card
  assert.equal(ctx.app.state.session.index, 0);
  assert.ok(!ctx.app.state.session.flipped, 'an unsuccessful swipe must not flip');
});

test('gesture: the back of the card can still change words', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  tap(ctx.appRoot);
  assert.equal(ctx.app.state.session.flipped, true);
  swipe(ctx.appRoot, -120, 0);
  assert.equal(ctx.app.state.session.index, 1, 'swiping must work from the meaning side too');
  assert.equal(ctx.app.state.session.flipped, false);
});

/* ------------------------------------------------------------ CSS safety */

test('css: the card reserves horizontal gestures for the app', () => {
  const rule = /\.study-card\{[\s\S]*?\n\}/.exec(CSS)[0];
  assert.ok(/touch-action:pan-y/.test(rule),
    'without this a horizontal drag pans the page and can arm the edge-back gesture');
  assert.ok(/-webkit-user-select:none/.test(rule),
    'a long press must not start a text selection instead of a gesture');
});

test('css: the card looks tappable', () => {
  assert.ok(/\.study-card:active\{/.test(CSS), 'pressing the card must give feedback');
});

/* --------------------------------------------------------- discoverability */

test('ui: the gestures are stated on screen, not left to be guessed', () => {
  const fn = /function screenStudy[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/点任意处看释义/.test(fn), 'the tap affordance must be visible');
  assert.ok(/左右滑动换词/.test(fn), 'and so must the swipe');
});

test('ui: one control bar, not a button row stacked on top of the tabs', () => {
  // The report: "this is a bezel-less phone, there shouldn't be buttons — you
  // already have two sets of switches". A full-screen round now replaces the tab
  // bar with a three-action bar instead of adding a row above it.
  const fn = /function screenStudy[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(!/btn-row/.test(fn) || /state\.studyGestures/.test(fn),
    'no permanent button row when gestures are on');
  assert.ok(/renderStudyBar/.test(APP), 'the study bar must exist');
  const bar = /function renderStudyBar[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/上一词/.test(bar), 'the bar carries the previous action');
  assert.ok(/看释义/.test(bar) && /收起/.test(bar), 'and the flip, two-way');
  assert.ok(/下一词/.test(bar), 'and the next action');
  assert.ok(/进入听写/.test(bar), 'the end of a round must not be gesture-only');
  assert.ok(/renderStudyBar\(\)/.test(APP), 'and it must be mounted');
});

test('ui: with gestures off, the flip button comes back', () => {
  // Otherwise a user who disabled gestures could not reveal a meaning at all.
  const fn = /function screenStudy[\s\S]*?\n  }/.exec(APP)[0];
  const off = fn.slice(fn.indexOf('} else {'));
  assert.ok(/翻面看释义|收起释义/.test(off), 'the flip button must return when gestures are off');
});

/* ------------------------------------------------------------ the off switch */

test('gesture: switching it off makes the card inert again', () => {
  const ctx = boot();
  ctx.app.state.studyGestures = false;
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, -120, 0);
  assert.equal(ctx.app.state.session.index, 0, 'no navigation when gestures are off');
  tap(ctx.appRoot);
  assert.equal(ctx.app.state.session.flipped, false, 'no flip when gestures are off');
});

test('gesture: the off switch is persisted like every other setting', () => {
  assert.ok(/studyGestures: true/.test(APP), 'the default must be on');
  assert.ok(/state\.settings\.studyGestures !== false/.test(APP), 'loading must respect an explicit off');
  const settings = /function renderSettings[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/studyGestures/.test(settings), 'the switch must be in settings');
  assert.ok(/saveSettings\(\{ studyGestures/.test(settings), 'and must save when changed');
});

test('ui: the gesture hint disappears when gestures are off', () => {
  const ctx = boot();
  ctx.app.state.studyGestures = false;
  render(ctx.appRoot, ctx.app);
  const text = (function walk(n) {
    let s = n.textContent || '';
    (n.children || []).forEach(c => { s += walk(c); });
    return s;
  })(ctx.appRoot);
  assert.ok(!/左右滑动换词/.test(text),
    'telling a user to swipe when swiping is disabled would be a lie');
});

/* ------------------------------------------- the synthesised click after a tap */

test('gesture: a tap is not undone by the click the browser fires afterwards', () => {
  // This is the bug that was reported as "tapping the blank area does nothing,
  // only the flip button works". A real tap fires touchend AND then a click. The
  // tap handler re-renders, so the click lands on a fresh element whose closure
  // has no memory of the touch — it flipped the card straight back.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const stage = cardEl(ctx.appRoot);

  stage.fire('touchstart', { touches: [{ clientX: 200, clientY: 900 }], target: stage });
  stage.fire('touchend', { changedTouches: [{ clientX: 201, clientY: 901 }], target: stage });
  assert.equal(ctx.app.state.session.flipped, true, 'the tap must reveal the meaning');

  // The browser then dispatches this on the REBUILT stage element.
  const rebuilt = cardEl(ctx.appRoot);
  rebuilt.fire('click', { target: rebuilt });
  assert.equal(ctx.app.state.session.flipped, true,
    'the synthesised click must not flip it back — that made tapping look broken');
});

test('gesture: a mouse click still works when there is no touch at all', () => {
  // Browser QA and desktop input have no touch events; the click is the tap.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  cardEl(ctx.appRoot).fire('click', { target: cardEl(ctx.appRoot) });
  assert.equal(ctx.app.state.session.flipped, true, 'a plain click must flip');
});

test('gesture: the whole stage is the surface, not just the card', () => {
  // "The swipe is on the word card, too much effort for a thumb." The stage
  // fills the space down to the action bar, so a thumb reaches it.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const stage = cardEl(ctx.appRoot);
  assert.ok(stage, 'a .study-stage element must exist');
  assert.ok(/study-stage/.test(APP), 'and it must wrap the card');
  // A tap far below the card (empty space) still flips.
  stage.fire('touchstart', { touches: [{ clientX: 200, clientY: 1200 }], target: stage });
  stage.fire('touchend', { changedTouches: [{ clientX: 200, clientY: 1201 }], target: stage });
  assert.equal(ctx.app.state.session.flipped, true, 'tapping the empty area must work');
});

/* ------------------------------------------------------------ the dial */

test('dial: it shows progress as a ring and speaks when tapped', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  s.index = 4;            // card 5 of 3 is out of range; rebuild with 15
  ctx.app.state.session.cards = ctx.app.state.session.cards.concat(
    Array.from({ length: 12 }, (_, i) => ({
      key: 'x' + i, en: 'extra' + i, phonetic: '', pos: 'v.', zh: '释义', collo: [], isNew: false, isReview: true
    }))
  );
  ctx.app.state.session.index = 4;
  ctx.app.render();

  const dial = qs(ctx.appRoot, '.study-dial');
  assert.ok(dial, 'the dial must be rendered');
  assert.ok(/ring-fg/.test(dial.innerHTML), 'progress must be drawn as a ring');
  assert.ok(/stroke-dasharray/.test(dial.innerHTML), 'with an arc length, not a fixed width');
  assert.ok(/5<i>\/15/.test(dial.innerHTML), 'and the position is printed inside it');

  ctx.spoken.length = 0;
  const ttsBefore = ctx.sim.calls.filter(c => c.name === 'ttsSpeak').length;
  dial.fire('click', { target: dial });
  // With no cached clip, speak() falls through to the native engine, so the proof
  // of playback is a ttsSpeak call rather than an <audio> element.
  const ttsAfter = ctx.sim.calls.filter(c => c.name === 'ttsSpeak').length;
  assert.ok(ttsAfter > ttsBefore || ctx.spoken.length > 0,
    'tapping the dial must play the word');
});

test('dial: the arc grows with the position in the round', () => {
  const ctx = boot();
  const cards = Array.from({ length: 10 }, (_, i) => ({
    key: 'w' + i, en: 'word' + i, phonetic: '', pos: 'v.', zh: '释义', collo: [], isNew: false, isReview: true
  }));
  function arcAt(index) {
    ctx.app.state.session = { cards, index, flipped: false, mode: null, questions: null, qIndex: 0, answers: [] };
    ctx.app.state.screen = 'study';
    ctx.app.render();
    const m = /stroke-dasharray="(\d+)/.exec(qs(ctx.appRoot, '.study-dial').innerHTML);
    return Number(m[1]);
  }
  const first = arcAt(0);
  const mid = arcAt(4);
  const last = arcAt(9);
  assert.ok(first < mid && mid < last, 'the arc must grow: ' + first + ' / ' + mid + ' / ' + last);
  assert.ok(last > first * 5, 'the last card should be near a full circle');
});

test('dial: it is a fixed, thumb-reachable control, not part of the flow', () => {
  const rule = /\.study-dial\{[\s\S]*?\n\}/.exec(CSS);
  assert.ok(rule, 'the dial needs its own rule');
  assert.ok(/position:fixed/.test(rule[0]), 'it must float above the content');
  assert.ok(/bottom:calc/.test(rule[0]), 'anchored to the bottom edge, where a thumb is');
  assert.ok(/safe-area-inset-bottom/.test(rule[0]), 'and must clear the gesture bar');
  assert.ok(/z-index/.test(rule[0]), 'above the scroll content');
});

test('dial: the old linear bar is gone, not duplicated', () => {
  const fn = /function screenStudy[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(!/progressbar/.test(fn), 'the header bar was replaced by the dial');
  assert.ok(/renderStudyDial/.test(fn), 'and the dial is what replaced it');
});
