import { randomBytes } from "node:crypto";
import type { RunScriptResult } from "@neo/host";
import { isServerTarget, NeoError } from "@neo/shared";
import type { LiveSession } from "./locate.js";
import {
	classifyScreen,
	decideSend,
	draftShowsSent,
	type GuardRefusal,
	menuSelectionIs,
	PANEL_WAIT,
	PASTE_SETTLE_MS,
	type ScreenState,
	sanitizeMessage,
} from "./pane.js";
import { stripAnsi } from "./parse.js";
import { combineStatus, type HookLiveState } from "./plugin/spool.js";
import type { RunScript } from "./probe.js";
import {
	CAPTURE_SCRIPT,
	CHECKSUM,
	ENTER_SCRIPT,
	EXIT,
	KEY_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
	type PaneLook,
	type PaneRef,
	paneArgs,
	parseCapture,
	parseLook,
} from "./tmux-scripts.js";

// Typing one message into a neo terminal session's Claude Code pane, behind the guard of pane.ts. Four steps, each a fixed program
// of tmux-scripts.ts over the terminal's ssh: look (registry entry of the Claude pid, tmux mode, the visible screen), paste (the
// text on standard input, never in argv), look again (the text must be in the prompt box), Enter (the program makes its own last
// veto). Nothing here answers a dialog and nothing is ever sent twice: a step that fails after the paste says so (`pasted`) and
// the caller must not retry it.

/** `"type-first"` types the slash by key and pastes the rest; the real-Claude test decides. */
export const SLASH_SEND: "paste" | "type-first" = "paste";
/** `"cr"`: tmux's own CR between pasted lines (what a terminal paste is); `"lf"` keeps LF with `paste-buffer -r`. */
export const PASTE_LINES: "cr" | "lf" = "cr";
/** Nothing is typed while Claude works; the message is held in neo. */
export const WHILE_BUSY: "hold" | "type" = "hold";

export interface TmuxIo {
	run: RunScript;
	/** The driver's target (a machine); undefined for the host. */
	target: string | undefined;
	sleep(ms: number): Promise<void>;
	/** `neo-cv-` and 12 characters of `[a-z0-9]`, fresh on each call. */
	bufferName(): string;
}

/**
 * 32 characters, all within [a-z0-9]. A power of two, so `byte & 31` maps the 256 byte values onto them evenly; a
 * 36-character alphabet cannot (256 is not a multiple of 36, and the first characters would come up more often).
 */
const BUFFER_CHARS = "abcdefghijklmnopqrstuvwxyz234567";

/** `neo-cv-` + 12 characters of [a-z0-9] from `random` (default: node's CSPRNG), each drawn without bias. */
export function randomBufferName(
	random: (size: number) => Buffer = randomBytes,
): string {
	const bytes = random(12);
	let name = "neo-cv-";
	for (let i = 0; i < 12; i++)
		name += BUFFER_CHARS.charAt((bytes[i] ?? 0) & 31);
	return name;
}

export const realSleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

export function realTmuxIo(run: RunScript, target: string | undefined): TmuxIo {
	return {
		run,
		target,
		sleep: realSleep,
		bufferName: () => randomBufferName(),
	};
}

/**
 * The followed Claude as the follower's last probe saw it: the process, the session, and the pane (with its tmux server) the
 * process runs in. Every program works on that pane and refuses when it no longer holds that process.
 */
export type TmuxSession = Pick<LiveSession, "pid" | "sessionId"> & PaneRef;

export interface TmuxSendInput {
	terminalId: string;
	/** From the follower's last probe. */
	session: TmuxSession;
	/** The hook state, or a function that reads it afresh at each look (a hook event can arrive during the paste). */
	hook?: HookLiveState | (() => HookLiveState | undefined);
	nowSeconds: number;
	/** neo's clock in ms, for the wait before an unreadable screen is pasted into. */
	nowMs?: number;
	/** Where an unreadable screen's first sight is remembered between tries; without it such a screen is always held. */
	unknownHold?: UnknownHold;
	/** Already sanitized by the policy; `sanitizeMessage` runs again here (ESC must never reach the pane). */
	text: string;
	/** Load: an unreadable or busy-only screen refuses. */
	strict?: boolean;
	whileBusy?: "hold" | "type";
	slash?: "paste" | "type-first";
	lines?: "cr" | "lf";
	/** Called right before Enter is pressed: the caller starts watching the transcript, so no record can be missed. */
	beforeEnter?: () => void;
}

