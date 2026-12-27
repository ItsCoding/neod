// The script and the style of a room page. Kept as text like the other assets (see assets.ts): served from memory, no file is read.
// The script lives in a template string, so it has no backtick, no dollar brace and no backslash in it, and it has no dependency;
// it runs under the page's CSP (script-src 'self', no inline script).

export const ROOM_SCRIPT = `"use strict";
(function () {
  var root = document.getElementById("room");
  if (!root) return;
  var base = root.getAttribute("data-base");
  var joinForm = document.getElementById("room-join");
  var nameInput = document.getElementById("room-name");
  var main = document.getElementById("room-main");
  var feedList = document.getElementById("room-feed");
  var memberList = document.getElementById("room-members");
  var statusLine = document.getElementById("room-status");
  var textBox = document.getElementById("room-text");
  var sendButton = document.getElementById("room-send");
  var closedNote = document.getElementById("room-closed");
  var uploadBox = document.getElementById("drop-upload");
  var KEY = "drop-name:" + base;
  // a post is at most 64 KiB of text; the socket takes 64 KiB a message, with its wrapper
  var POST_MAX_BYTES = 60000;
  var HEARTBEAT_MS = 20000;

  var self = null;
  var socket = null;
  var beat = null;
  var retry = 0;
  var over = false;
  var items = [];
  var members = [];
  var directs = [];

  function remember(name) { try { sessionStorage.setItem(KEY, name); } catch (e) {} }
  function recall() { try { return sessionStorage.getItem(KEY); } catch (e) { return null; } }

  function say(message, bad) {
    statusLine.textContent = message || "";
    statusLine.className = bad ? "error" : "muted";
  }

  function size(n) {
    var units = ["B", "KB", "MB", "GB", "TB"];
    var i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return (i === 0 ? String(n) : n.toFixed(n < 10 ? 1 : 0)) + " " + units[i];
  }

  function pad(n) { return n < 10 ? "0" + n : String(n); }
  function clock(ms) {
    var d = new Date(ms);
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function day(ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function copy(text, note) {
    function done(ok) { note.textContent = ok ? "Copied" : "Could not copy"; setTimeout(function () { note.textContent = ""; }, 2000); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else {
      done(false);
    }
  }

  function renderMembers() {
    memberList.textContent = "";
    members.forEach(function (m) {
      memberList.appendChild(el("li", m.id === self ? "me" : "", m.id === self ? m.label + " (you)" : m.label));
    });
  }

  function renderItem(item) {
    var li = el("li", "item " + item.by);
    li.setAttribute("data-id", item.id);
    var head = el("div", "head");
    head.appendChild(el("span", "who", item.label));
    head.appendChild(el("span", "when muted", clock(item.createdAt)));
    li.appendChild(head);
    if (item.kind === "text") {
      li.appendChild(el("pre", "msg", item.text || ""));
      var row = el("div", "actions");
      var copyButton = el("button", "button secondary", "Copy");
      copyButton.type = "button";
      var note = el("span", "muted");
      copyButton.addEventListener("click", function () { copy(item.text || "", note); });
      row.appendChild(copyButton);
      row.appendChild(note);
      li.appendChild(row);
    } else {
      var folder = item.kind === "folder";
      li.appendChild(el("div", "file", item.name + " (" + size(item.size) + (folder && item.fileCount ? ", " + item.fileCount + (item.fileCount === 1 ? " file" : " files") : "") + ")"));
      var link = el("a", "button", folder ? "Download (zip)" : "Download");
      link.href = base + "/item/" + encodeURIComponent(item.id) + (folder ? "/zip" : "/content");
      li.appendChild(link);
    }
    if (item.by === "guest" && !item.kept && item.expiresAt) {
      li.appendChild(el("div", "muted small", "Available until " + day(item.expiresAt)));
    }
    return li;
  }

  function renderDirect(entry) {
    var li = el("li", "item direct");
    li.setAttribute("data-id", entry.id);
    li.appendChild(el("div", "head", clock(entry.at)));
    li.appendChild(el("div", "file", entry.from + " sent " + entry.name + " (" + size(entry.size) + ") directly to " + entry.to + ". Nothing is stored."));
    return li;
  }

  function renderFeed() {
    var all = [];
    items.forEach(function (item) { all.push({ at: item.createdAt, node: function () { return renderItem(item); } }); });
    directs.forEach(function (entry) { all.push({ at: entry.at, node: function () { return renderDirect(entry); } }); });
    all.sort(function (a, b) { return a.at - b.at; });
    var stick = feedList.scrollHeight - feedList.scrollTop - feedList.clientHeight < 80;
    feedList.textContent = "";
    all.forEach(function (entry) { feedList.appendChild(entry.node()); });
    if (stick) feedList.scrollTop = feedList.scrollHeight;
  }

  function emit(name, detail) {
    root.dispatchEvent(new CustomEvent(name, { detail: detail }));
  }

  function upsert(list, entry) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === entry.id) { list[i] = entry; return; }
    }
    list.push(entry);
  }

  function finish(message) {
    over = true;
    if (beat) clearInterval(beat);
    closedNote.textContent = message;
    closedNote.hidden = false;
    textBox.disabled = true;
    sendButton.disabled = true;
    if (uploadBox) uploadBox.hidden = true;
    emit("room:closed", {});
  }

  function handle(event) {
    if (event.type === "snapshot") {
      items = event.items;
      directs = event.directs;
      members = event.members;
      self = event.self;
      renderMembers();
      renderFeed();
      say("");
      emit("room:state", { self: self, members: members });
    } else if (event.type === "item") {
      upsert(items, event.item);
      renderFeed();
    } else if (event.type === "removed") {
      items = items.filter(function (item) { return item.id !== event.id; });
      renderFeed();
    } else if (event.type === "presence") {
      members = event.members;
      renderMembers();
      emit("room:state", { self: self, members: members });
    } else if (event.type === "direct") {
      upsert(directs, event.direct);
      renderFeed();
    } else if (event.type === "directOff") {
      emit("room:direct-off", {});
    } else if (event.type === "directOn") {
      emit("room:direct-on", {});
    } else if (event.type === "signal") {
      emit("room:signal", { from: event.from, data: event.data });
    } else if (event.type === "error") {
      // a refused message comes back with its text: into the box again, above what was typed since
      if (event.for === "post" && typeof event.text === "string") {
        textBox.value = textBox.value ? event.text + String.fromCharCode(10) + textBox.value : event.text;
      }
      say(event.message, true);
      emit("room:error", event);
    } else if (event.type === "closed") {
      finish("This room was closed.");
    }
  }

  function transmit(message) {
    if (!socket || socket.readyState !== 1) return false;
    socket.send(JSON.stringify(message));
    return true;
  }
  // direct.js (when the room allows direct transfers) sends its signalling through here
  root.addEventListener("room:send", function (event) { transmit(event.detail); });

  function connect() {
    var scheme = location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(scheme + "//" + location.host + base + "/ws");
    socket.onopen = function () {
      retry = 0;
      if (beat) clearInterval(beat);
      beat = setInterval(function () { transmit({ type: "ping" }); }, HEARTBEAT_MS);
    };
    socket.onmessage = function (message) {
      var event;
      try { event = JSON.parse(message.data); } catch (e) { return; }
      handle(event);
    };
    socket.onclose = function (event) {
      if (beat) clearInterval(beat);
      if (over) return;
      if (event.code === 1008) { finish("This room is not available any more."); return; }
      retry++;
      say("Reconnecting", false);
      setTimeout(connect, Math.min(15000, 1000 * Math.pow(2, Math.min(retry, 4))));
    };
  }

  function join(label) {
    return fetch(base + "/join", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(label ? { label: label } : {})
    }).then(function (res) {
      if (res.status === 413) throw new Error("This room is full.");
      if (res.status === 429) throw new Error("Too many tries. Wait a few minutes and try again.");
      if (res.status !== 200) throw new Error("This room is not available any more.");
      return res.json();
    }).then(function (json) {
      remember(json.member.label);
      joinForm.hidden = true;
      main.hidden = false;
      connect();
    });
  }

  function post() {
    var text = textBox.value;
    if (text.trim() === "") return;
    var message = { type: "post", text: text };
    if (new TextEncoder().encode(JSON.stringify(message)).length > POST_MAX_BYTES) {
      say("That text is too long. Put it in a file and send the file.", true);
      return;
    }
    if (!transmit(message)) { say("Not connected yet. Try again in a moment.", true); return; }
    textBox.value = "";
    say("");
  }

  joinForm.addEventListener("submit", function (event) {
    event.preventDefault();
    join(nameInput.value.trim()).catch(function (error) {
      var note = document.getElementById("room-join-error");
      note.textContent = error.message || "That did not work.";
    });
  });
  sendButton.addEventListener("click", post);
  textBox.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); post(); }
  });
  // a file pasted anywhere on the page is sent like a dropped file
  document.addEventListener("paste", function (event) {
    var files = event.clipboardData ? event.clipboardData.files : null;
    if (files && files.length > 0 && window.dropAdd && !over) {
      event.preventDefault();
      window.dropAdd(files);
    }
  });

  var saved = recall();
  if (saved) {
    nameInput.value = saved;
    join(saved).catch(function (error) {
      joinForm.hidden = false;
      document.getElementById("room-join-error").textContent = error.message || "That did not work.";
    });
  }
})();
`;

