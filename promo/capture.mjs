// Pictures of the really running extension for the store screenshots: load it unpacked in a
// headless browser (throwaway profile), fill in sample tasks, set reminders through the real
// UI, and save each surface to dist/promo/captures/. promo/shoot.sh runs this, then frames them.
//
//   node promo/capture.mjs        (CHROME=/path/to/browser to use another Chromium)
//
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "dist/promo/captures");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCALE = 3; // sharper than the 2× frame it is placed in
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The pages see 9:41 on the next working day. It has to be later than the real clock, which the
// worker goes by, or the sample reminders would go off while the pictures are taken.
const NOW = new Date();
do NOW.setDate(NOW.getDate() + 1); while (NOW.getDay() === 0 || NOW.getDay() === 6);
NOW.setHours(9, 41, 0, 0);
const at = (days, h, m = 0) => {
  const d = new Date(NOW);
  d.setDate(d.getDate() + days);
  return d.setHours(h, m, 0, 0);
};

const lists = [{ id: "tasks", name: "Tasks" }, { id: "home", name: "Home" }, { id: "work", name: "Work" }];
// First in the array = first on screen.
const state = (todos, activeListId) => ({
  lists,
  todos: todos.map((t, i) => ({ listId: activeListId, createdAt: NOW.getTime() - i * 60000, completedAt: t.done ? NOW.getTime() - i * 60000 : null, ...t })),
  settings: { activeListId, filter: "all", snoozeMin: 10 }
});

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "meowdo-promo-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars",
  "--lang=en-US", `--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  "about:blank"
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

let seq = 0;
let buf = "";
const pending = new Map();
chrome.stdio[4].on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let i;
  while ((i = buf.indexOf("\0")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
  chrome.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + "\0");
});

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { id: extId } = await cdp("Extensions.loadUnpacked", { path: ROOT });
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => cdp(method, params, sessionId);
  const evaluate = async (expr) => {
    const res = await send("Runtime.evaluate", { expression: `(async () => { const wait = () => new Promise(r => setTimeout(r, 200)); ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || "eval failed");
    return res.result.value;
  };
  const size = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: SCALE, mobile: false });
  const open = async (page, width, height) => {
    await size(width, height);
    await send("Page.navigate", { url: `chrome-extension://${extId}/${page}` });
    await sleep(600);
  };
  const shot = async (name) => {
    await evaluate(`document.activeElement.blur(); await wait();`);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(data, "base64"));
    console.log(`captured ${name}`);
  };
  const popup = async (s) => {
    await open("popup.html", 360, 600);
    await evaluate(`await chrome.storage.local.set({ tally: ${JSON.stringify(s)} });`);
    await open("popup.html", 360, 600);
  };
  // The toolbar popup is as tall as its content, up to 600px.
  const shotPopup = async (name) => {
    const height = await evaluate(`return Math.ceil(document.body.getBoundingClientRect().height);`);
    const cut = await evaluate(`const l = document.querySelector("#todo-list"); return l.scrollHeight > l.clientHeight;`);
    if (cut) throw new Error(`${name}: the list scrolls, so a task would be cut off`);
    if (height > 600) throw new Error(`${name}: the popup is ${height}px tall, but Chrome shows 600px at most`);
    await size(360, height);
    await shot(name);
  };
  const openEditor = (text) => evaluate(`
    [...document.querySelectorAll(".todo")].find(l => l.querySelector(".todo-text").textContent === ${JSON.stringify(text)})
      .querySelector(".remind, .remind-chip").click(); await wait();`);

  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `{
    const Real = Date, offset = ${NOW.getTime()} - Real.now();
    globalThis.Date = class extends Real {
      constructor(...a) { a.length ? super(...a) : super(Real.now() + offset); }
      static now() { return Real.now() + offset; }
    };
  }` });

  await popup(state([
    { id: "a1", text: "Email the vet about Luna's checkup", remindAt: at(0, 17) },
    { id: "a2", text: "Give Luna her vitamins", remindAt: at(0, 20), repeat: "daily" },
    { id: "a3", text: "Book flights for the weekend" },
    { id: "a4", text: "Renew gym membership", done: true },
    { id: "a5", text: "Water the plants", done: true },
    { id: "a6", text: "Fix the kitchen tap", listId: "home" },
    { id: "a7", text: "Send the monthly report", listId: "work" }
  ], "tasks"));
  await shotPopup("overview");

  await popup(state([
    { id: "b1", text: "Email the vet about Luna" },
    { id: "b2", text: "Buy cat food & litter", remindAt: at(0, 18) },
    { id: "b3", text: "Book flights for the weekend" }
  ], "tasks"));
  await openEditor("Email the vet about Luna");
  await shotPopup("reminder");

  await popup(state([
    { id: "c1", text: "Change the cat litter", remindAt: at(3, 10), repeat: "none" },
    { id: "c2", text: "Pay the rent", remindAt: at(0, 18), repeat: "monthly" }
  ], "home"));
  await openEditor("Change the cat litter");
  await evaluate(`
    const repeat = document.querySelector(".remind-repeat");
    repeat.value = "custom"; repeat.dispatchEvent(new Event("change"));
    document.querySelector(".remind-every input").value = "2";
    document.querySelector(".remind-every select").value = "week";
    document.querySelector(".remind-actions .btn.primary").click(); await wait();`);
  await openEditor("Change the cat litter");
  await shotPopup("repeat");

  // background.js opens this page in a 400×232 window, which leaves about 204px inside.
  await popup(state([
    { id: "d1", text: "Call the dentist", remindAt: NOW.getTime(), notified: true, listId: "tasks" },
    { id: "d2", text: "Water the plants", remindAt: at(3, 9, 41), repeat: "custom", repeatEvery: 3, repeatUnit: "day", listId: "home" }
  ], "tasks"));
  await open("alert.html?id=d1", 400, 204);
  await shot("alert-once");
  await open("alert.html?id=d2", 400, 204);
  await evaluate(`document.querySelector("#snooze-for").value = "60";`);
  await shot("alert-repeat");

  await popup(state([
    ...["Pay the rent", "Change the cat litter", "Water the plants", "Fix the kitchen tap"].map((text, i) => ({ id: "e" + i, text, listId: "home" })),
    ...["Send the monthly report", "Plan the team lunch", "Order new chairs"].map((text, i) => ({ id: "f" + i, text, listId: "work" })),
    ...["Call the dentist", "Email the vet about Luna", "Book flights for the weekend", "Renew gym membership", "Buy cat food & litter"].map((text, i) => ({ id: "g" + i, text }))
  ], "tasks"));
  await open("backup.html", 440, 636);
  await shot("backup");
}

let failed = false;
try {
  await main();
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  chrome.kill();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
