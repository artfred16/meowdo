"use strict";

/* ============================================================
 * Meowdo — service worker.
 * The popup only ever writes plain data to chrome.storage.local. This worker is the single
 * place that produces side effects from that data:
 *   - the toolbar badge shows how many tasks are still left, and
 *   - each task with a reminder gets a chrome.alarms entry that fires a notification.
 * It reconciles both from storage on every change (and on install/startup/wake), so the
 * popup never has to touch alarms or notifications directly.
 * ========================================================== */

importScripts("store.js");

const REMIND_PREFIX = "remind:"; // alarm name → "remind:<todoId>"
const NOTE_PREFIX = "todo:";     // notification id → "todo:<todoId>"
const GROUP_NOTE = "todos";      // the one notification for several reminders at once
// chrome.storage.session key: { windowId, rings: [{ id, at }] }, the open alert window and what
// rang in it. The worker writes it and the window reads it. It's gone after a browser restart,
// like the window itself.
const RINGING_KEY = "ringing";
// Alarms fire at-or-after their time; this is how early a fire may look relative to the due
// time we read from storage (clock granularity) before we treat the alarm as stale.
const EARLY_SLACK_MS = 5000;
// Rings that couldn't be saved (storage full), as "<todoId>@<due>". In storage they still look due,
// and without this every alarm would ring them again, over and over.
const rungUnsaved = new Set();
const ringKey = (t) => t.id + "@" + reminderDue(t);

// Play the reminder chime via an offscreen document. The worker has no DOM/Web Audio, so it
// hosts a tiny audio-only page (offscreen.js) and messages it to play. This gives a consistent
// sound on every OS — independent of whether the platform's notification itself makes one.
let creatingOffscreen = null; // promise lock so concurrent alarms don't double-create the doc
async function chime() {
  try {
    if (!chrome.offscreen) return; // older Chrome without the offscreen API: skip the sound
    const has = await chrome.offscreen.hasDocument();
    if (!has) {
      if (!creatingOffscreen) {
        creatingOffscreen = chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["AUDIO_PLAYBACK"],
          justification: "Play a short chime when a task reminder is due."
        });
      }
      try {
        await creatingOffscreen;
      } finally {
        // Reset even on failure, or one rejected createDocument would silence every later chime.
        creatingOffscreen = null;
      }
    }
    await chrome.runtime.sendMessage({ target: "offscreen", cmd: "chime" });
  } catch (e) {
    // Sound is best-effort — never let it break the reminder/notification path.
  }
}

async function loadRinging() {
  if (!chrome.storage.session) return null; // Chrome before 102: every ring gets its own window
  return (await chrome.storage.session.get(RINGING_KEY))[RINGING_KEY] || null;
}

async function saveRinging(ringing) {
  if (chrome.storage.session) await chrome.storage.session.set({ [RINGING_KEY]: ringing });
}

// Show due reminders in a small on-screen alert window. Unlike an OS notification (which can be
// a fleeting banner, or suppressed by OS settings), this is a real focused window the user has
// to act on. If one is still open they join it. Returns true if the window is there. Chained, so
// two rings close together can't open two windows.
let alertChain = Promise.resolve();
function openAlert(ids) {
  const run = () => showAlert(ids).catch(() => false);
  alertChain = alertChain.then(run);
  return alertChain;
}

async function showAlert(ids) {
  const rings = ids.map((id) => ({ id, at: Date.now() }));
  const open = await loadRinging();
  if (open && await focusWindow(open.windowId)) {
    await saveRinging({ windowId: open.windowId, rings: [...open.rings.filter((r) => !ids.includes(r.id)), ...rings] });
    return true;
  }
  // Some environments block window creation: this throws, and the notification still fires.
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL("alert.html?" + ids.map((id) => "id=" + encodeURIComponent(id)).join("&")),
    type: "popup",
    width: 400,
    height: alertHeight(ids.length),
    focused: true
  });
  await saveRinging({ windowId: win.id, rings });
  return true;
}

