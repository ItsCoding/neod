// A fake interactive program for the chat view tests (tmux input mechanics only, NOT Claude Code). It draws like Claude
// Code 2.1.353's screen (rules, a `❯` prompt line with a dim placeholder, a working line and `esc to interrupt` in the footer
// under the box, a slash menu ABOVE the box with the first row highlighted, a dialog without a prompt box, a vim footer that
// says `-- INSERT --` and says nothing in normal mode, a panel without a prompt box), keeps a registry entry like
// ~/.claude/sessions/<pid>.json (`waiting` with `waitingFor` "dialog open" while a panel is open, "permission prompt" for a
// dialog), writes 2.1.349-shaped transcript records (a panel command writes none, as in the real one), and appends every chunk
// it receives to FAKE_TUI_LOG as one JSON line so a test can assert what really arrived. Synthetic: no real data.
// Vim mode itself comes from ~/.claude.json `editorMode` in the real one; here FAKE_TUI_VIM=1 only draws the footer (the test
// writes that key for neo's LOOK).
//
// Environment: FAKE_TUI_LOG, CLAUDE_HOME (default ~/.claude), FAKE_TUI_SESSION (a fixed session id; default a fresh uuid),
// FAKE_TUI_BUSY_MS (default 1500), FAKE_TUI_SLOW_MS (the prompt `slow`, default 6000), FAKE_TUI_VIM=1, FAKE_TUI_DIALOG_ON_PASTE=1,
// FAKE_TUI_NO_TRANSCRIPT=1, FAKE_TUI_CTL (a control file, polled every 50 ms: `open-dialog`, `busy <ms>`),
// FAKE_TUI_MENU (plain | nodesc | cut | pointer | below: for a bare `/word` the menu is drawn in one of the shapes the real one
// may have, whatever the word; see menuShape: shapes the guard must not press Enter on), FAKE_TUI_STATUSLINE (a number of
// path-first status lines under the box).

import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
const log = env.FAKE_TUI_LOG ?? "/tmp/fake-tui.log";
const note = (event) =>
	appendFileSync(log, `${JSON.stringify({ t: Date.now(), ...event })}\n`);

const claudeHome = env.CLAUDE_HOME ?? join(homedir(), ".claude");
const BUSY_MS = Number(env.FAKE_TUI_BUSY_MS ?? 1500);
const SLOW_MS = Number(env.FAKE_TUI_SLOW_MS ?? 6000);
const VIM = env.FAKE_TUI_VIM === "1";
const NO_TRANSCRIPT = env.FAKE_TUI_NO_TRANSCRIPT === "1";
const MENU_SHAPE = env.FAKE_TUI_MENU ?? "";
// FAKE_TUI_STATUSLINE=n: n status lines under the box that start with a path, as a configured `statusLine` command may print
const STATUS_LINES = Number(env.FAKE_TUI_STATUSLINE ?? 0);
const VERSION = "2.1.349";
const RULE = "─".repeat(60);
const PLACEHOLDER = '\x1b[2mTry "fix the lint errors"\x1b[22m';

// ---- registry and transcript --------------------------------------------------------------------------------------------

let sessionId = env.FAKE_TUI_SESSION ?? randomUUID();
const cwd = process.cwd();
const startedAt = Date.now();
const registryDir = join(claudeHome, "sessions");
mkdirSync(registryDir, { recursive: true });
const registryFile = join(registryDir, `${process.pid}.json`);
function writeRegistry(status, waitingFor) {
	writeFileSync(
		registryFile,
		JSON.stringify({
			pid: process.pid,
			sessionId,
			cwd,
			startedAt,
			version: "0.0.0-fake",
			kind: "interactive",
			entrypoint: "cli",
			status,
			...(waitingFor ? { waitingFor } : {}),
			updatedAt: Date.now(),
			statusUpdatedAt: Date.now(),
		}),
	);
}

const transcriptFile = () =>
	join(
		claudeHome,
		"projects",
		cwd.replace(/[^A-Za-z0-9]/g, "-"),
		`${sessionId}.jsonl`,
	);
