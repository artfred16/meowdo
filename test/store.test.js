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
      settings: { activeListId: "tasks", filter: "all", snoozeMin: 10 }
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
  assert.equal(one.remindAt, 1000 + 10 * 60000);
  assert.equal(one.notified, false);

  const next = local(2026, 12, 16, 9);
  const rep = todo({ remindAt: next, repeat: "daily" });
  const now = local(2026, 12, 15, 9, 1);
  S("snoozeTodo")(rep, now);
  assert.equal(rep.remindAt, next);
  assert.equal(S("reminderDue")(rep), now + 10 * 60000);
  // The snoozed firing doesn't advance the schedule; it just clears the snooze.
  S("fireReminder")(rep, now + 10 * 60000);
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

test("normalize: custom repeat fields are kept when valid and defaulted when not", () => {
  const s = S("normalize")({ todos: [
    { id: "1", text: "a", repeat: "custom", repeatEvery: 3, repeatUnit: "week", repeatDay: 31 },
    { id: "2", text: "b", repeat: "custom", repeatEvery: 0, repeatUnit: "eon", repeatDay: 32 },
    { id: "3", text: "c", repeatEvery: 2.5 }
  ], settings: { snoozeMin: 7 } });
  assert.deepEqual(s.todos.map((t) => [t.repeatEvery, t.repeatUnit, t.repeatDay]),
    [[3, "week", 31], [1, "day", null], [1, "day", null]]);
  assert.equal(s.settings.snoozeMin, 10);
  assert.equal(S("normalize")({ settings: { snoozeMin: 60 } }).settings.snoozeMin, 60);
});

test("nextOccurrence: monthly on the 31st uses short months' last day, then returns to the 31st", () => {
  const t = todo({ remindAt: local(2027, 1, 31), repeat: "monthly", repeatDay: 31 });
  const seen = [];
  for (let i = 0; i < 4; i++) { S("fireReminder")(t, t.remindAt + 500); seen.push(t.remindAt); }
  assert.deepEqual(seen, [local(2027, 2, 28), local(2027, 3, 31), local(2027, 4, 30), local(2027, 5, 31)]);
});

test("nextOccurrence: monthly catches up in one step and crosses the year", () => {
  const t = todo({ repeat: "monthly", repeatDay: 5 });
  assert.equal(S("nextOccurrence")(local(2025, 11, 5), "monthly", local(2027, 1, 5, 8), t), local(2027, 1, 5));
  assert.equal(S("nextOccurrence")(local(2025, 11, 5), "monthly", local(2027, 1, 5, 9), t), local(2027, 2, 5));
});

test("nextOccurrence: custom steps by days, weeks and months, staying in phase after a gap", () => {
  const next = (every, unit, from, now) =>
    S("nextOccurrence")(from, "custom", now, todo({ repeatEvery: every, repeatUnit: unit }));
  const from = local(2027, 1, 1);
  assert.equal(next(3, "day", from, from), local(2027, 1, 4));
  assert.equal(next(3, "day", from, local(2027, 1, 20)), local(2027, 1, 22));
  assert.equal(next(30, "day", from, local(2027, 1, 11)), local(2027, 1, 31));
  assert.equal(next(2, "week", from, from), local(2027, 1, 15));
  assert.equal(next(3, "month", from, local(2027, 5, 1)), local(2027, 7, 1));
});

test("repeatText describes every kind of repeat", () => {
  const text = (o) => S("repeatText")(todo(o));
  assert.equal(text({ repeat: "monthly" }), "monthly");
  assert.equal(text({ repeat: "custom", repeatEvery: 1, repeatUnit: "week" }), "every week");
  assert.equal(text({ repeat: "custom", repeatEvery: 3, repeatUnit: "day" }), "every 3 days");
});

test("snoozeTodo uses the chosen length", () => {
  const t = todo({ remindAt: 100, notified: true });
  S("snoozeTodo")(t, 1000, 60);
  assert.equal(t.remindAt, 1000 + 3600000);
});

/* ---------- 1.3.0 ---------- */

// Exactly what 1.2.0 writes. Data from it must come through untouched.
const FROM_1_2_0 = {
  lists: [{ id: "tasks", name: "Tasks" }, { id: "w", name: "Work" }],
  todos: [
    { id: "a", text: "Feed Luna", done: true, listId: "tasks", createdAt: 1, completedAt: 9, remindAt: 1800000000000,
      notified: false, repeat: "custom", repeatEvery: 2, repeatUnit: "month", repeatDay: 31, snoozeUntil: null },
    { id: "b", text: "Report", done: false, listId: "w", createdAt: 2, completedAt: null, remindAt: 1700000000000,
      notified: true, repeat: "none", repeatEvery: 1, repeatUnit: "day", repeatDay: null, snoozeUntil: null }
  ],
  settings: { activeListId: "all", filter: "done", snoozeMin: 60 }
};

