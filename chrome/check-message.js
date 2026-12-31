/* Checks that a message to the service worker is complete and comes from the right place. Bad ones are ignored.
 * It must never drop a real warning, so host names are only checked loosely: a thief's address can look odd. */
"use strict";
(function (root) {
  const text = (v) => typeof v === "string", yesNo = (v) => typeof v === "boolean";
  const host = (v) => text(v) && v.length > 0 && v.length <= 253 && !/[\s/]/.test(v);
  const id = (v) => Number.isInteger(v) && v >= 0;
  const FINDINGS = ["fake-file", "odd-file", "loader", "fake-gtm", "webrtc"]; // sent without a host
  const HOST_FINDINGS = ["card-leak", "chain-lookup"];

  function validReport(r) {
    return !!r && [r.url, r.host, r.scheme, r.title].every(text) && [r.isTop, r.anon, r.password].every(yesNo) &&
      Array.isArray(r.processorCards) && r.processorCards.every(text) &&
      (r.card === null || (!!r.card && yesNo(r.card.stripeImages) && yesNo(r.card.noCardMethod)));
  }
  const FROM_POPUP = { get: () => true, allow: (m) => host(m.host), disallow: (m) => host(m.host) };
  const FROM_PAGE = {
    hello: (m) => text(m.url),
    report: (m) => validReport(m.report),
    gone: () => true,
    finding: (m) => FINDINGS.includes(m.id) || (HOST_FINDINGS.includes(m.id) && host(m.detail)),
    card: (m) => text(m.digits) && /^\d{12,19}$/.test(m.digits),
    accept: () => true, quiet: () => true, leave: () => true
  };
  function isValidMessage(msg, fromPopup, sender) {
    if (!msg || !text(msg.kind)) return false;
    const kinds = fromPopup ? FROM_POPUP : FROM_PAGE;
    if (!Object.hasOwn(kinds, msg.kind) || !kinds[msg.kind](msg)) return false;
    return fromPopup ? id(msg.tabId) : !!sender.tab && id(sender.tab.id) && id(sender.frameId);
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { isValidMessage };
  else root.isValidMessage = isValidMessage;
})(globalThis);
