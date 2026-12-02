'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

/**
 * The prompt template decides WHICH words get studied, so it is a product
 * requirement, not just copy.
 *
 * The user's requirement was explicit: CET-6, high-frequency BUT genuinely
 * unfamiliar. Words like "research" or "important" are frequent yet worth
 * nothing to memorise, so frequency alone must not be the selection rule.
 * Coverage should span the three skills actually tested: listening, reading,
 * and writing/translation.
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const SRC = R('app/src/main/assets/js/appmeta.js');

const TEMPLATE = (() => {
  const mod = require('../app/src/main/assets/js/appmeta.js');
  return mod.TEMPLATE;
})();

/* ------------------------------------------------------- selection criteria */

test('template: frequency alone must not drive selection', () => {
  assert.ok(/考频从高到低/.test(SRC) === false,
    'ranking by raw frequency is what pulled in "research"-style words');
  assert.ok(/可考性/.test(TEMPLATE), 'selection must be about testability, not raw rank');
});

test('template: trivially common words are explicitly excluded', () => {
  // Naming concrete examples is what makes the instruction stick for an LLM.
  assert.ok(/research/.test(TEMPLATE), 'a concrete example of a word NOT to pick');
  assert.ok(/不要选/.test(TEMPLATE), 'the exclusion must be stated, not implied');
  assert.ok(/不占背诵价值|没必要/.test(TEMPLATE) || /不要选/.test(TEMPLATE),
    'the reason should be given so the model generalises it');
});

test('template: difficulty is pinned to the middle band', () => {
  assert.ok(/高中/.test(TEMPLATE), 'high-school-level words must be skipped');
  assert.ok(/超纲|专业术语/.test(TEMPLATE), 'off-syllabus jargon must be skipped too');
  assert.ok(/中等偏难/.test(TEMPLATE), 'the target band must be named');
});

/* ------------------------------------------------------- the three skills */

test('template: covers listening, reading, and writing/translation', () => {
  assert.ok(/听力常考/.test(TEMPLATE), 'listening is one of the three target skills');
  assert.ok(/阅读需要/.test(TEMPLATE), 'reading is one of them');
  assert.ok(/写作翻译需要/.test(TEMPLATE), 'writing/translation is one of them');
});

test('template: each skill is described concretely, not just named', () => {
  assert.ok(/听错|易混|同音/.test(TEMPLATE),
    'listening needs a concrete criterion (easily misheard), not just a label');
  assert.ok(/影响理解/.test(TEMPLATE), 'reading criterion must be about comprehension');
  assert.ok(/替换|抽象名词/.test(TEMPLATE), 'writing criterion must be about usable output');
});

test('template: the main request targets CET-6 by default', () => {
  const main = TEMPLATE.split('\n').find(l => l.startsWith('【六级】'));
  assert.ok(main, 'a ready-to-use CET-6 request must exist');
  assert.ok(/写不出|常考/.test(main), 'it must encode the "can\'t produce it" criterion');
});

test('template: per-skill variants are offered for targeted rounds', () => {
  const opts = TEMPLATE.split('\n').filter(l => l.startsWith('- 【'));
  assert.ok(opts.length >= 4, 'expected several ready variants, found ' + opts.length);
  const joined = opts.join('\n');
  assert.ok(/听力/.test(joined), 'a listening variant');
  assert.ok(/阅读/.test(joined), 'a reading variant');
  assert.ok(/写作|翻译/.test(joined), 'a writing variant');
});

/* ----------------------------------------------------- format still intact */

