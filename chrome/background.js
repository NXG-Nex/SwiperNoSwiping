/* Skim Guard service worker for Chrome.
 * Chrome won't let an extension inspect a request and stop it, so the first defence is page-guard.js. This adds:
 *  - a network block to unknown sites while a page is red and a card was typed
 *  - an alert if a request carrying the card number was seen leaving anyway
 * Chrome stops this worker when idle, so its state is kept in storage.session: memory only, never on disk,
 * and not readable by web pages. Card numbers are dropped after 15 minutes. */
"use strict";
importScripts("rules.js", "check-message.js");
const R = SkimRules;
const CARD_TTL = 15 * 60 * 1000;
let tabs = {}, settings = { allow: {}, quiet: [] };

const ready = Promise.all([
  chrome.storage.session.get({ tabs: {} }).then((s) => { tabs = s.tabs; }),
  chrome.storage.local.get(settings).then((s) => { settings = s; })
]);
let saving = 0;
function remember() {
  if (!saving) saving = setTimeout(() => { saving = 0; chrome.storage.session.set({ tabs }); }, 50);
}
const save = () => chrome.storage.local.set(settings);

const newTab = () => ({ topUrl: "", topHost: "", frames: {}, events: {}, cards: {}, contacts: [], accepted: [], stripeImages: false });
const getTab = (id) => (tabs[id] = tabs[id] || newTab());
function clearPage(tab) { Object.assign(tab, { frames: {}, events: {}, contacts: [], accepted: [], stripeImages: false }); }
function liveCards(tab) {
  for (const c of Object.keys(tab.cards)) if (Date.now() - tab.cards[c].time > CARD_TTL) delete tab.cards[c];
  return Object.keys(tab.cards);
}
const typedHere = (tab) => liveCards(tab).some((c) => tab.cards[c].sites.includes(R.siteOf(tab.topHost)));
const allowedFor = (tab) => settings.allow[R.siteOf(tab.topHost)] || [];
const frames = (tab) => Object.values(tab.frames);
const hasCardForm = (tab) => frames(tab).some((f) => f.card);
const keyOf = (f) => f.id + "|" + (f.detail || "");

function describe(f) {
  if (f.id !== "card-sent") return R.describe(f);
  return { id: "card-leak", level: "danger", detail: f.detail, title: "Your card number may have been stolen",
    body: `Skim Guard saw it being sent to ${f.detail} and could not stop it. If that is not the shop's payment company, freeze your card now.` };
}
function findingsOf(tab) {
  const found = { ...tab.events };
  const list = frames(tab).map((f) => (f.card && tab.stripeImages ? { ...f, card: { ...f.card, stripeImages: true } } : f));
  for (const f of R.judge(tab.topHost, list)) {
    found[keyOf(f)] = f;
    if (typedHere(tab) && describe(f).level === "danger") tab.events[keyOf(f)] = f; // kept if the form removes itself
  }
  const rank = { danger: 0, caution: 1, info: 2 };
  return Object.values(found).map((f) => ({ ...describe(f), key: keyOf(f) })).sort((a, b) => rank[a.level] - rank[b.level]);
}
function statusOf(tab) {
  const findings = findingsOf(tab);
  const processors = [...new Set(frames(tab).flatMap((f) => f.processorCards || []))];
  return {
    kind: "status", findings, processors, contacts: tab.contacts, allowed: allowedFor(tab), topHost: tab.topHost,
    level: findings.length ? findings[0].level : "none",
    block: findings.some((f) => f.level === "danger" && !tab.accepted.includes(f.key)),
    quiet: settings.quiet.includes(R.siteOf(tab.topHost)),
    cardTyped: typedHere(tab) || findings.some((f) => f.id === "card-leak"),
    cardForm: hasCardForm(tab) || processors.length > 0
  };
}

const leaving = new Set(); // tabs that have started loading another page
const locked = {}; // tabId -> what is blocked now, so rules are only changed when needed
function lockdown(tabId, tab, status) {
  const on = !!tab && !leaving.has(tabId) && status.block && liveCards(tab).length > 0;
  const want = on ? JSON.stringify([tab.topHost, allowedFor(tab)]) : "";
  if ((locked[tabId] || "") === want && tabId in locked) return;
  locked[tabId] = want;
  chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [tabId],
    addRules: on ? [{
      id: tabId, priority: 1, action: { type: "block" },
      condition: {
        tabIds: [tabId], initiatorDomains: [tab.topHost], excludedRequestDomains: [...R.PROCESSORS, R.siteOf(tab.topHost), ...allowedFor(tab)],
        resourceTypes: ["xmlhttprequest", "ping", "image", "websocket", "sub_frame", "script", "stylesheet", "font", "media", "object", "other"]
      }
    }] : []
  }).catch((e) => console.warn("Skim Guard: network block", e.message));
}

function refresh(tabId) {
  const tab = tabs[tabId];
  if (!tab) return;
  const status = statusOf(tab), ignore = () => {};
  chrome.action.setBadgeText({ tabId, text: { danger: "!", caution: "?" }[status.level] || (status.cardForm ? "\u2713" : "") }).catch(ignore);
  chrome.action.setBadgeBackgroundColor({ tabId, color: { danger: "#b3261e", caution: "#8a5a00" }[status.level] || "#17633a" }).catch(ignore);
  chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" }).catch(ignore);
  chrome.tabs.sendMessage(tabId, status).catch(ignore);
  lockdown(tabId, tab, status);
  remember();
}
function addEvent(tabId, id, detail) {
  const f = { id, detail };
  getTab(tabId).events[keyOf(f)] = f;
  refresh(tabId);
}

