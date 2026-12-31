/* Skim Guard background page.
 * Combines what each frame reports, and blocks requests that carry the card number away.
 * Typed card numbers are held in memory only, for at most 15 minutes. They are never saved or sent. */
"use strict";
const R = SkimRules;
const CARD_TTL = 15 * 60 * 1000;
const tabs = new Map();
let settings = { allow: {}, quiet: [], keepTheme: "" }; // allow: {shopSite: [host]}, quiet: [shopSite]

const settingsReady = browser.storage.local.get(settings).then((s) => { settings = s; });
const save = () => browser.storage.local.set(settings);

const newTab = () => ({ topUrl: "", topHost: "", frames: new Map(), events: new Map(), cards: new Map(), contacts: new Set(), accepted: new Set(), stripeImages: false });
function getTab(id) {
  if (!tabs.has(id)) tabs.set(id, newTab());
  return tabs.get(id);
}
function liveCards(tab) {
  for (const [card, { time }] of tab.cards) if (Date.now() - time > CARD_TTL) tab.cards.delete(card);
  return [...tab.cards.keys()];
}
// Cards stay guarded after moving to another shop, but only the shop where one was typed may be blamed for it.
const typedHere = (tab) => { const site = R.siteOf(tab.topHost); return liveCards(tab).some((c) => tab.cards.get(c).sites.has(site)); };
const allowedFor = (tab) => settings.allow[R.siteOf(tab.topHost)] || [];
const hasCardForm = (tab) => [...tab.frames.values()].some((f) => f.card);
const keyOf = (f) => f.id + "|" + (f.detail || "");

function findingsOf(tab) {
  const frames = [...tab.frames.values()].map((f) =>
    f.card && tab.stripeImages ? { ...f, card: { ...f.card, stripeImages: true } } : f);
  const found = new Map(tab.events);
  for (const f of R.judge(tab.topHost, frames)) {
    found.set(keyOf(f), f);
    // Skimmers remove their form after use. Keep the warning if a card was already typed.
    if (typedHere(tab) && R.describe(f).level === "danger") tab.events.set(keyOf(f), f);
  }
  const rank = { danger: 0, caution: 1, info: 2 };
  return [...found.values()].map((f) => ({ ...R.describe(f), key: keyOf(f) })).sort((a, b) => rank[a.level] - rank[b.level]);
}

function statusOf(tab) {
  const findings = findingsOf(tab);
  return {
    kind: "status", findings,
    level: findings.length ? findings[0].level : "none",
    block: findings.some((f) => f.level === "danger" && !tab.accepted.has(f.key)),
    quiet: settings.quiet.includes(R.siteOf(tab.topHost)),
    cardTyped: typedHere(tab) || findings.some((f) => f.id === "card-leak"),
    cardForm: hasCardForm(tab) || [...tab.frames.values()].some((f) => (f.processorCards || []).length),
    processors: [...new Set([...tab.frames.values()].flatMap((f) => f.processorCards || []))],
    contacts: [...tab.contacts], allowed: allowedFor(tab), topHost: tab.topHost, otherTheme
  };
}

function refresh(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  const status = statusOf(tab);
  const ignore = () => {};
  browser.browserAction.setBadgeText({ tabId, text: { danger: "!", caution: "?" }[status.level] || (status.cardForm ? "\u2713" : "") }).catch(ignore);
  browser.browserAction.setBadgeBackgroundColor({ tabId, color: { danger: "#b3261e", caution: "#8a5a00" }[status.level] || "#17633a" }).catch(ignore);
  browser.tabs.sendMessage(tabId, status).catch(ignore);
  colourBar(tabId);
}

// ---- Address bar colour: green = checked, orange = take care, red = danger -------------------------
// Firefox can only do this by replacing the theme, and afterwards it can only bring back its standard
// "System theme". A custom theme would be lost until restart, so those are never touched.
// Not available on Android.

const BAR = { danger: [224, 52, 43], caution: [240, 138, 0], checked: [31, 168, 90] };
const LOOK = { // close match of the System theme, which doesn't reveal its colours
  dark: { frame: "#33283f", tab_background_text: "#fbfaff", tab_selected: "#564b62", toolbar: "#292031", toolbar_text: "#fbfaff", toolbar_field: [31, 24, 38], toolbar_field_text: "#fbfaff", popup: "#33283f", popup_text: "#fbfaff" },
  light: { frame: "#e9e6f2", tab_background_text: "#15141a", tab_selected: "#ffffff", toolbar: "#f7f5fb", toolbar_text: "#15141a", toolbar_field: [255, 255, 255], toolbar_field_text: "#15141a", popup: "#ffffff", popup_text: "#15141a" }
};
const coloured = new Map(); // windowId -> {name of the colour now showing, chosen built-in theme}
let otherTheme = false;

