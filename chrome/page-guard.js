/* Runs inside the page, before its own scripts. On pages with a card form it checks what the page tries to send.
 * It holds no card number and makes no decision: it asks compat.js, and stops the call if told to. */
"use strict";
(function () {
  const { apply, construct } = Reflect;
  const Event_ = CustomEvent, stringify = JSON.stringify, URL_ = URL, toStr = String;
  const dispatch = EventTarget.prototype.dispatchEvent, listen = EventTarget.prototype.addEventListener;
  const say = (name, detail) => apply(dispatch, window, [new Event_(name, { detail })]);
  let secret = "", answer = "0";

  apply(listen, window, ["skimguard-hello", (e) => {
    secret = e.detail;
    apply(listen, window, [secret + "answer", (a) => { answer = a.detail; }]);
    apply(listen, window, [secret + "arm", arm, { once: true }]);
    say(secret + "ok");
  }, { once: true }]);
  say("skimguard-ready");

  const LIMIT = 262144;
  function ask(kind, url, text) {
    answer = "0";
    try { say(secret + "ask", stringify({ kind, url: url ? new URL_(url, document.baseURI).href : "", text: toStr(text).slice(0, LIMIT) })); } catch (e) { return false; }
    return answer === "1";
  }
  function bytesToText(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length && i < LIMIT; i += 8192) out += apply(String.fromCharCode, null, bytes.subarray(i, i + 8192));
    return out;
  }
  function toText(body) {
    if (body == null) return "";
    if (body instanceof FormData) return [...body].map(([k, v]) => k + "=" + (typeof v === "string" ? v : "")).join("&");
    if (body instanceof ArrayBuffer) return bytesToText(new Uint8Array(body));
    if (ArrayBuffer.isView(body)) return bytesToText(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return body instanceof Blob || body instanceof Document || body instanceof ReadableStream ? "" : toStr(body);
  }

  function arm() {
    const replace = (owner, name, make) => { if (owner && typeof owner[name] === "function") owner[name] = make(owner[name]); };
    const failed = () => new TypeError("Failed to fetch");

    replace(window, "fetch", (real) => async function fetch(input, init) {
      const request = input instanceof Request ? input : null;
      const url = request ? request.url : toStr(input);
      let text = toText(init && init.body);
      if (init && init.body instanceof Blob) text = await init.body.text();
      else if (request && request.body && !(init && init.body)) text = await request.clone().text();
      if (ask("request", url, text)) throw failed();
      return apply(real, window, init === undefined ? [input] : [input, init]);
    });

    const opened = new WeakMap();
    replace(XMLHttpRequest.prototype, "open", (real) => function open(method, url) { opened.set(this, toStr(url)); return apply(real, this, arguments); });
    replace(XMLHttpRequest.prototype, "send", (real) => function send(body) {
      if (!ask("request", opened.get(this) || "", toText(body))) return apply(real, this, arguments);
      this.abort();
      setTimeout(() => this.dispatchEvent(new ProgressEvent("error")));
    });

    replace(Navigator.prototype, "sendBeacon", (real) => function sendBeacon(url, data) {
      if (data instanceof Blob) { // reading a Blob takes a moment, so check first and send after
        data.text().then((text) => { if (!ask("request", url, text)) apply(real, this, [url, data]); });
        return true;
      }
      return ask("request", url, toText(data)) ? true : apply(real, this, arguments);
    });

    const RealSocket = window.WebSocket;
    window.WebSocket = new Proxy(RealSocket, {
      construct(target, args, self) {
        if (ask("request", args[0], "")) throw new DOMException("Blocked", "SecurityError");
        return construct(target, args, self);
      }
    });
    replace(RealSocket.prototype, "send", (real) => function send(data) { return ask("ws-send", this.url, toText(data)) ? undefined : apply(real, this, arguments); });

    // Pictures, scripts and frames whose address carries the data
    for (const cls of [HTMLImageElement, HTMLScriptElement, HTMLIFrameElement]) {
      const src = Object.getOwnPropertyDescriptor(cls.prototype, "src");
      Object.defineProperty(cls.prototype, "src", { ...src, set(value) { if (!ask("request", toStr(value), "")) apply(src.set, this, [value]); } });
    }
    replace(Element.prototype, "setAttribute", (real) => function setAttribute(name, value) {
      if (/^(src|srcset)$/i.test(name) && ask("request", toStr(value).split(" ")[0], "")) return undefined;
      return apply(real, this, arguments);
    });
    // form.submit() doesn't fire the submit event that compat.js watches
    replace(HTMLFormElement.prototype, "submit", (real) => function submit() {
      return ask("request", apply(Element.prototype.getAttribute, this, ["action"]) || location.href, toText(new FormData(this))) ? undefined : apply(real, this, []);
    });

    if (window.RTCPeerConnection) replace(RTCPeerConnection.prototype, "setRemoteDescription", (real) => function setRemoteDescription(desc) {
      return ask("rtc-remote", "", desc && desc.sdp) ? Promise.reject(new Error("Blocked by Skim Guard")) : apply(real, this, arguments);
    });
    if (window.RTCDataChannel) replace(RTCDataChannel.prototype, "send", (real) => function send() { return ask("rtc-send", "", "") ? undefined : apply(real, this, arguments); });
  }
})();
