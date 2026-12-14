"use strict";
// Fixed zone so the DST / weekday cases are deterministic on any machine.
process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeChrome, loadScripts } = require("./chrome-stub");

const ctx = loadScripts(["store.js"], makeChrome().chrome);
const S = (n) => ctx.get(n);
const local = (y, mo, d, h = 9, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const todo = (o = {}) => ({
  id: "a", text: "x", done: false, listId: "tasks", createdAt: 1, completedAt: null,
  remindAt: null, notified: false, repeat: "none", snoozeUntil: null, ...o
});

test("normalize: empty/garbage input yields the default shape", () => {
  for (const raw of [undefined, null, 42, "x", { lists: "no", todos: {} }]) {
    const s = S("normalize")(raw);
    assert.deepEqual(JSON.parse(JSON.stringify(s)), {
      lists: [{ id: "tasks", name: "Tasks" }], todos: [],
      settings: { activeListId: "tasks", filter: "all" }
    });
  }
});

test("normalize: legacy todos gain repeat/snoozeUntil defaults and orphans are re-homed", () => {
  const s = S("normalize")({
    lists: [{ id: "w", name: "Work" }],
    todos: [{ id: "1", text: "t", listId: "gone", remindAt: 5 }],
    settings: { activeListId: "gone", filter: "bogus" }
  });
  assert.equal(s.todos[0].listId, "w");
  assert.equal(s.todos[0].repeat, "none");
  assert.equal(s.todos[0].snoozeUntil, null);
  assert.equal(s.settings.activeListId, "w");
  assert.equal(s.settings.filter, "all");
});

test("normalize: non-finite reminder times are dropped (regression: NaN/Infinity alarms)", () => {
  const s = S("normalize")({ todos: [
    { id: "1", text: "a", remindAt: NaN }, { id: "2", text: "b", remindAt: Infinity },
    { id: "3", text: "c", remindAt: -1 }, { id: "4", text: "d", remindAt: 1700000000000 }
  ] });
  assert.deepEqual(s.todos.map((t) => t.remindAt), [null, null, null, 1700000000000]);
});

test("normalize: unknown repeat values fall back to none", () => {
  const s = S("normalize")({ todos: [{ id: "1", text: "a", repeat: "hourly" }, { id: "2", text: "b", repeat: "weekly" }] });
  assert.deepEqual(s.todos.map((t) => t.repeat), ["none", "weekly"]);
});

test("activeCount counts not-done tasks across lists", () => {
  assert.equal(S("activeCount")({ todos: [todo(), todo({ done: true }), todo({ listId: "z" })] }), 2);
});

test("nextOccurrence: daily keeps local time of day across the DST change", () => {
  // 2026-11-01 is the US fall-back day.
  const fired = local(2026, 10, 31, 9);
  const next = S("nextOccurrence")(fired, "daily", fired + 1000);
  const d = new Date(next);
  assert.equal(d.getDate(), 1);
  assert.equal(d.getHours(), 9);
  assert.equal(d.getMinutes(), 0);
});

test("nextOccurrence: weekdays skips the weekend", () => {
  const fri = local(2026, 12, 11, 8, 30); // a Friday
  const next = new Date(S("nextOccurrence")(fri, "weekdays", fri + 1000));
  assert.equal(next.getDay(), 1);
  assert.equal(next.getDate(), 14);
  assert.equal(next.getHours(), 8);
});

test("nextOccurrence: weekly adds 7 days", () => {
  const t = local(2026, 12, 1, 18);
  assert.equal(S("nextOccurrence")(t, "weekly", t + 1), local(2026, 12, 8, 18));
});

test("nextOccurrence: catches up past every missed occurrence (browser closed for weeks)", () => {
  const t = local(2026, 1, 5, 9);
  const now = local(2026, 3, 10, 12);
  const daily = S("nextOccurrence")(t, "daily", now);
  assert.equal(daily, local(2026, 3, 11, 9));
  const weekly = S("nextOccurrence")(t, "weekly", now);
  assert.ok(weekly > now && weekly - now <= 7 * 86400000);
  assert.equal(new Date(weekly).getDay(), new Date(t).getDay());
  assert.equal(S("nextOccurrence")(t, "none", now), t);
});

test("alignToRepeat: a weekdays reminder chosen on a weekend starts Monday", () => {
  const sat = local(2026, 12, 12, 10);
  assert.equal(S("alignToRepeat")(sat, "weekdays"), local(2026, 12, 14, 10));
  assert.equal(S("alignToRepeat")(sat, "daily"), sat);
});

test("reminderDue: pending only when set, not notified, and not done (unless repeating)", () => {
  const due = S("reminderDue");
  assert.equal(due(todo()), null);
  assert.equal(due(todo({ remindAt: 100 })), 100);
  assert.equal(due(todo({ remindAt: 100, notified: true })), null);
  assert.equal(due(todo({ remindAt: 100, done: true })), null);
  assert.equal(due(todo({ remindAt: 100, done: true, repeat: "daily" })), 100);
  assert.equal(due(todo({ remindAt: 100, snoozeUntil: 50, repeat: "daily" })), 50);
});

test("fireReminder: one-off is marked notified", () => {
  const t = todo({ remindAt: 100 });
  S("fireReminder")(t, 200);
  assert.equal(t.notified, true);
  assert.equal(S("reminderDue")(t), null);
});

test("fireReminder: repeating advances, stays armed, and reopens a done task", () => {
  const at = local(2026, 12, 15, 9);
  const t = todo({ remindAt: at, repeat: "daily", done: true, completedAt: at - 5 });
  S("fireReminder")(t, at + 500);
  assert.equal(t.remindAt, local(2026, 12, 16, 9));
  assert.equal(t.notified, false);
  assert.equal(t.done, false);
  assert.equal(t.completedAt, null);
});

test("snoozeTodo: one-off moves the reminder; repeating keeps its schedule", () => {
  const one = todo({ remindAt: 100, notified: true });
  S("snoozeTodo")(one, 1000);
  assert.equal(one.remindAt, 1000 + S("SNOOZE_MS"));
  assert.equal(one.notified, false);

  const next = local(2026, 12, 16, 9);
  const rep = todo({ remindAt: next, repeat: "daily" });
  const now = local(2026, 12, 15, 9, 1);
  S("snoozeTodo")(rep, now);
  assert.equal(rep.remindAt, next);
  assert.equal(S("reminderDue")(rep), now + S("SNOOZE_MS"));
  // The snoozed firing doesn't advance the schedule; it just clears the snooze.
  S("fireReminder")(rep, now + S("SNOOZE_MS"));
  assert.equal(rep.remindAt, next);
  assert.equal(rep.snoozeUntil, null);
  assert.equal(S("reminderDue")(rep), next);
});

test("setDone: completing clears a pending snooze; reopening clears completedAt", () => {
  const t = todo({ remindAt: 500, repeat: "daily", snoozeUntil: 300 });
  S("setDone")(t, true, 42);
  assert.equal(t.done, true);
  assert.equal(t.completedAt, 42);
  assert.equal(t.snoozeUntil, null);
  S("setDone")(t, false, 43);
  assert.equal(t.completedAt, null);
});
