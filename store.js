"use strict";

/* ============================================================
 * Meowdo — shared data model + storage.
 * Loaded by BOTH the popup (<script src>) and the service worker (importScripts), so it
 * must stay DOM-free and assume no `window`. Everything lives under a single
 * chrome.storage.local key; the popup writes data and the worker watches storage to keep
 * the toolbar badge and reminder alarms in sync. Nothing leaves the device.
 * ========================================================== */

const STORE_KEY = "tally";
const FILTERS = ["all", "active", "overdue", "done"];
// How a reminder repeats. "none" is a one-off; the others re-arm after each firing.
const REPEATS = ["none", "daily", "weekdays", "weekly", "monthly", "custom"];
// "custom" repeats every `repeatEvery` of these.
const REPEAT_UNITS = ["day", "week", "month"];
const REPEAT_EVERY_MAX = 99;
// Minutes → label. The last one used is kept in settings.snoozeMin.
const SNOOZE_OPTIONS = [
  [5, "5 min"], [10, "10 min"], [15, "15 min"], [30, "30 min"], [60, "1 hour"], [180, "3 hours"], [1440, "1 day"]
];
const SNOOZE_DEFAULT = 10;

// A short, collision-resistant id (time prefix keeps ids roughly sortable by creation).
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// A finite epoch-ms timestamp, or null (NaN/Infinity/strings would schedule garbage alarms).
function validTs(v) {
  return (typeof v === "number" && Number.isFinite(v) && v > 0) ? v : null;
}

function intIn(v, min, max, fallback) {
  return (Number.isInteger(v) && v >= min && v <= max) ? v : fallback;
}

// Counting from the finish means something only for a task that repeats.
const isFromDone = (t) => t.fromDone === true && REPEATS.includes(t.repeat) && t.repeat !== "none";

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
      repeatEvery: intIn(t.repeatEvery, 1, REPEAT_EVERY_MAX, 1),
      repeatUnit: REPEAT_UNITS.includes(t.repeatUnit) ? t.repeatUnit : "day",
      // Day of the month a monthly reminder aims for: after Feb 28 it still means "the 31st".
      repeatDay: intIn(t.repeatDay, 1, 31, null),
      snoozeUntil: validTs(t.snoozeUntil),
      // The next date counts from the day the task is finished, not from the last date. 1.2.0 drops
      // these three and repeats on a fixed schedule, so `notified` must stay false for such a task.
      fromDone: isFromDone(t),
      waiting: isFromDone(t) && !!t.waiting,                       // it rang and isn't finished yet
      prevRemindAt: isFromDone(t) ? validTs(t.prevRemindAt) : null // while done: the date to go back to
    }));

  const set = (s.settings && typeof s.settings === "object") ? s.settings : {};
  // "all" is a valid scope (every list); otherwise it must point at a real list.
  const activeListId = (set.activeListId === "all" || listIds.has(set.activeListId))
    ? set.activeListId
    : lists[0].id;
  const filter = FILTERS.includes(set.filter) ? set.filter : "all";

  const snoozeMin = SNOOZE_OPTIONS.some(([m]) => m === set.snoozeMin) ? set.snoozeMin : SNOOZE_DEFAULT;

  return { lists, todos, settings: { activeListId, filter, snoozeMin } };
}

// Promise wrappers around the callback-style storage API (matches the project's async/await style).
// Both reject on Chrome's error: a failed read must never look like an empty list (the next save
// would erase every task), and a failed save has to reach the user.
function loadState() {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(STORE_KEY, (res) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(normalize(res[STORE_KEY]));
    });
  });
}

function saveState(state) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ [STORE_KEY]: state }, () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

// Tasks still to do (used for the toolbar badge and the "what's left" counts).
function activeCount(state) {
  return state.todos.filter((t) => !t.done).length;
}

/* ---------- reminder rules ----------
 * Pure helpers shared by the worker (alarms), the popup and the alert window, so "when does
 * this fire" and "what happens when it fires / is snoozed / is done" live in one place. */

// How far apart occurrences are: [count, "day" | "month"].
function repeatStep(repeat, rule) {
  if (repeat === "monthly") return [1, "month"];
  if (repeat === "weekly") return [7, "day"];
  if (repeat !== "custom") return [1, "day"];
  if (rule.repeatUnit === "month") return [rule.repeatEvery, "month"];
  return [rule.repeatEvery * (rule.repeatUnit === "week" ? 7 : 1), "day"];
}

// "daily", "on weekdays", "every 3 weeks", "3 weeks after it’s done"… — reads well after "repeats".
function repeatText(t) {
  if (t.fromDone) {
    const [n, unit] = { daily: [1, "day"], weekdays: [0], weekly: [1, "week"], monthly: [1, "month"] }[t.repeat] || [t.repeatEvery, t.repeatUnit];
    return (n ? `${n} ${unit}${n === 1 ? "" : "s"}` : "the next weekday") + " after it’s done";
  }
  if (t.repeat === "weekdays") return "on weekdays";
  if (t.repeat !== "custom") return t.repeat;
  return t.repeatEvery === 1 ? `every ${t.repeatUnit}` : `every ${t.repeatEvery} ${t.repeatUnit}s`;
}

