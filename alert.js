"use strict";

/* ============================================================
 * Meowdo — reminder alert window.
 * Shown in a small focused popup window (chrome.windows.create, type "popup") when a reminder
 * comes due — a prominent on-screen alert that doesn't depend on OS notification settings.
 * Reminders that are due together share the window, and later ones join while it's open.
 * Loads store.js for the shared model; mutating storage here re-syncs the badge/alarms via the
 * worker's storage listener (e.g. Snooze re-arms the alarm).
 * ========================================================== */

// Keys pressed just after the window appears were meant for whatever the user was typing in.
const QUIET_MS = 1000;
const QUIET_PAUSE_MS = 400; // still typing: wait for a pause this long

const $ = (sel, root = document) => root.querySelector(sel);

const rows = new Map(); // task id → its <section>
const seen = new Map(); // task id → when it rang, for rings already shown (0: from the address)
const template = $(".reminder").cloneNode(true);
let quietUntil = 0;

function fmtWhen(ts) {
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  const opts = sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  return d.toLocaleString([], opts);
}

// Apply a mutation to one task and persist. Chained, so two quick clicks can't each save a stale
// copy over the other's change. Returns false (and says so) if Chrome couldn't save.
let writes = Promise.resolve();
function update(id, mut) {
  const run = async () => {
    try {
      const state = await loadState();
      const t = state.todos.find((x) => x.id === id);
      if (t) { mut(t, state); await saveState(state); }
      $("#error").textContent = "";
      return true;
    } catch {
      $("#error").textContent = "Couldn’t save that change. Try again.";
      return false;
    }
  };
  writes = writes.then(run);
  return writes;
}

// Drop an answered reminder; the window closes with the last one.
function removeRow(id) {
  const row = rows.get(id);
  if (!row) return;
  const hadFocus = row.contains(document.activeElement);
  const next = row.nextElementSibling || row.previousElementSibling;
  rows.delete(id);
  row.remove();
  if (!rows.size) { window.close(); return; }
  showCount();
  // To the next reminder, not to its button: a second press of the same key must not answer it.
  if (hadFocus) next.focus();
}

function addRow(id, snoozeMin) {
  let row = $(".reminder"); // the one in the page, until it's taken
  if (row.dataset.id) {
    row = template.cloneNode(true);
    for (const el of row.querySelectorAll("[id]")) el.removeAttribute("id");
    $("#reminders").append(row);
  }
  row.dataset.id = id;
  rows.set(id, row);

  const length = $("select", row);
  for (const [minutes, label] of SNOOZE_OPTIONS) length.append(new Option(label, minutes));
  length.value = snoozeMin;
  length.addEventListener("change", () => { length.dataset.chosen = "1"; });

  const answer = async (mut) => { if (await update(id, mut)) removeRow(id); };
  $(".btn.primary", row).addEventListener("click", () => answer((x) => setDone(x, true, Date.now())));
  $(".snooze .btn", row).addEventListener("click", () => {
    const minutes = Number(length.value);
    // The next reminder offers the same length, and so do the others here, unless one was picked.
    for (const other of rows.values()) {
      const select = $("select", other);
      if (!select.dataset.chosen) select.value = minutes;
    }
    answer((x, s) => {
      s.settings.snoozeMin = minutes;
      snoozeTodo(x, Date.now(), minutes);
    });
  });
  $(".btn.ghost", row).addEventListener("click", () => removeRow(id));
}

function fillRow(row, t, state) {
  const list = state.lists.find((l) => l.id === t.listId);
  $(".alert-task", row).textContent = t.text;
  const bits = [];
  if (list) bits.push(list.name);
  // For a repeating task the stored time has already advanced to the next occurrence, so
  // say how it repeats instead of showing a future time as if it were the one that fired.
  if (t.repeat !== "none") bits.push("Repeats " + repeatText(t));
  else if (t.remindAt) bits.push(fmtWhen(t.remindAt));
  $(".alert-meta", row).textContent = bits.join(" · ");
  row.setAttribute("aria-label", t.text);
}

function showCount() {
  const several = rows.size > 1;
  // Stays on when one of several is left: the window is already tall, so keep it at the top.
  if (several) {
    document.body.classList.add("several");
    $("#alert").removeAttribute("aria-describedby"); // it describes the first reminder
  }
  const title = several ? `${rows.size} reminders` : "Reminder";
  $("#title").textContent = title;
  const names = [...rows.values()].map((row) => $(".alert-task", row).textContent);
  document.title = several ? title : `${title} · ${names[0]}`;
  [...rows.values()].forEach((row, i) => {
    const of = (sel, label) => several ? $(sel, row).setAttribute("aria-label", `${label}: ${names[i]}`) : $(sel, row).removeAttribute("aria-label");
    of(".btn.primary", "Mark done");
    of(".snooze .btn", "Snooze");
    of(".btn.ghost", "Dismiss");
  });
}

// What rang in this window since it opened (background.js, showAlert).
async function loadRings() {
  if (!chrome.storage.session) return [];
  const { ringing } = await chrome.storage.session.get("ringing");
  const win = await chrome.windows.getCurrent();
  return ringing && ringing.windowId === win.id ? ringing.rings : [];
}

// Bring the rows in line with the tasks: new rings join, and tasks finished elsewhere leave.
async function sync() {
  const [state, rings] = await Promise.all([loadState(), loadRings()]);
  const find = (id) => state.todos.find((t) => t.id === id);
  const joined = [];
  for (const { id, at } of rings) {
    if (seen.get(id) >= at) continue;
    const inAddress = seen.get(id) === 0; // here from the start, so it didn't join
    seen.set(id, at);
    if (!inAddress && find(id)) joined.push(id);
  }
  for (const id of joined) if (!rows.has(id)) addRow(id, state.settings.snoozeMin);
  for (const [id, row] of [...rows]) {
    const t = find(id);
    if (t && !t.done) fillRow(row, t, state);
    else removeRow(id);
  }
  if (!rows.size) return;
  showCount();
  if (joined.length) announceJoined(joined.map(find));
}

function announceJoined(todos) {
  $("#announce").textContent = "New reminder: " + todos.map((t) => t.text).join(", ");
  chrome.windows.getCurrent((win) => {
    const height = alertHeight(rows.size);
    if (win.type === "popup" && win.height < height) chrome.windows.update(win.id, { height });
  });
  quietDown();
}

// The window just came to the front, perhaps while the user is typing somewhere else.
function quietDown() {
  quietUntil = Date.now() + QUIET_MS;
  $("#alert").focus({ preventScroll: true });
}

for (const type of ["keydown", "keyup"]) {
  window.addEventListener(type, (e) => {
    const now = Date.now();
    if (now >= quietUntil) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (type === "keydown") quietUntil = Math.max(quietUntil, now + QUIET_PAUSE_MS);
  }, true);
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") window.close(); });

async function init() {
  quietDown();
  const state = await loadState();
  for (const id of new URLSearchParams(location.search).getAll("id")) {
    if (rows.has(id) || !state.todos.some((t) => t.id === id)) continue;
    seen.set(id, 0);
    addRow(id, state.settings.snoozeMin);
  }
  if (!rows.size) { window.close(); return; }
  // Before the first sync, so that a ring arriving in between isn't missed.
  let syncing = Promise.resolve();
  const queueSync = () => { syncing = syncing.then(sync).catch(() => {}); return syncing; };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" ? changes[STORE_KEY] : changes.ringing) queueSync();
  });
  await queueSync();
}

init();
