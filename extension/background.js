// MultiSub MV3 service worker: job runner between the content scripts and
// the AI engine (the user's own cloud API key or custom OpenAI-compatible
// endpoint), plus everything the macOS host app used to do: engine setup,
// subtitle styles, vocabulary extraction and cache management for the
// options page.
//
// - Splits an episode into chunks (translate: fixed batches; annotate:
//   scene-sized chunks) and works through them starting where the viewer is.
// - Caches finished (and partial) results in storage.local, keyed by
//   movieId + target language + source track language, so re-watching costs
//   nothing and interrupted jobs resume where they stopped.
// - Shares a running job between tabs showing the same episode, mode and
//   languages, and skips a chunk that keeps failing instead of giving up on
//   the episode (the job then ends with done{partial: true}).
// - Answers the popup's and the options page's requests directly from
//   chrome.storage.local (`config`, `secrets`), where the Safari build
//   forwarded them to the native app.
//
// Every listener is registered synchronously at the top level, as MV3
// requires for a service worker to be woken by its events.
'use strict';

// Load diagnostics. If a library fails to load, the real message listener
// would never get registered and the popup would only learn that nobody
// answered. This responder is registered first and, until the whole file has
// run, answers with the error that stopped it.
const bootErrors = [];
(function installBootDiagnostics() {
  const where = (file, line) => (file ? String(file).split('/').pop() + ':' + line : '');
  if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
    self.addEventListener('error', (e) => {
      bootErrors.push([e.message, where(e.filename, e.lineno)].filter(Boolean).join(' @ '));
    });
    self.addEventListener('unhandledrejection', (e) => {
      bootErrors.push('unhandled: ' + String((e.reason && e.reason.message) || e.reason));
    });
  }
  try {
    importScripts(
      'shared.js',
      'lib/language-names.js',
      'lib/config.js',
      'lib/lexicon.js',
      'lib/prompts.js',
      'lib/cloud-llm.js',
      'lib/hosted-llm.js',
      'lib/translator.js',
      'lib/vocab-manager.js'
    );
  } catch (e) {
    bootErrors.push('importScripts: ' + String(e && e.message || e));
  }
  if (typeof MS === 'undefined') bootErrors.push('shared.js did not load');
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (globalThis.__multisubBackgroundReady) return false;
    sendResponse({
      ok: false,
      error: 'native-unavailable',
      detail: '背景程式載入失敗：' + (bootErrors.join('；') || '原因不明')
    });
    return false;
  });
})();

const api = chrome;

// Set to true, reload the extension, and check the service worker's console
// (chrome://extensions → MultiSub → "service worker").
const DEBUG = false;
function dbg() {
  if (!DEBUG) return;
  try { console.log.apply(console, ['[MultiSub][background]'].concat([].slice.call(arguments))); } catch (e) { /* ignore */ }
}

const MAX_CACHED_EPISODES = 40;
// Bumped whenever a cached entry's stored shape changes in a way that isn't
// already caught by other checks: entries written under an older version
// are treated as a miss and swept by pruneCache.
const CACHE_SCHEMA_VERSION = 1;
// Episode-wide name/term glossary for translate jobs, built from
// source/official-subtitle pairs and cached under MS.glossaryKey.
const GLOSSARY_SEGMENT_SIZE = 40; // pairs per extract-glossary call
const GLOSSARY_MIN_PAIRS = 8; // below this, a glossary pass isn't worth the extra calls
// Series/episode/season metadata for a cache group, keyed by the same
// movieId:targetLang:sourceLang group but deliberately NOT under 'ms:' (no
// `.v` field, so pruneCache's stale-schema sweep would delete it, and it
// shouldn't count toward MAX_CACHED_EPISODES).
const TITLE_META_PREFIX = 'mstitle:';

// Hosted & cloud providers answer fast and in parallel. "local" is what an
// unknown engine counts as: one request at a time.
const ENGINE_PROFILES = {
  hosted: { batch: 24, workers: 4 },
  cloud: { batch: 24, workers: 3 },
  local: { batch: 12, workers: 1 }
};
const ENGINE_MAX_AGE_MS = 30000;
// Posting on a job's port is an extension API call, which resets the
// service worker's idle timer; a chunk can take longer than 30 s, so post
// something at least this often.
const HEARTBEAT_MS = 15000;
// Extra keepalive while any job or vocabulary extraction runs.
const KEEPALIVE_MS = 20000;
const KEEPALIVE_ALARM = 'multisub-keepalive';
const RETRY_DELAYS_MS = [2000, 6000];
// Retried with RETRY_DELAYS_MS before a chunk is given up on.
const TRANSIENT_CODES = new Set(['rate-limited', 'network', 'provider-error']);
// 'rate-limited' is the service's per-minute request limit (the built-in
// AI allows 60 requests a minute per device), not the daily quota
// ('quota-exceeded'). It passes by itself, so the whole job waits it out:
// for the server's Retry-After when it sent one (plus a little jitter,
// at most RATE_LIMIT_MAX_WAIT_MS), else for these delays, before the same
// chunk is asked again. Waiting doesn't count as a failed chunk.
const RATE_LIMIT_DELAYS_MS = [5000, 15000, 30000, 60000];
const RATE_LIMIT_MAX_WAIT_MS = 90000;
const RATE_LIMIT_JITTER_MS = 2000;
// Episodes already in the server's shared cache come back in a fraction of
// a second, so four workers could easily send well over 60 requests a
// minute. On the built-in AI, requests from every job go through a token
// bucket: up to HOSTED_BURST at once, then one per HOSTED_GAP_MS. The server
// counts per clock minute, so at most HOSTED_BURST + 60000 / HOSTED_GAP_MS
// (10 + 48 = 58) land in any one minute.
const HOSTED_BURST = 10;
const HOSTED_GAP_MS = 1250;
// Shared by every hosted job: the server's limit is per device. `pause`
// settles when the last rate-limit wait is over.
const hostedPace = { tokens: HOSTED_BURST, refilling: false, waiters: [], pause: Promise.resolve() };
// Codes no other chunk can get past (the engine itself isn't usable), so the
// whole job stops. Anything else only costs the chunk that hit it.
const FATAL_CODES = new Set((typeof MS !== 'undefined' && MS.FATAL_CODES) || [
  'auth-failed', 'engine-not-ready', 'consent-required', 'model-not-ready', 'native-unavailable', 'quota-exceeded', 'region-unsupported'
]);
// ...unless chunks keep failing one after another, which means the service
// is down rather than one batch being odd.
const MAX_CONSECUTIVE_CHUNK_FAILURES = 3;
const KNOWN_CODES = new Set(Object.keys((typeof MS !== 'undefined' && MS.ERROR_TEXT) || {}));

// Bumped per job key whenever a job for that key is replaced by one with
// different input, so the stale loop stops itself.
const generations = new Map();
const runningJobs = new Set();
// Job key -> the job currently running for it (shared between tabs).
const jobsByKey = new Map();

// Last engine status computed from storage.
let engineInfo = { engine: null, at: 0 };

// Small LRU for the DOM-fallback line path.
const lineCache = new Map();
const LINE_CACHE_MAX = 500;
// With an unknown or one-at-a-time engine, at most one fallback line is
// sent at a time; while it runs each tab keeps only its newest waiting line.
const lineGate = { busy: false, waiting: new Map() }; // conn -> 'line' msg

// ---------------------------------------------------------------------------
// Errors & engine
// ---------------------------------------------------------------------------
function codedError(code, detail) {
  return Object.assign(new Error(detail || code), { code: code, detail: detail || '' });
}

// Folds free-form codes into the codes the UI knows.
function normalizeCode(code) {
  const c = String(code || '');
  if (KNOWN_CODES.has(c)) return c;
  if (!c || /^(translate|annotate|extract-glossary)-failed/.test(c) ||
      c === 'bad-request' || c === 'empty-response' || c === 'native-error' || c === 'cancelled') {
    return 'provider-error';
  }
  return c;
}

function errorDetail(e) {
  return String((e && (e.detail || e.message)) || '');
}

async function engineStatusNow() {
  const [config, secrets] = await Promise.all([MSConfig.loadConfig(), MSConfig.loadSecrets()]);
  return { config: config, engine: MSTranslator.engineStatus(config, secrets) };
}