// What 1.3.0 adds to every task.
const NEW_FIELDS = { fromDone: false, waiting: false, prevRemindAt: null };

test("normalize: data saved by 1.2.0 loads unchanged, and its repeats keep their schedule", () => {
  const todos = FROM_1_2_0.todos.map((t) => ({ ...t, ...NEW_FIELDS }));
  assert.deepEqual(JSON.parse(JSON.stringify(S("normalize")(structuredClone(FROM_1_2_0)))), { ...FROM_1_2_0, todos });
});

test("normalize: the overdue filter is remembered", () => {
  assert.equal(S("normalize")({ settings: { filter: "overdue" } }).settings.filter, "overdue");
});

test("regression: clearing completed keeps a repeating task that will come back", () => {
  const clearable = S("clearable");
  assert.equal(clearable(todo({ done: true, repeat: "daily", remindAt: 500 })), false);
  assert.equal(clearable(todo({ done: true })), true);
  assert.equal(clearable(todo({ done: true, remindAt: 500 })), true);          // a one-off won't ring once done
  assert.equal(clearable(todo({ done: true, repeat: "daily" })), true);         // nothing left to bring it back
  assert.equal(clearable(todo({ remindAt: 500 })), false);
});

test("isOverdue: open, with a shown reminder time that has passed", () => {
  const overdue = (o) => S("isOverdue")(todo(o), 1000);
  assert.equal(overdue({ remindAt: 900 }), true);
  assert.equal(overdue({ remindAt: 900, notified: true }), true);
  assert.equal(overdue({ remindAt: 1100 }), false);
  assert.equal(overdue({ remindAt: 900, done: true }), false);
  assert.equal(overdue({}), false);
  // A repeating task that rang has moved on to its next date, so it isn't overdue.
  const t = todo({ remindAt: local(2026, 12, 15), repeat: "daily" });
  const now = local(2026, 12, 18, 12);
  S("fireReminder")(t, now);
  assert.equal(S("isOverdue")(t, now), false);
});

test("regression: a failed save or load is reported, not swallowed", async () => {
  const env = makeChrome();
  const c = loadScripts(["store.js"], env.chrome);
  env.fail.set = "Resource::kQuotaBytes quota exceeded";
  await assert.rejects(c.get("saveState")({}), /quota/);
  env.fail.get = "broken";
  await assert.rejects(c.get("loadState")(), /broken/);
});

/* ---------- repeats counted from the day the task is finished ---------- */

const afterDone = (o) => todo({ repeat: "custom", repeatEvery: 3, repeatUnit: "day", fromDone: true, ...o });

test("fromDone: finishing early, on the day or late counts from the day it is finished", () => {
  const due = local(2027, 1, 15, 9, 30); // a Friday
  const finish = (now) => { const t = afterDone({ remindAt: due }); S("setDone")(t, true, now); return t.remindAt; };
  assert.equal(finish(local(2027, 1, 13, 20)), local(2027, 1, 16, 9, 30));
  assert.equal(finish(local(2027, 1, 15, 9, 31)), local(2027, 1, 18, 9, 30));
  assert.equal(finish(local(2027, 1, 21, 23, 59)), local(2027, 1, 24, 9, 30));
  assert.equal(finish(local(2027, 1, 22, 0, 1)), local(2027, 1, 25, 9, 30));
});

test("fromDone: every kind of repeat, and the time of day survives the DST change", () => {
  const next = (o, now) => { const t = afterDone({ remindAt: local(2027, 1, 4), ...o }); S("setDone")(t, true, now); return t.remindAt; };
  const wed = local(2027, 1, 6, 14);
  assert.equal(next({ repeat: "daily" }, wed), local(2027, 1, 7));
  assert.equal(next({ repeat: "weekly" }, wed), local(2027, 1, 13));
  assert.equal(next({ repeat: "weekdays" }, local(2027, 1, 8, 14)), local(2027, 1, 11)); // Friday → Monday
  assert.equal(next({ repeatEvery: 2, repeatUnit: "week" }, wed), local(2027, 1, 20));
  assert.equal(next({ repeatEvery: 1 }, local(2027, 3, 13, 14)), local(2027, 3, 14)); // US spring-forward day
});

test("fromDone: months end where the month does, and count from the day of the last finish", () => {
  const t = afterDone({ repeat: "monthly", remindAt: local(2027, 1, 20) });
  S("setDone")(t, true, local(2027, 1, 31, 18));
  assert.equal(t.remindAt, local(2027, 2, 28));
  S("fireReminder")(t, t.remindAt + 500);
  S("setDone")(t, true, local(2027, 3, 2, 8));
  assert.equal(t.remindAt, local(2027, 4, 2));
  const leap = afterDone({ repeatUnit: "month", remindAt: local(2027, 11, 1) });
  S("setDone")(leap, true, local(2027, 11, 30, 18));
  assert.equal(leap.remindAt, local(2028, 2, 29));
});

