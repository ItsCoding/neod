import { createHash } from "node:crypto";
import { DIRECT_SCRIPT } from "./assets-direct.js";
import { ROOM_SCRIPT, ROOM_STYLE } from "./assets-room.js";

// The two static files of the public pages. They are kept as text here (not as files next to the code) so that they are in the
// build whatever copies it, and served from memory: the public service reads no file. The script has no backtick and no dollar
// brace in it (it lives in a template string); it has no dependency and runs under the page's CSP (script-src 'self').

const SCRIPT = `"use strict";
(function () {
  var root = document.getElementById("drop-upload");
  if (!root) return;
  var base = root.getAttribute("data-base");
  var remaining = Number(root.getAttribute("data-remaining"));
  // what this page is called in its messages: "link" (the default) or "room"
  var noun = root.getAttribute("data-noun") || "link";
  // the chunk the page asks for: the page may say a smaller one (tests); the server allows up to 50 MiB
  var CHUNK = Number(root.getAttribute("data-chunk")) || 8 * 1024 * 1024;
  var RETRIES = 5;
  var BUSY_WAIT = 5000;
  var BUSY_ASKS = 18;
  var input = document.getElementById("drop-input");
  var zone = document.getElementById("drop-zone");
  var list = document.getElementById("drop-list");

  function sleep(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }

  function size(n) {
    var units = ["B", "KB", "MB", "GB", "TB"];
    var i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return (i === 0 ? String(n) : n.toFixed(n < 10 ? 1 : 0)) + " " + units[i];
  }

  function hex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
      return b.toString(16).padStart(2, "0");
    }).join("");
  }

  function call(method, path, body, headers) {
    var init = { method: method, credentials: "same-origin", headers: headers || {} };
    if (body !== undefined) init.body = body;
    return fetch(base + path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        return { status: res.status, json: json };
      });
    });
  }

  function row(file) {
    var li = document.createElement("li");
    var name = document.createElement("span");
    name.className = "name";
    name.textContent = file.name + " (" + size(file.size) + ")";
    var bar = document.createElement("progress");
    bar.max = Math.max(1, file.size);
    bar.value = 0;
    var note = document.createElement("span");
    note.className = "note";
    note.setAttribute("role", "status");
    li.appendChild(name);
    li.appendChild(bar);
    li.appendChild(note);
    list.appendChild(li);
    return { bar: bar, note: note, li: li };
  }

  function Stop(message) { this.message = message; }

  // One request that is tried again when the connection fails; an answer from the server is never retried here.
  function again(run) {
    var attempt = 0;
    function go() {
      return run().catch(function (error) {
        if (error instanceof Stop || attempt >= RETRIES) throw error;
        attempt++;
        return sleep(Math.min(8000, 500 * Math.pow(2, attempt))).then(go);
      });
    }
    return go();
  }

  // The server takes one file at a time from a guest (409). It gives up an upload that sends nothing after a minute (a tab that was
  // closed, an abort that did not get through), so a file asks again for longer than that before it says so.
  function begin(file, ui, asked) {
    return again(function () {
      return call("POST", "/upload/begin", JSON.stringify({ name: file.name, size: file.size, kind: "file" }), { "content-type": "application/json" });
    }).then(function (begun) {
      if (begun.status !== 409 || asked >= BUSY_ASKS) {
        ui.note.textContent = "Sending";
        return begun;
      }
      ui.note.textContent = "Waiting";
      return sleep(BUSY_WAIT).then(function () { return begin(file, ui, asked + 1); });
    });
  }

  function send(file, ui) {
    return begin(file, ui, 0).then(function (begun) {
      if (begun.status === 413) throw new Stop("This " + noun + " has no room left for that file.");
      if (begun.status === 404) throw new Stop("This " + noun + " is not available any more.");
      if (begun.status === 409) throw new Stop("Another file is still being sent. Try again when it is done.");
      if (begun.status !== 200) throw new Stop("That file could not be sent.");
      var id = begun.json.id;
      var chunkBytes = Math.min(CHUNK, begun.json.chunkBytes || CHUNK);
      function next(offset) {
        ui.bar.value = offset;
        if (offset >= file.size) return Promise.resolve();
        var piece = file.slice(offset, Math.min(file.size, offset + chunkBytes));
        return piece.arrayBuffer().then(function (data) {
          return crypto.subtle.digest("SHA-256", data).then(function (digest) {
            return again(function () {
              return call("PUT", "/upload/" + id + "/chunk?offset=" + offset, data, { "content-type": "application/octet-stream", "x-drop-sha256": hex(digest) });
            });
          });
        }).then(function (res) {
          if (res.status === 200) return next(res.json.received);
          if (res.status === 409 && typeof res.json.received === "number") return next(res.json.received);
          if (res.status === 404) throw new Stop("This " + noun + " is not available any more.");
          throw new Stop("That file could not be sent.");
        });
      }
      function finish() {
        ui.note.textContent = "Finishing";
        return again(function () { return call("POST", "/upload/" + id + "/commit"); }).then(function (res) {
          if (res.status === 200) return;
          if (res.status === 202) return poll();
          throw new Stop("That file could not be saved.");
        });
      }
      function poll() {
        return sleep(2000).then(function () {
          return again(function () { return call("GET", "/upload/" + id + "/status"); });
        }).then(function (res) {
          if (res.status === 200 && res.json.state === "done") return;
          if (res.status === 200 && res.json.state === "committing") return poll();
          throw new Stop("That file could not be saved.");
        });
      }
      // An upload that fails for good gives its room back at once (best effort: a tab that is closed cannot; the stale sweep does).
      return next(0).then(finish).catch(function (error) {
        return call("POST", "/upload/" + id + "/abort").catch(function () {}).then(function () { throw error; });
      });
    });
  }

  var queue = Promise.resolve();
  function add(files) {
    Array.prototype.forEach.call(files, function (file) {
      var ui = row(file);
      if (file.size > remaining) {
        ui.note.textContent = "This " + noun + " has no room left for that file.";
        ui.li.className = "failed";
        return;
      }
      ui.note.textContent = "Waiting";
      queue = queue.then(function () {
        ui.note.textContent = "Sending";
        return send(file, ui).then(function () {
          remaining -= file.size;
          ui.bar.value = ui.bar.max;
          ui.note.textContent = "Sent";
          ui.li.className = "done";
        }, function (error) {
          ui.note.textContent = error instanceof Stop ? error.message : "That file could not be sent. Check the connection and try again.";
          ui.li.className = "failed";
        });
      });
    });
  }

  // the room page sends what is pasted into it through the same queue
  window.dropAdd = add;

  input.addEventListener("change", function () { add(input.files); input.value = ""; });
  ["dragenter", "dragover"].forEach(function (name) {
    zone.addEventListener(name, function (event) { event.preventDefault(); zone.className = "over"; });
  });
  ["dragleave", "drop"].forEach(function (name) {
    zone.addEventListener(name, function (event) { event.preventDefault(); zone.className = ""; });
  });
  zone.addEventListener("drop", function (event) {
    var picked = [];
    var items = event.dataTransfer ? event.dataTransfer.items : null;
    var files = event.dataTransfer ? event.dataTransfer.files : [];
    for (var i = 0; i < files.length; i++) {
      var entry = items && items[i] && items[i].webkitGetAsEntry ? items[i].webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) continue;
      picked.push(files[i]);
    }
    if (picked.length < files.length) {
      var li = document.createElement("li");
      li.className = "failed";
      li.textContent = "A folder cannot be sent. Put it in a zip file first.";
      list.appendChild(li);
    }
    add(picked);
  });
})();
`;