// False if the window is gone.
async function focusWindow(id) {
  try {
    const win = await chrome.windows.get(id);
    await chrome.windows.update(id, win.state === "minimized" ? { state: "normal", focused: true } : { focused: true });
    return true;
  } catch {
    return false;
  }
}

// Runs are chained, never concurrent: two overlapping runs could each read a different
// snapshot, and the older one could re-create an alarm the newer one just cleared.
let reconcileChain = Promise.resolve();
function reconcile() {
  reconcileChain = reconcileChain.then(reconcileNow, reconcileNow);
  return reconcileChain;
}

async function reconcileNow() {
  const state = await loadState();
  await updateBadge(state);
  await syncAlarms(state);
  await clearStaleNotifications(state);
}

// Worker-side read-modify-write of the stored state, serialized so two handlers (an alarm and
// a button click arriving together) can't each save a stale copy over the other's change.
let writeChain = Promise.resolve();
function mutate(fn) {
  const run = async () => {
    const state = await loadState();
    const result = fn(state);
    let saved = true;
    // Not thrown: a reminder must still ring when Chrome can't save (storage full).
    if (result !== false) await saveState(state).catch(() => { saved = false; });
    return { state, result, saved };
  };
  const p = writeChain.then(run, run);
  writeChain = p.catch(() => {});
  return p;
}

// A reminder notification uses requireInteraction, so it would otherwise linger after the
// task was completed or deleted in the popup/alert window — with buttons that act on nothing.
async function clearStaleNotifications(state) {
  try {
    const finished = (id) => { const t = state.todos.find((x) => x.id === id); return !t || t.done; };
    const open = await chrome.notifications.getAll();
    for (const nid of Object.keys(open || {})) {
      if (nid.startsWith(NOTE_PREFIX) && finished(nid.slice(NOTE_PREFIX.length))) await chrome.notifications.clear(nid);
      if (nid === GROUP_NOTE) {
        const ringing = await loadRinging();
        if (ringing && ringing.rings.every((r) => finished(r.id))) await chrome.notifications.clear(nid);
      }
    }
  } catch {}
}

const noteButtons = (state) => [
  { title: "Mark done" }, { title: "Snooze " + snoozeLabel(state.settings.snoozeMin) }
];

// The snooze length was changed: notifications still on screen must say what they will do.
async function relabelNotifications(state) {
  try {
    const open = await chrome.notifications.getAll();
    for (const nid of Object.keys(open || {})) {
      if (nid.startsWith(NOTE_PREFIX)) await chrome.notifications.update(nid, { buttons: noteButtons(state) });
    }
  } catch {}
}

async function updateBadge(state) {
  const left = activeCount(state);
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
    await chrome.action.setBadgeText({ text: left ? String(left) : "" });
  } catch {}
}

// Make the live set of alarms match the reminders we actually want pending: one per task
// that is not done, has a reminder, and hasn't fired yet. Stale alarms (task done/deleted,
// reminder cleared, or already notified) are removed.
async function syncAlarms(state) {
  const wanted = new Map();
  for (const t of state.todos) {
    const due = reminderDue(t);
    if (due && !rungUnsaved.has(ringKey(t))) wanted.set(REMIND_PREFIX + t.id, due);
  }

  const existing = await chrome.alarms.getAll();
  for (const a of existing) {
    if (a.name.startsWith(REMIND_PREFIX) && !wanted.has(a.name)) await chrome.alarms.clear(a.name);
  }
  for (const [name, when] of wanted) {
    const have = existing.find((a) => a.name === name);
    // (Re)create when missing or the time drifted (a reminder was edited). A `when` already in
    // the past fires almost immediately — that's how reminders that came due while the browser
    // was closed still get delivered on the next startup.
    if (!have || Math.abs(have.scheduledTime - when) > 1000) {
      await chrome.alarms.create(name, { when });
    }
  }
}