function rememberEngine(engine) {
  if (engine && typeof engine === 'object') engineInfo = { engine: engine, at: Date.now() };
}

function forgetEngine() {
  engineInfo = { engine: engineInfo.engine, at: 0 };
}

async function currentEngine() {
  if (Date.now() - engineInfo.at > ENGINE_MAX_AGE_MS) {
    try { rememberEngine((await engineStatusNow()).engine); } catch (e) { dbg('engine refresh failed:', e && e.message); }
  }
  return engineInfo.engine;
}

function profileFor(engine) {
  if (engine && engine.active === 'hosted') return ENGINE_PROFILES.hosted;
  if (engine && engine.active === 'cloud') return ENGINE_PROFILES.cloud;
  return ENGINE_PROFILES.local;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// How long to wait after the attempt-th (0-based) rate-limited reply.
function rateLimitDelay(e, attempt) {
  const base = e && Number.isFinite(e.retryAfter)
    ? e.retryAfter * 1000
    : RATE_LIMIT_DELAYS_MS[Math.min(attempt, RATE_LIMIT_DELAYS_MS.length - 1)];
  return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(1000, base) + Math.floor(Math.random() * RATE_LIMIT_JITTER_MS));
}

// Waits until this job may send its next request: until a rate-limit wait
// is over (the job's own and, on the built-in AI, the shared one), then on
// the built-in AI for a token from the bucket (HOSTED_BURST). Waits are
// timers rather than clock arithmetic, so they follow setTimeout exactly.
async function paceRequest(job) {
  for (;;) {
    const own = job.pause;
    const shared = hostedPace.pause;
    await own;
    if (job.hosted) await shared;
    if (job.stopped()) return;
    // A newer wait started meanwhile: wait for that one too.
    if (job.pause !== own || (job.hosted && hostedPace.pause !== shared)) continue;
    if (job.hosted) await takeHostedToken();
    return;
  }
}

function takeHostedToken() {
  return new Promise((resolve) => {
    hostedPace.waiters.push(resolve);
    drainHostedTokens();
  });
}

function drainHostedTokens() {
  while (hostedPace.tokens >= 1 && hostedPace.waiters.length) {
    hostedPace.tokens--;
    hostedPace.waiters.shift()();
  }
  if (hostedPace.tokens < HOSTED_BURST && !hostedPace.refilling) {
    hostedPace.refilling = true;
    setTimeout(() => {
      hostedPace.refilling = false;
      hostedPace.tokens++;
      drainHostedTokens();
    }, HOSTED_GAP_MS);
  }
}

function pauseForRateLimit(job, ms) {
  const wait = sleep(ms);
  job.pause = Promise.all([job.pause, wait]);
  if (job.hosted) hostedPace.pause = Promise.all([hostedPace.pause, wait]);
}

// ---------------------------------------------------------------------------
// Keepalive
// ---------------------------------------------------------------------------
let keepAliveTimer = null;
function hasActiveWork() {
  return runningJobs.size > 0 || (typeof MSVocab !== 'undefined' && MSVocab.isBusy());
}

function ensureKeepAlive() {
  if (!keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      if (!hasActiveWork()) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
        try { api.alarms.clear(KEEPALIVE_ALARM); } catch (e) { /* ignore */ }
        return;
      }
      api.runtime.getPlatformInfo().catch(() => {});
    }, KEEPALIVE_MS);
  }
  // Backup: an alarm wakes the worker if it was stopped anyway.
  try { api.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 }); } catch (e) { /* ignore */ }
}

api.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== KEEPALIVE_ALARM) return;
  if (!hasActiveWork()) api.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
  else api.runtime.getPlatformInfo().catch(() => {});
});

// ---------------------------------------------------------------------------
// Ports from content scripts
// ---------------------------------------------------------------------------
api.runtime.onConnect.addListener((port) => {
  if (port.name !== 'multisub') return;
  const conn = { port: port, dead: false, job: null, lastPostAt: Date.now() };
  port.onDisconnect.addListener(() => {
    conn.dead = true;
    lineGate.waiting.delete(conn);
    // The tab closed, navigated away, or moved on: stop spending API calls
    // on this job unless another tab still watches it.
    if (conn.job) leaveJob(conn.job, conn);
  });
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'job') startJob(conn, msg);
    else if (msg.type === 'prioritize') prioritize(conn, msg);
    else if (msg.type === 'line') handleLine(conn, msg);
    else if (msg.type === 'episode-title') handleEpisodeTitle(msg);
    // 'keepalive' needs no handling: receiving it keeps the worker alive.
  });
});

function post(conn, msg) {
  if (conn.dead) return false;
  try {
    conn.port.postMessage(msg);
    conn.lastPostAt = Date.now();
    return true;
  } catch (e) {
    return false;
  }
}

let heartbeatTimer = null;
function ensureHeartbeat() {
  ensureKeepAlive();
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    if (!runningJobs.size) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      return;
    }
    const now = Date.now();
    for (const job of runningJobs) {
      for (const conn of job.subs) {
        if (now - conn.lastPostAt >= HEARTBEAT_MS - 2500) post(conn, { type: 'heartbeat' });
      }
    }
  }, 5000);
}

function postJob(job, msg) {
  for (const conn of job.subs) post(conn, msg);
}

// Posts the job's final 'done' and remembers it: a tab that joins after
// this point (the job is still registered until its cleanup runs) gets it
// replayed instead of waiting forever.
function finishJob(job, msg) {
  job.doneMsg = msg;
  postJob(job, msg);
}

// Turning MultiSub off stops every job before its next chunk (a chunk
// already in flight still completes; its result is dropped). A change to the
// engine settings or keys makes the cached engine status stale.
api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  onCacheStorageChanged(changes);
  if (changes.config || changes.secrets) forgetEngine();
  if (!changes.settings) return;
  const wasEnabled = (changes.settings.oldValue || {}).enabled !== false;
  const isEnabled = (changes.settings.newValue || {}).enabled !== false;
  if (!(wasEnabled && !isEnabled)) return;
  dbg('settings.enabled -> false: stopping jobs');
  for (const job of runningJobs) job.cancel();
  for (const key of generations.keys()) generations.set(key, (generations.get(key) || 0) + 1);
});

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------
function sanitizeAnnotations(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a.term !== 'string' || typeof a.gloss !== 'string') continue;
    const term = a.term.trim();
    const gloss = a.gloss.trim();
    if (term && gloss) out.push({ term: term, gloss: gloss });
  }
  return out;
}

function isComplete(items, start, end) {
  for (let i = start; i < end; i++) if (items[i] == null) return false;
  return true;
}

// Same episode, mode, languages, level and lines: a second tab can share it.
function sameJobInput(job, lines, level) {
  if (job.level !== level || job.lines.length !== lines.length) return false;
  for (let i = 0; i < lines.length; i++) if (job.lines[i] !== lines[i]) return false;
  return true;
}

function leaveJob(job, conn) {
  job.subs.delete(conn);
  if (conn.job === job) conn.job = null;
  if (!job.subs.size) job.cancel();
}

function joinJob(job, conn, startIndex) {
  job.subs.add(conn);
  conn.job = job;
  if (job.items.some((x) => x != null)) {
    post(conn, { type: 'progress', kind: job.kind, start: 0, items: job.items.slice() });
  }
  if (job.doneMsg) {
    post(conn, job.doneMsg);
    return;
  }
  if (job.queue.length) job.queue = MS.orderChunks(job.queue, startIndex, job.lines.length);
  dbg('job', job.key, 'joined, tabs:', job.subs.size);
}

