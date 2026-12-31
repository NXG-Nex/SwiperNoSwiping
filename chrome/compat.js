/* Lets the Firefox content script run unchanged in Chrome.
 * Firefox can wrap a page's functions from outside. Chrome can't, so page-guard.js does it inside the page
 * and asks this script what to do. Card numbers and decisions stay here, where the page can't see them. */
"use strict";
(function () {
  const ALLOWED = {}, cards = new Set();
  let status = { allowed: [], topHost: "" };

  const send = (msg) => {
    if (msg.kind === "card") cards.add(msg.digits);
    try { return chrome.runtime.sendMessage(msg); } catch (e) { return Promise.resolve(); } // extension was reloaded
  };
  // Handed to content.js privately (see build.py). It must not be a global called "browser": Chrome has its own
  // and sometimes puts it back while the page is open, even over a locked one. The guard would then never
  // hear which card number to protect.
  globalThis.skimBrowser = {
    runtime: {
      sendMessage: send,
      onMessage: { addListener: (fn) => chrome.runtime.onMessage.addListener((msg) => { if (msg.kind === "status") status = msg; fn(msg); }) }
    }
  };
  Object.defineProperty(HTMLElement.prototype, "openOrClosedShadowRoot", { configurable: true, get() { return chrome.dom.openOrClosedShadowRoot(this); } });

  // Stand-ins for the page's classes. content.js "replaces" their functions, which gives us its checks to call.
  const standIn = (name) => ({ prototype: { [name]: () => ALLOWED } });
  const page = {
    RTCPeerConnection: standIn("setRemoteDescription"), RTCDataChannel: standIn("send"), WebSocket: standIn("send"),
    Promise: { reject: () => undefined }, Error
  };
  window.wrappedJSObject = page;
  globalThis.XPCNativeWrapper = { unwrap: (x) => x };
  globalThis.exportFunction = (fn, proto) => { proto.check = fn; arm(); };
  const blocks = (cls, self, arg) => { const check = page[cls].prototype.check; return !!check && check.call(self, arg) !== ALLOWED; };

  // A request the page is about to make. Returns true to stop it.
  function stopRequest(url, text) {
    const R = SkimRules, to = R.hostOf(url);
    if (!to || R.isProcessor(to) || R.sameSite(to, status.topHost || location.hostname) || status.allowed.includes(to)) return false;
    if (/"eth_call"/.test(text)) { send({ kind: "finding", id: "chain-lookup", detail: to }).catch(() => {}); return true; }
    if (![...cards].some((c) => R.containsCard(url + "\n" + text, c))) return false;
    send({ kind: "finding", id: "card-leak", detail: to }).catch(() => {});
    return true;
  }

  // ---- Private line to page-guard.js. The name is random and agreed before any page script runs. ----
  const secret = "sg" + crypto.getRandomValues(new Uint32Array(4)).join("");
  const say = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  let agreed = false, armed = false;
  window.addEventListener(secret + "ok", () => { agreed = true; if (armed) say(secret + "arm"); }, { once: true });
  const hello = () => { if (!agreed) say("skimguard-hello", secret); };
  window.addEventListener("skimguard-ready", hello, { once: true });
  hello();
  function arm() { if (!armed) { armed = true; say(secret + "arm"); } }

  window.addEventListener(secret + "ask", (e) => {
    let stop = false;
    try {
      const q = JSON.parse(e.detail);
      if (q.kind === "request") stop = stopRequest(q.url, q.text);
      else if (q.kind === "ws-send") stop = blocks("WebSocket", { url: q.url }, q.text);
      else if (q.kind === "rtc-remote") stop = blocks("RTCPeerConnection", {}, { sdp: q.text });
      else if (q.kind === "rtc-send") stop = blocks("RTCDataChannel", {}, "");
    } catch (err) { /* unreadable: let it through */ }
    say(secret + "answer", stop ? "1" : "0");
  });

  window.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !cards.size) return;
    const button = e.submitter;
    const text = new URLSearchParams([...new FormData(form)].map(([k, v]) => [k, String(v)])).toString();
    if (stopRequest(button && button.hasAttribute("formaction") ? button.formAction : new URL(form.getAttribute("action") || "", document.baseURI).href, text)) {
      e.preventDefault(); e.stopImmediatePropagation();
    }
  }, true);
})();