export type TmuxRefusal =
	| GuardRefusal
	| "busy"
	| "empty"
	| "too-long"
	| "screen-unreadable"
	/** The pid still runs Claude but the registry names another session (a /clear in place): the view is about to follow it. */
	| "session-changed"
	| "dialog-opened"
	| "not-in-prompt"
	/** The chat view closed between the paste and the Enter: nobody watches for the delivery, so Enter was not pressed. */
	| "not-watched"
	/** Claude Code runs in the pane but is stopped (Ctrl-Z) or in the background: the shell has the terminal. `fg` brings it back. */
	| "stopped"
	| "unreachable";

export type TmuxSendResult =
	| { ok: true; willQueue: boolean }
	/** `pasted`: the paste step started, so the text may sit in the prompt. */
	| { ok: false; reason: TmuxRefusal; hint: string; pasted: boolean };

const HINTS = {
	empty: "There is nothing to send.",
	"too-long": "That message is too long.",
	"not-live": "Claude Code is not running in this terminal.",
	stopped:
		"Claude Code is stopped or in the background. Open the terminal and type `fg`.",
	busy: "Claude is working. The message waits until the turn ends.",
	"screen-unreadable": "neod could not read the terminal screen.",
	"session-changed":
		"Claude started a new session (/clear). The message is tried again once the view follows it.",
	"not-watched":
		"The chat view was closed, so Enter was not pressed. Your text may sit in the prompt unsent.",
	"dialog-opened":
		"A dialog opened in the terminal. Your text may sit in the prompt unsent.",
	"not-in-prompt":
		"The terminal prompt did not show your text, so Enter was not pressed.",
	unreachable: "The machine did not answer.",
} as const;

const where = (io: TmuxIo) =>
	io.target !== undefined ? { target: io.target } : {};

/** The sentence of a refusal; a saved server is not "the machine". */
const hintOf = (io: TmuxIo, reason: keyof typeof HINTS): string =>
	reason === "unreachable" && isServerTarget(io.target ?? "")
		? "The server did not answer."
		: HINTS[reason];

function fail(
	reason: TmuxRefusal,
	pasted: boolean,
	hint?: string,
): { ok: false; reason: TmuxRefusal; hint: string; pasted: boolean } {
	return {
		ok: false,
		reason,
		hint: hint ?? HINTS[reason as keyof typeof HINTS] ?? "It was not sent.",
		pasted,
	};
}

export type Looked =
	| { ok: true; look: PaneLook; screen: ScreenState }
	| { ok: false; reason: "not-live" | "unreachable" | "stopped" };

/** One LOOK: the answer, or why there is none. A `NeoError` of `run` (ssh) is thrown on to the caller. */
export async function lookAt(
	io: TmuxIo,
	terminalId: string,
	session: Pick<TmuxSession, "pid" | "paneId" | "serverPid">,
): Promise<Looked> {
	const r = await io.run({
		...where(io),
		script: LOOK_SCRIPT,
		args: paneArgs(terminalId, session.pid, session),
		timeoutMs: 10_000,
	});
	if (r.code === EXIT.NO_PANE) return { ok: false, reason: "not-live" };
	if (r.code === EXIT.STOPPED) return { ok: false, reason: "stopped" };
	if (r.code !== 0) return { ok: false, reason: "unreachable" };
	const look = parseLook(r.stdout);
	return {
		ok: true,
		look,
		screen: classifyScreen(look.screen, { vim: look.vim }),
	};
}

/** The registry entry of this very Claude process and session, still running. */
const sameSession = (
	look: PaneLook,
	session: Pick<LiveSession, "pid" | "sessionId">,
): look is PaneLook & { registry: LiveSession } =>
	look.alive &&
	look.registry !== null &&
	look.registry.sessionId === session.sessionId;