async function startJob(conn, msg) {
  const kind = msg.kind === 'translate' || msg.kind === 'annotate' ? msg.kind : null;
  if (!kind || !msg.movieId || !Array.isArray(msg.lines) || !msg.lines.length) return;
  const n = msg.lines.length;
  const movieId = String(msg.movieId);
  const targetLang = String(msg.targetLang || '');
  const sourceLang = String(msg.sourceLang || '');
  const lines = msg.lines.map((l) => (l == null ? '' : String(l)));
  const level = String(msg.level || MS.DEFAULT_SETTINGS.annotateLevel);
  const startIndex = Math.max(0, Math.min(n - 1, Number(msg.startIndex) || 0));
  const key = kind + '|' + MS.cacheGroup(movieId, targetLang, sourceLang);
  if (conn.job) leaveJob(conn.job, conn);

  const running = jobsByKey.get(key);
  if (running && !running.stopped() && sameJobInput(running, lines, level)) {
    joinJob(running, conn, startIndex);
    return;
  }
  if (running && !running.ended && running.subs.size && !running.failure) {
    // Different input for the same cache entry: this job replaces that one.
    postJob(running, { type: 'superseded', kind: kind });
    for (const c of Array.from(running.subs)) {
      running.subs.delete(c);
      if (c.job === running) c.job = null;
    }
  }
  const generation = (generations.get(key) || 0) + 1;
  generations.set(key, generation);

  const job = {
    kind: kind,
    key: key,
    subs: new Set([conn]),
    movieId: movieId,
    targetLang: targetLang,
    sourceLang: sourceLang,
    level: level,
    lines: lines,
    totalCues: Number(msg.totalCues) > 0 ? Math.floor(Number(msg.totalCues)) : n,
    referenceLines: Array.isArray(msg.referenceLines) && msg.referenceLines.length === n
      ? msg.referenceLines.map((r) => (r == null ? null : String(r))) : null,
    starts: Array.isArray(msg.starts) && msg.starts.length === n ? msg.starts.map(Number) : null,
    // Indices of lines an older version had in another order; null when the
    // page's inject.js is itself that old.
    reordered: Array.isArray(msg.reordered) ? msg.reordered : null,
    startIndex: startIndex,
    cacheKey: kind === 'translate'
      ? MS.translateKey(movieId, targetLang, sourceLang)
      : MS.annotateKey(movieId, targetLang, sourceLang),
    items: new Array(n).fill(null),
    queue: [],
    glossary: { ready: false, value: null },
    glossaryDeferred: false,
    failedChunks: 0,
    consecutiveFailures: 0,
    lastChunkError: null,
    hosted: false, // set once the engine is known (runJob)
    pause: Promise.resolve(), // settles when a rate-limit wait is over (paceRequest)
    cancelled: false,
    failure: null,
    ended: false,
    save: { running: null, again: false, timer: null, lastAt: 0 }
  };
  job.cancel = () => { job.cancelled = true; };
  job.superseded = () => job.cancelled || generations.get(key) !== generation;
  job.stopped = () => job.superseded() || !!job.failure;

  conn.job = job;
  jobsByKey.set(key, job);
  runningJobs.add(job);
  ensureHeartbeat();
  try {
    await runJob(job);
  } catch (e) {
    if (!job.failure) job.failure = e;
  } finally {
    job.ended = true;
    runningJobs.delete(job);
    if (jobsByKey.get(key) === job) jobsByKey.delete(key);
  }
  if (job.failure && !job.cancelled && job.subs.size) {
    const code = job.failure.code ? normalizeCode(job.failure.code) : 'provider-error';
    dbg('job failed:', key, code, job.failure.detail);
    postJob(job, { type: 'error', kind: kind, code: code, detail: errorDetail(job.failure) });
  }
  for (const c of job.subs) if (c.job === job) c.job = null;
}

async function runJob(job) {
  const n = job.lines.length;
  await loadCachedItems(job);
  if (job.stopped()) return;
  if (job.items.some((x) => x != null)) {
    postJob(job, { type: 'progress', kind: job.kind, start: 0, items: job.items.slice() });
  }
  if (isComplete(job.items, 0, n)) {
    finishJob(job, { type: 'done', kind: job.kind, fromCache: true });
    return;
  }

  const engine = await currentEngine();
  const profile = profileFor(engine);
  job.hosted = !!(engine && engine.active === 'hosted');
  if (job.stopped()) return;

  let chunks;
  if (job.kind === 'translate') chunks = MS.fixedChunks(n, profile.batch);
  else if (job.starts) chunks = MS.chunkCues(job.starts, 16, 8, 5);
  else chunks = MS.fixedChunks(n, 16);
  job.queue = MS.orderChunks(chunks, job.startIndex, n)
    .filter((c) => !isComplete(job.items, c[0], c[1]));
  dbg('job', job.key, 'chunks:', job.queue.length, 'workers:', profile.workers);

  if (job.kind === 'translate') {
    // On a one-at-a-time engine the glossary waits until the first batch is
    // back: the viewer is waiting for the batch, not the glossary.
    if (profile === ENGINE_PROFILES.local) job.glossaryDeferred = true;
    else startGlossary(job);
  }

  const workers = [];
  for (let i = 0; i < Math.min(profile.workers, job.queue.length); i++) workers.push(runWorker(job));
  await Promise.all(workers);
  await flushSave(job);
  if (job.stopped()) return;
  await pruneCache();
  if (job.failedChunks) {
    const e = job.lastChunkError;
    if (!job.items.some((x) => x != null)) {
      job.failure = e;
      return;
    }
    const missing = job.items.reduce((count, x) => count + (x == null ? 1 : 0), 0);
    finishJob(job, {
      type: 'done', kind: job.kind, partial: true, missing: missing,
      code: e && e.code ? normalizeCode(e.code) : 'provider-error'
    });
    return;
  }
  finishJob(job, { type: 'done', kind: job.kind });
}

async function loadCachedItems(job) {
  const n = job.lines.length;
  try {
    const stored = (await api.storage.local.get(job.cacheKey))[job.cacheKey];
    if (!stored || stored.v !== CACHE_SCHEMA_VERSION) return;
    if (job.kind === 'translate') {
      if (Array.isArray(stored.translations) && stored.translations.length === n) {
        job.items = stored.translations.map((t) => (t == null ? null : String(t)));
        // Cached before inject.js ordered a cue's lines top to bottom: the
        // translation has them in the old order, so these are asked for again.
        if (job.reordered && !stored.ordered) for (const i of job.reordered) if (i < n) job.items[i] = null;
      }
    } else if (stored.level === job.level && Array.isArray(stored.annotations) && stored.annotations.length === n) {
      job.items = stored.annotations.map((a) => (a == null ? null : sanitizeAnnotations(a)));
    }
  } catch (e) { /* treat as no cache */ }
}

function cacheValue(job) {
  if (job.kind === 'translate') {
    const value = {
      v: CACHE_SCHEMA_VERSION, translations: job.items.slice(), savedAt: Date.now(),
      targetLang: job.targetLang, sourceLang: job.sourceLang
    };
    if (job.reordered) value.ordered = true; // see loadCachedItems
    return value;
  }
  return { v: CACHE_SCHEMA_VERSION, level: job.level, annotations: job.items.slice(), savedAt: Date.now() };
}

// P-7: a long episode finishes a chunk every second or two, and each write
// stores the whole episode, so writes are throttled to one per
// SAVE_INTERVAL_MS (first one right away, the rest trailing). flushSave()
// writes anything still queued when the job ends or stops.
const SAVE_INTERVAL_MS = 1000;

function scheduleSave(job) {
  if (job.save.timer) return null; // a trailing write is already queued
  const wait = Math.max(0, (job.save.lastAt || 0) + SAVE_INTERVAL_MS - Date.now());
  if (wait === 0) return writeSave(job);
  job.save.timer = setTimeout(() => {
    job.save.timer = null;
    writeSave(job);
  }, wait);
  return null;
}

// Writes are coalesced: one at a time, always of the latest in-memory state.
function writeSave(job) {
  job.save.lastAt = Date.now();
  if (job.save.running) {
    job.save.again = true;
    return job.save.running;
  }
  job.save.running = (async () => {
    // Yield first, so the `running = null` below can never run before this
    // promise has been stored (flushSave would then wait on it forever).
    await null;
    do {
      job.save.again = false;
      if (job.superseded()) break;
      await setCacheWithFallback(job.cacheKey, cacheValue(job));
    } while (job.save.again);
    job.save.running = null;
  })();
  return job.save.running;
}

async function flushSave(job) {
  if (job.save.timer) {
    clearTimeout(job.save.timer);
    job.save.timer = null;
    writeSave(job);
  }
  while (job.save.running) await job.save.running;
}

async function runWorker(job) {
  while (!job.stopped()) {
    const chunk = job.queue.shift();
    if (!chunk) return;
    if (isComplete(job.items, chunk[0], chunk[1])) continue;
    try {
      await runChunkWithRetry(job, chunk);
    } catch (e) {
      if (job.stopped()) return;
      const code = e && e.code ? normalizeCode(e.code) : 'provider-error';
      if (FATAL_CODES.has(code) || ++job.consecutiveFailures >= MAX_CONSECUTIVE_CHUNK_FAILURES) {
        if (!job.failure) job.failure = e;
        return;
      }
      // Give up on this chunk only: its items stay null (never cached as
      // '' or []), so a later job retries exactly these lines.
      job.failedChunks++;
      job.lastChunkError = e;
      dbg('chunk', chunk, 'skipped after', code);
    }
  }
}

