// Port of MultiSub/Shared/Lexicon.swift: English stopwords, CEFR levels,
// naive lemmatisation, and the annotate-mode candidate filter.
//
// The two word lists (data/stopwords-en.txt, data/cefr-wordlist-en.txt) are
// loaded once, lazily: ensureLoaded() fetches them through
// chrome.runtime.getURL in the extension, or reads them from disk in Node.
// initFromText(stopwordsText, cefrText) sets them directly for tests.
//
// globalThis.MSLexicon + module.exports.
(function (root) {
  'use strict';

  const levels = Object.freeze(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']);

  function rank(level) {
    const i = levels.indexOf(String(level == null ? '' : level).toUpperCase());
    return i < 0 ? null : i;
  }

  // ---------------------------------------------------------------------------
  // Word lists
  // ---------------------------------------------------------------------------
  let stopwords = new Set();
  let cefrWordlist = new Map();
  let loaded = false;
  let loading = null;

  // String.trimmingCharacters(in: .whitespaces): spaces and tabs, not newlines.
  const trimSpaces = (s) => s.replace(/^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu, '');

  function parseStopwords(text) {
    const out = new Set();
    for (const line of String(text || '').split('\n')) {
      if (!line) continue;
      const w = trimSpaces(line.replace(/\r$/, '')).toLowerCase();
      if (w) out.add(w);
    }
    return out;
  }

  // `word<TAB>LEVEL`; lines without exactly one tab-separated pair are skipped.
  function parseCefr(text) {
    const out = new Map();
    for (const raw of String(text || '').split('\n')) {
      if (!raw) continue;
      const line = raw.replace(/\r$/, '');
      const parts = line.split('\t').filter((p) => p.length > 0);
      if (parts.length !== 2) continue;
      out.set(trimSpaces(parts[0]).toLowerCase(), trimSpaces(parts[1]).toUpperCase());
    }
    return out;
  }

  function initFromText(stopwordsText, cefrText) {
    stopwords = parseStopwords(stopwordsText);
    cefrWordlist = parseCefr(cefrText);
    loaded = true;
    loading = null;
  }

  async function readResource(name) {
    const chromeApi = root.chrome;
    if (chromeApi && chromeApi.runtime && typeof chromeApi.runtime.getURL === 'function' && typeof root.fetch === 'function') {
      const res = await root.fetch(chromeApi.runtime.getURL('data/' + name + '.txt'));
      if (!res.ok) throw new Error('failed to load ' + name + ' (' + res.status + ')');
      return res.text();
    }
    if (typeof require === 'function' && typeof __dirname === 'string') {
      const fs = require('fs');
      const path = require('path');
      return fs.readFileSync(path.join(__dirname, '..', 'data', name + '.txt'), 'utf8');
    }
    throw new Error('no way to load ' + name);
  }

  /** Loads both lists once; later calls resolve immediately. */
  function ensureLoaded(loader) {
    if (loaded) return Promise.resolve();
    if (loading) return loading;
    const read = typeof loader === 'function' ? loader : readResource;
    loading = Promise.all([read('stopwords-en'), read('cefr-wordlist-en')])
      .then(([s, c]) => { initFromText(s, c); })
      .catch((e) => { loading = null; throw e; });
    return loading;
  }

  function isLoaded() { return loaded; }

  function isStopword(word) {
    return stopwords.has(String(word).toLowerCase());
  }

  // ---------------------------------------------------------------------------
  // Morphology
  // ---------------------------------------------------------------------------

  // Common irregular forms long enough (>= 5 letters) to otherwise look like
  // rare unlisted words.
  const irregular = Object.freeze({
    thought: 'think', brought: 'bring', bought: 'buy', caught: 'catch', taught: 'teach',
    fought: 'fight', sought: 'seek', understood: 'understand', written: 'write',
    begun: 'begin', began: 'begin', broken: 'break', chosen: 'choose', driven: 'drive',
    eaten: 'eat', fallen: 'fall', forgot: 'forget', forgotten: 'forget', gotten: 'get',
    grown: 'grow', hidden: 'hide', heard: 'hear', spoken: 'speak', stolen: 'steal',
    thrown: 'throw', drawn: 'draw', shaken: 'shake', struck: 'strike', sworn: 'swear',
    woken: 'wake', ridden: 'ride', risen: 'rise', taken: 'take', given: 'give',
    known: 'know', shown: 'show', flown: 'fly', slept: 'sleep', spent: 'spend',
    stood: 'stand', built: 'build', meant: 'mean', dealt: 'deal', dreamt: 'dream',
    learnt: 'learn', burnt: 'burn', swept: 'sweep', wept: 'weep', kept: 'keep',
    spoke: 'speak', stole: 'steal', threw: 'throw', drove: 'drive', chose: 'choose',
    broke: 'break', wrote: 'write', froze: 'freeze', frozen: 'freeze', swore: 'swear',
    children: 'child', women: 'woman', people: 'person', teeth: 'tooth',
    // Past forms that are also listed as another, harder word ("found" is
    // B2 as in "found a company"); cefrLevel() takes the easier of the two.
    found: 'find',
    arose: 'arise', arisen: 'arise', awoke: 'wake', became: 'become',
    beaten: 'beat', bitten: 'bite', blown: 'blow', drank: 'drink',
    forgave: 'forgive', forgiven: 'forgive', mistook: 'mistake', mistaken: 'mistake',
    overcame: 'overcome', overheard: 'overhear', shook: 'shake', shone: 'shine',
    slain: 'slay', stuck: 'stick', stung: 'sting', swung: 'swing', sprang: 'spring',
    swollen: 'swell', undertook: 'undertake', withdrew: 'withdraw', withdrawn: 'withdraw',
    woven: 'weave', misled: 'mislead', foresaw: 'foresee', foreseen: 'foresee',
    lying: 'lie', dying: 'die', tying: 'tie', geese: 'goose', mice: 'mouse',
    knives: 'knife', wives: 'wife', lives: 'life', leaves: 'leaf', wolves: 'wolf',
    halves: 'half', shelves: 'shelf', thieves: 'thief', selves: 'self'
  });

  // Spoken forms and interjections subtitles write out ("gonna", "whoa").
  // Not words a learner looks up, but long enough to pass for rare words.
  const informal = Object.freeze(new Set([
    'gonna', 'wanna', 'gotta', 'kinda', 'sorta', 'outta', 'lotta', 'lemme', 'gimme',
    'dunno', 'alright', 'gotcha', 'betcha', 'whatcha', 'cuz',
    'whoa', 'yeah', 'yep', 'yup', 'nope', 'okay', 'ok', 'huh', 'hmm', 'uh',
    'um', 'oops', 'whoops', 'wow', 'ooh', 'aww', 'yay', 'yikes', 'ugh', 'shh',
    'damn', 'dammit', 'goddamn', 'jeez', 'geez', 'hey', 'hello', 'hiya', 'bye',
    'mommy', 'daddy', 'mama', 'papa', 'grandma', 'grandpa', 'buddy', 'dude', 'yo',
    'nah', 'aye', 'ya', 'ain', 'em'
  ]));

  function isInformal(word) {
    return informal.has(String(word).toLowerCase());
  }

  // "Ahhhh", "Nooooo", "Shhhh": a letter three times in a row is drawn-out
  // speech, never an English word.
  const ELONGATED = /(\p{L})\1\1/u;

  // Character counts (Swift's String.count), approximated by code points.
  const len = (s) => Array.from(s).length;
  const dropLast = (s, n) => Array.from(s).slice(0, Math.max(0, len(s) - n)).join('');

  /**
   * Possible dictionary forms of an inflected word, most likely first.
   * Deliberately naive. Doesn't include `word`.
   */
  function lemmaCandidates(word) {
    const w = String(word).toLowerCase();
    const out = [];
    const add = (s) => { if (len(s) >= 2 && s !== w && !out.includes(s)) out.push(s); };
    const drop = (n) => dropLast(w, n);
    const undoubled = (stem) => {
      // "stopped" -> "stopp" -> "stop", "bigger" -> "bigg" -> "big"
      const chars = Array.from(stem);
      if (chars.length < 3) return null;
      const last = chars[chars.length - 1];
      if (chars[chars.length - 2] !== last || 'aeiouyslz'.includes(last)) return null;
      return chars.slice(0, -1).join('');
    };
    const n = len(w);

    if (Object.prototype.hasOwnProperty.call(irregular, w)) add(irregular[w]);

    if (w.endsWith('ying') && n > 4) add(drop(4) + 'ie'); // lying -> lie
    if (w.endsWith('ves') && n > 4) { add(drop(3) + 'f'); add(drop(3) + 'fe'); } // wolves -> wolf
    if (w.endsWith('ies') && n > 4) add(drop(3) + 'y');
    if (w.endsWith('ied') && n > 4) add(drop(3) + 'y');
    if (w.endsWith('es') && n > 3) { add(drop(2)); add(drop(1)); }
    if (w.endsWith('s') && !w.endsWith('ss') && n > 3) add(drop(1));
    if (w.endsWith('ed') && n > 4) {
      const stem = drop(2);
      add(stem); add(drop(1));
      const u = undoubled(stem); if (u) add(u);
    }
    if (w.endsWith('ing') && n > 4) {
      const stem = drop(3);
      add(stem); add(stem + 'e');
      const u = undoubled(stem); if (u) add(u);
    }
    if (w.endsWith('ily') && n > 5) add(drop(3) + 'y');
    if (w.endsWith('ally') && n > 6) add(drop(4));
    if (w.endsWith('bly') && n > 4) add(drop(1) + 'e'); // terribly -> terrible
    if (w.endsWith('ly') && n > 4) add(drop(2));
    if (w.endsWith('ier') && n > 4) add(drop(3) + 'y');
    if (w.endsWith('er') && n > 4) {
      const stem = drop(2);
      add(stem); add(drop(1));
      const u = undoubled(stem); if (u) add(u);
    }
    if (w.endsWith('iest') && n > 5) add(drop(4) + 'y');
    if (w.endsWith('est') && n > 5) {
      const stem = drop(3);
      add(stem); add(drop(2));
      const u = undoubled(stem); if (u) add(u);
    }
    return out;
  }

  /**
   * CEFR level of `word` or, when it isn't listed as written, of the easiest
   * dictionary form found for it. null when nothing is listed.
   *
   * A word the irregular table knows gets the easier of its own level and
   * its base form's: "found" is listed as B2 ("found a company"), but in a
   * subtitle it is nearly always the past of "find".
   */
  function cefrLevel(word) {
    const w = String(word).toLowerCase();
    if (cefrWordlist.has(w)) {
      const listed = cefrWordlist.get(w);
      if (Object.prototype.hasOwnProperty.call(irregular, w) && cefrWordlist.has(irregular[w])) {
        const base = cefrWordlist.get(irregular[w]);
        const rb = rank(base);
        const rl = rank(listed);
        if (rb != null && (rl == null || rb < rl)) return base;
      }
      return listed;
    }
    let best = null;
    let bestRank = Infinity;
    for (const c of lemmaCandidates(w)) {
      if (!cefrWordlist.has(c)) continue;
      const level = cefrWordlist.get(c);
      const r = rank(level);
      const rr = r == null ? 99 : r;
      if (best == null || rr < bestRank) { best = level; bestRank = rr; }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Annotate candidates
  // ---------------------------------------------------------------------------
  const bracketed = /\[[^\]]*\]|\([^)]*\)/g;
  const token = /[\p{L}\p{M}\p{N}'’]+/gu;
  const LETTER = /^[\p{L}\p{M}]$/u;
  const NUMBER = /\p{N}/u;
  const UPPER_FIRST = /^[\p{Lu}\p{Lt}]/u;

  /**
   * Sentence punctuation, or a line break that starts a new speaker
   * ("- ..."). A bare line break doesn't count.
   */
  function startsSentence(gap) {
    for (const ch of gap) if ('.!?…:'.includes(ch)) return true;
    return /\n\s*[-–—]/.test(gap);
  }

  /**
   * Words in one English subtitle line probably above `learnerLevel` (A2,
   * B1, B2 or C1). Returned as written, first occurrence only.
   *
   * Skipped: speaker tags and sound cues in [...] or (...), contractions,
   * tokens with digits, ALL-CAPS, capitalised words mid-sentence (names),
   * stopwords, spoken forms and interjections ("gonna", "whoa"), drawn-out
   * words ("Nooooo"), and a capitalised word at a sentence start that no
   * list knows and the line never writes in lower case ("Michael, I…"):
   * almost always a name, too.
   */
  function candidates(line, learnerLevel) {
    const lr = rank(learnerLevel);
    const learnerRank = lr == null ? rank('B1') : lr;
    const text = String(line == null ? '' : line).replace(bracketed, ' ');
    const result = [];
    const seen = new Set();
    const lowerInLine = new Set();
    token.lastIndex = 0;
    let t;
    while ((t = token.exec(text)) !== null) {
      if (!UPPER_FIRST.test(t[0])) lowerInLine.add(t[0].toLowerCase());
    }
    let previousEnd = 0;
    token.lastIndex = 0;
    let m;
    while ((m = token.exec(text)) !== null) {
      const gap = text.slice(previousEnd, m.index);
      const atSentenceStart = previousEnd === 0 || startsSentence(gap);
      previousEnd = m.index + m[0].length;
      const word = m[0];

      if (word.includes("'") || word.includes('’') || NUMBER.test(word)) continue;
      if (!Array.from(word).every((ch) => LETTER.test(ch))) continue;
      if (len(word) >= 2 && word === word.toUpperCase()) continue;
      if (!atSentenceStart && UPPER_FIRST.test(word)) continue;
      const lower = word.toLowerCase();
      if (isStopword(lower) || isInformal(lower) || ELONGATED.test(lower) || seen.has(lower)) continue;
      seen.add(lower);

      const level = cefrLevel(lower);
      if (level != null) {
        const r = rank(level);
        if (r != null && r > learnerRank) result.push(word);
      } else if (len(lower) >= 5 && !(UPPER_FIRST.test(word) && !lowerInLine.has(lower))) {
        result.push(word);
      }
    }
    return result;
  }

  /**
   * True when a single word the model picked to gloss is one a learner at
   * `learnerLevel` surely knows: a stopword, a spoken form or interjection,
   * or listed below their level ("leave" for B1). Phrases ("figure out")
   * and words no list knows are never "known": the model may have a reason.
   */
  function isKnownAtLevel(term, learnerLevel) {
    const t = String(term == null ? '' : term).trim();
    if (!t || !/^[\p{L}\p{M}]+$/u.test(t)) return false;
    const lower = t.toLowerCase();
    if (isStopword(lower) || isInformal(lower)) return true;
    const lr = rank(learnerLevel);
    const learnerRank = lr == null ? rank('B1') : lr;
    const level = cefrLevel(lower);
    const r = level == null ? null : rank(level);
    return r != null && r < learnerRank;
  }

  /**
   * Drops the glosses of words `isKnownAtLevel` calls known from the
   * model's picks ([[{term, gloss}]], one array per line). A guardrail for
   * when the model doesn't fully follow "skip everyday words".
   */
  function dropKnownPicks(annotations, learnerLevel) {
    if (!Array.isArray(annotations)) return annotations;
    return annotations.map((line) => (Array.isArray(line)
      ? line.filter((a) => !(a && isKnownAtLevel(a.term, learnerLevel)))
      : line));
  }

  const MSLexicon = {
    levels: levels,
    rank: rank,
    get stopwords() { return stopwords; },
    get cefrWordlist() { return cefrWordlist; },
    /** Plain-object lookup, like Swift's `cefrWordlist[word]` (undefined when absent). */
    cefrLookup(word) { return cefrWordlist.get(String(word).toLowerCase()); },
    irregular: irregular,
    initFromText: initFromText,
    ensureLoaded: ensureLoaded,
    isLoaded: isLoaded,
    isStopword: isStopword,
    lemmaCandidates: lemmaCandidates,
    cefrLevel: cefrLevel,
    candidates: candidates,
    isInformal: isInformal,
    isKnownAtLevel: isKnownAtLevel,
    dropKnownPicks: dropKnownPicks,
    startsSentence: startsSentence,
    bracketed: bracketed,
    token: token
  };
  root.MSLexicon = MSLexicon;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSLexicon;
})(typeof globalThis !== 'undefined' ? globalThis : this);
