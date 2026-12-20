import { randomBytes } from "node:crypto";
import { COMMAND_NAME } from "./commands.js";

// The wire between the mod (inside Claude Code) and neo's bridge server: one `POST /claude-bridge/poll` per 1.5 s per session.
// The mod sends its state and the acknowledgements of what it did; neo answers with the messages to act on. Everything the mod
// sends is untrusted: it is capped and cleaned here, and nothing from it is trusted beyond ids, enums and bounded text.

export const BRIDGE_PROTOCOL = 1;
export const POLL_BODY_BYTES = 512 * 1024;
export const MAX_ACKS = 20;
export const MAX_ACK_TEXT = 8_000;
export const MAX_REPORTED_COMMANDS = 300;
const MAX_OUTCOME = 200;
const MAX_WAITING_FOR = 40;
const MAX_DESCRIPTION = 200;

export type ModState = "idle" | "busy" | "waiting" | "unknown";
const MOD_STATES: readonly string[] = ["idle", "busy", "waiting"];

export interface Ack {
	id: string;
	outcome: string;
	text?: string;
}
export interface ReportedCommand {
	name: string;
	description: string;
	source: string;
	plugin?: string;
}
export interface PollRequest {
	v: 1;
	session: string;
	state: ModState;
	waitingFor?: string;
	paused: boolean;
	turn?: boolean;
	mod?: string;
	acks: Ack[];
	commands?: ReportedCommand[];
}
export interface OutgoingMessage {
	id: string;
	kind: "prompt" | "command" | "stop";
	text?: string;
	command?: string;
	args?: string;
}

export type HeldReason =
	| "busy"
	| "waiting"
	| "draft"
	| "paused"
	| "rate"
	/** The tmux route: a menu, vim normal mode or scroll mode in the pane. */
	| "terminal"
	/** The tmux route: the machine did not answer before anything was typed. */
	| "unreachable"
	/** The tmux route: Claude Code is stopped (Ctrl-Z) or in the background; `fg` brings it back. */
	| "stopped"
	| "unknown";
export type RefusedReason =
	| "kind"
	| "command"
	| "text"
	| "dropped"
	| "not-busy"
	| "panel"
	/** The tmux route: a dialog opened in the terminal after the text was pasted; the text sits in the prompt unsent. */
	| "dialog-opened"
	/** The tmux route: the prompt did not show the pasted text, so Enter was not pressed. */
	| "not-in-prompt"
	/** The tmux route: Claude Code is not running in the pane. */
	| "not-live"
	/** The tmux route: the chat view closed after the paste, so nobody watched for the delivery and Enter was not pressed. */
	| "not-watched";
export type AckClass =
	| { final: false; held: HeldReason }
	| {
			final: true;
			state:
				| "submitted"
				| "ran"
				| "stopped"
				| "unconfirmed"
				| "error"
				| "refused";
			refusedFor?: RefusedReason;
	  };

const HELD: readonly string[] = [
	"busy",
	"waiting",
	"draft",
	"paused",
	"rate",
	"terminal",
	"unreachable",
	"stopped",
];
const REFUSED: readonly string[] = [
	"kind",
	"command",
	"text",
	"dropped",
	"not-busy",
	"panel",
	"dialog-opened",
	"not-in-prompt",
	"not-live",
	"not-watched",
];

/** What an acknowledgement of the mod means. An `error:` text is dropped here and never stored. */
export function classifyAck(outcome: string): AckClass | "duplicate" {
	if (outcome === "duplicate") return "duplicate";
	if (
		outcome === "submitted" ||
		outcome === "ran" ||
		outcome === "stopped" ||
		outcome === "unconfirmed"
	)
		return { final: true, state: outcome };
	if (outcome.startsWith("held:")) {
		const reason = outcome.slice(5);
		return {
			final: false,
			held: HELD.includes(reason) ? (reason as HeldReason) : "unknown",
		};
	}
	if (outcome.startsWith("refused:")) {
		const reason = outcome.slice(8);
		return {
			final: true,
			state: "refused",
			refusedFor: REFUSED.includes(reason) ? (reason as RefusedReason) : "kind",
		};
	}
	return { final: true, state: "error" };
}

