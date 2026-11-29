'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

/**
 * Three reports after several in-place upgrades:
 *
 *  1. "I want to drop my old wordbook and use the new template, but there's
 *     nowhere to delete it." The feature existed (data tab → 外观与危险操作)
 *     but nobody looks there when replacing a word list, so it was effectively
 *     unfindable. It now sits beside the import button.
 *  2. Nothing in the app ever said the product is called MociCi.
 *  3. A request to put "MociCi" on the launcher icon.
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const CSS = R('app/src/main/assets/style.css');
const STORE = R('app/src/main/assets/js/store.js');

function jsFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, 'function ' + name + ' must exist');
  let depth = 0;
  let i = src.indexOf('{', start);
  const open = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(open, i + 1);
}

/* ------------------------------------------------- wordbook can be cleared */

test('wordbook: a clear entry sits on the wordbook screen', () => {
  const fn = jsFn(APP, 'renderBook');
  assert.ok(/清空词本/.test(fn),
    'replacing a word list is a wordbook action; it must not live under settings');
  assert.ok(/confirmClear/.test(fn), 'and it must go through the confirmation flow');
});

test('wordbook: the data tab no longer hides a destructive action in 外观', () => {
  const fn = jsFn(APP, 'renderData');
  const appearance = fn.slice(fn.indexOf("text: '外观'"));
  assert.ok(!/confirmClear/.test(appearance),
    'a destructive action must not be grouped with theme settings');
});

test('wordbook: clearing still backs up first', () => {
  const fn = /Store\.prototype\.clearAll[\s\S]*?\n  \};/.exec(STORE)[0];
  assert.ok(/backup\('pre-clear'\)/.test(fn), 'the backup must happen before any wipe');
  assert.ok(/清空前备份失败，已取消/.test(fn), 'and a failed backup must abort the clear');
});

test('wordbook: the confirmation names what is lost', () => {
  const fn = jsFn(APP, 'confirmClear');
  assert.ok(/词本/.test(fn) && /进度/.test(fn), 'the user must know what disappears');
  assert.ok(/备份/.test(fn), 'and that a copy is kept');
});

/* ------------------------------------------------------------ app identity */

test('brand: an owl mark exists and matches the launcher artwork', () => {
  const fn = jsFn(APP, 'appMark');
  assert.ok(/<svg viewBox/.test(fn), 'the mark is inline SVG so it stays crisp');
  assert.ok(/F25C4A/.test(fn), 'the head colour must match the launcher icon');
  assert.ok(/FFB020/.test(fn), 'and so must the beak');
});

test('brand: the home screen carries the mark', () => {
  const fn = jsFn(APP, 'renderHome');
  assert.ok(/topbar\('默词'[^)]*true\)/.test(fn), 'the mark must appear beside the title');
});

test('brand: settings states the product name in Latin script', () => {
  const fn = jsFn(APP, 'renderSettings');
  assert.ok(/MociCi/.test(fn), 'the UI never said "MociCi" before');
  assert.ok(/brand-footer/.test(fn), 'it belongs in a footer, not the header');
  assert.ok(/version/.test(fn), 'showing the version helps bug reports');
});

test('brand: the version comes from the platform, not a literal', () => {
  const src = R('app/src/main/java/com/moci/cet6/NativeBridge.java');
  const fn = src.slice(src.indexOf('public String platform()'), src.indexOf('public String platform()') + 900);
  assert.ok(/getPackageInfo/.test(fn), 'the version must be read from the installed package');
  assert.ok(!/"version", "1\.0"/.test(fn), 'a hard-coded 1.0 would go stale immediately');
});

test('brand: the mark cannot collapse to zero size', () => {
  assert.ok(/\.brandmark svg\{display:block\}/.test(CSS), 'SVG needs an explicit box');
  const fn = jsFn(APP, 'appMark');
  assert.ok(/width="' \+ s \+ '"/.test(fn), 'and an explicit width/height');
});

/* ------------------------------------------------------------ icon decision */

test('icon: the launcher keeps the mascot without lettering', () => {
  // Six letters in a 48dp icon leave under 5px per glyph — physically illegible.
  // The app name is shown in-app instead (system launchers also print it).
  const GEN = R('tools/gen-icons.js');
  assert.ok(/owl/i.test(GEN), 'the mascot stays');
  assert.ok(!/fillText|drawText/.test(GEN), 'no text is drawn into the launcher icon');
});
