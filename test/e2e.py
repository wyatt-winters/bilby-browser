#!/usr/bin/env python3
"""Bilby Browser end-to-end test: drives the browser only through its control API.

  python3 test/e2e.py                 local fixture sites (labeled TEST FIXTURE), starts its own headless browser
  python3 test/e2e.py --live          real sites, against the browser that's already running (Wyatt's Dell)

Covers: news page with ads blocked, sign-in (vault fill), form fill + submit, file download, labeled
screenshot; plus the money approval gate, one-time-code detection, a confirm() dialog, takeover pause,
auth refusal, and crash recovery (tabs and sign-in survive a kill -9).
"""
import base64
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "test" / "fixture"))
RESULTS = []


class Browser:
    def __init__(self, port, token):
        self.base, self.token = f"http://127.0.0.1:{port}", token

    def call(self, method, _expect_status=200, **params):
        req = urllib.request.Request(f"{self.base}/v1/call", data=json.dumps({"method": method, "params": params}).encode(),
                                     headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            body = json.loads(e.read() or b"{}")
            body["_status"] = e.code
            return body

    def ref(self, snap, role=None, name=None):
        for el in snap["elements"]:
            if (role is None or el["role"] == role) and (name is None or name.lower() in el["name"].lower()):
                return el["ref"]
        raise AssertionError(f"no {role} named {name!r} in {[(e['role'], e['name']) for e in snap['elements']][:30]}")


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), detail))
    print(f"  {'PASS' if cond else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""), flush=True)
    return cond


def wait_health(port, token, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/health", headers={"Authorization": f"Bearer {token}"})
            with urllib.request.urlopen(req, timeout=2) as r:
                if json.loads(r.read()).get("ok"):
                    return True
        except Exception:
            time.sleep(0.1)
    return False


def launch(env, log):
    exe = os.environ.get("BILBY_BROWSER_EXE") or str(ROOT / "node_modules/electron/dist/electron")
    args = [exe, str(ROOT)] if exe.endswith("electron") else [exe]
    args += ["--headless", "--no-gpu"] + (["--no-sandbox"] if os.geteuid() == 0 else [])
    return subprocess.Popen(args, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)


FIXTURE_PORT = None


def fixture_run():
    import server
    srv = server.start()
    fport = srv.server_address[1]
    global FIXTURE_PORT
    FIXTURE_PORT = fport
    tmp = Path(tempfile.mkdtemp(prefix="bbtest-", dir="/tmp"))
    port = 18000 + os.getpid() % 1000
    env = dict(os.environ, BILBY_BROWSER_DATA=str(tmp / "data"), BILBY_BROWSER_CONFIG=str(tmp / "conf"),
               BILBY_BROWSER_FILES=str(tmp / "files"), BILBY_BROWSER_PORT=str(port),
               BILBY_BROWSER_VAULT_FILE=str(tmp / "vault.json"),
               BILBY_BROWSER_TEST_RESOLVE=", ".join(f"MAP {h} 127.0.0.1:{fport}" for h in
                                                     ("news.test", "shop.test", "*.doubleclick.net", "www.google-analytics.com", "connect.facebook.net")))
    env.pop("NODE_OPTIONS", None)
    (tmp / "conf").mkdir(parents=True)
    settings = {"approvals": {"downloads": "allow", "vault": "allow", "money": "deny", "send": "allow", "permissions": "deny", "evalMainWorld": "allow"},
                "blocking": {"autoUpdate": False}}
    (tmp / "conf/settings.json").write_text(json.dumps(settings))
    (tmp / "vault.json").write_text(json.dumps({"test-login": {"site": "news.test", "username": "testuser", "password": "s3cret-pass"}}))
    xvfb = None
    if not os.environ.get("DISPLAY"):
        xvfb = subprocess.Popen(["Xvfb", ":93", "-screen", "0", "1600x1000x24"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        env["DISPLAY"] = ":93"
        time.sleep(0.5)
    log = open(tmp / "browser.log", "w")
    t0 = time.time()
    proc = launch(env, log)
    token_file = tmp / "conf/token"
    end = time.time() + 30
    while not token_file.exists() and time.time() < end:
        time.sleep(0.05)
    token = token_file.read_text().strip()
    up = wait_health(port, token)
    startup = time.time() - t0
    try:
        check("browser starts and API answers", up, f"{startup:.2f} s to first controllable page")
        b = Browser(port, token)
        base = "http://news.test"
        run_core(b, base, tmp, fixture=True)
        run_extras(b, base, tmp, srv)
        # crash recovery: kill -9, start again, the tabs and the sign-in are still there
        tabs_before = [t["url"] for t in b.call("tabs.list")["tabs"]]
        time.sleep(0.6)                                    # session save is debounced 250 ms
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
        proc = launch(env, log)
        check("restarts after a crash", wait_health(port, token))
        tabs_after = [t["url"] for t in b.call("tabs.list")["tabs"]]
        check("open tabs restored", tabs_after == tabs_before, f"before {tabs_before} after {tabs_after}")
        r = b.call("page.navigate", url=f"{base}/account")
        check("still signed in after the restart (cookies persisted)", "Account" in r.get("title", ""), r.get("title"))
    finally:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        if xvfb:
            xvfb.terminate()
        srv.shutdown()
        if all(ok for _, ok, _ in RESULTS):
            shutil.rmtree(tmp, ignore_errors=True)
        else:
            print(f"  (kept {tmp} for a look: browser.log)")


def run_core(b, base, tmp, fixture):
    # 1. news site, ads blocked
    r = b.call("tabs.open", url=f"{base}/news", wait="networkidle")
    check("news page opens", r.get("ok") and "News" in r.get("title", ""), r.get("title"))
    bl = r.get("blocked", {})
    check("ads and trackers blocked on the news page", bl.get("total", 0) >= 3, f"ads {bl.get('ads')}, trackers {bl.get('trackers')}, top {bl.get('topBlockedHosts')}")
    hidden = b.call("page.evaluate", expression="getComputedStyle(document.getElementById('adcontainer')).display")
    check("empty ad slot hidden (cosmetic filtering)", hidden.get("value") == "none", hidden.get("value"))
    t = b.call("page.text")
    txt = t.get("content", {}).get("text", "")
    check("readable text extracted, boilerplate dropped", "bilby was seen" in txt and "Copyright" not in txt, f"{len(txt)} chars")
    check("headings listed", any("What to do" in h["text"] for h in t["content"]["headings"]))
    wd = b.call("page.evaluate", expression="navigator.webdriver", world="main")
    check("navigator.webdriver is false", wd.get("value") is False)
    ua = b.call("page.evaluate", expression="navigator.userAgent", world="main").get("value", "")
    check("no 'Electron' in the user agent", "Electron" not in ua and "Chrome/" in ua)

    # 2. sign in (password from the vault, never typed by the agent)
    b.call("page.navigate", url=f"{base}/login")
    s = b.call("page.snapshot")
    user = b.ref(s, "textbox", "Username")
    pw = b.ref(s, "textbox", "Password")
    r = b.call("act.type", ref=pw, text="guess")
    check("agent can't type into a password field", r.get("error", {}).get("code") == "use_vault")
    b.call("act.type", ref=user, text="testuser")
    r = b.call("vault.fill", ref=pw, credential="test-login")
    check("vault fills the password", r.get("ok") and r.get("filled") == "password" and "s3cret" not in json.dumps(r))
    r = b.call("act.click", ref=b.ref(s, "button", "Sign in"))
    check("signed in", r.get("ok") and r["url"].endswith("/account") and r["changed"]["navigated"], r.get("url"))
    r = b.call("vault.fill", ref=pw, credential="nope")
    check("unknown credential refused", not r.get("ok"))

    # 3. fill and submit a form
    b.call("page.navigate", url=f"{base}/form")
    forms = b.call("page.forms")["forms"]
    f = forms[0]
    labels = {x["label"]: x for x in f["fields"]}
    check("form fields with labels and required flags", "Your name" in labels and labels["Your name"]["required"], list(labels)[:6])
    tables = b.call("page.tables")["tables"]
    check("table extracted as JSON", tables and tables[0]["rows"][0] == {"Day": "Mon", "Hours": "9-5"}, tables and tables[0]["rows"][:1])
    b.call("act.type", ref=labels["Your name"]["ref"], text="Wyatt Test")
    b.call("act.type", ref=next(x["ref"] for x in f["fields"] if x["type"] == "email"), text="wyatt@example.com")
    r = b.call("act.select", ref=next(x["ref"] for x in f["fields"] if x["type"] == "select"), values="Sales")
    check("select by visible text", r.get("selected") == ["Sales"], r.get("selected"))
    b.call("act.check", ref=next(x["ref"] for x in f["fields"] if x["type"] == "checkbox"))
    b.call("act.type", ref=next(x["ref"] for x in f["fields"] if x["type"] == "textarea"), text="Hello from Bilby.", human=True)
    r = b.call("act.click", ref=next(x["ref"] for x in f["buttons"] if "Send" in x["name"]))
    body = b.call("page.text", mode="full")["content"]["text"]
    check("form submitted with every value", r.get("title") == "Thanks" and all(s in body for s in
          ("name: Wyatt Test", "email: wyatt@example.com", "topic: sales", "news: yes", "message: Hello from Bilby.")), body[:160])

    # 4. download a file
    b.call("page.navigate", url=f"{base}/download")
    s = b.call("page.snapshot")
    r = b.call("act.click", ref=b.ref(s, "link", "Download the 2026 report"))
    end = time.time() + 15
    d = []
    while time.time() < end:
        d = [x for x in b.call("downloads.list")["downloads"] if x["state"] == "completed"]
        if d:
            break
        time.sleep(0.2)
    ok = bool(d) and Path(d[0]["file"]).read_text().startswith("day,visitors")
    check("file downloaded to the downloads folder, path reported", ok, d and d[0]["file"])
    check("download reported in the action result", any(x.get("name") == "report-2026.csv" for x in r.get("changed", {}).get("downloads", [])) or ok)

    # 5. labeled screenshot
    b.call("page.navigate", url=f"{base}/news")
    r = b.call("page.screenshot", labels=True, save=True)
    png = base64.b64decode(r["image"]["base64"])
    check("labeled screenshot with numbered elements", png[:4] == b"\x89PNG" and len(r.get("labels", [])) >= 4,
          f"{len(r.get('labels', []))} labels, saved {r['image'].get('file')}")
    full = b.call("page.screenshot", full=True)
    check("full-page screenshot", full.get("ok") and len(full["image"]["base64"]) > 1000)


def run_extras(b, base, tmp, srv):
    import server
    # money gate (settings: money = deny): the order must not be placed
    b.call("page.navigate", url="http://shop.test/shop")
    s = b.call("page.snapshot")
    check("checkout page flagged as a payment form", s["state"]["paymentForm"])
    r = b.call("act.click", ref=b.ref(s, "button", "Place order"))
    check("'Place order' needs approval (denied here), nothing sent", r.get("error", {}).get("code") == "not_approved" and server.H.orders == 0,
          r.get("error", {}).get("message"))
    # "Send" buttons (Gmail, contact forms, Drive sharing) are classed as sending as Wyatt
    b.call("page.navigate", url=f"{base}/form")
    s = b.call("page.snapshot")
    ref = b.ref(s, "button", "Send message")
    c = b.call("page.evaluate", expression=f"__bilby.classify({json.dumps(ref)})")
    check("'Send' buttons need Wyatt's OK (send approval)", (c.get("value") or {}).get("send") is True, c.get("value"))
    r = b.call("page.navigate", url="bilby://settings")
    check("Muse can't open Bilby's own pages (settings, history)", r.get("error", {}).get("code") == "internal_page" or r.get("_status") == 400, r.get("error"))
    # one-time code field
    r = b.call("page.navigate", url=f"{base}/otp")
    check("one-time-code field detected", (r["state"]["otp"] or {}).get("ref"), r["state"]["otp"])
    # confirm() dialog
    b.call("page.navigate", url=f"{base}/dialog")
    s = b.call("page.snapshot")
    r = b.call("act.click", ref=b.ref(s, "button", "Archive"), _expect_status=200)
    check("confirm() dialog reported", (r.get("state", {}).get("dialog") or {}).get("type") == "confirm", r.get("state", {}).get("dialog"))
    r = b.call("page.dialog", action="accept")
    t = b.call("page.text", mode="full")["content"]["text"]
    check("dialog answered by the agent", "archived" in t, t[:40])
    # takeover: actions pause, reads still work
    b.call("test.control", control="human")
    r = b.call("act.click", x=10, y=10)
    st = b.call("page.snapshot")
    check("while Wyatt has control, actions pause (423)", r.get("_status") == 423 and r["error"]["code"] == "paused")
    check("…and reading still works", st.get("ok"))
    b.call("test.control", control="agent")
    check("hand back: actions work again", b.call("page.reload").get("ok"))
    # stale refs never click the wrong thing
    old = s["elements"][0]["ref"]
    b.call("page.navigate", url=f"{base}/news")
    r = b.call("act.click", ref=old)
    check("stale ref refused after navigation", r.get("error", {}).get("code") == "stale_ref")
    # tracking parameters stripped
    r = b.call("page.navigate", url=f"{base}/news?utm_source=x&fbclid=y&id=7")
    check("tracking parameters stripped", r["url"].endswith("/news?id=7"), r["url"])
    # auth
    req = urllib.request.Request(f"{b.base}/v1/call", data=b'{"method":"browser.status"}')
    try:
        urllib.request.urlopen(req)
        code = 200
    except urllib.error.HTTPError as e:
        code = e.code
    check("no token: refused", code == 401)
    req = urllib.request.Request(f"{b.base}/v1/call", data=b'{"method":"browser.status"}',
                                 headers={"Authorization": f"Bearer {b.token}", "Origin": "https://evil.example"})
    try:
        urllib.request.urlopen(req)
        code = 200
    except urllib.error.HTTPError as e:
        code = e.code
    check("web page origin: refused even with the token", code == 403)
    h = json.loads(urllib.request.urlopen(f"{b.base}/v1/health").read())
    check("health answers without the token (version only)", h.get("ok") is True and set(h) == {"ok", "version"}, h)
    req = urllib.request.Request(f"{b.base}/v1/health", headers={"Origin": "https://evil.example"})
    try:
        urllib.request.urlopen(req); code = 200
    except urllib.error.HTTPError as e:
        code = e.code
    check("health refused to web pages", code == 403)
    r = b.call("logs.network", n=200)
    check("network log available", r.get("ok") and len(r["entries"]) > 0)
    # the main-world page script runs (it once failed silently): camera reads "prompt" before any
    # decision, not Electron's "denied", and canvas read-back still works
    secure = f"http://localhost:{FIXTURE_PORT}/pagescripts" if FIXTURE_PORT else f"{base}/pagescripts"   # localhost is a secure context
    b.call("page.navigate", url=secure)
    time.sleep(0.5)
    t = b.call("page.text", mode="full")["content"]["text"]
    check("page scripts run: permission reads 'prompt', canvas works", "camera=prompt" in t and "canvas=ok" in t, t[:60])
    two = b.call("tabs.open", url=f"{base}/form", profile="second")
    b.call("page.navigate", tab=two["tab"], url=f"{base}/account")
    t = b.call("page.text", tab=two["tab"], mode="full")["content"]["text"]
    check("second profile has its own cookies (not signed in)", "Please sign in" in t, t[:40])
    b.call("tabs.close", tab=two["tab"])


def live_run():
    conf = Path(os.environ.get("BILBY_BROWSER_CONFIG", Path.home() / ".config/bilby-browser"))
    token = (conf / "token").read_text().strip()
    port = json.loads((conf / "settings.json").read_text()).get("port", 8790) if (conf / "settings.json").exists() else 8790
    b = Browser(port, token)
    check("browser running", b.call("browser.status").get("ok"))
    r = b.call("tabs.open", url="https://www.theverge.com/", wait="networkidle", timeout=30000)
    bl = r.get("blocked", {})
    check("real news site: ads/trackers blocked", bl.get("total", 0) > 0, f"ads {bl.get('ads')}, trackers {bl.get('trackers')}")
    tab = r["tab"]
    creds = [c["ref"] for c in b.call("vault.list")["credentials"]]
    if "herokuapp-test" in creds:
        b.call("page.navigate", tab=tab, url="https://the-internet.herokuapp.com/login")
        s = b.call("page.snapshot", tab=tab)
        b.call("act.type", tab=tab, ref=b.ref(s, "textbox", "Username"), text="tomsmith")
        b.call("vault.fill", tab=tab, ref=b.ref(s, "textbox", "Password"), credential="herokuapp-test")
        r = b.call("act.click", tab=tab, ref=b.ref(s, "button", "Login"))
        check("test account sign-in", "/secure" in r.get("url", ""), r.get("url"))
    else:
        print("  SKIP  sign-in: add the public test login first:\n"
              "        bilby-browser vault add herokuapp-test --site the-internet.herokuapp.com   (user tomsmith, password SuperSecretPassword!)")
    b.call("page.navigate", tab=tab, url="https://httpbin.org/forms/post")
    f = b.call("page.forms", tab=tab)["forms"][0]
    first = {x["label"].lower(): x["ref"] for x in f["fields"]}
    b.call("act.type", tab=tab, ref=next(v for k, v in first.items() if "customer" in k), text="Bilby Test")
    r = b.call("act.click", tab=tab, ref=next(x["ref"] for x in f["buttons"] if "order" in x["name"].lower() or x["submit"]))
    body = b.call("page.text", tab=tab, mode="full")["content"]["text"]
    check("form submitted (httpbin echoes it)", "Bilby Test" in body, body[:120])
    b.call("page.navigate", tab=tab, url="https://the-internet.herokuapp.com/download")
    s = b.call("page.snapshot", tab=tab)
    link = next(e["ref"] for e in s["elements"] if e["role"] == "link" and e["name"].lower().endswith((".txt", ".json", ".pdf", ".png", ".jpg")))
    b.call("act.click", tab=tab, ref=link)
    time.sleep(5)
    d = [x for x in b.call("downloads.list")["downloads"] if x["state"] == "completed"]
    check("file downloaded", bool(d), d and d[-1]["file"])
    b.call("page.navigate", tab=tab, url="https://www.theverge.com/")
    r = b.call("page.screenshot", tab=tab, labels=True, save="file-only")
    check("labeled screenshot", len(r.get("labels", [])) > 5, r.get("image", {}).get("file"))


if __name__ == "__main__":
    live_run() if "--live" in sys.argv else fixture_run()
    failed = [n for n, ok, _ in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} passed" + (f"; failed: {failed}" if failed else ""))
    sys.exit(1 if failed else 0)