async function runChunkWithRetry(job, chunk) {
  let attempt = 0;
  let rateLimited = 0;
  for (;;) {
    await paceRequest(job);
    if (job.stopped()) return;
    try {
      return await runChunk(job, chunk);
    } catch (e) {
      if (job.stopped()) throw e;
      const code = e && e.code ? normalizeCode(e.code) : 'provider-error';
      if (code === 'rate-limited') {
        if (rateLimited >= RATE_LIMIT_DELAYS_MS.length) throw e;
        const wait = rateLimitDelay(e, rateLimited++);
        dbg('chunk', chunk, 'rate-limited - every request waits', wait, 'ms');
        pauseForRateLimit(job, wait);
        continue;
      }
      if (!TRANSIENT_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw e;
      dbg('chunk', chunk, 'failed with', code, '- retrying');
      await sleep(RETRY_DELAYS_MS[attempt++]);
      if (job.stopped()) return;
    }
  }
}

async function runChunk(job, chunk) {
  const start = chunk[0];
  const end = chunk[1];
  const lines = job.lines.slice(start, end);
  let results;
  if (job.kind === 'translate') {
    const glossary = job.glossary.ready ? job.glossary.value : null;
    // Pass this batch's aligned official-subtitle lines unless the glossary
    // is ready: sending both would just burn tokens.
    const reference = !glossary && job.referenceLines ? job.referenceLines.slice(start, end) : null;
    const translations = await MSTranslator.translate({
      movieId: job.movieId, totalCues: job.totalCues,
      lines: lines, targetLang: job.targetLang, reference: reference, glossary: glossary
    });
    if (!Array.isArray(translations)) throw codedError('provider-error', 'reply has no translations');
    // A non-empty line that comes back empty was refused or got no answer:
    // it stays null, in memory and in the cache, so a later job asks again.
    results = lines.map((line, j) => {
      const t = translations[j];
      if (t != null && String(t).trim()) return String(t);
      return line.trim() ? null : '';
    });
  } else {
    const annotations = await MSTranslator.annotate({
      movieId: job.movieId,
      totalCues: job.totalCues,
      lines: lines,
      // Two read-only lines before the chunk, so a chunk boundary never
      // strands a pronoun or a sentence split across cues.
      context: job.lines.slice(Math.max(0, start - 2), start),
      reference: job.referenceLines ? job.referenceLines.slice(start, end) : lines.map(() => null),
      sourceLang: job.sourceLang,
      targetLang: job.targetLang,
      level: job.level
    });
    if (!Array.isArray(annotations)) throw codedError('provider-error', 'reply has no annotations');
    results = lines.map((_, j) => sanitizeAnnotations(annotations[j]));
  }
  if (job.superseded()) return;
  job.consecutiveFailures = 0;
  for (let j = 0; j < results.length; j++) job.items[start + j] = results[j];
  scheduleSave(job);
  postJob(job, { type: 'progress', kind: job.kind, start: start, items: results });
  if (job.glossaryDeferred) {
    job.glossaryDeferred = false;
    startGlossary(job);
  }
}

// The viewer seeked: work on the chunks at/after `index` first.
function prioritize(conn, msg) {
  const movieId = String(msg.movieId || '');
  let job = conn.job;
  if (!job || job.kind !== msg.kind || job.movieId !== movieId) {
    job = null;
    for (const j of runningJobs) {
      if (j.kind === msg.kind && j.movieId === movieId) { job = j; break; }
    }
  }
  if (!job || job.stopped() || !job.queue.length) return;
  const index = Math.max(0, Number(msg.index) || 0);
  job.queue = MS.orderChunks(job.queue, index, job.lines.length);
  dbg('prioritize', job.key, 'index', index, 'next chunk', job.queue[0]);
}

// Kicked off alongside the batches, not awaited; lives only as long as its job.
function startGlossary(job) {
  const stale = () => job.superseded() || !!job.failure || job.ended;
  resolveGlossary(job.movieId, job.targetLang, job.sourceLang, job.lines, job.referenceLines, stale)
    .then((g) => {
      job.glossary.ready = true;
      job.glossary.value = g;
      dbg('glossary ready for', job.key, '- terms:', g ? Object.keys(g).length : 0);
    })
    .catch((e) => {
      job.glossary.ready = true;
      job.glossary.value = null;
      dbg('glossary failed for', job.key, String(e && e.message || e));
    });
}

// Builds (or reuses a cached) episode-wide glossary from the source/official
// pairs, GLOSSARY_SEGMENT_SIZE pairs per call; a failed segment contributes
// nothing.
async function resolveGlossary(movieId, targetLang, sourceLang, lines, referenceLines, stale) {
  if (!Array.isArray(referenceLines)) return null;
  const glossaryCacheKey = MS.glossaryKey(movieId, targetLang, sourceLang);
  try {
    const stored = (await api.storage.local.get(glossaryCacheKey))[glossaryCacheKey];
    if (stored && stored.v === CACHE_SCHEMA_VERSION && stored.glossary && Object.keys(stored.glossary).length) {
      return stored.glossary;
    }
  } catch (e) { /* treat as no cache */ }

  const pairs = [];
  for (let i = 0; i < lines.length; i++) {
    if (referenceLines[i]) pairs.push({ source: lines[i], reference: referenceLines[i] });
  }
  if (pairs.length < GLOSSARY_MIN_PAIRS) return null;

  // Tally translations per term across all segments.
  const counts = {}; // term -> { translation -> occurrences }
  for (let i = 0; i < pairs.length; i += GLOSSARY_SEGMENT_SIZE) {
    if (stale()) return null;
    const segment = pairs.slice(i, i + GLOSSARY_SEGMENT_SIZE);
    try {
      const glossary = await MSTranslator.extractGlossary({
        movieId: movieId, totalCues: lines.length, pairs: segment, targetLang: targetLang
      });
      if (glossary && typeof glossary === 'object') {
        for (const term of Object.keys(glossary)) {
          const translation = glossary[term];
          if (!translation) continue;
          if (!counts[term]) counts[term] = {};
          counts[term][translation] = (counts[term][translation] || 0) + 1;
        }
      }
    } catch (e) { dbg('glossary: segment', i, 'failed', e && e.code); }
  }

  // A term is only trusted with a clear winner: 2+ corroborating extractions
  // AND strictly more than the runner-up.
  const glossary = {};
  for (const term of Object.keys(counts)) {
    const variants = counts[term];
    const ranked = Object.keys(variants).sort((a, b) => variants[b] - variants[a]);
    const bestCount = variants[ranked[0]];
    const runnerUpCount = ranked[1] ? variants[ranked[1]] : 0;
    if (bestCount >= 2 && bestCount > runnerUpCount) glossary[term] = ranked[0];
  }
  if (!Object.keys(glossary).length) return null;
  await setCacheWithFallback(glossaryCacheKey, { v: CACHE_SCHEMA_VERSION, glossary: glossary, savedAt: Date.now() });
  return glossary;
}

// DOM fallback: one line at a time, for either kind.
function handleLine(conn, msg) {
  const kind = msg.kind === 'annotate' ? 'annotate' : 'translate';
  const text = msg.text == null ? '' : String(msg.text);
  if (!text) return;
  const targetLang = String(msg.targetLang || '');
  const level = String(msg.level || MS.DEFAULT_SETTINGS.annotateLevel);
  const cacheId = [kind, targetLang, kind === 'annotate' ? level : '', text].join('\u0000');
  if (lineCache.has(cacheId)) {
    const hit = lineCache.get(cacheId);
    lineCache.delete(cacheId);
    lineCache.set(cacheId, hit);
    post(conn, { type: 'line-result', kind: kind, text: text, result: hit });
    return;
  }
  // The cached engine info is enough here (no lookup per line); unknown
  // counts as one-request-at-a-time.
  if (profileFor(engineInfo.engine) !== ENGINE_PROFILES.local) {
    runLine(conn, msg, kind, text, targetLang, level, cacheId);
    return;
  }
  if (lineGate.busy) {
    const older = lineGate.waiting.get(conn);
    if (older) {
      post(conn, { type: 'line-result', kind: older.kind === 'annotate' ? 'annotate' : 'translate', text: String(older.text), dropped: true });
    }
    lineGate.waiting.set(conn, msg);
    return;
  }
  lineGate.busy = true;
  runLine(conn, msg, kind, text, targetLang, level, cacheId).finally(() => {
    lineGate.busy = false;
    drainLineGate();
  });
}

function drainLineGate() {
  while (!lineGate.busy && lineGate.waiting.size) {
    const [conn, msg] = lineGate.waiting.entries().next().value;
    lineGate.waiting.delete(conn);
    if (!conn.dead) handleLine(conn, msg);
  }
}

async function runLine(conn, msg, kind, text, targetLang, level, cacheId) {
  // Refreshes the engine status for the next line's routing.
  currentEngine().catch(() => {});
  try {
    let result;
    if (kind === 'translate') {
      const translations = await MSTranslator.translate({
        movieId: msg.movieId || '', lines: [text], targetLang: targetLang
      });
      result = Array.isArray(translations) && translations[0] != null ? String(translations[0]) : '';
    } else {
      const annotations = await MSTranslator.annotate({
        movieId: msg.movieId || '',
        lines: [text], context: [], reference: [null],
        // `sourceLang` is an optional extra on the 'line' message.
        sourceLang: String(msg.sourceLang || ''), targetLang: targetLang, level: level
      });
      result = sanitizeAnnotations(Array.isArray(annotations) ? annotations[0] : null);
    }
    // An empty translation is a refusal or a missing answer, not something
    // to hand every tab for the rest of the session.
    if (kind !== 'translate' || result.trim()) {
      lineCache.set(cacheId, result);
      while (lineCache.size > LINE_CACHE_MAX) lineCache.delete(lineCache.keys().next().value);
    }
    post(conn, { type: 'line-result', kind: kind, text: text, result: result });
  } catch (e) {
    post(conn, { type: 'line-result', kind: kind, text: text, code: e && e.code ? normalizeCode(e.code) : 'native-unavailable' });
  }
}

// Records series/episode/season metadata for this episode's cache group,
// for the options page's cache list. Best effort.
async function handleEpisodeTitle({ movieId, targetLang, sourceLang, seriesTitle, episodeTitle, seasonNumber }) {
  if (!movieId || !seriesTitle) return;
  const key = TITLE_META_PREFIX + MS.cacheGroup(movieId, targetLang, sourceLang);
  try {
    await api.storage.local.set({
      [key]: {
        seriesTitle: seriesTitle,
        episodeTitle: episodeTitle || null,
        seasonNumber: typeof seasonNumber === 'number' ? seasonNumber : null
      }
    });
  } catch (e) { dbg('handleEpisodeTitle failed:', String(e && e.message || e)); }
}

// ---------------------------------------------------------------------------
// Cache maintenance
// ---------------------------------------------------------------------------

// Group part (movieId:targetLang:sourceLang) of any 'ms:' cache key.
function cacheGroupOfKey(key) {
  if (key.startsWith(MS.GLOSSARY_PREFIX)) return key.slice(MS.GLOSSARY_PREFIX.length);
  if (key.startsWith(MS.ANNOTATE_PREFIX)) return key.slice(MS.ANNOTATE_PREFIX.length);
  return key.slice(MS.CACHE_PREFIX.length);
}

// Sweeps out entries from an older cache schema, then trims the rest down to
// MAX_CACHED_EPISODES by age. Called after every completed job.
async function pruneCache() {
  try {
    // P-8: the in-memory summaries already know every key's schema and age.
    const summaries = await cacheSummaries();
    const keys = [...summaries.keys()].filter((k) => k.startsWith(MS.CACHE_PREFIX));
    const stale = keys.filter((k) => summaries.get(k).v !== CACHE_SCHEMA_VERSION);
    if (stale.length) await api.storage.local.remove(stale);

    const staleSet = new Set(stale);
    const fresh = keys
      .filter((k) => !staleSet.has(k))
      .map((k) => ({ key: k, savedAt: summaries.get(k).savedAt }))
      .sort((a, b) => a.savedAt - b.savedAt);
    let survivingKeys = fresh.map((e) => e.key);
    if (fresh.length > MAX_CACHED_EPISODES) {
      const evict = fresh.slice(0, fresh.length - MAX_CACHED_EPISODES).map((e) => e.key);
      await api.storage.local.remove(evict);
      const evictSet = new Set(evict);
      survivingKeys = survivingKeys.filter((k) => !evictSet.has(k));
    }
    await pruneOrphanedTitleMeta([...summaries.keys()], survivingKeys);
  } catch (e) { /* best effort */ }
}

// Removes title metadata whose cache group no longer exists.
async function pruneOrphanedTitleMeta(allKeys, survivingCacheKeys) {
  const alive = new Set(survivingCacheKeys.map(cacheGroupOfKey));
  const orphaned = allKeys
    .filter((k) => k.startsWith(TITLE_META_PREFIX) && !alive.has(k.slice(TITLE_META_PREFIX.length)));
  if (orphaned.length) await api.storage.local.remove(orphaned);
}

// Evicts the `count` oldest cache entries; used when a write fails.
async function evictOldestEntries(count) {
  try {
    const summaries = await cacheSummaries();
    const entries = [...summaries.keys()]
      .filter((k) => k.startsWith(MS.CACHE_PREFIX))
      .map((k) => ({ key: k, savedAt: summaries.get(k).savedAt }))
      .sort((a, b) => a.savedAt - b.savedAt);
    if (!entries.length) return false;
    await api.storage.local.remove(entries.slice(0, Math.min(count, entries.length)).map((e) => e.key));
    return true;
  } catch (e) { return false; }
}

// A write that fails frees some room and retries once; if that fails too,
// this write is skipped quietly instead of aborting the job.
async function setCacheWithFallback(key, value) {
  try {
    await api.storage.local.set({ [key]: value });
    return true;
  } catch (e) {
    dbg('cache write failed, evicting oldest entries and retrying:', String(e && e.message || e));
    if (!(await evictOldestEntries(5))) return false;
    try {
      await api.storage.local.set({ [key]: value });
      return true;
    } catch (e2) {
      dbg('cache write retry still failed:', String(e2 && e2.message || e2));
      return false;
    }
  }
}

function approxCacheBytes(key, value) {
  try { return new Blob([key + JSON.stringify(value)]).size; } catch (e) { return 0; }
}

// ---------------------------------------------------------------------------
// P-1 / P-8: cache summaries. Instead of reading every cached episode with
// storage.local.get(null) and re-serializing it on each cache listing or
// prune, each 'ms:' / title-meta key is summarized once (size, age, line
// count, schema) and kept current from storage.onChanged. The listing built
// from it is identical to buildCacheIndex(all).
// ---------------------------------------------------------------------------
const cacheMemo = { summaries: null, loading: null, pending: null, index: null };

function isCacheSummaryKey(key) {
  return key.startsWith(MS.CACHE_PREFIX) || key.startsWith(TITLE_META_PREFIX);
}

function summarizeCacheEntry(key, value) {
  if (key.startsWith(TITLE_META_PREFIX)) {
    const meta = value || {};
    return {
      meta: true,
      seriesTitle: meta.seriesTitle || null,
      episodeTitle: meta.episodeTitle || null,
      seasonNumber: typeof meta.seasonNumber === 'number' ? meta.seasonNumber : null
    };
  }
  return {
    meta: false,
    v: value ? value.v : undefined,
    savedAt: (value && value.savedAt) || 0,
    bytes: approxCacheBytes(key, value),
    translations: Array.isArray(value && value.translations) ? value.translations.length : null,
    annotations: Array.isArray(value && value.annotations) ? value.annotations.length : null
  };
}

function summarizeAll(all) {
  const map = new Map();
  for (const key of Object.keys(all)) {
    if (isCacheSummaryKey(key)) map.set(key, summarizeCacheEntry(key, all[key]));
  }
  return map;
}

function applyCacheChanges(map, changes) {
  for (const key of Object.keys(changes)) {
    if (!isCacheSummaryKey(key)) continue;
    const change = changes[key] || {};
    if (change.newValue === undefined) map.delete(key);
    else map.set(key, summarizeCacheEntry(key, change.newValue));
  }
}

/** The per-key summaries, read from storage once per worker lifetime. */
function cacheSummaries() {
  if (cacheMemo.summaries) return Promise.resolve(cacheMemo.summaries);
  if (!cacheMemo.loading) {
    cacheMemo.pending = [];
    cacheMemo.loading = api.storage.local.get(null).then((all) => {
      const map = summarizeAll(all);
      // Changes that landed while the snapshot was read win: each carries the final value.
      for (const changes of cacheMemo.pending || []) applyCacheChanges(map, changes);
      cacheMemo.summaries = map;
      return map;
    }).finally(() => {
      cacheMemo.loading = null;
      cacheMemo.pending = null;
    });
  }
  return cacheMemo.loading;
}

// Called from the single storage.onChanged listener above.
function onCacheStorageChanged(changes) {
  if (!Object.keys(changes).some(isCacheSummaryKey)) return;
  cacheMemo.index = null;
  if (cacheMemo.summaries) applyCacheChanges(cacheMemo.summaries, changes);
  else if (cacheMemo.pending) cacheMemo.pending.push(changes);
}

// One row per movieId:targetLang:sourceLang, merging the translation entry
// with its glossary and annotation entries and its title metadata.
function buildCacheIndex(all) {
  return buildCacheIndexFromSummaries(summarizeAll(all));
}

function buildCacheIndexFromSummaries(summaries) {
  const groups = {};
  function groupFor(rest) {
    if (!groups[rest]) {
      const [movieId, targetLang, sourceLang] = rest.split(':');
      groups[rest] = {
        movieId: movieId, targetLang: targetLang, sourceLang: sourceLang,
        lineCount: 0, bytes: 0, savedAt: 0, seriesTitle: null, episodeTitle: null, seasonNumber: null,
        hasTranslation: false
      };
    }
    return groups[rest];
  }
  for (const [key, s] of summaries) {
    if (s.meta) {
      const g = groupFor(key.slice(TITLE_META_PREFIX.length));
      g.seriesTitle = s.seriesTitle;
      g.episodeTitle = s.episodeTitle;
      g.seasonNumber = s.seasonNumber;
      continue;
    }
    const g = groupFor(cacheGroupOfKey(key));
    g.bytes += s.bytes;
    g.savedAt = Math.max(g.savedAt, s.savedAt);
    if (key.startsWith(MS.GLOSSARY_PREFIX)) continue;
    if (key.startsWith(MS.ANNOTATE_PREFIX)) {
      if (!g.hasTranslation && s.annotations != null) g.lineCount = s.annotations;
      continue;
    }
    g.hasTranslation = true;
    g.lineCount = s.translations != null ? s.translations : 0;
  }
  return Object.values(groups)
    .filter((g) => g.bytes > 0 || g.lineCount > 0)
    .map((g) => ({
      movieId: g.movieId, targetLang: g.targetLang, sourceLang: g.sourceLang,
      lineCount: g.lineCount, bytes: g.bytes, savedAt: g.savedAt,
      seriesTitle: g.seriesTitle, episodeTitle: g.episodeTitle, seasonNumber: g.seasonNumber
    }));
}

async function syncCacheIndex() {
  try {
    if (cacheMemo.index) return cacheMemo.index.map((row) => Object.assign({}, row));
    const index = buildCacheIndexFromSummaries(await cacheSummaries());
    // A change during the build already cleared the memo; don't resurrect it.
    if (cacheMemo.summaries) cacheMemo.index = index;
    return index.map((row) => Object.assign({}, row));
  } catch (e) {
    return [];
  }
}

// Deletes cache entries: everything (`clearAll`), or the groups given as
// {movieId, targetLang, sourceLang}.
async function applyCacheDeleteRequest(req) {
  if (!req) return;
  if (req.clearAll) {
    const keys = [...(await cacheSummaries()).keys()];
    if (keys.length) await api.storage.local.remove(keys);
    return;
  }
  if (Array.isArray(req.groups) && req.groups.length) {
    const keys = [];
    for (const g of req.groups) {
      if (!g || !g.movieId) continue;
      keys.push(
        MS.translateKey(g.movieId, g.targetLang, g.sourceLang),
        MS.glossaryKey(g.movieId, g.targetLang, g.sourceLang),
        MS.annotateKey(g.movieId, g.targetLang, g.sourceLang),
        TITLE_META_PREFIX + MS.cacheGroup(g.movieId, g.targetLang, g.sourceLang)
      );
    }
    if (keys.length) await api.storage.local.remove(keys);
  }
}

// ---------------------------------------------------------------------------
// Engine / settings handlers
// ---------------------------------------------------------------------------

async function readHostedSnapshot(engine) {
  let quota = null;
  let hostedUsage = null;
  if (typeof MSHostedLLM !== 'undefined') {
    try {
      const cached = await MSHostedLLM.getCachedQuota();
      quota = cached.quota || null;
      if (engine && engine.active === 'hosted' && engine.ready && quota && (Date.now() - cached.updatedAt) > MSHostedLLM.QUOTA_STALE_MS) {
        MSHostedLLM.getQuota().catch(() => {});
      }
    } catch (e) { /* best effort */ }
    try {
      hostedUsage = await MSHostedLLM.getUsage();
    } catch (e) { /* best effort */ }
  }
  return { quota: quota, hostedUsage: hostedUsage };
}

// The reply content.js and the popup read every minute (and the popup every
// few seconds): overlay styles, shared prefs, engine status, and hosted quota/usage.
async function pingNative() {
  const { config, engine } = await engineStatusNow();
  rememberEngine(engine);
  const { quota, hostedUsage } = await readHostedSnapshot(engine);
  const reply = {
    ok: true,
    styles: config.styles,
    engine: engine,
    engineReady: !!(engine && engine.active),
    quota: quota,
    hostedUsage: hostedUsage
  };
  if (config.prefs) reply.prefs = config.prefs;
  return reply;
}

// Newest updatedAt wins between the caller's prefs and config.prefs; fields
// the request leaves out keep their stored value. The settings object in
// storage.local is brought along when it is older, so an options-page change
// reaches every Netflix tab through storage.onChanged.
async function setPrefs(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    return { ok: false, error: 'bad-request' };
  }
  const updatedAt = raw.updatedAt;
  const config = await MSConfig.updateConfig((c) => {
    const stored = c.prefs;
    if (!(updatedAt > (stored ? stored.updatedAt : -1))) return;
    const next = { updatedAt: updatedAt };
    const pick = (k) => (typeof raw[k] === 'string' ? raw[k] : (stored && stored[k]));
    for (const k of ['mode', 'targetLang', 'annotateLevel']) {
      const v = pick(k);
      if (typeof v === 'string') next[k] = v;
    }
    c.prefs = next;
  });
  try {
    const got = await api.storage.local.get('settings');
    const settings = MS.mergeSettings(got.settings);
    const rec = MS.reconcilePrefs(settings, config.prefs);
    if (rec.adopt) await api.storage.local.set({ settings: MS.storedSettings(rec.adopt) });
  } catch (e) { dbg('settings sync failed:', String(e && e.message || e)); }
  const reply = { ok: true };
  if (config.prefs) reply.prefs = config.prefs;
  return reply;
}