let lastUuid = null;
function record(rec) {
	if (NO_TRANSCRIPT) return;
	const uuid = randomUUID();
	const full = {
		parentUuid: lastUuid,
		isSidechain: false,
		...rec,
		uuid,
		timestamp: new Date().toISOString(),
		sessionId,
		version: VERSION,
		cwd,
	};
	lastUuid = uuid;
	const file = transcriptFile();
	mkdirSync(join(file, ".."), { recursive: true });
	appendFileSync(file, `${JSON.stringify(full)}\n`);
}
const userRecord = (text, extra = {}) =>
	record({
		type: "user",
		message: { role: "user", content: text },
		userType: "external",
		entrypoint: "cli",
		promptSource: "typed",
		origin: { kind: "human" },
		...extra,
	});
const assistantRecord = (text) =>
	record({
		type: "assistant",
		requestId: `req-${randomUUID().slice(0, 8)}`,
		message: {
			model: "claude-fake",
			id: `msg-${randomUUID().slice(0, 8)}`,
			type: "message",
			role: "assistant",
			content: [{ type: "text", text }],
			stop_reason: "end_turn",
			usage: { input_tokens: 10, output_tokens: 2 },
		},
	});
const systemRecord = (subtype, extra) =>
	record({ type: "system", subtype, level: "info", isMeta: false, ...extra });
const queueRecord = (operation, content, extra = {}) => {
	if (NO_TRANSCRIPT) return;
	const file = transcriptFile();
	mkdirSync(join(file, ".."), { recursive: true });
	appendFileSync(
		file,
		`${JSON.stringify({ type: "queue-operation", operation, timestamp: new Date().toISOString(), sessionId, content, ...extra })}\n`,
	);
};

// ---- state ----------------------------------------------------------------------------------------------------------------

/** The prompt text: strings typed, `{ paste }` for pasted text (a long paste is shown as a placeholder). */
let segments = [];
let busy = false;
let dialog = false;
let dialogDuringTurn = false;
let overlay = null; // { keys: string, title: string } a panel of the program's own (no prompt box, registry "dialog open")
let vimNormal = false;
let pastedOnce = false;
let turnTimer;
const queued = [];
let echo = [];
let turnStartedAt = 0;

const draftText = () =>
	segments.map((s) => (typeof s === "string" ? s : s.paste)).join("");
const shown = () => {
	let counter = 0;
	return segments
		.map((s) => {
			if (typeof s === "string") return s;
			const lines = s.paste.split("\n").length;
			if (lines < 3) return s.paste;
			counter += 1;
			return `[Pasted text #${counter} +${lines - 1} lines]`;
		})
		.join("");
};
const status = () => (dialog || overlay ? "waiting" : busy ? "busy" : "idle");

/** The commands of the slash menu: name, alias, description, and whether it opens a panel (and writes no transcript record). */
const COMMANDS = [
	{ name: "clear", desc: "Clear conversation history and free up context" },
	{ name: "compact", desc: "Free up context by summarizing the conversation" },
	{ name: "config", desc: "Open settings", panel: true },
	{ name: "context", desc: "Show what fills the context" },
	{ name: "copy", desc: "Copy the last response to clipboard" },
	{ name: "forecast-weekly", desc: "Weekly forecast (a plugin's command)" },
	{ name: "model", desc: "Set the AI model for Claude Code" },
	{
		name: "reload-plugins",
		desc: "Reload plugins to activate pending changes",
	},
	{ name: "status", desc: "Show Claude Code status", panel: true },
	{
		name: "usage",
		alias: "cost",
		desc: "Show session cost, plan usage, and activity stats",
		panel: true,
	},
];
/**
 * A menu in one of the shapes the guard must read as a menu and not press Enter on: `plain` one row that is not highlighted,
 * `nodesc` a highlighted row with no description, `cut` a highlighted row whose name is cut with an ellipsis, `pointer` a `>`
 * pointer on another command, `below` one row below the box. `hits[0]` is the row that Enter would run.
 */
