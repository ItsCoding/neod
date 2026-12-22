// The one page of the lock screen (neo-unlock-web). Inline CSS and JS, no external assets: it is served to a browser that
// cannot yet reach anything else of neo. Kept as a string, not a .html file, so that the compiled server carries it and no
// release step has to copy it.
//
// The password is only ever in the input field and in the body of one POST to /unlock. It is not stored, not put in a URL,
// a form action or a title, and the field has autocomplete off.

const STATE_PAGE_HTML = `<!doctype html>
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

// ---------------------------------------------------------------- variants

/**
 * The most the one-time code field takes. The code is 16 letters and digits and is shown as XXXX-XXXX-XXXX-XXXX (19 characters); the field has room for
 * dashes or spaces as well, and the server (page-server.ts) accepts the same number. A smaller number cuts a pasted code (the browser enforces it).
 */
export const CODE_INPUT_MAX = 32;

/**
 * The page of the lock screen. `state` is the page of the bind-based state lock (LOCK_PAGE_HTML, unchanged). The two preboot variants are
 * served by the unlock environment (apps/server/src/preboot/page-server.ts): the same look (the head and the style of the state page are
 * reused byte for byte), other words and another script.
 */
export type LockPageVariant =
	"state" | "preboot-unlock" | "preboot-set-password";

const MAIN_AT = STATE_PAGE_HTML.indexOf("<main>\n");
const PAGE_HEAD = STATE_PAGE_HTML.slice(0, MAIN_AT);
const PAGE_TAIL = "</script>\n</body>\n</html>\n";

const PREBOOT_COMMON_JS = `  var msg = document.getElementById("msg"), go = document.getElementById("go"), waiting = false;
  function say(text, bad) { msg.textContent = text; msg.className = bad ? "bad" : ""; }
  function waitForPanel() {
    if (waiting) return; waiting = true; go.disabled = true;
    say("Starting… this page opens the panel when it answers");
    var tries = 0;
    (function poll() {
      fetch("/healthz", { cache: "no-store", credentials: "omit" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
        if (j && j.ok === true) { location.replace("/"); return; }
        again();
      }, again);
      function again() { tries++; if (tries > 300) { say("The panel is not answering yet. Reload this page in a minute.", true); return; } setTimeout(poll, 2000); }
    })();
  }
  function post(path, password, form, field, again, code) {
    go.disabled = true; say("Checking...");
    var payload = { password: password };
    if (again !== undefined) payload.again = again;
    if (code !== undefined) payload.code = code;
    fetch(path, { method: "POST", cache: "no-store", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }, function () { return { status: r.status, body: {} }; }); })
      .then(function (r) {
        field.value = ""; if (form.pw2) form.pw2.value = "";
        if (r.status === 200) { waitForPanel(); return; }
        go.disabled = false;
        if (r.status === 401) say(r.body && r.body.message ? r.body.message : "Wrong password or recovery key.", true);
        else if (r.status === 429) { var s = r.body.retryAfterS || 60; go.disabled = true; say("Too many tries. Wait " + s + " seconds.", true); setTimeout(function () { go.disabled = false; say(""); }, s * 1000); }
        else if (r.status === 409) say(r.body && r.body.message ? r.body.message : "Another try is running. Wait a moment.", true);
        else say(r.body && r.body.message ? r.body.message : "Something went wrong.", true);
      }, function () { go.disabled = false; say("Could not reach the host.", true); });
  }
`;

const PREBOOT_UNLOCK_BODY = `<main>
<h1>neod is locked</h1>
<p>Enter the password or the recovery key to start the system.</p>
<form id="f" autocomplete="off">
<label for="pw">Password or recovery key</label>
<input id="pw" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" autofocus required maxlength="512">
<button id="go" type="submit">Unlock</button>
</form>
<div id="msg" role="status" aria-live="polite"></div>
</main>
<script>
(function () {
  var form = document.getElementById("f"), pw = document.getElementById("pw");
${PREBOOT_COMMON_JS}  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!pw.value) return;
    post("/unlock", pw.value, form, pw);
  });
  fetch("/status", { cache: "no-store", credentials: "omit" }).then(function (r) { return r.json(); }).then(function (s) { if (s.state === "opened") waitForPanel(); }, function () {});
})();
`;

const PREBOOT_SET_PASSWORD_BODY = `<main>
<h1>Encrypt this disk</h1>
<p>Choose the password that opens it after every start. 12 to 512 characters. The one-time code is the one that <code>neo-preboot inplace encrypt</code> showed when the request was armed.</p>
<form id="f" autocomplete="off">
<label for="code">One-time code</label>
<input id="code" name="code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" autofocus required maxlength="${CODE_INPUT_MAX}">
<label for="pw" style="margin-top:12px">Password</label>
<input id="pw" name="pw" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required minlength="12" maxlength="512">
<label for="pw2" style="margin-top:12px">Password again</label>
<input id="pw2" name="pw2" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required minlength="12" maxlength="512">
<button id="go" type="submit">Encrypt this disk</button>
</form>
<div id="msg" role="status" aria-live="polite"></div>
</main>
<script>
(function () {
  var form = document.getElementById("f"), pw = document.getElementById("pw"), pw2 = document.getElementById("pw2"), code = document.getElementById("code");
  form.pw2 = pw2;
${PREBOOT_COMMON_JS}  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (code.value.replace(/[^A-Za-z0-9]/g, "").length < 16) { say("Enter the one-time code.", true); return; }
    if (pw.value.length < 12 || pw.value.length > 512) { say("The password needs 12 to 512 characters.", true); return; }
    if (pw.value !== pw2.value) { say("The two passwords differ.", true); return; }
    post("/set-password", pw.value, form, pw, pw2.value, code.value);
  });
})();
`;

const withTitle = (title: string): string =>
	PAGE_HEAD.replace("<title>neod is locked</title>", `<title>${title}</title>`);

export function lockPageHtml(variant: LockPageVariant): string {
	switch (variant) {
		case "state":
			return STATE_PAGE_HTML;
		case "preboot-unlock":
			return withTitle("neod is locked") + PREBOOT_UNLOCK_BODY + PAGE_TAIL;
		case "preboot-set-password":
			return (
				withTitle("Encrypt this disk") + PREBOOT_SET_PASSWORD_BODY + PAGE_TAIL
			);
	}
}

export const LOCK_PAGE_HTML = lockPageHtml("state");