function normalizeProviderArg(p) {
  return MSCloudLLM.PROVIDERS[p] ? p : null;
}

// Everything the options page needs to draw the engine card, never a key.
async function engineGet() {
  const [config, secrets] = await Promise.all([MSConfig.loadConfig(), MSConfig.loadSecrets()]);
  const hasKeys = {};
  for (const id of MSCloudLLM.PROVIDER_IDS) hasKeys[id] = !!secrets[id];
  const engine = MSTranslator.engineStatus(config, secrets);
  rememberEngine(engine);
  const { quota, hostedUsage } = await readHostedSnapshot(engine);
  return {
    ok: true,
    cloud: config.cloud,
    engineKind: config.engine,
    hasKeys: hasKeys,
    cloudConsent: Object.assign({}, config.cloudConsent),
    hostedConsent: config.hostedConsent || null,
    hostedDeclined: config.hostedDeclined || null,
    onboardingCompleted: config.onboardingCompleted,
    engine: engine,
    engineReady: !!(engine && engine.active),
    quota: quota,
    hostedUsage: hostedUsage
  };
}

async function engineUseHosted(msg) {
  const saved = await MSConfig.updateConfig((c) => {
    c.engine = 'hosted';
    if (msg && msg.consentAccepted === true) MSConfig.recordHostedConsent(c);
  });
  const engine = MSTranslator.engineStatus(saved, await MSConfig.loadSecrets());
  rememberEngine(engine);
  broadcastEngineChanged(engine);
  const { quota, hostedUsage } = await readHostedSnapshot(engine);
  return { ok: true, engine: engine, engineReady: !!engine.ready, quota: quota, hostedUsage: hostedUsage };
}

