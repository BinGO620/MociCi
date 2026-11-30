'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const H = require('./helpers/bridge-harness');

/**
 * Phrases that fall back to the system voice.
 *
 * The reported symptom was vague — "many phrases don't sound as natural as
 * single words, a lot of them are the system voice" — but it has a precise
 * cause. dict.youdao.com/dictvoice is not a synthesiser: it serves recordings
 * that exist for a dictionary entry, and answers HTTP 500 ("returned null
 * audio") for anything it has no clip of. Single words are always entries, so
 * they always work; free collocations often are not. Measured on 61 everyday
 * CET-6 collocations, 44% had no US clip and 20% had no UK clip either.
 *
 * The old code asked one provider exactly once, discarded the failure, and left
 * the phrase on the system engine forever. The fix is a candidate chain: the
 * requested accent, then a synthesiser that has no dictionary to miss, then the
 * other accent. These tests pin the chain, the walking, and the offline brake.
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const HTTP = R('app/src/main/java/com/moci/cet6/HttpProxy.java');

function makeNode(tag) {
  const node = {
    tagName: tag, children: [], style: {}, dataset: {}, value: '',
    textContent: '', innerHTML: '',
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); } },
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k]; },
    hasAttribute(k) { return this[k] !== undefined; },
    addEventListener() {},
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { this.children = this.children.filter(x => x !== c); },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    focus() {}, select() {},
    click() { if (this.onclick) this.onclick({ stopPropagation() {}, target: this }); }
  };
  return node;
}

function bootApp(opts) {
  const sim = H.createBridge(opts);
  const base = path.resolve(__dirname, '../app/src/main/assets');
  const sandbox = {
    console, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error,
    Set, Map, isFinite, isNaN, parseInt, parseFloat, encodeURIComponent,
    decodeURIComponent, setTimeout, clearTimeout
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  sandbox.MociNative = sim.bridge;
  sandbox.addEventListener = () => {};
  sandbox.scrollTo = () => {};
  sandbox.matchMedia = () => ({ matches: false });
  sandbox.speechSynthesis = null;
  const played = [];
  sandbox.Audio = function (src) {
    played.push(src);
    return {
      play: () => Promise.resolve(), pause() {}, addEventListener() {},
      src: src || '', playbackRate: 1, preservesPitch: true
    };
  };
  const appRoot = makeNode('div');
  sandbox.document = {
    readyState: 'complete',
    createElement: makeNode,
    createTextNode: t => ({ text: String(t), children: [] }),
    querySelector: sel => (sel === '#app' ? appRoot : null),
    querySelectorAll: () => [],
    body: { appendChild() {}, removeChild() {} },
    documentElement: { removeAttribute() {}, setAttribute() {}, getAttribute() { return null; } },
    addEventListener() {},
    execCommand() {}
  };
  vm.createContext(sandbox);
  ['util', 'nativejson', 'sm2', 'meaning', 'grader', 'parser', 'merger', 'selector',
    'wrongbook', 'stats', 'storage', 'store', 'appmeta'].forEach(f => {
    vm.runInContext(fs.readFileSync(path.join(base, 'js', f + '.js'), 'utf8'), sandbox, { filename: f + '.js' });
  });
  vm.runInContext(fs.readFileSync(path.join(base, 'android-bridge.js'), 'utf8'), sandbox, { filename: 'android-bridge.js' });
  sim.setResolver((id, json) => sandbox.__mociResolve(id, json));
  vm.runInContext(fs.readFileSync(path.join(base, 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return { sim, sandbox, app: sandbox.MociApp, played };
}

/** Waits for the microtask + timer chain the bridge replies travel through. */
function settle(ms) {
  return new Promise(resolve => setTimeout(resolve, ms == null ? 30 : ms));
}

function audioCalls(sim) {
  // The harness logs every bridge invocation once by name+arity and audioFetch
  // also logs its own URL, so keep only the rows that carry a request URL.
  return sim.calls.filter(c => c.name === 'audioFetch' && typeof c.url === 'string' && c.url);
}

/* ------------------------------------------------------------ source chain */

test('phrase audio: the chain is requested accent, then synthesiser, then other accent', () => {
  const fn = /function audioSourceUrls[\s\S]*?\n  }/.exec(APP)[0];
  // Assert the returned order, not where the strings happen to be built.
  assert.ok(/return \[youdaoUS, baiduUS, youdaoUK\]/.test(fn),
    'for the US setting: US recording, then the synthesiser, then UK as a last resort');
});

test('phrase audio: the UK setting leads with the UK clip and still has a synthesiser', () => {
  const fn = /function audioSourceUrls[\s\S]*?\n  }/.exec(APP)[0];
  const ukBranch = fn.slice(fn.indexOf("state.speechAccent === 'uk'"));
  assert.ok(/return \[youdaoUK, youdaoUS, baiduUS\]/.test(ukBranch),
    'a UK user must still reach a source that cannot miss');
});

test('phrase audio: the synthesiser is a translate-voice endpoint, not a dictionary', () => {
  const fn = /function audioSourceUrls[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/fanyi\.baidu\.com\/gettts/.test(fn), 'the measured fallback must be wired in');
  assert.ok(/lan=en/.test(fn), 'it must be the English voice');
  assert.ok(/spd=4/.test(fn), 'the pace measured closest to natural must be used');
});

/* --------------------------------------------------------------- walking */

