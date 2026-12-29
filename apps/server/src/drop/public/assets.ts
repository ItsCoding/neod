import { createHash } from "node:crypto";
import { DIRECT_SCRIPT } from "./assets-direct.js";
import { ROOM_SCRIPT, ROOM_STYLE } from "./assets-room.js";
import { ICON_STYLE } from "./icons.js";
import { withTexts } from "./script-texts.js";
import { UPLOAD_TEXTS } from "./texts.js";

// The static files of the public pages. They are kept as text here (not as files next to the code) so that they are in the
// build whatever copies it, and served from memory: the public service reads no file. A script has no backtick, no dollar
// brace and no backslash in it (it lives in a template string); it has no dependency and runs under the page's CSP
// (script-src 'self'). Its texts come from texts.ts and are read in the language of the page.

const UPLOAD_SOURCE = `"use strict";
(function () {
  var root = document.getElementById("drop-upload");
  if (!root) return;
  var LANG = document.documentElement && document.documentElement.lang === "de" ? "de" : "en";
  var TEXTS = __TEXTS__;
  var T = TEXTS[LANG];
  var base = root.getAttribute("data-base");
  var remaining = Number(root.getAttribute("data-remaining"));
  // what this page is for: a link to send files through (the default) or a room
  var room = root.getAttribute("data-noun") === "room";
  // the chunk the page asks for: the page may say a smaller one (tests); the server allows up to 50 MiB
  var CHUNK = Number(root.getAttribute("data-chunk")) || 8 * 1024 * 1024;
  var RETRIES = 5;
  var BUSY_WAIT = 5000;
  var BUSY_ASKS = 18;
  var input = document.getElementById("drop-input");
  var zone = document.getElementById("drop-zone");
  var list = document.getElementById("drop-list");
  // the parts of a send page that say "sent" once everything has arrived
  var title = document.getElementById("send-title");
  var sub = document.getElementById("send-text");
  var mark = document.getElementById("send-icon");
  var more = document.getElementById("send-more");

  function sleep(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }

  function size(n) {
    var units = ["B", "kB", "MB", "GB", "TB"];
    var i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    var number = i === 0 ? String(n) : n.toFixed(n < 10 ? 1 : 0);
    return (LANG === "de" ? number.replace(".", ",") : number) + " " + units[i];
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
    name.textContent = file.name;
    // how large it is matters while it goes; once it has arrived the name is enough
    var large = document.createElement("span");
    large.className = "large";
    large.textContent = " (" + size(file.size) + ")";
    name.appendChild(large);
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

  // Why the page takes nothing any more. A room's script knows whether its password changed.
  function gone() {
    var why = room && window.dropGone ? window.dropGone() : Promise.resolve(room ? T.goneRoom : T.goneLink);
    return why.then(function (message) { throw new Stop(message); });
  }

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
        ui.note.textContent = T.sending;
        return begun;
      }
      ui.note.textContent = T.waiting;
      return sleep(BUSY_WAIT).then(function () { return begin(file, ui, asked + 1); });
    });
  }

  function send(file, ui) {
    return begin(file, ui, 0).then(function (begun) {
      if (begun.status === 413) throw new Stop(room ? T.noRoomRoom : T.noRoomLink);
      if (begun.status === 404) return gone();
      if (begun.status === 409) throw new Stop(T.busy);
      if (begun.status !== 200) throw new Stop(T.notSent);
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
          if (res.status === 404) return gone();
          throw new Stop(T.notSent);
        });
      }
      function finish() {
        ui.note.textContent = T.finishing;
        return again(function () { return call("POST", "/upload/" + id + "/commit"); }).then(function (res) {
          if (res.status === 200) return;
          if (res.status === 202) return poll();
          throw new Stop(T.notSaved);
        });
      }
      function poll() {
        return sleep(2000).then(function () {
          return again(function () { return call("GET", "/upload/" + id + "/status"); });
        }).then(function (res) {
          if (res.status === 200 && res.json.state === "done") return;
          if (res.status === 200 && res.json.state === "committing") return poll();
          throw new Stop(T.notSaved);
        });
      }
      // An upload that fails for good gives its room back at once (best effort: a tab that is closed cannot; the stale sweep does).
      return next(0).then(finish).catch(function (error) {
        return call("POST", "/upload/" + id + "/abort").catch(function () {}).then(function () { throw error; });
      });
    });
  }

  var pending = 0;
  var arrived = 0;
  var failed = 0;

  // A send page whose files have all arrived says so, and offers to send more.
  function settled() {
    if (pending > 0 || failed > 0 || arrived === 0 || !more) return;
    var before = { title: title.textContent, sub: sub.textContent };
    title.textContent = arrived === 1 ? T.sentOne : T.sentMany.split("{n}").join(String(arrived));
    sub.textContent = arrived === 1 ? T.arrivedOne : T.arrivedMany;
    mark.className = "i i-done";
    zone.hidden = true;
    more.hidden = false;
    more.onclick = function () {
      title.textContent = before.title;
      sub.textContent = before.sub;
      mark.className = "i i-upload";
      list.textContent = "";
      zone.hidden = false;
      more.hidden = true;
      arrived = 0;
    };
  }

  var queue = Promise.resolve();
  function add(files) {
    // a new try starts clean: a file that failed before does not keep the page from saying that these have arrived
    if (pending === 0) failed = 0;
    Array.prototype.forEach.call(files, function (file) {
      var ui = row(file);
      if (file.size > remaining) {
        ui.note.textContent = room ? T.noRoomRoom : T.noRoomLink;
        ui.li.className = "failed";
        failed++;
        return;
      }
      ui.note.textContent = T.waiting;
      pending++;
      queue = queue.then(function () {
        ui.note.textContent = T.sending;
        return send(file, ui).then(function () {
          remaining -= file.size;
          ui.bar.value = ui.bar.max;
          ui.note.textContent = T.sent;
          var tick = document.createElement("span");
          tick.className = "i i-check";
          ui.note.appendChild(tick);
          ui.li.className = "done";
          pending--;
          arrived++;
          settled();
        }, function (error) {
          ui.note.textContent = error instanceof Stop ? error.message : T.checkConnection;
          ui.li.className = "failed";
          pending--;
          failed++;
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
      li.textContent = T.folder;
      list.appendChild(li);
    }
    add(picked);
  });
})();
`;

