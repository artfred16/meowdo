"use strict";

/* ============================================================
 * Meowdo — popup (the toolbar surface).
 * Organize tasks into lists, check off what's done, edit in place, and set optional
 * reminders. The popup only mutates the in-memory `state` and writes it to storage; the
 * service worker watches storage and handles the badge + reminder alarms/notifications.
 * Re-rendering is full and cheap — a handful of nodes — so every change just re-renders.
 * ========================================================== */

const $ = (s, r = document) => r.querySelector(s);

let state = null;
let editId = null;          // id of the todo whose text is being edited inline
let remindId = null;        // id of the todo whose reminder editor is open
let listMode = null;        // "add" | "rename" — the toolbar shows a name input
let menuOpen = false;       // the list ⋯ menu is open
let confirmDeleteList = false;
const selfWrites = new Set(); // serialized snapshots we wrote, so we can ignore their echoes
const DRAFT_KEY = "draft";    // storage key for a half-typed new task; not task data, so not in `state`
const UNDO_MS = 8000;
let undoable = null;          // { mut, focus }: puts back what the bar is about, then focuses that control
let undoTimer = null;
let pressed = null;           // element under the held-down mouse button; renders wait for it
let renderWaiting = false;

// Static SVGs (no user data — safe as innerHTML).
const SVG = {
  plus: '<svg viewBox="0 0 24 24" class="ico"><path d="M12 5v14M5 12h14"/></svg>',
  kebab: '<svg viewBox="0 0 24 24" class="ico"><path d="M12 5h.01M12 12h.01M12 19h.01" stroke-width="2.6"/></svg>',
  check: '<svg viewBox="0 0 24 24" class="ico"><path d="M5 13l4 4 10-10"/></svg>',
  bell: '<svg viewBox="0 0 24 24" class="ico"><path d="M6 9a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9M9.5 19a2.5 2.5 0 0 0 5 0"/></svg>',
  repeat: '<svg viewBox="0 0 24 24" class="ico"><path d="M17 3l3 3-3 3M4 11V9.5A3.5 3.5 0 0 1 7.5 6H20M7 21l-3-3 3-3M20 13v1.5a3.5 3.5 0 0 1-3.5 3.5H4"/></svg>',
  trash: '<svg viewBox="0 0 24 24" class="ico"><path d="M4 7h16M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12M10 11v6M14 11v6"/></svg>'
};

/* ---------- helpers ---------- */

function scopeTodos() {
  const lid = state.settings.activeListId;
  return state.todos.filter((t) => lid === "all" || t.listId === lid);
}

function visibleTodos() {
  const f = state.settings.filter;
  let ts = scopeTodos();
  if (f === "active") ts = ts.filter((t) => !t.done);
  else if (f === "overdue") ts = ts.filter((t) => isOverdue(t, Date.now()));
  else if (f === "done") ts = ts.filter((t) => t.done);
  // Active tasks first (newest on top), completed below (most recently done first).
  return ts.slice().sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.done) return (b.completedAt || 0) - (a.completedAt || 0);
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}

function fmtRemind(ts) {
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  const opts = sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  return d.toLocaleString([], opts);
}