// H-3: the options page consent dialog's 「同意並使用」. Records consent without changing
// which engine is selected.
async function hostedConsent() {
  const saved = await MSConfig.updateConfig((c) => { MSConfig.recordHostedConsent(c); c.onboardingCompleted = true; });
  const engine = MSTranslator.engineStatus(saved, await MSConfig.loadSecrets());
  rememberEngine(engine);
  broadcastEngineChanged(engine);
  return { ok: true, engine: engine, hostedConsent: saved.hostedConsent };
}

// The first-run dialog's 「不同意」: nothing goes to the hosted service, and
// the engine moves off hosted so only BYOK (advanced) can run.
async function hostedDecline() {
  const saved = await MSConfig.updateConfig((c) => {
    MSConfig.recordHostedDecline(c);
    c.onboardingCompleted = true;
    if (c.engine === 'hosted' || c.engine === 'auto') c.engine = 'cloud';
  });
  const engine = MSTranslator.engineStatus(saved, await MSConfig.loadSecrets());
  rememberEngine(engine);
  broadcastEngineChanged(engine);
  return { ok: true, engine: engine, hostedDeclined: saved.hostedDeclined };
}

async function hostedConsented() {
  return MSConfig.hasHostedConsent(await MSConfig.loadConfig());
}

const CONSENT_REQUIRED = { ok: false, error: 'consent-required', detail: '使用免費內建 AI 前，請先同意資料使用說明。' };

