"""Runs the extension in your installed Firefox (temporary profile, no window) against practice pages.
Usage: python test/run_firefox.py [--shots FOLDER] [--live]     No packages needed.
Starts four Firefox instances at once; --live visits real public pages and prints what was flagged."""
import base64, hashlib, json, os, shutil, socket, struct, subprocess, sys, tempfile, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pages import pages

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIREFOX = os.environ.get("FIREFOX", r"C:\Program Files\Mozilla Firefox\firefox.exe")
CARD = "4242424242424242"  # Stripe's published test number
received = []  # (host, path, body) of everything the practice server was sent


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_GET(self):
        host = self.headers.get("Host", "").split(":")[0]
        if self.headers.get("Upgrade", "").lower() == "websocket": return self.websocket(host)
        received.append((host, self.path, ""))
        body = PAGES.get(self.path.split("?")[0], "").encode()
        self.send_response(200 if body else 404)
        self.send_header("Content-Type", "text/html"); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("latin1")
        received.append((self.headers.get("Host", "").split(":")[0], self.path, data))
        self.send_response(204); self.end_headers()

    def websocket(self, host):
        key = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {key}\r\n\r\n".encode())
        received.append((host, "ws-open", ""))
        while True:
            head = self.rfile.read(2)
            if len(head) < 2 or head[0] & 15 == 8: break
            n = head[1] & 127
            if n == 126: n = struct.unpack(">H", self.rfile.read(2))[0]
            mask = self.rfile.read(4)
            received.append((host, "ws-message", bytes(c ^ mask[i % 4] for i, c in enumerate(self.rfile.read(n))).decode("latin1")))
        self.close_connection = True