// Local "YYYY-MM-DDTHH:MM" for an <input type="datetime-local"> value.
function toLocalInput(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function presetIn30m() { return Date.now() + 30 * 60 * 1000; }
function presetIn1h() { return Date.now() + 60 * 60 * 1000; }
function presetIn2h() { return Date.now() + 2 * 60 * 60 * 1000; }
function presetTonight() {
  const d = new Date(); d.setHours(18, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function presetTomorrow() {
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
  return d.getTime();
}

// Shortened task text, for messages and button names.
function brief(text) {
  return text.length > 60 ? text.slice(0, 59).trimEnd() + "…" : text;
}

// Mutate state, persist, re-render. The storage write echoes back via onChanged; we record
// what we wrote so the listener can ignore our own change. The write starts right away, because
// the popup may be closing; only a second change waits for the first. Returns false if Chrome
// couldn't save; the list then shows what is really stored.
let committing = null;
function commit(mut) {
  const run = async () => {
    let key = null;
    let ok = true;
    try {
      mut(state);
      key = JSON.stringify(normalize(state));
      selfWrites.add(key);
      await saveState(state);
      if ($("#undo-bar").classList.contains("error")) hideBar();
    } catch (e) {
      ok = false;
      selfWrites.delete(key);
      state = await loadState().catch(() => state);
      showBar("Couldn’t save that change. Your browser’s storage may be full.");
    }
    if (state) render();
    return ok;
  };
  const p = committing ? committing.then(run) : run();
  committing = p;
  p.then(() => { if (committing === p) committing = null; });
  return p;
}

/* ---------- the Undo bar ---------- */

// Say what happened. With `undo` it offers Undo for a few seconds; without one it is
// an error, and stays until a change is saved. `byKeyboard` moves the focus to Undo: the control
// that was used is gone, and Tab would have to pass every task to get there in time.
function showBar(text, undo = null, byKeyboard = false) {
  undoable = undo;
  const bar = $("#undo-bar");
  bar.classList.toggle("error", !undo);
  $("#undo-text").textContent = text;
  $("#undo-btn").hidden = !undo;
  bar.hidden = false;
  announce(undo ? `${text} Undo is available.` : text);
  if (undo && byKeyboard) $("#undo-btn").focus();
  startUndoTimer();
}

function hideBar() {
  const hadFocus = $("#undo-bar").contains(document.activeElement);
  undoable = null;
  clearTimeout(undoTimer);
  $("#undo-bar").hidden = true;
  if (hadFocus) $("#add-input").focus();
}

// Not while the pointer or the focus is on the bar.
function startUndoTimer() {
  clearTimeout(undoTimer);
  if (!undoable) return;
  undoTimer = setTimeout(() => {
    if ($("#undo-bar").matches(":hover, :focus-within")) startUndoTimer();
    else hideBar();
  }, UNDO_MS);
}

// Emptied first, or the same message twice in a row is only read once.
function announce(text) {
  $("#announce").textContent = "";
  requestAnimationFrame(() => { $("#announce").textContent = text; });
}

async function undo() {
  const last = undoable;
  if (!last) return;
  hideBar();
  if (!(await commit(last.mut))) { showBar("Couldn’t undo that. Try again.", last); return; }
  announce("Undone.");
  focusKey(last.focus);
}

// Take the tasks that match out of `s`. Returns [position, task] of each, for restoreTodos.
function takeTodos(s, match) {
  const removed = [];
  s.todos.forEach((t, i) => { if (match(t)) removed.push([i, structuredClone(t)]); });
  s.todos = s.todos.filter((t) => !match(t));
  return removed;
}

// Into the tasks as they are by then, so anything changed meanwhile stays.
function restoreTodos(s, removed) {
  for (const [i, t] of removed) {
    if (s.todos.some((x) => x.id === t.id)) continue;
    const listGone = !s.lists.some((l) => l.id === t.listId);
    s.todos.splice(i, 0, { ...t, listId: listGone ? s.lists[0].id : t.listId });
  }
}

// Delete the tasks that match, and offer to put them back.
async function removeTodos(match, message, byKeyboard) {
  let removed = [];
  const ok = await commit((s) => { removed = takeTodos(s, match); });
  if (!ok || !removed.length) return;
  showBar(message(removed.map(([, t]) => t)),
    { mut: (s) => restoreTodos(s, removed), focus: "text:" + removed[0][1].id }, byKeyboard);
}

const deletedMessage = ([t]) => `Deleted “${brief(t.text)}”.`;

/* ---------- mutations ---------- */

// The list a new task goes to: the open one, or the first one under "All lists".
function newTaskList(s) {
  return s.lists.find((l) => l.id === s.settings.activeListId) || s.lists[0];
}

function addTodo(text) {
  return commit((s) => {
    s.todos.push({
      id: uid(), text, done: false, listId: newTaskList(s).id,
      createdAt: Date.now(), completedAt: null, remindAt: null, notified: false,
      repeat: "none", repeatEvery: 1, repeatUnit: "day", repeatDay: null, snoozeUntil: null,
      fromDone: false, waiting: false, prevRemindAt: null
    });
    // A new task is active, so under "Done" or "Overdue" it would vanish the moment it's added.
    if (["done", "overdue"].includes(s.settings.filter)) s.settings.filter = "all";
  });
}

function toggleDone(id) {
  commit((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (t) setDone(t, !t.done, Date.now());
  });
}

function commitEdit(id, value, byKeyboard = false) {
  const text = value.trim();
  editId = null;
  // Clearing the text deletes the task (a familiar to-do convention).
  if (!text) { removeTodos((t) => t.id === id, deletedMessage, byKeyboard); return; }
  commit((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (t) t.text = text;
  });
}

function deleteTodo(id, byKeyboard) {
  if (editId === id) editId = null;
  if (remindId === id) remindId = null;
  removeTodos((t) => t.id === id, deletedMessage, byKeyboard);
}

// Saves the text being edited too. An emptied one is left as it was: moving isn't deleting.
async function moveTodo(id, listId, value) {
  editId = null;
  let from = null;
  const ok = await commit((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (!t) return;
    t.text = value.trim() || t.text;
    from = t.listId;
    t.listId = listId;
  });
  if (!ok || !from) return;
  const back = (s) => {
    const t = s.todos.find((x) => x.id === id);
    if (t && t.listId === listId && s.lists.some((l) => l.id === from)) t.listId = from;
  };
  showBar(`Moved to ${brief(state.lists.find((l) => l.id === listId).name)}.`, { mut: back, focus: "text:" + id });
}

function setReminder(id, ts, rule) {
  remindId = null;
  commit((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (!t) return;
    // Saving the same time again (Feb 28, meant as the 31st) must not lose the day it aims for.
    const sameTime = t.remindAt && toLocalInput(t.remindAt) === toLocalInput(ts);
    // Counted from the finish, the day of the month is the one it's finished on.
    const monthly = repeatStep(rule.repeat, rule)[1] === "month" && !rule.fromDone;
    const day = (sameTime && t.repeatDay) || new Date(ts).getDate();
    Object.assign(t, rule, { remindAt: ts, repeatDay: monthly ? day : null, notified: false, snoozeUntil: null,
      waiting: false, prevRemindAt: null });
  });
}

function clearReminder(id) {
  remindId = null;
  commit((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (t) Object.assign(t, { remindAt: null, repeat: "none", notified: false, snoozeUntil: null,
      fromDone: false, waiting: false, prevRemindAt: null });
  });
}

function clearDone(byKeyboard) {
  const lid = state.settings.activeListId;
  removeTodos((t) => clearable(t) && (lid === "all" || t.listId === lid),
    (removed) => `Cleared ${removed.length} completed.`, byKeyboard);
}

function setFilter(f) { commit((s) => { s.settings.filter = f; }); }

function selectList(id) {
  menuOpen = false; confirmDeleteList = false;
  commit((s) => { s.settings.activeListId = id; });
}

function saveListName(value) {
  const name = value.trim();
  const mode = listMode;
  listMode = null;
  if (!name) { render(); return; }
  if (mode === "add") {
    const id = uid();
    commit((s) => { s.lists.push({ id, name }); s.settings.activeListId = id; });
  } else if (mode === "rename") {
    const lid = state.settings.activeListId;
    commit((s) => { const l = s.lists.find((x) => x.id === lid); if (l) l.name = name; });
  }
}

async function deleteCurrentList(byKeyboard) {
  const lid = state.settings.activeListId;
  if (lid === "all" || state.lists.length <= 1) return;
  menuOpen = false; confirmDeleteList = false; remindId = null;
  let at = -1;
  let list = null;
  let removed = [];
  const ok = await commit((s) => {
    at = s.lists.findIndex((l) => l.id === lid);
    if (at < 0 || s.lists.length <= 1) return;
    [list] = s.lists.splice(at, 1);
    removed = takeTodos(s, (t) => t.listId === lid);
    s.settings.activeListId = s.lists[0].id;
  });
  if (!ok || !list) return;
  const back = (s) => {
    if (!s.lists.some((l) => l.id === lid)) s.lists.splice(at, 0, list); // the list first, or its tasks have no home
    restoreTodos(s, removed);
    s.settings.activeListId = lid;
  };
  const n = removed.length;
  showBar(`Deleted “${brief(list.name)}”${n ? ` and ${n} task${n === 1 ? "" : "s"}` : ""}.`,
    { mut: back, focus: "list-select" }, byKeyboard);
}

/* ---------- rendering ---------- */

// Every render rebuilds the controls, which would drop keyboard focus to <body> after each
// action. Controls carry a stable `data-focus` key; refocus the matching one afterwards.
function render() {
  // Rebuilding between press and release would take the control away from under the mouse, and
  // the click would be lost. It runs once the click has arrived.
  if (pressed) { renderWaiting = true; return; }
  renderWaiting = false;
  const active = document.activeElement;
  const key = active && active.dataset ? active.dataset.focus : null;
  renderSubtitle();
  renderToolbar();
  renderAddField();
  renderFilters();
  renderList();
  renderFooter();
  const now = document.activeElement;
  if (key && (!now || now === document.body || !now.isConnected)) focusKey(key);
}

function focusKey(key) {
  const el = document.querySelector(`[data-focus="${CSS.escape(key)}"]`);
  (el || $("#add-input")).focus(); // fallback when the control is gone (e.g. task deleted)
}

// Under "All lists" the field says which list a new task goes to.
function renderAddField() {
  const all = state.settings.activeListId === "all";
  const label = all ? `Add a task to ${newTaskList(state).name}` : "Add a task";
  $("#add-input").placeholder = label + "…";
  $("#add-input").setAttribute("aria-label", label);
}

function renderSubtitle() {
  const ts = scopeTodos();
  const left = ts.filter((t) => !t.done).length;
  let msg;
  if (!ts.length) msg = "Add your first task below";
  else if (!left) msg = "All done 🎉";
  else msg = `${left} task${left === 1 ? "" : "s"} left`;
  $("#subtitle").textContent = msg;
}

function renderToolbar() {
  const bar = $("#toolbar");
  bar.innerHTML = "";

  // Inline name input (adding or renaming a list).
  if (listMode) {
    const input = document.createElement("input");
    input.className = "list-name-input";
    input.type = "text";
    input.maxLength = 60;
    input.placeholder = listMode === "add" ? "New list name…" : "Rename list…";
    if (listMode === "rename") {
      const l = state.lists.find((x) => x.id === state.settings.activeListId);
      input.value = l ? l.name : "";
    }
    input.dataset.focus = "list-select";
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") saveListName(input.value);
      else if (e.key === "Escape") { listMode = null; render(); }
    });
    input.addEventListener("blur", () => { if (listMode) saveListName(input.value); });

    const ok = iconButton(SVG.check, "Save list", () => saveListName(input.value));
    bar.append(input, ok);
    requestAnimationFrame(() => { input.focus(); input.select(); });
    return;
  }

  // List dropdown.
  const select = document.createElement("select");
  select.className = "list-select";
  select.dataset.focus = "list-select";
  select.setAttribute("aria-label", "List");
  for (const l of state.lists) {
    const left = state.todos.filter((t) => t.listId === l.id && !t.done).length;
    select.append(option(l.id, left ? `${l.name} · ${left}` : l.name));
  }
  if (state.lists.length > 1) {
    const allLeft = activeCount(state);
    select.append(option("all", allLeft ? `All lists · ${allLeft}` : "All lists"));
  }
  select.value = state.settings.activeListId;
  select.addEventListener("change", () => selectList(select.value));

  const add = iconButton(SVG.plus, "New list", () => { listMode = "add"; menuOpen = false; render(); });
  add.dataset.focus = "list-add";
  const kebab = iconButton(SVG.kebab, "List options", () => { menuOpen = !menuOpen; confirmDeleteList = false; render(); });
  kebab.dataset.focus = "list-menu";
  kebab.setAttribute("aria-haspopup", "menu");
  kebab.setAttribute("aria-expanded", String(menuOpen));

  bar.append(select, add, kebab);

  if (menuOpen) bar.append(renderListMenu());
}

function renderListMenu() {
  const isAll = state.settings.activeListId === "all";
  const onlyList = state.lists.length <= 1;
  const menu = document.createElement("div");
  menu.className = "menu";

  const rename = document.createElement("button");
  rename.type = "button";
  rename.textContent = "Rename list";
  rename.dataset.focus = "menu-rename";
  rename.disabled = isAll;
  rename.addEventListener("click", () => { listMode = "rename"; menuOpen = false; render(); });

  const del = document.createElement("button");
  del.type = "button";
  del.className = "danger";
  del.dataset.focus = "menu-delete";
  del.disabled = isAll || onlyList;
  const count = scopeTodos().length;
  del.textContent = confirmDeleteList
    ? (count ? `Delete list & ${count} task${count === 1 ? "" : "s"}?` : "Delete this list?")
    : "Delete list";
  del.addEventListener("click", (e) => {
    if (!confirmDeleteList) { confirmDeleteList = true; render(); }
    else deleteCurrentList(e.detail === 0);
  });

  menu.append(rename, del);
  return menu;
}

function renderFilters() {
  const box = $("#filters");
  box.innerHTML = "";
  const ts = scopeTodos();
  const counts = {
    all: ts.length,
    active: ts.filter((t) => !t.done).length,
    overdue: ts.filter((t) => isOverdue(t, Date.now())).length,
    done: ts.filter((t) => t.done).length
  };
  for (const [key, label] of [["all", "All"], ["active", "Active"], ["overdue", "Overdue"], ["done", "Done"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "filter" + (state.settings.filter === key ? " active" : "");
    b.dataset.focus = "filter:" + key;
    b.setAttribute("aria-pressed", String(state.settings.filter === key));
    b.innerHTML = `${label} <span class="n">${counts[key]}</span>`;
    b.addEventListener("click", () => setFilter(key));
    box.append(b);
  }
}

function renderList() {
  const ul = $("#todo-list");
  const empty = $("#empty");
  ul.innerHTML = "";

  const todos = visibleTodos();
  if (!todos.length) {
    ul.hidden = true;
    empty.hidden = false;
    const scoped = scopeTodos();
    if (!scoped.length) empty.textContent = "No tasks yet. Add one above ↑";
    else if (state.settings.filter === "active") empty.textContent = "Nothing left here — all done 🎉";
    else if (state.settings.filter === "overdue") empty.textContent = "Nothing overdue.";
    else if (state.settings.filter === "done") empty.textContent = "No completed tasks yet.";
    else empty.textContent = "Nothing to show.";
    return;
  }
  ul.hidden = false;
  empty.hidden = true;
  for (const t of todos) ul.append(renderTodo(t));
}

function renderTodo(t) {
  const li = document.createElement("li");
  li.className = "todo" + (t.done ? " done" : "");
  li.dataset.id = t.id;

  const row = document.createElement("div");
  row.className = "todo-row";

  const check = document.createElement("button");
  check.type = "button";
  check.className = "check";
  const name = brief(t.text);
  check.setAttribute("aria-label", `${t.done ? "Mark not done" : "Mark done"}: ${name}`);
  check.dataset.focus = "check:" + t.id;
  check.innerHTML = t.done ? SVG.check : "";
  check.addEventListener("click", () => toggleDone(t.id));

  let textEl;
  let moveSel = null;
  if (editId === t.id) {
    textEl = document.createElement("input");
    textEl.className = "todo-edit";
    textEl.dataset.focus = "text:" + t.id;
    textEl.setAttribute("aria-label", "Edit task");
    textEl.value = t.text;
    textEl.maxLength = 500;
    textEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") commitEdit(t.id, textEl.value, true);
    });
    if (state.lists.length > 1) moveSel = renderMoveSelect(t, textEl);
    li.addEventListener("keydown", (e) => { if (e.key === "Escape") { editId = null; render(); } });
    // Going from the text to the list choice, or back, is still editing.
    li.addEventListener("focusout", (e) => {
      if (editId !== t.id || (e.relatedTarget && [textEl, moveSel].includes(e.relatedTarget))) return;
      commitEdit(t.id, textEl.value);
    });
    requestAnimationFrame(() => { textEl.focus(); textEl.select(); });
  } else {
    textEl = document.createElement("span");
    textEl.className = "todo-text";
    textEl.textContent = t.text;
    textEl.title = "Click to edit";
    // Focusable + Enter/Space, so editing isn't mouse-only.
    textEl.tabIndex = 0;
    textEl.setAttribute("role", "button");
    textEl.dataset.focus = "text:" + t.id;
    const startEdit = () => { editId = t.id; remindId = null; render(); };
    textEl.addEventListener("click", startEdit);
    textEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startEdit(); }
    });
  }

  const actions = document.createElement("div");
  actions.className = "todo-actions";

  // Reminder: a chip when set (click to edit), otherwise a bell to add one.
  if (t.remindAt) {
    const chip = document.createElement("button");
    chip.type = "button";
    const overdue = isOverdue(t, Date.now());
    chip.className = "remind-chip" + (overdue ? " overdue" : "");
    const repeats = t.repeat !== "none";
    chip.className += repeats ? " repeats" : "";
    chip.innerHTML = SVG.bell + `<span>${fmtRemind(shownTime(t))}</span>` + (repeats ? SVG.repeat : "");
    chip.title = repeats ? `Edit reminder (repeats ${repeatText(t)})` : "Edit reminder";
    chip.setAttribute("aria-label", `${chip.title}: ${fmtRemind(shownTime(t))}${overdue ? ", overdue" : ""}, ${name}`);
    chip.dataset.focus = "remind:" + t.id;
    chip.addEventListener("click", () => { remindId = remindId === t.id ? null : t.id; editId = null; render(); });
    actions.append(chip);
  } else {
    const bell = document.createElement("button");
    bell.type = "button";
    bell.className = "row-btn remind";
    bell.innerHTML = SVG.bell;
    bell.title = "Set a reminder";
    bell.setAttribute("aria-label", `Set a reminder: ${name}`);
    bell.dataset.focus = "remind:" + t.id;
    bell.addEventListener("click", () => { remindId = remindId === t.id ? null : t.id; editId = null; render(); });
    actions.append(bell);
  }

  const del = document.createElement("button");
  del.type = "button";
  del.className = "row-btn delete";
  del.innerHTML = SVG.trash;
  del.title = "Delete task";
  del.setAttribute("aria-label", `Delete task: ${name}`);
  del.dataset.focus = "del:" + t.id;
  del.addEventListener("click", (e) => deleteTodo(t.id, e.detail === 0)); // 0: a key, not the mouse
  actions.append(del);

  const main = document.createElement("div");
  main.className = "todo-main";
  main.append(textEl);
  if (state.settings.activeListId === "all" && !moveSel) {
    const where = document.createElement("span");
    where.className = "todo-list-name";
    where.textContent = state.lists.find((l) => l.id === t.listId).name;
    main.append(where);
  }

  row.append(check, main, actions);
  li.append(row);
  if (moveSel) {
    const move = document.createElement("label");
    move.className = "move-row";
    move.append("List", moveSel);
    li.append(move);
  }

  if (remindId === t.id) li.append(renderRemindEditor(t));
  return li;
}

