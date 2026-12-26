import { z } from "zod";
import { BoxColor } from "./colors.js";
import { BoxId, ResourceName } from "./ids.js";

// Times are UTC epoch milliseconds.
export const EpochMs = z.number().int().nonnegative();

/** Control characters (C0, DEL, C1, NUL) and the Unicode line and paragraph separators. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
export const noControl = (value: string) => !CONTROL.test(value);
export const CONTROL_MESSAGE = {
	message: "must not contain control characters",
};

/** What a person reads: a session name or a device label. */
export const DisplayName = z
	.string()
	.min(1)
	.max(60)
	.refine(noControl, CONTROL_MESSAGE);

/** A working directory: absolute, no control characters, no NUL. */
export const AbsolutePath = z
	.string()
	.min(1)
	.max(4096)
	.startsWith("/")
	.refine(noControl, CONTROL_MESSAGE);

/**
 * An absolute path that is already in normal form: no empty, `.` or `..` segment, no trailing `/` (except the root).
 * For paths a server confines to a directory or hands to a tool, so a consumer need not remember to normalise.
 */
export const NormalisedAbsolutePath = AbsolutePath.refine(
	(value) =>
		value === "/" ||
		value
			.split("/")
			.slice(1)
			.every(
				(segment) => segment !== "" && segment !== "." && segment !== "..",
			),
	{ message: "must be a normalised path (no '..', '.', '//' or trailing '/')" },
);

/** A command line typed into a new session: up to 500 chars, no NUL (newlines are the user's business). */
export const SessionCommand = z
	.string()
	.min(1)
	.max(500)
	.refine((value) => !value.includes("\0"), {
		message: "must not contain NUL",
	});

/** 10 chars of `[a-z0-9]`. The tmux session is `neo-<id>`. */
export const SessionId = z.string().regex(/^[a-z0-9]{10}$/);
export type SessionId = z.infer<typeof SessionId>;

export const tmuxName = (id: SessionId): string => `neo-${id}`;

/** The name of a session the owner gave none, and of one whose row was gone when a listing showed it. */
export const defaultSessionName = (id: string): string =>
	`Session ${id.slice(0, 4)}`;

export const DeviceKind = z.enum(["desktop", "phone"]);
export type DeviceKind = z.infer<typeof DeviceKind>;

