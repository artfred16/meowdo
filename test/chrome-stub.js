"use strict";

/* A tiny in-memory stand-in for the chrome.* APIs Meowdo uses, plus a loader that runs the
 * extension's classic scripts in one vm context (like importScripts / <script> tags do), so
 * tests exercise the real source files unmodified. Dev-only; nothing here ships. */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function event() {
  const fns = [];
  return {
    addListener: (fn) => fns.push(fn),
    fire: (...args) => Promise.all(fns.map((fn) => fn(...args))),
    fns
  };
}

function makeChrome() {
  const data = {};
  const alarms = new Map();
  const notes = new Map();
  const session = {};
  const windows = new Map(); // open windows by id; delete one to "close" it
  const calls = { windows: [], windowUpdates: [], messages: [], badge: [], offscreenCreates: 0 };
  // Set to a message to make every storage.local.get / set fail the way Chrome does.
  const fail = { get: null, set: null, windows: false };
  // Chrome only exposes runtime.lastError while the callback runs.
  const withError = (message, cb) => setImmediate(() => {
    chrome.runtime.lastError = { message };
    try { cb(); } finally { delete chrome.runtime.lastError; }
  });
  // Per-call artificial latency for alarms.getAll, to provoke interleavings in race tests.
  const getAllDelays = [];

  const chrome = {
    storage: {
      local: {
        get(key, cb) {
          if (fail.get) return withError(fail.get, cb);
          const v = data[key] === undefined ? {} : { [key]: structuredClone(data[key]) };
          setImmediate(() => cb(v));
        },
        set(obj, cb) {
          if (fail.set) return withError(fail.set, cb);
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: data[k], newValue: structuredClone(v) };
            data[k] = structuredClone(v);
          }
          setImmediate(() => { if (cb) cb(); chrome.storage.onChanged.fire(changes, "local"); });
        }
      },
      session: {
        async get(key) { return session[key] === undefined ? {} : { [key]: structuredClone(session[key]) }; },
        async set(obj) { Object.assign(session, structuredClone(obj)); }
      },
      onChanged: event()
    },
    alarms: {
      async create(name, info) { alarms.set(name, { name, scheduledTime: info.when }); },
      async clear(name) { return alarms.delete(name); },
      async getAll() {
        const snap = [...alarms.values()].map((a) => ({ ...a }));
        await sleep(getAllDelays.shift() || 0);
        return snap;
      },
      onAlarm: event()
    },
    notifications: {
      async create(id, opts) { notes.set(id, opts); return id; },
      async clear(id) { return notes.delete(id); },
      async update(id, opts) { if (!notes.has(id)) return false; Object.assign(notes.get(id), opts); return true; },
      async getAll() { return Object.fromEntries([...notes.keys()].map((k) => [k, true])); },
      onButtonClicked: event(),
      onClicked: event()
    },
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText({ text }) { calls.badge.push(text); }
    },
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      async sendMessage(msg) { calls.messages.push(msg); },
      onInstalled: event(),
      onStartup: event(),
      onMessage: event()
    },
    offscreen: {
      hasDoc: false,
      failNext: false,
      async hasDocument() { return chrome.offscreen.hasDoc; },
      async createDocument() {
        calls.offscreenCreates++;
        await tick();
        if (chrome.offscreen.failNext) { chrome.offscreen.failNext = false; throw new Error("boom"); }
        chrome.offscreen.hasDoc = true;
      }
    },
    windows: {
      async create(opts) {
        if (fail.windows) throw new Error("no windows here");
        calls.windows.push(opts);
        const w = { id: 100 + calls.windows.length, state: "normal" };
        windows.set(w.id, w);
        return w;
      },
      async get(id) {
        if (!windows.has(id)) throw new Error(`No window with id: ${id}.`);
        return windows.get(id);
      },
      async update(id, opts) { calls.windowUpdates.push([id, opts]); }
    }
  };

  return { chrome, data, session, windows, fail, alarms, notes, calls, getAllDelays };
}

// Run the given extension scripts (relative to the repo root) in one shared context and
// return it. `importScripts` resolves against the repo root, as in the service worker.
function loadScripts(files, chrome) {
  const ctx = vm.createContext({
    chrome, console, setTimeout, setImmediate, structuredClone, URLSearchParams,
    importScripts: (...fs2) => fs2.forEach((f) => run(f))
  });
  function run(f) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  }
  files.forEach(run);
  // Classic-script top-level const/function live in the context's global lexical scope.
  ctx.get = (name) => vm.runInContext(name, ctx);
  return ctx;
}

// Let every pending storage event / reconcile chain finish.
async function settle(ms = 30) {
  for (let i = 0; i < 5; i++) { await tick(); await sleep(ms / 5); }
}

module.exports = { makeChrome, loadScripts, settle, tick, sleep };
