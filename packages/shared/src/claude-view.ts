import { z } from "zod";
import { ResourceName } from "./ids.js";
import { SessionId } from "./terminal.js";

// The wire shapes of the Claude Code session web view that are checked at run time (the stream and the pages themselves are
// typed by the server's `claude-view/wire.ts`). Paths never come from the client: it names the neo terminal session and, for
// older history, the Claude session it was given and a cursor the server made.

/**
 * The id of a Claude Code subagent (the `agent-<id>.jsonl` file name, the `agentId` of its records): letters, digits, `-` and `_`,
 * never `/` and never `.`, and never a name every object already has (`constructor`, `__proto__`, ...: the ids key plain maps). Measured on 2.1.353: `a` + 16 hex. An id outside this is never part of a path.
 */
export const CLAUDE_AGENT_ID =
	/^(?!(?:__proto__|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__|constructor|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|toLocaleString|toString|valueOf|prototype)$)[A-Za-z0-9_-]{1,128}$/;

/** The colours Claude Code gives its agents; anything else is untrusted text and is never used as a class name. */
export const AGENT_COLORS = [
	"red",
	"blue",
	"green",
	"yellow",
	"purple",
	"orange",
	"pink",
	"cyan",
] as const;
export type AgentColor = (typeof AGENT_COLORS)[number];

export function agentColor(value: unknown): AgentColor | undefined {
	return typeof value === "string" &&
		(AGENT_COLORS as readonly string[]).includes(value)
		? (value as AgentColor)
		: undefined;
}

export const ClaudeHistoryInput = z.object({
	id: SessionId,
	sessionId: z.string().uuid(),
	cursor: z.string().min(3).max(256),
});
export type ClaudeHistoryInput = z.infer<typeof ClaudeHistoryInput>;

/** One agent's lane of an open chat view: a subagent's id, or a teammate's own session id. The server builds the path. */
export const ClaudeLaneInput = z.object({
	id: SessionId,
	sessionId: z.string().uuid(),
	agentId: z.string().regex(CLAUDE_AGENT_ID),
});
export type ClaudeLaneInput = z.infer<typeof ClaudeLaneInput>;

/** The parts of an item that are read again from its transcript line when the view only holds a cut copy. */
/** The plain words for the error that ended a turn (the plugin's StopFailure event); anything unknown is just "error". */
export function claudeFailedText(code: string): string {
	switch (code) {
		case "rate_limit":
			return "rate limit";
		case "authentication_failed":
			return "sign-in failed";
		case "billing_error":
			return "billing problem";
		case "server_error":
			return "server error";
		case "max_output_tokens":
			return "output limit reached";
		default:
			return "error";
	}
}

export const CLAUDE_FULL_FIELDS = [
	"text",
	"result",
	"stdout",
	"stderr",
	"input",
	"content",
	"patch",
	"saved",
] as const;
export type ClaudeFullField = (typeof CLAUDE_FULL_FIELDS)[number];

/** `src` is the byte offset of the item's transcript line, as the view got it; the server checks it is the start of that line. */
export const ClaudeFullInput = z.object({
	id: SessionId,
	sessionId: z.string().uuid(),
	src: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
	itemId: z.string().min(1).max(200),
	field: z.enum(CLAUDE_FULL_FIELDS),
});
export type ClaudeFullInput = z.infer<typeof ClaudeFullInput>;

/** One part of one image of an item (a tool result or a user message), fetched on a tap. */
export const ClaudeImageInput = z.object({
	id: SessionId,
	sessionId: z.string().uuid(),
	src: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
	itemId: z.string().min(1).max(200),
	index: z.number().int().min(0).max(31),
	part: z.number().int().min(0).max(63),
});
export type ClaudeImageInput = z.infer<typeof ClaudeImageInput>;

export const ClaudeProbe = z.object({
	present: z.boolean(),
	state: z.enum(["busy", "idle", "waiting", "unknown", "none", "unreachable"]),
});
export type ClaudeProbe = z.infer<typeof ClaudeProbe>;

// neo's Claude Code plugin per machine (Settings): its state, install, remove and "Load into running sessions".

export const ClaudePluginInput = z.object({ target: ResourceName });
export type ClaudePluginInput = z.infer<typeof ClaudePluginInput>;

export const ClaudePluginState = z.enum([
	"installed",
	"outdated",
	"modified",
	"disabled",
	"not-installed",
	"no-cli",
	"unreachable",
]);
export type ClaudePluginState = z.infer<typeof ClaudePluginState>;