test('phrase audio: a refused source is walked past instead of being retried forever', async () => {
  // The dictionary provider has no clip of this phrase; the synthesiser does.
  const { sim, app, played } = bootApp({
    audioFailRule: url => /dict\.youdao\.com/.test(url) ? 'HTTP 500' : false
  });
  app.speak('affect health');
  await settle(60);
  const calls = audioCalls(sim);
  assert.ok(calls.length >= 2, 'the next source must be tried: ' + JSON.stringify(calls.map(c => c.url)));
  assert.ok(/fanyi\.baidu\.com/.test(calls[1].url), 'the synthesiser is the source that answered');
  // And the clip that did arrive is what plays next.
  app.speak('affect health');
  await settle(10);
  assert.ok(played.some(s => /audio\//.test(s) && s.startsWith('file://')),
    'the cached clip must play on the next tap: ' + JSON.stringify(played));
});

test('phrase audio: one click speaks at once and does not wait for the fetch', async () => {
  const { app, sim } = bootApp({
    audioFailRule: url => /dict\.youdao\.com/.test(url) ? 'HTTP 500' : false
  });
  const before = sim.calls.length;
  app.speak('boost economy');
  const immediate = sim.calls.slice(before).map(c => c.name);
  assert.ok(immediate.includes('ttsSpeak'),
    'a cache miss must still make a sound immediately: ' + JSON.stringify(immediate));
});

test('phrase audio: a total failure stops after the chain, not in a loop', async () => {
  // Every provider refuses with a real HTTP status, i.e. the network is fine and
  // they simply have nothing. That must consume the chain exactly once.
  const { sim, app } = bootApp({ audioFailRule: () => 'HTTP 500' });
  app.speak('widen inequality');
  await settle(80);
  const calls = audioCalls(sim);
  assert.equal(calls.length, 3, 'exactly one attempt per source: ' + JSON.stringify(calls.map(c => c.url)));
});

/* --------------------------------------------------------- offline brake */

test('phrase audio: a dead network backs off instead of timing out per word', async () => {
  // No HTTP status at all — the shape of a connect timeout, which is what an
  // offline device produces for every single source.
  const { sim, app } = bootApp({
    audioFailRule: () => 'connect timed out'
  });
  app.speak('curb pollution');
  await settle(60);
  const first = audioCalls(sim).length;
  assert.equal(first, 1, 'the first timeout is enough to know the network is down');
  // A second word while offline must not spend another timeout queued behind it.
  app.speak('ease pressure');
  await settle(60);
  assert.equal(audioCalls(sim).length, first,
    'no further requests until the backoff expires: ' + JSON.stringify(audioCalls(sim).map(c => c.url)));
});

test('phrase audio: the backoff clears once a fetch succeeds again', () => {
  const fn = /function warmAudioCache[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/audioOfflineUntil = 0/.test(fn), 'a success must lift the brake');
  assert.ok(/audioOfflineUntil = Date\.now\(\) \+/.test(fn), 'a network failure must set a deadline');
});

/* ------------------------------------------------------- quality retains */

test('phrase audio: a provider refusing the text is told apart from a dead network', () => {
  const fn = /function warmAudioCache[\s\S]*?\n  }/.exec(APP)[0];
  assert.ok(/kind === 'network'/.test(fn),
    'a provider refusing one text is permanent; a timeout is not — they need opposite handling');
  // The split has to come from the native layer: only it can tell a socket
  // failure from an HTTP refusal, and guessing from the message text would break
  // on any wording change.
  assert.ok(/kind/.test(HTTP), 'the native error envelope must carry the classification');
  assert.ok(/"network"|"provider"/.test(HTTP), 'both kinds must be produced, not one');
});

test('phrase audio: the custom endpoint is still a single, unmodified source', () => {
  const { app, sim } = bootApp();
  app.state.onlineTts = 'https://tts.example.com/say?q={text}&v={accent}';
  app.speak('affect health');
  return settle(40).then(() => {
    const calls = audioCalls(sim);
    assert.equal(calls.length, 1, 'a user service must not be second-guessed: ' +
      JSON.stringify(calls.map(c => c.url)));
    assert.equal(calls[0].url, 'https://tts.example.com/say?q=affect%20health&v=us');
  });
});

/* ----------------------------------------------------------- concurrency */

test('phrase audio: one phrase in flight is not fetched by three callers', async () => {
  // Showing a card prefetches it, auto-speak may play it, and the user often
  // taps the speaker as well. All three arrive before the first reply does.
  const { sim, app } = bootApp();
  app.speak('shed light on');
  app.speak('shed light on');
  app.speak('shed light on');
  await settle(60);
  assert.equal(audioCalls(sim).length, 1,
    'duplicate fetches would race for the same cache file: ' +
    JSON.stringify(audioCalls(sim).map(c => c.url)));
});

test('phrase audio: the in-flight guard is released so a later retry still works', async () => {
  const { sim, app } = bootApp({ audioFailRule: () => 'HTTP 500' });
  app.speak('stem from');
  await settle(80);
  const first = audioCalls(sim).length;
  assert.equal(first, 3, 'the whole chain runs once');
  // Nothing was cached, so a later tap must be allowed to try again rather than
  // being blocked forever by a stuck flag.
  app.speak('stem from');
  await settle(80);
  assert.ok(audioCalls(sim).length > first, 'the guard must not be permanent');
});
