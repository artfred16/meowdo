# Development Guidelines

Conventions and workflows for working on **Meowdo**. For the architecture map and load-bearing
invariants, see `CLAUDE.md`; for the user-facing overview, `README.md`.

## Ground rules

- **No build step, no framework, no package manager.** Plain ES2020+ JavaScript with HTML/CSS,
  loaded as an unpacked MV3 extension. Don't introduce a bundler, TypeScript, or `node_modules`.
  Editing a file *is* the change.
- **No runtime dependencies.** No CDN, npm dep, or remote resource. (`node` / `python3` are dev
  tooling only — never required at runtime.)
- **Preserve the privacy invariant.** Nothing leaves the device: no network calls, analytics, or
  remote code. Tasks live only in `chrome.storage.local`. A change that breaks this must be
  flagged, not landed quietly.
- **Keep permissions minimal.** The current set is `storage`, `alarms`, `notifications`,
  `offscreen`, each justified in the Web Store listing. Adding one triggers stricter review — get
  explicit sign-off first. (`offscreen` exists only to play the reminder chime — audio, no network.)

## Code style

- **2-space indentation**, semicolons, double-quoted strings — match the existing files.
- Prefer **small `async/await` functions**; wrap `chrome.*` callback APIs in promises
  (`loadState`/`saveState` already do).
- Vanilla DOM only (`document.querySelector`, `createElement`, `addEventListener`) — no jQuery;
  the tiny `$` alias is enough.
- **User text goes through `textContent`, never `innerHTML`.** `innerHTML` is reserved for the
  static SVG glyphs in `SVG` (no user data). This is the one XSS-shaped footgun here.
- **Match the surrounding comment density.** Comments explain *why* (the echo guard, why alarms
  instead of `setTimeout`, the `notified` gate), not *what*.
- Guard `chrome.*` calls that can reject (notifications, badge) with try/catch, as the worker does.
- Keep the split clean: `popup.js` and `alert.js` mutate data (tasks); `background.js` owns the
  side effects (badge + alarms + notification + chime + alert window); `store.js` owns the shape.
  Don't set the badge or create an alarm from a UI surface — change storage and let the worker
  reconcile.

## Data & lifecycle

- All state is one object under `chrome.storage.local["tally"]` (`STORE_KEY`). Read it with
  `loadState()` (which runs `normalize()`); write the whole object with `saveState()`.
- In the popup, **never mutate-and-save by hand** — go through `commit(mut)` so the write is
  recorded in `selfWrites` (the echo guard, so the popup ignores its own storage change) and a
  re-render follows.
- In the worker, **never derive side effects ad hoc** — change storage and let `reconcile()`
  rebuild the badge and alarms. One code path keeps them from drifting.
- A task's reminder is `{ remindAt: <epoch ms> | null, notified: bool }`. Setting/clearing a
  reminder resets `notified` to `false`. `reminderDue(t)` says when the worker's alarm should ring,
  or null; repeating tasks have their own rules there.

## Adding a feature

- **A new per-task field** → add it to the object built in `addTodo` *and* to `normalize()` in
  `store.js` (with a default), so old stored tasks stay valid. Render it in `renderTodo`. Add a
  `normalize` case to `test/store.test.js`.
- **Reminder behavior** → change the pure helpers in `store.js` (`reminderDue`, `fireReminder`,
  `snoozeTodo`, `setDone`, `nextOccurrence`) rather than the call sites, and cover the change in
  `test/store.test.js` / `test/background.test.js`.
- **A new task action** → add a `row-btn` in `renderTodo`, a mutation that goes through
  `commit`, and (if it affects reminders/the count) nothing else — the worker reconciles.
- **A new reminder preset** → add a `[key, label, fn]` entry to the `REMIND_PRESETS` array; `fn`
  returns an epoch-ms timestamp (evaluated at Save time). The `Custom…` entry (`fn === null`)
  must stay last.
