# CLAUDE.md

Guidance for working in this repo.

**Meowdo** is a Manifest V3 Chrome extension: a private to-do list in the toolbar. Add tasks,
organize them into lists, see how many are left on the badge, and get optional reminders. See
`README.md` for the user-facing overview and `GUIDELINES.md` for development conventions.

## Quick facts

- **No build step, no framework, no `npm install`.** Plain ES2020+ JavaScript with HTML/CSS.
  Editing a source file *is* the change — just reload the unpacked extension at
  `chrome://extensions`. There is no transpile/bundle stage.
- **No runtime network access of any kind.** Tasks live in `chrome.storage.local` on the
  device; nothing is fetched or sent. This is a hard invariant — see
  [Invariants](#invariants--do-not-break).
- `node` is dev tooling only: `build.sh` reads `name`/`version` with it, and it runs the tests.
  The icon PNGs are rendered with headless Chrome + `sips`. None of this is a runtime dependency.
- **Tests:** `node --test test/*.test.js` (Node's built-in runner, no `npm install`) runs the
  real `store.js` / `background.js` against an in-memory `chrome.*` stub (`test/chrome-stub.js`).
  `node test/e2e-popup.mjs` loads the unpacked extension in headless Chrome (throwaway profile,
  loaded via CDP `Extensions.loadUnpacked`, because branded Chrome ignores `--load-extension`),
  drives `popup.html`, and fails on any console error. Still do the manual checks in `GUIDELINES.md`.
- Current version: `manifest.json` → `version` (currently `1.2.0`).

## Commands

| Task | Command | Output |
| --- | --- | --- |
| Package the Web Store zip | `./build.sh` | `dist/meowdo-v<version>.zip` |
| Unit tests | `node --test test/*.test.js` | TAP summary |
| Popup smoke test (headless Chrome) | `node test/e2e-popup.mjs [shot.png]` | pass/fail (+ screenshot) |
| Regenerate icons | `icons/render_icons.sh [icon-1024.png]` (see the `regenerate-icons` skill) | `icons/icon{16,32,48,128}.png` |
| Store screenshots / tiles | `promo/shoot.sh` | `dist/promo/*.png` |

## Architecture / file map

| File | Role | Key symbols |
| --- | --- | --- |
| `manifest.json` | MV3 manifest: name, the four permissions (`storage`, `alarms`, `notifications`, `offscreen`), `action` popup, `background` service worker. | — |
| `store.js` | **Shared model + storage + reminder rules.** DOM-free; loaded by the popup, the alert window (`<script>`) and the worker (`importScripts`). One storage key; every read is normalized. The pure reminder helpers decide when a task fires and what firing/snoozing/completing does. | `STORE_KEY`, `normalize`, `loadState`, `saveState`, `uid`, `activeCount`, `REPEATS`, `SNOOZE_OPTIONS`, `repeatStep`, `repeatText`, `reminderDue`, `shownTime`, `isOverdue`, `clearable`, `fireReminder`, `snoozeTodo`, `setDone`, `nextOccurrence`, `nextAfterDone`, `alignToRepeat` |
| `popup.html/.css/.js` | **The surface.** Add/edit/complete/delete tasks, list switcher, filters, inline reminder editor (preset dropdown + Custom date/time). Mutates `state` and saves; never touches alarms/notifications. | `render`, `commit`, `showBar`, `removeTodos`, `restoreTodos`, `deleteCurrentList`, `moveTodo`, `renderTodo`, `renderRemindEditor`, `REMIND_PRESETS`, `renderToolbar` |
| `background.js` | **Service worker.** Reconciles side effects from storage: the toolbar **badge**, a `chrome.alarms` entry per pending reminder → `chrome.notifications` + a chime + an alert window, and clearing notifications of tasks that were completed elsewhere. Reconciles and its own writes are each serialized. | `reconcile`, `mutate`, `updateBadge`, `syncAlarms`, `clearStaleNotifications`, `onAlarm`, `chime`, `openAlert`, `onButtonClicked` |
| `offscreen.html/.js` | **Audio-only offscreen document.** Synthesizes the reminder chime with the Web Audio API (no file shipped). The worker can't play sound itself, so it creates this and messages it. | `playChime` |
| `alert.html/.css/.js` | **On-screen reminder alert.** A small focused popup window (`chrome.windows.create`, type `popup`) the worker opens when a reminder is due; Mark done / Snooze for a chosen length / Dismiss. Shows every reminder that rang together, one row each, and later ones join. Loads `store.js`. | `sync`, `addRow`, `update`, `quietDown`, `init` |
| `icons/icon.svg`, `icon16.svg`, `render_icons.sh` | Vector icon source (cat-eared checkbox + amber bell) and its simplified 16px variant; the script renders the four PNGs (see `regenerate-icons`). | — |
| `test/` | `chrome-stub.js` (in-memory `chrome.*` + vm loader), `*.test.js` (unit/regression), `e2e-popup.mjs` (headless Chrome). Dev-only, not shipped. | `makeChrome`, `loadScripts`, `settle` |
| `backup.html/.css/.js` | **Backup page**, opened in a tab from the popup footer (a file picker can close the popup). Exports lists + tasks as JSON; import only adds what is missing and disarms reminders that already passed. | `makeBackup`, `parseBackup`, `mergeBackup` |
| `about.html/.css/.js` | **About page**, opened in a tab from the popup footer: icon, tagline, version (from the manifest), Buy me a coffee, releases page, portfolio. Static links only. | — |
| `build.sh` | Packages a whitelisted Web Store zip (manifest at root). | — |

## The data flow (the most important behavior)

There is exactly **one source of truth**: the object under `chrome.storage.local["tally"]`,
shaped `{ lists: [{id,name}], todos: [{id,text,done,listId,createdAt,completedAt,remindAt,
notified,repeat,repeatEvery,repeatUnit,repeatDay,snoozeUntil,fromDone,waiting,prevRemindAt}], settings: {activeListId, filter, snoozeMin} }`. `repeat` is one of
`REPEATS` (`"none"`, `"daily"`, `"weekdays"`, `"weekly"`, `"monthly"`, `"custom"` = every `repeatEvery` `repeatUnit`s); `repeatDay` is the day
of the month a monthly one aims for (the 31st becomes the last day of a short month); `snoozeUntil` is a one-time snooze of
a *repeating* reminder (one-offs just move `remindAt`). `fromDone` makes a repeat count from the day the
task is finished: it rings once, sets `waiting` and stays overdue; `setDone()` then moves `remindAt` to
the next date and keeps the old one in `prevRemindAt`, for un-ticking. `normalize()` in `store.js` coerces whatever
is read into this shape, so the rest of the code never guards against partial/legacy data.

Two small keys sit beside it and hold no tasks: `chrome.storage.local["draft"]` (the half-typed new
task; popup only, not in backups) and `chrome.storage.session["ringing"]` (`{ windowId, rings: [{id,
at}] }`, what rang in the open alert window; written by the worker, read by that window).

1. **Popup writes data only.** Every change goes through `commit(mut)` → mutate `state` →
   `saveState`. The popup has no knowledge of alarms or the badge.
2. **The worker reacts to storage.** `chrome.storage.onChanged` → `reconcile()` →
   `updateBadge()` (count of `!done`) + `syncAlarms()` (one alarm named `remind:<id>` per task
   whose `reminderDue(t)` is non-null, at that time; stale alarms cleared). Runs are chained, so
   an older snapshot can never re-create an alarm that a newer one cleared.
3. **A reminder fires** → `onAlarm` re-reads the tasks and fires **everything that is due**, so missed
   reminders ring together and their other alarms find nothing left. It **ignores a stale alarm**
   (reminder cleared or moved later). `fireReminder()` marks a one-off `notified`, or
   advances a repeating one to `nextOccurrence()` and reopens the task, so a worker restart can't
   double-fire. It saves, then raises **three cues**: a **chime** (offscreen document), an
   on-screen **alert window** (`openAlert` → `chrome.windows.create`), and a **notification**
   with **Mark done** / **Snooze** (for `settings.snoozeMin`) buttons. The notification buttons and the alert
   window's buttons both just mutate storage (done / snooze), which re-reconciles. Several at once
   get one window and one notification without buttons; if an alert window is still open, new ones
   join it. Chime and
   alert are best-effort and fire-and-forget — they never block or break the notification path.
4. **The popup stays live.** It also listens to `storage.onChanged` to re-render if a
   notification action changed data while it's open — but it ignores the echo of its **own**
   write (compares against `lastWritten`) and skips re-render mid inline-edit.

**Why alarms, not setTimeout:** the service worker is not always alive. `chrome.alarms`
persists, wakes the worker, and fires a past-due `when` promptly — so a reminder that came due
while Chrome was closed is delivered on the next startup (`onStartup` → `reconcile`).

## Invariants — do not break

1. **Nothing leaves the device.** No `fetch`/`XMLHttpRequest`/`WebSocket`/`sendBeacon`, no
   analytics, no remote code or CDN assets. Tasks live only in `chrome.storage.local`.
2. **The worker is the only side-effect producer.** Badge and alarms/notifications are derived
   from storage in `reconcile()`. The popup must not create alarms or set the badge itself, or
   the two will drift.
3. **Every read goes through `normalize()`.** Don't consume raw `storage.get` results — shape
   guarantees (valid `listId`, boolean `done`, numeric-or-null `remindAt`) come from there.
4. **`notified` gates re-notification.** A fired one-off reminder sets `notified = true`, and
   changing the time resets it to `false`. A repeating reminder instead advances `remindAt` past
   now, or sets `waiting` if it counts from the finish. Never `notified` on a repeating one: 1.2.0,
   reading a newer backup, would not ring it again. `reminderDue()` is the single rule for what gets an alarm: never `notified`, and never
   `done` unless it repeats. Don't re-derive it elsewhere.
5. **Permissions are minimal** (`storage`, `alarms`, `notifications`, `offscreen`). Each is
   justified in the Web Store listing; adding one means new review — don't add casually. The
   `offscreen` document is **audio playback only** (the synthesized chime) — it makes no network
   calls and loads no remote code, so invariant #1 still holds.

If a change would touch any of these, call it out explicitly rather than landing it silently.

## Docs & skills

- **`docs/PRIVACY.md`** — the privacy policy (canonical source; publish as a gist for the Web
  Store listing). **`docs/store-listing.md`** — paste-ready Chrome Web Store listing copy.
  **`docs/releases/v<version>.md`** — per-release notes + submission checklist.
- **`LICENSE`** — proprietary; published for viewing/portfolio only.
- Project skills live in `.claude/skills/` (each is a `SKILL.md`):
  - **`package-extension`** — run `build.sh` to produce the Web Store zip.
  - **`regenerate-icons`**: rebuild the icon PNGs from `icons/icon.svg` (LogoLoom
    `optimize_svg` → `export_brand_kit` → `icons/render_icons.sh`).
  - **`cut-release`** — bump version → write `docs/releases/v<version>.md` → build → tag →
    publish a GitHub release.

## Conventions

See `GUIDELINES.md`. In short: 2-space indent, double-quoted strings, semicolons, small
`async/await` functions, vanilla DOM, `chrome.*` callback APIs wrapped in promises, user text
set via `textContent` (never `innerHTML`), and match the surrounding comment density (explain
*why*). No new runtime dependencies.

## Gotchas / context

- **Shared globals.** `store.js` defines top-level `const`/`function`s that both the popup's
  `<script>` and the worker's `importScripts` see by name (classic scripts share one global
  lexical scope). It must stay DOM-free — no `window`/`document`.
- **`datetime-local` is local time.** `toLocalInput()` formats a timestamp for the input;
  `new Date(value).getTime()` parses it back. `min` is set to "now" so past times can't be
  picked in the UI (overdue reminders still fire via alarm). The reminder editor is a **preset
  dropdown** (`REMIND_PRESETS`) plus a `Custom…` option that reveals the date/time input;
  `resolvedTs()` computes the chosen time (a weekdays repeat pushes a weekend pick to Monday via
  `alignToRepeat`) and a live "→ time" hint shows what it resolves to. A **Repeat** select sits
  under it.
- **Shared-scope name clashes.** Because `store.js` shares one global lexical scope with
  `popup.js`/`alert.js`/`background.js`, re-declaring one of its `const`s (e.g. `REPEATS`) in
  another script is a load-time `SyntaxError`. Use the shared one.
- **Focus survives re-render.** Interactive controls carry a stable `data-focus` key; `render()`
  refocuses the matching control after rebuilding, so keyboard users don't lose their place. Give
  new controls a key.
- **The chime needs an offscreen document.** A service worker has no DOM/Web Audio, so `chime()`
  creates `offscreen.html` (reason `AUDIO_PLAYBACK`) and messages it to play. A promise lock
  (`creatingOffscreen`) stops concurrent alarms double-creating it; the message is sent only
  after `createDocument` resolves, so the listener is ready. Guard with `if (!chrome.offscreen)`
  for older Chrome.
- **Notification sound is OS-dependent; the chime isn't.** `chrome.notifications` shows a banner
  on Windows/Linux/macOS, but the *sound* varies (Windows plays one automatically, macOS depends
  on the per-app setting, Linux is often silent). The synthesized chime plays the same on all
  three, so it's the reliable audible cue.
- **Renders wait for the mouse button.** Leaving a text field saves and re-renders; doing that between
  press and release would lose the click, so `render()` waits while `pressed` is set.
- **Saving can fail.** `saveState`/`loadState` reject on Chrome's error. `commit` then shows what is
  really stored and says so; the worker rings anyway and remembers it in `rungUnsaved`.
- **The alert window never focuses a button**, and ignores keys for its first second: it opens over
  whatever the user is typing in.
- **Colours are variables** in each stylesheet's `:root`, with a dark set under
  `prefers-color-scheme`. `--blue` is a fill under white text, `--link` is blue text. All text keeps
  4.5:1 in both, also under the mouse; `test/e2e-popup.mjs` measures it.
- **Full re-render every change.** The popup re-renders the whole list on each mutation (it's a
  few dozen nodes). Inline editors (`editId`/`remindId`) and the list name input refocus via
  `requestAnimationFrame` after render.
- **No `Date.now()`/`Math.random()` worries here** — this is browser extension code, not a
  workflow script; those APIs are available and used (`uid`, timestamps).
