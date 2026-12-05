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
/** All text under a node, for asserting what a bar button says. */
function txt(n) {
  if (!n) return '';
  let s = n.textContent || '';
  (n.children || []).forEach(c => { s += txt(c); });
  return s;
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
 * The gesture surface. It is the whole study SCREEN — header excluded but every
 * pixel between it and the action bar included, empty space and all.
 *
 * Two rounds of feedback were about the same mistake: first the swipe only
 * worked on the card (too high for a thumb), then it worked on a stage that
 * ended at the card's own height — leaving the long empty area below, exactly
 * where the thumb rests, dead. The listener is on the screen now.
 */
function cardEl(appRoot) {
  return qs(appRoot, '.screen');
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

test('gesture: front tap reveals the meaning, back tap plays the word', () => {
  // The two things a tap is wanted for, one per side:
  //   front → "what does this mean?"
  //   back  → "say it again" (you have just read it)
  //
  // This replaced an earlier rule where a second tap hid the meaning again.
  // Un-revealing wasted the tap: the meaning is never in the way, and collapsing
  // is always available from the bar.
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  assert.equal(s.flipped, false);

  tap(ctx.appRoot);
  assert.equal(ctx.app.state.session.flipped, true, 'front tap reveals the meaning');

  const ttsBefore = ctx.sim.calls.filter(c => c.name === 'ttsSpeak').length;
  tap(ctx.appRoot);
  assert.equal(ctx.app.state.session.flipped, true, 'back tap keeps the meaning visible');
  assert.ok(ctx.sim.calls.filter(c => c.name === 'ttsSpeak').length > ttsBefore,
    'back tap plays the word');
});

test('gesture: the hint describes what the tap does on this side', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const hintOf = () => {
    const h = qs(ctx.appRoot, '.hint');
    return h ? txt(h) : '';
  };
  assert.ok(/点任意处看释义/.test(hintOf()), 'front hint promises the meaning');

  tap(ctx.appRoot);   // now on the back
  const back = hintOf();
  assert.ok(/点任意处再听一遍/.test(back), 'back hint promises playback');
  assert.ok(!/点任意处看释义/.test(back), 'and must not still promise the meaning');
  // The bar's collapse button still says 收起; the hint must not promise it.
  assert.ok(!/收起/.test(back), 'the hint no longer collapses, so it must not say so');
});

test('gesture: tapping the collocation speaker does not flip the card', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  s.flipped = true;             // collocations only exist on the back
  s.cards[0].collo = ['mitigate the risk 降低风险'];
  ctx.app.render();

  // Collocation speakers stay next to their lines, inside the card; without the
  // interactive-target check a tap on one would flip the meaning away.
  const speaker = qsa(wordCard(ctx.appRoot), 'button')[0];
  assert.ok(speaker, 'a collocation speaker must exist on the back');
  tap(ctx.appRoot, { target: speaker });
  assert.equal(ctx.app.state.session.flipped, true,
    'reaching for a collocation pronunciation must not turn the card over');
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
  // already have two sets of switches". A full-screen round replaces the tab bar
  // with a single action bar instead of adding a row above it.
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
  // Pronunciation is on the bar because the card is out of thumb reach.
  assert.ok(/发音/.test(bar), 'the bar carries the pronunciation control');
  const css = /\.study-bar\{[^}]*grid-template-columns:repeat\((\d+)/.exec(CSS);
  assert.ok(css, 'the bar needs an explicit column count');
  assert.equal(css[1], '4', 'four actions, four columns');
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

/* --------------------------------------- the empty area below the card */

test('gesture: the listener is on the screen, so empty space is reachable', () => {
  // This is the exact complaint, twice: "I still have to swipe on the word card,
  // but my thumb is down in the empty area below it."
  //
  // The listener must be bound to the screen element, not to a wrapper whose
  // height ends where the card's content ends.
  const fn = /function screenStudy[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/bindCardGestures\(screen,/.test(fn),
    'gestures must be bound to the screen, not to the card or an inner box');
  assert.ok(!/bindCardGestures\(stage,/.test(fn), 'a stage-only binding misses the empty area');
  assert.ok(!/bindCardGestures\(cardEl,/.test(fn), 'a card-only binding is the original bug');
});

test('gesture: a swipe far below the card still changes the word', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const before = ctx.app.state.session.index;   // captured, not a live reference
  const stage = cardEl(ctx.appRoot);

  // y = 1400 is well past the card, in the blank area a thumb sits on.
  stage.fire('touchstart', { touches: [{ clientX: 200, clientY: 1400 }], target: stage });
  stage.fire('touchend', { changedTouches: [{ clientX: 80, clientY: 1402 }], target: stage });
  assert.equal(ctx.app.state.session.index, before + 1,
    'a swipe in the empty area must advance, not be ignored');
});

test('ui: the study stage fills the space instead of hugging the card', () => {
  const rule = /\.study-stage\{[\s\S]*?\n\}/.exec(CSS)[0];
  assert.ok(/flex:1/.test(rule), 'it must grow to fill the screen');
  assert.ok(/min-height/.test(rule), 'and keep a floor even when the card is short');
  assert.ok(!/padding-bottom:78px/.test(rule), 'the space reserved for the dial must be gone');
});

test('ui: the floating dial stays gone; pronunciation lives on the bar', () => {
  assert.ok(!/study-dial/.test(APP), 'the dial was rejected and must not be rendered');
  assert.ok(!/study-dial/.test(CSS), 'nor styled');
  assert.ok(!/renderStudyDial/.test(APP), 'nor exist as a function');
  // The card itself carries no speaker: it is in the upper half of the screen,
  // out of a thumb's reach. Collocation speakers stay next to their lines.
  const fn = /function screenStudy[\s\S]*?\n  }/.exec(APP)[0];
  const front = fn.slice(0, fn.indexOf('if (s.flipped)'));
  assert.ok(!/class: 'speak'/.test(front), 'no speaker on the front of the card');
  assert.ok(/class: 'speak sm'/.test(fn), 'collocations keep their own speakers');
  const bar = /function renderStudyBar[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/svgIcon\('speak'\)/.test(bar), 'the bar is where the word is pronounced');
});

/* ------------------------------------------------ noticing the card changed */

test('feedback: changing the card fires a haptic tick', () => {
  // "Sometimes it did change but I didn't notice and thought it hadn't." The
  // visual delta between two words is small; the tick makes it explicit.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const before = ctx.sim.calls.filter(c => c.name === 'hapticTick').length;
  swipe(ctx.appRoot, -120, 0);
  const after = ctx.sim.calls.filter(c => c.name === 'hapticTick').length;
  assert.ok(after > before, 'a successful card change must tick');
});

test('feedback: a swipe that cannot move must not tick', () => {
  // Otherwise every failed edge-swipe feels like a successful one.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const before = ctx.sim.calls.filter(c => c.name === 'hapticTick').length;
  swipe(ctx.appRoot, 120, 0);   // already on the first card
  const after = ctx.sim.calls.filter(c => c.name === 'hapticTick').length;
  assert.equal(after, before, 'a refused swipe must stay silent');
});

test('feedback: the bar buttons tick too, not just swipes', () => {
  // A button press is a card change as well; it must feel the same.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const bar = qs(ctx.appRoot, '.study-bar');
  const next = qsa(bar, 'button').filter(b => /下一词/.test(txt(b)))[0];
  assert.ok(next, 'the next button must exist');
  const before = ctx.sim.calls.filter(c => c.name === 'hapticTick').length;
  next.fire('click', { target: next });
  assert.ok(ctx.sim.calls.filter(c => c.name === 'hapticTick').length > before,
    'the bar must tick as well');
});

test('feedback: the new card slides in from the side it came from', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, -120, 0);   // forward
  assert.ok(/enter-next/.test(wordCard(ctx.appRoot).className),
    'a forward change must slide in from the right');

  swipe(ctx.appRoot, 120, 0);    // backward
  assert.ok(/enter-prev/.test(wordCard(ctx.appRoot).className),
    'a backward change must slide in from the left');
});

test('feedback: the motion class is consumed, not replayed', () => {
  // A later re-render (a tap, a navigation) must not animate again — that would
  // make the card twitch every time anything repaints.
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  swipe(ctx.appRoot, -120, 0);
  assert.ok(/enter-/.test(wordCard(ctx.appRoot).className), 'first render animates');
  ctx.app.render();   // a plain re-render, no position change
  assert.ok(!/enter-/.test(wordCard(ctx.appRoot).className),
    'the next render must be still');
});

test('feedback: flipping the meaning also gets a small motion', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  tap(ctx.appRoot);
  assert.ok(/enter-flip/.test(wordCard(ctx.appRoot).className),
    'revealing the meaning should rise into place');
});

test('css: the slide animations exist and respect reduced motion', () => {
  assert.ok(/@keyframes card-in-next/.test(CSS), 'forward slide');
  assert.ok(/@keyframes card-in-prev/.test(CSS), 'backward slide');
  assert.ok(/@keyframes card-in-flip/.test(CSS), 'flip motion');
  // There is more than one reduced-motion block in the file, so look for the one
  // that actually names these animations rather than the first block found.
  // The media query refers to the element classes, not the keyframe names.
  const blocks = CSS.match(/@media \(prefers-reduced-motion: reduce\)\{[\s\S]*?\n\}/g) || [];
  const coversCards = blocks.some(b => /enter-next/.test(b) && /enter-prev/.test(b));
  assert.ok(coversCards, 'some reduced-motion block must disable these animations');
});

/* ------------------------------------------------ pronunciation on the bar */

test('bar: pronunciation is reachable without touching the card', () => {
  const ctx = boot();
  render(ctx.appRoot, ctx.app);
  const bar = qs(ctx.appRoot, '.study-bar');
  const speakBtn = qsa(bar, 'button').filter(b => /发音/.test(txt(b)))[0];
  assert.ok(speakBtn, 'the bar must carry a pronunciation control');
  const before = ctx.sim.calls.filter(c => c.name === 'ttsSpeak').length;
  speakBtn.fire('click', { target: speakBtn });
  assert.ok(ctx.sim.calls.filter(c => c.name === 'ttsSpeak').length > before,
    'pressing it must play the word');
});

test('bar: the pronunciation control does not change the card', () => {
  const ctx = boot();
  const s = render(ctx.appRoot, ctx.app);
  const bar = qs(ctx.appRoot, '.study-bar');
  const speakBtn = qsa(bar, 'button').filter(b => /发音/.test(txt(b)))[0];
  speakBtn.fire('click', { target: speakBtn });
  assert.equal(ctx.app.state.session.index, s.index, 'no card change');
  assert.equal(ctx.app.state.session.flipped, false, 'no flip');
});

test('bridge: hapticTick has the documented arity and is guarded', () => {
  const BRIDGE = R('app/src/main/assets/android-bridge.js');
  const NB = R('app/src/main/java/com/moci/cet6/NativeBridge.java');
  assert.ok(/hapticTick\(\)/.test(NB), 'the native method takes no arguments');
  assert.ok(/public String hapticTick\(\)/.test(NB), 'and returns the usual envelope');
  assert.ok(/typeof root\.MociNative\.hapticTick !== 'function'/.test(BRIDGE),
    'a browser without the method must not throw');
});