// The list choice under a task that is being edited. Choosing one moves the task at once.
function renderMoveSelect(t, textEl) {
  const select = document.createElement("select");
  select.className = "remind-select move-list";
  select.dataset.focus = "text:" + t.id;
  for (const l of state.lists) select.append(option(l.id, l.name));
  select.value = t.listId;
  select.addEventListener("change", () => moveTodo(t.id, select.value, textEl.value));
  return select;
}

// Quick reminder choices, plus a "Custom…" option that reveals the exact date/time picker.
// Each preset's function is evaluated at Save time, so the offset is relative to *then*.
const REMIND_PRESETS = [
  ["30m", "In 30 minutes", presetIn30m],
  ["1h", "In 1 hour", presetIn1h],
  ["2h", "In 2 hours", presetIn2h],
  ["evening", "This evening (6 PM)", presetTonight],
  ["tomorrow", "Tomorrow (9 AM)", presetTomorrow],
  ["custom", "Custom…", null]
];

const REPEAT_LABELS = { none: "Doesn't repeat", daily: "Every day", weekdays: "Weekdays", weekly: "Every week", monthly: "Every month", custom: "Custom…" };

function renderRemindEditor(t) {
  const box = document.createElement("div");
  box.className = "remind-editor";

  const row = document.createElement("div");
  row.className = "remind-row";

  const select = document.createElement("select");
  select.className = "remind-select";
  select.setAttribute("aria-label", "When to remind");
  for (const [key, label] of REMIND_PRESETS) select.append(option(key, label));
  // Editing an existing future reminder defaults to Custom (showing its exact time); a fresh
  // reminder defaults to the first quick preset (30 minutes).
  const editingExisting = !!(t.remindAt && t.remindAt > Date.now());
  select.value = editingExisting ? "custom" : "30m";

  const repeatSel = document.createElement("select");
  repeatSel.className = "remind-select remind-repeat";
  repeatSel.setAttribute("aria-label", "Repeat");
  for (const r of REPEATS) repeatSel.append(option(r, REPEAT_LABELS[r]));
  repeatSel.value = t.repeat;

  // "Every [2] [weeks]", shown for a custom repeat.
  const every = document.createElement("div");
  every.className = "remind-every";
  const count = document.createElement("input");
  count.type = "number";
  count.className = "remind-input";
  count.required = true;
  count.min = 1;
  count.max = REPEAT_EVERY_MAX;
  count.value = t.repeat === "custom" ? t.repeatEvery : 2;
  count.setAttribute("aria-label", "Repeat every");
  const unitSel = document.createElement("select");
  unitSel.className = "remind-select";
  unitSel.setAttribute("aria-label", "Days, weeks or months");
  for (const u of REPEAT_UNITS) unitSel.append(option(u, u + "s"));
  unitSel.value = t.repeat === "custom" ? t.repeatUnit : "week";
  every.append("Every", count, unitSel);

  const fromDone = document.createElement("label");
  fromDone.className = "remind-from-done";
  const fromDoneBox = document.createElement("input");
  fromDoneBox.type = "checkbox";
  fromDoneBox.checked = t.fromDone;
  fromDone.append(fromDoneBox, "Count from the day I finish it");

  const when = document.createElement("span");
  when.className = "remind-when";

  const input = document.createElement("input");
  input.type = "datetime-local";
  input.className = "remind-input";
  input.required = true;                  // so an empty custom value is caught on Save
  input.min = toLocalInput(Date.now());   // and a past time is a range underflow
  input.value = toLocalInput(editingExisting ? t.remindAt : presetIn1h());
  // Escape/close from anywhere in the editor returns focus to the row's bell/chip.
  select.dataset.focus = input.dataset.focus = repeatSel.dataset.focus = count.dataset.focus =
    unitSel.dataset.focus = fromDoneBox.dataset.focus = "remind:" + t.id;

  const presetFn = (key) => (REMIND_PRESETS.find((p) => p[0] === key) || [])[2];

  // The timestamp the current selection resolves to (null if the custom field is empty/invalid).
  function resolvedTs() {
    let ts = null;
    if (select.value === "custom") {
      ts = new Date(input.value).getTime();
      if (isNaN(ts)) return null;
    } else {
      const fn = presetFn(select.value);
      ts = fn ? fn() : null;
    }
    return ts === null ? null : alignToRepeat(ts, repeatSel.value);
  }

  function sync() {
    const custom = select.value === "custom";
    input.hidden = !custom;
    every.hidden = repeatSel.value !== "custom";
    fromDone.hidden = repeatSel.value === "none";
    const ts = resolvedTs();
    when.textContent = ts ? "→ " + fmtRemind(ts) : "";
  }

  select.addEventListener("change", () => {
    sync();
    if (select.value === "custom") requestAnimationFrame(() => input.focus());
  });
  input.addEventListener("input", sync);
  repeatSel.addEventListener("change", sync);

  const actions = document.createElement("div");
  actions.className = "remind-actions";

  const save = document.createElement("button");
  save.type = "button";
  save.className = "btn primary";
  save.textContent = "Save";
  save.dataset.focus = "remind:" + t.id; // after closing, focus returns to the row's bell/chip
  save.addEventListener("click", () => {
    // For a custom time, let the native datetime-local validation (required + min) surface an
    // empty or past value as a clear message, instead of Save silently doing nothing.
    if (select.value === "custom" && !input.reportValidity()) return;
    const ts = resolvedTs();
    const rule = { repeat: repeatSel.value, repeatEvery: 1, repeatUnit: "day",
      fromDone: repeatSel.value !== "none" && fromDoneBox.checked };
    if (rule.repeat === "custom") {
      if (!count.reportValidity()) return;
      rule.repeatEvery = Number(count.value);
      rule.repeatUnit = unitSel.value;
    }
    if (ts !== null) setReminder(t.id, ts, rule);
  });

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn ghost";
  cancel.textContent = "Cancel";
  cancel.dataset.focus = "remind:" + t.id;
  cancel.addEventListener("click", () => { remindId = null; render(); });

  actions.append(save);
  if (t.remindAt) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "btn";
    clear.textContent = "Clear";
    clear.dataset.focus = "remind:" + t.id;
    clear.addEventListener("click", () => clearReminder(t.id));
    actions.append(clear);
  }
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  actions.append(spacer, cancel);

  row.append(select, when);
  box.append(row, input, repeatSel, every, fromDone, actions);
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); remindId = null; render(); }
  });
  sync();
  return box;
}