async function hostedRegisterSignals(msg) {
  if (typeof MSHostedLLM === 'undefined') return { ok: false, error: 'native-unavailable' };
  // H-3: no registration (device id + IP reach the server) before consent.
  if (!(await hostedConsented())) return { ok: true, upgraded: false, quota: null, consentRequired: true };
  try {
    const res = await MSHostedLLM.saveDeviceSignals(msg && msg.signals);
    return { ok: true, upgraded: !!res.upgraded, quota: res.quota || null };
  } catch (e) {
    // Registration is best-effort during page init; don't surface noisy errors.
    const cached = await MSHostedLLM.getCachedQuota().catch(() => ({ quota: null }));
    return { ok: true, upgraded: false, quota: cached.quota || null, detail: errorDetail(e) };
  }
}

async function hostedRefreshQuota() {
  if (typeof MSHostedLLM === 'undefined') return { ok: false, error: 'native-unavailable' };
  if (!(await hostedConsented())) return CONSENT_REQUIRED;
  try {
    const quota = await MSHostedLLM.getQuota();
    return { ok: true, quota: quota };
  } catch (e) {
    return { ok: false, error: e && e.code ? normalizeCode(e.code) : 'network', detail: errorDetail(e), quota: e && e.quota ? e.quota : null };
  }
}

async function hostedTest(msg) {
  if (typeof MSHostedLLM === 'undefined') return { ok: false, error: 'native-unavailable' };
  if (!(await hostedConsented())) return CONSENT_REQUIRED;
  try {
    const res = await MSHostedLLM.testEngine((msg && msg.targetLang) || 'zh-TW');
    return { ok: true, latencyMs: res.latencyMs, sample: res.sample, model: res.model, quota: res.quota };
  } catch (e) {
    return { ok: false, error: e && e.code ? normalizeCode(e.code) : 'provider-error', detail: errorDetail(e), quota: e && e.quota ? e.quota : null };
  }
}

async function hostedUsageGet() {
  if (typeof MSHostedLLM === 'undefined') return { ok: false, error: 'native-unavailable' };
  const [usage, cached] = await Promise.all([
    MSHostedLLM.getUsage(),
    MSHostedLLM.getCachedQuota()
  ]);
  return { ok: true, usage: usage, quota: cached.quota || null };
}

// The key a test / model list should use: the one typed in, else (when
// asked, or nothing was typed) the saved one.
async function keyForRequest(provider, apiKey, useSavedKey) {
  const typed = MSConfig.trimWS(apiKey || '');
  if (typed && !useSavedKey) return { key: typed, typed: true };
  const saved = await MSConfig.getSecret(provider);
  return { key: saved || '', typed: false };
}

function validateCustomURL(provider, baseURL) {
  if (provider !== 'custom') return null;
  const problem = MSConfig.baseURLProblem(baseURL || '');
  return problem ? { ok: false, error: 'bad-url', detail: problem } : null;
}

// 「測試並儲存」: runs the fixed test sentence through the settings typed in
// and saves settings, key and consent only when it passes, so a failed test
// leaves the working engine alone.
async function engineTestAndSave(msg) {
  const provider = normalizeProviderArg(msg.provider);
  if (!provider) return { ok: false, error: 'bad-request', detail: '不支援這個 AI 服務。' };
  const info = MSCloudLLM.PROVIDERS[provider];
  const baseURL = provider === 'custom' ? MSConfig.trimWS(msg.baseURL || '') : '';
  const model = MSConfig.trimWS(msg.model || '');
  const badURL = validateCustomURL(provider, baseURL);
  if (badURL) return badURL;
  if (provider === 'custom' && !model) {
    return { ok: false, error: 'model-required', detail: '請填寫模型名稱。' };
  }
  const { key, typed } = await keyForRequest(provider, msg.apiKey, msg.useSavedKey === true);
  if (info.keyRequired && !key) {
    return { ok: false, error: 'key-required', detail: '請貼上 API Key。' };
  }
  const config = await MSConfig.loadConfig();
  const consented = msg.consentAccepted === true || MSConfig.hasCloudConsent(config, provider, baseURL);
  if (!consented) {
    return {
      ok: false, error: 'consent-required',
      detail: '請先勾選同意把字幕文字傳送給「' + (provider === 'custom' ? baseURL : info.consentRecipient) + '」。'
    };
  }

  const client = MSCloudLLM.createClient({ provider: provider, model: model, baseURL: baseURL, apiKey: key || null });
  let result;
  try {
    result = await MSTranslator.testEngine(client);
  } catch (e) {
    return { ok: false, error: e && e.code ? normalizeCode(e.code) : 'provider-error', detail: errorDetail(e) };
  }

  if (typed) await MSConfig.saveSecret(provider, key);
  else if (provider === 'custom' && !key) await MSConfig.removeSecret('custom');
  const saved = await MSConfig.updateConfig((c) => {
    c.cloud = { provider: provider, model: model, baseURL: provider === 'custom' ? baseURL : (c.cloud.baseURL || '') };
    c.engine = 'cloud';
    if (msg.consentAccepted === true || !MSConfig.hasCloudConsent(c, provider, baseURL)) {
      MSConfig.recordCloudConsent(c, provider, baseURL);
    }
  });
  const engine = MSTranslator.engineStatus(saved, await MSConfig.loadSecrets());
  rememberEngine(engine);
  broadcastEngineChanged(engine);
  return { ok: true, latencyMs: result.latencyMs, sample: result.sample, engine: engine };
}

// 「移除設定 / API Key」. Consent stays (switching back doesn't ask again).
async function engineRemoveKey(msg) {
  const provider = normalizeProviderArg(msg.provider);
  if (!provider) return { ok: false, error: 'bad-request' };
  await MSConfig.removeSecret(provider);
  const saved = await MSConfig.updateConfig((c) => {
    if (provider === 'custom' && c.cloud.provider === 'custom') {
      c.cloud = { provider: 'custom', model: '', baseURL: '' };
    }
  });
  const engine = MSTranslator.engineStatus(saved, await MSConfig.loadSecrets());
  rememberEngine(engine);
  broadcastEngineChanged(engine);
  return { ok: true, engine: engine };
}

