import { withTexts } from "./script-texts.js";
import { DIRECT_TEXTS } from "./texts.js";

// Direct mode on a room page: a file goes from this browser to another member's over a WebRTC data channel, without the server.
// Served only for rooms that allow it. Plain text like the other assets (no backtick, no dollar brace, no backslash in it); it
// has no dependency and uses the room script's events: "room:state" (who is here), "room:signal" (a message from a member),
// and "room:send" (what to send to neo). The owner's end is apps/web/src/features/drop/direct.ts; the protocol is described
// there, and the two are changed together.

const SOURCE = `"use strict";
(function () {
  var root = document.getElementById("room");
  var box = document.getElementById("room-direct");
  if (!root || !box) return;
  var LANG = document.documentElement && document.documentElement.lang === "de" ? "de" : "en";
  var TEXTS = __TEXTS__;
  var T = TEXTS[LANG];
  var toSelect = document.getElementById("room-direct-to");
  var fileInput = document.getElementById("room-direct-file");
  var sendButton = document.getElementById("room-direct-send");
  var statusLine = document.getElementById("room-direct-status");
  var list = document.getElementById("room-direct-list");

  var ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];
  var CHUNK = 65536;
  var HIGH = 1048576;
  var LOW = 262144;
  var CONNECT_MS = 15000;
  var ANSWER_MS = 120000;
  var MAX = 1073741824;
  var MAX_PENDING = 5;
  var SIGNAL_MAX = 16384;
  var FALLBACK = T.fallback;
  var BACKSLASH = String.fromCharCode(92);

  var self = null;
  var members = [];
  var sessions = {};
  var order = [];

  function size(n) {
    var units = ["B", "kB", "MB", "GB", "TB"];
    var i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    var number = i === 0 ? String(n) : n.toFixed(n < 10 ? 1 : 0);
    return (LANG === "de" ? number.replace(".", ",") : number) + " " + units[i];
  }

  // puts the values into the {blanks} of a text, each once
  function fill(text, values) {
    return text.replace(/[{]([a-z]+)[}]/g, function (all, key) { return key in values ? values[key] : all; });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(text, onClick, primary) {
    var b = el("button", primary ? "button" : "button second", text);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  function safeName(name) {
    var out = "";
    for (var i = 0; i < name.length; i++) {
      var ch = name.charAt(i);
      var code = name.charCodeAt(i);
      // a character that turns the reading direction is shown as a mark
      var turns = code === 0x61c || code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
      out += turns ? String.fromCharCode(0xfffd) : (code < 32 || ch === "/" || ch === BACKSLASH) ? "_" : ch;
    }
    return out.slice(0, 200) || "file";
  }

  function newId() {
    var bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }

  // the server calls the owner "Owner"; a guest cannot take that name
  function who(name) { return name === "Owner" ? T.owner : name; }

  function labelOf(id) {
    for (var i = 0; i < members.length; i++) if (members[i].id === id) return who(members[i].label);
    return T.someone;
  }

  function say(text, bad) {
    statusLine.textContent = text || "";
    statusLine.className = bad ? "error" : "muted";
  }

  function transmit(detail) {
    root.dispatchEvent(new CustomEvent("room:send", { detail: detail }));
  }

  function tell(s, wire) {
    var data = JSON.stringify(wire);
    if (new TextEncoder().encode(data).length > SIGNAL_MAX) {
      fail(s, T.tooLargeDetails);
      return;
    }
    transmit({ type: "signal", to: s.peer, data: data });
  }

  // a message that may go after the connection is stopped (the peer is told we are gone)
  function tellLate(s, wire) {
    transmit({ type: "signal", to: s.peer, data: JSON.stringify(wire) });
  }

  function render() {
    list.textContent = "";
    order.forEach(function (id) {
      var s = sessions[id];
      if (!s) return;
      var li = el("li", "direct-session");
      li.setAttribute("data-state", s.state);
      var peer = fill(s.role === "send" ? T.toPeer : T.fromPeer, { name: s.peerLabel });
      li.appendChild(el("div", "file", s.name + " (" + size(s.size) + ") " + peer));
      var labels = {
        offered: T.offered,
        waiting: T.waiting,
        connecting: T.connecting,
        transferring: T.transferring,
        done: T.done,
        failed: T.failed,
        declined: T.declined,
        fallback: T.noConnection
      };
      li.appendChild(el("div", "muted", labels[s.state] + (s.state === "transferring" ? ": " + fill(T.progress, { done: size(s.bytes), all: size(s.size) }) : "")));
      if (s.state === "transferring") {
        var bar = el("progress");
        bar.max = Math.max(1, s.size);
        bar.value = s.bytes;
        li.appendChild(bar);
      }
      if (s.state === "failed" && s.error) li.appendChild(el("div", "muted", s.error));
      var row = el("div", "actions");
      if (s.state === "offered") {
        row.appendChild(button(T.accept, function () { accept(id); }, true));
        row.appendChild(button(T.decline, function () { decline(id); }));
      } else if (s.state === "fallback") {
        var prompt = el("div", "prompt");
        prompt.appendChild(el("p", "", FALLBACK));
        prompt.appendChild(button(T.useRoom, function () { useServer(id); }, true));
        prompt.appendChild(button(T.cancel, function () { dismiss(id); }));
        li.appendChild(prompt);
      } else if (s.state === "done" && s.url) {
        var link = el("a", "button", fill(T.save, { name: s.name }));
        link.href = s.url;
        link.download = s.name;
        row.appendChild(link);
        row.appendChild(button(T.dismiss, function () { dismiss(id); }));
      } else if (s.state === "waiting" || s.state === "connecting" || s.state === "transferring") {
        row.appendChild(button(T.cancel, function () { decline(id); }));
      } else {
        row.appendChild(button(T.dismiss, function () { dismiss(id); }));
      }
      li.appendChild(row);
      list.appendChild(li);
    });
  }

  function make(id, role, peer, name, sz) {
    var s = {
      id: id, role: role, peer: peer, peerLabel: labelOf(peer), name: name, size: sz,
      state: role === "send" ? "waiting" : "offered", bytes: 0, error: "", url: "",
      pc: null, dc: null, file: null, chunks: [], pending: [], remoteSet: false, timer: null, offerSdp: "", dead: false
    };
    sessions[id] = s;
    order.push(id);
    return s;
  }

  function forget(id) {
    delete sessions[id];
    order = order.filter(function (x) { return x !== id; });
  }

  function peerOf(s) {
    var pc = new RTCPeerConnection({ iceServers: ICE });
    s.pc = pc;
    pc.onicecandidate = function (event) {
      if (event.candidate && !s.dead) {
        tell(s, { t: "ice", id: s.id, c: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate });
      }
    };
    pc.oniceconnectionstatechange = function () {
      if (pc.iceConnectionState === "failed") fail(s, FALLBACK);
    };
    return pc;
  }

  function stop(s) {
    s.dead = true;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    try {
      if (s.dc) s.dc.close();
      if (s.pc) s.pc.close();
    } catch (e) {}
    s.chunks = [];
  }

  // a connection that did not come or broke: the sender is asked about sending through the room, the receiver is told
  function fail(s, reason) {
    if (s.dead) return;
    stop(s);
    s.error = reason;
    if (s.role === "send") {
      s.state = "fallback";
      tellLate(s, { t: "decline", id: s.id });
    } else {
      s.state = "failed";
    }
    render();
  }

  function flush(s) {
    s.remoteSet = true;
    s.pending.splice(0).forEach(function (c) { s.pc.addIceCandidate(c).catch(function () {}); });
  }

  function send(to, file) {
    if (file.size > MAX) return T.tooLarge;
    var s = make(newId(), "send", to, file.name, file.size);
    s.file = file;
    var pc = peerOf(s);
    var dc = pc.createDataChannel("file");
    s.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = LOW;
    dc.onopen = function () {
      if (s.timer) clearTimeout(s.timer);
      s.state = "transferring";
      render();
      pump(s, dc);
    };
    dc.onmessage = function (event) {
      if (event.data === "ok" && !s.dead) {
        s.state = "done";
        s.bytes = s.size;
        stop(s);
        // a name and a size, never bytes
        transmit({ type: "direct", to: s.peer, name: s.name, size: s.size });
        render();
      }
    };
    dc.onclose = function () {
      if (!s.dead && s.state === "transferring") fail(s, T.otherClosed);
    };
    s.timer = setTimeout(function () { fail(s, T.noAnswer); }, ANSWER_MS);
    pc.createOffer().then(function (offer) {
      return pc.setLocalDescription(offer).then(function () {
        if (s.dead) return;
        tell(s, { t: "offer", id: s.id, name: file.name.slice(0, 200), size: file.size, sdp: pc.localDescription ? pc.localDescription.sdp : offer.sdp });
      });
    }).catch(function () { fail(s, FALLBACK); });
    render();
    return "";
  }

  // sends the file in chunks, pausing while the channel holds too much
  function pump(s, dc) {
    var file = s.file;
    var offset = 0;
    function next() {
      if (s.dead) return;
      if (offset >= file.size) { dc.send("done"); return; }
      if (dc.bufferedAmount > HIGH) {
        dc.onbufferedamountlow = function () { dc.onbufferedamountlow = null; next(); };
        return;
      }
      var end = Math.min(offset + CHUNK, file.size);
      file.slice(offset, end).arrayBuffer().then(function (buffer) {
        if (s.dead) return;
        dc.send(buffer);
        offset = end;
        s.bytes = end;
        render();
        next();
      }).catch(function () { fail(s, T.unreadable); });
    }
    next();
  }

  function onOffer(from, wire) {
    if (sessions[wire.id]) return;
    var waiting = 0;
    order.forEach(function (id) { if (sessions[id] && sessions[id].state === "offered") waiting++; });
    if (wire.size > MAX || waiting >= MAX_PENDING) {
      transmit({ type: "signal", to: from, data: JSON.stringify({ t: "decline", id: wire.id }) });
      return;
    }
    var s = make(wire.id, "receive", from, safeName(wire.name), wire.size);
    s.offerSdp = wire.sdp;
    render();
  }

  function accept(id) {
    var s = sessions[id];
    if (!s || s.dead || s.role !== "receive" || s.state !== "offered") return;
    var pc = peerOf(s);
    s.state = "connecting";
    s.timer = setTimeout(function () { fail(s, FALLBACK); }, CONNECT_MS * 2);
    pc.ondatachannel = function (event) {
      var dc = event.channel;
      s.dc = dc;
      dc.binaryType = "arraybuffer";
      dc.onopen = function () {
        if (s.timer) clearTimeout(s.timer);
        s.state = "transferring";
        render();
      };
      dc.onmessage = function (message) { onChunk(s, dc, message.data); };
      dc.onclose = function () {
        if (!s.dead && s.state === "transferring") fail(s, T.senderClosed);
      };
    };
    pc.setRemoteDescription({ type: "offer", sdp: s.offerSdp }).then(function () {
      flush(s);
      return pc.createAnswer();
    }).then(function (answer) {
      return pc.setLocalDescription(answer).then(function () {
        tell(s, { t: "answer", id: id, sdp: pc.localDescription ? pc.localDescription.sdp : answer.sdp });
      });
    }).catch(function () { fail(s, T.notMade); });
    render();
  }

  function onChunk(s, dc, data) {
    if (s.dead) return;
    if (data === "done") {
      if (s.bytes !== s.size) { fail(s, T.incomplete); return; }
      s.url = URL.createObjectURL(new Blob(s.chunks, { type: "application/octet-stream" }));
      s.chunks = [];
      s.state = "done";
      dc.send("ok");
      // the sender closes the connection once it hears ok
      s.dead = true;
      if (s.timer) clearTimeout(s.timer);
      render();
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    s.chunks.push(data);
    s.bytes += data.byteLength;
    if (s.bytes > s.size) { fail(s, T.tooMuch); return; }
    render();
  }

  function decline(id) {
    var s = sessions[id];
    if (!s) return;
    if (!s.dead) tellLate(s, { t: "decline", id: id });
    stop(s);
    if (s.state !== "done") { forget(id); render(); }
  }

  function useServer(id) {
    var s = sessions[id];
    if (!s || s.state !== "fallback" || !s.file) return;
    var file = s.file;
    forget(id);
    render();
    if (window.dropAdd) window.dropAdd([file]);
  }

  function dismiss(id) {
    var s = sessions[id];
    if (!s) return;
    stop(s);
    if (s.url) URL.revokeObjectURL(s.url);
    forget(id);
    render();
  }

  function parse(data) {
    var w;
    try { w = JSON.parse(data); } catch (e) { return null; }
    if (typeof w !== "object" || w === null || typeof w.id !== "string" || w.id.length > 64) return null;
    if (w.t === "offer") {
      return (typeof w.name === "string" && typeof w.sdp === "string" && typeof w.size === "number" && Math.floor(w.size) === w.size && w.size >= 0) ? w : null;
    }
    if (w.t === "answer") return typeof w.sdp === "string" ? w : null;
    if (w.t === "ice") return "c" in w ? w : null;
    if (w.t === "decline") return w;
    return null;
  }

  function onSignal(from, data) {
    var wire = parse(data);
    if (!wire) return;
    if (wire.t === "offer") { onOffer(from, wire); return; }
    var s = sessions[wire.id];
    // only the peer of a session may speak in it
    if (!s || s.dead || s.peer !== from) return;
    if (wire.t === "decline") {
      stop(s);
      if (s.role === "send") { s.state = "declined"; } else { s.state = "failed"; s.error = T.stopped; }
      render();
    } else if (wire.t === "answer" && s.role === "send" && s.pc) {
      if (s.state !== "waiting") return;
      if (s.timer) clearTimeout(s.timer);
      s.timer = setTimeout(function () { fail(s, FALLBACK); }, CONNECT_MS);
      s.state = "connecting";
      s.pc.setRemoteDescription({ type: "answer", sdp: wire.sdp }).then(function () { flush(s); }).catch(function () { fail(s, FALLBACK); });
      render();
    } else if (wire.t === "ice") {
      if (s.remoteSet && s.pc) s.pc.addIceCandidate(wire.c).catch(function () {});
      else s.pending.push(wire.c);
    }
  }

  function fillTargets() {
    var chosen = toSelect.value;
    toSelect.textContent = "";
    var others = members.filter(function (m) { return m.id !== self; });
    others.forEach(function (m) {
      var option = el("option", "", who(m.label));
      option.value = m.id;
      toSelect.appendChild(option);
    });
    if (others.some(function (m) { return m.id === chosen; })) toSelect.value = chosen;
    sendButton.disabled = others.length === 0;
    if (others.length === 0) say(T.nobody, false);
    else say("");
  }

  root.addEventListener("room:state", function (event) {
    self = event.detail.self;
    members = event.detail.members;
    fillTargets();
  });
  root.addEventListener("room:signal", function (event) { onSignal(event.detail.from, event.detail.data); });
  function over() {
    order.slice().forEach(function (id) { var s = sessions[id]; if (s && s.state !== "done") { tellLate(s, { t: "decline", id: id }); stop(s); } });
    box.hidden = true;
  }
  root.addEventListener("room:closed", over);
  root.addEventListener("room:direct-off", over);
  root.addEventListener("room:direct-on", function () { box.hidden = false; fillTargets(); });

  sendButton.addEventListener("click", function () { fileInput.click(); });
  fileInput.addEventListener("change", function () {
    var file = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!file || !toSelect.value) return;
    var problem = send(toSelect.value, file);
    say(problem, !!problem);
  });
  window.addEventListener("pagehide", function () {
    order.slice().forEach(function (id) { var s = sessions[id]; if (s && !s.dead && s.state !== "done") tellLate(s, { t: "decline", id: id }); });
  });
  box.hidden = false;
})();
`;

export const DIRECT_SCRIPT = withTexts(SOURCE, DIRECT_TEXTS);
