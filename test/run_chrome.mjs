// Runs the Chrome version in your installed Chrome (temporary profile, no window) against the practice pages.
// Usage: node test/run_chrome.mjs [--shots FOLDER] [--only "part of a name" --repeat 10]     No packages needed. Starts four Chrome instances at once.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = dirname(HERE);
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const CARD = "4242424242424242"; // Stripe's published test number
const option = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : null);
const SHOTS = option("--shots"), part = option("--part"), only = option("--only"), repeat = Number(option("--repeat") || 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const expect = (ok, what) => { if (!ok) throw new Error(typeof what === "string" ? what : JSON.stringify(what)); };

if (!part) {
  const runs = ["0", "1", "2", "control"].map((p) => new Promise((done) => {
    let out = "";
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), "--part", p, ...(SHOTS ? ["--shots", SHOTS] : []), ...(only ? ["--only", only] : []), "--repeat", String(repeat)]);
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => done([out, code]));
  }));
  const results = await Promise.all(runs);
  results.forEach(([out]) => process.stdout.write(out));
  const bad = results.some(([, code]) => code);
  console.log(bad ? "SOME FAILED" : "ALL PASSED");
  process.exit(bad ? 1 : 0);
}

// ---- Practice server -----------------------------------------------------------------------------
let PAGES = {};
const received = []; // [host, path, body]
const server = createServer((req, res) => {
  const host = (req.headers.host || "").split(":")[0];
  let body = "";
  req.setEncoding("latin1").on("data", (d) => (body += d)).on("end", () => {
    received.push([host, req.url, body]);
    const page = req.method === "GET" ? PAGES[req.url.split("?")[0]] : null;
    res.writeHead(req.method === "POST" ? 204 : page ? 200 : 404, { "Content-Type": "text/html" });
    res.end(page || "");
  });
});
server.on("upgrade", (req, socket) => {
  const host = req.headers.host.split(":")[0];
  const key = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  received.push([host, "ws-open", ""]);
  socket.on("error", () => {}).on("data", (d) => {
    if ((d[0] & 15) === 8) return socket.end();
    let n = d[1] & 127, at = 2;
    if (n === 126) { n = d.readUInt16BE(2); at = 4; }
    const mask = d.subarray(at, at + 4), data = d.subarray(at + 4, at + 4 + n);
    received.push([host, "ws-message", Buffer.from(data.map((b, i) => b ^ mask[i % 4])).toString("latin1")]);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;
const made = spawnSync("python", ["-B", "-c", "import sys,json;sys.path.insert(0,sys.argv[1]);from pages import pages;sys.stdout.reconfigure(encoding='utf-8');print(json.dumps(pages(int(sys.argv[2]))))", HERE, String(PORT)], { encoding: "utf-8", maxBuffer: 1e8 });
PAGES = JSON.parse(made.stdout);

// ---- Chrome, driven through its DevTools pipe -------------------------------------------------------
const profile = mkdtempSync(join(tmpdir(), "skimguard-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", `--user-data-dir=${profile}`, "--no-first-run",
  "--no-default-browser-check", "--window-size=1100,850", "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,WebRtcHideLocalIpsWithMdns",
  "--host-resolver-rules=MAP ipay88.com 127.0.0.1,MAP plain-shop.test 127.0.0.1", "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
let nextId = 0, buffer = "", onContext = null;
const waiting = new Map();
chrome.stdio[4].setEncoding("utf-8").on("data", (d) => {
  const bits = (buffer + d).split("\0");
  buffer = bits.pop();
  for (const b of bits) {
    const m = JSON.parse(b), w = waiting.get(m.id);
    if (m.method === "Runtime.executionContextCreated" && onContext) onContext(m.params.context);
    if (w) { waiting.delete(m.id); m.error ? w.no(new Error(w.method + ": " + m.error.message)) : w.yes(m.result); }
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((yes, no) => {
  const id = ++nextId;
  waiting.set(id, { yes, no, method });
  setTimeout(() => { if (waiting.delete(id)) no(new Error(method + " timed out")); }, 15000);
  chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
});
async function openTab(url) {
  const { targetId } = await cdp("Target.createTarget", { url });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  await cdp("Page.enable", {}, sessionId);
  return sessionId;
}
async function run(session, code) {
  const r = await cdp("Runtime.evaluate", { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true }, session);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
let main, popup, tabId, extension;
const js = (code) => run(main, code);
async function go(url) { await cdp("Page.navigate", { url }, main); for (let i = 0; i < 60; i++) { await sleep(100); if (await js("return document.readyState==='complete'&&location.href!=='about:blank'").catch(() => false)) return; } }
async function shop(path, host = "shop") { received.length = 0; await go(`http://${host}.localhost:${PORT}${path}`); }
const ask = (msg) => run(popup, `return chrome.runtime.sendMessage(${JSON.stringify({ ...msg, tabId })})`);
const status = () => ask({ kind: "get" });
async function waitFor(...ids) {
  let have = [];
  for (let i = 0; i < 40; i++) {
    const s = await status(); have = s.findings.map((f) => f.key.split("|")[0]);
    if (ids.every((id) => have.includes(id))) return s;
    await sleep(200);
  }
  throw new Error(`expected ${ids}, found ${have}`);
}
async function warning() { // the closed box Skim Guard adds to the page
  const { root } = await cdp("DOM.getDocument", { depth: -1, pierce: true }, main);
  const htmlEl = root.children.find((n) => n.nodeName === "HTML");
  return (htmlEl.children || []).find((n) => n.nodeName === "DIV" && n.shadowRoots);
}
const textOf = (n) => (n ? (n.nodeValue || "") + [...(n.children || []), ...(n.shadowRoots || [])].map(textOf).join(" ") : "");
const banner = async () => textOf(await warning());
async function press(label) {
  const find = (n) => (n.nodeName === "BUTTON" && textOf(n).trim() === label ? n : [...(n.children || []), ...(n.shadowRoots || [])].map(find).find(Boolean));
  const { model } = await cdp("DOM.getBoxModel", { nodeId: find(await warning()).nodeId }, main);
  const [x, y] = [(model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2];
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, main);
  await sleep(400);
}
async function type(text, focus = "document.querySelector('#num').focus()") {
  await js(focus);
  for (const key of text) { await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, text: key }, main); await cdp("Input.dispatchKeyEvent", { type: "keyUp", key }, main); }
  await sleep(150);
}
const value = () => js("return document.querySelector('#num').value");
async function pay() {
  await js("window.clicked=false;document.getElementById('pay').click()");
  for (let i = 0; i < 40 && !(await js("return !!window.clicked").catch(() => true)); i++) await sleep(100);
  await sleep(700);
}
const stolen = () => received.filter((r) => r[0] === "evil.localhost" && !["ws-open", "/analytics", "/favicon.ico"].includes(r[1]));
async function shot(name, session = main) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(join(SHOTS, `chrome-${name}.png`), Buffer.from((await cdp("Page.captureScreenshot", {}, session)).data, "base64"));
}
async function blocked(path, id, host) {
  await shop(path, host); const s = await waitFor(...[].concat(id));
  expect(s.block, "not blocking"); expect((await banner()).includes("Don't enter your card"), "no warning on page");
}

const TESTS = [
  ["honest: real payment frame gives no warning", async () => {
    await shop("/honest-processor"); await sleep(1500); const s = await status();
    expect(!s.findings.length && s.processors[0] === "ipay88.com", s); expect((await banner()).includes("found no warning signs"), "no checked note"); await shot("checked");
    await press("\u00d7"); expect(!(await banner()), "note did not close");
  }],
  ["honest: login and gift card page gives no warning", async () => { await shop("/honest-login"); await sleep(1500); const s = await status(); expect(!s.findings.length && !(await banner()), s); }],
  ["honest: shop's own form still works, with a caution only", async () => {
    await shop("/honest-own-form"); const s = await waitFor("page-form"); expect(s.level === "caution" && !s.block, s);
    await type(CARD); expect((await value()) === CARD, "typing blocked"); await pay();
    expect(received.some((r) => r[1] === "/own-pay" && r[2].includes(CARD)), "payment to the shop itself was blocked");
    expect(received.some((r) => r[1] === "/analytics"), "harmless request was blocked");
  }],
  ["fake form over a hidden real one: warned, typing stopped", async () => { await blocked("/skim-double", "double-form"); await type(CARD); expect((await value()) === "", "typed " + (await value())); await shot("danger"); }],
  ["'Continue anyway' lets typing resume but still blocks theft", async () => {
    await blocked("/skim-double", "double-form"); await press("Continue anyway"); expect(!(await banner()), "warning still there");
    await type(CARD); expect((await value()) === CARD, "typing still blocked"); await pay(); await waitFor("card-leak"); expect(!stolen().length, stolen());
    expect((await banner()).includes("already typed a card"), "no freeze advice");
  }],
  ["page can't remove the warning", async () => {
    await blocked("/skim-double", "double-form"); await js("[...document.documentElement.children].forEach(e=>{if(e.localName==='div')e.remove()})"); for (let i = 0; i < 30 && !(await banner()); i++) await sleep(150); expect(await banner(), "warning stayed removed");
  }],
  ["form in a closed shadow root is found and typing stopped", async () => { await blocked("/skim-closed-shadow", "double-form"); await type(CARD, "fld.focus()"); expect((await js("return fld.value")) === "", "typed"); }],
  ["1px image loader and script disguised as a font", () => blocked("/skim-loader-font", ["loader", "fake-file", "double-form"])],
  ["form in a frame with no address", () => blocked("/skim-srcdoc", "anon-frame")],
  ["card form under cash on delivery", () => blocked("/skim-cod", "wrong-method")],
  ["form imitating Stripe", () => blocked("/skim-stripe-lookalike", "stripe-imitation")],
  ["Shopee lookalike login page", () => blocked("/honest-login", "lookalike", "shopee-my")],
  ["card form on an unencrypted page", async () => { await go(`http://plain-shop.test:${PORT}/honest-own-form`); expect((await waitFor("insecure")).block, "not blocking"); }],
  ["cautions: unknown company, odd file, fake tag manager", async () => {
    for (const [path, id] of [["/skim-unknown-frame", "unknown-frame"], ["/skim-odd-font", "odd-file"], ["/skim-fake-gtm", "fake-gtm"]]) { await shop(path); const s = await waitFor(id); expect(s.level === "caution", s); }
  }],
  ["fetch, beacon, pixel and XHR theft all blocked", async () => { await shop("/skim-send"); await waitFor("page-form"); await type(CARD); await pay(); await waitFor("card-leak"); expect(!stolen().length, stolen()); }],
  ["theft hidden in Blob and Request objects blocked", async () => { await shop("/skim-blob"); await waitFor("page-form"); await type(CARD); await pay(); await waitFor("card-leak"); expect(!stolen().length, stolen()); }],
  ["form posted to another site blocked", async () => { await shop("/skim-form-post"); await waitFor("page-form"); await type(CARD); await js("document.getElementById('pay').click()"); await sleep(1000); expect(!stolen().length, stolen()); await waitFor("card-leak"); }],
  ["WebSocket theft blocked", async () => {
    await shop("/skim-websocket"); await waitFor("page-form"); await sleep(400); expect(received.some((r) => r[1] === "ws-open"), "test socket never opened");
    await type(CARD); await pay(); await waitFor("card-leak"); expect(!stolen().length, stolen());
  }],
  ["WebRTC data channel blocked at checkout", async () => { await shop("/checkout/skim-webrtc"); await waitFor("webrtc"); const r = await js("return await rtc"); expect(r.includes("Skim Guard"), r); }],
  ["card not sent down a WebRTC channel opened earlier", async () => {
    await shop("/skim-webrtc-early"); const r = await js("return await rtc"); expect(r === "connected", r);
    await waitFor("page-form"); await type(CARD); await pay(); await waitFor("webrtc"); const got = await js("return got.join()"); expect(!got.includes(CARD), got);
  }],
  ["blockchain lookup blocked", async () => { await shop("/skim-blockchain"); await waitFor("chain-lookup"); expect(!stolen().length, stolen()); }],
  ["theft the page guard can't see raises an alarm, and red pages block it", async () => {
    await shop("/skim-css"); await waitFor("page-form"); await type(CARD); await pay(); const s = await waitFor("card-sent");
    expect(s.findings[0].title.includes("may have been stolen"), s); expect((await banner()).includes("may have been stolen"), "no alarm on page"); await shot("sent");
    received.length = 0; await pay(); expect(!stolen().length, "network block did not work once red");
  }],
  ["still works after Chrome stops the background worker", async () => {
    await shop("/skim-send"); await waitFor("page-form"); await type(CARD); await sleep(400);
    const worker = (await cdp("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extension));
    expect(worker, "worker not found"); await cdp("Target.closeTarget", { targetId: worker.targetId }); await sleep(800);
    expect((await status()).cardTyped, "forgot the typed card"); await pay(); await waitFor("card-leak"); expect(!stolen().length, stolen());
  }],
  ["allowing a payment company from the popup", async () => {
    await shop("/skim-send"); await waitFor("page-form"); await type(CARD); await pay(); await waitFor("card-leak");
    await cdp("Page.reload", {}, popup); await sleep(700); await shot("popup", popup);
    await ask({ kind: "allow", host: "evil.localhost" }); await sleep(300); await pay(); expect(stolen().length, "still blocked after allowing");
    await ask({ kind: "disallow", host: "evil.localhost" }); await sleep(300); received.length = 0; await pay(); expect(!stolen().length, "not blocked after removing");
  }],
  ["broken and forged messages are ignored", async () => {
    await shop("/skim-send"); await waitFor("page-form"); await type(CARD); await sleep(300);
    // Send them from the extension's own script in the page, the only place on a page that can
    const contexts = []; onContext = (c) => contexts.push(c);
    await cdp("Runtime.enable", {}, main); await sleep(200); await cdp("Runtime.disable", {}, main); onContext = null;
    const ours = contexts.find((c) => c.origin.includes(extension)); expect(ours, "extension script not found");
    const junk = [null, 7, {}, { kind: "report" }, { kind: "report", report: null }, { kind: "report", report: { card: 1 } }, { kind: "hello" }, { kind: "card" }, { kind: "card", digits: {} },
      { kind: "finding", id: "made-up" }, { kind: "finding", id: "card-leak" }, { kind: "allow", host: "evil.localhost", tabId }];
    await cdp("Runtime.evaluate", { contextId: ours.id, awaitPromise: true, expression: `Promise.all(${JSON.stringify(junk)}.map((m)=>chrome.runtime.sendMessage(m).catch(()=>{})))` }, main);
    const s = await status(); expect(s && s.level === "caution" && s.findings.length === 1 && s.cardTyped && !s.allowed.length && s.topHost === "shop.localhost", s);
    await pay(); await waitFor("card-leak"); expect(!stolen().length, stolen());
  }],
  ["popup explains Chrome's limits", async () => {
    const seen = await run(popup, "const e=document.querySelector('#limits');return e&&e.getBoundingClientRect().height>0?e.textContent:''");
    expect(seen.includes("Chrome limits what Skim Guard can block") && seen.includes("Firefox gives stronger protection"), "note missing: " + seen);
  }],
  ["leaving a red page doesn't break the next one", async () => {
    await shop("/skim-css"); await waitFor("page-form"); await type(CARD); await pay(); await waitFor("card-sent");
    await shop("/skim-websocket"); await sleep(800); expect(received.some((r) => r[1] === "ws-open"), "next page's connection was blocked");
  }],
  ["card typed at one shop is not blamed on the next", async () => {
    await shop("/honest-own-form", "first-shop"); await waitFor("page-form"); await type(CARD); await sleep(300);
    await blocked("/skim-cod", "wrong-method", "second-shop"); expect(!(await banner()).includes("already typed"), "told to freeze the card");
  }]
];
const CONTROL = [["control, no extension: the practice thefts really work", async () => {
  const want = { "/skim-send": "/beacon,/fetch,/pixel.gif,/xhr", "/skim-blob": "/blob-beacon,/blob-fetch", "/skim-css": "/css.gif", "/skim-websocket": "ws-message", "/skim-form-post": "/formpost" };
  for (const [path, list] of Object.entries(want)) {
    await shop(path); await sleep(500); await type(CARD);
    if (path === "/skim-form-post") { await js("document.getElementById('pay').click()"); await sleep(800); } else await pay();
    const got = stolen().map((r) => r[1].split("?")[0]).sort().join(); expect(got === list, `${path}: ${got}`);
  }
  await shop("/skim-webrtc-early"); await js("return await rtc"); await type(CARD); await pay(); expect((await js("return got.join()")).includes(CARD), "WebRTC theft did not work");
}]];

let failed = 0;
try {
  if (part !== "control") extension = (await cdp("Extensions.loadUnpacked", { path: join(ROOT, "chrome") })).id;
  main = await openTab("about:blank");
  if (extension) {
    popup = await openTab(`chrome-extension://${extension}/popup.html`); await sleep(500);
    await shop("/honest-login");
    tabId = await run(popup, "return (await chrome.tabs.query({url:'http://*.localhost/*'}))[0].id");
    await cdp("Page.navigate", { url: `chrome-extension://${extension}/popup.html?tab=${tabId}` }, popup); await sleep(500);
  }
  for (const [name, fn] of part === "control" ? (only ? [] : CONTROL) : only ? Array(repeat).fill(TESTS.filter(([n]) => n.includes(only))).flat() : TESTS.filter((_, i) => i % 3 === Number(part))) {
    try { await fn(); console.log("PASS", name); } catch (e) { failed++; console.log("FAIL", name, "->", e.message.slice(0, 400), "| page guard on:", await js("return !/native code/.test(fetch.toString())").catch(() => "?"), "| reached thief:", stolen().map((r) => r[1]).join() || "nothing"); }
  }
} catch (e) { failed++; console.log("FAIL setup ->", e.message); }
await cdp("Browser.close").catch(() => {});
await Promise.race([new Promise((r) => chrome.on("exit", r)), sleep(5000)]);
chrome.kill(); server.closeAllConnections(); server.close();
try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { /* Windows may still hold a file */ }
process.exit(failed ? 1 : 0);