- **A new list operation** → follow `saveListName` / `deleteCurrentList`: mutate `s.lists` /
  `s.todos` / `s.settings.activeListId` together so no task is orphaned to a missing list
  (`normalize()` will re-home any that are, but don't rely on it as the primary path).

## Automated tests

```bash
node --test test/*.test.js     # unit + regression: store.js rules and the service worker
node test/e2e-popup.mjs        # headless Chrome: loads the extension, drives popup.html
for f in *.js test/*.js; do node --check "$f"; done
```

No dependencies. The unit tests run the real source files in a `vm` context with an in-memory
`chrome.*` stub (`test/chrome-stub.js`). Add a regression test with every bug fix.

## Manual test checklist

The automated tests don't cover real notifications, the chime or the alert window. After a
change, also load the unpacked extension
(`chrome://extensions` → Developer mode → Load unpacked → this folder) and verify:

1. **Add / complete / delete** — type a task + Enter (badge count goes up); click the circle to
   complete (drops to the bottom, struck through; badge down); the trash icon removes it.
2. **Edit in place** — click a task's text, change it, Enter to save / Esc to cancel; clearing
   the text deletes the task. Undo brings back a deleted, emptied, cleared or moved task.
3. **Filters** — All / Active / Overdue / Done show the right subset with correct counts; the empty state
   message matches the active filter.
4. **Lists** — ＋ adds a list (and selects it); the dropdown switches scope; **All lists** shows
   every task; ⋯ → Rename works; ⋯ → Delete asks once, then removes the list and its tasks, and
   Undo brings them back; the badge counts across all lists.
5. **Reminders** — bell → the preset dropdown (**In 30 minutes** / **1 hour** / **2 hours** /
   **This evening** / **Tomorrow**) updates the live "→ time" hint; **Custom…** reveals the
   date/time picker. Save; the chip shows the time (red when overdue); editing/clearing works.
   Pick **Custom…** ~1 min out and confirm all three cues fire: the **notification** (with **Mark
   done** / **Snooze**), the on-screen **alert window**, and the **chime**. Check that the
   buttons on *both* the notification and the alert window do what they say (badge/chip update
   after). Snooze should re-open the alert after the chosen
   time, and the next notification button should show that same length. Set **Repeat → Every day** on a Custom
   time ~1 min out: after it fires, the chip shows tomorrow's time with ↻, and checking the task
   off doesn't stop it from coming back. With **Count from the day I finish it** it stays overdue
   until you check it off, and the chip then shows the next date counted from today. Set two for the same minute, or quit Chrome until both
   have passed: they show in **one** window with one chime. Keep typing in another app while the
   window opens: nothing may be marked done.
6. **Persistence** — reopen the popup and reload the extension; tasks, lists, and reminders
   survive. A reminder set for a past minute (e.g. via DevTools) fires on the next worker start.
7. **Privacy** — with DevTools open on the popup and the service worker, confirm **no network
   requests** are made.
8. **Backup**: footer → Backup → export, delete a task, import the file: only that task comes back.
9. **Dark mode**: switch the system to dark; popup, alert window, About and Backup follow.
10. **Keyboard**: Tab through the popup; every control shows a focus ring, Enter on a task opens
   the editor, Esc closes editors and the ⋯ menu, and focus stays put after you complete a task.

## Tooling

- **Icons**: edit the vector source `icons/icon.svg` (and `icons/icon16.svg`), then follow the
  `regenerate-icons` skill (LogoLoom → `icons/render_icons.sh`).
- **Store screenshots**: `promo/shoot.sh` runs the real extension with sample tasks
  (`promo/capture.mjs`), frames the pictures with `promo/*.html` and writes to `dist/promo/`.
  Only the marquee tile still mocks the popup.
- **Packaging** — `build.sh` produces the whitelisted Web Store zip.

## Releasing

Use the `cut-release` skill: bump `version` in `manifest.json` → write `docs/releases/v<version>.md`
→ `./build.sh` → commit → tag `v<version>` → `gh release create` with the zip. Push and release
are outward-facing — confirm before those steps. The Web Store listing copy and privacy policy
live in `docs/store-listing.md` and `docs/PRIVACY.md`.

## Commit conventions

- Short imperative subject (`Fix …`, `Add …`, `Release v1.0.1`), with a body explaining the
  *why* when non-obvious.
- End commit messages with the required `Co-Authored-By` trailer.
- Commit/push only when asked.
