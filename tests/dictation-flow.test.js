'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

/**
 * Dictation flow: the reports behind this round.
 *
 * "I tapped 看中文听写 but the page had no Chinese, only audio."
 *
 * Root cause: a phrase question's prompt is the Chinese half of its collocation.
 * When the collocation line has no Chinese (CSV column, hand-edited entry, or a
 * model that followed the old prompt format), the prompt was the empty string and
 * the renderer only had a fallback for WORD questions — so the phrase card showed
 * nothing but "写出英文短语" and a speaker. Stacked on top: typed mode also
 * auto-played the answer, so the only thing left on screen was sound.
 *
 * Alongside it, a set of flow defects found while checking the above:
 *   - typed mode auto-spoke the answer (spelling practice became dictation)
 *   - turning auto-speak off silenced listen mode entirely (no question at all)
 *   - retry forced typed mode, so a listen learner suddenly got Chinese prompts
 *   - the picker advertised "15 题" regardless of the real group size
 *   - there was no way to admit not knowing a word
 *   - a typed trailing full stop failed as a spelling error
 *   - the import summary claimed no-meaning words "get no Chinese prompt" when in
 *     fact they are skipped by the queue entirely
 */

const R = p => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const APP = R('app/src/main/assets/app.js');
const APPMETA = require('../app/src/main/assets/js/appmeta.js');
const S = require('../app/src/main/assets/js/selector.js');
const G = require('../app/src/main/assets/js/grader.js');
const TEMPLATE = APPMETA.TEMPLATE;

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

/* ---------------------------------------- phrase questions always have a cue */

function card(key, zh, collo) {
  return { key: key, en: key, zh: zh, pos: 'v.', collo: collo };
}

test('selector: a collocation without Chinese never becomes a question', () => {
  // The exact data that produced the blank card: an English-only collocation.
  const cards = [card('allocate', '分配', ['allocate funds to schools'])];
  const qs = S.buildDictation(cards, { seed: 3 });
  assert.equal(qs.length, 1);
  assert.equal(qs[0].type, 'word',
    'with no Chinese gloss the card must fall back to the word question');
  assert.equal(qs[0].prompt, 'v. 分配', 'and that question always has a cue');
});

test('selector: a card with one usable collocation still offers a phrase', () => {
  const cards = [card('allocate', '分配', [
    'allocate funds to schools',          // no Chinese — unusable
    'allocate more time to reading 分配更多阅读时间'
  ])];
  const qs = S.buildDictation(cards, { seed: 3 });
  assert.equal(qs[0].type, 'phrase');
  assert.ok(qs[0].prompt.length > 0, 'the usable collocation supplies the cue');
  assert.equal(qs[0].answer, 'allocate more time to reading');
});

test('selector: no question in any queue can have an empty prompt', () => {
  // Mixed wordbook: some phrases with glosses, some without, some with neither.
  const cards = [
    card('allocate', '分配', ['allocate funds to schools']),
    card('mitigate', '减轻', ['mitigate the damage 减轻破坏', 'mitigate risk 降低风险']),
    card('abandon', '放弃', ['abandon the plan 放弃计划', 'abandon hope']),
    card('perceive', '察觉', []),
    card('sustain', '维持', ['sustain growth 维持增长'])
  ];
  for (let seed = 0; seed < 12; seed++) {
    S.buildDictation(cards, { seed: seed }).forEach(q => {
      assert.ok(String(q.prompt || '').trim().length > 0,
        'seed ' + seed + ' produced a prompt-less question: ' + JSON.stringify(q));
      assert.ok(String(q.answer || '').trim().length > 0,
        'seed ' + seed + ' produced an answer-less question: ' + JSON.stringify(q));
    });
  }
});