function renderFooter() {
  const lid = state.settings.activeListId;
  const doneCount = state.todos.filter((t) => clearable(t) && (lid === "all" || t.listId === lid)).length;
  const btn = $("#clear-done");
  if (doneCount) {
    btn.hidden = false;
    btn.textContent = `Clear ${doneCount} completed`;
  } else {
    btn.hidden = true;
  }
}

/* ---------- small DOM helpers ---------- */

function iconButton(svg, label, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "icon-btn";
  b.innerHTML = svg;
  b.title = label;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", onClick);
  return b;
}

function option(value, text) {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = text;
  return o;
}

/* ---------- wiring ---------- */

$("#add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#add-input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  input.focus();
  saveDraft(""); // right away: the popup may be closing
  if (await addTodo(text)) return;
  if (!input.value) { input.value = text; saveDraft(text); } // not saved: don't make them type it again
});

// The popup closes at any click outside it, so what is typed is kept with every key.
function saveDraft(text) {
  chrome.storage.local.set({ [DRAFT_KEY]: text }, () => void chrome.runtime.lastError); // best effort
}
$("#add-input").addEventListener("input", (e) => saveDraft(e.target.value));

$("#clear-done").addEventListener("click", (e) => clearDone(e.detail === 0));
$("#undo-btn").addEventListener("click", undo);