test("fromDone: it rings once, then waits, overdue, until it is finished", () => {
  const at = local(2027, 1, 15);
  const t = afterDone({ remindAt: at });
  assert.equal(S("reminderDue")(t), at);
  S("fireReminder")(t, at + 500);
  assert.equal(t.remindAt, at);
  assert.equal(S("reminderDue")(t), null);
  assert.equal(S("isOverdue")(t, at + 500), true);
  assert.equal(t.notified, false); // 1.2.0 would never ring a repeating task again with this on
  S("setDone")(t, true, local(2027, 1, 16));
  assert.equal(S("reminderDue")(t), local(2027, 1, 19));
  assert.equal(S("clearable")(t), false);
  S("fireReminder")(t, local(2027, 1, 19) + 500); // comes back
  assert.deepEqual([t.done, t.completedAt, S("reminderDue")(t)], [false, null, null]);
});

test("fromDone: a snooze rings again, isn't overdue meanwhile, and doesn't move the time of day", () => {
  const at = local(2027, 1, 15);
  const t = afterDone({ remindAt: at });
  S("fireReminder")(t, at + 500);
  S("snoozeTodo")(t, at + 60000, 180);
  const until = at + 60000 + 180 * 60000;
  assert.equal(S("reminderDue")(t), until);
  assert.equal(S("shownTime")(t), until);
  assert.equal(S("isOverdue")(t, at + 120000), false);
  S("fireReminder")(t, until);
  assert.equal(S("reminderDue")(t), null);
  assert.equal(S("shownTime")(t), at);
  S("snoozeTodo")(t, until, 10);
  S("setDone")(t, true, until + 5000);
  assert.equal(t.snoozeUntil, null);
  assert.equal(t.remindAt, local(2027, 1, 18));
});

test("fromDone: un-ticking puts the old date back, without ringing for one that passed", () => {
  const due = local(2027, 1, 15);
  const early = afterDone({ remindAt: due });
  S("setDone")(early, true, local(2027, 1, 13));
  S("setDone")(early, false, local(2027, 1, 13, 10));
  assert.deepEqual([early.remindAt, early.prevRemindAt, S("reminderDue")(early)], [due, null, due]);

  const late = afterDone({ remindAt: due });
  S("fireReminder")(late, due + 500);
  S("setDone")(late, true, local(2027, 1, 16));
  S("setDone")(late, false, local(2027, 1, 16, 10));
  assert.deepEqual([late.remindAt, S("reminderDue")(late), S("isOverdue")(late, local(2027, 1, 16, 10))], [due, null, true]);

  // Done twice (the popup and a notification button): the first one counts.
  const twice = afterDone({ remindAt: due });
  S("setDone")(twice, true, local(2027, 1, 13));
  S("setDone")(twice, true, local(2027, 1, 14));
  assert.equal(twice.remindAt, local(2027, 1, 16));
  S("setDone")(twice, false, local(2027, 1, 14));
  assert.equal(twice.remindAt, due);
});

test("a repeat on a fixed schedule ignores when the task is finished", () => {
  const t = todo({ remindAt: local(2027, 1, 15), repeat: "custom", repeatEvery: 3, repeatUnit: "day" });
  S("setDone")(t, true, local(2027, 1, 13));
  assert.equal(t.remindAt, local(2027, 1, 15));
});

test("normalize: the fromDone fields are kept only where they mean something", () => {
  const s = S("normalize")({ todos: [
    afterDone({ remindAt: 5, waiting: true, prevRemindAt: 4 }),
    todo({ fromDone: true, waiting: true, prevRemindAt: 4 }),
    afterDone({ fromDone: "yes", waiting: true, prevRemindAt: 4 }),
    afterDone({ prevRemindAt: NaN })
  ] });
  assert.deepEqual(s.todos.map((t) => [t.fromDone, t.waiting, t.prevRemindAt]),
    [[true, true, 4], [false, false, null], [false, false, null], [true, false, null]]);
});

test("repeatText says when a repeat counts from the finish", () => {
  const text = (o) => S("repeatText")(afterDone(o));
  assert.equal(text(), "3 days after it’s done");
  assert.equal(text({ repeatEvery: 1, repeatUnit: "month" }), "1 month after it’s done");
  assert.equal(text({ repeat: "daily" }), "1 day after it’s done");
  assert.equal(text({ repeat: "weekly" }), "1 week after it’s done");
  assert.equal(text({ repeat: "monthly" }), "1 month after it’s done");
  assert.equal(text({ repeat: "weekdays" }), "the next weekday after it’s done");
});