/** The merged status the view shows (registry and the plugin's hook state); `ended` says the session is gone. */
function statusOf(
	look: PaneLook & { registry: LiveSession },
	hookOrGetter: HookLiveState | (() => HookLiveState | undefined) | undefined,
	nowSeconds: number,
): { status: LiveSession["status"]; waitingFor?: string } | "ended" {
	const hook =
		typeof hookOrGetter === "function" ? hookOrGetter() : hookOrGetter;
	const merged = combineStatus({ registry: look.registry, hook, nowSeconds });
	if (merged.status === "ended") return "ended";
	const status =
		merged.status === "unknown" ? look.registry.status : merged.status;
	const waitingFor =
		merged.waitingFor ??
		(status === "waiting" ? look.registry.waitingFor : undefined);
	return { status, ...(waitingFor ? { waitingFor } : {}) };
}

const guardRefusal = (reason: GuardRefusal, hint: string) =>
	fail(reason, false, hint);

/** What a script that ran says when it did not do its job: a missing session is not live, anything else is the machine. */
const scriptFailure = (
	r: RunScriptResult,
): "not-live" | "unreachable" | "stopped" =>
	r.code === EXIT.STOPPED
		? "stopped"
		: r.code === EXIT.NO_PANE || r.code === EXIT.TMUX_FAILED
			? "not-live"
			: "unreachable";

/**
 * An unreadable screen (no prompt box, no known dialog: a panel of Claude Code's own may be opening, and the registry says so only a
 * moment later) is held on first sight and pasted only when a look at least this long afterwards shows the same registry status and
 * the same status timestamp. Only the remote's own values are compared with each other, and
 * the wait is measured on neo's clock: no clock of one machine is ever subtracted from another's.
 */
export const UNKNOWN_SETTLE_MS = 2000;
/** A first sight older than this is dropped: the retries stopped (the view was closed) and nothing about it is known any more. */
export const UNKNOWN_FORGET_MS = 10_000;

/** What the first look at an unreadable screen saw; kept by the caller from one try to the next (one per pane). */
export interface UnknownHold {
	seen?: {
		at: number;
		status: string;
		stamp: number | undefined;
		/** The screen text at that look: a screen that changed since is a new first sight. */
		screen: string;
	};
}