const STYLE = `:root { color-scheme: light dark; --bg: #f6f7f9; --fg: #1b1f24; --muted: #5b6573; --card: #fff; --line: #d6dbe2; --accent: #1f6feb; --bad: #b42318; --good: #1a7f37; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171b; --fg: #e8ebef; --muted: #9aa5b3; --card: #1d2228; --line: #343c46; --accent: #5b9dff; --bad: #ff8a80; --good: #6fd08c; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { width: 100%; max-width: 560px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 28px; }
h1 { margin: 0 0 4px; font-size: 1.35rem; word-break: break-word; }
p { margin: 8px 0; }
.muted { color: var(--muted); font-size: 0.9rem; }
.button { display: inline-block; margin: 8px 8px 0 0; padding: 10px 18px; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent); color: #fff; font: inherit; text-decoration: none; cursor: pointer; }
.button.secondary { background: transparent; color: var(--accent); }
.files { margin: 16px 0 0; padding: 0; list-style: none; max-height: 240px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; }
.files li { display: flex; justify-content: space-between; gap: 12px; padding: 6px 12px; border-bottom: 1px solid var(--line); font-size: 0.9rem; }
.files li:last-child { border-bottom: 0; }
.files span:first-child { word-break: break-all; }
form label { display: block; margin: 12px 0 4px; }
input[type="password"] { width: 100%; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); font: inherit; }
.error { color: var(--bad); }
#drop-zone { margin: 16px 0; padding: 32px 16px; text-align: center; border: 2px dashed var(--line); border-radius: 12px; }
#drop-zone.over { border-color: var(--accent); }
#drop-list { margin: 0; padding: 0; list-style: none; }
#drop-list li { display: grid; grid-template-columns: 1fr; gap: 4px; padding: 8px 0; border-bottom: 1px solid var(--line); }
#drop-list progress { width: 100%; }
#drop-list .note { font-size: 0.85rem; color: var(--muted); }
#drop-list li.done .note { color: var(--good); }
#drop-list li.failed .note, #drop-list li.failed { color: var(--bad); }
`;

export interface Asset {
	path: string;
	type: string;
	body: Buffer;
	etag: string;
}

function asset(path: string, type: string, text: string): Asset {
	const body = Buffer.from(text, "utf8");
	return {
		path,
		type,
		body,
		etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`,
	};
}

export const SCRIPT_PATH = "/assets/drop-public.js";
export const STYLE_PATH = "/assets/drop-public.css";
export const ROOM_SCRIPT_PATH = "/assets/drop-room.js";
export const DIRECT_SCRIPT_PATH = "/assets/drop-direct.js";

export const ASSETS: Record<string, Asset> = {
	[SCRIPT_PATH]: asset(SCRIPT_PATH, "text/javascript; charset=utf-8", SCRIPT),
	[STYLE_PATH]: asset(
		STYLE_PATH,
		"text/css; charset=utf-8",
		STYLE + ROOM_STYLE,
	),
	[ROOM_SCRIPT_PATH]: asset(
		ROOM_SCRIPT_PATH,
		"text/javascript; charset=utf-8",
		ROOM_SCRIPT,
	),
	[DIRECT_SCRIPT_PATH]: asset(
		DIRECT_SCRIPT_PATH,
		"text/javascript; charset=utf-8",
		DIRECT_SCRIPT,
	),
};
