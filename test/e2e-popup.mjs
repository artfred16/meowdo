// End-to-end smoke test: load the unpacked extension in headless Chrome (throwaway profile),
// open chrome-extension://<id>/popup.html, drive it over the DevTools protocol, and fail on any
// console error or uncaught exception. No dependencies (plain Node 18+).
//
//   node test/e2e-popup.mjs [screenshot.png]   (also writes …-alert.png, …-backup.png and more)
//
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shotPath = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "meowdo-e2e-"));
// Branded Chrome (137+) ignores --load-extension, so the extension is loaded through the
// DevTools protocol instead (Extensions.loadUnpacked), which needs the pipe transport + flag.
const chrome = spawn(CHROME, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--mute-audio",
  `--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  "about:blank"
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

let failures = 0;
function check(cond, msg) {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failures++;
}

// Minimal CDP client over the pipe (fd 3 = to Chrome, fd 4 = from Chrome; NUL-delimited JSON).
let seq = 0;
const pending = new Map();
const errors = [];
let buf = "";
chrome.stdio[4].on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let i;
  while ((i = buf.indexOf("\0")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    const p = m.params || {};
    if (m.method === "Runtime.exceptionThrown") errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(p.type)) errors.push(p.args.map((a) => a.value ?? a.description).join(" "));
    if (m.method === "Log.entryAdded" && p.entry.level === "error") errors.push(p.entry.text);
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
  chrome.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + "\0");
});

async function main() {
  const { id: extId } = await cdp("Extensions.loadUnpacked", { path: ROOT });
  check(/^[a-p]{32}$/.test(extId), `extension loaded (id ${extId})`);

  // The worker should come up and reconcile (proves the manifest + worker load cleanly).
  let sw;
  for (let i = 0; i < 50 && !sw; i++) {
    const { targetInfos } = await cdp("Target.getTargets");
    sw = targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${extId}/background.js`);
    if (!sw) await sleep(100);
  }
  check(!!sw, "service worker running");

  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => cdp(method, params, sessionId);
  const evaluate = async (expr) => {
    const res = await send("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || "eval failed");
    return res.result.value;
  };

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 600, deviceScaleFactor: 2, mobile: false });
  const nav = await send("Page.navigate", { url: `chrome-extension://${extId}/popup.html` });
  check(!nav.errorText, `navigate to popup.html ${nav.errorText || ""}`);
  // A popup is ready once it has read the tasks, which takes a while on a busy computer.
  const popupReady = () => evaluate(`for (let i = 0; i < 100 && (typeof state === "undefined" || !state); i++) await new Promise(r => setTimeout(r, 50));`);
  await sleep(800);
  await popupReady();

  check(await evaluate(`return document.title`) === "Meowdo", "popup.html renders");
  check(await evaluate(`return document.querySelector("#subtitle").textContent`) === "Add your first task below", "empty state subtitle");
  check(await evaluate(`return document.activeElement.id`) === "add-input", "add input focused on open");

  const add = (text) => evaluate(`
    const i = document.querySelector("#add-input"); i.value = ${JSON.stringify(text)};
    document.querySelector("#add-form").requestSubmit(); await new Promise(r => setTimeout(r, 120));`);

  // Regression: adding a task while the "Done" filter is on used to make it vanish.
  await add("Feed Luna");
  await evaluate(`[...document.querySelectorAll(".filter")][2].click(); await new Promise(r => setTimeout(r, 120));`);
  await add("Buy litter");
  check(await evaluate(`return [...document.querySelectorAll(".todo-text")].map(e => e.textContent).includes("Buy litter")`),
    "task added under the Done filter is visible (filter resets to All)");
  check(await evaluate(`return document.querySelector(".filter.active").getAttribute("aria-pressed")`) === "true", "filters expose aria-pressed");

  // Regression: task text is keyboard-editable.
  const editFocused = await evaluate(`
    const s = document.querySelector(".todo-text"); s.focus();
    s.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    return document.activeElement.className;`);
  check(editFocused === "todo-edit", "Enter on a focused task opens the inline editor");
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await new Promise(r => setTimeout(r, 120));`);
  check(await evaluate(`return document.activeElement.className`) === "todo-text", "Escape returns focus to the task text");

  // Regression: focus survives the full re-render after toggling a task.
  const after = await evaluate(`
    const c = document.querySelector(".check"); const key = c.dataset.focus; c.focus(); c.click();
    await new Promise(r => setTimeout(r, 150));
    return document.activeElement.dataset.focus === key;`);
  check(after, "focus stays on the checkbox after completing a task");

  // Feature: a repeating reminder, set through the real UI, gets an alarm from the worker.
  await evaluate(`
    const li = [...document.querySelectorAll(".todo")].find(l => !l.classList.contains("done"));
    li.querySelector(".row-btn.remind").click(); await new Promise(r => setTimeout(r, 120));
    const rep = document.querySelector(".remind-repeat"); rep.value = "daily"; rep.dispatchEvent(new Event("change"));
    document.querySelector(".remind-actions .btn.primary").click(); await new Promise(r => setTimeout(r, 400));`);
  const stored = await evaluate(`
    const s = (await chrome.storage.local.get("tally")).tally;
    const t = s.todos.find(t => t.remindAt);
    const alarms = await chrome.alarms.getAll();
    return { repeat: t && t.repeat, remindAt: t && t.remindAt, alarm: alarms.find(a => a.name === "remind:" + t.id),
             badge: await chrome.action.getBadgeText({}), chip: !!document.querySelector(".remind-chip.repeats") };`);
  check(stored.repeat === "daily" && stored.remindAt > Date.now(), "reminder saved with repeat=daily");
  check(!!stored.alarm && Math.abs(stored.alarm.scheduledTime - stored.remindAt) < 1000, "worker scheduled the alarm");
  check(stored.chip, "chip shows the repeat glyph");
  check(stored.badge === "1", `badge counts open tasks (got "${stored.badge}")`);

  // List menu: Escape closes it.
  const menuClosed = await evaluate(`
    document.querySelector('[data-focus="list-menu"]').click(); await new Promise(r => setTimeout(r, 80));
    const opened = !!document.querySelector(".menu");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
    return opened && !document.querySelector(".menu") && document.activeElement.dataset.focus === "list-menu";`);
  check(menuClosed, "Escape closes the list menu and refocuses ⋯");

  const shot = async (suffix = "") => {
    if (!shotPath) return;
    const file = shotPath.replace(/\.png$/, suffix + ".png");
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    console.log(`screenshot → ${file}`);
  };
  const open = async (page, width, height) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
    await send("Page.navigate", { url: `chrome-extension://${extId}/${page}` });
    await sleep(500);
    if (page === "popup.html") await popupReady();
  };
  const tasks = () => evaluate(`return (await chrome.storage.local.get("tally")).tally;`);

  // Custom repeat, set through the real UI, survives reopening the editor.
  const custom = await evaluate(`
    const wait = () => new Promise(r => setTimeout(r, 200));
    document.querySelector(".remind-chip").click(); await wait();
    const hiddenFirst = document.querySelector(".remind-every").hidden;
    const rep = document.querySelector(".remind-repeat"); rep.value = "custom"; rep.dispatchEvent(new Event("change"));
    const n = document.querySelector(".remind-every input"), save = () => document.querySelector(".remind-actions .btn.primary").click();
    n.value = "0"; save(); await wait();
    const refused = !!document.querySelector(".remind-editor");
    n.value = "3"; document.querySelector(".remind-every select").value = "month"; save(); await wait();
    const title = document.querySelector(".remind-chip").title;
    document.querySelector(".remind-chip").click(); await wait();
    return { hiddenFirst, refused, title, n: document.querySelector(".remind-every input").value,
             unit: document.querySelector(".remind-every select").value, wide: document.documentElement.scrollWidth };`);
  check(custom.hiddenFirst && custom.refused, "custom interval shows only for Custom… and refuses 0");
  check(custom.title.includes("every 3 months") && custom.n === "3" && custom.unit === "month", "custom repeat is saved and shown again");
  check(custom.wide <= 360, `popup doesn't scroll sideways (${custom.wide}px)`);
  await shot();

  // Alert window: snoozing for a chosen time also makes it the next default.
  const repeating = (await tasks()).todos.find((t) => t.remindAt);
  await open(`alert.html?id=${repeating.id}`, 400, 204);
  check(await evaluate(`return document.querySelector("#snooze-for").value`) === "10", "alert offers 10 minutes at first");
  check(await evaluate(`return document.documentElement.scrollWidth <= 400 && document.querySelector("#dismiss").getBoundingClientRect().right <= 400`), "alert buttons fit");
  await shot("-alert");
  await evaluate(`window.close = () => {}; document.querySelector("#snooze-for").value = "180"; document.querySelector("#snooze").click(); await new Promise(r => setTimeout(r, 300));`);
  const snoozed = await tasks();
  const until = snoozed.todos.find((t) => t.id === repeating.id).snoozeUntil - Date.now();
  check(until > 179 * 60000 && until <= 180 * 60000 && snoozed.settings.snoozeMin === 180, "alert snoozes for 3 hours and remembers it");

  // Backup: export to a real file, delete everything, import it again.
  await cdp("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: profile });
  await open("backup.html", 800, 640);
  await evaluate(`document.querySelector("#export").click();`);
  let file;
  for (let i = 0; i < 40 && !file; i++) {
    file = fs.readdirSync(profile).find((f) => /^meowdo-backup-\d{4}-\d\d-\d\d\.json$/.test(f));
    await sleep(100);
  }
  check(!!file, `backup file saved (${file})`);
  const choose = (text) => evaluate(`
    const d = new DataTransfer(); d.items.add(new File([${JSON.stringify(text)}], "b.json"));
    const i = document.querySelector("#file"); i.files = d.files; i.dispatchEvent(new Event("change"));
    await new Promise(r => setTimeout(r, 400));
    return document.querySelector("#status").textContent;`);
  const saved = fs.readFileSync(path.join(profile, file), "utf8");
  check((await choose(saved)) === "Added 0 tasks. 2 already here.", "importing what is already here adds nothing");
  await shot("-backup");
  const before = await tasks();
  await evaluate(`await chrome.storage.local.clear(); await new Promise(r => setTimeout(r, 300));`);
  check((await choose(saved)) === "Added 2 tasks.", "import after deleting everything");
  check(JSON.stringify((await tasks()).todos) === JSON.stringify(before.todos), "every task came back the same");
  check(await evaluate(`return (await chrome.alarms.getAll()).length`) === 1, "the reminder is scheduled again");
  check((await choose("not a backup")).includes("isn't a Meowdo backup"), "a wrong file is refused with a message");
  check((await tasks()).todos.length === 2, "a wrong file changes nothing");

  /* ---------- 1.3.0 ---------- */

  const HOUR = 3600000;
  // A thrown error fails its section and lets the next ones run.
  const section = async (name, fn) => {
    try { await fn(); } catch (e) { check(false, `${name}: ${String(e.message || e).split("\n")[0]}`); }
  };
  const task = (id, text, o = {}) => ({
    id, text, done: false, listId: "tasks", createdAt: Date.now() - 1000, completedAt: null, remindAt: null, notified: false,
    repeat: "none", repeatEvery: 1, repeatUnit: "day", repeatDay: null, snoozeUntil: null,
    fromDone: false, waiting: false, prevRemindAt: null, ...o
  });
  const LISTS = [{ id: "tasks", name: "Home" }, { id: "w", name: "Work" }];
  const seed = (todos, settings = {}, lists = LISTS) => evaluate(`
    await chrome.storage.local.set({ tally: ${JSON.stringify({ lists, todos, settings: { activeListId: "tasks", filter: "all", snoozeMin: 10, ...settings } })} });
    await new Promise(r => setTimeout(r, 100));`);
  const popup = async (todos, settings, lists) => {
    await seed(todos, settings, lists);
    await open("popup.html", 360, 600);
  };
  const wait = (ms = 150) => sleep(ms);
  // Real mouse and keyboard input, held as long as a person does.
  const at = (sel) => evaluate(`
    const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };`);
  const mouse = (type, pos, more) => send("Input.dispatchMouseEvent", { type, ...pos, button: "left", clickCount: 1, ...more });
  const click = async (sel, hold = 120) => {
    const pos = await at(sel);
    await mouse("mouseMoved", pos, { button: "none", clickCount: 0 });
    await mouse("mousePressed", pos, { buttons: 1 });
    await sleep(hold);
    await mouse("mouseReleased", pos);
    await wait();
  };
  const KEYS = { Enter: [13, "\r"], " ": [32, " "], Tab: [9], Escape: [27] };
  const press = async (key) => {
    const [windowsVirtualKeyCode, text] = KEYS[key];
    const k = { key, code: key === " " ? "Space" : key, windowsVirtualKeyCode };
    await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...k, ...(text && { text }) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...k });
    await wait();
  };
  const type = (text) => send("Input.insertText", { text });
  const text = (sel) => evaluate(`const e = document.querySelector(${JSON.stringify(sel)}); return e && !e.closest("[hidden]") ? e.textContent.trim() : null;`);
  const focused = () => evaluate(`return document.activeElement.dataset.focus || document.activeElement.id || document.activeElement.className;`);
  const shown = () => evaluate(`return [...document.querySelectorAll(".todo-text")].map(e => e.textContent);`);
  const byId = async (id) => (await tasks()).todos.find((t) => t.id === id);
  const SAMPLE = [
    task("a", "Feed Luna", { createdAt: 5, remindAt: Date.now() + 20 * HOUR, repeat: "daily", repeatDay: null }),
    task("b", "Buy litter", { createdAt: 4, remindAt: Date.now() - 2 * HOUR, notified: true }),
    task("c", "Send report", { createdAt: 3, listId: "w" }),
    task("d", "Water plants", { createdAt: 2, done: true, completedAt: 7, remindAt: Date.now() + 9 * HOUR, repeat: "daily" }),
    task("e", "Book the vet", { createdAt: 1, done: true, completedAt: 6 })
  ];

  await section("clear completed", async () => {
    await popup(SAMPLE);
    check((await text("#clear-done")) === "Clear 1 completed", "the button doesn't count a repeating task that will come back");
    await click("#clear-done");
    check((await tasks()).todos.map((t) => t.id).join() === "a,b,c,d", "Clear completed keeps the repeating task");
    check((await text("#clear-done")) === null, "nothing left to clear hides the button");
  });

  await section("undo", async () => {
    await popup(SAMPLE);
    const before = (await tasks()).todos;
    await click('[data-focus="del:a"]');
    check((await tasks()).todos.length === 4, "the trash icon deletes at once");
    check((await text("#undo-text")) === "Deleted “Feed Luna”.", "a bar says what was deleted");
    check((await focused()) === "add-input", "after a mouse delete you can keep typing");
    await shot("-undo");
    // Something else changes before Undo.
    await evaluate(`const s = (await chrome.storage.local.get("tally")).tally; s.todos.find(t => t.id === "b").text = "Buy more litter";
      s.todos.push({ ...s.todos[0], id: "new", text: "From elsewhere" }); await chrome.storage.local.set({ tally: s }); await new Promise(r => setTimeout(r, 150));`);
    await click("#undo-btn");
    const after = (await tasks()).todos;
    check(JSON.stringify(after[0]) === JSON.stringify(before[0]), "Undo brings back the reminder, repeat, list and position");
    check(after.map((t) => t.id).join() === "a,b,c,d,e,new" && after[1].text === "Buy more litter", "Undo keeps changes made meanwhile");
    check(await evaluate(`return (await chrome.alarms.getAll()).some(a => a.name === "remind:a")`), "the reminder is scheduled again after Undo");
    check((await text("#undo-text")) === null, "the bar goes away after Undo");

    await evaluate(`document.querySelector('[data-focus="del:b"]').focus();`);
    await press("Enter");
    check((await focused()) === "undo-btn", "after a keyboard delete, focus is on Undo");
    check((await evaluate(`const a = document.querySelector("#announce"); return a.getAttribute("role") + a.textContent;`)).startsWith("statusDeleted “Buy more litter”"), "the delete is announced");
    await press("Enter");
    check((await tasks()).todos.length === 6 && (await focused()) === "text:b", "Enter undoes it and focus goes back to the task");

    await click("#clear-done");
    check((await text("#undo-text")) === "Cleared 1 completed.", "Clear completed offers Undo");
    await click("#undo-btn");
    check((await tasks()).todos.map((t) => t.id).join() === "a,b,c,d,e,new", "Undo restores cleared tasks in place");

    await click('[data-focus="text:c"], [data-focus="text:b"]');
    await evaluate(`document.activeElement.value = "";`);
    await press("Enter");
    check(!(await byId("b")) && (await focused()) === "undo-btn", "emptying a task deletes it and offers Undo");
    await press(" ");
    check((await byId("b"))?.text === "Buy more litter", "Undo restores the text that was emptied");

    // Emptied, then clicked its own trash icon: the first Undo must survive.
    await click('[data-focus="text:b"]');
    await evaluate(`document.activeElement.value = "";`);
    await click('[data-focus="del:b"]');
    await click("#undo-btn");
    check((await byId("b"))?.text === "Buy more litter", "deleting an emptied task twice can still be undone");
  });

  await section("undo a deleted list", async () => {
    const lists = [LISTS[0], { id: "g", name: "Garden" }, LISTS[1]];
    const garden = [
      task("g1", "Prune roses", { listId: "g", createdAt: 9, remindAt: Date.now() + 5 * HOUR, repeat: "weekly", fromDone: true }),
      task("g2", "Buy soil", { listId: "g", createdAt: 8, done: true, completedAt: 3 })
    ];
    await popup([SAMPLE[0], garden[0], SAMPLE[1], garden[1], SAMPLE[2]], { activeListId: "g" }, lists);
    const before = await tasks();
    await click('[data-focus="list-menu"]');
    await click('[data-focus="menu-delete"]');
    check((await text('[data-focus="menu-delete"]')) === "Delete list & 2 tasks?" && (await tasks()).lists.length === 3, "deleting a list still asks first");
    await click('[data-focus="menu-delete"]');
    const gone = await tasks();
    check(gone.lists.map((l) => l.id).join() === "tasks,w" && gone.todos.map((t) => t.id).join() === "a,b,c", "the list goes with its tasks");
    check((await text("#undo-text")) === "Deleted “Garden” and 2 tasks.", "the bar says what was deleted");
    check(!(await evaluate(`return (await chrome.alarms.getAll()).some(a => a.name === "remind:g1")`)), "its reminder is off");
    await shot("-undo-list");
    // Something else changes before Undo.
    await evaluate(`const s = (await chrome.storage.local.get("tally")).tally; s.todos[1].text = "Buy more litter"; await chrome.storage.local.set({ tally: s }); await new Promise(r => setTimeout(r, 150));`);
    await click("#undo-btn");
    const after = await tasks();
    before.todos[2].text = "Buy more litter";
    check(JSON.stringify(after.todos) === JSON.stringify(before.todos), "Undo brings back every task in place, and keeps changes made meanwhile");
    check(JSON.stringify(after.lists) === JSON.stringify(lists) && after.settings.activeListId === "g", "the list is back in its place, and open");
    check(await evaluate(`return (await chrome.alarms.getAll()).some(a => a.name === "remind:g1" && Math.abs(a.scheduledTime - ${garden[0].remindAt}) < 1000)`), "its reminder is scheduled again");
    check((await shown()).join() === "Prune roses,Buy soil" && (await focused()) === "list-select", "its tasks are shown and focus is on the list");

    // By keyboard, and an empty list.
    await popup(SAMPLE.slice(0, 1), { activeListId: "w" }, LISTS);
    await evaluate(`document.querySelector('[data-focus="list-menu"]').focus();`);
    await press("Enter");
    await evaluate(`document.querySelector('[data-focus="menu-delete"]').focus();`);
    await press("Enter"); await press("Enter");
    check((await text("#undo-text")) === "Deleted “Work”." && (await focused()) === "undo-btn", "after a keyboard delete, focus is on Undo");
    await press("Enter");
    check((await tasks()).lists.length === 2 && (await focused()) === "list-select", "Enter brings the empty list back");
  });

  await section("repeat from the finish", async () => {
    await popup([task("a", "Change the cat litter"), SAMPLE[1]]);
    await click('[data-focus="remind:a"]');
    const label = () => evaluate(`const l = document.querySelector(".remind-from-done"); return l.hidden ? null : l.textContent;`);
    const repeat = (v) => evaluate(`const r = document.querySelector(".remind-repeat"); r.value = "${v}"; r.dispatchEvent(new Event("change"));`);
    check((await label()) === null, "the choice is hidden while nothing repeats");
    await repeat("custom");
    check((await label()) === "Count from the day I finish it" && !(await evaluate(`return document.querySelector(".remind-from-done input").checked`)), "a repeat offers it, off at first");
    await evaluate(`document.querySelector(".remind-every input").value = "3"; document.querySelector(".remind-every select").value = "day"; document.querySelector(".remind-every select").focus();`);
    await press("Tab");
    await press(" ");
    check(await evaluate(`return document.activeElement.checked && document.activeElement.labels[0].textContent === "Count from the day I finish it"`), "Tab and Space turn it on, and it has a name");
    check(await evaluate(`return document.documentElement.scrollWidth <= 360`), "the editor fits");
    await shot("-from-done");
    await click(".remind-actions .btn.primary");
    const set = await byId("a");
    check(set.fromDone && set.repeat === "custom" && set.repeatEvery === 3, "it is saved");
    check((await evaluate(`return document.querySelector('[data-focus="remind:a"]').title`)).includes("repeats 3 days after it’s done"), "the chip says so");

    const day = (ts) => new Date(ts).setHours(0, 0, 0, 0);
    const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return day(d); };
    await click('[data-focus="check:a"]');
    const done = await byId("a");
    check(done.done && day(done.remindAt) === inDays(3) && new Date(done.remindAt).getMinutes() === new Date(set.remindAt).getMinutes(), "ticking it off sets the date 3 days from today, at the same time");
    check(await evaluate(`return (await chrome.alarms.getAll()).some(a => a.name === "remind:a" && Math.abs(a.scheduledTime - ${done.remindAt}) < 1000)`), "the worker schedules that date");
    await click('[data-focus="check:a"]');
    check((await byId("a")).remindAt === set.remindAt, "un-ticking puts the old date back");
    await click('[data-focus="remind:a"]');
    check(await evaluate(`return document.querySelector(".remind-from-done input").checked`), "the editor shows it again");
    await repeat("none");
    await click(".remind-actions .btn.primary");
    check(!(await byId("a")).fromDone, "without a repeat it is off");

    await popup([task("a", "Change the cat litter", { remindAt: Date.now() - 30 * HOUR, repeat: "weekly", fromDone: true, waiting: true })]);
    check((await text('[data-focus="filter:overdue"]')) === "Overdue 1", "it stays overdue until it is finished");
  });

  await section("undo bar timing", async () => {
    await popup(SAMPLE);
    await evaluate(`document.querySelector('[data-focus="del:e"]').focus();`);
    await press("Enter");
    await sleep(9000);
    check((await text("#undo-text")) !== null, "the bar waits while Undo has the focus");
    await evaluate(`document.querySelector("#add-input").focus();`);
    await sleep(8500);
    check((await text("#undo-text")) === null && (await tasks()).todos.length === 4, "then it goes away by itself");
  });

  await section("first click after editing", async () => {
    await popup(SAMPLE);
    await click('[data-focus="text:a"]');
    await type("Feed Luna and Max");
    await click('[data-focus="check:b"]');
    check((await byId("a")).text === "Feed Luna and Max", "leaving the field saves the edit");
    check((await byId("b")).done, "the first click after editing completes the other task");
    await click('[data-focus="text:a"]');
    await click('[data-focus="text:b"]');
    check((await focused()) === "text:b" && await evaluate(`return document.activeElement.tagName === "INPUT"`), "the first click opens the next task for editing");
    await click('[data-focus="filter:active"]');
    check((await tasks()).settings.filter === "active", "the first click after editing changes the filter");
    await click('[data-focus="list-add"]');
    await type("Shopping");
    await click('[data-focus="check:a"]');
    check((await tasks()).lists.length === 3, "leaving the list name saves it");
    // The list menu must not be rebuilt under the mouse either, or it closes at once.
    await popup(SAMPLE);
    await click('[data-focus="text:a"]');
    await type("Again");
    await evaluate(`document.querySelector(".list-select").dataset.same = "1";`);
    await click(".list-select");
    check(await evaluate(`return document.querySelector(".list-select").dataset.same === "1"`), "the list menu stays open when it is the first click");
    await press("Escape");
    await mouse("mouseMoved", { x: 180, y: 560 }, { button: "none", clickCount: 0 });
    await wait();
    check((await byId("a")).text === "Again" && !(await evaluate(`return !!document.querySelector(".todo-edit")`)), "and the list redraws once the menu closes");
  });

  await section("draft", async () => {
    await popup(SAMPLE);
    await type("Call the pl");
    await wait();
    await open("popup.html", 360, 600);
    check(await evaluate(`const i = document.querySelector("#add-input"); return i.value === "Call the pl" && i.selectionStart === 11 && document.activeElement === i`), "a half-typed task is there again");
    check((await tasks()).todos.length === 5, "the half-typed text is not a task yet");
    await type("umber");
    await press("Enter");
    await open("popup.html", 360, 600);
    check((await evaluate(`return document.querySelector("#add-input").value`)) === "" && (await shown())[0] === "Call the plumber", "once added, the draft is gone");
  });

  await section("lists", async () => {
    await popup(SAMPLE, { activeListId: "all" });
    check((await evaluate(`return document.querySelector("#add-input").placeholder`)) === "Add a task to Home…", "All lists says where a new task goes");
    check((await evaluate(`return document.querySelector("#add-input").getAttribute("aria-label")`)) === "Add a task to Home", "and tells screen readers");
    check((await evaluate(`return [...document.querySelectorAll(".todo-list-name")].map(e => e.textContent).join()`)) === "Home,Home,Work,Home,Home", "All lists shows each task's list");
    await shot("-all-lists");
    await click('[data-focus="text:a"]');
    await type("Feed both cats");
    await click(".move-list");
    check(await evaluate(`return !!document.querySelector(".todo-edit")`), "opening the list choice keeps the editor open");
    await shot("-move");
    await evaluate(`const m = document.querySelector(".move-list"); m.value = "w"; m.dispatchEvent(new Event("change", { bubbles: true }));`);
    await wait();
    const moved = await byId("a");
    check(moved.listId === "w" && moved.text === "Feed both cats" && moved.repeat === "daily" && moved.remindAt === SAMPLE[0].remindAt, "a task moves with its reminder and edited text");
    check((await text("#undo-text")) === "Moved to Work.", "the move is confirmed");
    await click("#undo-btn");
    check((await byId("a")).listId === "tasks", "a move can be undone");
    await evaluate(`const s = document.querySelector(".list-select"); s.value = "w"; s.dispatchEvent(new Event("change"));`);
    await wait();
    check((await text(".todo-list-name")) === null && (await evaluate(`return document.querySelector("#add-input").placeholder`)) === "Add a task…", "one list looks the same as before");
    await popup(SAMPLE.slice(0, 1), {}, LISTS.slice(0, 1));
    await click('[data-focus="text:a"]');
    check(!(await evaluate(`return !!document.querySelector(".move-list")`)), "with one list there is nothing to choose");
  });

  await section("overdue", async () => {
    await popup(SAMPLE);
    check((await text('[data-focus="filter:overdue"]')) === "Overdue 1", "Overdue is counted");
    await click('[data-focus="filter:overdue"]');
    check((await shown()).join() === "Buy litter", "Overdue shows open tasks whose time has passed");
    check(await evaluate(`return document.documentElement.scrollWidth <= 360 && [...document.querySelectorAll(".filter")].every(b => b.scrollWidth <= b.clientWidth && b.clientHeight < 32)`), "four filters fit on one line");
    await shot("-overdue");
    await click('[data-focus="check:b"]');
    check((await text("#empty")) === "Nothing overdue.", "an empty Overdue says so");
    await type("New one"); await evaluate(`document.querySelector("#add-input").focus()`);
    await evaluate(`document.querySelector("#add-input").value = "New one"; document.querySelector("#add-form").requestSubmit();`);
    await wait();
    check((await shown()).includes("New one"), "a task added under Overdue is visible");
  });

  await section("names and failed saves", async () => {
    await popup(SAMPLE);
    const names = await evaluate(`return [...document.querySelectorAll(".todo")].map(li => [...li.querySelectorAll("button")].map(b => b.getAttribute("aria-label")));`);
    check(names.every((row, i) => row.every((n) => n.includes(["Feed Luna", "Buy litter", "Water plants", "Book the vet"][i]))), "every row button names its task");
    // Fill the storage so that Chrome itself refuses the next save.
    await evaluate(`await chrome.storage.local.set({ filler: "x".repeat(10485760 - 1600) });`);
    const free = await evaluate(`return 10485760 - await chrome.storage.local.getBytesInUse(null);`);
    await evaluate(`await chrome.storage.local.set({ filler: "x".repeat(10485760 - 1600 + ${free} - 20) });`);
    await evaluate(`document.querySelector("#add-input").focus();`);
    await type("This will not fit in the storage any more");
    await press("Enter");
    check(/Couldn’t save/.test(await text("#undo-text")), "a failed save says so");
    check(/Couldn’t save/.test(await text("#announce")), "and announces it");
    check(!(await shown()).includes("This will not fit in the storage any more"), "the list shows only what is saved");
    check((await evaluate(`return document.querySelector("#add-input").value`)).startsWith("This will not fit"), "the text is still in the field");
    await evaluate(`await chrome.storage.local.remove("filler");`);
    await press("Enter");
    check((await shown())[0].startsWith("This will not fit") && (await text("#undo-text")) === null, "trying again works and clears the message");
  });

  // Text contrast as drawn: every visible text against the backgrounds behind it, opacity included.
  const lowContrast = () => evaluate(`
    const rgb = (c) => { const m = c.match(/[\\d.]+/g).map(Number); return m.length < 4 ? [...m.slice(0, 3), 1] : m; };
    const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3]));
    const lum = (c) => { const [r, g, b] = c.map(v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) || (el.matches("input, select") && !["file", "checkbox"].includes(el.type));
      if (!own || el.matches("option, script, style, .sr-only") || el.disabled || !el.getClientRects().length) continue;
      let chain = [], opacity = 1;
      for (let e = el; e; e = e.parentElement) { chain.unshift(e); opacity *= getComputedStyle(e).opacity; }
      // A gradient counts with each of its colours.
      let grounds = [[255, 255, 255]];
      for (const e of chain) {
        const s = getComputedStyle(e);
        const stops = s.backgroundImage.includes("gradient") ? s.backgroundImage.match(/rgba?\\([^)]*\\)/g) : null;
        grounds = stops ? stops.map(c => rgb(c).slice(0, 3)) : grounds.map(g => over(rgb(s.backgroundColor), g));
      }
      for (const pseudo of el.placeholder ? [null, "::placeholder"] : [null]) {
        const s = getComputedStyle(el, pseudo);
        const fg = rgb(s.color); fg[3] *= opacity * (pseudo ? s.opacity : 1);
        const worst = Math.min(...grounds.map(g => ratio(over(fg, g), g)));
        window.measured = (window.measured || 0) + 1;
        if (worst < 4.5) bad.push((el.id || el.className || el.tagName) + (pseudo || "") + " " + worst.toFixed(2));
      }
    }
    return [...new Set(bad)];`);
  const dark = (on) => send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: on ? "dark" : "light" }] });

  // The same, and once more with everything drawn as if the mouse were over it.
  const lowEverywhere = async () => {
    const low = await lowContrast();
    await evaluate(`for (const sheet of document.styleSheets) for (const rule of sheet.cssRules)
      if (rule.selectorText?.includes(":hover")) { rule.was = rule.selectorText; rule.selectorText = rule.was.replaceAll(":hover", ":not(.x-no-hover)"); }`);
    await wait(250); // the colours fade in
    low.push(...(await lowContrast()).filter((l) => !low.includes(l)).map((l) => l + " (hover)"));
    await evaluate(`for (const sheet of document.styleSheets) for (const rule of sheet.cssRules) if (rule.was) { rule.selectorText = rule.was; delete rule.was; }`);
    await wait(250);
    return low;
  };

  const readable = async (on) => {
    const mode = on ? "dark" : "light";
    const rightMode = () => evaluate(`return getComputedStyle(document.body).backgroundColor.match(/\\d+/g).every(v => ${on ? "v < 60" : "v > 240"}) && getComputedStyle(document.documentElement).colorScheme === "${on ? "dark" : "normal"}"`);
    await dark(on);
    await popup([...SAMPLE, task("f", "Repot", { createdAt: 0, done: true, completedAt: 1, remindAt: Date.now() - HOUR })], { activeListId: "all" });
    check(await rightMode(), `the popup follows a ${mode} system`);
    let low = await lowEverywhere();
    check(await evaluate(`return window.measured > 60`) && !low.length, `popup text is readable, ${mode} ${low}`);
    await shot("-" + mode);
    await click('[data-focus="filter:done"]');
    low = await lowEverywhere();
    await click('[data-focus="filter:overdue"]');
    low.push(...await lowEverywhere());
    await click('[data-focus="check:b"]');
    low.push(...await lowEverywhere()); // the "Nothing overdue." line
    await click('[data-focus="filter:all"]');
    await evaluate(`const s = document.querySelector(".list-select"); s.value = "tasks"; s.dispatchEvent(new Event("change"));`);
    await wait();
    await click('[data-focus="list-menu"]');
    low.push(...await lowEverywhere());
    await click('[data-focus="menu-delete"]');
    low.push(...await lowEverywhere());
    await press("Escape");
    await click('[data-focus="list-add"]');
    low.push(...await lowEverywhere());
    await press("Escape");
    await click('[data-focus="remind:a"]');
    await evaluate(`const r = document.querySelector(".remind-repeat"); r.value = "custom"; r.dispatchEvent(new Event("change"));`);
    low.push(...await lowEverywhere());
    await shot(`-${mode}-reminder`);
    await click('[data-focus="text:b"]');
    low.push(...await lowEverywhere());
    await press("Escape");
    await click('[data-focus="del:e"]');
    low.push(...await lowEverywhere());
    check(!low.length, `filters, menu, editors and Undo are readable, ${mode} ${[...new Set(low)]}`);
    for (const page of ["alert.html?id=a", "alert.html?id=a&id=c", "about.html", "backup.html"]) {
      await open(page, page.startsWith("alert") ? 400 : 800, page.startsWith("alert") ? 300 : 640);
      if (page.startsWith("alert")) await evaluate(`document.querySelector("#error").textContent = "Couldn’t save that change. Try again.";`);
      if (page === "backup.html") await evaluate(`document.querySelector("#status").textContent = "Added 2 tasks.";`);
      low = await lowEverywhere();
      if (page === "backup.html") {
        await evaluate(`document.querySelector("#status").classList.add("error");`);
        low.push(...await lowContrast());
      }
      check(await rightMode() && !low.length, `${page} is ${mode} and readable ${low}`);
      await shot(`-${mode}-` + page.replace(".html", "").replace(/\W+/g, "-"));
    }
    await dark(false);
  };
  await section("dark mode", () => readable(true));
  await section("light mode", () => readable(false));

  await section("alert keys", async () => {
    await seed(SAMPLE);
    await send("Emulation.setDeviceMetricsOverride", { width: 400, height: 204, deviceScaleFactor: 2, mobile: false });
    const openAlert = async (ids) => {
      await send("Page.navigate", { url: `chrome-extension://${extId}/alert.html?${ids.map((i) => "id=" + i).join("&")}` });
      await sleep(150);
      await evaluate(`window.close = () => { window.closed_ = true; };`);
    };
    await openAlert(["b"]);
    check(await evaluate(`return !document.activeElement.matches("button, select, body") && document.activeElement.getAttribute("role") === "alertdialog"`), "the reminder takes focus, not a button");
    // Someone is typing in another window: "x", Tab, Space, Enter, Esc.
    for (const k of ["Tab", " ", "Enter", "Escape"]) await press(k);
    check(!(await byId("b")).done && !(await evaluate(`return !!window.closed_`)), "keys typed as it opens do nothing");
    await sleep(1200);
    await press(" "); await press("Enter");
    check(!(await byId("b")).done, "Space and Enter alone never finish the task");
    await press("Tab");
    check((await focused()).includes("done") || await evaluate(`return document.activeElement.textContent === "Mark done"`), "Tab goes to Mark done");
    await press(" ");
    check((await byId("b")).done && await evaluate(`return !!window.closed_`), "then Space marks it done and closes the window");
    // Snoozing makes the data longer (a number instead of null), so a full storage refuses it.
    await openAlert(["a"]);
    await evaluate(`await chrome.storage.local.set({ filler: "" });
      const used = await chrome.storage.local.getBytesInUse(null);
      await chrome.storage.local.set({ filler: "x".repeat(10485760 - used - 2) });`);
    await click("#snooze");
    check(/Couldn’t save/.test(await text("#error")) && !(await evaluate(`return !!window.closed_`)), "a snooze that can't be saved says so and stays open");
    await evaluate(`await chrome.storage.local.remove("filler");`);
    await click("#snooze");
    check((await byId("a")).snoozeUntil > Date.now() && await evaluate(`return !!window.closed_`), "trying again works");
    await openAlert(["a"]);
    await sleep(1200);
    await press("Escape");
    check(await evaluate(`return !!window.closed_`), "Esc still dismisses");
  });

  await section("several reminders", async () => {
    // For real: missed reminders, Chrome's alarms, the worker, and the window it opens.
    const alerts = async () => (await cdp("Target.getTargets")).targetInfos.filter((t) => t.url.includes("alert.html") && t.targetId !== targetId);
    const past = (id, name, o) => task(id, name, { remindAt: Date.now() - 40 * HOUR, ...o });
    await open("popup.html", 360, 600);
    await seed([past("a", "Feed Luna", { repeat: "daily" }), past("b", "Buy litter"), past("c", "Send the weekly report to Sam", { listId: "w" })]);
    await sleep(2500);
    let wins = await alerts();
    check(wins.length === 1, `three missed reminders open one window (${wins.length})`);
    const { sessionId: s2 } = await cdp("Target.attachToTarget", { targetId: wins[0].targetId, flatten: true });
    await cdp("Runtime.enable", {}, s2);
    const inAlert = async (expr) => {
      const r = await cdp("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true }, s2);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
      return r.result.value;
    };
    const rows = () => inAlert(`return [...document.querySelectorAll(".alert-task")].map(e => e.textContent).join();`);
    check((await rows()) === "Feed Luna,Buy litter,Send the weekly report to Sam", "it lists all three");
    check((await inAlert(`return document.title + document.querySelector(".alert-header").textContent.replace(/\\s+/g, " ")`)).match(/3 reminders/g)?.length === 2, "the title says how many");
    check(await inAlert(`return new Set([...document.querySelectorAll("[id]")].map(e => e.id)).size === document.querySelectorAll("[id]").length`), "no id is used twice");
    const snap = async (suffix) => {
      if (!shotPath) return;
      const { data } = await cdp("Page.captureScreenshot", { format: "png" }, s2);
      fs.writeFileSync(shotPath.replace(/\.png$/, suffix + ".png"), Buffer.from(data, "base64"));
    };
    await snap("-alert-several");
    const act = (n, sel) => inAlert(`const b = document.querySelectorAll(".reminder")[${n}].querySelector("${sel}"); b.focus(); b.click(); await new Promise(r => setTimeout(r, 300));`);
    // Another one comes due while the window is open.
    await evaluate(`const s = (await chrome.storage.local.get("tally")).tally; s.todos.push(${JSON.stringify(past("d", "Water plants"))}); await chrome.storage.local.set({ tally: s });`);
    await sleep(1500);
    check((await alerts()).length === 1 && (await rows()).endsWith(",Water plants"), "a reminder that comes due meanwhile joins the window");
    await act(1, ".btn.primary");
    check((await byId("b")).done && (await rows()) === "Feed Luna,Send the weekly report to Sam,Water plants", "one can be done, the others stay");
    check(await inAlert(`return document.activeElement.classList.contains("reminder")`), "focus moves to a reminder, not to a button");
    await inAlert(`const s = document.querySelectorAll(".reminder")[1].querySelector("select"); s.value = "60"; s.dispatchEvent(new Event("change", { bubbles: true }));`);
    await act(1, ".snooze .btn");
    const c = await byId("c");
    check(c.remindAt > Date.now() + 59 * 60000 && !c.notified && (await rows()) === "Feed Luna,Water plants", "one can be snoozed");
    await act(0, ".btn.ghost");
    check(!(await byId("a")).done && (await rows()) === "Water plants", "one can be dismissed");
    await inAlert(`document.querySelector(".btn.ghost").click();`).catch(() => {}); // closes under us
    await sleep(500);
    check((await alerts()).length === 0, "the window closes after the last one");
  });

  check(errors.length === 0, `no console errors${errors.length ? ": " + errors.join(" | ") : ""}`);
}

try {
  await main();
} catch (e) {
  console.error(e);
  failures++;
} finally {
  chrome.kill();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall e2e checks passed");
process.exit(failures ? 1 : 0);
