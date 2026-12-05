(function (root) {
  'use strict';
  var util = root.Moci.util;
  var parser = root.Moci.parser;
  var merger = root.Moci.merger;
  var sm2 = root.Moci.sm2;
  var grader = root.Moci.grader;
  var selector = root.Moci.selector;
  var wrongbook = root.Moci.wrongbook;
  var statsMod = root.Moci.stats;
  var storeMod = root.Moci.store;
  var storage = root.Moci.storage;
  var appmeta = root.Moci.appmeta;
  var meaning = root.Moci.meaning;
  var nativeParse = root.Moci.nativejson
    ? root.Moci.nativejson.parse
    : function (raw, fb) {
      if (typeof raw !== 'string') return raw == null ? fb : raw;
      try { return JSON.parse(raw); } catch (e) { return fb; }
    };

  var native = !!(root.MociNative && typeof root.MociNative.readText === 'function');
  var bridge = root.MociBridge || null;
  /** Rows added per "show more" tap in the wordbook list. */
  var BOOK_PAGE = 200;

  var store = storeMod.create(storage.pick(), {
    onError: function (msg) { showError(msg); }
  });

  var state = {
    tab: 'home',
    // How many wordbook rows are currently rendered. Reset on filter change so a
    // new filter always starts from the first page.
    bookShown: 0,
    screen: null,
    screenData: {},
    import: null,
    session: null,
    settings: null,
    speechRate: 1.0,
    // Explicit default: TTS can be triggered before loadSettings() runs, and
    // the Java side declares a primitive float, which rejects undefined.
    speechAccent: 'us',
    autoSpeak: true,
    // Swipe / tap-to-flip on the study card. On by default: the buttons stay, so
    // this only adds a faster path for people who expect a phone to work this
    // way. Can be switched off for accidental touches or screen-reader use.
    studyGestures: true,
    // 'human' = recorded audio fetched once and cached; 'system' = device TTS.
    voiceSource: 'human',
    onlineTts: '',
    ttsIssueNotified: false,
    // Which dictation question was auto-spoken last, so a re-render of the same
    // question does not repeat the audio.
    dictationSpoken: null,
    // Direction of the most recent card change: 'next' | 'prev' | 'flip' | null.
    // Drives a short slide-in so a word swap is noticeable rather than silent.
    // Cleared as soon as the screen renders, so a later re-render stays still.
    cardMotion: null,
    lastError: null,
    errorLog: []
  };

  /* ------------------------------------------------------------- utilities */

  var el = function (tag, attrs, kids) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k === 'style') node.setAttribute('style', v);
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.keys(v).forEach(function (d) { node.dataset[d] = v[d]; });
        else if (k === 'value') {
          // setAttribute('value') is ignored by <textarea> and <select>; those
          // need the live property. Using the attribute left editable boxes
          // silently empty (template editor, collocation fields).
          node.value = v;
        }
        else node.setAttribute(k, v === true ? '' : v);
      });
    }
    (kids || []).forEach(function (c) {
      if (c == null || c === false) return;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return node;
  };

  var $ = function (sel, ctx) { return (ctx || document).querySelector(sel); };
  var $$ = function (sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); };
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 1900);
  }

  /**
   * Confirms a card change in the hand.
   *
   * The report: "sometimes the card did change, but I didn't notice and thought
   * it hadn't". Swapping one word for another is a small visual difference when
   * your eyes are on your thumb, so the device gives a short tick as well.
   * Silently does nothing where there is no vibrator (browser, some devices).
   */
  function hapticTick() {
    if (!native || !bridge) return;
    try { bridge.hapticTick(); } catch (e) { /* never break a card turn */ }
  }

  var errorTimer = null;
  function showError(msg) {
    if (!msg) return;
    state.lastError = msg;
    state.errorLog = state.errorLog || [];
    state.errorLog.push(new Date().toISOString() + ' ' + msg);
    if (state.errorLog.length > 50) state.errorLog.shift();
    try { console.error('[Moci] ' + msg); } catch (e) { }
    var bar = $('#errbar');
    if (!bar) return;
    $('#errbar .msg', bar).textContent = msg;
    bar.classList.add('show');
    // Auto-dismiss: a persistent floating bar is what made the UI feel frozen.
    clearTimeout(errorTimer);
    errorTimer = setTimeout(function () {
      bar.classList.remove('show');
    }, 6000);
  }

  function dismissError() {
    var bar = $('#errbar');
    if (bar) bar.classList.remove('show');
  }

  function copy(text) {
    if (native) {
      try {
        root.MociNative.copyText(text);
        toast('已复制');
        return;
      } catch (e) { /* fall through to the DOM path */ }
    }
    var ta = el('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('已复制');
    } catch (e) {
      toast('复制失败，请手动选择');
    }
    document.body.removeChild(ta);
  }

  /**
   * Speaks a word. Order of preference, tuned for instant feedback:
   *   1. a prefetched local file or a filled online cache (zero-latency disk play)
   *   2. the system TTS engine (warmed up in MainActivity.onCreate)
   *   3. online TTS only as a background cache-filler, never as a blocking wait
   */
  /**
   * Pronunciation, in priority order:
   *   1. a cached clip on disk (recorded human audio, fetched once per word)
   *   2. the system TTS engine (always available, never blocks)
   *   3. online fetch fills the cache in the background for next time
   *
   * The human-audio layer is what makes speech sound natural: the device's only
   * speech engine is a basic formant synthesiser, and no amount of tuning makes
   * it pleasant. Fetching once and caching keeps the app offline-capable — after
   * the first listen a word plays without any network.
   */
  function speak(text) {
    if (!text) return;
    stopSpeaking();
    var cached = prefetchedAudio(text);
    if (cached) {
      playUrl(cached.src);
      return;
    }
    // Not cached yet: speak now so the tap is never silent, and warm the clip.
    speakSystem(text);
    warmAudioCache(text);
  }

  /**
   * Speaks `text` several times with a pause between passes.
   *
   * Pure-listening dictation needs more than one pass to catch a phrase.
   * Repetition waits for the current clip to FINISH (via playUrl's completion
   * callback) rather than guessing a fixed delay — a wrong delay either clips
   * the word or leaves an awkward gap. When the audio comes from the system
   * engine there is no completion signal, so a delay scaled by the speech rate
   * is used instead.
   */
  var repeatTimer = null;
  var repeatSeq = 0;

  function stopRepeating() {
    repeatSeq++;
    if (repeatTimer) { clearTimeout(repeatTimer); repeatTimer = null; }
  }

  function speakRepeatedly(text, times, gapMs) {
    if (!text) return;
    var total = Math.max(1, Number(times) || 1);
    var gap = gapMs == null ? 700 : gapMs;
    stopRepeating();
    var mySeq = repeatSeq;
    var rate = Number(state.speechRate) > 0 ? Number(state.speechRate) : 1;

    function pass(n) {
      if (mySeq !== repeatSeq) return;   // cancelled by a newer request
      if (n >= total) return;

      var cached = prefetchedAudio(text);
      if (cached) {
        playUrl(cached.src, function () {
          if (mySeq !== repeatSeq) return;
          repeatTimer = setTimeout(function () {
            repeatTimer = null;
            pass(n + 1);
          }, gap);
        });
        return;
      }

      // System engine: no completion callback available, so estimate. A short
      // word is roughly 600ms at normal rate; scale both by the speech rate.
      speakSystem(text);
      warmAudioCache(text);
      var estimate = Math.max(450, (600 * String(text).length) / 6 / rate);
      repeatTimer = setTimeout(function () {
        repeatTimer = null;
        pass(n + 1);
      }, estimate + gap);
    }

    pass(0);
  }

  /**
   * Every URL worth trying, best quality first.
   *
   * Youdao's dictvoice is not a general TTS: it serves recordings that already
   * exist for a dictionary entry, and answers HTTP 500 ("returned null audio")
   * for anything it has no clip of. That hits phrases far harder than single
   * words — measured on 61 everyday CET-6 collocations, 44% of US clips and 20%
   * of UK clips do not exist. Since single words always resolve, the failure is
   * invisible until a phrase is played, and the phrase then falls back to the
   * robotic system engine forever.
   *
   * So: try the requested accent, then a synthesiser, then the other accent.
   * Only if every source refuses does the caller keep the system voice.
   * A custom endpoint replaces the whole chain — the user's own service must be
   * honoured as written, not mixed with the built-in providers.
   */
  function audioSourceUrls(text) {
    var custom = state.onlineTts;
    if (custom) {
      return [custom.replace('{text}', encodeURIComponent(text))
        .replace('{accent}', state.speechAccent === 'uk' ? 'uk' : 'us')];
    }
    var enc = encodeURIComponent(text);
    // Baidu's voice is American English, so it is only "correct" for the US
    // setting. Order therefore puts the requested accent first, then whatever
    // is still the right accent, and only then the other accent — a phrase read
    // in the wrong accent is more jarring than one read by another synthesiser.
    var youdaoUS = 'https://dict.youdao.com/dictvoice?audio=' + enc + '&type=2';
    var youdaoUK = 'https://dict.youdao.com/dictvoice?audio=' + enc + '&type=1';
    // spd=4 is the closest match to Youdao's natural pace (measured: 1.5-1.8s
    // against Youdao's 2.0-2.5s on the same phrase).
    var baiduUS = 'https://fanyi.baidu.com/gettts?lan=en&text=' + enc + '&spd=4&source=web';
    if (state.speechAccent === 'uk') {
      return [youdaoUK, youdaoUS, baiduUS];
    }
    return [youdaoUS, baiduUS, youdaoUK];
  }

  /** True when human audio should be used at all. */
  function wantsHumanAudio() {
    return state.voiceSource !== 'system' && !!(native && bridge);
  }

  /**
   * Downloads and caches one clip, walking the source chain until one answers.
   *
   * The chain matters because a 500 from the dictionary provider is permanent
   * for that text: retrying it would burn a request on every single playback
   * and never succeed. Walking to the next source is what turns "this phrase
   * has no recording" into "this phrase is spoken by a synthesiser" instead of
   * "this phrase is always robotic".
   *
   * Cached by text + accent, so switching accent does not silently replay the
   * other one. A clip that had to come from the other accent or from the
   * synthesiser is still stored under the requested accent's key: the user
   * asked for one setting, and a phrase playing in any human-ish voice beats
   * silence or a choppy mix.
   */
  var audioOfflineUntil = 0;
  // text -> true while its chain is in flight. A phrase shown once triggers a
  // prefetch, the auto-speak, and often the explicit speaker button; without
  // this each of those would start its own chain and race for the same file.
  var audioInFlight = {};

  function warmAudioCache(text) {
    if (!text || !wantsHumanAudio()) return;
    // Every source is unreachable, not just missing this phrase. Walking the
    // chain would cost three connect timeouts per word, and prefetching a study
    // group queues dozens — on a train that is minutes of stalled requests.
    // Back off for a while and let the system voice cover the gap.
    if (Date.now() < audioOfflineUntil) return;
    var key = audioCacheKey(text);
    if (audioInFlight[key]) return;
    try {
      var have = nativeParse(root.MociNative.audioCachedPath(key), null);
      if (have && have.ok && have.path) return; // already on disk
    } catch (e) { }
    var urls = audioSourceUrls(text);
    var i = 0;
    audioInFlight[key] = true;
    function finish() {
      delete audioInFlight[key];
    }
    function attempt() {
      if (i >= urls.length) { finish(); return; } // every source refused
      var url = urls[i++];
      try {
        bridge.audioFetch(url, key).then(function (r) {
          if (r && r.ok && r.path) {
            audioOfflineUntil = 0;
            finish();
            return r;
          }
          // Distinguish "this provider has no clip for this text" from "the
          // network is gone". The first is permanent for that text and worth
          // walking past; the second will fail identically for every source and
          // every word after it.
          var kind = r && r.kind ? String(r.kind) : '';
          if (kind === 'network') {
            audioOfflineUntil = Date.now() + 60 * 1000;
            finish();
            return r;
          }
          attempt();
          return r;
        });
      } catch (e) {
        attempt();
      }
    }
    attempt();
  }

  function audioCacheKey(text) {
    var accent = state.speechAccent === 'uk' ? 'uk' : 'us';
    return 'audio/' + accent + '/' + String(text || '').toLowerCase().replace(/[^a-z0-9']+/g, '_');
  }

  function prefetchedAudio(text) {
    if (!native || !bridge) return null;
    // Human audio first — it is the whole point of the mode.
    if (wantsHumanAudio()) {
      try {
        var h = nativeParse(root.MociNative.audioCachedPath(audioCacheKey(text)), null);
        if (h && h.ok && h.path) return { src: 'file://' + h.path, kind: 'human' };
      } catch (e) { }
      return null;
    }
    try {
      var r = nativeParse(root.MociNative.ttsCachedPath(text), null);
      if (r && r.ok && r.path) {
        return { src: 'file://' + r.path, kind: 'file' };
      }
    } catch (e) { }
    return null;
  }

  /**
   * Warms whatever the current source will need for this text: the human clip
   * when that mode is on, otherwise the system engine's own cache. Both are
   * keyed the same way the playback path looks them up, so a hit is guaranteed.
   */
  function prefetchWord(text) {
    if (!text || !native || !bridge) return;
    if (wantsHumanAudio()) {
      warmAudioCache(text);
      return;
    }
    try { root.MociNative.ttsPrefetch(text); } catch (e) { }
  }

  /**
   * Warms the words the user is about to hear: the current card plus the next
   * few, and each card's collocations. Deeper than one because the user often
   * flips and speaks several cards within a few seconds, and synthesis is
   * asynchronous — queueing them now means later taps are instant.
   */
  function prefetchStudyCards(cards, index, ahead) {
    if (!cards || !cards.length) return;
    var depth = ahead == null ? 3 : ahead;
    var end = Math.min(cards.length, index + depth + 1);
    for (var i = index; i < end; i++) {
      var c = cards[i];
      if (!c) continue;
      if (c.en) prefetchWord(c.en);
      (c.collo || []).forEach(function (phrase) {
        var split = selector.splitPhrase(phrase);
        if (split && split.en && split.en !== c.en) prefetchWord(split.en);
      });
    }
  }

  /**
   * Warms the upcoming dictation answers. Dictation now speaks each question as
   * it appears, so the answers have to be synthesised before they are reached;
   * otherwise every question would stutter through a fresh synthesis.
   */
  function prefetchDictation(questions, index, ahead) {
    if (!questions || !questions.length) return;
    var depth = ahead == null ? 3 : ahead;
    var end = Math.min(questions.length, index + depth + 1);
    for (var i = index; i < end; i++) {
      var q = questions[i];
      if (q && q.answer) prefetchWord(q.answer);
    }
  }

  function speakSystem(text) {
    if (native && bridge) {
      try {
        var r = nativeParse(bridge.ttsSpeak(text, state.speechRate), null);
        if (r && !r.ok) { showError('发音失败：' + (r.error || '未知错误')); return; }
        if (r && r.ok && r.spoken === false) ttsUnavailable(r);
        return;
      } catch (e) { }
    }
    try {
      if (root.speechSynthesis) {
        root.speechSynthesis.cancel();
        var u = new root.SpeechSynthesisUtterance(text);
        u.lang = state.speechAccent === 'us' ? 'en-US' : 'en-GB';
        u.rate = state.speechRate;
        root.speechSynthesis.speak(u);
      }
    } catch (e) { showError('发音失败：' + e.message); }
  }

  var audioEl = null;
  function playUrl(src, onDone) {
    stopAudio();
    try {
      audioEl = new Audio(src);
      // The speed setting only reached the system engine, so with recorded audio
      // (the default source) dragging the slider did nothing at all. Apply it to
      // the clip as well; preservesPitch keeps the voice natural instead of
      // sounding chipmunked when sped up.
      try {
        var v = Number(state.speechRate);
        if (isFinite(v) && v > 0) {
          audioEl.playbackRate = v;
          audioEl.preservesPitch = true;
          audioEl.mozPreservesPitch = true;
          audioEl.webkitPreservesPitch = true;
        }
      } catch (e0) { }
      audioEl.addEventListener('ended', function () {
        stopAudio();
        // Dictation repeats a word; it must wait for THIS clip to finish rather
        // than guess a delay, or the next pass cuts the current one off.
        if (typeof onDone === 'function') { try { onDone(); } catch (e2) { } }
      });
      var p = audioEl.play();
      if (p && p.catch) p.catch(function () { stopAudio(); });
    } catch (e) { showError('音频播放失败'); }
  }

  function playBase64(mime, b64) {
    playUrl('data:' + mime + ';base64,' + b64);
  }

  function stopAudio() {
    try { if (audioEl) { audioEl.pause(); audioEl.src = ''; audioEl = null; } } catch (e) { }
  }
  function stopSpeaking() {
    // Cancel any queued repetition first, or a scheduled second pass would fire
    // after the user has already left the screen.
    stopRepeating();
    stopAudio();
    if (native && bridge) { try { bridge.ttsStop(); } catch (e) { } }
    try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (e) { }
  }

  function ttsUnavailable(r) {
    if (state.ttsIssueNotified) return;
    state.ttsIssueNotified = true;
    var detail = '';
    if (r && r.error) {
      detail = String(r.error);
    } else {
      try {
        var st = nativeParse(root.MociNative.ttsStatus(), null) || {};
        if (st.error) detail = st.error;
        else if (st.ready) detail = '语言未就绪 (langStatus=' + st.langStatus + ')';
        else detail = '引擎未初始化 (langStatus=' + st.langStatus + ')';
      } catch (e) { }
    }
    showError('发音失败：' + (detail || '系统的英语语音不可用') +
      '。可在设置页点「打开系统 TTS 设置」安装英语语音数据，或换一个 TTS 引擎。');
  }

  /**
   * TTS pre-flight. Only warns when the engine itself failed to initialise —
   * a negative language probe is not proof of failure (some ROMs report
   * LANG_MISSING_DATA at init yet synthesise fine). The real verdict comes from
   * an actual speak() attempt.
   */
  var ttsProbed = false;
  function ensureTtsReady() {
    if (ttsProbed) return;
    ttsProbed = true;
    if (!native || !bridge) return;
    try {
      var st = nativeParse(root.MociNative.ttsStatus(), null) || {};
      if (!st.ready) {
        if (!state.settings || state.settings.ttsWarned !== true) {
          toast('语音引擎未就绪，可在设置里更换 TTS 引擎');
          saveSettings({ ttsWarned: true });
        }
        return;
      }
      // Silent warm-up; if it fails the per-tap failure path will speak up once.
      root.MociNative.ttsSpeak('test', state.speechRate);
      root.MociNative.ttsStop();
    } catch (e) { /* TTS probing is best-effort */ }
  }

  function loadSettings() {
    state.settings = store.loadSettings();
    state.speechRate = Number(state.settings.speechRate) || 1.0;
    state.autoSpeak = state.settings.autoSpeak !== false;
    state.studyGestures = state.settings.studyGestures !== false;
    state.voiceSource = state.settings.voiceSource || 'human';
    state.onlineTts = state.settings.onlineTts || '';
    state.speechAccent = state.settings.ttsAccent === 'uk' ? 'uk' : 'us';
    var dark = null;
    if (state.settings.theme === 'dark') dark = true;
    else if (state.settings.theme === 'light') dark = false;
    if (dark === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    var isDark = dark === null
      ? (root.matchMedia && root.matchMedia('(prefers-color-scheme: dark)').matches)
      : dark;
    if (native && bridge) { try { root.MociNative.applyTheme(isDark); } catch (e) { } }
  }

  function saveSettings(patch) {
    state.settings = Object.assign(store.loadSettings(), patch);
    store.saveSettings(state.settings);
    loadSettings();
  }

  /* ---------------------------------------------------------------- routing */

  function navigate(name, data) {
    state.screen = name;
    state.screenData = data || {};
    render();
    try { root.scrollTo({ top: 0, behavior: 'auto' }); } catch (e) { root.scrollTo(0, 0); }
  }

  function goTab(name) {
    state.tab = name;
    state.screen = null;
    state.screenData = {};
    render();
  }

  root.__mociBack = function () {
    if ($('#sheet')) { closeSheet(); return true; }
    // Grading blocks the device back button as well. The whole complaint was
    // that leaving mid-grading was possible and silent; the progress layer is
    // useless if hardware back walks straight through it.
    if (gradingJob) { toast('正在批改，请等完成或点取消'); return true; }
    if (!state.screen) {
      if (state.tab !== 'home') { goTab('home'); return true; }
      return false;
    }
    if (state.screen === 'import-detail') { navigate('import-summary'); return true; }
    // An in-flight session must not vanish on a stray back press.
    if (state.screen === 'study' || state.screen === 'dictate') { abortSession(); return true; }
    if (state.screen === 'result') { goTab('home'); return true; }
    if (state.screen === 'import-summary' || state.screen === 'import') {
      openSheet('放弃本次导入？', el('p', { class: 'small', text: '还没有写入词本，已解析的内容会丢弃。' }), [
        el('button', { class: 'btn ghost', text: '继续导入', onclick: closeSheet }),
        el('button', { class: 'btn danger', text: '放弃', onclick: function () {
          closeSheet();
          state.import = null;
          goTab('home');
        } })
      ]);
      return true;
    }
    navigate(null);
    return true;
  };

  /* ------------------------------------------------------------------ sheet */

  function openSheet(title, content, actions) {
    closeSheet();
    var panel = el('div', { class: 'panel' }, [
      el('h3', { text: title }),
      content,
      actions ? el('div', { class: 'btn-row' }, actions) : null
    ]);
    var sheet = el('div', { class: 'sheet', id: 'sheet', onclick: function (e) {
      if (e.target === sheet) closeSheet();
    } }, [panel]);
    document.body.appendChild(sheet);
  }
  function closeSheet() {
    var s = $('#sheet');
    if (s) s.parentNode.removeChild(s);
  }

  /* ---------------------------------------------------------------- render */

  function render() {
    var app = $('#app');
    clear(app);
    // The screen is cleared BEFORE it is drawn, so any exception thrown while
    // building it used to leave a permanently blank page with only the floating
    // error bar for company. Catch it, log it, and offer a way out instead.
    var content;
    try {
      content = state.screen ? renderScreen() : renderTab();
    } catch (err) {
      showError('页面渲染失败：' + (err && err.message ? err.message : err));
      content = renderCrashScreen(err);
    }
    app.appendChild(content);
    // Full-screen flows (import/study/dictate) own the screen; showing tabs
    // there invites accidental navigation that would drop the session. The study
    // round still needs an in-thumb-reach control, so it gets its own bar in the
    // same slot instead of a tab bar.
    var fullScreen = state.screen && ['import', 'import-summary', 'import-detail', 'import-done', 'study', 'dictate', 'result'].indexOf(state.screen) >= 0;
    if (!fullScreen) app.appendChild(renderTabs());
    else if (state.screen === 'study') app.appendChild(renderStudyBar());
  }

  /** Last-resort screen: keeps the app usable when a view fails to build. */
  function renderCrashScreen(err) {
    var screen = el('div', { class: 'screen narrow' });
    screen.appendChild(topbar('出了点问题'));
    screen.appendChild(el('div', { class: 'card pad' }, [
      el('div', { class: 'small', style: 'font-weight:650', text: '这个页面没能显示出来' }),
      el('div', { class: 'tiny muted', style: 'margin-top:4px', text:
        String(err && err.message ? err.message : err) }),
      el('div', { class: 'tiny muted', style: 'margin-top:8px', text:
        '你的数据不会因此丢失。可以回首页，或重新开始这一轮。' }),
      el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
        el('button', { class: 'btn', text: '回首页', onclick: function () {
          state.screen = null;
          state.session = null;
          goTab('home');
        } })
      ]),
      el('button', { class: 'btn ghost block', style: 'margin-top:8px', text: '放弃这一轮并清除存档', onclick: function () {
        state.screen = null;
        state.session = null;
        try { store.clearSession(); } catch (e) { }
        goTab('home');
      } })
    ]));
    return screen;
  }

  function renderTab() {
    var screen = el('div', { class: 'screen' });
    if (state.tab === 'home') renderHome(screen);
    else if (state.tab === 'book') renderBook(screen);
    else if (state.tab === 'data') renderData(screen);
    else if (state.tab === 'settings') renderSettings(screen);
    return screen;
  }

  function renderScreen() {
    if (state.screen === 'import') return screenImport();
    if (state.screen === 'import-summary') return screenImportSummary();
    if (state.screen === 'import-detail') return screenImportDetail();
    if (state.screen === 'import-done') return screenImportDone();
    if (state.screen === 'study') return screenStudy();
    if (state.screen === 'dictate') return screenDictate();
    if (state.screen === 'result') return screenResult();
    if (state.screen === 'phrases') return screenPhrases();
    if (state.screen === 'word') return screenWordDetail();
    if (state.screen === 'selfcheck') return screenSelfCheck();
    var s = el('div', { class: 'screen' });
    s.appendChild(el('p', { class: 'muted', text: '未知页面' }));
    return s;
  }

  /**
   * Bottom navigation icons.
   *
   * These were emoji (🏠📖📊⚙️), which render differently on every ROM, carry
   * their own colours that clash with the accent, and cannot follow the theme.
   * Inline SVG inherits currentColor, so the active tab tints with the brand and
   * dark mode needs no extra work.
   */
  var ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/>',
    book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H19v18H5.5A1.5 1.5 0 0 1 4 19.5z"/><path d="M8 3v18"/>',
    data: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 7 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H1a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 2.6 7a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 7 2.6h.1A1.7 1.7 0 0 0 9 1V1a2 2 0 1 1 4 0v.1A1.7 1.7 0 0 0 15 2.6a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V7a1.7 1.7 0 0 0 1.6 1h.1a2 2 0 1 1 0 4H21a1.7 1.7 0 0 0-1.6 1z"/>',
    // Speaker with two sound arcs — replaces the 🔊 emoji used on every
    // pronunciation control. An emoji here was especially jarring: it renders in
    // its own colours and cannot follow the accent.
    speak: '<path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6"/><path d="M18.2 6.6a7.6 7.6 0 0 1 0 10.8"/>',
    keyboard: '<rect x="2.5" y="6" width="19" height="12" rx="2.2"/><path d="M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M6 13.5h.01M9.5 13.5h.01M13 13.5h.01M16.5 13.5h5"/><path d="M8 16.5h8"/>',
    camera: '<path d="M3 8.5A2 2 0 0 1 5 6.5h1.6l1.2-1.8h6.4l1.2 1.8H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><circle cx="12" cy="12.8" r="3.2"/>',
    health: '<path d="M3 12h3.5l2-5 3 10 2.5-5H21"/>',
    import: '<path d="M12 3v12"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M4 20h16"/>',
    // Study-bar icons. Arrows are separate glyphs from the tab icons so the bar
    // never looks like a navigation tab that happens to be pressed.
    back: '<path d="M14.5 5 8 12l6.5 7"/>',
    fwd: '<path d="M9.5 5 16 12l-6.5 7"/>',
    eye: '<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/>'
  };

  /** Builds a 24x24 stroked SVG that inherits the surrounding text colour. */
  function svgIcon(kind) {
    var span = el('span', { class: 'ico' });
    span.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" ' +
      'fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round">' +
      (ICONS[kind] || '') + '</svg>';
    return span;
  }

  function renderTabs() {
    var defs = [
      ['home', '首页'],
      ['book', '词本'],
      ['data', '数据'],
      ['settings', '设置']
    ];
    var bar = el('nav', { class: 'tabs' });
    defs.forEach(function (d) {
      bar.appendChild(el('button', {
        class: state.tab === d[0] && !state.screen ? 'on' : '',
        onclick: function () { goTab(d[0]); }
      }, [svgIcon(d[0]), el('span', { text: d[1] })]));
    });
    return bar;
  }

  /* ------------------------------------------------------------------ home */

  function renderHome(screen) {
    var book = store.loadBook();
    var words = Object.keys(book.words || {});
    var now = Date.now();

    if (!words.length) {
      // First-run screen. The product promise is a factory-empty wordbook, so no
      // sample list is bundled — but the path to a first word must be obvious
      // without reading documentation. Order: the two things a newcomer can do,
      // then the explanation of why the book starts empty.
      var empty = el('div', { class: 'card pad empty' }, [
        el('div', { class: 'big' }, [svgIcon('import')]),
        el('h2', { text: '先放入你的第一个词表' }),
        el('p', { class: 'muted small', text: '默词不内置词库——你背的永远是你自己的词。' }),
        el('div', { class: 'btn-row', style: 'margin-top:16px' }, [
          el('button', { class: 'btn block', text: '粘贴词表导入', onclick: function () { navigate('import'); } })
        ]),
        el('button', { class: 'btn ghost block', style: 'margin-top:8px', text: '不知道怎么准备词表？', onclick: showTemplate }),
        el('ul', { class: 'steps' }, [
          el('li', { text: '复制提示词，发给任意 AI，让它按格式生成词表' }),
          el('li', { text: '把 AI 输出整段粘贴进来（也支持 CSV / TSV / JSON）' }),
          el('li', { text: '确认解析结果后开始学习与听写' })
        ])
      ]);
      screen.appendChild(topbar('默词', '自建词本 · 记忆曲线 · 听写检验', true));
      screen.appendChild(empty);
      return;
    }

    // One number per bucket, all four always present. The old trio mixed two
    // dimensions: "已掌握" is a bucket, "今日到期" is a scheduling fact, "错词" is a
    // tag — so the row could read 0 / 0 / 6 with 100 words in the book and tell
    // the user nothing actionable. These four add up to the word count, which is
    // the property that makes a summary row trustworthy.
    var notSeen = 0, dueCount = 0, mastered = 0, wrong = 0;
    words.forEach(function (k) {
      var w = book.words[k];
      if (sm2.isNew(w.progress)) notSeen++;
      else if (sm2.isDue(w.progress, now)) dueCount++;
      if (sm2.isMastered(w.progress)) mastered++;
      if ((w.tags || []).length) wrong++;
    });

    screen.appendChild(topbar('默词', words.length + ' 词 · 已掌握 ' + mastered, true));

    var stats = el('div', { class: 'stat-grid' }, [
      stat('待复习', dueCount),
      stat('新词', notSeen),
      stat('错词', wrong),
      stat('已掌握', mastered)
    ]);
    screen.appendChild(stats);
    // "Mastered" counts a word as learned only after four correct reviews spanning
    // 45+ days. Nobody can guess that from a 0, so the number on its own reads as
    // broken. One line explains it at the moment it matters.
    if (mastered === 0 && (dueCount + notSeen) > 0) {
      screen.appendChild(el('div', { class: 'tiny muted', style: 'margin:-14px 0 16px', text:
        '已掌握 = 连续答对 4 次且间隔超过 45 天，是学完的标志，不是当天答对就算。' }));
    }
    var resume = resumeBanner();
    if (resume) screen.appendChild(resume);

    // No scope chips here any more. They were a hidden mode: six pills in one
    // horizontally-scrolling row, so the selected one could sit off-screen while
    // the page silently studied a 6-word subset. "All" is what a home screen's
    // start button should mean; filtering by bucket is a browsing job and lives
    // on the wordbook page.
    var settings = store.loadSettings();
    var groupSize = Number(settings.dailyGoal) || 15;
    var newPerDay = Number(settings.newPerDay);
    if (!isFinite(newPerDay)) newPerDay = 7;
    var preview = selector.selectLearnGroup(book, {
      scope: 'all', now: now, seed: now % 100000,
      groupSize: groupSize, newPerDay: newPerDay
    });
    var previewNew = preview.filter(function (c) { return c.isNew; }).length;
    var unseen = notSeen;
    var daysToFinish = newPerDay > 0 && unseen > 0 ? Math.ceil(unseen / newPerDay) : null;

    // Says what this round will actually contain, not a formula. "每组 15 张 /
    // 新词 7" described the settings while the card could hold 6 cards, which is
    // how it ended up contradicting itself on screen.
    var mix = preview.length
      ? (previewNew ? '本次 ' + preview.length + ' 张：新词 ' + previewNew +
          ' + 复习 ' + (preview.length - previewNew) : '本次 ' + preview.length + ' 张：全部是复习')
      : '当前没有可学的词';
    var info = el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: mix }),
      el('div', { class: 'muted small', style: 'margin-top:2px', text: daysToFinish == null
        ? (unseen === 0 ? '新词已全部学过，接下来是纯复习' : '每日新词设为 0，只复习不学新词')
        : '每日新词上限 ' + newPerDay + '，按当前节奏约 ' + daysToFinish + ' 天学完剩余 ' + unseen + ' 个新词' }),
      el('div', { class: 'btn-row', style: 'margin-top:16px' }, [
        el('button', {
          class: 'btn', text: preview.length ? '开始学习' : '没有可学的词',
          disabled: !preview.length ? '' : null,
          onclick: function () { startStudy(); }
        }),
        el('button', { class: 'btn ghost', text: '导入 / 追加', onclick: function () { navigate('import'); } })
      ]),
      el('div', { class: 'chips', style: 'margin-top:10px' }, [
        el('button', { class: 'chip', text: '节奏设置', onclick: function () { goTab('settings'); } })
      ])
    ]);
    screen.appendChild(info);

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn soft', text: '短语视图', onclick: function () { navigate('phrases'); } }),
      el('button', { class: 'btn ghost', text: '词本', onclick: function () { goTab('book'); } })
    ]));

    if (wrong) {
      screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px' }, [
        el('div', { style: 'font-weight:650', text: '错词本 · ' + wrong + ' 词' }),
        el('div', { class: 'muted small', style: 'margin-top:2px',
          text: '拼写易错与词义混淆分类展示，可在词本页按「错词」筛选。' }),
        el('button', { class: 'btn ghost sm', style: 'margin-top:10px', text: '查看错词', onclick: function () {
          state.screenData.bookFilter = 'wrong';
          state.bookShown = 0;
          goTab('book');
        } })
      ]));
    }
  }

  function stat(label, n, sub) {
    return el('div', { class: 'stat' }, [
      el('div', { class: 'n', text: String(n) }),
      el('div', { class: 'l', text: label + (sub ? ' · ' + sub : '') })
    ]);
  }

  /**
   * Long lists are capped for render performance. The cap is always surfaced
   * above the list so a 5000-word book can never look like it lost 4700 words.
   */
  function capNotice(shown, total, label) {
    if (shown >= total) return null;
    return el('div', {
      class: 'capnotice',
      text: '仅显示前 ' + shown + (label ? '，共 ' + total + ' ' + label : '') +
        '。当前版本未做虚拟滚动，请用搜索缩小范围。'
    });
  }

  /**
   * App mark: a small owl's head, matching the launcher icon.
   *
   * The product's name is MociCi but the UI only ever said 默词, so nothing told
   * the user what the app is called. This puts the mark (and, in settings, the
   * Latin name) back where it belongs. Drawn as inline SVG so it stays crisp and
   * inherits no external colour.
   */
  function appMark(size) {
    var s = size || 22;
    var span = el('span', { class: 'brandmark' });
    span.innerHTML =
      '<svg viewBox="0 0 32 32" width="' + s + '" height="' + s + '" aria-hidden="true">' +
        '<path d="M5.5 9.2 L8.2 3.4 L12.6 7.4 Z" fill="#F25C4A"/>' +
        '<path d="M26.5 9.2 L23.8 3.4 L19.4 7.4 Z" fill="#F25C4A"/>' +
        '<ellipse cx="16" cy="17" rx="10.4" ry="10.2" fill="#F25C4A"/>' +
        '<ellipse cx="16" cy="18.6" rx="8" ry="7.4" fill="#FFECD6"/>' +
        '<circle cx="12.4" cy="16.4" r="3.6" fill="#FFFFFF"/>' +
        '<circle cx="19.6" cy="16.4" r="3.6" fill="#FFFFFF"/>' +
        '<circle cx="12.7" cy="16.8" r="2.3" fill="#3A2622"/>' +
        '<circle cx="19.9" cy="16.8" r="2.3" fill="#3A2622"/>' +
        '<circle cx="13.7" cy="15.7" r="0.85" fill="#FFFFFF"/>' +
        '<circle cx="20.9" cy="15.7" r="0.85" fill="#FFFFFF"/>' +
        '<path d="M14.7 19.6 L17.3 19.6 L16 22.4 Z" fill="#FFB020"/>' +
      '</svg>';
    return span;
  }

  function topbar(title, sub, withMark) {
    return el('header', { class: 'topbar' }, [
      withMark ? appMark(24) : null,
      el('div', { class: 'grow' }, [
        el('h1', { text: title }),
        sub ? el('div', { class: 'sub', text: sub }) : null
      ])
    ]);
  }

  /** The effective template: the user's saved copy if any, else the built-in one. */
  function effectiveTemplate() {
    var s = store.loadSettings();
    var custom = s.customTemplate;
    return (typeof custom === 'string' && custom.trim()) ? custom : appmeta.TEMPLATE;
  }

  function showTemplate() {
    var current = effectiveTemplate();
    var isCustom = current !== appmeta.TEMPLATE;
    var ta = el('textarea', {
      class: 'input', style: 'min-height:240px;font-family:ui-monospace,monospace;font-size:12.5px',
      spellcheck: 'false', value: current
    });
    var box = el('div', {}, [
      el('p', { class: 'muted small', text: '复制后粘到任意 AI 对话框，最后一行换成你要的内容。这个模板可以直接改，改完点「保存为我的模板」。' }),
      ta,
      isCustom ? el('div', { class: 'tiny', style: 'color:var(--brand);margin-top:6px', text: '当前使用的是你保存的自定义模板' }) : null
    ]);
    openSheet('AI 生成词表提示词', box, [
      el('button', { class: 'btn ghost', text: '恢复默认', onclick: function () {
        saveSettings({ customTemplate: '' });
        closeSheet();
        toast('已恢复默认模板');
        showTemplate();
      } }),
      el('button', { class: 'btn ghost', text: '保存为我的模板', onclick: function () {
        var v = ta.value;
        if (!v.trim()) { toast('模板不能为空'); return; }
        saveSettings({ customTemplate: v === appmeta.TEMPLATE ? '' : v });
        closeSheet();
        toast(v === appmeta.TEMPLATE ? '与默认一致，已清除自定义' : '已保存');
      } }),
      el('button', { class: 'btn', text: '复制提示词', onclick: function () {
        copy(ta.value);
        // Close the loop: after copying, the next step is pasting the AI's
        // reply, so take the user straight to the import box instead of
        // leaving them to find it.
        closeSheet();
        toast('已复制，可以发给 AI 了');
        navigate('import');
      } })
    ]);
  }

  /* ---------------------------------------------------------------- import */

  function screenImport() {
    var screen = el('div', { class: 'screen narrow' });
    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '取消', onclick: function () { navigate(null); } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '导入词本' }),
      el('button', { class: 'btn ghost sm', text: '模板', onclick: showTemplate })
    ]));
    var ta = el('textarea', {
      class: 'input', id: 'import-text', spellcheck: 'false', autocapitalize: 'off',
      placeholder: '把 AI 输出整段粘在这里…\n\nabandon /əˈbændən/ v. 放弃；抛弃\n  - abandon oneself to 沉溺于\n\n也支持 CSV / TSV / JSON。'
    });
    screen.appendChild(ta);
    screen.appendChild(el('div', { class: 'muted tiny', style: 'margin-top:8px', text: '提示：让 AI 把词表放在代码块里输出，直接复制粘贴即可。只解析第一个代码块。' }));
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn', text: '导入', onclick: function () { doParseImport(ta.value); } }),
      el('button', { class: 'btn ghost', text: '从文件导入', onclick: pickImportFile }),
      el('button', { class: 'btn ghost', text: '清空', onclick: function () { ta.value = ''; ta.focus(); } })
    ]));
    var overwrite = el('input', { type: 'checkbox', checked: state.pendingOverwrite ? 'checked' : null });
    overwrite.addEventListener('change', function () {
      state.pendingOverwrite = overwrite.checked;
    });
    screen.appendChild(el('label', { class: 'checkline', style: 'margin-top:12px' }, [
      overwrite,
      el('div', { class: 'body' }, [
        el('div', { class: 'small', text: '覆盖导入（用这份词表整体替换）' }),
        el('div', { class: 'tiny muted', text: '同词保留学习进度；不在新词表里的词会被丢弃（导入前自动备份）。' })
      ])
    ]));
    return screen;
  }

  function pickImportFile() {
    if (!native || !bridge) { toast('浏览器调试请直接粘贴文本'); return; }
    bridge.pickFile().then(function (r) {
      if (!r || !r.ok) { if (r && r.error !== 'cancelled') toast(r.error || '读取失败'); return; }
      var text = r.base64 && !r.text ? '' : (r.text || '');
      if (!text && r.base64) { toast('不支持二进制文件，请另存为 CSV/TSV'); return; }
      var ta = $('#import-text');
      if (ta) ta.value = text;
      doParseImport(text, r.name);
    });
  }

  function doParseImport(text, filename) {
    if (!text || !String(text).trim()) { toast('请先粘贴词表'); return; }
    var parsed = parser.parse(text, { filename: filename });
    if (!parsed.ok) { showError(parsed.error); return; }
    var plan = merger.buildPlan(store.loadBook(), parsed, { now: Date.now(), srcStem: filename });
    state.import = {
      parsed: parsed, plan: plan, text: text, filename: filename || '',
      choices: {}, overrides: {}, mode: 'auto',
      overwrite: !!state.pendingOverwrite,
      mergedNote: parsed.counts.duplicates
    };
    navigate('import-summary');
  }

  function screenImportSummary() {
    var imp = state.import;
    var screen = el('div', { class: 'screen narrow' });
    var plan = imp.plan;
    var c = plan.counts;
    var skipCount = c.unparsed;
    var totalLines = Math.max(1, imp.parsed.counts.lines);
    var heavySkip = skipCount / totalLines > 0.2;

    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '返回', onclick: function () { navigate('import'); } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '本次导入' })
    ]));

    var summary = el('div', { class: 'card pad' }, [
      el('div', { class: 'kv' }, [
        el('span', { class: 'k', text: '✅ 可导入' }),
        el('span', { class: 'v', text: c.addable + ' 个词（新增 ' + c.added + ' / 更新 ' + c.updated + ' / 无变化 ' + c.unchanged + '）' }),
        el('span', { class: 'k', text: '⏭️ 跳过' }),
        el('span', { class: 'v', text: skipCount + ' 行（无法解析）' })
      ])
    ]);
    if (heavySkip) {
      summary.style.borderColor = 'var(--warn)';
      summary.style.background = 'var(--warn-soft)';
      summary.appendChild(el('div', { class: 'small', style: 'color:var(--warn);margin-top:10px;font-weight:600', text: '格式可能有问题，建议复制提示词重新生成。' }));
    }
    if (imp.parsed.extraBlocks) {
      summary.appendChild(el('div', { class: 'tiny muted', style: 'margin-top:8px', text: '只解析第一个代码块，已忽略其余 ' + imp.parsed.extraBlocks + ' 个代码块。' }));
    } else if (imp.parsed.fallbackUsed) {
      summary.appendChild(el('div', { class: 'tiny muted', style: 'margin-top:8px', text: '代码块内没有词条，已回退解析代码块外内容。' }));
    } else if (imp.parsed.outsideIgnored) {
      summary.appendChild(el('div', { class: 'tiny muted', style: 'margin-top:8px', text: '已忽略代码块外的说明文字。' }));
    }
    screen.appendChild(summary);

    if (!c.addable) {
      screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px' }, [
        el('div', { style: 'font-weight:650', text: '未识别到可导入词条' }),
        el('div', { class: 'muted small', text: '请检查格式，或复制提示词让 AI 重新生成。' })
      ]));
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
        el('button', { class: 'btn ghost', text: '返回修改', onclick: function () { navigate('import'); } }),
        el('button', { class: 'btn soft', text: '查看提示词', onclick: showTemplate })
      ]));
      appendDetailFold(screen, imp, heavySkip);
      return screen;
    }

    if (imp.overwrite) {
      screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px;background:var(--danger-soft)' }, [
        el('div', { class: 'small', style: 'color:var(--danger);font-weight:650', text: '覆盖导入模式' }),
        el('div', { class: 'tiny', style: 'color:var(--danger)', text: '将整体替换现有词本。点确认后会先让你核对将丢失的词数。' })
      ]));
    }

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', {
        class: 'btn', text: imp.overwrite ? '确认覆盖导入' : confirmLabel(c),
        onclick: function () { confirmImport(); }
      }),
      el('button', { class: 'btn ghost', text: '取消', onclick: function () { state.import = null; navigate(null); } })
    ]));

    appendDetailFold(screen, imp, heavySkip);
    return screen;
  }

  function confirmLabel(c) {
    var base = '确认导入 ' + c.addable + ' 词';
    if (c.unparsed > 0) base += '，跳过 ' + c.unparsed + ' 行';
    return base;
  }

  function appendDetailFold(screen, imp, forceOpen) {
    var plan = imp.plan;
    var c = plan.counts;
    var parts = [];
    if (c.unparsed) parts.push(c.unparsed + ' 行跳过');
    if (c.trimmed) parts.push(c.trimmed + ' 个词义项已截断');
    if (plan.deform && plan.deform.length) parts.push(plan.deform.length + ' 个疑似变形');
    if (c.duplicates) parts.push(c.duplicates + ' 个重复已合并');
    if (c.noMeaning) parts.push(c.noMeaning + ' 个无释义');
    if (imp.parsed.extraBlocks) parts.push('已忽略 ' + imp.parsed.extraBlocks + ' 个代码块');
    if (imp.parsed.outsideIgnored) parts.push('已忽略代码块外内容');
    if (imp.parsed.fallbackUsed) parts.push('已回退解析代码块外内容');
    var details = el('details', { class: 'fold', open: forceOpen ? true : null }, [
      el('summary', { text: '查看详情（' + (parts.join(' / ') || '无异常') + '）' }),
      el('div', { style: 'margin-top:10px' }, detailSections(imp))
    ]);
    // Low-confidence column inference means the preview may be wrong; open the
    // mapping panel instead of letting the user confirm a bad guess.
    if (imp.parsed.mode === 'table' && (imp.parsed.mappingConfidence || 0) < 0.8) {
      details.setAttribute('open', '');
      details.appendChild(el('div', { class: 'tiny', style: 'color:var(--warn);margin-top:6px', text: '列识别把握不大，请在下方调整列映射后再确认。' }));
    }
    screen.appendChild(details);
  }

  function detailSections(imp) {
    var out = [];
    var plan = imp.plan;
    var parsed = imp.parsed;

    if (parsed.outsideIgnored) {
      out.push(el('div', { class: 'small muted', style: 'margin-bottom:8px', text: '已忽略代码块外的内容（只解析第一个代码块）。' }));
    }
    if (parsed.extraBlocks) {
      out.push(el('div', { class: 'small muted', style: 'margin-bottom:8px', text: '已忽略其余 ' + parsed.extraBlocks + ' 个代码块。' }));
    }
    if (parsed.fallbackUsed) {
      out.push(el('div', { class: 'small muted', style: 'margin-bottom:8px', text: '代码块内没有词条，已回退解析代码块外内容。' }));
    }
    if (plan.counts.duplicates) {
      out.push(el('div', { class: 'small muted', style: 'margin-bottom:8px', text: '已自动合并 ' + plan.counts.duplicates + ' 个同批重复词。' }));
    }

    if (plan.counts.unparsed) {
      var skipBox = el('div', { style: 'margin:10px 0' });
      skipBox.appendChild(el('div', { class: 'split' }, [
        el('div', { class: 'grow', style: 'font-weight:650', text: '无法解析 ' + plan.counts.unparsed + ' 行' }),
        el('button', { class: 'btn ghost sm', text: '复制全部', onclick: function () {
          copy(plan.unparsed.map(function (u) { return u.raw; }).join('\n'));
        } })
      ]));
      plan.unparsed.slice(0, 200).forEach(function (u) {
        skipBox.appendChild(el('div', { class: 'checkline' }, [
          el('div', { class: 'body' }, [
            el('div', { class: 'small', text: u.raw }),
            el('div', { class: 'tiny muted', text: '第 ' + (u.line + 1) + ' 行 · ' + reasonText(u.reason) })
          ]),
          el('button', { class: 'btn ghost sm', text: '复制', onclick: function () { copy(u.raw); } })
        ]));
      });
      if (plan.unparsed.length > 200) {
        skipBox.appendChild(el('div', { class: 'tiny muted', text: '只显示前 200 行，可用「复制全部」拿走去重生成。' }));
      }
      out.push(skipBox);
    }

    if (plan.trimmed && plan.trimmed.length) {
      var tbox = el('div', { style: 'margin:10px 0' });
      tbox.appendChild(el('div', { style: 'font-weight:650', text: '义项已截断 ' + plan.trimmed.length + ' 个（首次为准，每词性保留 2 个、总计 4 个）' }));
      plan.trimmed.forEach(function (t) {
        tbox.appendChild(el('div', { class: 'checkline' }, [
          el('div', { class: 'body' }, [
            el('div', { class: 'small', style: 'font-weight:600', text: t.en }),
            el('div', { class: 'tiny muted', text: '保留：' + t.kept }),
            el('div', { class: 'tiny', style: 'color:var(--warn)', text: '已截断：' + t.dropped.map(function (d) { return d.text; }).join('、') })
          ]),
          el('button', { class: 'btn ghost sm', text: '复制', onclick: function () {
            copy(t.en + ': 已截断「' + t.dropped.map(function (d) { return d.text; }).join('」「') + '」');
          } })
        ]));
      });
      tbox.appendChild(el('button', { class: 'btn ghost sm', text: '复制全部截断记录', onclick: function () {
        copy(plan.trimmed.map(function (t) {
          return t.en + ': 已截断「' + t.dropped.map(function (d) { return d.text; }).join('」「') + '」';
        }).join('\n'));
      } }));
      out.push(tbox);
    }

    if (plan.deform && plan.deform.length) {
      var dbox = el('div', { style: 'margin:10px 0' });
      dbox.appendChild(el('div', { style: 'font-weight:650', text: '疑似变形 ' + plan.deform.length + ' 个（不自动合并）' }));
      plan.deform.forEach(function (d) {
        dbox.appendChild(el('div', { class: 'checkline' }, [
          el('div', { class: 'body' }, [
            el('div', { class: 'small', text: d.from + ' → ' + d.to }),
            el('div', { class: 'tiny muted', text: d.note || '后缀启发式提示，仅供参考' })
          ]),
          el('button', { class: 'btn ghost sm', text: '合并', onclick: function () { mergeDeform(d.from, d.to); } })
        ]));
      });
      out.push(dbox);
    }

    if (plan.counts.noMeaning) {
      var nm = el('div', { style: 'margin:10px 0;background:var(--warn-soft);border-radius:10px;padding:10px' }, [
        // These words are skipped by the dictation queue entirely (see
        // buildDictation), so saying "no Chinese prompt" described a screen the
        // user would never see. They still work fine on the study cards.
        el('div', { class: 'small', style: 'color:var(--warn);font-weight:650', text: '以下 ' + plan.counts.noMeaning + ' 个词无释义，不会进入听写' }),
        el('div', { class: 'tiny', style: 'color:var(--warn);margin-top:4px', text: plan.noMeaning.slice(0, 40).map(function (n) { return n.en; }).join('、') }),
        el('div', { class: 'tiny', style: 'color:var(--warn);margin-top:2px', text: '仍可正常学习；补上释义后它们会自动加入听写。' })
      ]);
      out.push(nm);
    }

    // Collocations without a Chinese gloss cannot become dictation questions, so
    // they are dropped from the queue. The parser has always recorded this as a
    // warning; the UI never showed it, leaving the user to wonder why some
    // phrases never came up.
    var noZhPhrases = 0;
    try {
      var warns = (imp && imp.parsed && imp.parsed.warnings) || [];
      warns.forEach(function (w) { if (w && w.code === 'phrase-no-zh') noZhPhrases++; });
    } catch (e) { noZhPhrases = 0; }
    if (noZhPhrases > 0) {
      out.push(el('div', { style: 'margin:10px 0;background:var(--warn-soft);border-radius:10px;padding:10px' }, [
        el('div', { class: 'small', style: 'color:var(--warn);font-weight:650', text: noZhPhrases + ' 条搭配缺中文，已忽略' }),
        el('div', { class: 'tiny', style: 'color:var(--warn);margin-top:4px', text: '搭配的中文是听写提示，没有中文就无法出题。补上中文后重新导入即可。' })
      ]));
    }

    if (imp.parsed.mode === 'table') {
      out.push(mappingBlock(imp));
    }

    out.push(el('div', { class: 'tiny muted', style: 'margin-top:8px', text: '解析模式：' + modeText(imp.parsed.mode) + ' · 用时 ' + imp.parsed.elapsedMs + 'ms · 批次 ' + plan.src }));

    var modeRow = el('div', { class: 'chips', style: 'margin-top:8px' });
    [['auto', '自动'], ['dict', '词典式'], ['table', '表格'], ['json', 'JSON']].forEach(function (m) {
      modeRow.appendChild(el('button', {
        class: 'chip' + ((imp.mode || 'auto') === m[0] ? ' on' : ''),
        text: m[1],
        onclick: function () {
          imp.mode = m[0];
          imp.parsed = parser.parse(imp.text, { mode: m[0], filename: imp.filename, mapping: imp.overrides.mapping });
          var srcStem = imp.filename;
          imp.plan = merger.buildPlan(store.loadBook(), imp.parsed, { now: Date.now(), srcStem: srcStem });
          imp.choices = {};
          render();
        }
      }));
    });
    out.push(modeRow);
    return out;
  }

  function mappingBlock(imp) {
    var wrap = el('div', { style: 'margin:10px 0' });
    var map = imp.overrides.mapping || imp.parsed.mapping;
    var rows = imp.parsed.tableRows || [];
    wrap.appendChild(el('div', { style: 'font-weight:650', text: '列映射（置信度 ' + Math.round((imp.parsed.mappingConfidence || 0) * 100) + '%）' }));
    var cols = ['word', 'phonetic', 'zh', 'pos', 'collo', 'tags'];
    var labels = { word: '单词', phonetic: '音标', zh: '释义', pos: '词性', collo: '搭配', tags: '标签' };
    var preview = el('div', { class: 'small mono muted', style: 'margin:6px 0;overflow:hidden' });
    if (rows.length) {
      preview.textContent = rows.slice(0, 2).map(function (r) { return r.cells.join(' | '); }).join('\n');
    }
    wrap.appendChild(preview);
    var grid = el('div', { class: 'chips' });
    cols.forEach(function (col) {
      var value = map[col];
      var btn = el('button', { class: 'chip' + (value >= 0 ? ' on' : ''), text: labels[col] + '：' + (value >= 0 ? '第 ' + (value + 1) + ' 列' : '未映射') });
      btn.addEventListener('click', function () {
        var next = (value + 2) % (Math.max(1, imp.parsed.mapping ? imp.parsed.mapping.width : 6) + 1) - 1;
        var nm = Object.assign({}, map);
        nm[col] = next;
        imp.overrides.mapping = nm;
        imp.parsed = parser.parse(imp.text, { mode: 'table', mapping: nm, filename: imp.filename });
        imp.plan = merger.buildPlan(store.loadBook(), imp.parsed, { now: Date.now() });
        imp.choices = {};
        render();
      });
      grid.appendChild(btn);
    });
    wrap.appendChild(grid);
    wrap.appendChild(el('div', { class: 'tiny muted', text: '点列名循环切换列号；单词列必须有值。' }));
    return wrap;
  }

  function reasonText(code) {
    var map = {
      'no-english': '没有英文',
      'bad-word': '单词格式不合法',
      'phrase-without-parent': '短语没有归属词',
      'empty-word': '单词为空',
      'not-object': 'JSON 不是对象',
      'json-invalid': 'JSON 无法解析',
      'no-table': '不是有效表格'
    };
    return map[code] || code;
  }

  function modeText(mode) {
    return { dict: '词典式', table: '表格', json: 'JSON' }[mode] || mode;
  }

  function mergeDeform(from, to) {
    var book = store.loadBook();
    var srcKey = util.wordKey(from);
    var dstKey = util.wordKey(to);
    var src = book.words[srcKey];
    var dst = book.words[dstKey];
    if (!src || !dst) { toast('合并失败：词条不存在'); return; }
    var srcHasProgress = src.progress && src.progress.seen;
    var dstHasProgress = dst.progress && dst.progress.seen;
    var apply = function () {
      (src.collo || []).forEach(function (c) { util.uniqPush(dst.collo, c); });
      (src.tags || []).forEach(function (t) { util.uniqPush(dst.tags, t); });
      if (!dst.phonetic && src.phonetic) dst.phonetic = src.phonetic;
      store.deleteWord(from, Date.now());
      store.saveBook(book);
      toast('已合并 ' + from + ' → ' + to);
      state.import.plan.deform = state.import.plan.deform.filter(function (d) { return d.from !== from; });
      render();
    };
    if (srcHasProgress && dstHasProgress) {
      openSheet('两条都有学习进度', el('div', {}, [
        el('p', { class: 'small', text: '「' + from + '」和「' + to + '」都有学习进度。合并会保留「' + to + '」的进度，并删除「' + from + '」（可在最近删除里找回）。' })
      ]), [
        el('button', { class: 'btn ghost', text: '取消', onclick: closeSheet }),
        el('button', { class: 'btn danger', text: '仍然合并', onclick: function () { closeSheet(); apply(); } })
      ]);
      return;
    }
    apply();
  }

  function confirmImport() {
    var imp = state.import;
    if (imp.overwrite) {
      var existing = Object.keys(store.loadBook().words).length;
      var incoming = {};
      (imp.parsed.entries || []).forEach(function (e) {
        if (util.validWord(e.en)) incoming[util.wordKey(e.en)] = true;
      });
      var dropped = 0;
      Object.keys(store.loadBook().words).forEach(function (k) {
        if (!incoming[k]) dropped++;
      });
      openSheet('覆盖导入确认', el('div', {}, [
        el('p', { class: 'small', text: '将用本次词表整体替换现有 ' + existing + ' 个词。' }),
        el('p', { class: 'small', text: '同词的学习进度、创建时间和已有标签会保留。' }),
        dropped
          ? el('p', { class: 'small', style: 'color:var(--danger);font-weight:600', text: '将丢失 ' + dropped + ' 个不在新词表中的词及其学习进度。' })
          : el('p', { class: 'small muted', text: '没有词会丢失。' }),
        el('p', { class: 'tiny muted', text: '执行前会自动备份，可在数据面板恢复。' })
      ]), [
        el('button', { class: 'btn ghost', text: '取消', onclick: closeSheet }),
        el('button', { class: 'btn danger', text: '覆盖导入', onclick: function () {
          closeSheet();
          var res = store.commitReplace(imp.parsed, {
            now: Date.now(), mode: imp.parsed.mode, source: imp.filename ? 'file' : 'paste'
          });
          if (!res.ok) { showError(res.error || '覆盖导入失败'); return; }
          state.lastImport = {
            added: Object.keys(res.book.words || {}).length,
            updated: 0,
            skipped: (imp.parsed.unparsed || []).length,
            replaced: true,
            dropped: res.dropped
          };
          state.import = null;
          navigate('import-done');
        } })
      ]);
      return;
    }
    var plan = imp.plan;
    var res = store.commitPlan(plan, imp.choices, {
      now: Date.now(), mode: imp.parsed.mode, source: imp.filename ? 'file' : 'paste'
    });
    if (!res.ok) { showError(res.error || '导入失败'); return; }
    state.lastImport = {
      added: plan.counts.added,
      updated: plan.counts.updated,
      skipped: plan.counts.unparsed
    };
    state.import = null;
    navigate('import-done');
  }

  function screenImportDetail() {
    var imp = state.import;
    var screen = el('div', { class: 'screen narrow' });
    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '返回', onclick: function () { navigate('import-summary'); } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '导入详情' })
    ]));
    detailSections(imp).forEach(function (n) { screen.appendChild(n); });
    return screen;
  }

  /**
   * After an import, fetch audio for the words the user will meet first.
   *
   * Downloading a whole wordbook up front would spend data and disk on words that
   * may not be studied for weeks, and imported books can be thousands of entries.
   * The next study group is what actually gets heard in the next few minutes, so
   * warming exactly that makes the first session fully human-voiced at a bounded
   * cost. Everything else fills in as it is reached (see prefetchStudyCards).
   */
  function prefetchFirstStudyGroup() {
    if (!wantsHumanAudio()) return;
    try {
      var settings = store.loadSettings();
      var groupSize = Number(settings.dailyGoal) || 15;
      var newPerDay = Number(settings.newPerDay);
      if (!isFinite(newPerDay)) newPerDay = 7;
      var cards = selector.selectLearnGroup(store.loadBook(), {
        scope: 'all', now: Date.now(), seed: Date.now() % 100000,
        groupSize: groupSize, newPerDay: newPerDay
      });
      if (!cards.length) return;
      // Same text set the study screen will play, including collocations.
      prefetchStudyCards(cards, 0, 6);
    } catch (e) { /* warming is best-effort; never block an import */ }
  }

  /** Shows how much disk the recorded audio uses, with a clear-out action. */
  function audioStorageRow() {
    if (!native) {
      return el('div', { class: 'tiny muted', style: 'margin-top:8px', text: '浏览器调试不缓存音频' });
    }
    var info = {};
    try { info = nativeParse(root.MociNative.audioStats(), {}) || {}; } catch (e) { info = {}; }
    var used = util.formatBytes(info.bytes || 0);
    var budget = util.formatBytes(info.budgetBytes || 0);
    return el('div', { style: 'margin-top:10px' }, [
      el('div', { class: 'tiny muted', text: '已缓存发音：' + used + ' / 上限 ' + budget }),
      el('div', { class: 'tiny muted', text:
        '缓存的发音保存在 App 私有目录，卸载才会清除；超过上限时自动删除最久未听的录音。' }),
      el('button', { class: 'btn ghost sm', style: 'margin-top:6px', text: '清除已缓存发音', onclick: function () {
        try { root.MociNative.audioClear(); } catch (e) { }
        toast('已清除发音缓存');
        render();
      } })
    ]);
  }

  function screenImportDone() {
    var r = state.lastImport || { added: 0, updated: 0, skipped: 0 };
    var screen = el('div', { class: 'screen narrow' });
    screen.appendChild(el('div', { class: 'card pad empty' }, [
      el('div', { class: 'big', text: '✅' }),
      el('h2', { text: '导入完成' }),
      el('p', { class: 'muted small', text: '新增 ' + r.added + '，更新 ' + r.updated + '，跳过 ' + r.skipped + ' 行' }),
      el('p', { class: 'tiny muted', text: '正在为接下来要学的词准备发音，其余的词会在学到时自动补齐。' }),
      el('div', { class: 'btn-row', style: 'margin-top:16px' }, [
        el('button', { class: 'btn', text: '去学习', onclick: function () { goTab('home'); startStudy(); } }),
        el('button', { class: 'btn ghost', text: '回词本', onclick: function () { goTab('book'); } })
      ])
    ]));
    // Warm the group the user is about to study, after the screen is painted so
    // the import never appears to hang.
    setTimeout(prefetchFirstStudyGroup, 400);
    return screen;
  }

  /* ----------------------------------------------------------- study/dictate */

  /**
   * Persists the in-flight round so killing the app does not lose progress.
   *
   * Card objects are reduced to their keys: the wordbook is the single source of
   * truth, so a resumed round must read current meanings rather than a frozen
   * snapshot taken when the round started.
   */
  function persistSession() {
    var s = state.session;
    if (!s) return;
    // Only meaningful for rounds that were actually started.
    if (!s.cards || !s.cards.length) return;
    try {
      store.saveSession({
        kind: s.mode === 'pick' || s.mode === 'type' || s.mode === 'hand' ? 'dictate' : 'study',
        // `scope` is still written for older builds reading the file, but nothing
        // reads it back any more: rounds are always built from the whole book.
        scope: 'all',
        cards: s.cards.map(function (c) { return c.key; }),
        index: s.index,
        flipped: s.flipped,
        questions: (s.questions || []).map(function (q) {
          return { type: q.type, key: q.key, owner: q.owner, ownerKey: q.ownerKey,
                   prompt: q.prompt, answer: q.answer, rawPhrase: q.rawPhrase,
                   noMeaning: q.noMeaning };
        }),
        qIndex: s.qIndex,
        answers: s.answers || [],
        retryPass: s.retryPass,
        retryQuestions: s.retryQuestions,
        retryIndex: s.retryIndex,
        retryAnswers: s.retryAnswers,
        firstPass: s.firstPass
      });
    } catch (e) { /* resuming is a convenience; never break the round over it */ }
  }

  /**
   * Offers to continue a round that was interrupted (app killed, phone rebooted).
   *
   * Shown only when a saved round exists and is still fresh. The ring is rebuilt
   * from the saved word keys against the CURRENT wordbook, so a word edited or
   * deleted meanwhile cannot resurrect stale data.
   */
  function resumeBanner() {
    var saved;
    try { saved = store.loadSession(); } catch (e) { return null; }
    if (!saved) return null;

    var book = store.loadBook();
    var words = (book && book.words) || {};
    var cards = (saved.cards || []).map(function (k) {
      var w = words[k];
      if (!w) return null;
      return {
        key: k,
        en: w.en,
        phonetic: w.phonetic || '',
        pos: w.pos || '',
        zh: w.zh || '',
        collo: (w.collo || []).slice(),
        isNew: sm2.isNew(w.progress),
        isReview: !sm2.isNew(w.progress)
      };
    }).filter(Boolean);
    if (!cards.length) { store.clearSession(); return null; }

    var isDictate = saved.kind === 'dictate';
    var done = isDictate ? (saved.qIndex || 0) : (saved.index || 0);
    var total = isDictate ? ((saved.questions || []).length || cards.length) : cards.length;
    var label = isDictate ? '听写' : '学习';

    return el('div', { class: 'card pad', style: 'margin-bottom:10px' }, [
      el('div', { style: 'font-weight:650', text: '上次的' + label + '还没做完' }),
      el('div', { class: 'tiny muted', style: 'margin-top:2px', text:
        '进行到第 ' + Math.min(done + 1, total) + ' / ' + total + ' 题' }),
      el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
        el('button', { class: 'btn sm', text: '继续', onclick: function () { resumeSession(saved, cards); } }),
        el('button', { class: 'btn ghost sm', text: '放弃', onclick: function () {
          store.clearSession();
          render();
        } })
      ])
    ]);
  }

  /** Restores a saved round and jumps straight back into it. */
  function resumeSession(saved, cards) {
    // A saved round is restored as-is: its card keys were chosen when it was
    // started, so there is no scope to re-apply. Older saves carry a `scope`
    // field; it is deliberately ignored rather than reinstated as hidden state.
    if (saved.kind === 'dictate') {
      state.session = {
        cards: cards,
        index: 0,
        flipped: false,
        mode: 'type',
        questions: saved.questions || [],
        qIndex: saved.qIndex || 0,
        answers: saved.answers || [],
        retryPass: !!saved.retryPass,
        retryQuestions: saved.retryQuestions || null,
        retryIndex: saved.retryIndex || 0,
        retryAnswers: saved.retryAnswers || [],
        firstPass: saved.firstPass || null,
        finished: false
      };
      state.dictationSpoken = null; // let the restored question speak once
      navigate('dictate');
      return;
    }
    state.session = {
      cards: cards,
      index: Math.min(saved.index || 0, cards.length - 1),
      flipped: !!saved.flipped,
      mode: null,
      questions: null,
      qIndex: 0,
      answers: [],
      finished: false
    };
    navigate('study');
    ensureTtsReady();
    prefetchStudyCards(cards, state.session.index);
  }

  function startStudy() {
    var book = store.loadBook();
    var settings = store.loadSettings();
    var groupSize = Number(settings.dailyGoal) || 15;
    var newPerDay = Number(settings.newPerDay);
    if (!isFinite(newPerDay)) newPerDay = 7;
    // Always the whole book: the scheduler decides what is due, what is new and
    // what to consolidate. There is no user-visible scope any more, so nothing
    // can silently narrow a round to a handful of words.
    var cards = selector.selectLearnGroup(book, {
      scope: 'all', now: Date.now(), seed: Date.now() % 100000,
      groupSize: groupSize, newPerDay: newPerDay
    });
    if (!cards.length) { toast('当前没有可学的词'); return; }
    state.session = {
      cards: cards,
      index: 0,
      flipped: false,
      mode: null,
      questions: null,
      qIndex: 0,
      answers: [],
      finished: false
    };
    state.ttsIssueNotified = false;
    // Save immediately: a round that opens and is then killed must still be
    // resumable from card 1.
    persistSession();
    navigate('study');
    ensureTtsReady();
    // Warm the first words before they are asked for. The study card had NO
    // prefetch at all, so every tap waited for a full synthesis (≈2s on the
    // device). Prefetching the current and next card makes the first tap and
    // every "next" a cache hit.
    prefetchStudyCards(cards, 0);
    if (state.autoSpeak) setTimeout(function () { speak(cards[0].en); }, 240);
  }

  /**
   * Renders meanings as one line per part of speech:
   *
   *   v.  有益于
   *   n.  益处
   *
   * The stored `zh` string keeps inline markers ("有益于 n. 益处"), so printing
   * it directly next to a separate `pos` line made the marker of the SECOND
   * sense appear on the FIRST sense's line. Parsing through the meaning module
   * keeps every sense with its own marker, and a sense whose POS matches the
   * entry line simply inherits it instead of repeating.
   */
  function appendMeaningBlock(container, pos, zh) {
    var entryPos = String(pos == null ? '' : pos).trim();
    var groups = [];
    try {
      // Passing the entry-line POS as the base lets the parser strip a leading
      // marker that merely repeats it ("v." + "v. 有益于" must not render twice)
      // while keeping every genuinely different sense marker intact.
      groups = meaning.parseSegments(zh, entryPos) || [];
    } catch (e) {
      groups = [];
    }
    groups = groups.filter(function (g) { return (g.items && g.items.length) || g.pos; });

    // One sense needs no alignment gutter; several do. See style.css for why a
    // reserved gutter on a single-sense card reads as a hole.
    var block = el('div', { class: 'zh-rows ' + (groups.length > 1 ? 'multi' : 'single') });
    if (!groups.length) {
      block.appendChild(el('div', { class: 'zh-row' }, [
        entryPos ? el('span', { class: 'zh-pos', text: entryPos }) : null,
        el('span', { class: 'zh-text', text: '（无释义，仅凭发音记忆）' })
      ]));
    } else {
      groups.forEach(function (g) {
        block.appendChild(el('div', { class: 'zh-row' }, [
          g.pos ? el('span', { class: 'zh-pos', text: g.pos }) : null,
          el('span', { class: 'zh-text', text: (g.items || []).join('；') })
        ]));
      });
    }
    container.appendChild(block);
  }

  /**
   * Touch gestures for the study card: swipe to change word, tap to flip.
   *
   * The buttons stay (a gesture nobody can see is not discoverable, and they are
   * the accessible path), but the card itself responds the way a phone user
   * expects to use it.
   *
   * Three rules make this safe rather than accidental:
   *
   *  1. A swipe must be mostly horizontal AND longer than the tap slop. A thumb
   *     scrolling the page or a slightly diagonal press on "翻面" must never walk
   *     to another word.
   *  2. Taps on buttons/inputs inside the card are excluded. The speaker sits in
   *     the middle of the card; flipping whenever the user wants to hear the word
   *     again would make both actions unusable.
   *  3. Horizontal panning is disabled on the card via CSS `touch-action`, so the
   *     WebView does not treat the drag as a page pan or an edge-back gesture.
   */
  var SWIPE_MIN_X = 46;      // px of horizontal travel to count as a swipe
  // A swipe must be within ~33° of horizontal. Looser than that and a diagonal
  // flick while reaching for the speaker starts turning pages.
  var SWIPE_MAX_TILT = 0.65; // |dy| may not exceed 0.65 × |dx|
  var TAP_MAX_MOVE = 9;      // px a touch may wander and still be a tap

  /** True when the touch started on something interactive inside the card. */
  function isInteractiveTarget(node) {
    var n = node;
    var guard = 0;
    while (n && guard++ < 12) {
      var tag = String(n.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' ||
          tag === 'SELECT' || tag === 'A') return true;
      // The floating dial is a div with role=button, not a <button>; tapping it
      // must not also count as a card tap and flip the meaning over.
      if (n.getAttribute && n.getAttribute('role') === 'button') return true;
      if (n.isContentEditable) return true;
      n = n.parentNode;
    }
    return false;
  }

  /**
   * Classifies one gesture. Pure function so the thresholds can be tested
   * without a DOM: returns 'next', 'prev', 'tap' or null.
   *
   * Anything that is not a swipe is treated as a tap as long as it did not turn
   * into a scroll. A finger is never perfectly still: requiring < 9px of travel
   * made a normal press with a 20px wobble do nothing at all, which reads as a
   * dead card. Only a drag that is clearly vertical (the page scrolling) or
   * clearly diagonal (an ambiguous flick) is dropped.
   */
  function classifyGesture(dx, dy, moved) {
    var ax = Math.abs(dx);
    var ay = Math.abs(dy);
    if (ax >= SWIPE_MIN_X && ax > ay * 1 / SWIPE_MAX_TILT) {
      // Swipe left (dx < 0) = forward, swipe right = back. This matches the
      // direction the card would physically travel.
      return dx < 0 ? 'next' : 'prev';
    }
    // A deliberate vertical drag is the user scrolling the card's meaning.
    if (ay > 24 && ay > ax) return null;
    // A slanted flick is ambiguous: do not turn the page, but do not swallow the
    // touch either — treat it as the tap the user most likely intended.
    return 'tap';
  }

  /**
   * Wires tap-to-flip and swipe-to-navigate onto a card element.
   *
   * `handlers` supplies the actions so the same wiring can drive the front and
   * the back of the card, which have different affordances.
   */
  /**
   * When the last real touch ended.
   *
   * Module-level, not per-card, for a specific reason: the tap handler re-renders
   * the screen, which throws the touched element away and builds a new one. The
   * browser's synthesised click then lands on the NEW element, whose closure has
   * its own (zero) timestamp — so it passed the guard and undid the flip. The
   * "tap does nothing" report was exactly this.
   */
  var lastTouchAt = 0;

  function bindCardGestures(hostEl, handlers, enabled) {
    var startX = 0, startY = 0, tracking = false, fromInteractive = false;

    // The switch exists for accidental touches and screen readers. When it is
    // off the host is inert again, and the action bar is the only way around.
    if (enabled === false) {
      hostEl.className = hostEl.className.replace(/\s*gesture-on/g, '');
      return;
    }
    hostEl.className += ' gesture-on';

    function onStart(e) {
      var t = (e.touches && e.touches[0]) || e;
      if (!t) return;
      startX = t.clientX; startY = t.clientY;
      tracking = true;
      fromInteractive = isInteractiveTarget(e.target);
    }

    function onMove(e) {
      if (!tracking) return;
      var t = (e.touches && e.touches[0]) || e;
      if (!t) return;
      if (Math.abs(t.clientY - startY) > 24 &&
          Math.abs(t.clientY - startY) > Math.abs(t.clientX - startX)) {
        tracking = false;
      }
    }

    function onEnd(e) {
      if (!tracking) return;
      tracking = false;
      lastTouchAt = Date.now();
      var t = (e.changedTouches && e.changedTouches[0]) || e;
      if (!t) return;
      var dx = t.clientX - startX;
      var dy = t.clientY - startY;
      var moved = Math.sqrt(dx * dx + dy * dy);
      var kind = classifyGesture(dx, dy, moved);
      if (kind === 'tap' && fromInteractive) return;
      if (kind === 'next' && handlers.onNext) handlers.onNext();
      else if (kind === 'prev' && handlers.onPrev) handlers.onPrev();
      else if (kind === 'tap' && handlers.onTap) handlers.onTap();
    }

    hostEl.addEventListener('touchstart', onStart, { passive: true });
    hostEl.addEventListener('touchmove', onMove, { passive: true });
    hostEl.addEventListener('touchend', onEnd);
    hostEl.addEventListener('touchcancel', function () { tracking = false; });
    // Mouse input and browser QA have no touch events, so a click stands in for
    // the tap. Any click within the window right after a real touch is the
    // synthesised one and must be ignored — checked against a shared timestamp,
    // because this handler belongs to the element that replaced the tapped one.
    hostEl.addEventListener('click', function (e) {
      if (Date.now() - lastTouchAt < 700) return;
      if (isInteractiveTarget(e.target)) return;
      if (handlers.onTap) handlers.onTap();
    });
  }

  function screenStudy() {
    var s = state.session;
    var screen = el('div', { class: 'screen narrow' });
    if (!s) { screen.appendChild(el('p', { class: 'muted', text: '没有学习会话' })); return screen; }
    // render() has already cleared the screen by the time this runs, so anything
    // that throws here leaves a blank page with no way back. An empty card list
    // or an out-of-range index is reachable in practice (words deleted while a
    // saved round was resuming), so recover instead of crashing.
    if (!s.cards || !s.cards.length) {
      screen.appendChild(el('p', { class: 'muted', text: '这一轮没有可学的卡片' }));
      screen.appendChild(el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn', text: '回首页', onclick: function () {
          state.session = null;
          store.clearSession();
          goTab('home');
        } })
      ]));
      return screen;
    }
    if (s.index >= s.cards.length) s.index = s.cards.length - 1;
    if (s.index < 0) s.index = 0;
    var card = s.cards[s.index];
    if (!card) {
      screen.appendChild(el('p', { class: 'muted', text: '这一轮的卡片已失效' }));
      return screen;
    }
    var total = s.cards.length;

    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '结束', onclick: abortSession }),
      el('div', { class: 'grow center small muted', text: (s.index + 1) + ' / ' + total })
    ]));

    var motion = state.cardMotion;
    // Consume it immediately: this class must apply to the card that was just
    // switched to, and to nothing that renders afterwards (a later keystroke or
    // a back-navigation must not replay the slide).
    state.cardMotion = null;
    var cardEl = el('div', {
      class: 'study-card' + (s.flipped ? ' flipped' : '') +
        (motion ? ' enter-' + motion : ''),
      style: 'margin-top:14px'
    }, [
      el('div', { class: 'chips', style: 'justify-content:center;margin:0' }, [
        el('span', { class: 'badge ' + (card.isNew ? 'new' : 'rev'), text: card.isNew ? '新' : '复' }),
        card.phonetic ? el('span', { class: 'phon', text: '/' + card.phonetic + '/' }) : null
      ]),
      el('div', { class: 'word', text: card.en })
      // No speaker on the card: pronunciation moved to the action bar, where a
      // thumb can reach it without stretching to the top of the screen.
    ]);

    if (s.flipped) {
      cardEl.appendChild(el('div', { class: 'divider' }));
      // Meanings are grouped by part of speech and rendered on their own line.
      // The old layout printed card.pos and card.zh verbatim below it, so "v."
      // stood alone while the noun sense stayed glued to the verb line.
      appendMeaningBlock(cardEl, card.pos, card.zh);
      if (card.collo.length) {
        var list = el('div', { class: 'collo' });
        card.collo.forEach(function (c) {
          var split = selector.splitPhrase(c);
          list.appendChild(el('div', { class: 'split', style: 'margin-top:4px' }, [
            el('div', { class: 'grow', text: c }),
            el('button', { class: 'speak sm', onclick: function (e) {
              if (e && e.stopPropagation) e.stopPropagation();
              speak(split.en);
            } }, [svgIcon('speak')])
          ]));
        });
        cardEl.appendChild(list);
      }
    }

    /* ---- the three study actions, shared by gestures and buttons ---- */

    // The gesture surface is the ENTIRE screen, not a box around the card.
    //
    // Two rounds of feedback pointed at the same mistake from different angles.
    // First "the swipe is on the card, too much effort for a thumb"; I wrapped
    // the card in a stage, but the stage ended where its content ended, so the
    // long empty area below it — exactly where a thumb rests — still did nothing.
    // The listener therefore goes on the screen element, which fills the space
    // between the header and the action bar whatever the card's height.
    //
    // The speaker lives inside the card and the action bar lives outside this
    // element, so both keep their own handlers; isInteractiveTarget stops a tap
    // on the former from also flipping the card.
    var stage = el('div', { class: 'study-stage' + (s.flipped ? ' flipped' : '') }, [cardEl]);

    /* ---- the two actions, shared by gestures and the tab bar ---- */

    function flipTo(next) {
      s.flipped = !!next;
      persistSession();
      // A meaning appearing under the thumb is its own change, but a small one;
      // a slight rise makes it register without implying a card change.
      state.cardMotion = 'flip';
      render();
    }

    function goTo(nextIndex) {
      if (nextIndex < 0 || nextIndex >= total) {
        // A swipe that cannot go anywhere must say so, and must stay visually
        // still — otherwise it looks like a card change that did nothing.
        toast(nextIndex < 0 ? '已经是第一个' : '已经是最后一个');
        return;
      }
      var direction = nextIndex > s.index ? 'next' : 'prev';
      s.index = nextIndex;
      s.flipped = false;     // a new word always starts on its front
      persistSession();
      // Confirm the change in the hand before the re-render: the tick lands at
      // the moment of the swipe, not after the new card has finished painting.
      hapticTick();
      state.cardMotion = direction;
      render();
      prefetchStudyCards(s.cards, s.index);
      if (state.autoSpeak) speak(s.cards[s.index].en);
    }

    bindCardGestures(screen, {
      // Tapping does two different things depending on which side you are on,
      // because those are the two things a learner wants from a tap:
      //
      //   front → reveal the meaning (the card is a "what does this mean" prompt)
      //   back  → hear the word again   (you have just read it and want the sound)
      //
      // Tapping a revealed card used to hide it again, which wasted the tap: you
      // rarely want to un-see a meaning, and collapsing is always available from
      // the bar. This is the pattern the report asked for.
      onTap: function () {
        if (!s.flipped) { flipTo(true); return; }
        speak(card.en);
      },
      onNext: function () { goTo(s.index + 1); },
      onPrev: function () { goTo(s.index - 1); }
    }, state.studyGestures);

    screen.appendChild(stage);

    // The study screen has no button row of its own. It gets a bottom action bar
    // instead (see renderStudyBar), because a full-screen flow with its own bar
    // should not stack a second set of controls above the tab bar.
    if (state.studyGestures) {
      // The hint must describe what a tap actually does on this side of the card,
      // otherwise it is teaching the wrong gesture.
      screen.appendChild(el('div', { class: 'hint center', text: s.flipped
        ? '点任意处再听一遍 · 左右滑动换词'
        : '点任意处看释义 · 左右滑动换词' }));
    } else {
      // Gestures off: the old button row is the only way to flip, so it returns.
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
        el('button', { class: 'btn block', text: s.flipped ? '收起释义' : '翻面看释义', onclick: function () {
          if (!s.flipped && state.autoSpeak) speak(card.en);
          flipTo(!s.flipped);
        } })
      ]));
    }
    return screen;
  }

  /**
   * Bottom action bar for the study screen.
   *
   * Replaces the tab bar while a round is open. Four actions, all reachable by a
   * thumb:
   *
   *   上一词 · 看释义/收起 · 发音 · 下一词
   *
   * The speaker used to live on the card, next to the word. That is where it
   * belongs conceptually, but not ergonomically: the card sits in the upper half
   * of the screen and the report was "I like hearing the word, but it's up there
   * and my thumb is down here". Both the word's audio and each collocation's
   * audio are triggered from here; on the back of the card that means the meaning
   * you are looking at.
   */
  function renderStudyBar() {
    var s = state.session;
    var bar = el('nav', { class: 'tabs study-bar' });
    if (!s || !s.cards || !s.cards.length) {
      bar.appendChild(el('button', { onclick: function () { goTab('home'); } },
        [svgIcon('home'), el('span', { text: '首页' })]));
      return bar;
    }
    var total = s.cards.length;
    var card = s.cards[s.index];
    var isLast = s.index >= total - 1;

    function moveTo(next) {
      if (next < 0) { toast('已经是第一个'); return; }
      if (next >= total) { toast('已经是最后一个'); return; }
      s.index = next;
      s.flipped = false;
      persistSession();
      hapticTick();
      render();
      prefetchStudyCards(s.cards, s.index);
      if (state.autoSpeak) speak(s.cards[s.index].en);
    }

    bar.appendChild(el('button', {
      disabled: s.index === 0 ? '' : null,
      onclick: function () { moveTo(s.index - 1); }
    }, [svgIcon('back'), el('span', { text: '上一词' })]));

    bar.appendChild(el('button', {
      class: 'on',
      onclick: function () {
        var becomingFlipped = !s.flipped;
        s.flipped = becomingFlipped;
        persistSession();
        hapticTick();
        render();
        if (becomingFlipped && state.autoSpeak && card) speak(card.en);
      }
    }, [svgIcon('eye'), el('span', { text: s.flipped ? '收起' : '看释义' })]));

    // Pronunciation, in the bar so the thumb can reach it. Front: the word.
    // Back: the word still, so the control keeps one meaning; collocations have
    // their own speakers next to each line.
    bar.appendChild(el('button', {
      onclick: function () {
        if (card) speak(card.en);
      }
    }, [svgIcon('speak'), el('span', { text: '发音' })]));

    bar.appendChild(el('button', {
      onclick: function () {
        if (isLast) { startDictation(); return; }
        moveTo(s.index + 1);
      }
    }, isLast
      ? [svgIcon('keyboard'), el('span', { text: '进入听写' })]
      : [svgIcon('fwd'), el('span', { text: '下一词' })]));

    return bar;
  }

  function abortSession() {
    openSheet('结束本次学习？', el('p', { class: 'small', text: '本次未进入听写的卡片不会更新记忆进度。' }), [
      el('button', { class: 'btn ghost', text: '继续学习', onclick: closeSheet }),
      el('button', { class: 'btn danger', text: '结束', onclick: function () {
        closeSheet();
        state.session = null;
        store.clearSession();   // an explicit end means "do not resume this"
        goTab('home');
      } })
    ]);
  }

  function startDictation() {
    var s = state.session;
    s.mode = 'pick';
    navigate('dictate');
  }

  /**
   * Returns to the dictation mode picker, keeping the built question set.
   *
   * Switching between "看中文", "只听音频" and "手写" used to jump back to the
   * study cards, so the only way to try another mode was to redo the whole round.
   * Going back to the picker keeps `cards` and rebuilds `questions` only when the
   * user picks a mode again.
   */
  function backToDictatePick() {
    var s = state.session;
    if (!s) { goTab('home'); return; }
    s.mode = 'pick';
    stopSpeaking();          // a queued repeat must not outlive the screen
    navigate('dictate');
  }

  function screenDictate() {
    var s = state.session;
    var screen = el('div', { class: 'screen narrow' });
    if (!s) { screen.appendChild(el('p', { class: 'muted', text: '没有听写会话' })); return screen; }
    if (s.mode === 'pick') return renderDictatePick(screen, s);
    // Listen mode reuses the typed renderer with the prompt hidden: judging is
    // identical (local string comparison), and only the clue differs.
    if (s.mode === 'type' || s.mode === 'temp' || s.mode === 'listen') return renderDictateType(screen, s);
    if (s.mode === 'hand') return renderDictateHand(screen, s);
    return screen;
  }

  function renderDictatePick(screen, s) {
    screen.appendChild(el('header', { class: 'topbar' }, [
      // Leaving the picker ends the dictation round; the study cards are still in
      // session, so this returns to them rather than discarding progress.
      el('button', { class: 'btn ghost sm', text: '返回学习', onclick: function () {
        s.mode = null;      // back to a plain study round
        navigate('study');
      } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '听写' })
    ]));
    screen.appendChild(el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: '选择作答方式' }),
      // The count was hard-coded at 15 while the real queue is one question per
      // card in this group — often 5 or 30 depending on the pace setting. Stating
      // the real number avoids "it says 15 but there are 12".
      el('div', { class: 'muted small', text: '本组 ' + (s.cards ? s.cards.length : 0) +
        ' 题，打乱顺序，含短语题。键入判分完全在本机进行。' })
    ]));
    /**
     * Enters a dictation mode, REUSING the question set when one already exists.
     *
     * Switching modes used to rebuild the questions with a fresh seed and reset
     * the index, so a user who opened the camera and changed their mind lost every
     * answer they had given. The questions are mode-independent (same order, same
     * items), so they are built once per round and the mode only changes how the
     * clue is presented.
     */
    function enterMode(mode) {
      if (!s.questions || !s.questions.length) {
        s.questions = selector.buildDictation(s.cards, { seed: Date.now() % 10000 });
        s.qIndex = 0;
        s.answers = [];
      }
      s.mode = mode;
      // Re-read the current question aloud; a stale "already spoken" marker would
      // silence the first item after a mode switch.
      state.dictationSpoken = null;
      if (mode === 'type' || mode === 'listen') prefetchDictation(s.questions, s.qIndex);
      render();
    }

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn', onclick: function () { enterMode('type'); } },
        [svgIcon('keyboard'), '看中文听写']),
      el('button', { class: 'btn ghost', onclick: function () { enterMode('listen'); } },
        [svgIcon('speak'), '只听音频'])
    ]));
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:10px' }, [
      el('button', { class: 'btn ghost', onclick: function () { enterMode('hand'); } },
        [svgIcon('camera'), '手写拍照批改'])
    ]));
    // Show progress when returning mid-round, so switching modes does not look
    // like starting over.
    var answeredCount = (s.answers || []).filter(Boolean).length;
    screen.appendChild(el('div', { class: 'muted tiny', style: 'margin-top:12px', text:
      answeredCount > 0
        ? '已答 ' + answeredCount + ' 题，换方式不会丢失。手写模式需要配置 API Key。'
        : '手写模式需要配置 API Key，仅手写照片会发送到 AI 批改。' }));
    return screen;
  }

  function renderDictateType(screen, s) {
    // A retry pass reuses this exact renderer with its own queue/answers.
    var Q = (s.retryPass ? s.retryQuestions : s.questions) || [];
    var A = (s.retryPass ? s.retryAnswers : s.answers) || [];
    var idx = s.retryPass ? s.retryIndex : s.qIndex;
    var q = Q[idx];
    var answered = A[idx];
    if (!q) {
      // An empty queue has to be recoverable, not a dead end: indexing a null
      // queue used to throw before this guard was even reached, which sent the
      // whole page to the crash fallback. Give the way back first, then say why.
      screen.appendChild(el('header', { class: 'topbar' }, [
        el('button', { class: 'btn ghost sm', text: '返回', onclick: function () { goTab('home'); } }),
        el('div', { class: 'grow center', style: 'font-weight:650', text: '听写' })
      ]));
      screen.appendChild(el('div', { class: 'card pad empty' }, [
        el('div', { class: 'muted', text: '这一轮没有可以听写的题目' }),
        el('div', { class: 'tiny muted', style: 'margin-top:6px',
          text: '词本里的词都缺释义，或这一组的卡片已被删除。' })
      ]));
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
        el('button', { class: 'btn', text: '回首页', onclick: function () { goTab('home'); } })
      ]));
      return screen;
    }
    // Dictation speaks the item only in listen mode. In typed mode the Chinese is
    // the cue and the spelling is the exercise — reading it aloud would hand over
    // the letters, which turns spelling practice into listening practice. The
    // speaker button is always there for when the learner wants to hear it.
    //
    // Listen mode has no text to read, so the audio IS the question and must play
    // regardless of the auto-speak setting (that setting governs the convenience
    // playback on study cards, not whether a listening test has a question).
    // A phrase needs two passes to catch, with a pause that respects the rate.
    var listenMode = s.mode === 'listen';
    if ((listenMode || state.autoSpeak) &&
        state.dictationSpoken !== (s.retryPass ? 'r' + idx : 'q' + idx)) {
      state.dictationSpoken = s.retryPass ? 'r' + idx : 'q' + idx;
      var speakText = q.answer;
      setTimeout(function () {
        if (listenMode) speakRepeatedly(speakText, 2);
        else speak(speakText);
      }, 220);
    }
    screen.appendChild(el('header', { class: 'topbar' }, [
      // In a normal dictation round this goes back to the mode picker, keeping the
      // answers already given, so the user can switch to another mode. During a
      // retry pass there is no picker to return to, so the round is ended.
      el('button', { class: 'btn ghost sm', text: s.retryPass ? '退出' : '换方式',
        onclick: s.retryPass ? abortSession : backToDictatePick }),
      el('div', { class: 'grow center small muted', text: (s.retryPass ? '错题重练 ' : '第 ') + (idx + 1) + ' / ' + Q.length + ' 题' })
    ]));
    var dots = el('div', { class: 'dots' });
    Q.forEach(function (_, i) {
      var a = A[i];
      var cls = '';
      if (a) cls = a.correct ? 'ok' : 'err';
      if (i === idx) cls += ' cur';
      dots.appendChild(el('i', { class: cls }));
    });
    screen.appendChild(dots);

    // Dictation shows the meaning and, for phrases, the Chinese. It deliberately
    // does NOT show the phonetic spelling, and does NOT show the owning word for
    // a phrase: the owner ("affect") is a literal part of the answer
    // ("affect health"), so printing it handed over the answer.
    //
    // Listen mode shows NO text at all — the item must be recognised from sound,
    // which is the point of a listening test rather than a translation test.
    var isListen = s.mode === 'listen';
    var clueCard = el('div', { class: 'card pad' }, [
      el('div', { class: 'qi-hint', text: isListen
        ? (q.type === 'phrase' ? '听音频，写出短语' : '听音频，写出单词')
        : (q.type === 'phrase' ? '写出英文短语' : '写出英文单词') }),
      isListen
        ? el('div', { class: 'qi', style: 'color:var(--muted);font-size:17px;font-weight:500', text: '点击下方喇叭重听' })
        // A prompt-less phrase used to render as an empty div, leaving only the
        // hint line and a speaker — indistinguishable from a broken screen. Every
        // question now falls back to text that says what to do instead.
        : el('div', { class: 'qi', text: q.prompt || (q.type === 'phrase' ? '（无中文提示，点喇叭听发音）' : '（无中文提示）') }),
      !isListen && q.type === 'word' && q.noMeaning ? el('div', { class: 'qi-hint', style: 'color:var(--warn)', text: '仅凭发音拼写，无中文提示' }) : null,
      el('div', { class: 'btn-row', style: 'justify-content:center;margin-top:8px' }, [
        el('button', { class: 'btn soft sm', onclick: function () {
          // In listen mode a tap repeats the item twice, matching the automatic
          // playback, so a missed pass is easy to recover.
          if (isListen) speakRepeatedly(q.answer, 2);
          else speak(q.answer);
        } }, [svgIcon('speak'), isListen ? '再听两遍' : '听发音'])
      ])
    ]);
    screen.appendChild(clueCard);

    var input = el('input', {
      class: 'input answer-input', id: 'answer', type: 'text', spellcheck: 'false',
      autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', enterkeyhint: 'done',
      value: answered ? (answered.wrote || '') : '',
      disabled: answered ? '' : null
    });
    screen.appendChild(el('div', { style: 'margin-top:12px' }, [input]));

    if (!answered) {
      // Records one verdict for the current question and settles the re-render.
      // Shared by judging and by giving up, so the two paths cannot drift apart.
      var commit = function (wrote, res, extra) {
        var record = { wrote: wrote, correct: res.correct };
        if (extra) Object.keys(extra).forEach(function (k) { record[k] = extra[k]; });
        if (s.retryPass) s.retryAnswers[s.retryIndex] = record;
        else s.answers[s.qIndex] = record;
        // Record the answer before re-rendering: if the app dies right after
        // this judgement, the resume must not ask the same question again.
        persistSession();
        render();
        setTimeout(function () {
          var next = $('#next-q');
          if (next) next.focus();
        }, 30);
      };
      var submit = function () {
        var wrote = input.value;
        if (!String(wrote).trim()) { toast('先写下答案'); return; }
        var res = grader.judgeTyped(wrote, q.answer);
        commit(wrote, res, res.lenient ? { lenient: res.lenient } : null);
      };
      // Not knowing a word is a normal outcome, and forcing a guess wasted the
      // learner's time and put a meaningless string into the wrong-word book.
      // Giving up counts as wrong (so it still schedules a review) but records
      // that nothing was attempted, and reveals the answer immediately.
      var giveUp = function () {
        commit('', { correct: false }, { gaveUp: true });
      };
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:10px' }, [
        el('button', { class: 'btn grow', text: '判分', onclick: submit }),
        el('button', { class: 'btn ghost', text: '不会，看答案', onclick: giveUp })
      ]));
      setTimeout(function () { try { input.focus(); } catch (e) { } }, 60);
    } else {
      var ok = answered.correct;
      var label = ok
        ? (answered.lenient ? '✅ 正确（空格/标点不判错）' : '✅ 正确')
        : (answered.gaveUp ? '⏭ 已跳过' : '❌ 错误');
      screen.appendChild(el('div', { class: 'judge ' + (ok ? 'ok' : 'err'), text: label }));
      if (!ok) {
        // Seeing what was actually typed is what makes a wrong answer teach
        // something: "you wrote affect health, the answer is affect health" is
        // only useful if you can see your own string next to it.
        screen.appendChild(el('div', { class: 'center tiny muted', style: 'margin-top:6px',
          text: '你写：' + (answered.wrote ? answered.wrote : '（未作答）') }));
        screen.appendChild(el('div', { class: 'center small muted', style: 'margin-top:6px', text: '正确答案：' }));
        screen.appendChild(el('div', { class: 'qi', style: 'color:var(--ok)', text: q.answer }));
      }
      var isLast = idx === Q.length - 1;
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
        el('button', {
          class: 'btn block', id: 'next-q',
          text: isLast ? (s.retryPass ? '完成重练' : '查看结果') : '下一题',
          onclick: function () {
            if (isLast) { finishDictation(); return; }
            if (s.retryPass) s.retryIndex++;
            else s.qIndex++;
            persistSession();
            render();
            // Keep the listening queue warm past the new position.
            prefetchDictation(Q, s.retryPass ? s.retryIndex : s.qIndex);
          }
        })
      ]));
    }
    return screen;
  }

  function finishDictation() {
    var s = state.session;
    var results = s.questions.map(function (q, i) {
      var a = s.answers[i] || { wrote: '', correct: false };
      return { q: q, wrote: a.wrote || '', correct: !!a.correct };
    });
    if (s.mode === 'temp') { applySessionResults(results, 'temp'); return; }

    // In-session retry: a wrong answer never waits for a five-minute due; it is
    // re-asked right away, at most five questions, before anything is settled.
    if (!s.retryPass) {
      var missed = results.filter(function (r) { return !r.correct; });
      if (missed.length) { startRetry(missed.slice(0, 5), results); return; }
      applySessionResults(results, 'learn');
      return;
    }
    // Retry finished: merge first-pass and retry verdicts per question key.
    var retryByKey = {};
    s.retryQuestions.forEach(function (q, i) {
      var a = s.retryAnswers[i] || { wrote: '', correct: false };
      retryByKey[q.key + '#' + q.answer] = { q: q, wrote: a.wrote || '', correct: !!a.correct };
    });
    var merged = s.firstPass.map(function (r) {
      var retried = retryByKey[r.q.key + '#' + r.q.answer];
      return retried ? retried : r;
    });
    applySessionResults(merged, 'learn', s.firstPass);
  }

  /** Re-asks the missed questions once; retry answers override the first pass. */
  function startRetry(missed, allResults) {
    var s = state.session;
    s.retryPass = true;
    s.retryQuestions = missed.map(function (r) { return r.q; });
    s.retryAnswers = [];
    s.retryIndex = 0;
    s.firstPass = allResults;
    // Keep the mode the user chose. Forcing 'type' meant a listen-mode learner
    // was suddenly shown Chinese prompts on every retry, i.e. a different
    // exercise than the one they were doing. Handwriting is the exception: a
    // retry would need a fresh photo for one or two words, which is not worth
    // the round trip, so it falls back to typing.
    if (s.mode !== 'listen') s.mode = 'type';
    navigate('dictate');
    prefetchDictation(s.retryQuestions, 0);
  }

  function applySessionResults(results, kind) {
    var s = state.session;
    var now = Date.now();
    var book = store.loadBook();
    var stats = store.loadStats();
    var byWord = {};
    var newWords = 0;
    var touched = {};

    results.forEach(function (r) {
      var ownerKey = r.q.ownerKey;
      if (!byWord[ownerKey]) byWord[ownerKey] = [];
      byWord[ownerKey].push(r);
      var key = util.wordKey(ownerKey);
      if (kind === 'learn') touched[key] = true;
    });

    var evicted = [];
    Object.keys(byWord).forEach(function (ownerKey) {
      var answers = byWord[ownerKey];
      var anyWrong = answers.some(function (a) { return !a.correct; });
      var w = book.words[util.wordKey(ownerKey)];
      if (!w) return;
      if (kind === 'learn') {
        var wasNew = sm2.isNew(w.progress);
        w.progress = sm2.review(w.progress, !anyWrong, now);
        if (wasNew && w.progress.seen) newWords++;
        if (anyWrong) {
          var wrong = answers.filter(function (a) { return !a.correct; })[0];
          var targetKey = w.en;
          if (wrong.q.type === 'phrase') {
            var known = new Set(Object.keys(book.words));
            targetKey = grader.coreWordForPhrase(wrong.q.rawPhrase || wrong.q.answer, w.en, known);
          }
          var tw = book.words[util.wordKey(targetKey)];
          if (tw) {
            var mr = wrongbook.markWrong(book, util.wordKey(targetKey), wrong.wrote, wrong.q.answer, null, now);
            if (mr.evicted && mr.evicted.length) evicted = evicted.concat(mr.evicted);
          }
        }
      } else {
        if (anyWrong) {
          stats.tempPhraseWrong = (stats.tempPhraseWrong || 0) + answers.filter(function (a) { return !a.correct; }).length;
        }
      }
    });

    var total = results.length;
    var correct = results.filter(function (r) { return r.correct; }).length;
    var reviewed = Object.keys(touched).length;

    // Words without a Chinese meaning are dictated blind and would permanently
    // drag the accuracy rate down, so they advance SM-2 but stay out of stats.
    var scored = results.filter(function (r) { return !r.q.noMeaning; });
    var scoredTotal = scored.length;
    var scoredCorrect = scored.filter(function (r) { return r.correct; }).length;

    if (kind === 'learn') {
      stats = statsMod.recordSession(stats, {
        type: 'learn', total: scoredTotal, correct: scoredCorrect,
        newWords: newWords, reviewed: reviewed
      }, now);
    } else {
      stats = statsMod.recordSession(stats, { type: 'temp', total: scoredTotal, correct: scoredCorrect }, now);
    }

    store.saveBook(book);
    store.saveStats(stats);

    state.session = null;
    // The round is settled, so the saved copy must go too — otherwise the home
    // screen keeps offering to "continue" a round that already finished.
    store.clearSession();
    navigate('result', {
      results: results,
      kind: kind,
      newWords: newWords,
      reviewed: reviewed,
      evicted: evicted,
      scored: { total: scoredTotal, correct: scoredCorrect }
    });
  }

  function renderDictateHand(screen, s) {
    screen.appendChild(el('header', { class: 'topbar' }, [
      // Back to the mode picker, not to the study cards: the user may want the
      // typed or listen mode instead, without redoing the round.
      el('button', { class: 'btn ghost sm', text: '换方式', onclick: backToDictatePick }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '手写批改' })
    ]));
    if (!s.questions) {
      s.questions = selector.buildDictation(s.cards, { seed: Date.now() % 10000 });
      s.qIndex = 0;
      s.answers = [];
    }
    screen.appendChild(el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: '本页共 ' + s.questions.length + ' 题' }),
      el('div', { class: 'muted small', text: '按顺序写在纸上，拍一张整页照片上传。点喇叭听英文发音。' })
    ]));
    var list = el('div', { class: 'card pad', style: 'margin-top:12px' });
    s.questions.forEach(function (q, i) {
      // The speaker reads the ENGLISH answer: this is a dictation exercise, so
      // hearing the item is the point, not a leak — the user still has to spell
      // it and write it by hand. The Chinese stays as the cue for which word is
      // meant (one meaning often maps to several English words).
      // What must never appear is the owning word or the phonetic spelling:
      // those give away letters.
      list.appendChild(el('div', { class: 'checkline' }, [
        el('div', { class: 'body' }, [
          el('div', { class: 'small', text: (i + 1) + '. ' + (q.prompt || '（无中文提示）') })
        ]),
        el('button', {
          class: 'speak sm', onclick: function () { speak(q.answer); }
        }, [svgIcon('speak')])
      ]));
    });
    screen.appendChild(list);

    var key = getPref('apiKey', '');
    if (!key) {
      screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px;background:var(--warn-soft)' }, [
        el('div', { class: 'small', style: 'color:var(--warn);font-weight:650', text: '需要配置 API Key' }),
        el('div', { class: 'tiny', style: 'color:var(--warn)', text: '拍照批改是唯一的 AI 用途。请到设置页填入 API Key 后重试。' })
      ]));
    }
    var busy = !!gradingJob;
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      // While a pass is running the button says so and is disabled. Returning to
      // this screen after backgrounding the app is a real path (the overlay can
      // be behind it), and a live "take another photo" button there is exactly
      // what produced duplicate grading.
      el('button', { class: 'btn', text: busy ? '正在批改…' : '拍照 / 选图',
        disabled: (key && !busy) ? null : '',
        onclick: function () { pickHandwritingImage(s); } }),
      el('button', { class: 'btn ghost', text: '手动核对', onclick: function () { navigate('dictate'); s.mode = 'type'; render(); } })
    ]));
    return screen;
  }

  /**
   * Handwriting grading, which is the one long operation in the app.
   *
   * A vision model reading a photo takes tens of seconds, and the old code gave
   * no sign of that: it fired a toast that vanished in under two seconds, kept
   * the buttons live, and let the user navigate away. The reports were exactly
   * what that design invites — "I couldn't tell when it finished, so I thought
   * it failed and kept taking photos," each photo starting another full grading
   * pass. The result was duplicate spending and results that arrived while he
   * was looking at a different screen.
   *
   * So grading now owns a modal progress layer that cannot be dismissed by
   * tapping outside, blocks the whole UI underneath, counts the seconds, and
   * offers an explicit way out. The in-flight request is tracked so a second
   * submit is impossible, and a late reply for an abandoned attempt is dropped
   * rather than appearing from nowhere.
   */
  var gradingJob = null;

  function gradingOverlay() {
    return $('#grading');
  }

  function closeGradingOverlay() {
    var o = gradingOverlay();
    if (o && o.parentNode) o.parentNode.removeChild(o);
  }

  function showGradingOverlay(s, onCancel) {
    closeGradingOverlay();
    var started = Date.now();
    var elapsed = el('div', { class: 'tiny muted', text: '已用 0 秒' });
    var hint = el('div', { class: 'tiny muted', style: 'margin-top:2px',
      text: '批改需要把照片发给 AI 逐题转写，通常 20-60 秒。' });
    var bar = el('div', { class: 'progressbar', style: 'margin-top:12px' }, [el('i', { style: 'width:6%' })]);
    var fill = bar.firstChild;

    var ov = el('div', { class: 'grading', id: 'grading' }, [
      el('div', { class: 'panel' }, [
        el('div', { class: 'grading-spin' }),
        el('div', { style: 'font-weight:650;margin-top:12px;text-align:center', text: '正在批改手写照片' }),
        el('div', { class: 'small muted center', style: 'margin-top:4px',
          text: '共 ' + s.questions.length + ' 题，请留在本页' }),
        bar,
        elapsed,
        hint,
        el('button', { class: 'btn ghost sm', style: 'margin-top:14px', text: '取消批改', onclick: onCancel })
      ])
    ]);
    document.body.appendChild(ov);

    // The bar eases toward 92% and stops: the real duration is unknown, and a
    // bar that fills to 100% and then waits would look hung. The seconds count
    // is the honest signal, so it carries the message.
    var timer = setInterval(function () {
      var secs = Math.round((Date.now() - started) / 1000);
      elapsed.textContent = '已用 ' + secs + ' 秒';
      var pct = 6 + 86 * (1 - Math.exp(-secs / 22));
      if (secs > 45) hint.textContent = '比平时慢一些，模型可能正在排队，可以继续等或取消。';
      fill.style.width = Math.min(92, pct).toFixed(0) + '%';
    }, 500);

    return function stop() {
      clearInterval(timer);
      closeGradingOverlay();
    };
  }

  function pickHandwritingImage(s) {
    if (!native || !bridge) { toast('浏览器调试不支持拍照，请用键入模式'); return; }
    // Taking another photo while a grading pass is running is what produced the
    // duplicate submissions this replaces. Refuse at the entry point too, not
    // only in the overlay.
    if (gradingJob) { toast('上一张还在批改，请稍候'); return; }
    bridge.camera().then(function (r) {
      if (r && r.ok && r.base64) { gradeHandwriting(s, r.base64); return; }
      if (r && r.error && r.error !== 'cancelled') {
        bridge.pickImage().then(function (r2) {
          if (r2 && r2.ok && r2.base64) gradeHandwriting(s, r2.base64);
          else if (r2 && r2.error !== 'cancelled') showError(r2.error || '选图失败');
        });
      }
    });
  }

  function gradeHandwriting(s, base64) {
    var key = getPref('apiKey', '');
    var baseUrl = getPref('baseUrl', 'https://llm.ujn.edu.cn/v1');
    var model = getPref('model', 'deepseek-v41-flash');
    if (!key) { toast('请先在设置里配置 API Key'); return; }
    // One grading pass at a time. The overlay blocks the UI, and this guard
    // covers the paths the overlay cannot (a back press mid-request).
    if (gradingJob) { toast('上一张还在批改，请稍候'); return; }

    var items = s.questions.map(function (q) { return { type: q.type, answer: q.answer, prompt: q.prompt }; });
    var prompt = appmeta.buildGradingPrompt(items);
    var body = JSON.stringify({
      model: model,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + base64 } },
          { type: 'text', text: prompt }
        ]
      }],
      temperature: 0.1,
      // Grading emits a JSON array for every question. Without an explicit budget
      // reasoning models spend the default allowance on thinking and return
      // truncated (unparseable) JSON, so state a budget large enough for both.
      max_tokens: 8192
    });

    var stopOverlay = showGradingOverlay(s, cancelGrading);
    var job = { cancelled: false, stop: stopOverlay };
    gradingJob = job;

    function finish() {
      job.stop();
      if (job.slowTimer) { clearTimeout(job.slowTimer); job.slowTimer = null; }
      if (gradingJob === job) gradingJob = null;
    }

    // The bridge's own request timeout is 130s. Past that the promise resolves
    // as a failure and this fires first, so the overlay never outlives the wait
    // it is describing — a spinner that keeps turning after the request died is
    // worse than no spinner, because it says "still working" when nothing is.
    job.slowTimer = setTimeout(function () {
      if (job.cancelled || gradingJob !== job) return;
      job.cancelled = true;   // ignore whatever the request eventually says
      finish();
      showGradingFailure(s, '批改超时了。网络可能不稳定，或模型服务在排队。');
    }, 135000);
    function cancelGrading() {
      // The HTTP request itself cannot be aborted through the bridge, so the
      // reply is simply ignored when it arrives. Cancelling must not strand the
      // screen behind the overlay, though: close it and say what happened.
      job.cancelled = true;
      finish();
      toast('已取消批改');
      render();
    }

    bridge.httpPost(baseUrl.replace(/\/+$/, '') + '/chat/completions', body).then(function (r) {
      // A reply that arrives after the user cancelled is dropped: showing a
      // result screen for an attempt they abandoned would be confusing, and it
      // is exactly the "results appear from nowhere" symptom being fixed.
      if (job.cancelled) return;
      if (!r || !r.ok) {
        var msg = (r && r.error) || ('HTTP ' + (r && r.status));
        try {
          var parsedErr = JSON.parse(r.body || '{}');
          if (parsedErr.error && parsedErr.error.message) msg = parsedErr.error.message;
        } catch (e) { }
        finish();
        // The photo is a one-shot action, so a failure must leave a way to retry
        // rather than dumping the user back to a page that looks untouched.
        showGradingFailure(s, '批改失败：' + msg);
        return;
      }
      var text = '';
      try {
        var env = JSON.parse(r.body);
        text = env.choices[0].message.content;
      } catch (e) {
        finish();
        showGradingFailure(s, '响应格式无法解析，可能是模型没有按格式返回。');
        return;
      }
      var results = parseGradingResponse(text, s.questions);
      var missing = results.filter(function (x) { return x.missing; }).length;
      if (missing === results.length && results.length > 0) {
        // Every question unreadable usually means the photo was not legible, not
        // that every answer was wrong. Saying so beats a 0% result.
        finish();
        showGradingFailure(s, '照片里没能识别出任何答案，请确认字迹清晰、光线充足后重拍。');
        return;
      }
      s.answers = results.map(function (x) { return { wrote: x.wrote, correct: x.correct }; });
      finish();
      navigate('result', { grading: results, questions: s.questions, handMode: true });
    });
  }

  /** Failure state for a one-shot photo: explains it and offers the retry. */
  function showGradingFailure(s, message) {
    openSheet('批改没有完成', el('div', {}, [
      el('p', { class: 'small', text: message }),
      el('p', { class: 'tiny muted', text: '照片没有被记录，重拍一张再试即可。' })
    ]), [
      el('button', { class: 'btn ghost', text: '稍后再说', onclick: closeSheet }),
      el('button', { class: 'btn', text: '重新拍照', onclick: function () {
        closeSheet();
        pickHandwritingImage(s);
      } })
    ]);
  }

  function parseGradingResponse(text, questions) {
    var t = String(text || '');
    var lb = t.indexOf('{');
    var rb = t.lastIndexOf('}');
    if (lb >= 0 && rb > lb) t = t.slice(lb, rb + 1);
    var data = null;
    try { data = JSON.parse(t); } catch (e) { data = null; }
    var list = data && Array.isArray(data.results) ? data.results : [];
    var byIndex = {};
    var byEn = {};
    list.forEach(function (r, i) {
      if (!r || typeof r !== 'object') return;
      var idx = Number(r.index);
      if (idx >= 1 && idx <= questions.length) byIndex[idx - 1] = r;
      if (r.en) byEn[grader.normalizeAnswer(r.en)] = r;
    });
    return questions.map(function (q, i) {
      var r = byIndex[i] || byEn[grader.normalizeAnswer(q.answer)] || null;
      if (!r) return { q: q, wrote: '', correct: false, note: '未识别', missing: true };
      var rec = grader.reconcileAiVerdict(r.wrote || '', q.answer, !!r.correct);
      var note = r.note || '';
      if (rec.note === 'transcription-mismatch') note = '识别文本与答案不符，已按拼写错误判分';
      return {
        q: q, wrote: r.wrote || '', correct: rec.correct,
        exempted: rec.exempted, note: note, missing: false
      };
    });
  }

  /* ---------------------------------------------------------------- result */

  function screenResult() {
    var data = state.screenData;
    var screen = el('div', { class: 'screen narrow' });
    if (data.grading) return renderHandResult(screen, data);

    var results = data.results || [];
    var total = results.length;
    var correct = results.filter(function (r) { return r.correct; }).length;
    var rate = total ? Math.round((correct / total) * 100) : 0;

    screen.appendChild(topbar('本次结果', correct + ' / ' + total + ' 正确 · 正确率 ' + rate + '%'));
    screen.appendChild(el('div', { class: 'card pad center' }, [
      el('div', { style: 'font-size:44px;font-weight:700;line-height:1.1', text: rate + '%' }),
      el('div', { class: 'muted small', text: '新词 ' + (data.newWords || 0) + ' · 复习 ' + (data.reviewed || 0) })
    ]));

    if (data.evicted && data.evicted.length) {
      screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px;background:var(--warn-soft)' }, [
        el('div', { class: 'small', style: 'color:var(--warn)', text: '错词本已满 30，移除了 ' + data.evicted.length + ' 个最不活跃的错词：' + data.evicted.join('、') })
      ]));
    }

    var list = el('div', { class: 'cardlist', style: 'margin-top:12px' });
    results.forEach(function (r, i) {
      var q = r.q;
      list.appendChild(el('div', { class: 'rowcard' }, [
        el('div', { class: 'grow' }, [
          el('div', { class: 'head' }, [
            el('span', { class: 'badge ' + (r.correct ? 'ok' : 'err'), text: r.correct ? '对' : '错' }),
            el('span', { class: 'en', text: q.answer }),
            el('span', { class: 'ph', text: q.type === 'phrase' ? '短语' : '单词' })
          ]),
          el('div', { class: 'zh', text: '提示：' + (q.prompt || '无') }),
          r.correct ? null : el('div', { class: 'tiny', style: 'color:var(--danger);margin-top:3px', text: '你写：' + (r.wrote || '（空）') })
        ])
      ]));
    });
    screen.appendChild(list);

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn', text: '再来一组', onclick: function () { goTab('home'); startStudy(); } }),
      el('button', { class: 'btn ghost', text: '回首页', onclick: function () { goTab('home'); } })
    ]));
    return screen;
  }

  function renderHandResult(screen, data) {
    var results = data.grading;
    var total = results.length;
    var subEl = el('div', { class: 'sub' });
    var bar = topbar('批改复核');
    // topbar puts the title inside a .grow wrapper; appending the live count to
    // that wrapper keeps it directly under the heading instead of beside it.
    var titleWrap = bar.firstChild;
    if (titleWrap && titleWrap.appendChild) titleWrap.appendChild(subEl);
    else bar.appendChild(subEl);

    // The header count has to follow every correction, otherwise it keeps
    // showing the AI's original verdict while the list says otherwise.
    function refreshSummary() {
      var n = results.filter(function (r) { return r.correct; }).length;
      subEl.textContent = n + ' / ' + total + ' 正确，可逐题修正';
    }
    refreshSummary();
    screen.appendChild(bar);
    var list = el('div', { class: 'cardlist' });
    results.forEach(function (r, i) {
      var toggle = el('button', {
        class: 'btn sm ' + (r.correct ? 'ok' : 'danger'),
        text: r.correct ? '对' : '错',
        onclick: function () {
          r.correct = !r.correct;
          this.textContent = r.correct ? '对' : '错';
          this.className = 'btn sm ' + (r.correct ? 'ok' : 'danger');
          refreshSummary();
        }
      });
      list.appendChild(el('div', { class: 'rowcard' }, [
        el('div', { class: 'grow' }, [
          el('div', { class: 'head' }, [
            el('span', { class: 'muted tiny', text: '第 ' + (i + 1) + ' 题' }),
            el('span', { class: 'en', text: r.q.answer }),
            r.exempted ? el('span', { class: 'badge ok', text: '空格豁免' }) : null,
            r.missing ? el('span', { class: 'badge gray', text: '未识别' }) : null
          ]),
          el('div', { class: 'zh', text: '你写：' + (r.wrote || '（空）') }),
          r.note ? el('div', { class: 'tiny muted', text: r.note }) : null
        ]),
        // Hearing the correct answer is useful on the review screen, and safe:
        // the answer is already printed right next to it.
        el('button', { class: 'speak sm', onclick: function () { speak(r.q.answer); } },
          [svgIcon('speak')]),
        toggle
      ]));
    });
    screen.appendChild(list);
    var saveBtn = el('button', { class: 'btn', text: '提交结果并结算', onclick: function () {
      var payload = results.map(function (r) {
        return { q: r.q, wrote: r.wrote, correct: r.correct };
      });
      state.session = { cards: [], questions: payload.map(function (p) { return p.q; }), answers: payload.map(function (p) { return p; }) };
      applySessionResults(payload, 'learn');
    } });
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [saveBtn]));
    return screen;
  }

  /* ------------------------------------------------------------ phrase view */

  function screenPhrases() {
    var book = store.loadBook();
    var all = merger.collectPhrases(book);
    var screen = el('div', { class: 'screen' });
    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '返回', onclick: function () { navigate(null); } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '短语视图' }),
      el('div', { class: 'small muted', text: all.length + ' 条' })
    ]));
    if (!all.length) {
      screen.appendChild(el('div', { class: 'card pad empty' }, [
        el('div', { class: 'muted', text: '词本里还没有搭配短语。导入带 - 搭配行的词表即可。' })
      ]));
      return screen;
    }
    var selected = state.screenData.selected || {};
    var search = state.screenData.search || '';
    var searchInput = el('input', {
      class: 'input', placeholder: '搜索短语或释义', value: search,
      oninput: util.debounce(function () {
        state.screenData.search = this.value;
        render();
      }, 250)
    });
    screen.appendChild(searchInput);
    var filtered = all.filter(function (p) {
      if (!search) return true;
      var q = search.toLowerCase();
      return (p.en + ' ' + p.zh + ' ' + p.owner).toLowerCase().indexOf(q) >= 0;
    });
    var listWrap = el('div', { class: 'cardlist', style: 'margin-top:12px' });
    var shownPhrases = filtered.slice(0, 400);
    var phraseCap = capNotice(shownPhrases.length, filtered.length, '条短语');
    if (phraseCap) screen.appendChild(phraseCap);
    shownPhrases.forEach(function (p) {
      var on = !!selected[p.id];
      listWrap.appendChild(el('div', { class: 'rowcard' }, [
        el('div', { class: 'grow' }, [
          el('div', { class: 'en', text: p.en }),
          el('div', { class: 'zh', text: p.zh || '（无中文）' }),
          el('div', { class: 'tiny muted', text: '所属：' + p.owner })
        ]),
        el('button', { class: 'chip' + (on ? ' on' : ''), text: on ? '已选' : '选择', onclick: function () {
          if (on) delete selected[p.id]; else selected[p.id] = true;
          state.screenData.selected = selected;
          render();
        } })
      ]));
    });
    screen.appendChild(listWrap);
    var count = Object.keys(selected).length;
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn', text: '临时听写（已选 ' + count + '）', disabled: count ? null : '', onclick: function () {
        var picks = all.filter(function (p) { return selected[p.id]; }).slice(0, 50);
        var qs = selector.buildTempPhraseQuiz(picks, Date.now() % 10000);
        state.session = { cards: [], questions: qs, qIndex: 0, answers: [], mode: 'temp' };
        navigate('dictate');
      } }),
      count ? el('button', { class: 'btn ghost', text: '清空选择', onclick: function () { state.screenData.selected = {}; render(); } }) : null
    ]));
    screen.appendChild(el('div', { class: 'tiny muted', style: 'margin-top:8px', text: '临时听写只记录统计，不更新记忆进度、不写错词本。' }));
    return screen;
  }

  /* ------------------------------------------------------------------- book */

  function renderBook(screen) {
    var book = store.loadBook();
    var words = Object.keys(book.words || {});
    var q = state.screenData.bookQuery || '';
    var filter = state.screenData.bookFilter || 'all';

    screen.appendChild(topbar('词本', words.length + ' 词'));
    var input = el('input', {
      class: 'input', placeholder: '搜索单词、释义或搭配', value: q,
      oninput: util.debounce(function () {
        state.screenData.bookQuery = this.value;
        state.bookShown = 0;   // a new query starts from the first page
        render();
      }, 250)
    });
    screen.appendChild(input);

    // Browsing filters live here rather than on the home screen, and each pill
    // carries its own count. The home row that used to hold these scrolled
    // horizontally, so the active filter could be off-screen while the page
    // quietly studied a subset. A count makes the effect of a filter visible
    // before it is tapped.
    var counts = { all: words.length, new: 0, learning: 0, mastered: 0, wrong: 0 };
    words.forEach(function (k) {
      var w = book.words[k];
      var b = sm2.bucket(w.progress);
      if (counts[b] != null) counts[b]++;
      if ((w.tags || []).length) counts.wrong++;
    });
    var chips = el('div', { class: 'chips' });
    [['all', '全部'], ['new', '新词'], ['learning', '学习中'], ['mastered', '已掌握'], ['wrong', '错词']].forEach(function (f) {
      var n = counts[f[0]];
      chips.appendChild(el('button', {
        class: 'chip' + (filter === f[0] ? ' on' : ''),
        // A zero-count filter is still tappable — the empty state explains
        // itself — but showing 0 up front saves the pointless tap.
        text: f[1] + ' ' + n,
        onclick: function () {
          state.screenData.bookFilter = f[0];
          state.bookShown = 0;   // a new filter starts from the first page
          render();
        }
      }));
    });
    screen.appendChild(chips);

    var list = merger.searchWords(book, q, { bucket: filter === 'all' ? null : filter, now: Date.now(), order: 'alpha' });
    if (!list.length) {
      screen.appendChild(el('div', { class: 'card pad empty' }, [el('div', { class: 'muted', text: '没有匹配的词' })]));
      return;
    }

    // Wrong words are grouped by cause: spelling slips vs meaning mix-ups.
    if (filter === 'wrong') {
      var spelling = list.filter(function (w) { return (w.tags || []).indexOf('拼写易错') >= 0; });
      var meaningMix = list.filter(function (w) { return (w.tags || []).indexOf('词义混淆') >= 0; });
      var other = list.filter(function (w) {
        return (w.tags || []).length && (w.tags || []).indexOf('拼写易错') < 0 && (w.tags || []).indexOf('词义混淆') < 0;
      });
      [
        ['📛 拼写易错', spelling],
        ['🔀 词义混淆', meaningMix],
        ['🏷️ 自定义标签', other]
      ].forEach(function (group) {
        if (!group[1].length) return;
        screen.appendChild(el('div', { class: 'small muted', style: 'margin:12px 2px 6px;font-weight:650', text: group[0] + ' · ' + group[1].length }));
        var wrap = el('div', { class: 'cardlist' });
        var shownGroup = group[1].slice(0, 100);
        var groupCap = capNotice(shownGroup.length, group[1].length, '个词');
        if (groupCap) wrap.appendChild(groupCap);
        shownGroup.forEach(function (w) { wrap.appendChild(renderWordRow(w)); });
        screen.appendChild(wrap);
      });
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
        el('button', { class: 'btn ghost', text: '导入 / 追加', onclick: function () { navigate('import'); } })
      ]));
      return;
    }

    // Progressive disclosure instead of a hard 300-item cut. A cap meant the
    // list was silently incomplete — with 306 words you could never see the last
    // six. Now everything is reachable: the first page renders eagerly and each
    // tap appends another page, so a large book still opens fast.
    var shown = Math.max(BOOK_PAGE, state.bookShown || BOOK_PAGE);
    var wrap = el('div', { class: 'cardlist' });
    list.slice(0, shown).forEach(function (w) {
      wrap.appendChild(renderWordRow(w));
    });
    screen.appendChild(wrap);
    if (list.length > shown) {
      screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
        el('button', {
          class: 'btn ghost block',
          text: '再显示 ' + Math.min(BOOK_PAGE, list.length - shown) + ' 个（已显示 ' + shown + ' / ' + list.length + '）',
          onclick: function () {
            state.bookShown = shown + BOOK_PAGE;
            render();
          }
        })
      ]));
      screen.appendChild(el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost sm', text: '显示全部 ' + list.length + ' 个', onclick: function () {
          state.bookShown = list.length;
          render();
        } })
      ]));
    }
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn soft', text: '手动新增', onclick: openAddWord }),
      el('button', { class: 'btn ghost', text: '导入 / 追加', onclick: function () { navigate('import'); } })
    ]));
    // Clearing the wordbook belongs HERE, not buried under "外观与危险操作" on
    // the data tab: someone swapping in a fresh word list looks for it next to
    // the import button. It was technically reachable before, but not findable.
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:8px' }, [
      el('button', { class: 'btn ghost sm', text: '清空词本，重新导入', onclick: confirmClear })
    ]));
  }

  function renderWordRow(w) {
    var b = sm2.bucket(w.progress);
    var badge = { new: 'new', learning: 'rev', mastered: 'ok' }[b];
    var label = { new: '新', learning: '学习中', mastered: '已掌握' }[b];
    return el('div', { class: 'rowcard', onclick: function () {
      navigate('word', { wordKey: util.wordKey(w.en) });
    } }, [
      el('div', { class: 'grow' }, [
        el('div', { class: 'head' }, [
          el('span', { class: 'en', text: w.en }),
          w.phonetic ? el('span', { class: 'ph', text: '/' + w.phonetic + '/' }) : null,
          el('span', { class: 'badge ' + badge, text: label })
        ]),
        el('div', { class: 'zh', text: (w.pos ? w.pos + ' ' : '') + (w.zh || '（无释义）') }),
        w.collo && w.collo.length ? el('div', { class: 'collo', text: w.collo.join(' · ') }) : null,
        w.tags && w.tags.length ? el('div', { class: 'tags' }, w.tags.map(function (t) {
          return el('span', { class: 'badge ' + (t === '拼写易错' || t === '词义混淆' ? 'err' : 'gray'), text: t });
        })) : null
      ]),
      el('button', { class: 'speak', onclick: function (e) {
        e.stopPropagation();
        speak(w.en);
      } }, [svgIcon('speak')])
    ]);
  }

  function screenWordDetail() {
    var book = store.loadBook();
    var w = book.words[state.screenData.wordKey];
    var screen = el('div', { class: 'screen narrow' });
    if (!w) {
      screen.appendChild(el('p', { class: 'muted', text: '词条不存在' }));
      return screen;
    }
    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '返回', onclick: function () { navigate(null); } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: w.en })
    ]));

    var fields = [
      ['phonetic', '音标', w.phonetic],
      ['pos', '词性', w.pos],
      ['zh', '释义', w.zh]
    ];
    var inputs = {};
    fields.forEach(function (f) {
      var inp = el('input', { class: 'input', value: f[2] || '' });
      inputs[f[0]] = inp;
      screen.appendChild(el('label', { class: 'field' }, [el('span', { text: f[1] }), inp]));
    });
    var colloInp = el('textarea', { class: 'input', style: 'min-height:90px', value: (w.collo || []).join('\n') });
    screen.appendChild(el('label', { class: 'field' }, [el('span', { text: '搭配（每行一条）' }), colloInp]));
    var tagsInp = el('input', { class: 'input', value: (w.tags || []).join(' · ') });
    screen.appendChild(el('label', { class: 'field' }, [el('span', { text: '标签（用 · 或 , 分隔）' }), tagsInp]));

    var info = el('div', { class: 'card pad small' }, [
      el('div', { class: 'kv' }, [
        el('span', { class: 'k', text: '状态' }),
        el('span', { class: 'v', text: { new: '新词', learning: '学习中', mastered: '已掌握' }[sm2.bucket(w.progress)] }),
        el('span', { class: 'k', text: '间隔' }),
        el('span', { class: 'v', text: util.formatInterval(w.progress, Date.now()) }),
        el('span', { class: 'k', text: '复习次数 / 失误' }),
        el('span', { class: 'v', text: (w.progress.reps || 0) + ' / ' + (w.progress.lapses || 0) }),
        el('span', { class: 'k', text: '导入批次' }),
        el('span', { class: 'v', text: (w.srcs || [w.src]).filter(Boolean).join(', ') })
      ])
    ]);
    screen.appendChild(info);

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn', text: '保存修改', onclick: function () {
        var tags = tagsInp.value.split(/[·,，;；\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
        var collo = colloInp.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
        var r = store.updateWord(w.en, {
          phonetic: inputs.phonetic.value.trim(),
          pos: inputs.pos.value.trim(),
          zh: inputs.zh.value.trim(),
          collo: collo,
          tags: tags
        }, Date.now());
        if (!r.ok) { showError(r.error || '保存失败'); return; }
        toast('已保存');
        navigate(null);
      } }),
      el('button', { class: 'btn ghost', onclick: function () { speak(w.en); } }, [svgIcon('speak'), '发音'])
    ]));
    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:10px' }, [
      el('button', { class: 'btn danger', text: '删除词条', onclick: function () {
        openSheet('删除「' + w.en + '」？', el('p', { class: 'small', text: '会同时删除它的学习进度，可在数据面板的「最近删除」恢复（保留最近 50 条）。' }), [
          el('button', { class: 'btn ghost', text: '取消', onclick: closeSheet }),
          el('button', { class: 'btn danger', text: '删除', onclick: function () {
            store.deleteWord(w.en, Date.now());
            closeSheet();
            toast('已删除');
            navigate(null);
          } })
        ]);
      } })
    ]));
    return screen;
  }

  function openAddWord() {
    var en = el('input', { class: 'input', placeholder: 'abandon（不含空格）' });
    var ph = el('input', { class: 'input', placeholder: 'əˈbændən（可空）' });
    var pos = el('input', { class: 'input', placeholder: 'v.（可空）' });
    var zh = el('input', { class: 'input', placeholder: '放弃；抛弃' });
    var collo = el('textarea', { class: 'input', style: 'min-height:70px', placeholder: 'abandon hope 放弃希望' });
    openSheet('手动新增词条', el('div', {}, [
      el('label', { class: 'field' }, [el('span', { text: '单词' }), en]),
      el('label', { class: 'field' }, [el('span', { text: '音标' }), ph]),
      el('label', { class: 'field' }, [el('span', { text: '词性' }), pos]),
      el('label', { class: 'field' }, [el('span', { text: '释义' }), zh]),
      el('label', { class: 'field' }, [el('span', { text: '搭配（每行一条）' }), collo])
    ]), [
      el('button', { class: 'btn ghost', text: '取消', onclick: closeSheet }),
      el('button', { class: 'btn', text: '添加', onclick: function () {
        var r = store.addWordManual({
          en: en.value.trim(), phonetic: ph.value.trim(), pos: pos.value.trim(), zh: zh.value.trim(),
          collo: collo.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean)
        }, Date.now());
        if (!r.ok) { showError(r.error || '添加失败'); return; }
        closeSheet();
        toast('已添加');
        render();
      } })
    ]);
  }

  /* ------------------------------------------------------------------- data */

  function renderData(screen) {
    var book = store.loadBook();
    var stats = store.loadStats();
    var now = Date.now();
    var words = Object.keys(book.words || {});
    var streaks = statsMod.streaks(stats, now);
    var days = statsMod.lastDays(stats, 14, now);
    var mastered = 0, learning = 0, fresh = 0, wrong = 0;
    words.forEach(function (k) {
      var p = book.words[k].progress;
      if (sm2.isMastered(p)) mastered++;
      else if (sm2.isLearning(p)) learning++;
      else fresh++;
      if ((book.words[k].tags || []).length) wrong++;
    });

    screen.appendChild(topbar('数据', '连续打卡 ' + streaks.current + ' 天'));
    screen.appendChild(el('div', { class: 'stat-grid' }, [
      stat('连续打卡', streaks.current, '天'),
      stat('最长连续', streaks.longest, '天'),
      stat('累计学习', streaks.totalDays, '天')
    ]));

    var chart = el('div', { class: 'card pad', style: 'margin-top:12px' });
    chart.appendChild(el('div', { class: 'split' }, [
      el('div', { class: 'grow', style: 'font-weight:650', text: '近 14 天做题量' }),
      el('div', { class: 'tiny muted', text: '正确率 <60% 标红' })
    ]));
    var maxAns = Math.max.apply(null, days.map(function (d) { return d.answered; }).concat([1]));
    var chartEl = el('div', { class: 'chart' });
    days.forEach(function (d) {
      var h = Math.max(2, Math.round((d.answered / maxAns) * 88));
      chartEl.appendChild(el('div', { class: 'col' }, [
        el('div', { class: 'bar' + (d.answered === 0 ? ' none' : (d.low ? ' low' : '')), style: 'height:' + h + 'px' }),
        el('div', { class: 'cap', text: d.date.slice(8) })
      ]));
    });
    chart.appendChild(chartEl);
    screen.appendChild(chart);

    screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px' }, [
      el('div', { style: 'font-weight:650', text: '分层进度' }),
      el('div', { class: 'kv', style: 'margin-top:8px' }, [
        el('span', { class: 'k', text: '新词' }), el('span', { class: 'v', text: String(fresh) }),
        el('span', { class: 'k', text: '学习中' }), el('span', { class: 'v', text: String(learning) }),
        el('span', { class: 'k', text: '已掌握' }), el('span', { class: 'v', text: String(mastered) }),
        el('span', { class: 'k', text: '错词' }), el('span', { class: 'v', text: wrong + ' / 30' })
      ])
    ]));

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn soft', onclick: function () { navigate('selfcheck'); } }, [svgIcon('health'), '数据自检']),
      el('button', { class: 'btn ghost', text: '备份与恢复', onclick: openBackups }),
      el('button', { class: 'btn ghost', text: '导出', onclick: openExport }),
      el('button', { class: 'btn ghost', text: '最近删除', onclick: openDeleted })
    ]));

    var imports = (book.imports || []).slice().reverse().slice(0, 8);
    var impBox = el('div', { class: 'card pad', style: 'margin-top:12px' }, [
      el('div', { style: 'font-weight:650', text: '导入历史' })
    ]);
    if (!imports.length) impBox.appendChild(el('div', { class: 'muted small', text: '还没有导入记录' }));
    imports.forEach(function (r) {
      impBox.appendChild(el('div', { class: 'checkline' }, [
        el('div', { class: 'body' }, [
          el('div', { class: 'small', text: r.id }),
          el('div', { class: 'tiny muted', text: (r.at || '').slice(0, 19).replace('T', ' ') + ' · ' + (r.mode || 'dict') + ' · 新增 ' + (r.added || 0) + ' 更新 ' + (r.updated || 0) + (r.trimmed ? ' 截断 ' + r.trimmed : '') + (r.errors ? ' 跳过 ' + r.errors : '') })
        ]),
        el('button', { class: 'chip', text: '筛选', onclick: function () {
          state.screenData.bookFilter = 'all';
          state.screenData.bookQuery = '';
          state.screenData.bookSrc = r.id;
          goTab('book');
        } })
      ]));
    });
    screen.appendChild(impBox);
    return screen;
  }

  function screenSelfCheck() {
    var c = store.selfCheck();
    var screen = el('div', { class: 'screen narrow' });
    screen.appendChild(el('header', { class: 'topbar' }, [
      el('button', { class: 'btn ghost sm', text: '返回', onclick: function () { navigate(null); } }),
      el('div', { class: 'grow center', style: 'font-weight:650', text: '数据自检' })
    ]));

    // Storage write probe: proves the bridge can actually persist before the
    // user trusts an import. This is the check that would have caught the
    // "Method not found" failure immediately.
    var probeBox = el('div', { class: 'card pad', style: 'margin-bottom:12px' },
      [el('div', { class: 'muted small', text: '存储读写探测…' })]);
    screen.appendChild(probeBox);
    store.adapter.selfTest ? (function () {
      var r = store.adapter.selfTest();
      // Writing is what decides whether an import survives; a failing list()
      // only affects backup enumeration and must not claim writes are broken.
      var writeOk = r.writeText && r.readText;
      var allOk = writeOk && r.delete && r.stat && r.list;
      probeBox.style.background = allOk ? 'var(--ok-soft)' : (writeOk ? 'var(--warn-soft)' : 'var(--danger-soft)');
      probeBox.style.borderColor = allOk ? 'var(--ok)' : (writeOk ? 'var(--warn)' : 'var(--danger)');
      clear(probeBox);
      probeBox.appendChild(el('div', {
        style: 'font-weight:650;color:' + (allOk ? 'var(--ok)' : (writeOk ? 'var(--warn)' : 'var(--danger)')),
        text: allOk ? '✅ 存储读写正常（写入能真正落盘）'
          : (writeOk ? '⚠️ 写入正常，但部分读取功能异常（导入仍可保存）' : '❌ 存储写入失败，导入不会保存')
      }));
      probeBox.appendChild(el('div', { class: 'tiny', style: 'margin-top:4px;color:var(--muted)',
        text: 'write ' + (r.writeText ? '✓' : '✗') + ' · read ' + (r.readText ? '✓' : '✗') +
              ' · delete ' + (r.delete ? '✓' : '✗') + ' · stat ' + (r.stat ? '✓' : '✗') +
              ' · list ' + (r.list ? '✓' : '✗') }));
      if (r.firstError) {
        probeBox.appendChild(el('div', { class: 'tiny', style: 'color:var(--danger);margin-top:4px', text: '错误：' + r.firstError }));
      }
    })() : probeBox.appendChild(el('div', { class: 'tiny muted', text: '当前为浏览器存储，无原生探测' }));

    var rows = [
      ['词条数', c.words],
      ['进度条数', c.progress],
      ['缺进度', c.missingProgress.length],
      ['错词数', c.wrong + ' / 30'],
      ['导入历史', c.imports],
      ['听写历史', c.sessions],
      ['学习天数', c.days],
      ['最近删除', c.deleted],
      ['备份', c.backups + ' 份 / ' + util.formatBytes(c.backupBytes)],
      ['词本大小', util.formatBytes(c.sizes['wordbook.json'] ? c.sizes['wordbook.json'].size : 0)],
      ['统计大小', util.formatBytes(c.sizes['stats.json'] ? c.sizes['stats.json'].size : 0)],
      ['可用空间', c.freeBytes > 0 ? util.formatBytes(c.freeBytes) : '未知'],
      ['内置音频', c.audioFiles + ' 个（按需 TTS）'],
      ['存储适配器', c.adapter]
    ];
    var kv = el('div', { class: 'card pad' }, [el('div', { class: 'kv' }, rows.map(function (r) {
      return [el('span', { class: 'k', text: r[0] }), el('span', { class: 'v', text: String(r[1]) })];
    }).reduce(function (a, b) { return a.concat(b); }, []))]);
    screen.appendChild(kv);
    if (!c.ok) {
      screen.appendChild(el('div', { class: 'card pad', style: 'margin-top:12px;background:var(--danger-soft)' }, [
        el('div', { class: 'small', style: 'color:var(--danger)', text: '发现 ' + c.missingProgress.length + ' 个词条缺进度：' + c.missingProgress.join('、') })
      ]));
    }
    var log = state.errorLog || [];
    if (log.length) {
      var logBox = el('details', { class: 'fold' }, [
        el('summary', { text: '最近错误 ' + log.length + ' 条（排查用，可复制）' }),
        el('pre', { class: 'pre', style: 'background:var(--bg);padding:10px;border-radius:8px;max-height:220px;overflow:auto;margin-top:8px', text: log.slice(-20).join('\n') })
      ]);
      screen.appendChild(logBox);
    }

    screen.appendChild(el('div', { class: 'btn-row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn ghost', text: '重新检查', onclick: function () { render(); } }),
      log.length ? el('button', { class: 'btn ghost', text: '复制错误日志', onclick: function () { copy(log.join('\n')); } }) : null
    ]));
    return screen;
  }

  function openBackups() {
    var list = store.listBackups();
    var body = el('div', {});
    if (!list.length) body.appendChild(el('p', { class: 'muted small', text: '还没有备份。导入前会自动备份。' }));
    list.forEach(function (b) {
      body.appendChild(el('div', { class: 'checkline' }, [
        el('div', { class: 'body' }, [
          el('div', { class: 'small', text: b.name }),
          el('div', { class: 'tiny muted', text: util.formatBytes(b.size) })
        ]),
        el('button', { class: 'btn ghost sm', text: '恢复', onclick: function () {
          openSheet('恢复此备份？', el('p', { class: 'small', text: '当前词本会先自动快照，可从备份列表回退。\n\n' + b.name }), [
            el('button', { class: 'btn ghost', text: '取消', onclick: closeSheet }),
            el('button', { class: 'btn', text: '恢复', onclick: function () {
              var r = store.restoreBackup(b.name);
              closeSheet();
              if (!r.ok) { showError(r.error || '恢复失败'); return; }
              toast('已恢复');
              render();
            } })
          ]);
        } })
      ]));
    });
    openSheet('备份（保留 7 份 / 50MB）', body, [el('button', { class: 'btn ghost', text: '关闭', onclick: closeSheet })]);
  }

  function openExport() {
    openSheet('导出', el('div', {}, [
      el('p', { class: 'small muted', text: 'JSON 含进度与导入历史，用于迁移；CSV / 文本便于再喂给 AI。' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', text: 'JSON 备份', onclick: function () { doExport('json'); } }),
        el('button', { class: 'btn ghost', text: 'CSV', onclick: function () { doExport('csv'); } }),
        el('button', { class: 'btn ghost', text: '词典式文本', onclick: function () { doExport('txt'); } })
      ])
    ]), [el('button', { class: 'btn', text: '关闭', onclick: closeSheet })]);
  }

  function doExport(kind) {
    var r = store.exportAll(kind, Date.now());
    if (!r.ok) { showError('导出失败'); return; }
    var name = 'moci-' + util.localDateKey(Date.now()) + '.' + r.ext;
    if (native && bridge) {
      var rel = 'export/' + name;
      var w = store.adapter.write(rel, r.text);
      if (w && w.ok === false) { showError('写入导出文件失败'); return; }
      bridge.saveFile(rel, name, r.mime).then(function (res) {
        if (!res || !res.ok) { if (res && res.error !== 'cancelled') showError(res.error || '保存失败'); return; }
        closeSheet();
        toast('已保存');
      });
      return;
    }
    copy(r.text);
    closeSheet();
  }

  function openDeleted() {
    var d = store.loadDeleted();
    var body = el('div', {});
    if (!d.items.length) body.appendChild(el('p', { class: 'muted small', text: '没有最近删除的词。' }));
    d.items.slice().reverse().forEach(function (item) {
      var idx = d.items.indexOf(item);
      body.appendChild(el('div', { class: 'checkline' }, [
        el('div', { class: 'body' }, [
          el('div', { class: 'small', style: 'font-weight:600', text: item.word.en }),
          el('div', { class: 'tiny muted', text: (item.word.zh || '（无释义）') + ' · ' + (item.at || '').slice(0, 10) })
        ]),
        el('button', { class: 'btn ghost sm', text: '恢复', onclick: function () {
          var r = store.restoreDeleted(idx);
          if (!r.ok) { showError(r.error || '恢复失败'); return; }
          toast('已恢复');
          closeSheet();
          render();
        } })
      ]));
    });
    openSheet('最近删除（50 条）', body, [el('button', { class: 'btn ghost', text: '关闭', onclick: closeSheet })]);
  }

  /* --------------------------------------------------------------- settings */

  function renderSettings(screen) {
    screen.appendChild(topbar('设置', '数据只存本机'));
    var s = store.loadSettings();

    // AI
    // Saved values only. Unconfigured fields show a grey example instead of
    // pre-filling a real-looking URL/model, which made it impossible to tell
    // whether the app was already configured.
    var savedBase = getPref('baseUrl', '');
    var savedModel = getPref('model', '');
    var baseUrl = el('input', {
      class: 'input', value: savedBase,
      placeholder: 'https://your-gateway.example.com/v1'
    });
    var model = el('input', {
      class: 'input', value: savedModel,
      placeholder: 'deepseek-v41-flash 或 Qwen3.8-Flash-Next'
    });
    var apiKey = el('input', { class: 'input', type: 'password', value: getPref('apiKey', ''), placeholder: 'sk-... 只保存在本机' });
    var keyVisible = false;
    var eye = el('button', {
      class: 'btn ghost sm', type: 'button', text: '👁 显示', style: 'flex:0 0 auto',
      onclick: function () {
        keyVisible = !keyVisible;
        apiKey.type = keyVisible ? 'text' : 'password';
        eye.textContent = keyVisible ? '🙈 隐藏' : '👁 显示';
      }
    });
    var insecure = el('input', { type: 'checkbox', checked: getPrefBool('allowInsecureHttp', false) });
    var configured = !!(savedBase && savedModel && getPref('apiKey', ''));
    var aiCard = el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: '拍照批改（唯一 AI 用途）' }),
      el('div', { class: 'tiny', style: 'color:' + (configured ? 'var(--ok)' : 'var(--muted)') + ';margin-top:2px', text: configured ? '✓ 已配置，可使用手写拍照批改' : '未配置。灰色文字是示例，不是你已有的设置' }),
      el('label', { class: 'field' }, [el('span', { text: '网关地址 BASE_URL' }), baseUrl]),
      el('label', { class: 'field' }, [el('span', { text: '模型' }), model]),
      el('label', { class: 'field' }, [el('span', { text: 'API Key' }), apiKey]),
      el('div', { class: 'row', style: 'margin-top:6px;gap:8px' }, [eye]),
      el('label', { class: 'checkline' }, [insecure, el('div', { class: 'body' }, [el('div', { class: 'small', text: '允许 HTTP（不安全）' })])]),
      el('div', { class: 'btn-row', style: 'margin-top:8px' }, [
        el('button', { class: 'btn soft sm', text: '保存', onclick: function () {
          setPref('baseUrl', baseUrl.value.trim());
          setPref('model', model.value.trim());
          setPref('apiKey', apiKey.value.trim());
          setPrefBool('allowInsecureHttp', insecure.checked);
          toast('已保存');
        } }),
        el('button', { class: 'btn ghost sm', text: '清除 Key', onclick: function () {
          setPref('apiKey', '');
          apiKey.value = '';
          toast('已清除');
        } }),
        el('button', { class: 'btn ghost sm', text: '测试连接', onclick: function () { testConnection(); } })
      ])
    ]);
    screen.appendChild(aiCard);

    var engines = [];
    var ttsStatus = null;
    if (native && bridge) {
      ttsStatus = nativeParse(root.MociNative.ttsStatus(), null);
      var eo = nativeParse(root.MociNative.ttsEngines(), null);
      engines = (eo && eo.items) || [];
    }
    var engineChips = el('div', { class: 'chips' });
    engineChips.appendChild(el('button', { class: 'chip' + (!getPref('ttsEngine', '') ? ' on' : ''), text: '系统默认', onclick: function () {
      setPref('ttsEngine', '');
      if (native) { try { root.MociNative.ttsSetEngine(''); } catch (e) { } }
      toast('已切换');
      render();
    } }));
    engines.forEach(function (e) {
      engineChips.appendChild(el('button', { class: 'chip' + (getPref('ttsEngine', '') === e.pkg ? ' on' : ''), text: e.label, onclick: function () {
        setPref('ttsEngine', e.pkg);
        if (native) { try { root.MociNative.ttsSetEngine(e.pkg); } catch (e) { } }
        toast('已切换');
        render();
      } }));
    });

    var rate = el('input', { class: 'input', type: 'range', min: '0.3', max: '1.6', step: '0.1', value: String(state.speechRate) });
    rate.addEventListener('change', function () {
      saveSettings({ speechRate: Number(rate.value) });
      toast('语速 ' + rate.value);
      render();
    });
    var accent = getPref('ttsAccent', 'us');
    var accentChips = el('div', { class: 'chips' }, [
      el('button', { class: 'chip' + (accent === 'us' ? ' on' : ''), text: '美音 en-US（默认）', onclick: function () {
        setPref('ttsAccent', 'us');
        state.speechAccent = 'us';
        if (native) { try { root.MociNative.ttsSetAccent('us'); } catch (e) { } }
        toast('已切换美音');
        render();
      } }),
      el('button', { class: 'chip' + (accent !== 'us' ? ' on' : ''), text: '英音 en-GB', onclick: function () {
        setPref('ttsAccent', 'uk');
        state.speechAccent = 'uk';
        if (native) { try { root.MociNative.ttsSetAccent('uk'); } catch (e) { } }
        toast('已切换英音');
        render();
      } })
    ]);
    var auto = el('input', { type: 'checkbox', checked: state.autoSpeak });
    auto.addEventListener('change', function () { saveSettings({ autoSpeak: auto.checked }); });
    var swipeOn = el('input', { type: 'checkbox', checked: state.studyGestures });
    swipeOn.addEventListener('change', function () {
      saveSettings({ studyGestures: swipeOn.checked });
      render();
    });
    var voiceSource = el('div', { class: 'chips' }, [
      el('button', { class: 'chip' + (state.voiceSource !== 'system' ? ' on' : ''), text: '真人发音（默认）', onclick: function () { saveSettings({ voiceSource: 'human' }); render(); } }),
      el('button', { class: 'chip' + (state.voiceSource === 'system' ? ' on' : ''), text: '系统 TTS', onclick: function () { saveSettings({ voiceSource: 'system' }); render(); } })
    ]);
    var voiceCard = el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: '发音' }),
      ttsStatus ? el('div', {
        class: 'tiny',
        style: 'margin-top:4px;color:' + (!ttsStatus.ready ? 'var(--danger)' : (ttsStatus.english ? 'var(--ok)' : 'var(--warn)')),
        text: !ttsStatus.ready
          ? '语音引擎启动失败。点「试听」会重试一次；仍无声请点「打开系统 TTS 设置」安装英语语音数据'
          : (ttsStatus.english
            ? '英语语音已就绪（按「试听」确认真实出声）'
            : '引擎未明确报告英语支持，但通常仍可发音。点「试听」验证')
      }) : null,
      ttsStatus && !ttsStatus.ready && engines.length === 0 ? el('div', {
        class: 'tiny', style: 'margin-top:2px;color:var(--danger)',
        text: '未检测到任何 TTS 引擎。请先安装系统语音服务（如 Google 文字转语音 / 手机自带语音引擎）'
      }) : null,
      el('div', { class: 'small muted', style: 'margin-top:10px', text: '发音来源' }),
      voiceSource,
      el('div', { class: 'small muted', style: 'margin-top:6px', text: 'TTS 引擎' }),
      engineChips,
      el('div', { class: 'small muted', style: 'margin-top:6px', text: '口音（引擎支持时生效）' }),
      accentChips,
      el('div', { class: 'btn-row', style: 'margin-top:6px' }, [
        el('button', { class: 'btn ghost sm', text: '试听', onclick: function () { speak('abandon'); } }),
        el('button', { class: 'btn ghost sm', text: '发音诊断', onclick: function () { showTtsDiagnostics(); } }),
        el('button', { class: 'btn ghost sm', text: '打开系统 TTS 设置', onclick: function () {
          if (native) { try { root.MociNative.ttsOpenSettings(); } catch (e) { } }
          else toast('仅 App 内可用');
        } })
      ]),
      el('label', { class: 'field' }, [el('span', { text: '语速 ' + state.speechRate }), rate]),
      el('label', { class: 'checkline' }, [auto, el('div', { class: 'body' }, [el('div', { class: 'small', text: '学习卡翻面自动发音' })])]),
      el('label', { class: 'checkline' }, [swipeOn, el('div', { class: 'body' }, [
        el('div', { class: 'small', text: '学习卡手势：左右滑动换词、点卡片翻面' }),
        el('div', { class: 'tiny muted', text: '关掉后只能用下方按钮，适合误触频繁或使用读屏时。' })
      ])]),
      el('div', { class: 'tiny muted', style: 'margin-top:8px', text:
        '真人发音：第一次听到某个词时用系统语音先出声，同时后台下载真人录音并缓存；' +
        '之后同一个词直接播放本地录音，断网也能听。' }),
      el('div', { class: 'tiny muted', style: 'margin-top:4px', text:
        '单词都有真人录音；部分短语词典里没有录音，会自动改用在线语音合成，' +
        '仍然比系统引擎自然，并同样缓存到本地。' }),
      el('div', { class: 'tiny', style: 'color:var(--muted)', text:
        '真人发音会把单词文本发送到在线发音服务以取得音频；若希望完全不联网，请选「系统 TTS」。' }),
      audioStorageRow()
    ]);
    screen.appendChild(voiceCard);

    var theme = el('div', { class: 'chips' }, ['auto', 'light', 'dark'].map(function (t) {
      return el('button', { class: 'chip' + (s.theme === t ? ' on' : ''), text: { auto: '跟随系统', light: '浅色', dark: '深色' }[t], onclick: function () {
        saveSettings({ theme: t });
        render();
      } });
    }));

    var goalChips = el('div', { class: 'chips' }, [5, 15, 30].map(function (n) {
      return el('button', {
        class: 'chip' + ((Number(s.dailyGoal) || 15) === n ? ' on' : ''),
        text: n + ' 张',
        onclick: function () { saveSettings({ dailyGoal: n }); toast('每组 ' + n + ' 张'); render(); }
      });
    }));
    var newChips = el('div', { class: 'chips' }, [3, 5, 7, 10].map(function (n) {
      return el('button', {
        class: 'chip' + ((Number(s.newPerDay) || 7) === n ? ' on' : ''),
        text: n + ' 个',
        onclick: function () { saveSettings({ newPerDay: n }); toast('每日新词 ' + n + ' 个'); render(); }
      });
    }));

    screen.appendChild(el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: '学习节奏' }),
      el('div', { class: 'small muted', style: 'margin-top:8px', text: '每组卡片数（含复习 + 新词）' }),
      goalChips,
      el('div', { class: 'small muted', style: 'margin-top:6px', text: '每日新词' }),
      newChips,
      el('div', { class: 'tiny muted', style: 'margin-top:6px', text: '留一些旧词给复习，新词太多会学不完。' })
    ]));

    screen.appendChild(el('div', { class: 'card pad', style: 'border-color:var(--warn);background:var(--warn-soft)' }, [
      el('div', { class: 'small', style: 'color:var(--warn);font-weight:650', text: '⚠️ 卸载前请先导出备份' }),
      el('div', { class: 'tiny', style: 'color:var(--warn);margin-top:4px', text: '词本和进度只存在本机 App 私有目录，卸载即全部删除。每天首次打开会自动生成一份 daily 备份，但备份也在同一目录。' }),
      el('div', { class: 'btn-row', style: 'margin-top:8px' }, [
        el('button', { class: 'btn soft sm', text: '导出 JSON 备份', onclick: function () { doExport('json'); } }),
        el('button', { class: 'btn ghost sm', text: '查看备份列表', onclick: openBackups })
      ])
    ]));

    screen.appendChild(el('div', { class: 'card pad' }, [
      el('div', { style: 'font-weight:650', text: '外观' }),
      el('div', { style: 'margin-top:8px' }, [theme]),
      el('div', { class: 'btn-row', style: 'margin-top:10px' }, [
        el('button', { class: 'btn ghost', text: '查看提示词模板', onclick: showTemplate })
      ])
    ]));

    // Brand footer. "默词" alone never told anyone the app is called MociCi, so
    // the Latin name and version live here, where users look for app info.
    var ver = '';
    try {
      ver = (root.MociNative && root.MociNative.platform)
        ? (nativeParse(root.MociNative.platform(), {}) || {}).version || ''
        : '';
    } catch (e) { }
    screen.appendChild(el('div', { class: 'brand-footer' }, [
      appMark(28),
      el('div', {}, [
        el('div', { class: 'brand-name', text: 'MociCi' }),
        el('div', { class: 'brand-sub', text: '默词 · 离线优先的自建词本' + (ver ? ' · v' + ver : '') })
      ])
    ]));
    return screen;
  }

  function confirmClear() {
    openSheet('清空全部数据？', el('div', {}, [
      el('p', { class: 'small', text: '将清空词本、学习进度、统计和最近删除，设置项保留。清空前会自动备份一份，可在备份列表恢复。' })
    ]), [
      el('button', { class: 'btn ghost', text: '取消', onclick: closeSheet }),
      el('button', { class: 'btn danger', text: '确认清空', onclick: function () {
        var r = store.clearAll();
        if (!r.ok) { showError(r.error || '清空失败'); return; }
        closeSheet();
        toast('已清空，备份：' + (r.backup || '已生成'));
        goTab('home');
      } })
    ]);
  }

  /**
   * Reports what the engine actually says, instead of leaving the user to guess
   * why nothing is audible. Attempts a real utterance so a stale status code
   * cannot masquerade as a working setup.
   */
  function showTtsDiagnostics() {
    if (!native || !bridge) { toast('浏览器调试请用系统语音'); return; }
    var st = {};
    var engines = [];
    var speakResult = null;
    try { st = nativeParse(root.MociNative.ttsStatus(), {}) || {}; } catch (e) { st = { error: String(e.message || e) }; }
    try {
      var eo = nativeParse(root.MociNative.ttsEngines(), null);
      engines = (eo && eo.items) || [];
    } catch (e) { }
    try { speakResult = nativeParse(bridge.ttsSpeak('test', state.speechRate), null); } catch (e2) {
      speakResult = { ok: false, error: String(e2.message || e2) };
    }

    var langName = { '-1': 'LANG_MISSING_DATA（缺少语音数据）', '-2': 'LANG_NOT_SUPPORTED（不支持该语言）' };
    var rows = [
      ['引擎已初始化', st.ready ? '是' : '否'],
      ['语言状态', langName[String(st.langStatus)] || ('正常 (' + st.langStatus + ')')],
      ['当前引擎', st.engine ? st.engine : '系统默认'],
      ['系统默认引擎', st.defaultEngine || '未知'],
      ['可用引擎数', engines.length + ' 个'],
      ['当前音色', st.voice ? st.voice : '引擎默认'],
      ['英语音色数', (st.voiceCount || 0) + ' 个'],
      ['最近错误', st.error || '无'],
      ['试朗读', (speakResult && speakResult.ok)
        ? (speakResult.spoken === false ? '调用了但未发声' : '已提交')
        : ('失败：' + ((speakResult && speakResult.error) || '未知'))],
      ['Android 版本', 'API ' + (st.sdk || '?')]
    ];

    var body = el('div', {});
    rows.forEach(function (r) {
      body.appendChild(el('div', { class: 'checkline' }, [
        el('div', { class: 'grow small muted', text: r[0] }),
        el('div', { class: 'small', style: 'text-align:right;max-width:60%;word-break:break-all', text: String(r[1]) })
      ]));
    });
    if (!engines.length) {
      body.appendChild(el('div', { class: 'tiny', style: 'color:var(--danger);margin-top:8px', text:
        '未检测到任何 TTS 引擎。请到系统设置 → 无障碍/文字转语音 安装一个语音引擎（如 Google 文字转语音）。' }));
    } else if (!st.ready) {
      body.appendChild(el('div', { class: 'tiny', style: 'color:var(--danger);margin-top:8px', text:
        '引擎存在但初始化失败。常见原因：语音数据未下载、引擎被系统休眠、或该引擎不支持英语。' }));
    }
    openSheet('发音诊断', body, [
      el('button', { class: 'btn ghost', text: '关闭', onclick: closeSheet }),
      el('button', { class: 'btn', text: '复制结果', onclick: function () {
        copy(rows.map(function (r) { return r[0] + ': ' + r[1]; }).join('\n'));
        toast('已复制');
      } })
    ]);
  }

  /**
   * Read-only reachability probe used to locate a 403.
   * Calls back with true (reachable), false (blocked) or null (inconclusive).
   */
  function probeGatewayModels(base, cb) {
    if (!native || !bridge || !bridge.httpGetJson) { cb(null); return; }
    var done = false;
    var finish = function (v) { if (!done) { done = true; cb(v); } };
    try {
      bridge.httpGetJson(base + '/models').then(function (r) {
        if (!r) { finish(null); return; }
        if (r.ok) { finish(true); return; }
        // Same empty 403 as the POST ⇒ the block is in front of the gateway.
        finish(r.status === 403 && !r.body);
      });
    } catch (e) { finish(null); }
    setTimeout(function () { finish(null); }, 12000);
  }

  function testConnection() {
    if (!native || !bridge) { toast('浏览器调试请直接在终端测试'); return; }
    var key = getPref('apiKey', '');
    if (!key) { toast('先保存 API Key'); return; }
    var base = getPref('baseUrl', 'https://llm.ujn.edu.cn/v1').replace(/\/+$/, '');
    var model = getPref('model', 'deepseek-v41-flash');
    toast('正在测试…');
    // Reasoning models spend tokens thinking BEFORE emitting any content. A tiny
    // budget (8) is exhausted by the reasoning pass, which the gateway reports as
    // "思考过程耗尽了全部输出预算" — or, on some models, hangs until the timeout.
    // Give the probe enough room to finish thinking and answer.
    bridge.httpPost(base + '/chat/completions', JSON.stringify({
      model: model,
      messages: [{ role: 'user', content: '回复 OK' }],
      max_tokens: 2048,
      temperature: 0
    })).then(function (r) {
      if (r && r.ok) { toast('连接成功'); return; }
      var status = r && r.status;
      var msg = (r && r.error) || ('HTTP ' + status);
      var detail = '';
      try {
        var body = JSON.parse(r.body || '{}');
        if (body.error && body.error.message) detail = body.error.message;
        else if (body.detail) detail = String(body.detail);
        else if (body.message) detail = String(body.message);
      } catch (e) { }
      if (detail) msg = detail;

      // 401/403 from the gateway itself always carries a JSON explanation
      // ("API Token 无效或已吊销"). An empty 403 body therefore did NOT come from
      // the gateway — it was produced by something in between (campus network,
      // carrier, or a WAF), which no client-side setting can fix. Say so instead
      // of showing a bare "HTTP 403" that looks like a key problem.
      if (status === 403 && !detail) {
        // Prove where the block comes from instead of guessing. /models is a
        // trivial read-only endpoint: if IT is also refused, the block sits in
        // front of the gateway (campus network / carrier / WAF) and no app
        // setting can fix it. If it succeeds, the path is fine and the problem
        // is specific to the request.
        var who = [];
        if (r && r.server) who.push('Server: ' + r.server);
        probeGatewayModels(base, function (ok) {
          if (ok === false) {
            showError('网关拒绝访问（HTTP 403，响应体为空）。' +
              '自检结果：连只读的 /models 也被拒绝，说明请求在到达网关前就被挡下了，' +
              '与 API Key、模型名无关。' +
              '校内 API 通常只允许校园网访问：请连接校园 WiFi 或学校 VPN 后再试' +
              '（手机流量的公网 IP 不在校内白名单里）。' +
              (who.length ? '［' + who.join('，') + '］' : ''));
          } else if (ok === true) {
            showError('网关可达，但该请求被拒（HTTP 403）。' +
              '自检结果：/models 正常，说明不是网络问题，可能是模型名或权限受限。' +
              '请到 /models 确认可用模型后再试。模型：' + model);
          } else {
            showError('请求被拒绝（HTTP 403，响应体为空）。' +
              '可能是网络层拦截或网关权限限制，请换网络重试。' +
              (who.length ? '［' + who.join('，') + '］' : ''));
          }
        });
        return;
      }
      if (status === 401) {
        showError('API Key 无效或已过期（HTTP 401）：' + (detail || '请到设置页检查 Key'));
        return;
      }
      // 404/400 usually means the model id does not exist on this gateway.
      showError('测试失败：' + msg + '（模型：' + model + '，HTTP ' + (status || '?') + '）');
    });
  }

  /**
   * Preference accessors.
   *
   * Every MociNative method returns a JSON *string* such as
   * {"ok":true,"value":"sk-..."}. Reading it directly made getPref() return the
   * whole envelope and getPrefBool() return `true` for every key, because a
   * non-empty string is always truthy. Both are parsed here.
   */
  function getPref(k, def) {
    if (native) {
      try {
        var r = nativeParse(root.MociNative.prefGet(k), null);
        if (r && r.ok && typeof r.value === 'string' && r.value !== '') return r.value;
      } catch (e) { }
    }
    return def;
  }
  function setPref(k, v) {
    if (!native) return;
    try { root.MociNative.prefSet(k, v); } catch (e) { showError('保存设置失败：' + (e.message || e)); }
  }
  function getPrefBool(k, def) {
    if (native) {
      try {
        var r = nativeParse(root.MociNative.prefGetBool(k, !!def), null);
        if (r && r.ok) return !!r.value;
      } catch (e) { }
    }
    return def;
  }
  function setPrefBool(k, v) {
    if (!native) return;
    try { root.MociNative.prefSetBool(k, !!v); } catch (e) { showError('保存设置失败：' + (e.message || e)); }
  }

  /* ------------------------------------------------------------------- boot */

  function boot() {
    var shell = $('#app');
    if (!shell) {
      shell = el('div', { class: 'app', id: 'app' });
      document.body.appendChild(shell);
    }
    shell.className = 'app';
    document.body.appendChild(el('div', { class: 'toast', id: 'toast' }));
    var bar = el('div', { class: 'errbar', id: 'errbar' }, [
      el('div', { class: 'msg' }),
      el('div', { class: 'acts' }, [
        el('button', { class: 'plain', text: '忽略', onclick: dismissError }),
        el('button', { text: '复制', onclick: function () { copy(state.lastError || ''); } })
      ])
    ]);
    document.body.appendChild(bar);

    root.onerror = function (msg, src, line, col, err) {
      showError('脚本错误：' + msg + ' (' + (src || '') + ':' + line + ':' + col + ')');
      return false;
    };
    root.addEventListener('unhandledrejection', function (e) {
      var r = e && e.reason;
      showError('未处理异常：' + (r && r.message ? r.message : String(r)));
    });

    loadSettings();
    render();

    // One snapshot per day, independent of imports: an accidental uninstall
    // wipes private storage, so a fresh daily copy must already exist.
    try { store.dailyBackup(Date.now()); } catch (e) { /* backup is best-effort */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  root.MociApp = {
    store: store,
    state: state,
    navigate: navigate,
    render: render,
    speak: speak,
    copy: copy,
    // Rendering helpers are exposed so DOM-level tests can assert what the user
    // actually sees (the POS layout regression was invisible to string tests).
    appendMeaningBlock: appendMeaningBlock
  };
})(typeof self !== 'undefined' ? self : this);
