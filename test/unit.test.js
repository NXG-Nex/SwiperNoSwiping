const test = require("node:test");
const assert = require("node:assert");
const R = require("../extension/rules.js");
const CARD = "4242424242424242"; // Stripe's published test number
const b64 = (s) => Buffer.from(s, "latin1").toString("base64");

test("domains", () => {
  assert.equal(R.siteOf("checkout.shopee.com.my"), "shopee.com.my");
  assert.equal(R.siteOf("a.b.example.com"), "example.com");
  assert.ok(!R.sameSite("good.myshopify.com", "evil.myshopify.com"));
  assert.ok(R.isProcessor("js.stripe.com"));
  assert.ok(!R.isProcessor("js.stripe.com.evil.top"));
  assert.ok(!R.isProcessor("notstripe.com"));
});

test("Shopee and Lazada lookalikes", () => {
  for (const h of ["shopee.com.my", "seller.shopee.com.my", "www.lazada.com.my", "checkout.lazada.sg", "shopify.com", "example.com", "canada.ca"])
    assert.equal(R.lookalikeBrand(h), null, h);
  for (const h of ["shopee-my.shop", "shopee.com.my.verify-login.top", "sh0pee.com", "shoppee.com", "1azada.com", "lazada-sale.xyz", "my-lazadaa.com"])
    assert.ok(R.lookalikeBrand(h), h);
});

test("card numbers", () => {
  for (const c of [CARD, "5555555555554444", "378282246310005"]) assert.ok(R.isCardNumber(c));
  for (const c of ["4242424242424241", "0000000000000000", "60123456789"]) assert.ok(!R.isCardNumber(c));
});

test("finds the card however it is packed", () => {
  const j = JSON.stringify({ domain: "x", data: { card: CARD, cvv: "123" } });
  const cases = {
    plain: j, spaced: "n=4242 4242 4242 4242", plus: "n=4242+4242+4242+4242",
    split: "a=4242&b=4242&c=4242&d=4242", reversed: [..."4000056655665556"].reverse().join(""),
    base64: "d=" + b64(j), "double base64": b64(b64(j)), "url+base64": "https://x.top/p.gif?q=" + encodeURIComponent(b64(j)),
    hex: Buffer.from(CARD).toString("hex")
  };
  for (const [k, v] of Object.entries(cases)) assert.ok(R.containsCard(v, k === "reversed" ? "4000056655665556" : CARD), k);
  assert.ok(!R.containsCard('{"last4":"4242","total":4200}', CARD));
  assert.ok(R.hasAnyCard(b64(j)));
  assert.ok(!R.hasAnyCard('{"ts":1767139200000,"id":"9f8e7d"}'));
});

test("field names", () => {
  const k = (text, autocomplete) => R.fieldKind({ text, autocomplete });
  assert.equal(k("", "cc-number"), "number");
  assert.equal(k("cardNumber"), "number");
  assert.equal(k("x9 1234 1234 1234 1234"), "number");
  assert.equal(k("securityCode"), "cvv");
  assert.equal(k("CVC"), "cvv");
  assert.equal(k("MM / YY"), "expiry");
  for (const t of ["gift_card_number", "Name on card", "search", "phone number", "email", "postcode", "member card no"]) assert.equal(k(t), null, t);
});

test("hidden code", () => {
  assert.ok(R.isUnpackAndRun("eval(atob('YWxlcnQ='))"));
  assert.ok(R.isUnpackAndRun("new Function(atob(this.alt))()"));
  assert.ok(!R.isUnpackAndRun("this.media='all'"));
  assert.ok(!R.isUnpackAndRun("this.classList.add('loaded')"));
  const js = "(function(){document.querySelector('#x');addEventListener('click',()=>{})})();/* padding padding padding */";
  assert.equal(R.inspectDataUri("data:application/font-woff;base64," + b64(js)), "script");
  assert.equal(R.inspectDataUri("data:image/gif;base64," + b64("GIF89a" + js)), "script");
  assert.equal(R.inspectDataUri("data:font/woff2;base64," + b64("wOF2" + "\x01\x9a".repeat(60))), null);
  assert.equal(R.inspectDataUri("data:font/woff;base64," + b64("\x07\x9a".repeat(60))), "mismatch");
  assert.equal(R.inspectDataUri("data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA="), null);
});