export async function sendViaTmux(
	io: TmuxIo,
	input: TmuxSendInput,
): Promise<TmuxSendResult> {
	const clean = sanitizeMessage(input.text);
	if (!clean.ok) return fail(clean.reason, false);
	const text = clean.text;
	const whileBusy = input.whileBusy ?? WHILE_BUSY;
	const slash = input.slash ?? SLASH_SEND;
	const lines = input.lines ?? PASTE_LINES;
	let pasted = false;
	try {
		const first = await lookAt(io, input.terminalId, input.session);
		if (!first.ok) return fail(first.reason, false);
		// a screen that reads is no longer the first sight of an unreadable one
		if (first.screen.kind !== "unknown" && input.unknownHold)
			input.unknownHold.seen = undefined;
		if (!sameSession(first.look, input.session)) {
			const now = first.look.registry;
			// the same Claude process under another session id: a /clear changes it in place and the follower catches up a moment
			// later, so the message waits for the next try (the view then supersedes or sends it) instead of ending refused
			if (
				first.look.alive &&
				now !== null &&
				now.pid === input.session.pid &&
				now.sessionId !== input.session.sessionId
			)
				return fail("session-changed", false);
			return fail("not-live", false);
		}
		const live = statusOf(first.look, input.hook, input.nowSeconds);
		if (live === "ended") return fail("not-live", false);
		const decision = decideSend({
			live,
			screen: first.screen,
			paneInMode: first.look.paneInMode,
			text,
		});
		if (!decision.ok) return guardRefusal(decision.reason, decision.hint);
		if (decision.willQueue && whileBusy === "hold") return fail("busy", false);
		if (
			input.strict === true &&
			(first.screen.kind === "unknown" || first.screen.kind === "busy")
		)
			return fail("screen-unreadable", false);
		// an unreadable screen with an idle registry is still pasted, but not on first sight: a panel may be
		// opening and the registry has not said so yet. The look that pastes is one at least UNKNOWN_SETTLE_MS later that shows the
		// same status, the same status timestamp and the same screen, i.e. the registry had its time to say "dialog open" and did not.
		if (first.screen.kind === "unknown") {
			const registry = first.look.registry;
			const stamp = registry.statusUpdatedAt ?? registry.updatedAt;
			const nowMs = input.nowMs ?? Date.now();
			const shot = stripAnsi(first.look.screen);
			const seen = input.unknownHold?.seen;
			const same =
				seen !== undefined &&
				nowMs - seen.at <= UNKNOWN_FORGET_MS &&
				seen.status === registry.status &&
				seen.stamp === stamp &&
				seen.screen === shot;
			if (!same || nowMs - seen.at < UNKNOWN_SETTLE_MS) {
				if (input.unknownHold && !same)
					input.unknownHold.seen = {
						at: nowMs,
						status: registry.status,
						stamp,
						screen: shot,
					};
				return fail(
					"screen-unreadable",
					false,
					"The terminal screen cannot be read yet. It will be tried again in a moment.",
				);
			}
			if (input.unknownHold) input.unknownHold.seen = undefined;
		}

		pasted = true;
		let pasteText = text;
		if (slash === "type-first" && text.startsWith("/")) {
			const typed = await io.run({
				...where(io),
				script: KEY_SCRIPT,
				args: [
					...paneArgs(input.terminalId, input.session.pid, input.session),
					"slash",
				],
				timeoutMs: 10_000,
			});
			if (typed.code !== 0)
				return fail(scriptFailure(typed), scriptFailure(typed) !== "stopped");
			pasteText = text.slice(1);
		}
		const paste = await io.run({
			...where(io),
			script: PASTE_SCRIPT,
			args: [
				...paneArgs(input.terminalId, input.session.pid, input.session),
				io.bufferName(),
				lines,
			],
			stdin: pasteText,
			timeoutMs: 10_000,
		});
		if (paste.code !== 0)
			return fail(scriptFailure(paste), scriptFailure(paste) !== "stopped");

		await io.sleep(PASTE_SETTLE_MS);
		const second = await lookAt(io, input.terminalId, input.session);
		if (!second.ok) return fail(second.reason, true);
		if (!sameSession(second.look, input.session)) return fail("not-live", true);
		const after = statusOf(second.look, input.hook, input.nowSeconds);
		if (after === "ended") return fail("not-live", true);
		if (after.status === "waiting" || second.screen.kind === "dialog")
			return fail("dialog-opened", true);
		// Enter only when the prompt box shows what was pasted. A bare pasted /command
		// opens Claude Code's slash menu (2.1.353): then the box still shows the text, and Enter runs the highlighted row, which
		// must be the pasted command or its alias.
		const shown = second.screen;
		const showsText =
			shown.kind === "prompt"
				? draftShowsSent(shown.draft, text)
				: shown.kind === "menu" &&
					text.startsWith("/") &&
					draftShowsSent(shown.draft, text) &&
					menuSelectionIs(shown.selected, text);
		if (!showsText) return fail("not-in-prompt", true);
		// a turn can start between the first look and now (a background task, a wake-up): nothing is typed into a working session
		const busyNow =
			after.status === "busy" || (shown.kind === "prompt" && shown.busy);
		if (busyNow && !decision.willQueue)
			return fail(
				"not-in-prompt",
				true,
				"Claude started working, so Enter was not pressed. Your text sits in the prompt unsent.",
			);
		// the text may have grown since the paste (the owner typing): the box must hold the message and little else
		if (
			shown.kind === "prompt" &&
			!/\[Pasted text #\d+/.test(shown.draft) &&
			shown.draft.replace(/\s+/g, "").length >
				text.replace(/\s+/g, "").length + 2
		)
			return fail("not-in-prompt", true);

		try {
			input.beforeEnter?.();
		} catch {
			return fail("not-watched", true);
		}
		const enter = await io.run({
			...where(io),
			script: ENTER_SCRIPT,
			args: [
				...paneArgs(input.terminalId, input.session.pid, input.session),
				decision.willQueue ? "any" : "idle",
			],
			timeoutMs: 10_000,
		});
		if (enter.code === EXIT.VETO) return fail("dialog-opened", true);
		if (enter.code === EXIT.BUSY)
			return fail(
				"not-in-prompt",
				true,
				"Claude started working, so Enter was not pressed. Your text sits in the prompt unsent.",
			);
		if (enter.code !== 0) return fail(scriptFailure(enter), true);
		return { ok: true, willQueue: decision.willQueue };
	} catch {
		// ssh to the machine failed (a NeoError of the driver): what was typed so far stays typed
		return fail("unreachable", pasted);
	}
}

// ---- Stop, peek, close -------------------------------------------------------------------------------------------------------

export const PEEK = {
	tries: 10,
	everyMs: 300,
	maxLines: 200,
	maxLineChars: 500,
} as const;

export interface TmuxKeyInput {
	terminalId: string;
	session: TmuxSession;
	hook?: HookLiveState | (() => HookLiveState | undefined);
	nowSeconds: number;
}

export type StopResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "not-busy"
				| "waiting-for-answer"
				| "copy-mode"
				| "not-live"
				| "unreachable";
			hint: string;
	  };

