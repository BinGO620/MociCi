'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const H = require('./helpers/bridge-harness');

/**
 * The home screen's summary and its scope filters.
 *
 * The report was a screenshot: a 100-word book showing "已掌握 0 / 今日到期 0 /
 * 错词 6", six pills where "全部" looked selected, and a card reading "本次可学
 * 6 张卡（每组 15 张 / 新词 7）".
 *
 * Three separate defects made that possible:
 *
 *  1. Six pills in one horizontally-scrolling row. "错词" was the sixth, off the
 *     right edge — so the page was silently studying a 6-word subset while the
 *     visible "全部" looked active. A hidden mode with no way to see it.
 *  2. The three figures mixed dimensions: a bucket, a scheduling fact and a tag.
 *     0 / 0 / 6 over 100 words tells the user nothing and looks broken.
 *  3. The card stated the settings ("每组 15 张") next to the actual result
 *     ("6 张卡"), which reads as a contradiction rather than a formula.
 *
 * Filtering by bucket is a browsing job, so it moved to the wordbook page. The
 * home screen now does exactly one thing: describe the round you are about to
 * start.
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const CSS = R('app/src/main/assets/style.css');

const sm2 = require('../app/src/main/assets/js/sm2.js');
const selector = require('../app/src/main/assets/js/selector.js');

const DAY = 86400000;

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

/* ------------------------------------------------------- no hidden mode */

test('home: the scope filter strip is gone', () => {
  const home = jsFn(APP, 'renderHome');
  assert.ok(!/chips scroll/.test(home), 'the scrolling filter row must not be on home');
  assert.ok(!/错词'\]/.test(home) && !/\['all', '全部'\]/.test(home),
    'the bucket list must not be built on home');
});

test('home: there is no invisible scope state left to restore', () => {
  assert.ok(!/state\.scope/.test(APP),
    'a leftover scope could come back from an old save and silently narrow a round');
  assert.ok(!/scope: state/.test(APP), 'nothing may read a live scope');
});

