# Meowdo — Chrome Web Store listing copy (paste-ready)

Everything you need to *type* into the Developer Dashboard, field by field. Fields are grouped
by the dashboard tab they live under.

> **Privacy policy is published** (canonical source: `docs/PRIVACY.md`):
> **https://gist.github.com/artfred16/7ac21501c89f00c14761b3ab7dc42de3**
> **1.3.0 changes it** (half-typed task, deleted tasks), so update the gist with that release.
> If you edit `docs/PRIVACY.md`, update the gist: `gh gist edit 7ac21501c89f00c14761b3ab7dc42de3 docs/PRIVACY.md`

---

## Before you submit (one-time account setup)

- [ ] A **Chrome Web Store developer account** (one-time **US$5** registration fee).
- [ ] **2-Step Verification** enabled on the Google account.
- [ ] A **verified contact email** in the dashboard (required before any item can be published).

---

## Store listing tab

**Product name** and **Summary** come from `name` and `description` in `manifest.json` (75 and
132 characters at most). They change only with a new version, not in the dashboard. The live ones:
```
Meowdo
```
```
A fast, private to-do list — organize into lists, see what's left, and get optional reminders. All on your device.
```

**Category** (Google describes it as including "to-do list managers"; "Productivity" is no longer a category)
```
Workflow & Planning
```

**Language**
```
English (United States)
```

**Description** (paste as-is)
```
Meowdo is a private to-do list in your browser toolbar. Open it, type a task and press Enter. Sort your tasks into lists, see on the toolbar icon how many are left, and get a reminder when something is due. No account and no tracking: everything stays on your device.

LISTS
• Make as many lists as you like (Work, Home, Shopping…) and switch between them, or see them all at once
• Filter by All, Active, Overdue or Done
• Click a task to change its text or move it to another list
• Deleted something by mistake? Undo brings back a task, or a whole list with its reminders
• The number on the toolbar icon counts what is left in all your lists

REMINDERS (optional)
• Pick In 30 minutes, 1 hour, 2 hours, This evening, Tomorrow, or an exact date and time
• When it's due, you get a notification, an alert window and a chime
• Mark it done right from the alert, or snooze it for 5 minutes up to a day
• If the browser was closed at that time, the alert appears when you open it again
• Missed several? They share one window and one chime

REPEAT
• Repeat every day, on weekdays, every week or every month
• Or choose your own: every 1 to 99 days, weeks or months
• What you checked off comes back when it's due again
• Or count from the day you finish it: "3 days after I finish it", not "every 3 days"

BACKUP
• Save all your to-dos to a file, and import it later or on another computer
• Importing only adds what is missing
• Removing Meowdo from the browser deletes your tasks, so save a backup first

EASY TO USE
• Follows your system's light or dark mode, with text that is easy to read in both
• Works with the keyboard and with screen readers
• A half-typed task is still there when you open Meowdo again

PRIVATE
• No account, no servers, no ads, no tracking
• What you write is saved only in this browser, on this computer
• Meowdo cannot see the pages you visit
```

**Screenshots** (at most 5, 1280×800). Made by `promo/shoot.sh` from the really running extension.
Remove the old ones, then upload in this order:
1. `screenshot-01.png`: the popup, with tasks to do and done.
2. `screenshot-02.png`: setting a reminder for in 30 minutes.
3. `screenshot-03.png`: a reminder that repeats 3 days after the task is finished.
4. `screenshot-04.png`: three missed reminders in one alert window.
5. `screenshot-05.png`: dark mode, just after deleting a list, with Undo.

They are in `dist/promo/`, and for 1.3.0 also in `dist/store-upload-1.3.0/` as `2-screenshot-1.png` to `-5.png`.

**Small promo tile** (440×280, optional) and **Marquee** (1400×560, optional): `dist/promo/tile-*.png`. For 1.3.0 only the marquee changes: it shows the Overdue filter.

---

## Privacy practices tab

**Single purpose** (paste)
```
Meowdo is a to-do list: it lets the user create tasks, organize them into lists, and set optional reminders that fire a notification, an on-screen alert, and a chime when a task is due — entirely on the user's device.
```

**Permission justifications** (one box each — paste the matching line)

- `storage`
```
Save the user's tasks, lists, and settings locally on the device (chrome.storage.local). No data is sent anywhere.
```
- `alarms`
```
Schedule a reminder so it fires at the time the user chose. If the browser was closed at that moment, it fires when the browser is opened again.
```
- `notifications`
```
Show the reminder notification (with Mark done / Snooze actions) when a task the user set a reminder on comes due.
```
- `offscreen`
```
Play a short reminder chime via the Web Audio API in an offscreen document. Audio only — no network access and no remote code.
```
- **Host permissions:** none requested. If the form asks, answer: *"No host permissions are requested; Meowdo runs no content scripts and does not access page content."*

**Are you using remote code?**
```
No
```
Explanation if prompted:
```
No remote code is used. There are no third-party libraries, no CDN, and no remote resources. All code is the extension's own and is loaded locally. The reminder chime is synthesized on-device with the Web Audio API; no audio file is downloaded.
```

**Data usage** — what data does this item collect? None: Meowdo has no server and sends nothing.
Leave every data-type checkbox UNCHECKED (no personally identifiable info, health, financial,
authentication, personal communications, location, web history, user activity, or website
content is collected/transmitted — tasks are stored locally and never leave the device).

> Google's [User Data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
> (question 3) says that data kept only on the device must be disclosed too, and it counts
> "user-generated content" as user data. The privacy policy linked below does disclose that tasks
> are stored locally. None of the checkboxes named above describes to-do text.

Then check all three certifications:
- ✅ I do not sell or transfer user data to third parties, outside of the approved use cases.
- ✅ I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- ✅ I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL**
```
https://gist.github.com/artfred16/7ac21501c89f00c14761b3ab7dc42de3
```

---

## Distribution tab

**Visibility**
```
Public
```
(Use **Unlisted** if you want to share by link only during a soft launch, then switch to Public.)

**Pricing**
```
Free
```

**Geographic distribution**
```
All regions
```

**This item contains ads?**
```
No
```

---

## Account / contact

- **Support / developer email:** the verified email on your developer account.
- **Support website (optional):** https://artfred16.github.io

---

## Quick reference — fields & limits

| Field | Limit | Status |
| --- | --- | --- |
| Product name | 75 chars | "Meowdo" |
| Summary | 132 chars | ✓ from `manifest.json` |
| Description | 16,000 chars (not stated in Google's docs; the dashboard counts it) | ✓ |
| Screenshots | 1280×800 or 640×400, 1 to 5 (5 recommended) | ✓ `dist/promo/` |
| Icon | 128×128 | `icons/icon128.png` |
| Single purpose | required | ✓ |
| Permission justifications | one per permission | ✓ (4) |
| Privacy policy URL | required | ✓ published (gist) |
| Visibility / Pricing / Regions | required | Public / Free / All |
| Package (.zip) | ≤ allowed size | `dist/meowdo-v1.3.0.zip` |
