"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeChrome, loadScripts, settle } = require("./chrome-stub");

const KEY = "tally";
const HOUR = 3600000;

function boot(state) {
  const env = makeChrome();
  if (state) env.data[KEY] = state;
  const ctx = loadScripts(["background.js"], env.chrome);
  return { ...env, ctx };
}
const task = (o) => ({ id: "a", text: "Feed Luna", done: false, listId: "tasks", createdAt: 1, ...o });
const stateWith = (...todos) => ({ lists: [{ id: "tasks", name: "Tasks" }], todos, settings: {} });
const write = (env, state) => new Promise((r) => env.chrome.storage.local.set({ [KEY]: state }, r));

test("startup schedules an alarm for a pending reminder, even one already past due", async () => {
  const past = Date.now() - HOUR;
  const env = boot(stateWith(task({ remindAt: past })));
  await settle();
  assert.equal(env.alarms.get("remind:a").scheduledTime, past);
  assert.deepEqual(env.calls.badge.at(-1), "1");
});

test("regression: overlapping reconciles can't resurrect a cleared reminder's alarm", async () => {
  const env = boot(stateWith(task()));
  await settle();
  // Make the first reconcile's alarms.getAll slow so, if runs overlapped, its stale snapshot
  // (reminder set) would finish after the second run (reminder cleared) and re-create it.
  env.getAllDelays.push(40, 0);
  await write(env, stateWith(task({ remindAt: Date.now() + HOUR })));
  await write(env, stateWith(task({ remindAt: null })));
  await settle(150);
  assert.equal(env.alarms.has("remind:a"), false);
});

test("regression: a stale alarm for a moved-later reminder does not fire early", async () => {
  const later = Date.now() + 2 * HOUR;
  const env = boot(stateWith(task({ remindAt: later })));
  await settle();
  await env.ctx.get("onAlarm")({ name: "remind:a", scheduledTime: Date.now() - 1000 });
  await settle();
  assert.equal(env.notes.size, 0);
  assert.equal(env.calls.windows.length, 0);
  assert.ok(!env.data[KEY].todos[0].notified);
  assert.equal(env.alarms.get("remind:a").scheduledTime, later);
});

test("regression: a stale alarm for a cleared reminder does not notify", async () => {
  const env = boot(stateWith(task({ remindAt: null })));
  await settle();
  await env.ctx.get("onAlarm")({ name: "remind:a" });
  await settle();
  assert.equal(env.notes.size, 0);
});

test("a due one-off reminder notifies once, opens the alert, chimes, and disarms", async () => {
  const env = boot(stateWith(task({ remindAt: Date.now() - 10 })));
  await settle();
  const onAlarm = env.ctx.get("onAlarm");
  await onAlarm({ name: "remind:a" });
  await onAlarm({ name: "remind:a" }); // duplicate delivery (e.g. worker restart)
  await settle();
  assert.equal(env.data[KEY].todos[0].notified, true);
  assert.equal(env.calls.windows.length, 1);
  assert.equal(env.notes.get("todo:a").title, "Feed Luna");
  assert.equal(env.alarms.has("remind:a"), false);
  assert.ok(env.calls.messages.some((m) => m.cmd === "chime"));
});

test("a repeating reminder re-arms for the next day and reopens the task", async () => {
  const at = Date.now() - 1000;
  const env = boot(stateWith(task({ remindAt: at, repeat: "daily", done: true, completedAt: 5 })));
  await settle();
  await env.ctx.get("onAlarm")({ name: "remind:a" });
  await settle();
  const t = env.data[KEY].todos[0];
  assert.equal(t.done, false);
  assert.ok(t.remindAt > Date.now());
  assert.equal(env.alarms.get("remind:a").scheduledTime, t.remindAt);
  assert.match(env.notes.get("todo:a").message, /repeats daily/);
});

test("notification Snooze on a repeating task keeps its daily schedule", async () => {
  const next = Date.now() + 20 * HOUR;
  const env = boot(stateWith(task({ remindAt: next, repeat: "daily" })));
  await settle();
  await env.ctx.get("onButtonClicked")("todo:a", 1);
  await settle();
  const t = env.data[KEY].todos[0];
  assert.equal(t.remindAt, next);
  assert.ok(Math.abs(env.alarms.get("remind:a").scheduledTime - (Date.now() + 10 * 60000)) < 2000);
});

