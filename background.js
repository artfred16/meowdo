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
// Alarms fire at-or-after their time; this is how early a fire may look relative to the due
// time we read from storage (clock granularity) before we treat the alarm as stale.
const EARLY_SLACK_MS = 5000;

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

// Pop a small on-screen alert window for a due reminder. Unlike an OS notification (which can be
// a fleeting banner, or suppressed by OS settings), this is a real focused window the user has
// to act on. Returns true if a window opened.
async function openAlert(id) {
  try {
    await chrome.windows.create({
      url: chrome.runtime.getURL("alert.html?id=" + encodeURIComponent(id)),
      type: "popup",
      width: 400,
      height: 232,
      focused: true
    });
    return true;
  } catch (e) {
    return false; // some environments block window creation — the notification still fires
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
    if (result !== false) await saveState(state);
    return { state, result };
  };
  const p = writeChain.then(run, run);
  writeChain = p.catch(() => {});
  return p;
}

// A reminder notification uses requireInteraction, so it would otherwise linger after the
// task was completed or deleted in the popup/alert window — with buttons that act on nothing.
async function clearStaleNotifications(state) {
  try {
    const open = await chrome.notifications.getAll();
    for (const nid of Object.keys(open || {})) {
      if (!nid.startsWith(NOTE_PREFIX)) continue;
      const t = state.todos.find((x) => x.id === nid.slice(NOTE_PREFIX.length));
      if (!t || t.done) await chrome.notifications.clear(nid);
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
    if (due) wanted.set(REMIND_PREFIX + t.id, due);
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
  const id = alarm.name.slice(REMIND_PREFIX.length);
  const now = Date.now();
  let todo = null;
  const { state, result } = await mutate((s) => {
    const t = s.todos.find((x) => x.id === id);
    const due = t ? reminderDue(t) : null;
    // A stale alarm (reminder cleared, or moved later, before reconcile caught up) must not
    // fire the old time — the current one is (re)scheduled by reconcile.
    if (!due || due > now + EARLY_SLACK_MS) return false;
    fireReminder(t, now);      // mark fired / advance first so a worker restart can't double-notify
    todo = { ...t };
    return true;
  });                          // the save also triggers reconcile() via storage.onChanged
  if (!result) { reconcile(); return; }

  chime();                     // best-effort sound, regardless of the OS notification
  openAlert(id);               // prominent on-screen alert window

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
  await mutate((s) => {
    const t = s.todos.find((x) => x.id === id);
    if (!t) return false;
    if (btn === 0) setDone(t, true, Date.now());
    else if (btn === 1) snoozeTodo(t, Date.now(), s.settings.snoozeMin); // reschedule via reconcile
    else return false;
    return true;
  });
  try { await chrome.notifications.clear(nid); } catch {}
}

chrome.alarms.onAlarm.addListener(onAlarm);
chrome.notifications.onButtonClicked.addListener(onButtonClicked);

chrome.notifications.onClicked.addListener((nid) => {
  if (nid.startsWith(NOTE_PREFIX)) chrome.notifications.clear(nid);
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
