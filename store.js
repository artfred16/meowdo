"use strict";

/* ============================================================
 * Meowdo — shared data model + storage.
 * Loaded by BOTH the popup (<script src>) and the service worker (importScripts), so it
 * must stay DOM-free and assume no `window`. Everything lives under a single
 * chrome.storage.local key; the popup writes data and the worker watches storage to keep
 * the toolbar badge and reminder alarms in sync. Nothing leaves the device.
 * ========================================================== */

const STORE_KEY = "tally";
const FILTERS = ["all", "active", "done"];
// How a reminder repeats. "none" is a one-off; the others re-arm after each firing.
const REPEATS = ["none", "daily", "weekdays", "weekly"];
const SNOOZE_MS = 10 * 60 * 1000;

// A short, collision-resistant id (time prefix keeps ids roughly sortable by creation).
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// A finite epoch-ms timestamp, or null (NaN/Infinity/strings would schedule garbage alarms).
function validTs(v) {
  return (typeof v === "number" && Number.isFinite(v) && v > 0) ? v : null;
}

// Coerce whatever is in storage (or nothing, on first run) into a known-good shape, filling
// defaults and dropping anything malformed. Every read goes through this so the rest of the
// code never has to guard against partial/legacy data.
function normalize(raw) {
  const s = (raw && typeof raw === "object") ? raw : {};

  let lists = Array.isArray(s.lists)
    ? s.lists.filter((l) => l && typeof l.id === "string" && typeof l.name === "string")
    : [];
  if (!lists.length) lists = [{ id: "tasks", name: "Tasks" }];
  const listIds = new Set(lists.map((l) => l.id));

  const todos = (Array.isArray(s.todos) ? s.todos : [])
    .filter((t) => t && typeof t.id === "string" && typeof t.text === "string")
    .map((t) => ({
      id: t.id,
      text: t.text,
      done: !!t.done,
      listId: listIds.has(t.listId) ? t.listId : lists[0].id,
      createdAt: typeof t.createdAt === "number" ? t.createdAt : 0,
      completedAt: typeof t.completedAt === "number" ? t.completedAt : null,
      remindAt: validTs(t.remindAt),
      notified: !!t.notified,
      repeat: REPEATS.includes(t.repeat) ? t.repeat : "none",
      snoozeUntil: validTs(t.snoozeUntil)
    }));

  const set = (s.settings && typeof s.settings === "object") ? s.settings : {};
  // "all" is a valid scope (every list); otherwise it must point at a real list.
  const activeListId = (set.activeListId === "all" || listIds.has(set.activeListId))
    ? set.activeListId
    : lists[0].id;
  const filter = FILTERS.includes(set.filter) ? set.filter : "all";

  return { lists, todos, settings: { activeListId, filter } };
}

// Promise wrappers around the callback-style storage API (matches the project's async/await style).
function loadState() {
  return new Promise((resolve) => {
    chrome.storage.local.get(STORE_KEY, (res) => resolve(normalize(res[STORE_KEY])));
  });
}

function saveState(state) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORE_KEY]: state }, resolve);
  });
}

// Tasks still to do (used for the toolbar badge and the "what's left" counts).
function activeCount(state) {
  return state.todos.filter((t) => !t.done).length;
}

/* ---------- reminder rules ----------
 * Pure helpers shared by the worker (alarms), the popup and the alert window, so "when does
 * this fire" and "what happens when it fires / is snoozed / is done" live in one place. */

// The next time a repeating reminder should fire strictly after `now`, keeping its local
// time of day (setDate steps by calendar days, so it's DST-safe). One-offs return `ts`.
function nextOccurrence(ts, repeat, now) {
  if (!REPEATS.includes(repeat) || repeat === "none") return ts;
  const d = new Date(ts);
  const step = repeat === "weekly" ? 7 : 1;
  // Jump close first so a worker that slept for months doesn't loop day by day.
  const behind = Math.floor((now - d.getTime()) / 86400000);
  if (behind > 7) d.setDate(d.getDate() + Math.floor(behind / step) * step - step);
  do {
    d.setDate(d.getDate() + step);
    if (repeat === "weekdays") while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  } while (d.getTime() <= now);
  return d.getTime();
}

// A "weekdays" reminder picked for a Saturday/Sunday starts on the following Monday instead.
function alignToRepeat(ts, repeat) {
  if (repeat !== "weekdays") return ts;
  const d = new Date(ts);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// When the task's reminder alarm should fire, or null if none should be pending. A done task
// has no pending reminder — unless it repeats (the next firing brings it back).
function reminderDue(t) {
  if (!t.remindAt || t.notified) return null;
  if (t.done && t.repeat === "none") return null;
  if (t.snoozeUntil && !t.done) return Math.min(t.snoozeUntil, t.remindAt);
  return t.remindAt;
}

// Apply a firing to the task (mutates). One-offs are marked `notified` so a worker restart
// can't double-fire; repeating ones advance to the next occurrence and reopen the task.
function fireReminder(t, now) {
  const wasSnooze = !!(t.snoozeUntil && t.snoozeUntil < t.remindAt);
  t.snoozeUntil = null;
  if (t.repeat === "none") { t.notified = true; return; }
  if (wasSnooze) return; // the regular occurrence is still ahead
  t.remindAt = nextOccurrence(t.remindAt, t.repeat, now);
  t.notified = false;
  t.done = false;
  t.completedAt = null;
}

// Snooze (mutates). A one-off simply moves; a repeating one keeps its schedule and gets a
// separate one-time `snoozeUntil`, so snoozing doesn't drift every future occurrence.
function snoozeTodo(t, now) {
  if (t.repeat === "none") { t.remindAt = now + SNOOZE_MS; t.notified = false; t.snoozeUntil = null; }
  else t.snoozeUntil = now + SNOOZE_MS;
}

// Mark done / not done (mutates). Completing drops any pending snooze.
function setDone(t, done, now) {
  t.done = done;
  t.completedAt = done ? now : null;
  if (done) t.snoozeUntil = null;
}
