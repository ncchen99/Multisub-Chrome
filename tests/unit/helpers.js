'use strict';
// Shared fakes for the unit tests: an in-memory chrome.storage.local, a
// scripted fetch, and fake Response objects. Zero dependencies.

const fs = require('node:fs');
const path = require('node:path');

const EXT = path.join(__dirname, '..', '..', 'extension');

/** chrome.storage.local look-alike (promise API, values deep-copied like Chrome). */
function createMemoryStorage(initial) {
  const data = new Map(Object.entries(initial || {}));
  const listeners = [];
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const area = {
    data,
    onChanged: listeners,
    async get(keys) {
      const out = {};
      if (keys == null) {
        for (const [k, v] of data) out[k] = clone(v);
        return out;
      }
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      for (const k of list) {
        if (data.has(k)) out[k] = clone(data.get(k));
        else if (keys && typeof keys === 'object' && !Array.isArray(keys)) out[k] = keys[k];
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(data.get(k)), newValue: clone(v) };
        data.set(k, clone(v));
      }
      for (const fn of listeners) fn(changes, 'local');
    },
    async remove(keys) {
      const list = typeof keys === 'string' ? [keys] : keys;
      const changes = {};
      for (const k of list) {
        if (data.has(k)) changes[k] = { oldValue: clone(data.get(k)) };
        data.delete(k);
      }
      if (Object.keys(changes).length) for (const fn of listeners) fn(changes, 'local');
    },
    async clear() { data.clear(); },
    snapshot() { return Object.fromEntries([...data].map(([k, v]) => [k, clone(v)])); }
  };
  return area;
}

/** Minimal fetch Response. */
function fakeResponse(status, body, headers) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const h = new Headers(headers || {});
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: h,
    async text() { return text; },
    async json() { return JSON.parse(text); }
  };
}

/**
 * fetch that answers from a queue of handlers (each a Response, a function
 * (url, init) -> Response, or an Error to throw). Records every call.
 */
function scriptedFetch(...script) {
  const calls = [];
  const queue = script.slice();
  const fn = async (url, init) => {
    const call = { url: String(url), init: init || {} };
    try { call.body = init && init.body ? JSON.parse(init.body) : undefined; } catch (e) { call.body = init.body; }
    calls.push(call);
    if (!queue.length) throw new Error('scriptedFetch: unexpected call #' + calls.length + ' to ' + url);
    const next = queue.length === 1 && fn.repeatLast ? queue[0] : queue.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(String(url), init || {}, calls.length) : next;
  };
  fn.calls = calls;
  fn.push = (...more) => queue.push(...more);
  fn.repeatLast = false;
  return fn;
}

/** Anthropic Messages API success body. */
function anthropicReply(text, extra) {
  return fakeResponse(200, Object.assign({
    id: 'msg_test', type: 'message', role: 'assistant',
    content: [{ type: 'text', text: text }],
    stop_reason: 'end_turn'
  }, extra || {}));
}

/** OpenAI chat-completions success body. */
function openaiReply(content, finishReason, messageExtra) {
  return fakeResponse(200, {
    id: 'chatcmpl-test',
    choices: [{ index: 0, finish_reason: finishReason || 'stop', message: Object.assign({ role: 'assistant', content: content }, messageExtra || {}) }]
  });
}

function readData(name) {
  return fs.readFileSync(path.join(EXT, 'data', name), 'utf8');
}

const noSleep = async () => {};

module.exports = {
  EXT, createMemoryStorage, fakeResponse, scriptedFetch, anthropicReply, openaiReply, readData, noSleep
};