const systemScheme = () => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function paint(windowId) {
  const [active] = await browser.tabs.query({ active: true, windowId });
  const tab = active && tabs.get(active.id);
  const s = tab && statusOf(tab);
  const name = !s ? "" : BAR[s.level] ? s.level : s.cardForm ? "checked" : "";
  const showing = coloured.get(windowId);
  if (name === (showing ? showing.name : "")) return;
  if (!name) return restore(windowId, showing.chosen);

  let chosen = showing && showing.chosen; // "dark" or "light" if one of Firefox's built-in themes was picked
  if (!showing) {
    const now = await browser.theme.getCurrent(windowId);
    chosen = (now.properties || {}).color_scheme || null;
    const custom = [now.colors, now.images, { ...now.properties, color_scheme: null }].some((part) => part && Object.values(part).some((v) => v !== null));
    otherTheme = custom || (!!chosen && settings.keepTheme === chosen);
    if (otherTheme) return;
  }
  const scheme = chosen === "dark" || chosen === "light" ? chosen : systemScheme();
  const colour = BAR[name];
  const field = LOOK[scheme].toolbar_field.map((c, i) => Math.round(c * 0.8 + colour[i] * 0.2));
  coloured.set(windowId, { name, chosen });
  await browser.theme.update(windowId, {
    colors: { ...LOOK[scheme], toolbar_field: field, toolbar_field_focus: field, toolbar_field_border: colour, toolbar_field_border_focus: colour },
    properties: { color_scheme: scheme }
  });
}

// Firefox goes back to its System theme. That looks the same as the built-in Dark or Light theme, unless
// the computer is set to the opposite. Then keep a matching look until restart, and don't colour again.
async function restore(windowId, chosen) {
  coloured.delete(windowId);
  await browser.theme.reset(windowId);
  if (chosen !== "dark" && chosen !== "light") return;
  await pause(150);
  if (systemScheme() === chosen) return;
  settings.keepTheme = chosen;
  save();
  await browser.theme.update(windowId, { colors: LOOK[chosen], properties: { color_scheme: chosen } });
}
// The person picked another theme while the bar was coloured. It has replaced ours: leave it alone.
if (browser.theme && browser.theme.onUpdated) browser.theme.onUpdated.addListener(({ windowId }) => { if (windowId === undefined) coloured.clear(); });
let painting = Promise.resolve(); // one at a time, so a slow update can't overwrite a newer one
function colourWindow(windowId) {
  if (browser.theme && browser.theme.update) painting = painting.then(() => paint(windowId)).catch((e) => console.warn("Skim Guard: address bar colour", e.message));
}
function colourBar(tabId) {
  browser.tabs.get(tabId).then((t) => { if (t.active) colourWindow(t.windowId); }).catch(() => {});
}
browser.tabs.onActivated.addListener(({ windowId }) => colourWindow(windowId));
if (browser.windows) browser.windows.onRemoved.addListener((id) => coloured.delete(id));

function clearPage(tab) {
  tab.frames.clear(); tab.events.clear(); tab.accepted.clear(); tab.contacts.clear();
  tab.stripeImages = false;
}
// Pages where extensions can't run, like about:home, never say hello. Forget the previous page there.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url || !tabs.has(tabId)) return;
  setTimeout(() => {
    const tab = tabs.get(tabId);
    if (!tab || tab.topHost === R.hostOf(change.url)) return;
    browser.tabs.get(tabId).then((t) => {
      if (t.url !== change.url) return;
      tab.topUrl = change.url; tab.topHost = "";
      clearPage(tab); refresh(tabId);
    }).catch(() => {});
  }, 800);
});

function addEvent(tabId, id, detail) {
  const f = { id, detail };
  getTab(tabId).events.set(keyOf(f), f);
  refresh(tabId);
}

