// The script and the style of a room page. Kept as text like the other assets (see assets.ts): served from memory, no file is read.
// The script lives in a template string, so it has no backtick, no dollar brace and no backslash in it, and it has no dependency;
// it runs under the page's CSP (script-src 'self', no inline script).

import { withTexts } from "./script-texts.js";
import { ROOM_TEXTS } from "./texts.js";

const SOURCE = `"use strict";
(function () {
  var root = document.getElementById("room");
  if (!root) return;
  var LANG = document.documentElement && document.documentElement.lang === "de" ? "de" : "en";
  var TEXTS = __TEXTS__;
  var T = TEXTS[LANG];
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
  var allButton = document.getElementById("room-all");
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

  // puts the values into the {blanks} of a text, each once
  function fill(text, values) {
    return text.replace(/[{]([a-z]+)[}]/g, function (all, key) { return key in values ? values[key] : all; });
  }

  function size(n) {
    var units = ["B", "kB", "MB", "GB", "TB"];
    var i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    var number = i === 0 ? String(n) : n.toFixed(n < 10 ? 1 : 0);
    return (LANG === "de" ? number.replace(".", ",") : number) + " " + units[i];
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function mark(name) {
    var node = el("span", "i i-" + name);
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  function badge(name) {
    var node = el("span", "ic small");
    node.appendChild(mark(name));
    return node;
  }

  function square(node, icon, label) {
    node.className = "button second square";
    node.setAttribute("aria-label", label);
    node.setAttribute("title", label);
    node.appendChild(mark(icon));
    return node;
  }

  function copy(text, note) {
    function done(ok) { note.textContent = ok ? T.copied : T.copyFailed; setTimeout(function () { note.textContent = ""; }, 2000); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else {
      done(false);
    }
  }

  // the server calls the owner "Owner"; a guest cannot take that name
  function who(name) { return name === "Owner" ? T.owner : name; }

  function renderMembers() {
    var names = [];
    members.forEach(function (m) {
      if (m.id === self) names.unshift(T.you);
      else names.push(who(m.label));
    });
    memberList.textContent = fill(T.here, { names: names.join(", ") });
  }

  function iconOf(item) {
    if (item.kind === "folder") return "folder";
    if (item.kind === "image") return "image";
    if (/[.](mp4|mov|webm|mkv|avi)$/i.test(item.name)) return "video";
    if (/[.]zip$/i.test(item.name)) return "archive";
    if (/[.]pdf$/i.test(item.name)) return "text";
    return "file";
  }

  function renderItem(item) {
    var li = el("li", "item " + item.by);
    li.setAttribute("data-id", item.id);
    var by = item.by === "owner" ? T.owner : item.label;
    var body = el("div", "headt");
    if (item.kind === "text") {
      var text = item.text || "";
      li.appendChild(badge("clipboard"));
      body.appendChild(el("pre", "msg", text));
      body.appendChild(el("span", "muted", by));
      var note = el("span", "muted");
      note.setAttribute("role", "status");
      body.appendChild(note);
      li.appendChild(body);
      var copyButton = square(el("button"), "copy", T.copy + ": " + item.name);
      copyButton.type = "button";
      copyButton.addEventListener("click", function () { copy(text, note); });
      li.appendChild(copyButton);
    } else {
      var folder = item.kind === "folder";
      var detail = [by];
      if (folder && item.fileCount) detail.push(item.fileCount === 1 ? T.oneFile : fill(T.manyFiles, { n: String(item.fileCount) }));
      detail.push(size(item.size));
      li.appendChild(badge(iconOf(item)));
      body.appendChild(el("b", "", item.name));
      body.appendChild(el("span", "muted", detail.join(" · ")));
      li.appendChild(body);
      var link = square(el("a"), "download", T.download + ": " + item.name);
      link.href = base + "/item/" + encodeURIComponent(item.id) + (folder ? "/zip" : "/content");
      li.appendChild(link);
    }
    return li;
  }

  function renderDirect(entry) {
    var li = el("li", "item direct");
    li.setAttribute("data-id", entry.id);
    li.appendChild(badge("send"));
    li.appendChild(el("div", "headt muted", fill(T.directLine, { from: who(entry.from), name: entry.name, size: size(entry.size), to: who(entry.to) })));
    return li;
  }

  // newest first
  function renderFeed() {
    var all = [];
    items.forEach(function (item) { all.push({ at: item.createdAt, node: function () { return renderItem(item); } }); });
    directs.forEach(function (entry) { all.push({ at: entry.at, node: function () { return renderDirect(entry); } }); });
    all.sort(function (a, b) { return b.at - a.at; });
    feedList.textContent = "";
    all.forEach(function (entry) { feedList.appendChild(entry.node()); });
    // one file has its own button
    if (allButton) allButton.hidden = items.filter(function (item) { return item.kind !== "text"; }).length < 2;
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

  // A sentence about why the guest is out, with the way back in when there is one.
  function tell(node, message) {
    node.textContent = message;
    if (message !== T.passwordAgain) return;
    var link = el("a", "button big second", T.enterPassword);
    link.href = base;
    node.appendChild(link);
  }

  // Why the room lets this page no longer in: opening the room again tells a new password from a room that is gone. It says
  // no more than opening the link would.
  function why() {
    return fetch(base, { credentials: "same-origin" }).then(function (res) {
      if (res.status !== 200) return T.gone;
      return res.text().then(function (page) { return page.indexOf(base + "/password") >= 0 ? T.passwordAgain : T.gone; });
    }).catch(function () { return T.gone; });
  }
  // the upload script asks the same when a file is refused
  window.dropGone = why;

  function finish(message) {
    over = true;
    if (beat) clearInterval(beat);
    tell(closedNote, message);
    closedNote.hidden = false;
    textBox.disabled = true;
    sendButton.disabled = true;
    if (uploadBox) uploadBox.hidden = true;
    if (allButton) allButton.hidden = true;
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
      say(event.reason === "quota" ? T.overQuota : event.reason === "forbidden" ? T.noDirect : T.refused, true);
      emit("room:error", event);
    } else if (event.type === "closed") {
      finish(T.closed);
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
      if (event.code === 1008) {
        over = true;
        why().then(finish);
        return;
      }
      retry++;
      say(T.reconnecting, false);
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
      if (res.status === 413) throw new Error(T.full);
      if (res.status === 429) throw new Error(T.tooMany);
      if (res.status !== 200) return why().then(function (message) { throw new Error(message); });
      return res.json();
    }).then(function (json) {
      remember(json.member.label);
      joinForm.hidden = true;
      main.hidden = false;
      connect();
    });
  }

  function joinFailed(error) {
    // what the browser says about a failed request is not in the page's language
    var known = [T.full, T.tooMany, T.gone, T.passwordAgain].indexOf(error.message) >= 0;
    tell(document.getElementById("room-join-error"), known ? error.message : T.failed);
  }

  function post() {
    var text = textBox.value;
    if (text.trim() === "") return;
    var message = { type: "post", text: text };
    if (new TextEncoder().encode(JSON.stringify(message)).length > POST_MAX_BYTES) {
      say(T.tooLong, true);
      return;
    }
    if (!transmit(message)) { say(T.notConnected, true); return; }
    textBox.value = "";
    say("");
  }

  joinForm.addEventListener("submit", function (event) {
    event.preventDefault();
    join(nameInput.value.trim()).catch(joinFailed);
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
      joinFailed(error);
    });
  }
})();
`;

export const ROOM_SCRIPT = withTexts(SOURCE, ROOM_TEXTS);

export const ROOM_STYLE = `
#room-join-error:empty, #room-status:empty, #room-members:empty, #room-direct-list:empty, #room-direct-status:empty { display: none; }
#room-join-error a, #room-closed a { margin-top: 10px; }
#room-feed:empty::before { content: "Nothing here yet."; display: block; padding: 16px; color: var(--muted); }
:root:lang(de) #room-feed:empty::before { content: "Noch nichts hier."; }
#room-feed { border: 1px solid var(--line); border-radius: 10px; }
#room-feed li { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-bottom: 1px solid var(--line); }
#room-feed li:last-child { border-bottom: 0; }
#room-feed b { font-weight: 600; overflow-wrap: anywhere; }
#room-feed .msg { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
#room-text { resize: vertical; }
#room-direct-list li { padding: 8px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
#room-direct-list .prompt { margin: 8px 0; padding: 10px; border: 1px solid var(--accent); border-radius: 10px; }
#room-direct-list .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
#room-direct-list progress { width: 100%; }
`;
