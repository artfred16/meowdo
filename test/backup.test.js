"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeChrome, loadScripts } = require("./chrome-stub");

const ctx = loadScripts(["store.js", "backup.js"], makeChrome().chrome);
const S = (n) => ctx.get(n);
const plain = (v) => JSON.parse(JSON.stringify(v));
const NOW = new Date(2027, 0, 10, 12).getTime();
const DAY = 86400000;
const state = (lists, todos, settings) => S("normalize")({ lists, todos, settings });
const L = (id, name) => ({ id, name });
const T = (id, listId, o = {}) => ({ id, text: "task " + id, listId, createdAt: 1, ...o });
const roundTrip = (s) => S("parseBackup")(S("makeBackup")(s, NOW));

test("a backup restores everything into a fresh install", () => {
  const old = state([L("tasks", "Home"), L("w", "Work")], [
    T("1", "tasks", { done: true, completedAt: 5 }),
    T("2", "w", { remindAt: NOW + DAY, repeat: "custom", repeatEvery: 2, repeatUnit: "month", repeatDay: 31 })
  ]);
  const fresh = state();
  assert.deepEqual(plain(S("mergeBackup")(fresh, roundTrip(old), NOW)), { added: 2, skipped: 0 });
  assert.deepEqual(plain(fresh.lists), plain(old.lists));
  assert.deepEqual(plain(fresh.todos), plain(old.todos));
});

test("importing twice, or after edits, adds nothing and keeps the current version", () => {
  const s = state([L("tasks", "Tasks")], [T("1", "tasks")]);
  const backup = roundTrip(s);
  s.todos[0].text = "edited";
  s.lists[0].name = "Renamed";
  assert.deepEqual(plain(S("mergeBackup")(s, backup, NOW)), { added: 0, skipped: 1 });
  assert.equal(s.todos[0].text, "edited");
  assert.deepEqual(plain(s.lists), [L("tasks", "Renamed")]);
});

test("lists match by name, and a different list with the same id stays separate", () => {
  const s = state([L("tasks", "Home"), L("x", "Work")], [T("1", "tasks")]);
  const other = state([L("tasks", "Errands"), L("y", "work")], [T("2", "tasks"), T("3", "y")]);
  S("mergeBackup")(s, roundTrip(other), NOW);
  assert.deepEqual(plain(s.lists.map((l) => l.name)), ["Home", "Work", "Errands"]);
  assert.equal(new Set(s.lists.map((l) => l.id)).size, 3);
  const listOf = (id) => s.lists.find((l) => l.id === s.todos.find((t) => t.id === id).listId).name;
  assert.deepEqual([listOf("1"), listOf("2"), listOf("3")], ["Home", "Errands", "Work"]);
});

test("old reminders don't all go off after an import", () => {
  const backup = roundTrip(state([L("tasks", "Tasks")], [
    T("once", "tasks", { remindAt: NOW - 3 * DAY }),
    T("daily", "tasks", { remindAt: NOW - 3 * DAY, repeat: "daily", snoozeUntil: NOW - 3 * DAY - 5 }),
    T("later", "tasks", { remindAt: NOW + DAY })
  ]));
  const s = state();
  S("mergeBackup")(s, backup, NOW);
  const [once, daily, later] = s.todos;
  assert.equal(S("reminderDue")(once), null);
  assert.equal(once.remindAt, NOW - 3 * DAY);
  assert.ok(S("reminderDue")(daily) > NOW);
  assert.equal(daily.done, false);
  assert.equal(S("reminderDue")(later), NOW + DAY);
});

test("other files, newer backups and broken files are refused", () => {
  for (const bad of ["", "hello", "[]", "{}", "null", '{"app":"Other","format":1,"lists":[],"todos":[]}',
    '{"app":"Meowdo","format":1,"lists":[]}']) {
    assert.throws(() => S("parseBackup")(bad), /isn't a Meowdo backup/);
  }
  assert.throws(() => S("parseBackup")('{"app":"Meowdo","format":2,"lists":[],"todos":[]}'), /newer version/);
});

test("odd or doubled task ids in a file get safe ones", () => {
  const long = "x".repeat(2000);
  const s = state();
  S("mergeBackup")(s, S("parseBackup")(JSON.stringify({ app: "Meowdo", format: 1, lists: [],
    todos: [T(long, "a"), T("same", "a"), T("same", "a")] })), NOW);
  assert.ok(s.todos.every((t) => t.id.length <= 64));
  assert.equal(new Set(s.todos.map((t) => t.id)).size, s.todos.length);
});