test('template: the parseable output format is unchanged', () => {
  // The parser depends on this; changing the wording of the selection criteria
  // must not disturb the shape of the answer.
  assert.ok(/单词 音标 词性 中文释义/.test(TEMPLATE), 'the line format must stay');
  assert.ok(/音标用斜杠包裹/.test(TEMPLATE));
  assert.ok(/以「- 」开头/.test(TEMPLATE), 'collocations must keep their bullet form');
  assert.ok(/``` 代码块/.test(TEMPLATE), 'the fenced-block requirement must stay');
  assert.ok(/原形/.test(TEMPLATE), 'inflected forms would fail spelling checks');
});

test('template: the contradictory "choose one of three" count is gone', () => {
  // There are now 5 example variants; a stale "三选一" would contradict the list.
  assert.ok(!/三选一/.test(TEMPLATE), 'the count in the label must match the list');
});

test('template: the app can still show and copy it', () => {
  assert.ok(/showTemplate/.test(APP), 'the sheet must remain reachable');
  assert.ok(/复制提示词/.test(APP), 'and copyable in one tap');
});

/* -------------------------------------------------------------- collocations */

/**
 * Collocations must be real English, not templates with holes in them.
 *
 * The app speaks collocations aloud and dictates them. `sth` / `sb` break both:
 * a speech engine either spells them out or trips over them, and a dictation
 * that expects "allocate sth to sb" punishes a student who writes the phrasing
 * naturally. Asked for complete fragments, the model supplies examples, which is
 * also how a learner sees the rule applied instead of the rule stated.
 */

test('template: placeholder words are banned outright', () => {
  assert.ok(/禁止出现 sth、sb/.test(TEMPLATE),
    'the ban must be explicit, naming the tokens to avoid');
});

test('template: the banned tokens appear only in the contrast examples', () => {
  // The two "write X instead of Y" examples are the whole teaching device; any
  // other occurrence would be a leftover instruction to use them.
  const lines = TEMPLATE.split('\n');
  const withTokens = lines.filter(l => /\bsth\b|\bsb\b/.test(l));
  withTokens.forEach(l => {
    const isContrast = /而不是/.test(l);
    const isBan = /禁止出现/.test(l);
    assert.ok(isContrast || isBan,
      'sth/sb may only appear where they are rejected: ' + l.trim());
  });
});

test('template: it asks for complete, sayable fragments of a bounded length', () => {
  assert.ok(/完整的英文句子片段/.test(TEMPLATE), 'the requirement must be stated');
  assert.ok(/能直接朗读、直接听写/.test(TEMPLATE),
    'and justified by what the app actually does with it');
  assert.ok(/3-8 个词/.test(TEMPLATE),
    'long enough to show usage, short enough to hear and write');
});

test('template: concrete replacements are shown, not just demanded', () => {
  assert.ok(/allocate funds to schools/.test(TEMPLATE), 'a filled-in verb phrase');
  assert.ok(/remind him of the deadline/.test(TEMPLATE), 'a filled-in verb+object phrase');
});

test('template: no example line itself contains a placeholder', () => {
  // Everything after 示例：is what the model is most likely to imitate verbatim.
  const i = TEMPLATE.indexOf('示例：');
  const j = TEMPLATE.indexOf('请输出以下内容');
  const examples = TEMPLATE.slice(i, j);
  assert.ok(examples.length > 50, 'the example block must be present');
  assert.ok(!/\bsth\b|\bsb\b/.test(examples),
    'an example containing a placeholder teaches the opposite of the rule');
});

test('template: the example block still parses as a real wordlist', () => {
  const parser = require('../app/src/main/assets/js/parser.js');
  const i = TEMPLATE.indexOf('示例：');
  const j = TEMPLATE.indexOf('请输出以下内容');
  const block = TEMPLATE.slice(i + 3, j).trim();
  const r = parser.parse(block);
  assert.equal(r.ok, true, 'the examples must be valid input to the parser');
  assert.ok(r.entries.length >= 3, 'at least the three known words');
  r.entries.forEach(e => {
    assert.ok(e.collo.length >= 1, e.en + ' must keep at least one collocation');
    e.collo.forEach(c => {
      assert.ok(!/\bsth\b|\bsb\b/.test(c), e.en + ' collocation has a placeholder: ' + c);
    });
  });
});