export const ClaudePluginStatus = z.object({
	target: ResourceName,
	state: ClaudePluginState,
	installedVersion: z.string().max(32).optional(),
	bundleVersion: z.string().max(32),
	/** Claude Code sessions running on the machine. */
	running: z.number().int().min(0),
	/** Running sessions that started before the install and were not loaded yet. */
	notLoaded: z.number().int().min(0),
	/** The machine has jq: without it the hook sends fewer details (no `/clear` reason, no background count). */
	jq: z.boolean(),
	/** The machine has the perl modules the hook needs (`IO::Socket::UNIX`, in Debian's perl-base): without them the hook can only write the spool file, drained every 2 s. */
	perl: z.boolean(),
	/** Set when the login user's home folder (the passwd entry) is missing, not a folder or not the user's: the hook writes nothing and no event arrives. */
	homeProblem: z.enum(["missing", "not-directory", "not-yours"]).optional(),
	/** How the machine's hook events reach neo right now: `off` while no chat view of the machine is open. */
	events: z.enum(["socket", "spool", "off"]),
});
export type ClaudePluginStatus = z.infer<typeof ClaudePluginStatus>;

export const ClaudeReloadOutcome = z.enum([
	"sent",
	"busy",
	"waiting",
	"draft",
	"menu",
	"copy-mode",
	"vim-normal",
	"unreadable",
	"no-claude",
	"unreachable",
]);
export type ClaudeReloadOutcome = z.infer<typeof ClaudeReloadOutcome>;

export const ClaudeReloadResult = z.object({
	results: z
		.array(
			z.object({
				id: SessionId,
				outcome: ClaudeReloadOutcome,
				/** `/reload-plugins` was typed but not sent: it sits in that session's prompt. */
				pasted: z.boolean().optional(),
			}),
		)
		.max(32),
});
export type ClaudeReloadResult = z.infer<typeof ClaudeReloadResult>;

// Sending from the chat view through the mod: the unlock (arm), a prompt, a command or a Stop, and the owner's list of plugin
// commands the chat may run. The target and the Claude session are never in an input: the server resolves them from the session id.

/** A prompt (text up to 70,000 before sanitizing), a command (`/name args` already split) or a Stop. `clientId` is one per press. */
export const ClaudeSendInput = z.discriminatedUnion("kind", [
	z.object({
		id: SessionId,
		clientId: z.uuid(),
		kind: z.literal("prompt"),
		text: z.string().min(1).max(70_000),
	}),
	z.object({
		id: SessionId,
		clientId: z.uuid(),
		kind: z.literal("command"),
		command: z.string().min(1).max(65),
		args: z.string().max(600).optional(),
	}),
	z.object({
		id: SessionId,
		clientId: z.uuid(),
		kind: z.literal("stop"),
	}),
]);
export type ClaudeSendInput = z.infer<typeof ClaudeSendInput>;

export const ClaudeCancelInput = z.object({
	id: SessionId,
	sendId: z.string().regex(/^s_[A-Za-z0-9_-]{22}$/),
});
export type ClaudeCancelInput = z.infer<typeof ClaudeCancelInput>;

/** Closing a TUI-only screen (a panel a command opened): Escape, only while the screen still has the checksum the owner looked at. */
export const ClaudeCloseInput = z.object({
	id: SessionId,
	sum: z.string().regex(/^\d{1,10} \d{1,10}$/),
});
export type ClaudeCloseInput = z.infer<typeof ClaudeCloseInput>;

/** The pane as plain text; `sum` names this very screen for `closeOverlay`; `stable`: two reads in a row were equal. */
export const ClaudePeek = z.object({
	text: z.string(),
	sum: z.string(),
	stable: z.boolean(),
	/** One of Claude Code's own panels is open: only then can Close press Escape. */
	panel: z.boolean(),
});
export type ClaudePeek = z.infer<typeof ClaudePeek>;

export const ClaudeCloseResult = z.object({
	ok: z.boolean(),
	reason: z
		.enum([
			"screen-changed",
			"waiting-for-answer",
			"no-panel",
			"not-live",
			"unreachable",
		])
		.optional(),
	hint: z.string().optional(),
});
export type ClaudeCloseResult = z.infer<typeof ClaudeCloseResult>;

/** Until when sending is unlocked for this sign-in and session (unix milliseconds), or null. */
export const ClaudeArmState = z.object({
	armedUntil: z.number().int().nullable(),
});
export type ClaudeArmState = z.infer<typeof ClaudeArmState>;

export const ClaudeOwnerCommands = z.object({
	commands: z.array(z.string().max(64)).max(50),
});
export type ClaudeOwnerCommands = z.infer<typeof ClaudeOwnerCommands>;
