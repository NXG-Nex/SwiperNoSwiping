(function (browser) {
/* Skim Guard content script. Runs in every frame before the page's own scripts. */
"use strict";
(function () {
  const R = SkimRules;
  if (!/html/.test(document.contentType)) return;

  const isTop = window === window.top;
  const noAddress = /^(about|blob|data):$/.test(location.protocol);
  const host = noAddress ? R.hostOf(window.origin) : location.hostname;
  const send = (msg) => browser.runtime.sendMessage(msg).catch(() => {});

  if (isTop) send({ kind: "hello", url: location.href });
  if (R.isProcessor(host)) return; // never look inside a payment company's own frame

  let status = { level: "none", block: false, findings: [], allowed: [], topHost: "" };
  const typedCards = new Set();
  let typedInUnknownForm = false;
  let lastReport = "";

  // ---- Guard: stop typing into card fields while a danger warning is open -------------------

  function describeField(el) {
    const labels = el.labels ? [...el.labels].map((l) => l.textContent.trim().slice(0, 80)) : [];
    return {
      autocomplete: el.getAttribute("autocomplete"),
      text: [el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.title, ...labels].filter(Boolean).join(" ; ")
    };
  }
  const isField = (el) => el && (el.localName === "select" || (el.localName === "input" && !/^(hidden|checkbox|radio|submit|button|image|file|range|color|search)$/.test(el.type)));
  // Some shops draw the label as separate text next to the field. Use it if the field is alone in its box.
  function nearbyText(el) {
    let text = "";
    for (let box = el.parentElement, i = 0; box && i < 4; box = box.parentElement, i++) {
      if (box.querySelectorAll("input:not([type=hidden]),select").length > 1) break;
      const t = box.textContent.trim();
      if (t.length > 80) break;
      text = t;
    }
    return text;
  }
  const kindOf = (el) => (isField(el) ? R.fieldKind(describeField(el)) || R.fieldKind({ text: nearbyText(el) }) : null);

  // The number in this field, or across a row of four-digit boxes.
  function cardIn(el) {
    const own = el.value.replace(/[\s-]/g, "");
    if (R.isCardNumber(own)) return own;
    if (el.maxLength > 0 && el.maxLength <= 6) {
      const boxes = [...(el.form || el.getRootNode()).querySelectorAll("input")].filter((i) => i.maxLength > 0 && i.maxLength <= 6);
      const joined = boxes.map((i) => i.value).join("");
      for (const n of [16, 15]) {
        for (let i = 0; i + n <= joined.length; i++) if (/^\d+$/.test(joined.slice(i, i + n)) && R.isCardNumber(joined.slice(i, i + n))) return joined.slice(i, i + n);
      }
    }
    return null;
  }

  function onType(ev) {
    const el = ev.composedPath()[0];
    if (!isField(el)) return;
    if (status.block && (kindOf(el) || cardIn(el))) {
      const inserts = !ev.type.startsWith("key") || (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey);
      if (inserts) {
        ev.stopImmediatePropagation();
        if (ev.cancelable) ev.preventDefault();
        if (ev.type === "input" || ev.type === "change") el.value = "";
        banner.show(true);
      }
      return;
    }
    if (ev.type !== "input" && ev.type !== "change") return;
    const card = cardIn(el);
    if (card && !typedCards.has(card)) {
      typedCards.add(card);
      if (!findCardForm()) typedInUnknownForm = true;
      watchChannels();
      send({ kind: "card", digits: card });
      scan();
    }
  }
  const guarded = new WeakSet();
  function guard(target) {
    if (guarded.has(target)) return;
    guarded.add(target);
    for (const type of ["keydown", "keypress", "keyup", "beforeinput", "paste", "input", "change"]) target.addEventListener(type, onType, true);
  }
  guard(window);

  // ---- Scan: what card forms are here? ---------------------------------------------------------

  // The document plus every shadow root, including closed ones, which only an extension can open.
  let roots = [document];
  function findRoots() {
    const found = [document];
    for (let i = 0; i < found.length && found.length < 200; i++) {
      const walk = document.createTreeWalker(found[i], NodeFilter.SHOW_ELEMENT);
      for (let n = walk.nextNode(), count = 0; n && count < 30000; n = walk.nextNode(), count++) {
        const shadow = n.openOrClosedShadowRoot;
        if (shadow && n !== banner.host) { found.push(shadow); guard(shadow); watch(shadow); }
      }
    }
    roots = found;
  }
  const all = (selector) => roots.flatMap((r) => [...r.querySelectorAll(selector)]);

  function isVisible(el) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width >= 20 && box.height >= 8;
  }

  function findCardForm() {
    const kinds = {};
    let explicit = false;
    for (const el of all("input,select")) {
      const kind = kindOf(el);
      if (!kind || kinds[kind] || !isVisible(el)) continue;
      kinds[kind] = el;
      if (kind === "number" && /cc-number/.test(el.getAttribute("autocomplete") || "")) explicit = true;
    }
    return kinds.number && (explicit || kinds.cvv || kinds.expiry) ? kinds.number : null;
  }

  function processorCards() {
    const found = new Set();
    for (const frame of all("iframe")) {
      const src = R.hostOf(frame.src);
      if (!R.isProcessor(src)) continue;
      const words = new URL(frame.src).pathname + " " + frame.name + " " + frame.title;
      if (/card|payment|secured|hosted-?field/i.test(words) && !/controller|metrics|outer|captcha|google-?pay|apple-?pay|express|payment-?request|fingerprint|3ds|wallet|button/i.test(words)) found.add(src);
    }
    return [...found];
  }

  function noCardMethod(el) {
    for (let n = el; n; n = n.parentElement || (n.getRootNode().host || null)) {
      if (typeof n.className === "string" && R.NO_CARD_METHODS.test(n.className)) return true;
    }
    return false;
  }

  function scan() {
    if (!document.documentElement) return;
    findRoots();
    const form = findCardForm();
    const card = form || typedInUnknownForm ? {
      stripeImages: all('img[src*="//js.stripe.com/"],[style*="//js.stripe.com/"]').length > 0,
      noCardMethod: !!form && noCardMethod(form)
    } : null;
    if (card || R.isCheckoutUrl(location.href)) watchChannels();
    const report = {
      url: location.href, host, scheme: noAddress ? "https:" : location.protocol, isTop, anon: noAddress && !isTop,
      title: document.title.slice(0, 200), card, processorCards: processorCards(),
      password: all('input[type="password"]').some(isVisible)
    };
    const text = JSON.stringify(report);
    if (text !== lastReport) { lastReport = text; send({ kind: "report", report }); }
  }

  let timer = 0, lastScan = 0;
  function scanSoon() {
    if (timer) return;
    timer = setTimeout(() => { timer = 0; lastScan = Date.now(); scan(); }, Math.max(200, 1000 - (Date.now() - lastScan)));
  }

  // ---- Hidden code in the page ---------------------------------------------------------------------

  const HANDLERS = ["onload", "onerror", "onanimationstart", "onfocus", "onmouseover", "ontoggle", "onbegin"];
  const HANDLER_SELECTOR = HANDLERS.map((h) => `[${h}]`).join(",");
  const reported = new Set();
  function finding(id, detail) {
    if (reported.has(id + detail)) return;
    reported.add(id + detail);
    send({ kind: "finding", id, detail });
  }

  const inspected = new Map(); // avoids decoding the same data: URI twice
  function inspectUri(uri) {
    const key = uri.length + uri.slice(0, 200) + uri.slice(-60);
    if (inspected.has(key)) return;
    inspected.set(key, true);
    const result = R.inspectDataUri(uri);
    if (result === "script") finding("fake-file");
    else if (result === "mismatch") finding("odd-file");
  }
  function inspectCss(css) {
    for (const m of css.matchAll(/url\(\s*(["']?)(data:[^"')]+)\1\s*\)/g)) inspectUri(m[2]);
  }
  function inspectElement(el) {
    for (const h of HANDLERS) {
      const code = el.getAttribute(h);
      if (code && R.isUnpackAndRun(code)) finding("loader");
    }
    if (el.localName === "style") inspectCss(el.textContent);
    else if (el.localName === "script" && !el.src && R.isFakeTagManager(el.textContent)) finding("fake-gtm");
    else if (el.localName === "img" && el.src.startsWith("data:")) inspectUri(el.src);
    else if (el.localName === "link" && /^data:text\/css/.test(el.href)) {
      try { inspectCss(/;base64,/.test(el.href) ? atob(el.href.split(",")[1]) : decodeURIComponent(el.href)); } catch (e) { /* malformed */ }
    }
  }
  const INTERESTING = `${HANDLER_SELECTOR},style,script,img[src^="data:"],link[href^="data:"]`;
  function inspectTree(node) {
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    if (!node || !node.querySelectorAll) return;
    if (node.matches && node.matches(INTERESTING)) inspectElement(node);
    if (node.childElementCount) node.querySelectorAll(INTERESTING).forEach(inspectElement);
  }

  const watched = new WeakSet();
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") { if (r.attributeName !== "style" && r.attributeName !== "class") inspectElement(r.target); }
      else for (const n of r.addedNodes) inspectTree(n); // also sees nodes that were removed again at once
    }
    scanSoon();
  });
  function watch(root) {
    if (watched.has(root)) return;
    watched.add(root);
    inspectTree(root);
    observer.observe(root, { childList: true, subtree: true, characterData: false, attributes: true, attributeFilter: [...HANDLERS, "src", "style", "class"] });
  }

  // ---- Channels that request blocking can't see: WebRTC data, and messages on an open WebSocket -----

  let channelsWatched = false;
  function watchChannels() {
    if (channelsWatched) return;
    channelsWatched = true;
    const page = window.wrappedJSObject;
    const replace = (className, name, check, onBlock) => {
      const proto = page[className] && page[className].prototype;
      if (!proto || typeof proto[name] !== "function") return;
      const original = proto[name];
      exportFunction(function (...args) {
        let bad = false;
        try { bad = check(this, args); } catch (e) { /* unreadable: let it through */ }
        return bad ? onBlock() : original.apply(this, args);
      }, proto, { defineAs: name });
    };
    // Calls carry audio or video. A data-only connection on a checkout page has no honest reason.
    replace("RTCPeerConnection", "setRemoteDescription", (self, [desc]) => {
      const sdp = String(XPCNativeWrapper.unwrap(desc).sdp);
      if (!/^m=application/m.test(sdp) || /^m=(audio|video)/m.test(sdp)) return false;
      finding("webrtc");
      return true;
    }, () => page.Promise.reject(new page.Error("Blocked by Skim Guard")));
    replace("RTCDataChannel", "send", () => {
      if (!typedCards.size) return false;
      finding("webrtc");
      return true;
    }, () => undefined);
    replace("WebSocket", "send", (self, [data]) => {
      const to = R.hostOf(self.url);
      if (!typedCards.size || R.isProcessor(to) || R.sameSite(to, status.topHost || host) || status.allowed.includes(to)) return false;
      const text = typeof data === "string" ? data : new TextDecoder("latin1").decode(data);
      if (![...typedCards].some((c) => R.containsCard(text, c))) return false;
      finding("card-leak", to);
      return true;
    }, () => undefined);
  }

  // ---- Warning shown on the page (top frame only) ----------------------------------------------------

  const banner = {
    host: null, shownFor: "", closedFor: "", restores: 0,
    remove() { if (this.host) { this.host.remove(); this.host = null; } },
    show(force) {
      if (!isTop) return;
      const findings = status.findings.filter((f) => f.level === status.level);
      const danger = status.level === "danger";
      if (status.level === "none" || status.level === "info") return this.showChecked();
      if (!danger && (status.level !== "caution" || status.quiet)) { this.shownFor = ""; return this.remove(); }
      if (danger && !status.block && !force) { this.shownFor = ""; return this.remove(); }
      const key = findings.map((f) => f.key).join() + (danger ? status.block + "|" + status.cardTyped : "");
      if (this.host && this.host.isConnected && key === this.shownFor) return;
      if (!danger && key === this.closedFor) return;
      this.remove();
      this.shownFor = key;

      const make = (tag, css, text) => {
        const el = document.createElement(tag);
        el.style.cssText = css; // set through CSSOM so the page's CSP can't block it
        if (text) el.textContent = text;
        return el;
      };
      const font = "font:15px/1.45 system-ui,sans-serif;";
      const box = make("div", font + "box-sizing:border-box;color:#1c1b1a;background:#fff;border-radius:10px;padding:18px 20px;box-shadow:0 6px 30px rgba(0,0,0,.35);max-height:85vh;overflow:auto;" +
        (danger ? "width:min(560px,94vw);border-top:8px solid #b3261e;" : "width:min(360px,92vw);border-top:5px solid #c98a00;"));
      box.setAttribute("role", danger ? "alertdialog" : "status");
      box.setAttribute("aria-label", "Skim Guard warning");
      box.append(make("div", "font-size:13px;color:#5a5754;margin-bottom:4px", "Skim Guard"));
      if (danger) box.append(make("div", "font-size:21px;font-weight:700;line-height:1.25;color:#8f1d17;margin-bottom:12px", "Don't enter your card on this page"));
      for (const f of findings) {
        box.append(make("div", "font-weight:650;margin-top:10px", f.title), make("div", "margin-top:2px", f.body));
      }
      if (danger && status.cardTyped) {
        box.append(make("div", "margin-top:14px;padding:10px 12px;background:#fbe9e7;border-radius:6px", "You already typed a card number here. Freeze that card in your banking app and ask the bank for a replacement, even if the order went through."));
      }
      const row = make("div", "display:flex;flex-wrap:wrap;gap:10px;margin-top:16px");
      const button = (text, css, action) => {
        const b = make("button", font + "cursor:pointer;border-radius:6px;padding:9px 14px;" + css, text);
        b.addEventListener("click", (e) => { if (e.isTrusted) action(); });
        row.append(b);
      };
      if (danger) {
        button("Leave this page", "background:#b3261e;color:#fff;border:1px solid #b3261e;font-weight:600;", () => send({ kind: "leave" }));
        button("Continue anyway", "background:#fff;color:#1c1b1a;border:1px solid #8c8884;", () => send({ kind: "accept" }));
      } else {
        button("Close", "background:#1c1b1a;color:#fff;border:1px solid #1c1b1a;", () => { this.remove(); this.closedFor = key; });
        button("Don't show again on this site", "background:#fff;color:#1c1b1a;border:1px solid #8c8884;", () => send({ kind: "quiet" }));
      }
      box.append(row);

      const holder = make("div", "all:initial;position:fixed;z-index:2147483647;margin:0;padding:0;border:0;background:none;overflow:visible;" +
        (danger ? "inset:12px auto auto 50%;transform:translateX(-50%);" : "inset:auto 16px 16px auto;"));
      holder.attachShadow({ mode: "closed" }).append(box);
      this.host = holder;
      document.documentElement.append(holder);
      try { holder.popover = "manual"; holder.showPopover(); } catch (e) { /* z-index still applies */ }
    }
  };
  // A short note that a card form was checked, so silence is never mistaken for "fine".
  banner.showChecked = function () {
    if (this.shownFor === "checked") return;
    this.remove();
    this.shownFor = "";
    if (!status.cardForm || this.checkedOnce) return;
    this.shownFor = "checked";
    this.checkedOnce = true;
    const box = document.createElement("div");
    box.style.cssText = "font:14px/1.4 system-ui,sans-serif;color:#fff;background:#17633a;border-radius:8px;padding:10px 14px;width:min(320px,90vw);box-sizing:border-box;box-shadow:0 3px 14px rgba(0,0,0,.3);display:flex;align-items:flex-start;gap:10px";
    box.setAttribute("role", "status");
    const words = document.createElement("span");
    words.textContent = "Skim Guard checked this card form and found no warning signs.";
    const close = document.createElement("button");
    close.textContent = "\u00d7";
    close.setAttribute("aria-label", "Close");
    close.style.cssText = "font:20px/1 system-ui,sans-serif;color:#fff;background:transparent;border:0;border-radius:4px;padding:0;width:24px;height:24px;flex:none;cursor:pointer";
    close.addEventListener("click", (e) => { if (e.isTrusted) this.remove(); });
    box.append(words, close);
    const holder = document.createElement("div");
    holder.style.cssText = "all:initial;position:fixed;z-index:2147483647;inset:auto 16px 16px auto";
    holder.attachShadow({ mode: "closed" }).append(box);
    this.host = holder;
    document.documentElement.append(holder);
  };
  // If the page removes the warning, put it back.
  if (isTop) setInterval(() => {
    if (banner.host && !banner.host.isConnected && status.block && banner.restores++ < 50) { banner.host = null; banner.show(); }
  }, 500);

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.kind !== "status") return;
    status = msg;
    if (document.documentElement) banner.show();
  });

  // ---- Start --------------------------------------------------------------------------------------------

  watch(document);
  if (R.isCheckoutUrl(location.href)) watchChannels();
  document.addEventListener("DOMContentLoaded", scan);
  window.addEventListener("load", scanSoon);
  window.addEventListener("focusin", (ev) => { if (isField(ev.composedPath()[0]) || ev.target.openOrClosedShadowRoot) scan(); }, true);
  window.addEventListener("pagehide", () => send({ kind: "gone" }));
  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    if (isTop) send({ kind: "hello", url: location.href });
    lastReport = ""; reported.clear(); scan();
  });
})();
})(skimBrowser);