async function engineListModels(msg) {
  const provider = normalizeProviderArg(msg.provider);
  if (!provider) return { ok: false, error: 'bad-request' };
  const baseURL = provider === 'custom' ? MSConfig.trimWS(msg.baseURL || '') : '';
  const badURL = validateCustomURL(provider, baseURL);
  if (badURL) return badURL;
  const { key } = await keyForRequest(provider, msg.apiKey, msg.useSavedKey === true);
  if (MSCloudLLM.PROVIDERS[provider].keyRequired && !key) {
    return { ok: false, error: 'key-required', detail: '請貼上 API Key。' };
  }
  const client = MSCloudLLM.createClient({ provider: provider, baseURL: baseURL, apiKey: key || null });
  try {
    return { ok: true, models: await client.listModels() };
  } catch (e) {
    return { ok: false, error: e && e.code ? normalizeCode(e.code) : 'provider-error', detail: errorDetail(e) };
  }
}

async function stylesSave(msg) {
  const saved = await MSConfig.updateConfig((c) => {
    c.styles = MSConfig.normalizeStyles(msg.styles);
  });
  return { ok: true, styles: saved.styles };
}

async function broadcastEngineChanged(engine) {
  try {
    const tabs = await api.tabs.query({ url: MS.NETFLIX_ORIGINS.slice() });
    for (const tab of tabs) {
      if (tab.id == null) continue;
      api.tabs.sendMessage(tab.id, { type: 'engine-changed', engine: engine }).catch(() => {});
    }
  } catch (e) { dbg('broadcast failed:', String(e && e.message || e)); }
}

// ---------------------------------------------------------------------------
// Options page
// ---------------------------------------------------------------------------
const OPTIONS_PAGES = new Set(['welcome', 'general', 'styles', 'vocab', 'cache', 'about']);

function optionsURL(destination) {
  const d = String(destination || '').replace(/^#/, '');
  return api.runtime.getURL('options.html') + '#' + (OPTIONS_PAGES.has(d) ? d : 'general');
}

async function findOptionsTab() {
  const base = api.runtime.getURL('options.html');
  if (api.runtime.getContexts) {
    try {
      const contexts = await api.runtime.getContexts({ contextTypes: ['TAB'] });
      const hit = contexts.find((c) => c.tabId != null && c.tabId >= 0 &&
        typeof c.documentUrl === 'string' && c.documentUrl.startsWith(base));
      if (hit) return { id: hit.tabId, windowId: hit.windowId };
    } catch (e) { /* fall back to tabs.query */ }
  }
  try {
    const tabs = await api.tabs.query({ url: base + '*' });
    if (tabs.length) return tabs[0];
  } catch (e) { /* no access */ }
  return null;
}

// Focuses an open options tab (moving it to `destination`) or opens one.
async function openOptions(destination) {
  const url = optionsURL(destination);
  const tab = await findOptionsTab();
  if (tab && tab.id != null) {
    try {
      await api.tabs.update(tab.id, { url: url, active: true });
      if (tab.windowId != null && api.windows) await api.windows.update(tab.windowId, { focused: true });
      return { ok: true };
    } catch (e) { /* closed meanwhile: open a new one */ }
  }
  try {
    await api.tabs.create({ url: url });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: 'open-failed', detail: errorDetail(e) };
  }
}

api.runtime.onInstalled.addListener((details) => {
  if (details && details.reason === 'install') {
    api.tabs.create({ url: api.runtime.getURL('options.html') + '#welcome' }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

// content.js's 「整理本集單字」: stages the transcript and starts organizing
// it right away (the click is the consent). The popup follows the work
// through `vocab-status`; the options page shows it under #vocab. A Netflix
// tab is left in front unless the caller asks for the options page.
async function organizeVocab(payload, openPage) {
  const res = await MSVocab.enqueue(payload || {});
  if (res && res.ok) {
    ensureKeepAlive();
    if (openPage) await openOptions('vocab');
  }
  return res;
}

// ---------------------------------------------------------------------------
// One-off requests from the popup, content scripts and the options page
// ---------------------------------------------------------------------------
function reply(sendResponse, promise) {
  Promise.resolve(promise)
    .then((res) => sendResponse(res || { ok: false, error: 'empty-response' }))
    .catch((e) => sendResponse({
      ok: false,
      error: e && e.code ? normalizeCode(e.code) : 'native-unavailable',
      detail: errorDetail(e)
    }));
  return true; // async response
}

// Requests that change engine settings, read the cache or edit the word
// lists: only the extension's own pages (popup, options) may send them, never
// a content script running on a Netflix page.
function fromExtensionPage(sender) {
  if (!sender || sender.id !== api.runtime.id) return false;
  const base = api.runtime.getURL('');
  return typeof sender.url === 'string' && sender.url.startsWith(base);
}

const PAGE_HANDLERS = {
  'engine-get': () => engineGet(),
  'engine-use-hosted': (msg) => engineUseHosted(msg),
  'hosted-consent': () => hostedConsent(),
  'hosted-decline': () => hostedDecline(),
  'engine-test-and-save': (msg) => engineTestAndSave(msg),
  'engine-remove-key': (msg) => engineRemoveKey(msg),
  'engine-list-models': (msg) => engineListModels(msg),
  'hosted-refresh-quota': () => hostedRefreshQuota(),
  'hosted-test': (msg) => hostedTest(msg),
  'hosted-usage-get': () => hostedUsageGet(),
  'styles-save': (msg) => stylesSave(msg),
  'cache-list': async () => ({ ok: true, entries: await syncCacheIndex() }),
  'cache-delete': async (msg) => { await applyCacheDeleteRequest(msg); return { ok: true }; },
  'onboarding-complete': async () => {
    await MSConfig.updateConfig((c) => { c.onboardingCompleted = true; });
    return { ok: true };
  },
  'vocab-list': async () => ({ ok: true, episodes: await MSVocab.listAll() }),
  'vocab-statuses': async () => ({ ok: true, statuses: await MSVocab.listStatuses() }),
  'vocab-retry': async (msg) => { const r = await MSVocab.retry(msg.movieId); ensureKeepAlive(); return r; },
  'vocab-delete-episode': (msg) => MSVocab.deleteEpisode(msg.movieId),
  'vocab-delete-word': (msg) => MSVocab.deleteWord(msg.movieId, msg.lemma),
  'vocab-dismiss-failed': (msg) => MSVocab.dismissFailed(msg.movieId)
};

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!globalThis.__multisubBackgroundReady) return false;
  if (!msg || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case 'ping-native':
      return reply(sendResponse, pingNative());
    case 'hosted-register-signals':
      return reply(sendResponse, hostedRegisterSignals(msg));
    case 'set-prefs':
      return reply(sendResponse, setPrefs(msg.prefs));
    case 'open-app':
      // The Safari popup's name for it; no destination meant the styles panel.
      return reply(sendResponse, openOptions(typeof msg.destination === 'string' ? msg.destination : 'styles'));
    case 'open-options':
      return reply(sendResponse, openOptions(msg.hash || msg.destination || 'general'));
    case 'organize-vocab':
      return reply(sendResponse, organizeVocab(msg.payload || {}, msg.openOptions === true));
    case 'vocab-status':
      return reply(sendResponse, MSVocab.getStatus(msg.movieId));
    default:
      break;
  }
  if (Object.prototype.hasOwnProperty.call(PAGE_HANDLERS, msg.type)) {
    if (!fromExtensionPage(sender)) {
      sendResponse({ ok: false, error: 'forbidden' });
      return false;
    }
    return reply(sendResponse, PAGE_HANDLERS[msg.type](msg));
  }
  return false;
});

// A fresh worker has no running vocabulary job: anything marked active was
// cut off when the previous worker stopped.
MSVocab.recover().catch((e) => dbg('vocab recover failed:', String(e && e.message || e)));

// Everything above ran: let the real listeners answer from now on.
globalThis.__multisubBackgroundReady = true;

// For unit tests that load this file in a vm with a fake `chrome`.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalizeCode, buildCacheIndex, syncCacheIndex, pruneCache, cacheGroupOfKey, sanitizeAnnotations, optionsURL,
    pingNative, setPrefs, engineGet, engineUseHosted, engineTestAndSave, engineRemoveKey, engineListModels,
    hostedRegisterSignals, hostedRefreshQuota, hostedTest, hostedUsageGet, hostedConsent, hostedDecline,
    stylesSave, applyCacheDeleteRequest, organizeVocab, openOptions, fromExtensionPage
  };
}
