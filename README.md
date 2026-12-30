<img src="icons/icon128.png" width="96" height="96" alt="Meowdo icon">

# Meowdo

**Your to-dos, one click away.**

A to-do list that lives in your browser toolbar. Sort tasks into lists, see how many are left on the badge, and get reminders that can repeat. No account and no tracking: your tasks stay on your device.

**[Add to Chrome](https://chromewebstore.google.com/detail/meowdo/bhoaeifoimadipicbhhlicognnfiecmh)** (also for Edge and Brave) · [Download page and install guide](https://artfred16.github.io/releases/meowdo/) · [Buy me a coffee](https://buymeacoffee.com/artfred16)

<img src="https://artfred16.github.io/releases/assets/img/meowdo/01-overview.jpg" width="100%" alt="Meowdo popup with five tasks, two of them done">

<p>
  <img src="https://artfred16.github.io/releases/assets/img/meowdo/02-reminders.jpg" width="32%" alt="Setting a reminder for in 30 minutes">
  <img src="https://artfred16.github.io/releases/assets/img/meowdo/03-organize.jpg" width="32%" alt="A Work list filtered to done tasks">
  <img src="https://artfred16.github.io/releases/assets/img/meowdo/04-repeat.jpg" width="32%" alt="Choosing every week in the Repeat menu">
</p>

## Features

- **Quick capture** — type a task and hit Enter. The toolbar badge always shows how many tasks
  are still left, across all your lists.
- **Lists** — group tasks into as many lists as you like (Work, Home, Shopping…). Switch with
  the dropdown, or view **All lists** at once. Rename or delete from the ⋯ menu.
  To **move a task**, click it and pick another list. **All lists** shows which list each task is in.
- **Check it off** — one click to complete; completed tasks drop to the bottom, struck through.
  **Filter** by All / Active / Overdue / Done, and **clear completed** when you're done. A repeating
  task you ticked for now is kept, because it comes back. **Overdue** shows open tasks whose
  reminder time has passed; a repeating task moves on to its next date, so it isn't overdue.
- **Undo**: after deleting a task or a whole list, clearing completed ones or moving a task, for a
  few seconds.
- **Edit in place** — click any task to rename it; clearing the text deletes it. No popups.
- **Optional reminders** — give any task a time and Meowdo notifies you when it's due, even if
  the browser was closed at that moment. Pick from the dropdown (**In 30 minutes**, **1 hour**,
  **2 hours**, **This evening**, **Tomorrow**) or choose **Custom…** for an exact date/time — a
  live hint shows when it'll fire. When it's due you get **three cues**: a system notification
  (with **Mark done** / **Snooze**), a prominent **on-screen alert window**, and a
  built-in **chime** that sounds the same on Windows, Linux, and macOS.
- **Repeating reminders**: set any reminder to repeat **every day**, on **weekdays**, **every
  week**, **every month**, or every few days, weeks or months. Each time it fires, the next one is scheduled at the same local time (DST-safe), and a
  task you already checked off comes back to your list. The reminder chip shows a ↻. Snoozing a
  repeating reminder only delays that one occurrence; the schedule doesn't drift.
- **Repeat after you finish**: tick **Count from the day I finish it** and the next reminder comes, for
  example, 3 days after you check the task off, whether that was early or late. Until then it rings
  once and stays overdue. Un-ticking the task puts the old date back.
- **Missed several?** Reminders that came due while Chrome was closed show together in one window,
  with one chime. Each can be done, snoozed or dismissed.
- **Choose how long to snooze**: 5 minutes to 1 day, in the alert window. Meowdo offers the last
  one you used next time, on the notification too.
- **Backup**: save your lists and tasks to a file and import it later or on another computer.
  Importing only adds what is missing. Removing the extension deletes its tasks, so export first.
- **Keyboard-friendly**: every control is reachable with Tab and has a visible focus ring.
  Press Enter on a task to edit it, and Esc closes editors and the list menu.
- **Dark mode** that follows your system. Text is easy to read in both light and dark.
- **Private by design** — no network calls, no analytics, no remote code. Tasks live in
  `chrome.storage.local` on this device only.

## How it works

| Piece | Role |
| --- | --- |
| `popup.html/.css/.js` | **The surface.** Add / edit / complete / delete tasks, switch lists, filter, and set reminders. Writes plain data to storage. |
| `store.js` | **Shared data model + storage.** One `chrome.storage.local` key; loaded by both the popup and the worker so they agree on the shape. |
| `background.js` | **Service worker.** Watches storage and produces the side effects: the toolbar **badge** (count of what's left) and reminder **alarms → notification + chime**. |
| `offscreen.html/.js` | **Audio-only document** that synthesizes the reminder chime with the Web Audio API (no file shipped). The worker can't play sound itself, so it spins this up. |
| `alert.html/.css/.js` | The **on-screen reminder alert** — a small focused popup window the worker opens when a reminder is due (Mark done / Snooze for a chosen time / Dismiss). |
| `backup.html/.css/.js` | The **Backup page**: export lists and tasks to a JSON file, and import one. |
| `icons/` | The cat-eared checkbox icon: vector source `icon.svg` (+ a simplified `icon16.svg`), rendered to PNGs via LogoLoom + `render_icons.sh`. |

The popup never touches alarms or notifications directly — it just saves tasks. The service
worker reconciles a `chrome.alarms` entry for every task that has a pending reminder and, when
one comes due, plays a chime, opens the alert window, and fires a `chrome.notifications` toast.
Because alarms persist and wake the worker, a reminder that falls due while Chrome is closed is
delivered the next time it starts.

## Install (unpacked)

Only needed to run the source. To just use Meowdo, [add it from the Chrome Web Store](https://chromewebstore.google.com/detail/meowdo/bhoaeifoimadipicbhhlicognnfiecmh).

1. Open `chrome://extensions`.
2. Toggle **Developer mode** (top-right) on.
3. Click **Load unpacked** and select this project folder.
4. Pin the **Meowdo** icon — the badge shows how many tasks are left.

## Usage

1. Click the toolbar icon.
2. Type a task and press **Enter** (it lands in the current list).
3. Click the **circle** to complete it, the **text** to edit it, or the **bell** to set a
   reminder (pick a preset or an exact time, optionally a **repeat**, then **Save**).
4. Use the **list dropdown** to organize tasks into lists; **＋** adds a list, **⋯** renames or
   deletes one.
5. Filter with **All / Active / Overdue / Done**, and **Clear completed** to tidy up.

## Notes & limitations

- **Reminders need notifications.** If you've blocked Chrome notifications at the OS level, the
  banner won't appear — the badge, in-popup chip, the **on-screen alert window**, and the
  built-in chime still work. The
  notification *sound* is the OS's job (Windows plays one automatically, macOS depends on the
  per-app "Play sound for notifications" setting, Linux is often silent), which is exactly why
  Meowdo plays its own chime too. On macOS, enable notifications under **System Settings →
  Notifications → Google Chrome**.
- **One device.** Tasks are stored in `chrome.storage.local`, so they don't sync across
  machines (this is deliberate — nothing leaves the device).
- Reminder times are in your computer's local timezone.

## Development

No build step, no framework — Meowdo is plain MV3 + vanilla JavaScript, loaded unpacked. See
**[GUIDELINES.md](GUIDELINES.md)** for code style and the manual test checklist, and
**[CLAUDE.md](CLAUDE.md)** for the architecture map and project invariants (chiefly: nothing
leaves the device).

Common tasks — each is also a Claude Code skill under `.claude/skills/`:

| Task | Command | Output |
| --- | --- | --- |
| Package the Web Store zip | `./build.sh` | `dist/meowdo-v<version>.zip` |
| Run the unit tests (no dependencies) | `node --test test/*.test.js` | pass/fail |
| Run the headless-Chrome popup smoke test | `node test/e2e-popup.mjs` | pass/fail |
| Regenerate the icon PNGs from `icons/icon.svg` | `icons/render_icons.sh [icon-1024.png]` | `icons/icon*.png` |

To cut a release (the `cut-release` skill): bump `version` in `manifest.json`, write
`docs/releases/v<version>.md`, run `./build.sh`, tag `v<version>`, and `gh release create` with
the zip. Web Store submission copy lives in [docs/store-listing.md](docs/store-listing.md).

## Tech

Manifest V3 · `chrome.storage.local` · `chrome.alarms` · `chrome.notifications` ·
`chrome.offscreen` + Web Audio (chime) · `chrome.windows` (alert) · `chrome.action` badge ·
vanilla DOM. No dependencies.

## License

**Proprietary — © 2026 Artfred Dela Cruz. All rights reserved.** This source is published for
viewing and portfolio purposes only; no permission is granted to use, copy, modify, or
distribute it without prior written consent. See [LICENSE](LICENSE).

Privacy policy: [docs/PRIVACY.md](docs/PRIVACY.md) · Web Store listing copy:
[docs/store-listing.md](docs/store-listing.md).

## Author

Made by artfred16. Download page: [artfred16.github.io/releases/meowdo](https://artfred16.github.io/releases/meowdo/).

## Support

The app is free, with no ads and no tracking. If it saves you time, you can
[☕ buy me a coffee](https://buymeacoffee.com/artfred16). Thank you!