function handle(msg, sender) {
  const fromPopup = (sender.url || "").startsWith(chrome.runtime.getURL("popup.html"));
  if (!isValidMessage(msg, fromPopup, sender)) return;
  const tabId = fromPopup ? msg.tabId : sender.tab.id;
  const tab = getTab(tabId), site = R.siteOf(tab.topHost);
  switch (msg.kind) {
    case "hello": leaving.delete(tabId); tab.topUrl = msg.url; tab.topHost = R.hostOf(msg.url); clearPage(tab); break;
    case "report": tab.frames[sender.frameId] = msg.report; if (sender.frameId === 0) tab.topUrl = msg.report.url; break;
    case "gone": delete tab.frames[sender.frameId]; break;
    case "finding": return addEvent(tabId, msg.id, msg.detail);
    case "card": {
      const sites = new Set((tab.cards[msg.digits] || { sites: [] }).sites).add(site);
      tab.cards[msg.digits] = { time: Date.now(), sites: [...sites] };
      break;
    }
    case "accept": tab.accepted.push(...findingsOf(tab).map((f) => f.key)); break;
    case "quiet": if (site && !settings.quiet.includes(site)) { settings.quiet.push(site); save(); } break;
    case "leave": chrome.tabs.goBack(tabId).catch(() => chrome.tabs.update(tabId, { url: "about:blank" })); return;
    // Loosening protection is only possible from the popup, which a web page can't reach.
    case "allow":
    case "disallow": { // isValidMessage already refused these from anywhere else
      const hosts = new Set(settings.allow[site] || []);
      if (msg.kind === "allow") { hosts.add(msg.host); delete tab.events["card-leak|" + msg.host]; delete tab.events["card-sent|" + msg.host]; } else hosts.delete(msg.host);
      settings.allow[site] = [...hosts];
      save();
      break;
    }
    case "get": return statusOf(tab);
  }
  refresh(tabId);
}
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  ready.then(() => reply(handle(msg, sender)));
  return true;
});

chrome.tabs.onRemoved.addListener((id) => ready.then(() => { lockdown(id, null); delete tabs[id]; delete locked[id]; remember(); }));
// Pages where extensions can't run never say hello. Forget the previous page there.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url) return;
  setTimeout(async () => {
    await ready;
    const tab = tabs[tabId];
    if (!tab || tab.topHost === R.hostOf(change.url)) return;
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (!now || now.url !== change.url) return;
    tab.topUrl = change.url; tab.topHost = "";
    clearPage(tab); refresh(tabId);
  }, 800);
});

// ---- Watching what leaves (Chrome allows looking, not stopping) ---------------------------------------

function bodyText(body) {
  if (!body) return "";
  if (body.formData) return Object.entries(body.formData).map(([k, v]) => k + "=" + v.join("&")).join("&");
  let out = "";
  for (const part of body.raw || []) {
    if (!part.bytes || out.length >= 262144) continue;
    const bytes = new Uint8Array(part.bytes, 0, Math.min(part.bytes.byteLength, 262144 - out.length));
    for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const stopped = new Set(); // requests our network block caught
chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (d.error !== "net::ERR_BLOCKED_BY_CLIENT") return;
  stopped.add(d.requestId);
  setTimeout(() => stopped.delete(d.requestId), 5000);
}, { urls: ["<all_urls>"] });

async function onRequest(d) {
  await ready;
  const host = R.hostOf(d.url), from = R.hostOf(d.initiator || "");
  let tabId = d.tabId;
  if (tabId < 0) tabId = Number(Object.keys(tabs).find((id) => Object.keys(tabs[id].cards).length && R.sameSite(tabs[id].topHost, from)) || -1);
  const tab = tabs[tabId];
  if (!tab || !tab.topHost || !host) return;
  if (d.type === "main_frame" && Object.keys(tab.cards).length) {
    // Leaving the page: lift the network block so it can't hit the next page's first requests.
    // If the page is still there afterwards, refresh puts the block back.
    leaving.add(tabId);
    lockdown(tabId, null);
    setTimeout(() => { if (leaving.delete(tabId)) refresh(tabId); }, 1500);
  }
  if (R.isProcessor(host)) {
    if (d.type === "image" && host === "js.stripe.com" && !R.isProcessor(from) && !tab.stripeImages) { tab.stripeImages = true; if (hasCardForm(tab)) refresh(tabId); }
    return;
  }
  if (R.isProcessor(from) || R.sameSite(host, tab.topHost) || allowedFor(tab).includes(host)) return;
  const text = d.url + "\n" + bodyText(d.requestBody);
  if (!liveCards(tab).length) {
    if (!hasCardForm(tab) || !R.hasAnyCard(text)) return;
    await wait(300); // the "card typed" message may still be on its way
  }
  if (liveCards(tab).some((c) => R.containsCard(text, c))) {
    await wait(400);
    addEvent(tabId, stopped.has(d.requestId) ? "card-leak" : "card-sent", host);
  } else if (/^(xmlhttprequest|ping|image|websocket)$/.test(d.type) && !tab.contacts.includes(host)) { tab.contacts.push(host); remember(); }
}
chrome.webRequest.onBeforeRequest.addListener((d) => { onRequest(d); }, { urls: ["<all_urls>"] }, ["requestBody"]);
