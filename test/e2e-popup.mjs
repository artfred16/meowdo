// End-to-end smoke test: load the unpacked extension in headless Chrome (throwaway profile),
// open chrome-extension://<id>/popup.html, drive it over the DevTools protocol, and fail on any
// console error or uncaught exception. No dependencies (plain Node 18+).
//
//   node test/e2e-popup.mjs [screenshot.png]   (also writes …-alert.png and …-backup.png)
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
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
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
  await sleep(800);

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
