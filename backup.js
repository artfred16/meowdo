"use strict";

/* ============================================================
 * Meowdo — backup page: tasks and lists to a JSON file, and back.
 * It opens in a tab because Chrome may close the popup when a file picker opens. Like the
 * popup it only changes storage; the worker brings the badge and alarms in line.
 * ========================================================== */

const BACKUP_FORMAT = 1;
const MAX_BYTES = 5 * 1024 * 1024; // chrome.storage.local holds 10 MB in all

function makeBackup(state, now) {
  const { lists, todos } = state;
  return JSON.stringify({ app: "Meowdo", format: BACKUP_FORMAT, exportedAt: new Date(now).toISOString(), lists, todos }, null, 2);
}

// Returns { lists, todos } in the known-good shape, or throws an Error meant for the user.
function parseBackup(text) {
  let raw = null;
  try { raw = JSON.parse(text); } catch {}
  if (!raw || raw.app !== "Meowdo" || !Array.isArray(raw.lists) || !Array.isArray(raw.todos)) {
    throw new Error("This isn't a Meowdo backup file.");
  }
  if (raw.format !== BACKUP_FORMAT) {
    throw new Error("This backup was made by a newer version of Meowdo. Update Meowdo first.");
  }
  const { lists, todos } = normalize(raw);
  // Ids end up in alarm names, which Chrome limits in length. Ours are always short.
  for (const t of todos) if (!/^[\w-]{1,64}$/.test(t.id)) t.id = uid();
  return { lists, todos };
}

// Adds what is missing (mutates state). A task that is already here keeps its current version.
function mergeBackup(state, backup, now) {
  const have = new Set(state.todos.map((t) => t.id));
  const fresh = [];
  for (const t of backup.todos) {
    if (have.has(t.id)) continue;
    have.add(t.id);
    fresh.push(t);
  }

  const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const target = new Map(); // list id in the file → list id here
  for (const l of backup.lists) {
    const named = state.lists.find((x) => sameName(x.name, l.name));
    const sameId = state.lists.find((x) => x.id === l.id);
    if (named) { target.set(l.id, named.id); continue; }
    if (sameId) {
      // Every install starts with a list "Tasks" with the same id. While it's unused it takes the
      // saved name; otherwise the two are different lists, or this one was renamed since.
      if (sameId.name === "Tasks" && !state.todos.some((t) => t.listId === l.id)) {
        sameId.name = l.name;
        target.set(l.id, l.id);
        continue;
      }
      if (!fresh.some((t) => t.listId === l.id)) continue;
    }
    const id = sameId ? uid() : l.id;
    state.lists.push({ id, name: l.name });
    target.set(l.id, id);
  }

  for (const t of fresh) {
    t.listId = target.get(t.listId);
    // Reminders that passed while the tasks were in the file must not all go off at once.
    if (t.snoozeUntil && t.snoozeUntil <= now) t.snoozeUntil = null;
    if (t.remindAt && t.remindAt <= now) {
      if (t.repeat === "none") t.notified = true;
      else if (t.fromDone) { if (!t.snoozeUntil) fireReminder(t, now); } // it waits, as if it rang
      else t.remindAt = nextOccurrence(t.remindAt, t.repeat, now, t);
    }
    state.todos.push(t);
  }
  return { added: fresh.length, skipped: backup.todos.length - fresh.length };
}

const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function initBackup() {
  const el = (id) => document.getElementById(id);

  function say(text, error = false) {
    el("status").textContent = text;
    el("status").classList.toggle("error", error);
  }

  async function refresh() {
    const { todos, lists } = await loadState();
    el("summary").textContent = `${count(todos.length, "task")} in ${count(lists.length, "list")}, with reminders.`;
    el("export").disabled = !todos.length && lists.length < 2;
  }

  el("export").addEventListener("click", async () => {
    const now = new Date();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([makeBackup(await loadState(), now)], { type: "application/json" }));
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
    link.download = `meowdo-backup-${day}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    say(`Saving ${link.download}`);
  });

  el("import").addEventListener("click", () => el("file").click());
  el("file").addEventListener("change", async () => {
    const file = el("file").files[0];
    el("file").value = ""; // so the same file can be chosen again
    if (!file) return;
    try {
      if (file.size > MAX_BYTES) throw new Error("This file is too big to be a Meowdo backup.");
      const backup = parseBackup(await file.text());
      const state = await loadState();
      const { added, skipped } = mergeBackup(state, backup, Date.now());
      await saveState(state).catch(() => { throw new Error("Couldn't save the imported tasks. There may not be enough room."); });
      say(`Added ${count(added, "task")}.` + (skipped ? ` ${skipped} already here.` : ""));
    } catch (e) {
      say(e.message, true);
    }
    refresh();
  });

  chrome.storage.onChanged.addListener(refresh);
  refresh();
}

if (typeof document !== "undefined") initBackup();