const SCRIPT = withTexts(UPLOAD_SOURCE, UPLOAD_TEXTS);

const STYLE = `:root { color-scheme: light dark; --bg: #f6f7f9; --fg: #1b1f24; --muted: #56606d; --card: #fff; --line: #d6dbe2; --accent: #1f6feb; --on: #fff; --bad: #b42318; --good: #1a7f37; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171b; --fg: #e8ebef; --muted: #9aa5b3; --card: #1d2228; --line: #343c46; --accent: #5b9dff; --on: #071427; --bad: #ff8a80; --good: #6fd08c; } }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 24px 16px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
ul { list-style: none; }
.card, .card form, #room, #room-main, #room-compose, #drop-upload, #room-direct, .inner { display: flex; flex-direction: column; gap: 14px; }
.card { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 26px; }
.card.room { max-width: 640px; }
@media (max-width: 480px) { .card { padding: 20px; } }
h1 { font-size: 21px; line-height: 1.3; overflow-wrap: anywhere; }
h2 { font-size: 15px; margin-top: 4px; }
.head { display: flex; gap: 14px; align-items: flex-start; }
.headt { min-width: 0; flex: 1; display: flex; flex-direction: column; }
.ic { flex: none; width: 46px; height: 46px; border-radius: 12px; display: grid; place-items: center; border: 1px solid var(--line); color: var(--accent); }
.ic .i { width: 22px; height: 22px; }
.ic.small { width: 36px; height: 36px; border-radius: 9px; }
.ic.small .i { width: 17px; height: 17px; }
.muted, .until { color: var(--muted); font-size: 14.5px; }
.until { text-align: center; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: 10px; min-height: 46px; padding: 10px 18px; border-radius: 10px; border: 1px solid var(--accent); background: var(--accent); color: var(--on); font: inherit; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; }
.button.big { display: flex; width: 100%; min-height: 52px; font-size: 17px; }
.button.second { background: transparent; color: var(--accent); }
.button:disabled { opacity: 0.5; cursor: default; }
.square { flex: none; min-width: 46px; padding: 0 12px; border-color: var(--line); font-weight: 500; }
label { font-weight: 500; }
label[for="password"], label[for="room-name"], label[for="room-text"], label[for="room-direct-to"] { margin-bottom: -8px; }
input, select, textarea { width: 100%; min-width: 0; min-height: 46px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--fg); font: inherit; }
input[aria-invalid="true"] { border-color: var(--bad); }
.error { color: var(--bad); }
.files, .feed { border: 1px solid var(--line); border-radius: 10px; }
.files { max-height: 320px; overflow: auto; }
.files li { display: flex; justify-content: space-between; gap: 12px; padding: 9px 12px; border-bottom: 1px solid var(--line); font-size: 14.5px; }
.files li:last-child { border-bottom: 0; }
.files span:first-child { min-width: 0; overflow-wrap: anywhere; }
.line { display: flex; gap: 8px; }
.preview { display: block; width: 100%; max-height: 60vh; object-fit: contain; border-radius: 10px; background: var(--bg); }
.line .button { flex: none; font-weight: 500; }
.feedhead { align-items: center; justify-content: space-between; }
summary { cursor: pointer; color: var(--accent); min-height: 34px; display: flex; align-items: center; }
.offscreen { position: absolute; width: 1px; height: 1px; min-height: 0; padding: 0; opacity: 0; overflow: hidden; }
.offscreen:focus-visible + label { outline: 3px solid var(--accent); outline-offset: 2px; }
#drop-zone[data-kind="drop"] label { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; min-height: 190px; padding: 20px; border: 2px dashed var(--line); border-radius: 12px; text-align: center; cursor: pointer; }
#drop-zone[data-kind="drop"] .i { width: 30px; height: 30px; color: var(--accent); }
#drop-zone[data-kind="drop"] b { font-size: 18px; color: var(--accent); }
#drop-zone.over label { border-color: var(--accent); border-style: dashed; }
#drop-list:empty { display: none; }
#drop-list { border: 1px solid var(--line); border-radius: 10px; }
#drop-list li { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; row-gap: 4px; padding: 9px 12px; border-bottom: 1px solid var(--line); font-size: 14.5px; overflow-wrap: anywhere; }
#drop-list li:last-child { border-bottom: 0; }
#drop-list progress, #drop-list .note { grid-column: 1 / -1; }
#drop-list progress { width: 100%; }
#drop-list li.done progress, #drop-list li.done .large { display: none; }
#drop-list li.done .note { grid-column: 2; grid-row: 1; }
#drop-list .note { display: flex; align-items: center; gap: 6px; font-size: 14px; color: var(--muted); }
#drop-list .note .i { order: -1; width: 16px; height: 16px; }
#drop-list li.done .note { color: var(--good); }
#drop-list li.failed, #drop-list li.failed .note { color: var(--bad); }
footer a { color: var(--muted); font-size: 13.5px; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
[hidden] { display: none !important; }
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
		STYLE + ROOM_STYLE + ICON_STYLE,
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