test('selector: temp phrase dictation also drops gloss-less phrases', () => {
  const picks = [
    { id: 'a', owner: 'allocate', ownerKey: 'allocate', raw: 'allocate funds to schools' },
    { id: 'b', owner: 'mitigate', ownerKey: 'mitigate', raw: 'mitigate the damage 减轻破坏' }
  ];
  const qs = S.buildTempPhraseQuiz(picks, 5);
  assert.equal(qs.length, 1, 'only the phrase with a Chinese cue survives');
  assert.equal(qs[0].prompt, '减轻破坏');
});

test('render: a prompt-less phrase still renders readable text', () => {
  const body = jsFn(APP, 'renderDictateType');
  // Belt and braces for restored sessions saved before this fix: an empty prompt
  // must never paint an empty element.
  assert.ok(/q\.prompt \|\| \(q\.type === 'phrase'/.test(body),
    'the phrase branch needs its own fallback, not just the word branch');
  assert.ok(!/q\.type === 'word' \? '（无中文提示）' : ''/.test(body),
    'the old fallback left phrases as the empty string');
});

/* ------------------------------------------------------------- template rule */

test('template: collocations must carry a Chinese gloss', () => {
  // This requirement was lost when the placeholder rule replaced the old format
  // line — the exact regression behind the blank-card report.
  assert.ok(/每条搭配的英文之后必须跟中文释义/.test(TEMPLATE),
    'the model must be told the gloss is required');
  assert.ok(/没有中文的搭配不能作为听写提示/.test(TEMPLATE),
    'and why, so it does not treat the rule as cosmetic');
});

test('template: examples all carry a gloss', () => {
  const parser = require('../app/src/main/assets/js/parser.js');
  const i = TEMPLATE.indexOf('示例：');
  const j = TEMPLATE.indexOf('请输出以下内容');
  const r = parser.parse(TEMPLATE.slice(i + 3, j).trim());
  assert.equal(r.ok, true);
  r.entries.forEach(e => {
    e.collo.forEach(c => {
      assert.ok(/[\u4e00-\u9fa5]/.test(c), e.en + ' example collocation lacks Chinese: ' + c);
    });
  });
});

/* ------------------------------------------------------- when audio plays */

test('dictation: typed mode does not auto-speak, listen mode ignores the setting', () => {
  const body = jsFn(APP, 'renderDictateType');
  assert.ok(/listenMode \|\| state\.autoSpeak/.test(body),
    'listen mode must play even when auto-speak is off — the audio is the question');
  assert.ok(/var listenMode = s\.mode === 'listen'/.test(body));
});

test('dictation: the speaker button is still there in every mode', () => {
  const body = jsFn(APP, 'renderDictateType');
  assert.ok(/听发音/.test(body) && /再听两遍/.test(body),
    'a learner must always be able to ask for the pronunciation');
});

/* ---------------------------------------------------------------- retries */

test('retry: a listen round stays a listen round', () => {
  const fn = jsFn(APP, 'startRetry');
  assert.ok(/if \(s\.mode !== 'listen'\) s\.mode = 'type';/.test(fn),
    'forcing type on retry gave a listen learner Chinese prompts mid-round');
});

test('retry: handwriting still falls back to typing', () => {
  // A retry pass would need a new photo for one or two words, which is not worth
  // the round trip; the guard above covers this by excluding only listen.
  const fn = jsFn(APP, 'startRetry');
  assert.ok(/s\.mode = 'type'/.test(fn), 'handwriting retries are typed');
});

/* -------------------------------------------------------------- picker copy */

test('picker: the advertised question count matches the real queue', () => {
  const fn = jsFn(APP, 'renderDictatePick');
  assert.ok(!/15 题打乱顺序/.test(fn),
    'the hard-coded 15 contradicted the actual group size');
  assert.ok(/s\.cards\.length/.test(fn), 'it must read the real card count');
});

/* --------------------------------------------------------------- give up */

test('dictation: there is a way to admit not knowing', () => {
  const body = jsFn(APP, 'renderDictateType');
  assert.ok(/不会，看答案/.test(body), 'the control must be present');
  assert.ok(/gaveUp: true/.test(body), 'and must be recorded as a skip');
  assert.ok(/commit\(''/.test(body), 'with no invented answer text');
});

test('dictation: giving up counts as wrong so the word is reviewed again', () => {
  const body = jsFn(APP, 'renderDictateType');
  const giveUp = /var giveUp = function[\s\S]*?\};/.exec(body)[0];
  assert.ok(/correct: false/.test(giveUp), 'a skipped word still needs review');
});

test('dictation: skipped answers are not attributed to the wrong-word book as a guess', () => {
  // The wrongbook records what was typed; a skip must record emptiness, not text
  // the learner never wrote.
  const body = jsFn(APP, 'renderDictateType');
  assert.ok(/commit\('', \{ correct: false \}, \{ gaveUp: true \}\)/.test(body));
});

/* -------------------------------------------------------- wrong-answer reveal */

test('dictation: a wrong answer shows what the learner actually wrote', () => {
  const body = jsFn(APP, 'renderDictateType');
  assert.ok(/你写：/.test(body), 'comparing your own string to the answer is the lesson');
  assert.ok(/（未作答）/.test(body), 'a skipped question must say so');
});

/* -------------------------------------------------------------- judging */

test('grader: a stray sentence mark does not fail the answer', () => {
  assert.equal(G.judgeTyped('take into account.', 'take into account').correct, true);
  assert.equal(G.judgeTyped('take into account,', 'take into account').correct, true);
});

test('grader: the lenient verdict is labelled so the screen can explain it', () => {
  const r = G.judgeTyped('take into account.', 'take into account');
  assert.equal(r.lenient, 'punctuation');
});

test('grader: spaces remain significant — real minimal pairs exist', () => {
  // in to / into, a lot / alot, some time / sometime are different English.
  assert.equal(G.judgeTyped('in to', 'into').correct, false);
  assert.equal(G.judgeTyped('a lot', 'alot').correct, false);
  assert.equal(G.judgeTyped('some time', 'sometime').correct, false);
  assert.equal(G.judgeTyped('abandononeself', 'abandon oneself').correct, false);
});

test('grader: apostrophes and hyphens stay significant', () => {
  assert.equal(G.judgeTyped("it's", 'its').correct, false);
  assert.equal(G.judgeTyped('wellknown', 'well-known').correct, false);
});

test('grader: internal punctuation is not forgiven', () => {
  // Trimming is end-only: "a.b" must not equal "ab".
  assert.equal(G.judgeTyped('a.b', 'ab').correct, false);
});

test('grader: the empty answer is never correct', () => {
  assert.equal(G.judgeTyped('', 'abandon').correct, false);
  assert.equal(G.judgeTyped('   ', 'abandon').correct, false);
});

/* --------------------------------------------------- import summary honesty */

test('import: the no-meaning notice states what actually happens', () => {
  const fn = jsFn(APP, 'detailSections');
  assert.ok(/不会进入听写/.test(fn),
    'these words are skipped by the queue; the old copy implied they were asked');
  assert.ok(!/听写时无中文提示/.test(fn), 'that described a screen the user never sees');
});

test('import: gloss-less collocations are reported instead of silently dropped', () => {
  const fn = jsFn(APP, 'detailSections');
  assert.ok(/phrase-no-zh/.test(fn), 'the parser warning must reach the summary');
  assert.ok(/条搭配缺中文/.test(fn), 'and be explained in plain language');
});

/* ------------------------------------------------------- empty queue safety */

test('render: an empty or missing queue is recoverable, not a crash', () => {
  const body = jsFn(APP, 'renderDictateType');
  // `Q[idx]` on a null queue throws before the !q guard is reached, which sent
  // the whole page to the crash fallback with no route back.
  assert.ok(/\(s\.retryPass \? s\.retryQuestions : s\.questions\) \|\| \[\]/.test(body),
    'the queue must default to an array');
  assert.ok(/这一轮没有可以听写的题目/.test(body), 'and the empty state must explain itself');
  assert.ok(/回首页/.test(body), 'with a way out');
});
