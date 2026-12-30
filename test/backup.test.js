"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const vm = require("node:vm");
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

test("a backup file made by 1.2.0 loads unchanged", () => {
  const lists = [L("tasks", "Tasks"), L("w", "Work")];
  const todos = [{ id: "a", text: "Feed Luna", done: true, listId: "w", createdAt: 1, completedAt: 9,
    remindAt: NOW + DAY, notified: false, repeat: "custom", repeatEvery: 2, repeatUnit: "month", repeatDay: 31, snoozeUntil: null }];
  const file = JSON.stringify({ app: "Meowdo", format: 1, exportedAt: "2026-12-29T00:00:00.000Z", lists, todos }, null, 2);
  const added = { fromDone: false, waiting: false, prevRemindAt: null };
  assert.deepEqual(plain(S("parseBackup")(file)), { lists, todos: todos.map((t) => ({ ...t, ...added })) });
  // And the file written now can still be read by 1.2.0: same format, and every field it knows.
  const now = JSON.parse(S("makeBackup")(state(lists, todos), NOW));
  assert.deepEqual([now.format, now.lists, now.todos], [1, lists, todos.map((t) => ({ ...t, ...added }))]);
});

const afterDone = (id, o) => T(id, "tasks", { repeat: "custom", repeatEvery: 3, repeatUnit: "day", fromDone: true, ...o });

test("a repeat counted from the finish comes back whole, and old ones don't ring", () => {
  const passed = NOW - 3 * DAY;
  const old = state([L("tasks", "Tasks")], [
    afterDone("later", { remindAt: NOW + DAY }),
    afterDone("ticked", { remindAt: NOW + DAY, done: true, completedAt: 5, prevRemindAt: passed }),
    afterDone("rang", { remindAt: passed, waiting: true }),
    afterDone("missed", { remindAt: passed }),
    afterDone("cameBack", { remindAt: passed, done: true, completedAt: 5, prevRemindAt: passed - DAY }),
    afterDone("snoozed", { remindAt: passed, waiting: true, snoozeUntil: NOW + DAY })
  ]);
  const s = state();
  S("mergeBackup")(s, roundTrip(old), NOW);
  const by = Object.fromEntries(s.todos.map((t) => [t.id, t]));
  for (const id of ["later", "ticked", "rang", "snoozed"]) assert.deepEqual(plain(by[id]), plain(old.todos.find((t) => t.id === id)));
  assert.deepEqual(plain(s.todos.map((t) => S("reminderDue")(t))), [NOW + DAY, NOW + DAY, null, null, null, NOW + DAY]);
  assert.deepEqual([by.missed.remindAt, by.cameBack.remindAt, by.cameBack.done], [passed, passed, false]);
});

// The rules of 1.2.0, from its tag: it must keep ringing for tasks saved by this version.
test("1.2.0 reads the new repeats as a normal schedule", (t) => {
  let source;
  try {
    source = ["store.js", "backup.js"].map((f) => execFileSync("git", ["show", "v1.2.0:" + f], { cwd: path.join(__dirname, ".."), encoding: "utf8", stdio: "pipe" }));
  } catch { t.skip("needs the git tag v1.2.0"); return; }
  const old = vm.createContext({ chrome: makeChrome().chrome, setTimeout });
  source.forEach((code) => vm.runInContext(code, old));
  const O = (n) => vm.runInContext(n, old);
  const file = S("makeBackup")(state([L("tasks", "Tasks")], [
    afterDone("rang", { remindAt: NOW - DAY, waiting: true }),
    afterDone("snoozed", { remindAt: NOW - DAY, waiting: true, snoozeUntil: NOW + 5 }),
    afterDone("ticked", { remindAt: NOW + DAY, done: true, completedAt: 5, prevRemindAt: NOW - DAY })
  ]), NOW);
  const s = O("normalize")({});
  assert.equal(O("mergeBackup")(s, O("parseBackup")(file), NOW).added, 3);
  for (const x of s.todos) {
    assert.equal(x.repeat, "custom");
    assert.ok(O("reminderDue")(x) > NOW, x.id);
  }
});