class Firefox:
    """Minimal client for Marionette, the automation protocol built into Firefox."""
    def __init__(self, extra=None):
        with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        self.profile = tempfile.mkdtemp(prefix="skimguard-test-")
        prefs = {"marionette.port": port, "network.dns.localDomains": "ipay88.com,plain-shop.test", "datareporting.policy.dataSubmissionEnabled": False,
                 "app.update.disabledForTesting": True, "browser.shell.checkDefaultBrowser": False, "browser.aboutwelcome.enabled": False,
                 "dom.security.https_first": False, "media.peerconnection.ice.loopback": True, "media.peerconnection.ice.obfuscate_host_addresses": False, **(extra or {})}
        with open(os.path.join(self.profile, "user.js"), "w") as f:
            for k, v in prefs.items(): f.write(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n")
        self.proc = subprocess.Popen([FIREFOX, "-marionette", "-headless", "-no-remote", "-profile", self.profile, "--width", "1100", "--height", "850"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"})
        for _ in range(120):
            try: self.sock = socket.create_connection(("127.0.0.1", port), 2); break
            except OSError: time.sleep(0.5)
        self.sock.settimeout(60); self.n = 0
        self.read()
        self.cmd("WebDriver:NewSession", {"capabilities": {"alwaysMatch": {"acceptInsecureCerts": False}}})

    def read(self):
        n = b""
        while True:
            c = self.sock.recv(1)
            if not c: raise RuntimeError("Firefox closed the connection")
            if c == b":": break
            n += c
        data = b""
        while len(data) < int(n): data += self.sock.recv(int(n) - len(data))
        return json.loads(data)

    def cmd(self, name, params=None):
        self.n += 1
        m = json.dumps([0, self.n, name, params or {}]).encode()
        self.sock.sendall(str(len(m)).encode() + b":" + m)
        _, _, err, res = self.read()
        if err: raise RuntimeError(f"{name}: {err['error']}: {err['message']}")
        return res.get("value", res) if isinstance(res, dict) else res

    def js(self, code, system=False, chrome=False):
        if chrome: self.cmd("Marionette:SetContext", {"value": "chrome"})
        try: return self.cmd("WebDriver:ExecuteAsyncScript", {"script": f"const done=arguments[arguments.length-1];(async()=>{{{code}}})().then(done,e=>done('ERR '+e))", "args": [], "sandbox": "system" if system or chrome else "default", "newSandbox": True})
        finally:
            if chrome: self.cmd("Marionette:SetContext", {"value": "content"})

    def go(self, url): self.cmd("WebDriver:Navigate", {"url": url})
    def find(self, css): return next(iter(self.cmd("WebDriver:FindElement", {"using": "css selector", "value": css}).values()))
    def type(self, css, text): self.cmd("WebDriver:ElementSendKeys", {"id": self.find(css), "text": text})
    def click(self, css): self.cmd("WebDriver:ElementClick", {"id": self.find(css)})
    def value(self, css="#num"): return self.js(f"return document.querySelector({css!r}).value")
    def shot(self, name):
        if SHOTS:
            os.makedirs(SHOTS, exist_ok=True)
            with open(os.path.join(SHOTS, name + ".png"), "wb") as f: f.write(base64.b64decode(self.cmd("WebDriver:TakeScreenshot", {"full": False})))

    def shot_window(self, name):  # includes the address bar
        self.cmd("Marionette:SetContext", {"value": "chrome"})
        try: self.shot(name)
        finally: self.cmd("Marionette:SetContext", {"value": "content"})

    def install(self):
        self.cmd("Addon:Install", {"path": os.path.join(ROOT, "extension"), "temporary": True})
        self.base = "moz-extension://" + self.js("return WebExtensionPolicy.getByID('skimguard@local.addon').mozExtensionHostname", chrome=True)
        self.main = self.cmd("WebDriver:GetWindowHandle")
        self.tab = self.js("const {ExtensionParent}=ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');return ExtensionParent.apiManager.global.tabTracker.getId(gBrowser.selectedTab)", chrome=True)
        self.popup = self.cmd("WebDriver:NewWindow", {"type": "tab", "focus": False})["handle"]
        self.in_popup(lambda: self.go(f"{self.base}/popup.html?tab={self.tab}"))

    def in_popup(self, fn):
        self.cmd("WebDriver:SwitchToWindow", {"handle": self.popup, "focus": False})
        try: return fn()
        finally: self.cmd("WebDriver:SwitchToWindow", {"handle": self.main, "focus": False})

    def ask(self, msg):
        r = self.in_popup(lambda: self.js(f"return JSON.stringify(await window.wrappedJSObject.browser.runtime.sendMessage({json.dumps({**msg, 'tabId': self.tab})})) || 'null'"))
        if r.startswith("ERR"): raise RuntimeError(r)
        return json.loads(r)
    def status(self): return self.ask({"kind": "get"})

    def wait(self, *ids, timeout=8):
        end = time.time() + timeout
        while True:
            s = self.status(); have = [f["id"] for f in s["findings"]]
            if all(i in have for i in ids): return s
            if time.time() > end: raise AssertionError(f"expected {ids}, found {have}")
            time.sleep(0.2)

    def banner(self):
        return self.js("for(const e of document.documentElement.children){const s=e.openOrClosedShadowRoot;if(s)return s.textContent}return ''", system=True)

    def press(self, label):  # a trusted click on a button inside the warning
        x, y = self.js(f"for(const e of document.documentElement.children){{const s=e.openOrClosedShadowRoot;if(!s)continue;for(const b of s.querySelectorAll('button'))if(b.textContent==={label!r}){{const r=b.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]}}}}", system=True)
        self.cmd("WebDriver:PerformActions", {"actions": [{"type": "pointer", "id": "m", "actions": [{"type": "pointerMove", "x": int(x), "y": int(y)}, {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})

    def quit(self):
        try: self.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except Exception: pass
        try: self.proc.wait(15)
        except subprocess.TimeoutExpired: self.proc.kill()
        time.sleep(1); shutil.rmtree(self.profile, ignore_errors=True)


def stolen(): return [r for r in received if r[0] == "evil.localhost" and r[1] not in ("ws-open", "/analytics", "/favicon.ico")]
def shop(path, host="shop"): received.clear(); fx.go(f"http://{host}.localhost:{PORT}{path}")
def pay():
    fx.js("window.wrappedJSObject.clicked=false;document.getElementById('pay').click()")
    for _ in range(40):
        if fx.js("return !!window.wrappedJSObject.clicked", system=True): break
        time.sleep(0.1)
    time.sleep(0.7)
def expect(cond, what):
    if not cond: raise AssertionError(what)

TESTS = []
def test(name): return lambda fn: TESTS.append((name, fn))

@test("honest: real payment frame gives no warning")
def _():
    shop("/honest-processor"); time.sleep(1.5); s = fx.status()
    expect(s["findings"] == [] and s["processors"] == ["ipay88.com"], s); expect("found no warning signs" in fx.banner(), "no checked note"); fx.shot("checked")
    time.sleep(11); expect(fx.banner(), "note went away by itself"); fx.press("\u00d7"); time.sleep(0.4); expect(fx.banner() == "", "note did not close")

@test("honest: login and gift card page gives no warning")
def _(): shop("/honest-login"); time.sleep(1.5); s = fx.status(); expect(s["findings"] == [] and fx.banner() == "", s)

@test("card fields with separate text labels are recognised")
def _():
    shop("/separate-labels"); fx.wait("page-form")
    shop("/separate-labels-other"); time.sleep(1.5); s = fx.status(); expect(s["findings"] == [], s)

@test("honest: shop's own form still works, with a caution only")
def _():
    shop("/honest-own-form"); s = fx.wait("page-form"); expect(s["level"] == "caution" and not s["block"], s); fx.shot("caution")
    fx.press("Close"); time.sleep(0.5); expect(fx.banner() == "", "caution did not close")
    fx.type("#num", CARD); expect(fx.value() == CARD, "typing blocked"); pay()
    expect(any(r[1] == "/own-pay" and CARD in r[2] for r in received), "payment to the shop itself was blocked")
    expect(any(r[1] == "/analytics" for r in received), "harmless request was blocked")
    expect("evil.localhost" in fx.status()["contacts"], "contact not listed")

def blocked_page(path, *ids, host="shop"):
    shop(path, host); s = fx.wait(*ids); expect(s["block"], "not blocking")
    expect("Don't enter your card" in fx.banner(), "no banner")
    return s

@test("fake form over a hidden real one: warned, typing stopped")
def _():
    blocked_page("/skim-double", "double-form"); fx.type("#num", CARD); expect(fx.value() == "", f"typed {fx.value()!r}"); fx.shot("danger"); pay()
    expect(CARD not in str(stolen()), stolen())

@test("'Continue anyway' lets typing resume but still blocks theft")
def _():
    blocked_page("/skim-double", "double-form"); fx.press("Continue anyway"); time.sleep(0.5)
    expect(fx.banner() == "", "banner still there"); fx.type("#num", CARD); expect(fx.value() == CARD, "typing still blocked"); pay()
    s = fx.wait("card-leak"); expect(not stolen(), stolen()); expect("already typed a card" in fx.banner(), "no freeze advice"); fx.shot("leak")

@test("page can't click 'Continue' or remove the warning")
def _():
    blocked_page("/skim-double", "double-form")
    fx.js("for(const e of document.documentElement.children){const s=e.openOrClosedShadowRoot;if(s)s.querySelectorAll('button').forEach(b=>(window.wrappedJSObject.btns=window.wrappedJSObject.btns||new window.wrappedJSObject.Array()).push(b))}", system=True)
    n = fx.js("const b=window.wrappedJSObject.btns;for(let i=0;i<b.length;i++)b[i].click();return b.length"); expect(n == 2, n)
    time.sleep(0.4); expect(fx.status()["block"], "script click was accepted")
    fx.js("[...document.documentElement.children].forEach(e=>{if(e.localName==='div')e.remove()})"); time.sleep(1.2); expect(fx.banner(), "warning stayed removed")

@test("form in a closed shadow root is found and typing stopped")
def _():
    blocked_page("/skim-closed-shadow", "double-form"); fx.js("window.wrappedJSObject.fld.focus()", system=True)
    fx.cmd("WebDriver:PerformActions", {"actions": [{"type": "key", "id": "k", "actions": [a for c in CARD for a in ({"type": "keyDown", "value": c}, {"type": "keyUp", "value": c})]}]})
    v = fx.js("return window.wrappedJSObject.fld.value", system=True); expect(v == "", f"typed {v!r}")

@test("1px image loader and script disguised as a font (your screenshots)")
def _(): blocked_page("/skim-loader-font", "loader", "fake-file", "double-form")

@test("form in a frame with no address")
def _(): blocked_page("/skim-srcdoc", "anon-frame")

@test("card form under cash on delivery")
def _(): blocked_page("/skim-cod", "wrong-method")

@test("form imitating Stripe")
def _(): blocked_page("/skim-stripe-lookalike", "stripe-imitation")

@test("card form on an unencrypted page")
def _():
    fx.go(f"http://plain-shop.test:{PORT}/honest-own-form"); expect(fx.wait("insecure")["block"], "not blocking")

@test("yellow cautions: unknown company, odd file, fake tag manager")
def _():
    for path, finding in (("/skim-unknown-frame", "unknown-frame"), ("/skim-odd-font", "odd-file"), ("/skim-fake-gtm", "fake-gtm")):
        shop(path); s = fx.wait(finding); expect(s["level"] == "caution", s)

@test("fetch, beacon, pixel and XHR theft all blocked")
def _():
    shop("/skim-send"); fx.wait("page-form"); fx.type("#num", CARD); pay(); fx.wait("card-leak"); expect(not stolen(), stolen())

@test("form posted to another site blocked")
def _():
    shop("/skim-form-post"); fx.wait("page-form"); fx.type("#num", CARD)
    try: fx.click("#pay")
    except RuntimeError: pass
    time.sleep(1); expect(not stolen(), stolen()); fx.wait("card-leak")

@test("WebSocket theft blocked")
def _():
    shop("/skim-websocket"); fx.wait("page-form"); time.sleep(0.5); expect(("evil.localhost", "ws-open", "") in received, "test socket never opened")
    fx.type("#num", CARD); pay(); fx.wait("card-leak"); expect(not stolen(), stolen())

@test("WebRTC data channel blocked at checkout")
def _():
    shop("/checkout/skim-webrtc"); fx.wait("webrtc"); r = fx.js("return await window.wrappedJSObject.rtc"); expect("Skim Guard" in r, r)

@test("card not sent down a WebRTC channel opened earlier")
def _():
    shop("/skim-webrtc-early"); r = fx.js("return await window.wrappedJSObject.rtc"); expect(r == "connected", r)
    fx.wait("page-form"); fx.type("#num", CARD); pay(); fx.wait("webrtc")
    got = fx.js("return window.wrappedJSObject.got.join()"); expect(CARD not in got, got)

@test("blockchain lookup blocked")
def _(): shop("/skim-blockchain"); fx.wait("chain-lookup"); expect(not stolen(), stolen())

@test("Shopee lookalike login page")
def _(): blocked_page("/honest-login", "lookalike", host="shopee-my")

@test("card typed at one shop is not blamed on the next")
def _():
    shop("/honest-own-form", "first-shop"); fx.wait("page-form"); fx.type("#num", CARD); time.sleep(0.5)
    blocked_page("/skim-cod", "wrong-method", host="second-shop"); expect("already typed" not in fx.banner(), "told to freeze the card")
    shop("/honest-own-form", "third-shop"); fx.wait("page-form"); fx.type("#num", CARD); time.sleep(0.5)
    blocked_page("/skim-cod", "wrong-method", host="third-shop"); expect("already typed" in fx.banner(), "no freeze advice on the shop where it was typed")

@test("address bar turns green, orange and red, then returns to normal")
def _():
    look = lambda: fx.js("const c=(s,p)=>getComputedStyle(document.querySelector(s))[p];return [c('.urlbar-background','borderTopColor'),c('.urlbar-background','backgroundColor'),c('#nav-bar','backgroundColor'),c('body','backgroundImage')].join(' | ')", chrome=True)
    def bar(colour):
        for _ in range(30):
            if look().startswith(colour): return
            time.sleep(0.2)
        raise AssertionError(f"wanted {colour}, got {look()}")
    def normal():
        for _ in range(30):
            if look() == before: return
            time.sleep(0.2)
        raise AssertionError(f"not restored: {look()} instead of {before}")
    fx.go("about:blank"); time.sleep(2); before = look()
    shop("/honest-login"); time.sleep(1.5); normal()
    shop("/honest-processor"); bar("rgb(31, 168, 90)"); fx.shot_window("bar-green")
    shop("/honest-own-form"); bar("rgb(240, 138, 0)"); fx.shot_window("bar-orange")
    shop("/skim-cod"); bar("rgb(224, 52, 43)"); fx.shot_window("bar-red")
    fx.cmd("WebDriver:SwitchToWindow", {"handle": fx.popup, "focus": True}); normal()
    fx.cmd("WebDriver:SwitchToWindow", {"handle": fx.main, "focus": True}); bar("rgb(224, 52, 43)")
    fx.go("about:blank"); normal(); expect(fx.status()["findings"] == [], "old warning kept on a blank page")

@test("allowing a payment company from the popup")
def _():
    shop("/skim-send"); fx.wait("page-form"); fx.type("#num", CARD); pay(); fx.wait("card-leak")
    fx.in_popup(lambda: (fx.go(f"{fx.base}/popup.html?tab={fx.tab}"), time.sleep(0.5), fx.shot("popup")))
    fx.ask({"kind": "allow", "host": "evil.localhost"}); pay(); expect(stolen(), "still blocked after allowing")
    fx.ask({"kind": "disallow", "host": "evil.localhost"}); received.clear(); pay(); expect(not stolen(), "not blocked after removing")

CONTROL = []
def control(name): return lambda fn: CONTROL.append((name, fn))

@control("control, no extension: the practice thefts really work")
def _():
    for path in ("/skim-send", "/skim-websocket", "/skim-form-post"):
        shop(path); time.sleep(0.8); fx.type("#num", CARD)
        if path == "/skim-form-post": fx.click("#pay"); time.sleep(1)
        else: pay()
        got = sorted(r[1].split("?")[0] for r in stolen())
        want = {"/skim-send": ["/beacon", "/fetch", "/pixel.gif", "/xhr"], "/skim-websocket": ["ws-message"], "/skim-form-post": ["/formpost"]}[path]
        expect(got == want, f"{path}: {got}")
    shop("/skim-webrtc-early"); fx.js("return await window.wrappedJSObject.rtc"); fx.type("#num", CARD); pay()
    got = fx.js("return window.wrappedJSObject.got.join()"); expect(CARD in got, got)

LIVE = ["https://pay.shopee.com.my/payment-v2/add-card", "https://shopee.com.my/", "https://www.lazada.com.my/", "https://www.lazada.com.my/customer/account/login/", "https://shopee.com.my/buyer/login", "https://www.amazon.com/", "https://github.com/login", "/real-stripe", "/real-stripe-skimmed", "https://www.maybank2u.com.my/"]

def option(name): return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else None

def run_parts(parts):
    """Runs parts at the same time, each in its own Firefox with its own profile and server."""
    shots = ["--shots", SHOTS] if SHOTS else []
    procs = [subprocess.Popen([sys.executable, os.path.abspath(__file__), "--part", p, *shots], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) for p in parts]
    out = [p.communicate()[0] for p in procs]
    print("".join(out), end="")
    return any(p.returncode for p in procs)

if __name__ == "__main__":
    SHOTS = option("--shots"); part = option("--part")
    if not part:
        bad = run_parts([f"live{i}" for i in range(3)] if "--live" in sys.argv else ["0", "1", "2", "control"])
        print("SOME FAILED" if bad else "ALL PASSED"); sys.exit(bad)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler); server.daemon_threads = True; PORT = server.server_address[1]
    PAGES = pages(PORT); threading.Thread(target=server.serve_forever, daemon=True).start()
    fx = Firefox(); failed = 0
    try:
        if part != "control": fx.install()
        for name, fn in CONTROL if part == "control" else TESTS[int(part)::3] if part.isdigit() else []:
            try: fn(); print("PASS", name)
            except Exception as e: failed += 1; print("FAIL", name, "->", str(e)[:600])
        for url in LIVE[int(part[4:])::3] if part.startswith("live") else []:
            try: fx.go(url if url.startswith("http") else f"http://shop.localhost:{PORT}{url}"); time.sleep(6); s = fx.status(); print(url, "->", s["level"], [(f["id"], f["detail"]) for f in s["findings"]], "| card form from:", s["processors"], "| title:", fx.cmd("WebDriver:GetTitle")); fx.shot(f"live{LIVE.index(url)}")
            except Exception as e: print(url, "-> ERROR", str(e)[:200])
    finally: fx.quit()
    sys.exit(1 if failed else 0)
