(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./util.js'));
  else { root.Moci = root.Moci || {}; root.Moci.appmeta = factory(root.Moci.util); }
})(typeof self !== 'undefined' ? self : this, function (util) {
  'use strict';

  /** The exact prompt shown in-app, copyable in one tap. Never bundled with words. */
  var TEMPLATE = [
    '请按下面的固定格式输出词汇表，不要输出任何解释、标题、编号或代码块围栏。',
    '',
    '选词要求（最重要，请严格遵守）：',
    '1. 目标：六级考生「认识但写不出、或容易用错」的词。',
    '2. 排除极度常见的词。像 research / important / people / because /',
    '   increase 这类词，哪怕考频很高也不要选——它们不占背诵价值。',
    '3. 判断标准是「可考性」而非单纯频率：',
    '   - 听力常考：容易听错、连读时易混、或同音近形的词',
    '   - 阅读需要：六级阅读里出现、影响理解、且考生常不认识的词',
    '   - 写作翻译需要：能替换口语化表达、写作用得上、翻译常考的动词与抽象名词',
    '4. 难度定位：高中已熟练的不选，专业术语与超纲冷词也不选，',
    '   只要六级大纲内「中等偏难」的那一档。',
    '',
    '格式要求：',
    '1. 每个单词一行，格式为：单词 音标 词性 中文释义',
    '2. 单词必须用原形（动词原形、名词单数、形容词原级），且不含空格',
    '3. 音标用斜杠包裹，如 /əˈbændən/',
    '4. 词性用缩写：v. / n. / adj. / adv. / prep. / conj.',
    '5. 释义按词性分组，每个词性最多 2 个义项，用中文分号「；」分隔；',
    '   按常用程度从高到低排序，多词性单词每个词性至少给 1 个义项',
    '6. 每个单词后面跟 1-3 条搭配，每条单独一行，以「- 」开头',
    '7. 搭配必须是完整的英文句子片段，能直接朗读、直接听写：',
    '   - 禁止出现 sth、sb、somebody、something 这类占位符',
    '   - 用具体的人或物把空位填上，例如',
    '     写 allocate funds to schools 而不是 allocate sth to sb',
    '     写 remind him of the deadline 而不是 remind sb of sth',
    '   - 长度控制在 3-8 个词：够长能体现用法，够短能听清、能默写',
    '8. 每条搭配的英文之后必须跟中文释义，用空格分隔',
    '   （没有中文的搭配不能作为听写提示，导入后会被丢弃）',
    '9. 词与词之间空一行',
    '10. 不要输出重复单词，短语只放在搭配行而不作为独立词条',
    '11. 不要使用全角英文字母，释义不超过 20 字',
    '',
    '示例：',
    'abandon /əˈbændən/ v. 放弃；抛弃',
    '- abandon the plan 放弃计划',
    '- abandon hope 放弃希望',
    '',
    'ability /əˈbɪləti/ n. 能力；才能',
    '- have the ability to adapt 有适应能力',
    '',
    'subject /ˈsʌbdʒɪkt/ n. 主题；科目 adj. 受影响的',
    '- be subject to change 可能会有变动',
    '- change the subject 转移话题',
    '',
    'allocate /ˈæləkeɪt/ v. 分配；拨出',
    '- allocate funds to schools 把资金拨给学校',
    '',
    '请输出以下内容（只选一个，把最后一行替换成你的需求）：',
    '【六级】六级高频但考生常写不出的词 100 个，覆盖听力、阅读、写作翻译三类场景',
    '',
    '其他常用需求示例（挑一条替换上面那行，别都写）：',
    '- 【六级】六级听力中容易听错的词 80 个',
    '- 【六级】六级阅读里影响理解的生词 100 个',
    '- 【六级】写作翻译能替换口语表达的词 80 个',
    '- 【雅思】雅思写作常用替换词 80 个',
    '- 【自选】下面这篇文章里的生词，按出现顺序：<粘贴文章>',
    '',
    '请把最终词表放在一个 ``` 代码块里输出，代码块内不要有任何解释文字、标题或序号。'
  ].join('\n');

  var GRADING_TEMPLATE = [
    '图片是学生手写的英语听写作业。题目共 {N} 题，按顺序为：',
    '{ITEMS}',
    '',
    '第一步：逐字符忠实转写每一题的书写内容。禁止自动纠正拼写，禁止"顺手改对"。',
    '学生写的是 benifit 就转写 benifit，不要写成 benefit。看不清的字母用 ? 保留。',
    '',
    '判错规则：',
    '1. 手写时单词间空格不可靠（socialsecurity 视为 social security），空格缺失、大小写差异一律不判错',
    '2. 真正的拼写错误（benifit、supress）和介词/搭配用错（cope to）必须判错',
    '3. 识别短语时先对照题目切分手写内容，再逐词判断',
    '',
    '第二步：用转写结果与题目原答案逐词比较后判分。',
    '输出前自查：每题的 wrote/wrote 是否与图片中看到的字母完全一致（包括错误拼写）？',
    '',
    '每题必须带 index（从 1 开始）与题目原答案 en。只输出 JSON：',
    '{"results":[{"index":1,"en":"题目原答案","correct":true,"wrote":"逐字符转写内容","note":"简短点评"}],"score":正确数}'
  ].join('\n');

  function buildGradingPrompt(items) {
    var lines = items.map(function (it, i) {
      return (i + 1) + '. [' + it.type + '] ' + it.answer + (it.prompt ? ' （中文提示：' + it.prompt + '）' : '');
    });
    return GRADING_TEMPLATE.replace('{N}', String(items.length)).replace('{ITEMS}', lines.join('\n'));
  }

  return { TEMPLATE: TEMPLATE, GRADING_TEMPLATE: GRADING_TEMPLATE, buildGradingPrompt: buildGradingPrompt };
});