/**
 * Stop is Escape, only while the session is busy and not waiting for an answer. The look decides; the program checks
 * the registry once more in the same process as the key.
 */
export async function stopViaTmux(
	io: TmuxIo,
	input: TmuxKeyInput,
): Promise<StopResult> {
	const refuse = (
		reason: Extract<StopResult, { ok: false }>["reason"],
		hint: string,
	) => ({ ok: false, reason, hint }) as const;
	try {
		const seen = await lookAt(io, input.terminalId, input.session);
		if (!seen.ok)
			return refuse(
				seen.reason === "stopped" ? "not-live" : seen.reason,
				hintOf(io, seen.reason),
			);
		if (!sameSession(seen.look, input.session))
			return refuse("not-live", HINTS["not-live"]);
		const live = statusOf(seen.look, input.hook, input.nowSeconds);
		if (live === "ended") return refuse("not-live", HINTS["not-live"]);
		if (live.status === "waiting" || seen.screen.kind === "dialog")
			return refuse(
				"waiting-for-answer",
				"Claude is waiting for an answer. Answer it first.",
			);
		if (seen.look.paneInMode)
			return refuse("copy-mode", "The terminal is in scroll or copy mode.");
		if (live.status !== "busy")
			return refuse("not-busy", "Claude is not working right now.");
		const key = await io.run({
			...where(io),
			script: KEY_SCRIPT,
			args: [
				...paneArgs(input.terminalId, input.session.pid, input.session),
				"stop",
			],
			timeoutMs: 10_000,
		});
		if (key.code === EXIT.VETO)
			return refuse("not-busy", "Claude is not working right now.");
		if (key.code !== 0) {
			const reason = scriptFailure(key);
			return refuse(
				reason === "stopped" ? "not-live" : reason,
				hintOf(io, reason),
			);
		}
		return { ok: true };
	} catch {
		return refuse("unreachable", hintOf(io, "unreachable"));
	}
}