// Renders wait while a mouse button is down (see render), until the click has been delivered.
document.addEventListener("pointerdown", (e) => { pressed = e.target; }, true);
function release() {
  pressed = null;
  if (renderWaiting) setTimeout(() => { if (renderWaiting) render(); });
}
// A dropdown is still open when the button comes up, and a render would close it. It's done when
// something is chosen or the mouse moves over the rest of the popup again.
const onSelect = (e) => pressed && pressed.closest("select") && e.target === pressed;
document.addEventListener("pointerup", (e) => { if (!onSelect(e)) release(); }, true);
document.addEventListener("pointermove", (e) => { if (pressed && !e.buttons && !onSelect(e)) release(); }, true);
document.addEventListener("change", (e) => { if (onSelect(e)) release(); }, true); // a text field fires it on leaving
for (const type of ["pointercancel", "keydown"]) document.addEventListener(type, release, true);
window.addEventListener("blur", (e) => { if (e.target === window) release(); });

// Escape closes the list menu (focus returns to the ⋯ button via render's data-focus restore).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !menuOpen) return;
  e.preventDefault();
  menuOpen = false; confirmDeleteList = false;
  $('[data-focus="list-menu"]').focus();
  render();
});

// Close the list menu when clicking anywhere outside it.
document.addEventListener("click", (e) => {
  if (!menuOpen) return;
  if (e.target.closest(".menu") || e.target.closest(".icon-btn")) return;
  menuOpen = false; confirmDeleteList = false; render();
});

// Keep the popup live if a notification action (or another window) changes the data, but
// don't clobber an in-progress inline edit, and ignore the echo of our own writes.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORE_KEY]) return;
  const incoming = normalize(changes[STORE_KEY].newValue);
  const key = JSON.stringify(incoming);
  if (selfWrites.has(key)) {   // echo of our own write
    selfWrites.delete(key);
    if (!committing) state = incoming; // the same, unless another write slipped in just before
    return;
  }
  state = incoming;
  if (!editId && !remindId && !listMode) render();
});

async function init() {
  const input = $("#add-input");
  try {
    state = await loadState();
  } catch {
    showBar("Couldn’t open your tasks. Close Meowdo and open it again.");
    return;
  }
  render();
  input.focus();
  chrome.storage.local.get(DRAFT_KEY, (res) => {
    const draft = !chrome.runtime.lastError && res[DRAFT_KEY];
    if (typeof draft !== "string" || input.value) return; // or typing has already started
    input.value = draft.slice(0, input.maxLength);
    input.setSelectionRange(input.value.length, input.value.length);
  });
}

init();