browser.runtime.onMessage.addListener(async (msg, sender) => {
  await settingsReady;
  const fromPopup = (sender.url || "").startsWith(browser.runtime.getURL("popup.html"));
  const tabId = fromPopup ? msg.tabId : sender.tab.id;
  const tab = getTab(tabId);
  switch (msg.kind) {
    case "hello": // a new page in the top frame
      tab.topUrl = msg.url;
      tab.topHost = R.hostOf(msg.url);
      clearPage(tab);
      refresh(tabId);
      break;
    case "report":
      tab.frames.set(sender.frameId, msg.report);
      if (sender.frameId === 0) tab.topUrl = msg.report.url;
      refresh(tabId);
      break;
    case "gone": if (tab.frames.delete(sender.frameId)) refresh(tabId); break;
    case "finding": addEvent(tabId, msg.id, msg.detail); break;
    case "card": {
      const sites = (tab.cards.get(msg.digits) || { sites: new Set() }).sites.add(R.siteOf(tab.topHost));
      tab.cards.set(msg.digits, { time: Date.now(), sites });
      refresh(tabId);
      break;
    }
    case "accept": for (const f of findingsOf(tab)) tab.accepted.add(f.key); refresh(tabId); break;
    case "quiet": {
      const site = R.siteOf(tab.topHost);
      if (site && !settings.quiet.includes(site)) { settings.quiet.push(site); save(); }
      refresh(tabId);
      break;
    }
    case "leave": browser.tabs.goBack(tabId).catch(() => browser.tabs.update(tabId, { url: "about:blank" })); break;
    // Loosening protection is only possible from the popup, which a web page can't reach.
    case "allow":
    case "disallow": {
      if (!fromPopup) break;
      const site = R.siteOf(tab.topHost);
      const hosts = new Set(settings.allow[site] || []);
      if (msg.kind === "allow") { hosts.add(msg.host); tab.events.delete("card-leak|" + msg.host); } else hosts.delete(msg.host);
      settings.allow[site] = [...hosts];
      save(); refresh(tabId);
      break;
    }
    case "get": return statusOf(tab);
  }
});

browser.tabs.onRemoved.addListener((id) => tabs.delete(id));

function bodyText(body) {
  if (!body) return "";
  if (body.formData) return Object.entries(body.formData).map(([k, v]) => k + "=" + v.join("&")).join("&");
  let out = "";
  for (const part of body.raw || []) {
    if (!part.bytes) continue;
    const bytes = new Uint8Array(part.bytes, 0, Math.min(part.bytes.byteLength, 262144 - out.length));
    for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
    if (out.length >= 262144) break;
  }
  return out;
}

function onRequest(d) {
  const host = R.hostOf(d.url);
  const from = R.hostOf(d.documentUrl || d.originUrl || "");
  let tabId = d.tabId;
  if (tabId < 0) { // service worker: match it to an open tab of the same site
    const hit = [...tabs].find(([, t]) => t.cards.size && R.sameSite(t.topHost, from));
    if (!hit) return;
    tabId = hit[0];
  }
  const tab = tabs.get(tabId);
  if (!tab || !tab.topHost || !host) return;

  if (R.isProcessor(host)) {
    if (d.type === "image" && host === "js.stripe.com" && !R.isProcessor(from) && !tab.stripeImages) {
      tab.stripeImages = true;
      if (hasCardForm(tab)) refresh(tabId);
    }
    return;
  }
  if (R.isProcessor(from) || R.sameSite(host, tab.topHost) || allowedFor(tab).includes(host)) return;

  const cards = liveCards(tab);
  const cardForm = hasCardForm(tab);
  if (!cards.length && !cardForm && !R.isCheckoutUrl(tab.topUrl)) return;

  const body = bodyText(d.requestBody);
  if (/"eth_call"/.test(body)) {
    addEvent(tabId, "chain-lookup", host);
    return { cancel: true };
  }
  const text = d.url + "\n" + body;
  const leaks = () => {
    if (!liveCards(tab).some((c) => R.containsCard(text, c))) return false;
    addEvent(tabId, "card-leak", host);
    return true;
  };
  if (leaks()) return { cancel: true };
  if (cards.length && /^(xmlhttprequest|beacon|ping|image|websocket)$/.test(d.type)) tab.contacts.add(host);
  // The request can overtake the content script's "card typed" message. Wait briefly and look again.
  if (cardForm && R.hasAnyCard(text)) {
    return new Promise((done) => setTimeout(() => done({ cancel: leaks() }), 250));
  }
}

browser.webRequest.onBeforeRequest.addListener(onRequest, { urls: ["<all_urls>"] }, ["blocking", "requestBody"]);
