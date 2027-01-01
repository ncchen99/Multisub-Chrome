// 「整理本集單字」 for Chrome: what the Safari build split between the
// extension (save-transcript, vocab-status), the shared-container stores
// (Stores.swift: VocabStore, PendingTranscriptStore, VocabStatusStore) and
// the app's VocabExtractionManager, now in one place in the service worker,
// backed by chrome.storage.local:
//
//   vocab:<movieId>          saved episode word list (VocabFile)
//   vocab_pending:<movieId>  staged transcript (PendingTranscript), kept
//                            after a failed run so 「重試」 can reuse it
//   vocab_status:<movieId>   where the episode stands (VocabOrganizeStatus)
//
// Jobs run one at a time in arrival order. While anything is queued or
// running, a keepalive ticker (chrome.runtime.getPlatformInfo every 20 s)
// keeps the service worker from being stopped, and active status entries
// are refreshed every 30 s so a reader can tell a stalled entry (2 min
// without a refresh: the worker died mid-run) from a live one. Finished
// entries are shown for 24 h, then dropped.
//
// Depends on MSLang, MSTranslator. globalThis.MSVocab + module.exports.
(function (root) {
  'use strict';

  const req = (name, file) => root[name] || (typeof require === 'function' ? require(file) : null);
  const Lang = req('MSLang', './language-names.js');
  const TranslatorDefault = req('MSTranslator', './translator.js');

  const VOCAB_PREFIX = 'vocab:';
  const PENDING_PREFIX = 'vocab_pending:';
  const STATUS_PREFIX = 'vocab_status:';

  const HEARTBEAT_MS = 30 * 1000;
  const STALE_AFTER_MS = 2 * 60 * 1000;
  const KEEP_FINISHED_MS = 24 * 3600 * 1000;
  const KEEPALIVE_MS = 20 * 1000;

  const CODES = Object.freeze({
    nonEnglish: 'non-english',
    empty: 'vocab-empty',
    failed: 'vocab-failed',
    interrupted: 'vocab-interrupted',
    notStarted: 'vocab-not-started'
  });

  const MSG = Object.freeze({
    interrupted: '整理到一半就中斷了，可能是瀏覽器關閉或擴充功能重新載入，請重試。',
    notStarted: '沒有開始整理這集，請重試。',
    noTranscript: '找不到這集的字幕，請回到 Netflix 再整理一次。',
    empty: '沒整理出單字，可能是 AI 引擎連不上。到「一般設定」測試翻譯後再重試。'
  });

  function isValidMovieId(movieId) {
    return typeof movieId === 'string' && movieId.length > 0 && movieId.length <= 64 &&
      /^[A-Za-z0-9_-]+$/.test(movieId);
  }

  function isActive(status) {
    return !!status && (status.state === 'queued' || status.state === 'running');
  }

  function displayTitle(t) {
    if (!t) return '';
    return t.episodeTitle ? t.seriesTitle + ' - ' + t.episodeTitle : t.seriesTitle;
  }

  function defaultStorage() {
    try {
      if (root.chrome && root.chrome.storage && root.chrome.storage.local) return root.chrome.storage.local;
    } catch (e) { /* none */ }
    return null;
  }

  function defaultKeepAlive() {
    try {
      if (root.chrome && root.chrome.runtime && root.chrome.runtime.getPlatformInfo) {
        const p = root.chrome.runtime.getPlatformInfo();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  /** Message for an extraction error, like VocabExtractionManager.message(for:). */
  function messageFor(error) {
    const code = error && error.code;
    if (code === 'engine-not-ready') return '還沒設定 AI 引擎，請到「一般設定」設定。';
    if (code === 'model-not-ready') return '這個 AI 引擎還不能用，請到「一般設定」檢查設定。';
    if (code === 'quota-exceeded') return '今日免費 AI 額度已用完，明天會自動重置，或到「一般設定」改用自己的 API Key。';
    if (code === 'region-unsupported') return '此地區不支援免費 AI，請到「一般設定」改用自備金鑰。';
    if (error && (error.name === 'AbortError' || code === 'cancelled')) return '整理中斷了。';
    return String((error && (error.detail || error.message)) || '發生未知錯誤。');
  }

  function codeFor(error) {
    const code = error && error.code;
    if (typeof code === 'string' && code && code !== 'cancelled') return code;
    return CODES.failed;
  }

  /**
   * createVocabManager({storage, translator, now, keepAlive, setInterval,
   * clearInterval, onChange})
   */
  function createVocabManager(opts) {
    const o = opts || {};
    let storageArea = o.storage || null;
    const translator = o.translator || TranslatorDefault;
    const now = o.now || Date.now;
    const keepAlive = o.keepAlive || defaultKeepAlive;
    const setIntervalFn = o.setInterval || ((fn, ms) => setInterval(fn, ms));
    const clearIntervalFn = o.clearInterval || ((t) => clearInterval(t));
    const onChange = typeof o.onChange === 'function' ? o.onChange : null;

    const storage = () => {
      const a = storageArea || defaultStorage();
      if (!a) throw new Error('chrome.storage.local is not available');
      return a;
    };

    // In-memory queue: movieId -> {movieId, phase: 'queued'|'running', done,
    // total, title}. A job leaves it when it finishes or fails.
    const jobs = new Map();
    let worker = null;
    let keepAliveTimer = null;
    let heartbeatTimer = null;

    async function get(key) {
      const got = await storage().get(key);
      return got ? got[key] : undefined;
    }
    const set = (key, value) => storage().set({ [key]: value });
    const remove = (keys) => storage().remove(keys);

    async function writeStatus(status) {
      if (!isValidMovieId(status.movieId)) return;
      await set(STATUS_PREFIX + status.movieId, status);
      if (onChange) { try { onChange(status); } catch (e) { /* ignore */ } }
    }

    function jobStatus(job, extra) {
      return Object.assign({
        movieId: job.movieId,
        state: job.phase,
        accepted: true,
        done: job.done,
        total: job.total,
        title: job.title,
        updatedAt: now()
      }, extra || {});
    }

    async function fail(movieId, code, message, base) {
      const job = jobs.get(movieId);
      jobs.delete(movieId);
      const b = job || base || { movieId: movieId, done: 0, total: 0, title: undefined };
      const status = {
        movieId: movieId, state: 'failed', accepted: true,
        done: b.done || 0, total: b.total || 0, code: code, message: message, updatedAt: now()
      };
      if (b.title) status.title = b.title;
      await writeStatus(status);
      updateKeepAlive();
    }

    // ---- effective status (VocabStatusStore.effective) ----------------------
    function effective(status, at) {
      if (!status || typeof status !== 'object') return null;
      const t = typeof at === 'number' ? at : now();
      const age = t - (Number(status.updatedAt) || 0);
      if (isActive(status)) {
        // A job this worker is running is never stale.
        if (jobs.has(status.movieId) || age <= STALE_AFTER_MS) return status;
        return Object.assign({}, status, {
          state: 'failed',
          code: status.accepted ? CODES.interrupted : CODES.notStarted,
          message: status.accepted ? MSG.interrupted : MSG.notStarted
        });
      }
      return age > KEEP_FINISHED_MS ? null : status;
    }

    // ---- keepalive -----------------------------------------------------------
    function hasActiveWork() {
      return jobs.size > 0 || worker != null;
    }

    function updateKeepAlive() {
      if (hasActiveWork()) {
        if (!keepAliveTimer) {
          keepAlive();
          keepAliveTimer = setIntervalFn(() => keepAlive(), KEEPALIVE_MS);
        }
        if (!heartbeatTimer) {
          heartbeatTimer = setIntervalFn(() => {
            for (const job of jobs.values()) {
              if (job.phase === 'queued' || job.phase === 'running') writeStatus(jobStatus(job)).catch(() => {});
            }
          }, HEARTBEAT_MS);
        }
        return;
      }
      if (keepAliveTimer) { clearIntervalFn(keepAliveTimer); keepAliveTimer = null; }
      if (heartbeatTimer) { clearIntervalFn(heartbeatTimer); heartbeatTimer = null; }
    }

    // ---- queue -----------------------------------------------------------------
    function normalizePayload(p) {
      if (!p || typeof p !== 'object') return null;
      const movieId = p.movieId == null ? '' : String(p.movieId);
      if (!isValidMovieId(movieId)) return null;
      if (typeof p.seriesTitle !== 'string' || typeof p.sourceLang !== 'string' ||
          typeof p.targetLang !== 'string' || !Array.isArray(p.lines) || !p.lines.length ||
          !p.lines.every((l) => typeof l === 'string')) {
        return null;
      }
      return {
        movieId: movieId,
        seriesTitle: p.seriesTitle,
        episodeTitle: typeof p.episodeTitle === 'string' && p.episodeTitle ? p.episodeTitle : null,
        seasonNumber: Number.isInteger(p.seasonNumber) ? p.seasonNumber : null,
        sourceLang: p.sourceLang,
        targetLang: p.targetLang,
        lines: p.lines.slice()
      };
    }

    async function startJob(pending) {
      const movieId = pending.movieId;
      const job = {
        movieId: movieId,
        // 'checking' until the gates pass, so pump() can't start it early.
        phase: 'checking',
        done: 0,
        total: translator.vocabSegmentCount(pending.lines.length),
        title: displayTitle(pending),
        pending: pending
      };
      jobs.set(movieId, job);
      updateKeepAlive();
      if (!Lang.isEnglish(pending.sourceLang)) {
        await fail(movieId, CODES.nonEnglish,
          '這集的原文是「' + pending.sourceLang + '」，生詞本只支援英文字幕。');
        return;
      }
      // Checked up front so a run that would fail on its first request says
      // why right away.
      try {
        await translator.prepareEngine();
      } catch (e) {
        await fail(movieId, codeFor(e), messageFor(e) + '設好後重試。');
        return;
      }
      job.phase = 'queued';
      await writeStatus(jobStatus(job));
      pump();
    }

    function pump() {
      if (worker) { updateKeepAlive(); return; }
      const next = Array.from(jobs.values()).find((j) => j.phase === 'queued');
      if (!next) { updateKeepAlive(); return; }
      next.phase = 'running';
      worker = (async () => {
        try {
          await writeStatus(jobStatus(next));
          await run(next);
        } catch (e) {
          await fail(next.movieId, codeFor(e), '整理失敗：' + messageFor(e)).catch(() => {});
        } finally {
          worker = null;
          pump();
        }
      })();
      updateKeepAlive();
    }

    async function run(job) {
      const pending = job.pending;
      const movieId = job.movieId;
      let words;
      try {
        words = await translator.extractVocabulary({
          movieId: movieId,
          totalCues: pending.lines.length,
          lines: pending.lines,
          targetLang: pending.targetLang,
          progress: async (done, total) => {
            const j = jobs.get(movieId);
            if (!j || j.phase !== 'running') return;
            j.done = done;
            j.total = total;
            await writeStatus(jobStatus(j)).catch(() => {});
          }
        });
      } catch (e) {
        await fail(movieId, codeFor(e), '整理失敗：' + messageFor(e));
        return;
      }
      if (!words || !words.length) {
        await fail(movieId, CODES.empty, MSG.empty);
        return;
      }
      const file = {
        movieId: movieId,
        seriesTitle: pending.seriesTitle,
        episodeTitle: pending.episodeTitle,
        seasonNumber: pending.seasonNumber,
        sourceLang: pending.sourceLang,
        targetLang: pending.targetLang,
        createdAt: new Date(now()).toISOString(),
        words: words
      };
      await set(VOCAB_PREFIX + movieId, file);
      await remove(PENDING_PREFIX + movieId);
      const total = job.total;
      jobs.delete(movieId);
      await writeStatus({
        movieId: movieId, state: 'done', accepted: true, done: total, total: total,
        wordCount: words.length, title: displayTitle(pending), updatedAt: now()
      });
    }

    // ---- public API ------------------------------------------------------------

    /**
     * The click on 「整理本集單字」: stages the transcript and starts (or
     * queues) the run. A job already queued or running for this episode just
     * keeps going.
     */
    async function enqueue(payload) {
      const pending = normalizePayload(payload);
      if (!pending) return { ok: false, error: 'bad-request' };
      await set(PENDING_PREFIX + pending.movieId, pending);
      const existing = jobs.get(pending.movieId);
      if (existing) return { ok: true, movieId: pending.movieId, state: existing.phase === 'running' ? 'running' : 'queued' };
      await startJob(pending);
      const job = jobs.get(pending.movieId);
      return { ok: true, movieId: pending.movieId, state: job ? job.phase : 'failed' };
    }

    /** 「重試」 on a failed episode: runs again from the staged transcript. */
    async function retry(movieId) {
      const id = movieId == null ? '' : String(movieId);
      if (!isValidMovieId(id)) return { ok: false, error: 'bad-request' };
      if (jobs.has(id)) return { ok: true, movieId: id, state: jobs.get(id).phase === 'running' ? 'running' : 'queued' };
      const pending = normalizePayload(await get(PENDING_PREFIX + id));
      if (!pending) {
        const prev = await get(STATUS_PREFIX + id);
        await fail(id, CODES.failed, MSG.noTranscript, prev);
        return { ok: false, error: CODES.failed, detail: MSG.noTranscript };
      }
      await startJob(pending);
      const job = jobs.get(id);
      return { ok: true, movieId: id, state: job ? job.phase : 'failed' };
    }

    /** The popup's `vocab-status` reply. */
    async function getStatus(movieId) {
      const id = movieId == null ? '' : String(movieId);
      if (!isValidMovieId(id)) return { ok: false, error: 'bad-request' };
      const status = effective(await get(STATUS_PREFIX + id));
      if (!status) return { ok: true, movieId: id, state: 'none' };
      const reply = {
        ok: true, movieId: id, state: status.state, accepted: !!status.accepted,
        done: Number(status.done) || 0, total: Number(status.total) || 0,
        updatedAt: Number(status.updatedAt) || 0
      };
      if (status.wordCount != null) reply.wordCount = status.wordCount;
      if (status.code != null) reply.code = status.code;
      if (status.message != null) reply.message = status.message;
      if (status.title != null) reply.title = status.title;
      return reply;
    }

    /** Every saved episode, newest first. */
    async function listAll() {
      const all = await storage().get(null);
      const out = [];
      for (const key of Object.keys(all || {})) {
        if (!key.startsWith(VOCAB_PREFIX)) continue;
        const f = all[key];
        if (!f || typeof f !== 'object' || !Array.isArray(f.words)) continue;
        out.push(f);
      }
      out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return out;
    }

    /**
     * Every current (non-expired) status entry, with the staged transcript's
     * titles for queued/running/failed rows, in arrival order.
     */
    async function listStatuses() {
      const all = await storage().get(null);
      const t = now();
      const out = [];
      for (const key of Object.keys(all || {})) {
        if (!key.startsWith(STATUS_PREFIX)) continue;
        const status = effective(all[key], t);
        if (!status) continue;
        const pending = all[PENDING_PREFIX + status.movieId];
        const row = Object.assign({}, status, { canRetry: false });
        if (pending && typeof pending === 'object') {
          row.seriesTitle = pending.seriesTitle;
          row.episodeTitle = pending.episodeTitle || null;
          row.seasonNumber = pending.seasonNumber == null ? null : pending.seasonNumber;
        }
        row.canRetry = status.state === 'failed' && status.code !== CODES.nonEnglish && !!pending;
        out.push(row);
      }
      out.sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0));
      return out;
    }

    /** Deletes an episode's words; a `done` status would claim it's still organized. */
    async function deleteEpisode(movieId) {
      const id = movieId == null ? '' : String(movieId);
      if (!isValidMovieId(id)) return { ok: false, error: 'bad-request' };
      await remove(VOCAB_PREFIX + id);
      const status = await get(STATUS_PREFIX + id);
      if (status && status.state === 'done') await remove(STATUS_PREFIX + id);
      return { ok: true };
    }

    /** Removes every word with this lemma (case-insensitive) from one episode. */
    async function deleteWord(movieId, lemma) {
      const id = movieId == null ? '' : String(movieId);
      if (!isValidMovieId(id) || typeof lemma !== 'string' || !lemma) return { ok: false, error: 'bad-request' };
      const file = await get(VOCAB_PREFIX + id);
      if (!file || !Array.isArray(file.words)) return { ok: false, error: 'not-found' };
      const target = lemma.toLowerCase();
      const words = file.words.filter((w) => String(w && w.lemma || '').toLowerCase() !== target);
      await set(VOCAB_PREFIX + id, Object.assign({}, file, { words: words }));
      return { ok: true, remaining: words.length };
    }

    /** 「移除」 on a failed episode: forgets its status and its transcript. */
    async function dismissFailed(movieId) {
      const id = movieId == null ? '' : String(movieId);
      if (!isValidMovieId(id)) return { ok: false, error: 'bad-request' };
      if (jobs.has(id)) return { ok: false, error: 'busy' };
      await remove([STATUS_PREFIX + id, PENDING_PREFIX + id]);
      return { ok: true };
    }

    /**
     * At service-worker start: nothing is running in this fresh worker, so an
     * active entry belongs to a worker that was stopped mid-run (it becomes a
     * failed row with 「重試」); expired entries are cleaned up, as are staged
     * transcripts nothing points at any more.
     */
    async function recover() {
      const all = await storage().get(null);
      const t = now();
      const toRemove = [];
      for (const key of Object.keys(all || {})) {
        if (!key.startsWith(STATUS_PREFIX)) continue;
        const status = all[key];
        if (!status || typeof status !== 'object') { toRemove.push(key); continue; }
        const age = t - (Number(status.updatedAt) || 0);
        if (isActive(status)) {
          if (jobs.has(status.movieId)) continue;
          await writeStatus(Object.assign({}, status, {
            state: 'failed',
            code: status.accepted ? CODES.interrupted : CODES.notStarted,
            message: status.accepted ? MSG.interrupted : MSG.notStarted,
            updatedAt: t
          }));
        } else if (age > KEEP_FINISHED_MS) {
          toRemove.push(key);
          if (status.state === 'failed') toRemove.push(PENDING_PREFIX + status.movieId);
        }
      }
      for (const key of Object.keys(all || {})) {
        if (!key.startsWith(PENDING_PREFIX)) continue;
        const movieId = key.slice(PENDING_PREFIX.length);
        if (!all[STATUS_PREFIX + movieId] && !jobs.has(movieId)) toRemove.push(key);
      }
      if (toRemove.length) await remove(Array.from(new Set(toRemove)));
    }

    function isBusy() { return hasActiveWork(); }

    /** Resolves once the queue is empty (tests). */
    async function idle() {
      while (worker) await worker;
    }

    return {
      setStorage(a) { storageArea = a || null; },
      enqueue, retry, getStatus, listAll, listStatuses,
      deleteEpisode, deleteWord, dismissFailed, recover,
      isBusy, idle, effective
    };
  }

  const defaultManager = createVocabManager();

  const MSVocab = Object.freeze({
    VOCAB_PREFIX: VOCAB_PREFIX,
    PENDING_PREFIX: PENDING_PREFIX,
    STATUS_PREFIX: STATUS_PREFIX,
    HEARTBEAT_MS: HEARTBEAT_MS,
    STALE_AFTER_MS: STALE_AFTER_MS,
    KEEP_FINISHED_MS: KEEP_FINISHED_MS,
    KEEPALIVE_MS: KEEPALIVE_MS,
    CODES: CODES,
    isValidMovieId: isValidMovieId,
    createVocabManager: createVocabManager,
    setStorage: defaultManager.setStorage,
    enqueue: defaultManager.enqueue,
    retry: defaultManager.retry,
    getStatus: defaultManager.getStatus,
    listAll: defaultManager.listAll,
    listStatuses: defaultManager.listStatuses,
    deleteEpisode: defaultManager.deleteEpisode,
    deleteWord: defaultManager.deleteWord,
    dismissFailed: defaultManager.dismissFailed,
    recover: defaultManager.recover,
    isBusy: defaultManager.isBusy,
    idle: defaultManager.idle
  });
  root.MSVocab = MSVocab;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSVocab;
})(typeof globalThis !== 'undefined' ? globalThis : this);