/** `id` is a UUID the browser keeps in localStorage; `label` reads like "Desktop · Chrome". */
export const DeviceInfo = z.object({
	id: z.uuid(),
	label: z.string().min(1).max(80).refine(noControl, CONTROL_MESSAGE),
	kind: DeviceKind,
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

export const Attachment = z.object({
	device: DeviceInfo,
	attachedAt: EpochMs,
	lastSeenAt: EpochMs,
});
export type Attachment = z.infer<typeof Attachment>;

/** A listing that takes longer than this makes its target "slow to respond". */
export const TARGET_SLOW_MS = 5000;

/**
 * How the target of a session answers neod when that is not as usual. It is all neod knows: why, it cannot tell.
 * `slow`: the listing that is out, or the last one, took `seconds`. `silent`: the last listing, or the question about one
 * session, got no certain answer; neod asks again after `retrySeconds`.
 */
export const TargetAnswer = z.discriminatedUnion("state", [
	z.object({
		state: z.literal("slow"),
		seconds: z.number().int().positive(),
	}),
	z.object({
		state: z.literal("silent"),
		retrySeconds: z.number().int().positive(),
	}),
]);
export type TargetAnswer = z.infer<typeof TargetAnswer>;

export const TerminalSession = z.object({
	id: SessionId,
	name: z.string().min(1),
	/** "host" now; a machine name after 2b.6. */
	target: ResourceName,
	user: z.string().min(1),
	cwd: z.string(),
	createdAt: EpochMs,
	lastActivityAt: EpochMs,
	paneCommand: z.string().nullable(),
	/** True: the owner named it. False: neod did. Absent: from before this was stored, so the name says which. */
	named: z.boolean().optional(),
	/** The Git repository around `cwd`, by its folder's name, when the listing found one. */
	repo: z.string().optional(),
	/** Which of its target's sessions this is: given once, when neod first has the session, and kept. It tells alike titles apart. */
	number: z.number().int().positive().optional(),
	scrollbackLines: z.number().int().positive(),
	state: z.enum(["running", "ended"]),
	controller: Attachment.nullable(),
	mirrors: z.array(Attachment),
	/** neod keeps the shell of this session on a saved server itself (no tmux there): it ends if the connection drops. */
	kept: z.boolean().optional(),
	/** Running sessions only, and only while their target is slow or does not answer. */
	answering: TargetAnswer.optional(),
});
export type TerminalSession = z.infer<typeof TerminalSession>;

/** The most quick starts there can be. */
export const MAX_QUICK_STARTS = 12;
export const QUICK_START_NAME_MAX = 40;

/**
 * A named combination the owner starts with one click (card 14, 3.5.3). The command runs when the session starts, so only
 * the panel writes and reads these. A target that no longer exists stays stored.
 */
export const QuickStart = z.object({
	id: z.string().regex(/^[a-z0-9]{1,16}$/),
	name: z
		.string()
		.min(1)
		.max(QUICK_START_NAME_MAX)
		.refine(noControl, CONTROL_MESSAGE),
	target: ResourceName,
	cwd: AbsolutePath.optional(),
	command: SessionCommand.optional(),
	/** It has a command that is shown only with full access on this network. */
	withheld: z.literal(true).optional(),
});
export type QuickStart = z.infer<typeof QuickStart>;

export const TerminalSettings = z.object({
	// No default in the schema: `partial()` would fill it in, and a patch without them would take them all away.
	templates: z
		.array(QuickStart)
		.max(MAX_QUICK_STARTS)
		.refine(
			(list) => new Set(list.map((q) => q.id)).size === list.length,
			"Every quick start needs its own id",
		),
	autoDetach: z.boolean(),
	autoDetachMin: z.number().int().min(1).max(1440),
	scrollbackLines: z.number().int().min(500).max(50_000),
	scheme: z.enum([
		"auto",
		"neo-dark",
		"neo-light",
		"solarized",
		"one-dark-darker",
	]),
	fontSize: z.number().int().min(11).max(20),
	bell: z.boolean(),
});
export type TerminalSettings = z.infer<typeof TerminalSettings>;

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
	templates: [],
	autoDetach: false,
	autoDetachMin: 30,
	scrollbackLines: 5000,
	scheme: "auto",
	fontSize: 14,
	bell: false,
};

/**
 * Input of `terminal.settings.set`: any subset of the preferences. The quick starts are not among them: they change one
 * at a time (`terminal.settings.quickStarts`), so a page's older copy of the list is never written back.
 */
export const TerminalSettingsPatch = TerminalSettings.omit({
	templates: true,
}).partial();
export type TerminalSettingsPatch = z.infer<typeof TerminalSettingsPatch>;

/** Inputs of `terminal.settings.quickStarts.rename` and `.remove`; `.add` takes a whole `QuickStart`. */
export const RenameQuickStartInput = QuickStart.pick({ id: true, name: true });
export type RenameQuickStartInput = z.infer<typeof RenameQuickStartInput>;
export const RemoveQuickStartInput = QuickStart.pick({ id: true });
export type RemoveQuickStartInput = z.infer<typeof RemoveQuickStartInput>;

// WebSocket /ws/terminal/:sessionId

const Cols = z.number().int().min(1).max(1000);
const Rows = z.number().int().min(1).max(1000);
export const TerminalRole = z.enum(["controller", "mirror"]);
export type TerminalRole = z.infer<typeof TerminalRole>;

/** The upgrade's query string (values arrive as strings). */
export const TerminalConnectQuery = z.object({
	device: DeviceInfo.shape.id,
	label: DeviceInfo.shape.label,
	kind: DeviceKind,
	mode: TerminalRole,
	cols: z.coerce.number().pipe(Cols),
	rows: z.coerce.number().pipe(Rows),
});
export type TerminalConnectQuery = z.infer<typeof TerminalConnectQuery>;

/** Text (JSON) frames from the client. Binary client frames are stdin bytes. */
export const ClientFrame = z.discriminatedUnion("t", [
	z.object({ t: z.literal("resize"), cols: Cols, rows: Rows }),
	z.object({ t: z.literal("ping") }),
	z.object({ t: z.literal("takeover") }),
	z.object({ t: z.literal("mirror") }),
	z.object({ t: z.literal("detach") }),
	/** The screen on this side is stale (output was dropped while the page was hidden): attach again and repaint it. */
	z.object({ t: z.literal("redraw") }),
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

/** Clipboard history of one terminal session (OSC 52 copies). RAM only on the server; see the as-built note. */
export const CLIPBOARD_MAX_ENTRIES = 50;
/** Decoded size above which a copy is ignored. */
export const CLIPBOARD_MAX_ENTRY_BYTES = 256 * 1024;

/** One copy. `id` counts up per session and is never reused, so a client can tell a pushed entry from one it already has. */
export const ClipboardEntry = z.object({
	id: z.number().int().nonnegative(),
	at: EpochMs,
	/** UTF-8 size of `text`. */
	bytes: z.number().int().nonnegative(),
	/** Untrusted: show as text only. */
	text: z.string(),
});
export type ClipboardEntry = z.infer<typeof ClipboardEntry>;

/** The history of a session, oldest first; `dropped` counts copies ignored since the history began (too big, too many). */
export const ClipboardHistory = z.object({
	entries: z.array(ClipboardEntry).max(CLIPBOARD_MAX_ENTRIES),
	dropped: z.number().int().nonnegative(),
});
export type ClipboardHistory = z.infer<typeof ClipboardHistory>;

/** Text (JSON) frames from the server. Binary server frames are PTY output. */
export const ServerFrame = z.discriminatedUnion("t", [
	z.object({
		t: z.literal("hello"),
		sessionId: SessionId,
		role: TerminalRole,
		session: TerminalSession,
		replay: z.object({ gapMs: z.number().nonnegative().nullable() }),
	}),
	z.object({
		t: z.literal("role"),
		role: TerminalRole,
		session: TerminalSession,
	}),
	z.object({ t: z.literal("moved"), to: DeviceInfo }),
	/** The answer to `redraw`: what follows is the repainted screen; clear the old one first. */
	z.object({ t: z.literal("redrawn") }),
	/** A saved server: the attach waits for another sign-in with the same password (`on`), or has stopped waiting. */
	z.object({ t: z.literal("waiting"), on: z.boolean() }),
	/** The line to the session's computer broke (or none was made): the close that follows may take a while. */
	z.object({ t: z.literal("lost") }),
	z.object({ t: z.literal("pong") }),
	/** The history so far, right after `hello` (also on every reconnect). */
	z.object({ t: z.literal("clipboard-history"), history: ClipboardHistory }),
	/**
	 * A new copy, to the controller and every mirror. It may repeat the newest entry's `id` with a newer `at` (the same
	 * text copied again): the client replaces its newest entry and treats it as a new copy.
	 */
	z.object({ t: z.literal("clipboard"), entry: ClipboardEntry }),
	/** The history was emptied (`terminal.clipboard.clear`). */
	z.object({ t: z.literal("clipboard-cleared") }),
	z.object({ t: z.literal("exit"), code: z.number().int().nullable() }),
	z.object({ t: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type ServerFrame = z.infer<typeof ServerFrame>;

export const TERMINAL_CLOSE = {
	/** Unauthenticated, or the session expired or was revoked: the client goes to login. */
	UNAUTHENTICATED: 4401,
	/** Bad origin, or the transport rule (plain HTTP outside loopback and Tailscale). */
	FORBIDDEN: 4403,
	NO_SESSION: 4404,
	/** This device was detached on purpose (force detach, `terminal.sessions.detach`): final, the client offers "Reattach". */
	DETACHED: 4408,
	/** A newer connection of the same device took this one over (another tab): final, the client offers "Use here". */
	REPLACED: 4409,
	ENDED: 4410,
	TOO_MANY_ATTACHMENTS: 4429,
} as const;

/**
 * Why a session is not listed, where neod knows: the owner ended it, took it off the list (it may run on), or removed it
 * after it had ended. The close reason with `ENDED` and `NO_SESSION`, and the answer of `terminal.sessions.gone`. Anything
 * else says none of these: it ended by itself, or neod does not know.
 */
export const TERMINAL_GONE = {
	killed: "ended by the owner",
	forgotten: "taken off the list",
	removed: "removed by the owner",
} as const;
export type TerminalGone = (typeof TERMINAL_GONE)[keyof typeof TERMINAL_GONE];

/** Output of `terminal.sessions.gone`; null: the owner did not take it, or neod no longer knows. */
export const SessionGone = z.object({
	why: z.enum(TERMINAL_GONE).nullable(),
});
export type SessionGone = z.infer<typeof SessionGone>;
export type TerminalCloseCode =
	(typeof TERMINAL_CLOSE)[keyof typeof TERMINAL_CLOSE];

// tRPC inputs and outputs

export const TerminalTarget = z.object({
	id: ResourceName,
	/** What a person reads: the machine's name, or the container's. */
	label: z.string().min(1),
	/**
	 * `container`: a running container (its `id` is the container id; `label` its name); a shell in it is `docker exec -it`, with no tmux.
	 * `box`: a second server of this panel (its `id` is the box id, `label` its name); a shell as the box's login user, in tmux, judged as the host's terminal.
	 * `server`: a saved ssh server (its `id` is `srv-` and 8 hex digits, `label` the owner's name); a shell as the account neod logs in as there, in tmux on the server or, without tmux, kept in neod.
	 */
	kind: z.enum(["host", "vm", "container", "box", "server"]),
	/** VM and box targets only: `stopped` when the machine is not running, `unreachable` after a failed listing of its sessions (a box that is offline). */
	state: z.enum(["available", "stopped", "unreachable"]).optional(),
	/**
	 * On the host's target only: a second box was added. Only then does the New session dialog ask for the machines that have no
	 * terminal access yet; with one box it asks for nothing more than the targets.
	 */
	secondBox: z.literal(true).optional(),
	/** A machine of another box that is away: the box's name. Its sessions and its terminal access are kept meanwhile. */
	away: z.string().min(1).optional(),
	/** Container targets on another box only: that box (the label names it). */
	box: BoxId.optional(),
	/** Container targets only: the stack the container belongs to, when it does. */
	stack: z.string().min(1).optional(),
	/**
	 * Container targets of `terminal.targets.list` only: the access app a shell in it is judged as (`hostTerminal`, except an app's
	 * own proven dev container: `shells`). The server decides again on every call; this tells the page what to expect.
	 */
	app: z.enum(["hostTerminal", "shells"]).optional(),
	/** Container targets only: "This container can reach the host (why)". Information; it decides nothing. */
	warning: z.string().min(1).optional(),
	/**
	 * The colour of the target's tab. A saved server: the one the owner gave it, always there. Every other kind: there once there is
	 * something to tell apart (a second box, or a colour picked for this server or a machine). This server and a box: their own; a
	 * machine: its own, else its box's; a container: its box's.
	 */
	colour: BoxColor.optional(),
	/** Server targets only: the name of the jump host neod goes through. */
	via: z.string().min(1).optional(),
});
export type TerminalTarget = z.infer<typeof TerminalTarget>;

export const CreateSessionInput = z.object({
	name: DisplayName.optional(),
	/** The owner typed `name`; without it a name that looks automatic is taken for one. */
	named: z.boolean().optional(),
	target: ResourceName,
	cwd: AbsolutePath.optional(),
	command: SessionCommand.optional(),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInput>;

/** Input of `sessions.kill`. */
export const SessionIdInput = z.object({ id: SessionId });
export type SessionIdInput = z.infer<typeof SessionIdInput>;

/**
 * Input of `claude.probe`. `glance`: a look from a list of sessions. What neod holds is read, and a saved server that is
 * away is left alone; only its session's own screen has it tried again.
 */
export const ClaudeProbeInput = SessionIdInput.extend({
	glance: z.boolean().optional(),
});
export type ClaudeProbeInput = z.infer<typeof ClaudeProbeInput>;

/**
 * Input of `sessions.remove`: takes the row of an ended session out of the list. `forget` also lets it drop a running
 * session of a machine that cannot be reached (the remote session is left alone and may still exist).
 */
export const RemoveSessionInput = z.object({
	id: SessionId,
	forget: z.boolean().optional(),
});
export type RemoveSessionInput = z.infer<typeof RemoveSessionInput>;

/** Input of `sessions.clearEnded`: every ended session, or only those of one target. */
export const ClearEndedInput = z.object({ target: ResourceName.optional() });
export type ClearEndedInput = z.infer<typeof ClearEndedInput>;

export const RenameSessionInput = z.object({
	id: SessionId,
	name: DisplayName,
});
export type RenameSessionInput = z.infer<typeof RenameSessionInput>;

/** Force-detach a device. */
export const DetachSessionInput = z.object({
	id: SessionId,
	deviceId: DeviceInfo.shape.id,
});
export type DetachSessionInput = z.infer<typeof DetachSessionInput>;

/** The "continue on phone" nudge. */
export const PushSessionInput = z.object({
	id: SessionId,
	toDeviceId: DeviceInfo.shape.id,
});
export type PushSessionInput = z.infer<typeof PushSessionInput>;

/** Yielded by the `terminal.events` subscription. */
export const TerminalEvent = z.object({
	type: z.literal("push"),
	sessionId: SessionId,
	title: z.string(),
	from: DeviceInfo,
	toDeviceId: DeviceInfo.shape.id,
});
export type TerminalEvent = z.infer<typeof TerminalEvent>;

export const HistoryInput = z.object({
	id: SessionId,
	lines: z.number().int().min(1).max(50_000),
});
export type HistoryInput = z.infer<typeof HistoryInput>;

/** `text` keeps its ANSI sequences. */
export const HistoryResult = z.object({
	text: z.string(),
	truncated: z.boolean(),
	capturedAt: EpochMs,
});
export type HistoryResult = z.infer<typeof HistoryResult>;
