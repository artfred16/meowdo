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