// The next time a repeating reminder should fire strictly after `now`, keeping its local
// time of day (setDate steps by calendar days, so it's DST-safe). One-offs return `ts`.
// `rule` is the task, for the custom interval and the monthly day.
function nextOccurrence(ts, repeat, now, rule = {}) {
  if (!REPEATS.includes(repeat) || repeat === "none") return ts;
  const d = new Date(ts);
  const [step, unit] = repeatStep(repeat, rule);
  if (unit === "month") return nextMonthly(d, step, rule.repeatDay || d.getDate(), now);
  // Jump close first so a worker that slept for months doesn't loop day by day.
  const behind = Math.floor((now - d.getTime()) / 86400000);
  if (behind > 7) d.setDate(d.getDate() + Math.floor(behind / step) * step - step);
  do {
    d.setDate(d.getDate() + step);
    if (repeat === "weekdays") while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  } while (d.getTime() <= now);
  return d.getTime();
}

// Always counted from the original month, and a day the month doesn't have becomes its last one.
function nextMonthly(from, step, day, now) {
  const at = (months) => {
    const d = new Date(from);
    d.setDate(1); // or setMonth would overflow from the 31st into the month after
    d.setMonth(d.getMonth() + months);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return d.getTime();
  };
  const n = new Date(now);
  const behind = (n.getFullYear() - from.getFullYear()) * 12 + n.getMonth() - from.getMonth();
  let months = Math.max(step, Math.floor(behind / step) * step);
  while (at(months) <= now) months += step;
  return at(months);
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
  if (t.waiting) return t.snoozeUntil;
  if (t.snoozeUntil && !t.done) return Math.min(t.snoozeUntil, t.remindAt);
  return t.remindAt;
}

// The reminder time to show on the task. One that counts from its finish keeps the time of day it
// is due at, so a snooze doesn't move `remindAt`.
function shownTime(t) {
  return t.waiting && t.snoozeUntil ? t.snoozeUntil : t.remindAt;
}

// Overdue: still open, and the reminder time shown on the task has passed. A repeating task moves
// on to its next date when it rings, so it is not overdue, unless that date counts from its finish.
function isOverdue(t, now) {
  return !t.done && !!t.remindAt && shownTime(t) <= now;
}

// What "Clear completed" may delete. A repeating task ticked for now comes back with its next
// reminder, so it isn't finished.
function clearable(t) {
  return t.done && !reminderDue(t);
}

// Apply a firing to the task (mutates). One-offs are marked `notified` so a worker restart
// can't double-fire; repeating ones advance to the next occurrence and reopen the task. One that
// counts from its finish reopens and waits: there is no next date until it's done.
function fireReminder(t, now) {
  const wasSnooze = !!(t.snoozeUntil && t.snoozeUntil < t.remindAt);
  t.snoozeUntil = null;
  if (t.repeat === "none") { t.notified = true; return; }
  if (wasSnooze) return; // the regular occurrence is still ahead
  if (t.fromDone) { t.waiting = true; t.prevRemindAt = null; }
  else t.remindAt = nextOccurrence(t.remindAt, t.repeat, now, t);
  t.notified = false;
  t.done = false;
  t.completedAt = null;
}

// The next date for a task finished at `now`: counted from that day, at the usual time of day.
function nextAfterDone(t, now) {
  const time = new Date(t.remindAt);
  const from = new Date(now);
  from.setHours(time.getHours(), time.getMinutes(), 0, 0);
  return nextOccurrence(from.getTime(), t.repeat, now, { ...t, repeatDay: null });
}

// Snooze (mutates). A one-off simply moves; a repeating one keeps its schedule and gets a
// separate one-time `snoozeUntil`, so snoozing doesn't drift every future occurrence.
function snoozeTodo(t, now, minutes = SNOOZE_DEFAULT) {
  const until = now + minutes * 60000;
  if (t.repeat === "none") { t.remindAt = until; t.notified = false; t.snoozeUntil = null; }
  else t.snoozeUntil = until;
}

// Window height for the alert with this many reminders; past about four it scrolls.
function alertHeight(count) {
  return count < 2 ? 232 : Math.min(72 + count * 113, 540);
}

function snoozeLabel(minutes) {
  return SNOOZE_OPTIONS.find(([m]) => m === minutes)[1];
}

// Mark done / not done (mutates). Completing drops any pending snooze. For a repeat that counts from
// the finish it also sets the next date, and un-ticking puts the old one back: silently if that has
// passed, since it either rang already or was ticked off before it could.
function setDone(t, done, now) {
  if (t.fromDone && t.remindAt && done && !t.done) {
    t.prevRemindAt = t.remindAt;
    t.remindAt = nextAfterDone(t, now);
    t.waiting = false;
  } else if (t.fromDone && !done && t.prevRemindAt) {
    t.remindAt = t.prevRemindAt;
    t.waiting = t.remindAt <= now;
    t.prevRemindAt = null;
  }
  t.done = done;
  t.completedAt = done ? now : null;
  if (done) t.snoozeUntil = null;
}