test("judging a page", () => {
  const ids = (top, frames) => R.judge(top, frames).map((f) => f.id);
  const top = (o) => ({ host: "shop.com", scheme: "https:", isTop: true, card: null, processorCards: [], ...o });
  assert.deepEqual(ids("shop.com", [top({ processorCards: ["js.stripe.com"] })]), []);
  assert.deepEqual(ids("shop.com", [top({ card: {}, processorCards: ["js.stripe.com"] })]), ["double-form"]);
  assert.deepEqual(ids("shop.com", [top({ card: { stripeImages: true } })]), ["stripe-imitation"]);
  assert.deepEqual(ids("shop.com", [top({ card: {} })]), ["page-form"]);
  assert.deepEqual(ids("shop.com", [top({}), { host: "shop.com", anon: true, card: {} }]), ["anon-frame"]);
  assert.deepEqual(ids("shop.com", [top({}), { host: "pay.other.com", scheme: "https:", card: {} }]), ["unknown-frame"]);
  assert.deepEqual(ids("shopee.com.my", [top({ host: "shopee.com.my", card: {} })]), ["large-site"]);
  assert.deepEqual(ids("pay.shopee.com.my", [top({ host: "pay.shopee.com.my", card: {} })]), ["large-site"]);
  assert.deepEqual(ids("shopee-my.shop", [top({ host: "shopee-my.shop", password: true })]), ["lookalike"]);
});

test("Chrome: broken or misplaced messages are refused, real ones are not", () => {
  const { isValidMessage } = require("../chrome/check-message.js");
  const page = { tab: { id: 5 }, frameId: 0 }, popup = {};
  const report = { url: "https://a.com/", host: "a.com", scheme: "https:", title: "", isTop: true, anon: false, password: false, card: null, processorCards: [] };
  const ok = (m) => assert.ok(isValidMessage(m, false, page), JSON.stringify(m));
  const bad = (m, fromPopup = false, sender = page) => assert.ok(!isValidMessage(m, fromPopup, sender), JSON.stringify(m));

  // every finding the page scripts can send must get through
  const source = ["content.js", "compat.js"].map((f) => require("node:fs").readFileSync(require("node:path").join(__dirname, "../chrome", f), "utf8")).join();
  const ids = [...source.matchAll(/finding\("([a-z-]+)"|kind: "finding", id: "([a-z-]+)"/g)].map((m) => m[1] || m[2]);
  assert.ok(new Set(ids).size >= 7, ids.join());
  for (const id of ids) ok({ kind: "finding", id, detail: "evil.com" });
  for (const host of ["[2001:db8::1]", "10.0.0.1", "my_site.evil.com", "xn--e1afmkfd.com", "localhost"]) ok({ kind: "finding", id: "card-leak", detail: host });
  for (const m of [{ kind: "report", report }, { kind: "report", report: { ...report, card: { stripeImages: false, noCardMethod: true }, processorCards: ["js.stripe.com"] } },
    { kind: "hello", url: "https://a.com/" }, { kind: "card", digits: "4242424242424242" }, { kind: "gone" }, { kind: "accept" }, { kind: "quiet" }, { kind: "leave" }]) ok(m);
  for (const kind of ["get", "allow", "disallow"]) assert.ok(isValidMessage({ kind, tabId: 5, host: "pay.com" }, true, popup), kind);

  for (const m of [null, undefined, 1, "card", {}, { kind: 1 }, { kind: "constructor" }, { kind: "toString" }, { kind: "hello" }, { kind: "card" }, { kind: "card", digits: "hello" }, { kind: "card", digits: 4242424242424242 },
    { kind: "report" }, { kind: "report", report: null }, { kind: "report", report: { ...report, processorCards: "x" } }, { kind: "report", report: { ...report, card: "yes" } }, { kind: "report", report: { ...report, url: undefined } },
    { kind: "finding", id: "made-up" }, { kind: "finding", id: "card-leak" }, { kind: "finding", id: "card-leak", detail: {} }]) bad(m);
  bad({ kind: "allow", host: "evil.com", tabId: 5 }); bad({ kind: "get", tabId: 5 }); // only the popup may
  bad({ kind: "allow", host: "", tabId: 5 }, true, popup); bad({ kind: "get" }, true, popup); bad({ kind: "get", tabId: -1 }, true, popup);
  bad({ kind: "gone" }, false, {});
});

test("chrome/ has the same shared files as extension/ (run python build.py --sync)", () => {
  const { readFileSync } = require("node:fs");
  const read = (f) => readFileSync(require("node:path").join(__dirname, "..", f), "utf8").replace(/\r\n/g, "\n");
  assert.equal(read("chrome/content.js"), "(function (browser) {\n" + read("extension/content.js") + "})(skimBrowser);\n");
  for (const f of ["rules.js", "popup.js", "popup.css"]) assert.equal(read("chrome/" + f), read("extension/" + f), f);
  assert.equal(JSON.parse(read("chrome/manifest.json")).version, JSON.parse(read("extension/manifest.json")).version);
});