function menuShape(word) {
	const row = (lead, name, desc = "") =>
		`${lead}${name.padEnd(28)}${desc}`.trimEnd();
	switch (MENU_SHAPE) {
		case "plain":
			return { hits: [], above: [row("    ", `/${word}`, "A plain row")] };
		case "nodesc":
			return {
				hits: [{ name: `weather:${word}-weekly-report` }],
				above: [
					`  ❯ /weather:${word}-weekly-report`,
					row("    ", `/${word}-daily`, "Daily"),
				],
			};
		case "cut":
			return {
				hits: [{ name: `weather:${word}-weekly-rep` }],
				above: [
					row("  ❯ ", `/weather:${word}-weekly-rep…`, "Weekly"),
					row("    ", `/${word}-daily`, "Daily"),
				],
			};
		case "pointer":
			return {
				hits: [{ name: "config" }],
				above: [row("  > ", "/config", "Open settings")],
			};
		case "below":
			return {
				hits: [],
				above: [],
				below: [row("  ", `/${word}`, "A row below")],
			};
		default:
			return null;
	}
}

/** The rows of the menu for a draft that is a bare `/word`: the matches first (the first one highlighted), then others. */
function menuRows() {
	const draft = draftText();
	if (!/^\/[A-Za-z-]*$/.test(draft) || segments.length === 0) return null;
	const word = draft.slice(1).toLowerCase();
	if (MENU_SHAPE !== "" && word !== "") return menuShape(word);
	const hits = COMMANDS.filter(
		(c) =>
			c.name.startsWith(word) ||
			(c.alias?.startsWith(word) ?? false) ||
			(word.length > 2 && c.name.includes(word)),
	);
	// nothing matches: the real menu has no rows (the typed word is a plugin's command or gibberish)
	if (hits.length === 0) return null;
	// only the matches are drawn (a one-row menu exists, as in the real one); the first is highlighted
	return { hits, rows: hits.slice(0, 5) };
}

function draw() {
	const out = ["\x1b[2J\x1b[H"];
	const line = (text = "") => out.push(`${text}\r\n`);
	line(`fake-tui  status=${dialog ? "dialog" : busy ? "busy" : "idle"}`);
	for (const e of echo.slice(-2)) line(e);
	if (dialog) {
		line();
		line("Do you want to proceed?");
		line("❯ 1. Yes");
		line("  2. No");
		line();
		line("Esc to cancel");
	} else if (overlay) {
		line("▔".repeat(60));
		line(`  Settings  ${overlay.title}  Config   Usage   Stats`);
		line();
		line(`  ${overlay.title}`);
		line("  Version 0.0.0-fake");
		if (overlay.keys !== "") line(`  Input: ${overlay.keys}`);
		line();
		line("  ←/→ to switch · esc to close");
	} else {
		if (busy) line("✽ Wibbling…");
		line();
		const menu = menuRows();
		if (menu?.above) for (const l of menu.above) line(l);
		else if (menu) {
			menu.rows.forEach((c, i) => {
				const name = `/${c.name}${c.alias ? ` (${c.alias})` : ""}`;
				const lead = i === 0 && menu.hits.length > 0 ? "  ❯ " : "    ";
				line(`${lead}${name.padEnd(28)}${c.desc}`);
			});
		}
		line(RULE);
		const text = shown();
		const rows = text.split("\n");
		if (text === "") line(`❯\u00a0${PLACEHOLDER}`);
		else {
			line(`❯\u00a0${rows[0]}`);
			for (const row of rows.slice(1)) line(`  ${row}`);
		}
		line(RULE);
		if (menu?.below) for (const l of menu.below) line(l);
		if (busy) line("  ⏸ manual mode on · esc to interrupt · ← for agents");
		else if (VIM) line(vimNormal ? "" : "  -- INSERT --");
		else line("  ? for shortcuts");
		for (let i = 0; i < STATUS_LINES; i++)
			line(`  /home/user/proj${i === 0 ? "" : i} · main`);
	}
	for (const q of queued) line(`  queued: ${JSON.stringify(q)}`);
	process.stdout.write(out.join(""));
}

function sync() {
	writeRegistry(
		status(),
		dialog ? "permission prompt" : overlay ? "dialog open" : undefined,
	);
	draw();
}

// ---- turns and dialogs ------------------------------------------------------------------------------------------------------

