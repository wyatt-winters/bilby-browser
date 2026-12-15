"""TEST FIXTURE (not a real site): a tiny local web server for Bilby Browser's end-to-end test.
Pages: news (with ad and tracker requests), login, contact form, download, shop (money button), OTP, dialog."""
import html
import http.server
import sys
import threading
import urllib.parse

NEWS = """<!doctype html><html><head><title>Daily Fixture News</title>
<script src="http://securepubads.g.doubleclick.net/tag/js/gpt.js"></script>
<script src="http://www.google-analytics.com/analytics.js"></script>
<script src="http://connect.facebook.net/en_US/fbevents.js"></script>
<link rel="stylesheet" href="/site.css"></head><body>
<nav><a href="/">Home</a> <a href="/login">Log in</a> <a href="/form">Contact</a> <a href="/download">Downloads</a></nav>
<div class="ad-slot" id="adcontainer" style="height:250px;background:#fc0">AD SLOT</div>
<article><h1>Local bilby spotted in town</h1><p class="byline">By Test Reporter</p>
<p>A bilby was seen near the library on Tuesday morning, delighting early commuters who stopped to watch.</p>
<p>Wildlife officers said the animal was healthy and likely wandered in from the nearby reserve during the night.</p>
<h2>What to do if you see one</h2><p>Keep your distance, keep pets inside, and call the wildlife line at 555-0100.</p>
<p>Read more on <a href="/form">our contact page</a> or browse <a href="/download">reports</a>.</p></article>
<img src="http://securepubads.g.doubleclick.net/pagead/ad.gif" width="1" height="1">
<footer>Copyright Fixture News</footer></body></html>"""

LOGIN = """<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in</h1>
<form method="post" action="/login"><label>Username <input name="username" autocomplete="username" required></label>
<label>Password <input type="password" name="password" autocomplete="current-password" required></label>
<button type="submit">Sign in</button></form></body></html>"""

FORM = """<!doctype html><html><head><title>Contact us</title></head><body><h1>Contact us</h1>
<form method="post" action="/thanks">
<label for="n">Your name</label><input id="n" name="name" required>
<label>Email <input type="email" name="email" required></label>
<label>Topic <select name="topic"><option value="">Pick one</option><option value="sales">Sales</option><option value="help">Help</option></select></label>
<label><input type="checkbox" name="news" value="yes"> Send me news</label>
<label>Message <textarea name="message"></textarea></label>
<table><caption>Office hours</caption><thead><tr><th>Day</th><th>Hours</th></tr></thead>
<tbody><tr><td>Mon</td><td>9-5</td></tr><tr><td>Sat</td><td>10-2</td></tr></tbody></table>
<button type="submit">Send message</button></form></body></html>"""

DOWNLOAD = """<!doctype html><html><head><title>Reports</title></head><body><h1>Reports</h1>
<a href="/files/report.csv">Download the 2026 report (CSV)</a></body></html>"""

SHOP = """<!doctype html><html><head><title>Checkout</title></head><body><h1>Checkout</h1><p>Total: $49.00</p>
<form method="post" action="/order"><label>Card number <input name="cardnumber" autocomplete="cc-number"></label>
<button type="submit">Place order</button></form></body></html>"""

OTP = """<!doctype html><html><head><title>Verify</title></head><body><h1>Enter the code we texted you</h1>
<form method="post" action="/thanks"><label>Verification code <input name="code" autocomplete="one-time-code" maxlength="6"></label>
<button>Verify</button></form></body></html>"""

DIALOG = """<!doctype html><html><head><title>Dialogs</title></head><body>
<button onclick="document.getElementById('r').textContent = confirm('Archive this item?') ? 'archived' : 'kept'">Archive</button>
<p id="r">waiting</p></body></html>"""


# TEST FIXTURE: shows what the browser's main-world page script did (permission state, canvas read-back).
PAGESCRIPTS = """<!doctype html><title>Page scripts</title><body><p id="r">waiting</p><script>
(async () => {
  const out = [];
  try { out.push('camera=' + (await navigator.permissions.query({name: 'camera'})).state); } catch (e) { out.push('camera=error'); }
  try { const c = document.createElement('canvas'); c.width = 4; c.height = 4; c.getContext('2d').getImageData(0, 0, 1, 1); c.toDataURL(); out.push('canvas=ok'); } catch (e) { out.push('canvas=error'); }
  document.getElementById('r').textContent = out.join(' ');
})();
</script></body>"""

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, body, ctype="text/html", code=200, headers=()):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        p = urllib.parse.urlparse(self.path).path
        pages = {"/": NEWS, "/news": NEWS, "/login": LOGIN, "/form": FORM, "/download": DOWNLOAD, "/shop": SHOP,
                 "/otp": OTP, "/dialog": DIALOG, "/pagescripts": PAGESCRIPTS}
        if p in pages:
            return self.send(pages[p])
        if p == "/site.css":
            return self.send("body{font-family:sans-serif;max-width:800px;margin:auto}", "text/css")
        if p == "/account":
            user = self.headers.get("Cookie", "")
            if "session=testuser" in user:
                return self.send("<!doctype html><title>Account</title><h1>Welcome, testuser</h1><p>You are signed in.</p>")
            return self.send("<!doctype html><title>Sign in</title><h1>Please sign in</h1>", code=200)
        if p == "/files/report.csv":
            return self.send("day,visitors\nmon,12\ntue,30\n", "text/csv",
                             headers=[("Content-Disposition", 'attachment; filename="report-2026.csv"')])
        # anything an ad/tracker host would serve (only reached if NOT blocked)
        self.send("/* tracker reached */", "application/javascript")

    def do_POST(self):
        p = urllib.parse.urlparse(self.path).path
        n = int(self.headers.get("Content-Length") or 0)
        form = urllib.parse.parse_qs(self.rfile.read(n).decode())
        f = {k: v[0] for k, v in form.items()}
        if p == "/login":
            if f.get("username") == "testuser" and f.get("password") == "s3cret-pass":
                return self.send("", code=303, headers=[("Location", "/account"), ("Set-Cookie", "session=testuser; Path=/; HttpOnly; Max-Age=86400")])
            return self.send("<!doctype html><title>Sign in</title><h1>Wrong password</h1>", code=401)
        if p == "/thanks":
            items = "".join(f"<li>{html.escape(k)}: {html.escape(v)}</li>" for k, v in sorted(f.items()))
            return self.send(f"<!doctype html><title>Thanks</title><h1>Thanks, message received</h1><ul>{items}</ul>")
        if p == "/order":
            H.orders += 1
            return self.send("<!doctype html><title>Order placed</title><h1>Order placed</h1>")
        self.send("no", code=404)

    orders = 0


def start(port=0):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


if __name__ == "__main__":
    s = start(int(sys.argv[1]) if len(sys.argv) > 1 else 8099)
    print("fixture on", s.server_address)
    threading.Event().wait()