test("regression: an alarm and a button click together don't lose either write", async () => {
  const env = boot(stateWith(task({ remindAt: Date.now() - 10 }), task({ id: "b", remindAt: Date.now() + HOUR })));
  await settle();
  await Promise.all([
    env.ctx.get("onAlarm")({ name: "remind:a" }),
    env.ctx.get("onButtonClicked")("todo:b", 0)
  ]);
  await settle();
  const [a, b] = env.data[KEY].todos;
  assert.equal(a.notified, true);
  assert.equal(b.done, true);
});

test("regression: completing a task elsewhere clears its lingering notification", async () => {
  const env = boot(stateWith(task({ remindAt: Date.now() - 10 })));
  await settle();
  await env.ctx.get("onAlarm")({ name: "remind:a" });
  await settle();
  assert.ok(env.notes.has("todo:a"));
  const s = structuredClone(env.data[KEY]);
  s.todos[0].done = true; // e.g. via the popup or the alert window
  await write(env, s);
  await settle();
  assert.equal(env.notes.has("todo:a"), false);
});

test("regression: a failed offscreen createDocument doesn't silence later chimes", async () => {
  const env = boot(stateWith());
  await settle();
  const chime = env.ctx.get("chime");
  env.chrome.offscreen.failNext = true;
  await chime();
  assert.equal(env.calls.messages.length, 0);
  await chime();
  assert.equal(env.calls.offscreenCreates, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(env.calls.messages)), [{ target: "offscreen", cmd: "chime" }]);
});

test("notification Snooze uses the chosen length, and its label follows a change", async () => {
  const state = stateWith(task({ remindAt: Date.now() - 1000 }));
  state.settings = { snoozeMin: 60 };
  const env = boot(state);
  await settle();
  await env.ctx.get("onAlarm")({ name: "remind:a" });
  await settle();
  assert.equal(env.notes.get("todo:a").buttons[1].title, "Snooze 1 hour");
  const now = structuredClone(env.data[KEY]);
  now.settings.snoozeMin = 5;
  await write(env, now);
  await settle();
  assert.equal(env.notes.get("todo:a").buttons[1].title, "Snooze 5 min");
  await env.ctx.get("onButtonClicked")("todo:a", 1);
  const wait = env.data[KEY].todos[0].remindAt - Date.now();
  assert.ok(wait > 4.9 * 60000 && wait <= 5 * 60000);
});

/* ---------- several reminders at once ---------- */

const chimes = (env) => env.calls.messages.filter((m) => m.cmd === "chime").length;
const ringAll = async (env) => {
  // Chrome delivers one event per alarm.
  const names = [...env.alarms.values()].filter((a) => a.scheduledTime <= Date.now()).map((a) => a.name);
  await Promise.all(names.map((name) => env.ctx.get("onAlarm")({ name })));
  await settle();
};
const missed = (id, o) => task({ id, text: "Task " + id, remindAt: Date.now() - HOUR, ...o });

test("regression: several missed reminders ring once, in one window", async () => {
  const env = boot(stateWith(missed("a"), missed("b", { repeat: "daily" }), missed("c"), task({ id: "later", remindAt: Date.now() + HOUR })));
  await settle();
  await ringAll(env);
  assert.equal(env.calls.windows.length, 1);
  assert.deepEqual(new URL(env.calls.windows[0].url).searchParams.getAll("id"), ["a", "b", "c"]);
  assert.ok(env.calls.windows[0].height > 232);
  assert.equal(chimes(env), 1);
  assert.equal(env.notes.size, 1);
  const [note] = env.notes.values();
  assert.equal(note.title, "3 reminders");
  assert.equal(note.message, "Task a, Task b, Task c");
  const [a, b, c, later] = env.data[KEY].todos;
  assert.deepEqual([a.notified, c.notified, !!later.notified], [true, true, false]);
  assert.ok(b.remindAt > Date.now());
  assert.deepEqual([...env.alarms.keys()].sort(), ["remind:b", "remind:later"]);
});