export const ROOM_STYLE = `
main.room { max-width: 760px; }
#room-join { margin: 16px 0; }
#room-join input { width: 100%; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); font: inherit; }
#room-members { margin: 8px 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 6px; }
#room-members li { padding: 2px 10px; border: 1px solid var(--line); border-radius: 999px; font-size: 0.85rem; }
#room-members li.me { border-color: var(--accent); }
#room-feed { margin: 12px 0; padding: 0; list-style: none; max-height: 50vh; overflow: auto; border: 1px solid var(--line); border-radius: 8px; }
#room-feed:empty::before { content: "Nothing here yet."; display: block; padding: 16px; color: var(--muted); }
#room-feed li.item { padding: 10px 12px; border-bottom: 1px solid var(--line); }
#room-feed li.item:last-child { border-bottom: 0; }
#room-feed .head { display: flex; justify-content: space-between; gap: 12px; font-size: 0.85rem; }
#room-feed .who { font-weight: 600; }
#room-feed .msg { margin: 6px 0; white-space: pre-wrap; word-break: break-word; font: inherit; }
#room-feed .file { margin: 6px 0; word-break: break-all; }
#room-feed .actions { display: flex; align-items: center; gap: 8px; }
#room-feed li.owner .who { color: var(--accent); }
#room-feed li.direct { color: var(--muted); }
.small { font-size: 0.8rem; }
#room-text { width: 100%; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); font: inherit; resize: vertical; }
#room-direct { margin: 16px 0; padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
#room-direct select { padding: 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); font: inherit; }
#room-direct-list { margin: 8px 0; padding: 0; list-style: none; }
#room-direct-list li { padding: 8px 0; border-top: 1px solid var(--line); }
#room-direct-list .prompt { margin: 8px 0; padding: 10px; border: 1px solid var(--accent); border-radius: 8px; }
#room-direct-list .actions { display: flex; flex-wrap: wrap; gap: 8px; }
#room-direct-list progress { width: 100%; }
[hidden] { display: none !important; }
`;