/** `s_` and 22 base64url characters: matches the mod's id pattern and the cancel input. */
export function newMessageId(): string {
	return `s_${randomBytes(16).toString("base64url")}`;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: this is what removes terminal escape sequences
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** One line of text from the mod: no escape sequences or controls, cut. */
export function cleanLine(text: string, max: number): string {
	let out = "";
	for (const ch of text.replace(ANSI, "")) {
		const c = ch.codePointAt(0) ?? 0;
		if (c >= 32 && c !== 127 && !(c >= 128 && c <= 159)) out += ch;
		else if (c === 9 || c === 10 || c === 13) out += " ";
	}
	return out.trim().slice(0, max);
}

/** A command's output: plain text with its lines, no escape sequences or controls; CR becomes LF. */
function cleanOutput(text: string): string {
	let out = "";
	for (const ch of text.replace(ANSI, "")) {
		const c = ch.codePointAt(0) ?? 0;
		if (c === 13) out += "\n";
		else if (
			c === 9 ||
			c === 10 ||
			(c >= 32 && c !== 127 && !(c >= 128 && c <= 159))
		)
			out += ch;
		if (out.length >= MAX_ACK_TEXT) break;
	}
	return out.slice(0, MAX_ACK_TEXT);
}

const MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOD_VERSION_TEXT = /^[0-9A-Za-z.+-]{1,20}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Never throws; undefined when the body is not a v1 poll of a session. Caps and cleans what the mod sent. */
export function parsePoll(raw: unknown): PollRequest | undefined {
	if (!isRecord(raw)) return undefined;
	if (raw.v !== BRIDGE_PROTOCOL) return undefined;
	if (typeof raw.session !== "string" || !UUID.test(raw.session))
		return undefined;
	const poll: PollRequest = {
		v: 1,
		session: raw.session.toLowerCase(),
		state:
			typeof raw.state === "string" && MOD_STATES.includes(raw.state)
				? (raw.state as ModState)
				: "unknown",
		paused: raw.paused === true,
		acks: [],
	};
	if (typeof raw.waitingFor === "string") {
		const waitingFor = cleanLine(raw.waitingFor, MAX_WAITING_FOR);
		if (waitingFor) poll.waitingFor = waitingFor;
	}
	if (typeof raw.turn === "boolean") poll.turn = raw.turn;
	if (typeof raw.mod === "string" && MOD_VERSION_TEXT.test(raw.mod))
		poll.mod = raw.mod;
	if (Array.isArray(raw.acks)) {
		for (const item of raw.acks) {
			if (poll.acks.length >= MAX_ACKS) break;
			if (!isRecord(item)) continue;
			if (typeof item.id !== "string" || !MESSAGE_ID.test(item.id)) continue;
			if (typeof item.outcome !== "string") continue;
			const ack: Ack = {
				id: item.id,
				outcome: cleanLine(item.outcome, MAX_OUTCOME),
			};
			if (typeof item.text === "string") ack.text = cleanOutput(item.text);
			poll.acks.push(ack);
		}
	}
	if (Array.isArray(raw.commands)) {
		const commands: ReportedCommand[] = [];
		for (const item of raw.commands) {
			if (commands.length >= MAX_REPORTED_COMMANDS) break;
			if (!isRecord(item)) continue;
			if (typeof item.name !== "string" || !COMMAND_NAME.test(item.name))
				continue;
			const command: ReportedCommand = {
				name: item.name,
				description: cleanLine(String(item.description ?? ""), MAX_DESCRIPTION),
				source: cleanLine(String(item.source ?? ""), 20),
			};
			if (typeof item.plugin === "string" && item.plugin !== "")
				command.plugin = cleanLine(item.plugin, 64);
			commands.push(command);
		}
		poll.commands = commands;
	}
	return poll;
}