test('book: the bucket filters live on the wordbook page, with counts', () => {
  const book = jsFn(APP, 'renderBook');
  assert.ok(/'错词'/.test(book), 'the filters must still exist');
  assert.ok(/counts\[/.test(book), 'each pill must carry its own count');
  assert.ok(/f\[1\] \+ ' ' \+ n/.test(book), 'the count must be shown, not just stored');
});

/* ------------------------------------------------------ the four figures */

test('home: the summary is four buckets that account for the whole book', () => {
  const home = jsFn(APP, 'renderHome');
  ['待复习', '新词', '错词', '已掌握'].forEach(label => {
    assert.ok(new RegExp("stat\\('" + label + "'").test(home),
      'the summary must show ' + label);
  });
  // Match the rendered label, not the explanatory comment that names it.
  assert.ok(!/stat\('今日到期'/.test(home),
    '"今日到期" mixed a scheduling fact into a bucket row');
});

test('home: the numbers add up to the word count', () => {
  // A summary row is only trustworthy if its parts partition the whole. Mastered
  // is a subset of "seen", so it must not be double-counted with 待复习/新词 — the
  // counters are written so new/due/mastered are disjoint.
  const home = jsFn(APP, 'renderHome');
  assert.ok(/isNew\(w\.progress\)/.test(home), 'new words counted first');
  assert.ok(/else if \(sm2\.isDue/.test(home), 'due counted only for seen words');
  assert.ok(/isMastered/.test(home), 'mastery counted separately');
});

test('home: the round is described by what it contains, not the settings', () => {
  const home = jsFn(APP, 'renderHome');
  assert.ok(/本次 ' \+ preview\.length/.test(home),
    'the card must state the real card count');
  assert.ok(!/每组 ' \+ groupSize/.test(home),
    'printing the group size next to a smaller real count reads as a contradiction');
  assert.ok(/previewNew/.test(home), 'and how many of them are new');
});

test('home: the start button always means the whole book', () => {
  const fn = jsFn(APP, 'startStudy');
  assert.ok(/scope: 'all'/.test(fn), 'no scope may narrow a round');
});

test('home: mastery is explained where it reads as zero', () => {
  const home = jsFn(APP, 'renderHome');
  assert.ok(/连续答对 4 次/.test(home), 'the 45-day rule must be stated');
  assert.ok(/mastered === 0/.test(home), 'and only shown when it would confuse');
});

/* ------------------------------------------------------------- layout */

test('ui: the stat row can hold four figures without a fixed column count', () => {
  const rule = /\.stat-grid\{[\s\S]*?\n\}/.exec(CSS)[0];
  assert.ok(/auto-fit/.test(rule), 'a hard-coded 3 columns would clip the fourth');
});

/* --------------------------------------------------- selection behaviour */

/**
 * The scheduler must stay usable with no scope at all: due first, new up to the
 * daily cap, then consolidation. This is what the home card promises.
 */
test('scheduler: due words come first, then new words up to the cap', () => {
  const now = Date.now();
  const book = { words: {}, imports: [], deleted: [] };
  for (let i = 0; i < 40; i++) {
    book.words['n' + i] = { en: 'n' + i, zh: 'x', pos: 'v.', collo: [], tags: [],
      createdAt: i, progress: sm2.defaults() };
  }
  for (let i = 0; i < 10; i++) {
    const p = sm2.review(sm2.review(sm2.defaults(), true, now - 10 * DAY), true, now - 3 * DAY);
    p.due = now - 3600000;
    book.words['d' + i] = { en: 'd' + i, zh: 'x', pos: 'v.', collo: [], tags: [],
      createdAt: 100 + i, progress: p };
  }
  const group = selector.selectLearnGroup(book, {
    scope: 'all', now: now, seed: 1, groupSize: 15, newPerDay: 5
  });
  assert.equal(group.length, 15);
  const reviews = group.filter(c => !c.isNew).length;
  const fresh = group.filter(c => c.isNew).length;
  assert.equal(reviews, 10, 'all ten due words must be in the round');
  assert.equal(fresh, 5, 'new words are capped by the daily setting');
});

test('scheduler: a pure review day is respected when newPerDay is 0', () => {
  const now = Date.now();
  const book = { words: {}, imports: [], deleted: [] };
  for (let i = 0; i < 10; i++) {
    const p = sm2.review(sm2.review(sm2.defaults(), true, now - 10 * DAY), true, now - 3 * DAY);
    p.due = now - 1000;
    book.words['d' + i] = { en: 'd' + i, zh: 'x', pos: 'v.', collo: [], tags: [],
      createdAt: i, progress: p };
  }
  for (let i = 0; i < 20; i++) {
    book.words['n' + i] = { en: 'n' + i, zh: 'x', pos: 'v.', collo: [], tags: [],
      createdAt: 100 + i, progress: sm2.defaults() };
  }
  const group = selector.selectLearnGroup(book, {
    scope: 'all', now: now, seed: 1, groupSize: 15, newPerDay: 0
  });
  assert.ok(group.every(c => !c.isNew), 'newPerDay=0 means no new words at all');
});

/* --------------------------------------------- the copy must not contradict */

test('home: the stated new-word count never exceeds the daily cap', () => {
  // Real defect found by rendering the screen: with no due reviews the group
  // contained 14 new words while the same card said "每日新词上限 7" — the
  // scheduler borrowed new words to fill review slots, doubling the pace and
  // halving the "days to finish" estimate.
  const now = Date.now();
  const book = { words: {}, imports: [], deleted: [] };
  for (let i = 0; i < 60; i++) {
    book.words['n' + i] = { en: 'n' + i, zh: 'x', pos: 'v.', collo: [], tags: [],
      createdAt: i, progress: sm2.defaults() };
  }
  [3, 5, 7, 10].forEach(cap => {
    const g = selector.selectLearnGroup(book, {
      scope: 'all', now: now, seed: 1, groupSize: 30, newPerDay: cap
    });
    assert.equal(g.filter(c => c.isNew).length, cap,
      'newPerDay=' + cap + ' must yield exactly ' + cap + ' new words');
  });
});

test('home: a short round is allowed when there is nothing left to review', () => {
  const now = Date.now();
  const book = { words: {}, imports: [], deleted: [] };
  for (let i = 0; i < 60; i++) {
    book.words['n' + i] = { en: 'n' + i, zh: 'x', pos: 'v.', collo: [], tags: [],
      createdAt: i, progress: sm2.defaults() };
  }
  const g = selector.selectLearnGroup(book, {
    scope: 'all', now: now, seed: 1, groupSize: 15, newPerDay: 7
  });
  assert.equal(g.length, 7, 'seven new words is the honest size of that round');
});