async function onAlarm(alarm) {
  if (!alarm.name.startsWith(REMIND_PREFIX)) return;
  const now = Date.now();
  let fired = [];
  let keys = [];
  const { state, result, saved } = await mutate((s) => {
    // Everything that is due, not only this alarm's task: after a weekend Chrome delivers one
    // alarm per missed reminder, and the first one rings for all of them. The others then find
    // nothing due. A stale alarm (reminder cleared, or moved later, before reconcile caught up)
    // finds nothing either; the current time is (re)scheduled by reconcile.
    const due = s.todos.filter((t) => { const at = reminderDue(t); return at && at <= now + EARLY_SLACK_MS && !rungUnsaved.has(ringKey(t)); });
    if (!due.length) return false;
    due.sort((a, b) => reminderDue(a) - reminderDue(b));
    keys = due.map(ringKey);
    for (const t of due) fireReminder(t, now); // mark fired / advance first so a worker restart can't double-notify
    fired = due.map((t) => ({ ...t }));
    return true;
  });                          // the save also triggers reconcile() via storage.onChanged
  if (!result) { reconcile(); return; }
  if (!saved) keys.forEach((k) => rungUnsaved.add(k));

  chime();                     // best-effort sound, regardless of the OS notification
  const shown = openAlert(fired.map((t) => t.id)); // prominent on-screen alert window

  // One notification for several, unless there is no window to answer them in.
  if (fired.length > 1 && await shown) await notifyGroup(fired);
  else for (const t of fired) await notifyTask(t, state);
}

async function notifyGroup(todos) {
  try {
    await chrome.notifications.clear(GROUP_NOTE);
    // No buttons and no requireInteraction: each task is answered in the window, which stays.
    await chrome.notifications.create(GROUP_NOTE, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: `${todos.length} reminders`,
      message: todos.map((t) => t.text).join(", "),
      priority: 2
    });
  } catch {}
}

async function notifyTask(todo, state) {
  const id = todo.id;
  const list = state.lists.find((l) => l.id === todo.listId);
  const where = list ? "Reminder · " + list.name : "Reminder";
  try {
    // Same id as a previous firing of this task: clear first so a repeating reminder re-alerts.
    await chrome.notifications.clear(NOTE_PREFIX + id);
    await chrome.notifications.create(NOTE_PREFIX + id, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: todo.text,
      message: todo.repeat === "none" ? where : where + " · repeats " + repeatText(todo),
      priority: 2,
      requireInteraction: true,
      buttons: noteButtons(state)
    });
  } catch {}
}

async function onButtonClicked(nid, btn) {
  if (!nid.startsWith(NOTE_PREFIX)) return;
  const id = nid.slice(NOTE_PREFIX.length);
  const { saved } = await mutate((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (!t) return false;
    if (btn === 0) setDone(t, true, Date.now());
    else if (btn === 1) snoozeTodo(t, Date.now(), s.settings.snoozeMin); // reschedule via reconcile
    else return false;
    return true;
  });
  if (!saved) return; // leave it up, or the click would look like it worked
  try { await chrome.notifications.clear(nid); } catch {}
}

chrome.alarms.onAlarm.addListener(onAlarm);
chrome.notifications.onButtonClicked.addListener(onButtonClicked);

chrome.notifications.onClicked.addListener(async (nid) => {
  if (nid.startsWith(NOTE_PREFIX)) chrome.notifications.clear(nid);
  if (nid !== GROUP_NOTE) return;
  chrome.notifications.clear(nid);
  const ringing = await loadRinging();
  if (ringing) focusWindow(ringing.windowId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORE_KEY]) return;
  reconcile();
  const state = normalize(changes[STORE_KEY].newValue);
  if (state.settings.snoozeMin !== normalize(changes[STORE_KEY].oldValue).settings.snoozeMin) relabelNotifications(state);
});

chrome.runtime.onInstalled.addListener(reconcile);
chrome.runtime.onStartup.addListener(reconcile);
reconcile(); // also runs whenever the worker spins back up