export interface Peek {
	/** The visible screen as plain text: no escape sequences or controls, the newest 200 lines of at most 500 characters. */
	text: string;
	/** The checksum of the last capture: `closeOverlay` presses Escape only while the screen still has it. */
	sum: string;
	/** Two captures in a row were equal. */
	stable: boolean;
	/** One of Claude Code's own panels is open (the registry says "dialog open"): only then can Close press Escape. */
	panel: boolean;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function cleanScreen(screen: string): string {
	const lines = stripAnsi(screen)
		.replace(/\r\n?/g, "\n")
		.replace(CONTROLS, "")
		.split("\n")
		.map((l) => l.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines
		.slice(-PEEK.maxLines)
		.map((l) => l.slice(0, PEEK.maxLineChars))
		.join("\n");
}

/** The pane as text, once it has stopped changing (or after ten tries, then `stable` is false). A missing session is NOT_FOUND. */
export async function peekPane(
	io: TmuxIo,
	terminalId: string,
	session: Pick<TmuxSession, "pid" | "paneId" | "serverPid">,
): Promise<Peek> {
	const seen = await lookAt(io, terminalId, session);
	const registry = seen.ok ? seen.look.registry : null;
	// the registry says "dialog open" for more than Claude Code's own panels: a screen that reads as a dialog is not one to close
	const panel =
		registry?.status === "waiting" &&
		registry.waitingFor === PANEL_WAIT &&
		seen.ok &&
		seen.screen.kind !== "dialog";
	let last: { sum: string; screen: string } | undefined;
	for (let attempt = 1; attempt <= PEEK.tries; attempt++) {
		const r = await io.run({
			...where(io),
			script: CAPTURE_SCRIPT,
			args: paneArgs(terminalId, session.pid, session),
			timeoutMs: 10_000,
		});
		if (r.code === EXIT.NO_PANE)
			throw new NeoError("NOT_FOUND", "That terminal session is not running.");
		if (r.code === EXIT.STOPPED) throw new NeoError("NOT_FOUND", HINTS.stopped);
		const captured = r.code === 0 ? parseCapture(r.stdout) : null;
		if (!captured)
			throw new NeoError(
				"UNAVAILABLE",
				"The terminal screen could not be read.",
			);
		const stable = last !== undefined && last.sum === captured.sum;
		last = captured;
		if (stable)
			return {
				text: cleanScreen(captured.screen),
				sum: captured.sum,
				stable: true,
				panel,
			};
		if (attempt < PEEK.tries) await io.sleep(PEEK.everyMs);
	}
	const final = last as { sum: string; screen: string };
	return {
		text: cleanScreen(final.screen),
		sum: final.sum,
		stable: false,
		panel,
	};
}

export type CloseResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "screen-changed"
				| "waiting-for-answer"
				/** No panel of Claude Code's own is open: Escape there would interrupt a turn or clear a draft. */
				| "no-panel"
				| "not-live"
				| "unreachable";
			hint: string;
	  };

/** Escape for a TUI-only screen the owner looked at: it is pressed only while the screen still has the peeked checksum. */
export async function closeOverlay(
	io: TmuxIo,
	input: TmuxKeyInput & { sum: string },
): Promise<CloseResult> {
	if (!CHECKSUM.test(input.sum))
		throw new NeoError("INVALID", "Not a screen checksum");
	const refuse = (
		reason: Extract<CloseResult, { ok: false }>["reason"],
		hint: string,
	) => ({ ok: false, reason, hint }) as const;
	const changed = "The terminal screen changed. Close it in the terminal.";
	try {
		const seen = await lookAt(io, input.terminalId, input.session);
		if (!seen.ok)
			return refuse(
				seen.reason === "stopped" ? "not-live" : seen.reason,
				hintOf(io, seen.reason),
			);
		if (!sameSession(seen.look, input.session))
			return refuse("not-live", HINTS["not-live"]);
		const live = statusOf(seen.look, input.hook, input.nowSeconds);
		if (live === "ended") return refuse("not-live", HINTS["not-live"]);
		// the registry says "dialog open" while a panel of Claude Code's own is open; a permission prompt or a question says
		// something else and is never closed from here (Escape would answer it)
		const panel =
			live.status === "waiting" &&
			live.waitingFor === PANEL_WAIT &&
			seen.screen.kind !== "dialog";
		if (!panel) {
			if (live.status === "waiting" || seen.screen.kind === "dialog")
				return refuse(
					"waiting-for-answer",
					"Claude is waiting for an answer. Answer it first.",
				);
			return refuse("no-panel", "No panel is open in the terminal.");
		}
		if (seen.look.paneInMode) return refuse("screen-changed", changed);
		const key = await io.run({
			...where(io),
			script: KEY_SCRIPT,
			args: [
				...paneArgs(input.terminalId, input.session.pid, input.session),
				"close",
				input.sum,
			],
			timeoutMs: 10_000,
		});
		if (key.code === EXIT.CHANGED) return refuse("screen-changed", changed);
		if (key.code === EXIT.VETO)
			return refuse(
				"waiting-for-answer",
				"Claude is waiting for an answer. Answer it first.",
			);
		if (key.code !== 0) {
			const reason = scriptFailure(key);
			return refuse(
				reason === "stopped" ? "not-live" : reason,
				hintOf(io, reason),
			);
		}
		return { ok: true };
	} catch {
		return refuse("unreachable", hintOf(io, "unreachable"));
	}
}