test("one reminder still gets the same window and notification as before", async () => {
  const env = boot(stateWith(missed("a")));
  await settle();
  await ringAll(env);
  assert.deepEqual(JSON.parse(JSON.stringify(env.calls.windows)), [
    { url: "chrome-extension://test/alert.html?id=a", type: "popup", width: 400, height: 232, focused: true }
  ]);
  assert.deepEqual([...env.notes.get("todo:a").buttons.map((b) => b.title)], ["Mark done", "Snooze 10 min"]);
});

test("a reminder that comes due while the window is open joins it", async () => {
  const env = boot(stateWith(missed("a")));
  await settle();
  await ringAll(env);
  const s = structuredClone(env.data[KEY]);
  s.todos.push(missed("b"));
  await write(env, s);
  await settle();
  await ringAll(env);
  assert.equal(env.calls.windows.length, 1);
  assert.deepEqual(env.session.ringing.rings.map((r) => r.id), ["a", "b"]);
  assert.equal(env.calls.windowUpdates.at(-1)[1].focused, true);
  assert.equal(chimes(env), 2); // it rang at another moment
  assert.ok(env.notes.has("todo:b"));
});

test("once the window is closed, the next reminder opens a new one without the old tasks", async () => {
  const env = boot(stateWith(missed("a")));
  await settle();
  await ringAll(env);
  env.windows.clear();
  const s = structuredClone(env.data[KEY]);
  s.todos.push(missed("b"));
  await write(env, s);
  await settle();
  await ringAll(env);
  assert.equal(env.calls.windows.length, 2);
  assert.ok(env.calls.windows[1].url.endsWith("?id=b"));
  assert.deepEqual(env.session.ringing.rings.map((r) => r.id), ["b"]);
});

test("if the window can't open, several reminders get a notification each, with buttons", async () => {
  const env = boot(stateWith(missed("a"), missed("b")));
  env.fail.windows = true;
  await settle();
  await ringAll(env);
  assert.deepEqual([...env.notes.keys()].sort(), ["todo:a", "todo:b"]);
  assert.equal(chimes(env), 1);
});

test("the notification for several goes away once they are all done or deleted", async () => {
  const env = boot(stateWith(missed("a"), missed("b")));
  await settle();
  await ringAll(env);
  const s = structuredClone(env.data[KEY]);
  s.todos[0].done = true;
  await write(env, s);
  await settle();
  assert.equal(env.notes.size, 1);
  s.todos.pop();
  await write(env, s);
  await settle();
  assert.equal(env.notes.size, 0);
});

test("a reminder still rings when Chrome can't save", async () => {
  const env = boot(stateWith(missed("a"), missed("b")));
  await settle();
  env.fail.set = "quota exceeded";
  await ringAll(env);
  await env.ctx.get("reconcile")();
  assert.equal(env.calls.windows.length, 1);
  assert.equal(chimes(env), 1);
  assert.equal(env.alarms.size, 0); // or Chrome would fire them again at once, for ever
});

test("a notification button that couldn't be saved leaves the notification up", async () => {
  const env = boot(stateWith(missed("a")));
  await settle();
  await ringAll(env);
  env.fail.set = "quota exceeded";
  await env.ctx.get("onButtonClicked")("todo:a", 0);
  assert.ok(env.notes.has("todo:a"));
  assert.ok(!env.data[KEY].todos[0].done);
});

test("a repeat counted from the finish rings once, then comes back after it is done", async () => {
  const at = Date.now() - 1000;
  const env = boot(stateWith(task({ remindAt: at, repeat: "custom", repeatEvery: 3, repeatUnit: "day", fromDone: true })));
  await settle();
  await env.ctx.get("onAlarm")({ name: "remind:a" });
  await settle();
  assert.match(env.notes.get("todo:a").message, /repeats 3 days after it’s done/);
  assert.equal(env.alarms.size, 0);
  await env.ctx.get("onButtonClicked")("todo:a", 1); // Snooze
  await settle();
  assert.ok(Math.abs(env.alarms.get("remind:a").scheduledTime - (Date.now() + 10 * 60000)) < 2000);
  await env.ctx.get("onButtonClicked")("todo:a", 0); // Mark done
  await settle();
  const t = env.data[KEY].todos[0];
  const days = (new Date(t.remindAt).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000;
  assert.equal(Math.round(days), 3);
  assert.equal(env.alarms.get("remind:a").scheduledTime, t.remindAt);
  assert.equal(env.calls.windows.length, 1);
});
