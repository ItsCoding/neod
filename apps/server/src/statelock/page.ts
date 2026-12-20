// The one page of the lock screen (neo-unlock-web). Inline CSS and JS, no external assets: it is served to a browser that
// cannot yet reach anything else of neo. Kept as a string, not a .html file, so that the compiled server carries it and no
// release step has to copy it.
//
// The password is only ever in the input field and in the body of one POST to /unlock. It is not stored, not put in a URL,
// a form action or a title, and the field has autocomplete off.

export const LOCK_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>neod is locked</title>
<style>
:root { color-scheme: dark light; --bg: #000; --surface: #0a0a0a; --line: #222; --text: #f2f2f2; --dim: #8a8a8a; --accent: #4f95ff; --on-accent: #06142e; --bad: #ff6b6b; }
@media (prefers-color-scheme: light) { :root { --bg: #fafafa; --surface: #fff; --line: #e2e2e4; --text: #111; --dim: #666; --accent: #0b63e5; --on-accent: #fff; --bad: #c62828; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { width: min(360px, 92vw); background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 28px 24px; }
h1 { margin: 0 0 4px; font-size: 20px; font-weight: 600; }
p { margin: 0 0 18px; color: var(--dim); }
label { display: block; font-size: 13px; color: var(--dim); margin-bottom: 6px; }
input { width: 100%; padding: 10px 12px; font: inherit; color: var(--text); background: transparent; border: 1px solid var(--line); border-radius: 8px; }
input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
button { width: 100%; margin-top: 14px; padding: 10px 12px; font: inherit; font-weight: 600; color: var(--on-accent); background: var(--accent); border: 0; border-radius: 8px; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
#msg { min-height: 1.4em; margin-top: 14px; font-size: 13px; color: var(--dim); }
#msg.bad { color: var(--bad); }
</style>
</head>
<body>
<main>
<h1>neod is locked</h1>
<p>Enter the password to open the encrypted state. neod starts when it is open.</p>
<form id="f" autocomplete="off">
<label for="pw">Password</label>
<input id="pw" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" autofocus required maxlength="512">
<button id="go" type="submit">Unlock</button>
</form>
<div id="msg" role="status" aria-live="polite"></div>
</main>
<script>
(function () {
  var form = document.getElementById("f"), pw = document.getElementById("pw"), go = document.getElementById("go"), msg = document.getElementById("msg");
  var polling = false, seenStarting = false;
  function say(text, bad) { msg.textContent = text; msg.className = bad ? "bad" : ""; }
  function waitForPanel() {
    say("neod is starting. This page opens the panel when it is ready.");
    var tries = 0;
    (function poll() {
      fetch("/healthz", { cache: "no-store", credentials: "omit" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
        if (j && j.ok === true) { location.replace("/"); return; }
        again();
      }, again);
      function again() { tries++; if (tries > 90) say("The panel is not answering yet. Reload this page in a minute.", true); setTimeout(poll, 2000); }
    })();
  }
  function poll() {
    if (polling) return; polling = true;
    (function tick() {
      fetch("/status", { cache: "no-store", credentials: "omit" }).then(function (r) { return r.json(); }).then(function (s) {
        if (s.state === "ready") { setTimeout(waitForPanel, 3500); return; }
        if (s.state === "locked") { polling = false; go.disabled = false; say(""); return; }
        if (s.state === "start-failed") { say("The volume is open, but the state could not be started" + (s.detail ? " (" + s.detail + ")" : "") + ". Log in over SSH and look at: systemctl status neo-state-mount.service neo-state-binds.service", true); setTimeout(tick, 5000); return; }
        if (s.state === "starting") seenStarting = true;
        say(s.state === "opening" ? "Opening..." : s.checking ? "Starting neod... The file system is being checked first; this can take a long time. Do not restart the host." : "Starting neod...");
        setTimeout(tick, 1500);
      }, function () { if (seenStarting) { waitForPanel(); } else { setTimeout(tick, 2000); } });
    })();
  }
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var secret = pw.value;
    if (!secret) return;
    go.disabled = true; say("Checking...");
    fetch("/unlock", { method: "POST", cache: "no-store", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: secret }) })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
      .then(function (r) {
        pw.value = "";
        if (r.status === 200) { poll(); return; }
        go.disabled = false;
        if (r.status === 401) say("Wrong password.", true);
        else if (r.status === 429) { go.disabled = true; say("Too many tries. Wait " + (r.body.retryAfter || 60) + " seconds.", true); setTimeout(function () { go.disabled = false; say(""); }, (r.body.retryAfter || 60) * 1000); }
        else if (r.status === 409) { say("Another unlock is running. Wait a moment.", true); poll(); }
        else say(r.body && r.body.message ? r.body.message : "Something went wrong.", true);
      }, function () { go.disabled = false; say("Could not reach the host.", true); });
  });
  poll();
})();
</script>
</body>
</html>
`;