function openDialog(duringTurn = false) {
	if (dialog) return;
	dialog = true;
	dialogDuringTurn = duringTurn;
	overlay = null;
	note({ ev: "dialog-open" });
	sync();
}

function startTurn(ms, withDialog = false) {
	busy = true;
	turnStartedAt = Date.now();
	sync();
	clearTimeout(turnTimer);
	if (withDialog) turnTimer = setTimeout(() => openDialog(true), 300);
	else turnTimer = setTimeout(() => endTurn(false), ms);
}

function endTurn(interrupted) {
	clearTimeout(turnTimer);
	if (!busy) return;
	busy = false;
	if (interrupted) {
		userRecord("[Request interrupted by user]");
		note({ ev: "interrupt" });
	} else {
		assistantRecord("ok");
		systemRecord("turn_duration", {
			durationMs: Date.now() - turnStartedAt,
			messageCount: 2,
		});
		echo.push("● ok");
	}
	note({ ev: "turn-end", interrupted });
	sync();
	const next = queued.shift();
	if (next !== undefined) {
		note({ ev: "submit-queued", text: next });
		queueRecord("dequeue", next);
		userRecord(next, { promptSource: "queued" });
		echo.push(`you: ${next.slice(0, 60)}`);
		startTurn(next === "slow" ? SLOW_MS : BUSY_MS);
	}
}

function runSlash(text, menu) {
	const m = /^\/(\S*)\s*([\s\S]*)$/.exec(text);
	let name = m?.[1] ?? "";
	const args = (m?.[2] ?? "").trim();
	// Enter on an open menu runs the highlighted row (`/cost` highlights `/usage (cost)`)
	if (args === "" && menu && menu.hits.length > 0) name = menu.hits[0].name;
	const command = COMMANDS.find((c) => c.name === name);
	note({ ev: "command", name, args });
	echo.push(`you: ${text.slice(0, 60)}`);
	if (command?.panel) {
		// a panel of the program's own writes no transcript record, neither open nor closed (2.1.353)
		overlay = { keys: "", title: name === "usage" ? "Usage" : "Status" };
		sync();
		return;
	}
	systemRecord("local_command", {
		content: `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args>${args}</command-args>`,
	});
	if (name === "clear") {
		sessionId = randomUUID();
		lastUuid = null;
		echo = [];
		note({ ev: "clear", sessionId });
		sync();
		return;
	}
	systemRecord("local_command", {
		content: `<local-command-stdout>${name} done</local-command-stdout>`,
		commandRun: { command: name },
	});
	echo.push(`  ${name} done`);
	sync();
}

function submit() {
	const text = draftText();
	const menu = menuRows(); // the menu as it was drawn when Enter came
	segments = [];
	if (text.trim() === "") return draw();
	if (text === "!dialog") {
		openDialog(false);
		return;
	}
	if (busy) {
		queued.push(text);
		note({ ev: "queued", text });
		queueRecord("enqueue", text);
		return draw();
	}
	note({ ev: "submit", text });
	if (text.startsWith("/")) return runSlash(text, menu);
	userRecord(text);
	echo.push(`you: ${text.replaceAll("\n", " ").slice(0, 60)}`);
	if (text === "dialog please") return startTurn(BUSY_MS, true);
	startTurn(text === "slow" ? SLOW_MS : BUSY_MS);
}

function answerDialog(answer, key) {
	note({ ev: "dialog-answer", answer, key });
	dialog = false;
	if (dialogDuringTurn) {
		dialogDuringTurn = false;
		endTurn(false);
		return;
	}
	sync();
}

// ---- input --------------------------------------------------------------------------------------------------------------------

function typeChar(ch) {
	if (overlay) {
		overlay.keys += ch;
		return;
	}
	if (VIM && vimNormal) {
		if (ch === "i") vimNormal = false;
		return;
	}
	const last = segments[segments.length - 1];
	if (typeof last === "string") segments[segments.length - 1] = last + ch;
	else segments.push(ch);
}

