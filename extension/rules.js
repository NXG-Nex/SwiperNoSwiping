/* Skim Guard rules: pure functions and lists, no browser APIs.
 * Loaded by the content script, the background page, the popup and the unit tests. */
(function (root) {
  "use strict";

  // ---- Lists you may want to edit -------------------------------------------------

  // Payment companies allowed to host card fields and receive card numbers.
  // An entry covers the domain and all of its subdomains.
  const PROCESSORS = [
    "stripe.com", "stripe.network", "link.com",
    "adyen.com", "adyenpayments.com", "braintreegateway.com", "braintree-api.com",
    "paypal.com", "checkout.com", "squareup.com", "squarecdn.com", "worldpay.com",
    "cybersource.com", "cardinalcommerce.com", "authorize.net", "klarna.com",
    "shopifycs.com", "shopifyinc.com", "recurly.com", "chargebee.com", "spreedly.com",
    "basistheory.com", "verygoodvault.com", "mollie.com", "airwallex.com",
    "mastercard.com", "visa.com", "americanexpress.com", "pay.google.com",
    // Malaysia and the region
    "ipay88.com", "ipay88.com.my", "billplz.com", "eghl.com", "ghl.com", "molpay.com",
    "merchant.razer.com", "fiuu.com", "senangpay.my", "hit-pay.com", "curlec.com",
    "razorpay.com", "2c2p.com", "omise.co", "xendit.co", "midtrans.com",
    "paydollar.com", "maybank2u.com.my", "maybank.com.my"
  ];

  // Shops commonly imitated by phishing sites, with their real domains.
  const BRANDS = [
    { name: "Shopee", key: "shopee", official: [
      "shopee.com.my", "shopee.sg", "shopee.co.id", "shopee.co.th", "shopee.vn", "shopee.ph",
      "shopee.tw", "shopee.com.br", "shopee.com.mx", "shopee.com.co", "shopee.cl", "shopee.com",
      "shopee.io", "shopee.cn", "shopee.kr", "shopeemobile.com", "shopeepay.com",
      "shopeepay.com.my", "shopeepay.co.id", "shope.ee"] },
    { name: "Lazada", key: "lazada", official: [
      "lazada.com.my", "lazada.sg", "lazada.co.id", "lazada.co.th", "lazada.vn",
      "lazada.com.ph", "lazada.com"] }
  ];

  // Large sites that legitimately take cards in their own page. Avoids a routine caution there.
  const LARGE_SITES = [
    "amazon.com", "amazon.sg", "amazon.co.uk", "amazon.co.jp", "apple.com", "google.com",
    "netflix.com", "grab.com", "agoda.com", "booking.com", "airbnb.com", "airasia.com"
  ];

  // Hosting where every customer gets a subdomain, so subdomains are unrelated sites.
  const SHARED_HOSTING = [
    "myshopify.com", "github.io", "gitlab.io", "web.app", "firebaseapp.com", "pages.dev",
    "workers.dev", "vercel.app", "netlify.app", "herokuapp.com", "cloudfront.net",
    "azurewebsites.net", "onrender.com", "blogspot.com", "wixsite.com", "weebly.com",
    "amazonaws.com", "ngrok.io", "ngrok-free.app", "trycloudflare.com"
  ];

  // ---- Domains -----------------------------------------------------------------------

  const under = (host, domain) => host === domain || host.endsWith("." + domain);
  const inList = (host, list) => !!host && list.some((d) => under(host, d));

  function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch (e) { return ""; }
  }

  // Registrable domain. An approximation of the Public Suffix List that handles .com.my etc.
  function siteOf(host) {
    if (!host || host.includes(":") || /^[\d.]+$/.test(host)) return host || "";
    const shared = SHARED_HOSTING.find((d) => under(host, d));
    const parts = host.split(".");
    if (shared) return parts.slice(-(shared.split(".").length + 1)).join(".");
    const twoPart = parts.length > 2 && parts[parts.length - 1].length === 2 &&
      /^(com|co|net|org|gov|edu|ac|or|go|in|my|gob|ne|web)$/.test(parts[parts.length - 2]);
    return parts.slice(twoPart ? -3 : -2).join(".");
  }

  const sameSite = (a, b) => !!a && !!b && siteOf(a) === siteOf(b);
  const isProcessor = (host) => inList(host, PROCESSORS);
  const isLocal = (host) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host) || host.endsWith(".localhost");
  const isLargeSite = (host) => inList(host, LARGE_SITES) || BRANDS.some((b) => inList(host, b.official));

  function distance(a, b) {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) {
        next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      row = next;
    }
    return row[b.length];
  }

  // Returns the imitated brand, or null.
  function lookalikeBrand(host, title) {
    if (!host || isProcessor(host)) return null;
    const swap = { 0: "o", 1: "l", 3: "e", 4: "a", 5: "s" };
    const words = host.split(/[.-]/).map((w) => w.replace(/[01345]/g, (c) => swap[c]));
    for (const brand of BRANDS) {
      if (inList(host, brand.official)) return null;
      if (words.some((w) => w.includes(brand.key) || (w.length > 4 && distance(w, brand.key) === 1))) return brand;
      if (host.includes("xn--") && (title || "").toLowerCase().includes(brand.key)) return brand;
    }
    return null;
  }

  const isCheckoutUrl = (url) => {
    try {
      const u = new URL(url);
      return /(^|[\/_.-])(checkout|check-out|payments?|pay|onepage|onestepcheckout|billing|place-?order)([\/_.?-]|$)/i.test(u.pathname + u.hash);
    } catch (e) { return false; }
  };

  // ---- Card numbers --------------------------------------------------------------------

  const CARD_SHAPE = /^(4(\d{12}|\d{15}|\d{18})|5[1-5]\d{14}|2(22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}|3[47]\d{13}|35\d{14}|6(011|5\d\d|4[4-9]\d)\d{12}|62\d{14,17})$/;

  function isCardNumber(digits) {
    if (!CARD_SHAPE.test(digits)) return false;
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = +digits[digits.length - 1 - i];
      if (i % 2) { d *= 2; if (d > 9) d -= 9; }
      sum += d;
    }
    return sum % 10 === 0;
  }

  const MAX_SCAN = 256 * 1024;

  // The text plus everything found by undoing URL, base64 and hex encoding, up to 3 layers.
  function decodedForms(text) {
    const seen = new Set();
    let layer = [String(text).slice(0, MAX_SCAN)];
    for (let depth = 0; depth < 4 && layer.length; depth++) {
      const next = [];
      for (const t of layer) {
        if (!t || seen.has(t) || seen.size > 200) continue;
        seen.add(t);
        if (t.includes("%")) {
          next.push(t.replace(/(%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch (e) { return m; } }));
        }
        for (const m of t.match(/(?:[A-Za-z0-9+\/_-]|\\\/){16,}={0,2}/g) || []) {
          const b64 = m.replace(/\\\//g, "/").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
          try { next.push(atob(b64.slice(0, b64.length - (b64.length % 4 === 1 ? 1 : 0)))); } catch (e) { /* not base64 */ }
          if (/^([0-9a-f]{2}){13,}$/i.test(m)) next.push(m.replace(/../g, (h) => String.fromCharCode(parseInt(h, 16))));
        }
      }
      layer = next;
    }
    return seen;
  }

  // Is this exact card number in the text: plain, spaced, split into fields, reversed or encoded?
  function containsCard(text, card) {
    const loose = (s) => new RegExp(s.split("").join("[\\s+.-]?"));
    const groups = card.length === 15 ? [card.slice(0, 4), card.slice(4, 10), card.slice(10)] : card.match(/.{1,4}/g);
    const tests = [loose(card), loose(card.split("").reverse().join("")), new RegExp(groups.join("[^0-9]{1,24}"))];
    for (const t of decodedForms(text)) if (tests.some((re) => re.test(t))) return true;
    return false;
  }

  function hasAnyCard(text) {
    for (const t of decodedForms(text)) {
      for (const m of t.match(/\d(?:[ +-]?\d){12,18}/g) || []) if (isCardNumber(m.replace(/\D/g, ""))) return true;
    }
    return false;
  }

  // ---- Form fields -----------------------------------------------------------------------

  // info: {autocomplete, text} where text joins name, id, placeholder, aria-label and label.
  function fieldKind(info) {
    const ac = (info.autocomplete || "").toLowerCase();
    if (/\bcc-number\b/.test(ac)) return "number";
    if (/\bcc-csc\b/.test(ac)) return "cvv";
    if (/\bcc-exp/.test(ac)) return "expiry";
    const t = (info.text || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[_\-[\]]+/g, " ");
    if (/gift|voucher|loyalty|member|coupon|promo|identity|passport|sim card|card ?holder|name on card/.test(t)) return null;
    if (/\bcvv|\bcvc|\bcvn\b|\bcsc\b|security ?code|card ?code|card ?verification/.test(t)) return "cvv";
    if (/card ?(number|num\b|no\b)|\bcc ?(number|num|no)\b|\bccnum|1234 1234 1234|0000 0000 0000|nombor kad|卡号|number of card/.test(t)) return "number";
    if (/\bmm ?\/ ?(yy|aa)|\bexpir|\bexp ?(date|month|year|mm|yy)|tarikh luput/.test(t)) return "expiry";
    return null;
  }

  // WooCommerce wraps each option in payment_method_<id>. These never ask for a card on the shop's page.
  const NO_CARD_METHODS = /payment_method_(cod|bacs|cheque|payfast|phonepe|billplz|toyyibpay|fpx|tng|grabpay|boost)\b/;

  // ---- Hidden code ------------------------------------------------------------------------

  // Inline handler that unpacks hidden code and runs it.
  function isUnpackAndRun(code) {
    return /\beval\b|\bFunction\s*\(|\.constructor\s*\(|set(Timeout|Interval)\s*\(\s*atob|import\s*\(/.test(code) &&
      /\batob\b|fromCharCode|\bunescape\b|decodeURI|\\x[0-9a-f]{2}/i.test(code);
  }

  const SCRIPT_MARKS = [/\beval\s*\(/, /\batob\s*\(/, /\bdocument\s*[.[]/, /\bfunction\s*[\w$]*\s*\(/, /addEventListener/, /XMLHttpRequest|\bfetch\s*\(|sendBeacon|WebSocket/, /=>\s*[{(]/, /createElement/];

  // Checks a data: URI that claims to be a font or image. Returns "script", "mismatch" or null.
  function inspectDataUri(uri) {
    const m = /^data:([^,]*?)(;base64)?,([\s\S]*)$/i.exec(uri);
    if (!m) return null;
    const mime = m[1].toLowerCase();
    const isFont = /font|woff|opentype|truetype/.test(mime);
    if (!(isFont || /^image\/(gif|png|jpe?g|webp)/.test(mime))) return null;
    let bytes;
    try { bytes = m[2] ? atob(m[3].replace(/\s+/g, "").slice(0, 2800000)) : decodeURIComponent(m[3]); } catch (e) { return null; }
    if (bytes.length < 64) return null;
    if (SCRIPT_MARKS.filter((re) => re.test(bytes)).length >= 2) return "script";
    const known = isFont
      ? /^(wOFF|wOF2|OTTO|true|ttcf|\x00\x01\x00\x00)/.test(bytes) || bytes.slice(34, 36) === "LP"
      : /^(GIF8|\x89PNG|\xff\xd8|RIFF)/.test(bytes);
    return known ? null : "mismatch";
  }

  // An inline script dressed up as Google Tag Manager that really decodes its own address.
  const isFakeTagManager = (code) => /gtm\.start/.test(code) && /\batob\s*\(/.test(code) && !/googletagmanager\.com/.test(code);

  // ---- Wording ------------------------------------------------------------------------------

  const TEXT = {
    "double-form": ["danger", "Two card forms on this page", (d) => `The page has a real payment form from ${d}, and a second card form that belongs to the page itself. Skimmers put a copy over or in place of the real one.`],
    "stripe-imitation": ["danger", "This card form imitates Stripe", () => "It uses Stripe's pictures, but the fields are not Stripe's. Real Stripe card fields are always inside Stripe's own frame."],
    "wrong-method": ["danger", "Card form under a payment option that doesn't need one", () => "This payment option should not ask for a card number on this page. Skimmers add card forms to options like cash on delivery."],
    "anon-frame": ["danger", "Card form with no web address", () => "The card form is in a frame that was created by a script and has no address of its own. Real payment companies load theirs from their own website."],
    "insecure": ["danger", "Card form on an unencrypted page", () => "This page is not using HTTPS, so others on the network could read what you type."],
    "lookalike": ["danger", "This may be a copy of a shop you know", (d) => `This site is not an official ${d} website, but its address looks like one.`],
    "loader": ["danger", "Hidden code found in the page", () => "An element on the page unpacks hidden code and runs it. This is a known way to load a card skimmer."],
    "fake-file": ["danger", "Script disguised as a font or picture", () => "A file that claims to be a font or picture contains program code. This is a known way to hide a card skimmer."],
    "card-leak": ["danger", "Blocked: your card number was being sent away", (d) => `The page tried to send your card number to ${d}, which is not the shop or a payment company Skim Guard knows.`],
    "webrtc": ["danger", "Blocked: hidden data connection", () => "The checkout page tried to open a direct data channel that normal security tools can't see. Recent skimmers use this to steal cards."],
    "chain-lookup": ["danger", "Blocked: checkout page asked a blockchain for instructions", (d) => `The page contacted ${d}. Some skimmers store the address of their server on a blockchain.`],
    "odd-file": ["caution", "Unusual embedded file", () => "A file that claims to be a font or picture doesn't look like one. This can be a mistake by the site, or hidden code."],
    "fake-gtm": ["caution", "Unusual tracking script", () => "A script that looks like Google Tag Manager hides the address it loads from."],
    "unknown-frame": ["caution", "Card form from a company Skim Guard doesn't know", (d) => `The card fields come from ${d}. Check that this is the payment company the shop says it uses.`],
    "page-form": ["caution", "The shop handles your card number itself", () => "The card fields are part of the shop's own page, not a payment company's frame. Many honest shops do this, but it is also what a fake form looks like. A wallet or a virtual card is safer here."],
    "large-site": ["info", "Card form belongs to this site", () => "This is a large site that normally takes cards on its own page."]
  };

  function describe(finding) {
    const [level, title, body] = TEXT[finding.id];
    return { id: finding.id, level, title, body: body(finding.detail || "an unknown site"), detail: finding.detail || "" };
  }

  // Decides what a tab's frame reports mean. frames: [{host, scheme, isTop, anon, title, password, card, processorCards}]
  function judge(topHost, frames) {
    const out = [];
    const processorCard = frames.flatMap((f) => f.processorCards || [])[0];
    for (const f of frames) {
      const brand = (f.card || f.password) && lookalikeBrand(f.host, f.title);
      if (brand) out.push({ id: "lookalike", detail: brand.name });
      if (!f.card) continue;
      if (f.scheme === "http:" && !isLocal(f.host)) out.push({ id: "insecure" });
      if (f.anon) out.push({ id: "anon-frame" });
      else if (!f.isTop && !sameSite(f.host, topHost)) out.push({ id: "unknown-frame", detail: f.host });
      else if (processorCard) out.push({ id: "double-form", detail: processorCard });
      else if (f.card.stripeImages) out.push({ id: "stripe-imitation" });
      else if (f.card.noCardMethod) out.push({ id: "wrong-method" });
      else out.push({ id: isLargeSite(f.host) ? "large-site" : "page-form" });
    }
    return out;
  }

  const api = { PROCESSORS, hostOf, siteOf, sameSite, isProcessor, isLocal, isLargeSite, lookalikeBrand, isCheckoutUrl, isCardNumber,
    containsCard, hasAnyCard, fieldKind, NO_CARD_METHODS, isUnpackAndRun, inspectDataUri, isFakeTagManager, describe, judge };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SkimRules = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