function pasted(text) {
	const clean = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	if (dialog) {
		note({ ev: "paste-into-dialog", text: clean });
		return;
	}
	note({ ev: "paste", text: clean });
	if (overlay || (VIM && vimNormal)) return;
	segments.push({ paste: clean });
	if (env.FAKE_TUI_DIALOG_ON_PASTE === "1" && !pastedOnce) {
		pastedOnce = true;
		openDialog(false);
	}
}

/** The length of the escape sequence at the start of `text` (CSI or SS3), or 0 when it is a lone Escape. */
function sequenceLength(text) {
	const kind = text[1];
	if (kind === "O" && text.length >= 3) return 3;
	if (kind !== "[") return 0;
	for (let i = 2; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0x40 && code <= 0x7e) return i + 1;
		if (code < 0x20 || code > 0x3f) return 0;
	}
	return 0;
}

function pressEscape() {
	if (dialog) return answerDialog("no", "esc");
	if (overlay) {
		overlay = null;
		note({ ev: "panel-close" });
		return sync();
	}
	if (busy) return endTurn(true);
	if (VIM && !vimNormal) vimNormal = true;
}

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdout.write("\x1b[?2004h"); // bracketed paste on
writeRegistry("idle");
draw();

let inPaste = false;
let paste = "";
process.stdin.on("data", (chunk) => {
	note({ ev: "chunk", raw: chunk });
	let rest = chunk;
	while (rest.length > 0) {
		if (inPaste) {
			const end = rest.indexOf("\x1b[201~");
			if (end < 0) {
				paste += rest;
				rest = "";
			} else {
				paste += rest.slice(0, end);
				rest = rest.slice(end + 6);
				inPaste = false;
				pasted(paste);
				paste = "";
			}
			continue;
		}
		if (rest.startsWith("\x1b[200~")) {
			inPaste = true;
			rest = rest.slice(6);
			continue;
		}
		const ch = rest[0];
		if (ch === "\x1b") {
			// a CSI or SS3 sequence is skipped as a whole; a lone Escape is the key
			const length = sequenceLength(rest);
			if (length > 0) {
				rest = rest.slice(length);
				continue;
			}
			rest = rest.slice(1);
			pressEscape();
			continue;
		}
		rest = rest.slice(1);
		if (dialog) {
			if (ch === "1" || ch === "\r") answerDialog("yes", ch);
			continue;
		}
		if (ch === "\r") {
			if (overlay) continue;
			if (VIM && vimNormal) continue;
			const draft = draftText();
			if (draft.endsWith("\\")) {
				const last = segments[segments.length - 1];
				if (typeof last === "string")
					segments[segments.length - 1] = `${last.slice(0, -1)}\n`;
			} else submit();
		} else if (ch === "\x03") {
			process.exit(0);
		} else if (ch === "\x7f") {
			if (overlay || (VIM && vimNormal)) continue;
			const last = segments[segments.length - 1];
			if (typeof last === "string") {
				if (last.length <= 1) segments.pop();
				else segments[segments.length - 1] = last.slice(0, -1);
			} else segments.pop();
		} else if (ch === "\n") {
			// Ctrl+J: a newline in the prompt (this is also what a bare "\n" typed through send-keys -l becomes)
			typeChar("\n");
		} else if (ch >= " ") typeChar(ch);
	}
	draw();
});

// ---- the control file ---------------------------------------------------------------------------------------------------------

const ctl = env.FAKE_TUI_CTL;
if (ctl) {
	setInterval(() => {
		if (!existsSync(ctl)) return;
		let text = "";
		try {
			text = readFileSync(ctl, "utf8");
			writeFileSync(ctl, "");
		} catch {
			return;
		}
		for (const line of text.split("\n")) {
			const word = line.trim();
			if (word === "") continue;
			note({ ev: "ctl", line: word });
			if (word === "open-dialog") openDialog(false);
			else if (word.startsWith("busy ")) {
				const ms = Number(word.slice(5));
				if (Number.isFinite(ms)) {
					busy = true;
					turnStartedAt = Date.now();
					sync();
					clearTimeout(turnTimer);
					turnTimer = setTimeout(() => {
						busy = false;
						note({ ev: "turn-end", interrupted: false });
						sync();
					}, ms);
				}
			}
		}
	}, 50);
}
