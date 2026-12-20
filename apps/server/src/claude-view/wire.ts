import type { SendView } from "./bridge/inbox.js";
import type { CrewState } from "./crew-state.js";
import type { Patch, SessionSummary, ThreadItem } from "./model.js";

// What the web view receives: the types of the stream (`terminal.claude.watch`) and of a history page. Everything here is
// plain JSON; the web imports the types only.

export type { SendState, SendView } from "./bridge/inbox.js";
export type { TaskItem, TeamMember } from "./crew.js";
export type {
	CrewMember,
	CrewState,
	MemberState,
	NeedKind,
	NeedsYou,
} from "./crew-state.js";
export type { FullAnswer, ImagePart } from "./full.js";
export type { LaneCloseReason, LaneMessage, LaneSnapshot } from "./lanes.js";
export type {
	AgentInfo,
	Patch,
	SessionSummary,
	ThreadItem,
	ToolCallItem,
} from "./model.js";
export type { PatchHunk, PermissionView, ToolResultView } from "./project.js";
export type { Lane, TodoItem } from "./types.js";

/**
 * The WebSocket frame cap is 1 MiB. No stream message and no query answer is bigger than this much JSON, so one message is
 * always one frame with room for the framing.
 */
export const MESSAGE_BYTES = 512 * 1024;

export type LiveState =
	"busy" | "idle" | "waiting" | "unknown" | "none" | "unreachable";

/**
 * How a message from the chat view gets into the viewed Claude session: through the neo mod inside it (`mod`), typed into its
 * tmux pane when the mod does not poll (`tmux`), or not at all (`none`).
 */
export interface SenderStatus {
	kind: "mod" | "tmux" | "none";
	/** The owner paused sending in the terminal (/neo-pause). */
	paused?: boolean;
	modVersion?: string;
	/** The mod is not the version neo ships: reload the plugin (/reload-plugins) or restart Claude. */
	outdated?: boolean;
}

export interface LiveStatus {
	state: LiveState;
	/** The registry's reason while `waiting` (a permission prompt, a question). */
	waitingFor?: string;
	/** Idle, but background tasks or scheduled wakeups are still in flight: paused, not done (from the plugin's Stop event). */
	pausedForBackground?: true;
	/** The last turn ended with an API error (rate_limit, ...); set only while idle (from the plugin's StopFailure event). */
	failed?: string;
	/** The running Claude Code's version (the registry's, else the newest transcript record's). */
	version?: string;
	/** The version is newer than the newest one the parser was tested against: the view may be incomplete. */
	newerThanTested: boolean;
	/** Several Claude sessions run below the pane; the newest is shown. */
	ambiguous: boolean;
	/** The way a message from the chat view gets into this session. */
	sender: SenderStatus;
}

export interface SnapshotMessage {
	type: "snapshot";
	/** The Claude session id, null while the pane runs none. */
	sessionId: string | null;
	status: LiveStatus;
	summary: SessionSummary;
	/** The newest main-lane items, in file order. */
	items: ThreadItem[];
	/** `m:<item id>` (older items in memory) or `f:<byte offset>` (older bytes in the file); null when there is nothing older. */
	olderCursor: string | null;
	/** Lines of the transcript that could not be read (broken JSON, unknown record type, too long). */
	skipped: number;
	/** The team, the task list and what needs the owner; empty before the first scan. */
	crew: CrewState;
}

export type ViewMessage =
	| SnapshotMessage
	| { type: "patches"; sessionId: string; patches: Patch[] }
	/** `skipped`: the count of unreadable lines, sent when it changed. */
	| { type: "status"; status: LiveStatus; skipped?: number }
	/** The crew, sent when it changed. */
	| { type: "crew"; sessionId: string; crew: CrewState }
	/** The messages the owner sent into the session from the chat view, oldest first, with how far each one got. */
	| { type: "sends"; sessionId: string; sends: SendView[] };

export interface HistoryPage {
	sessionId: string;
	/** In file order; the client drops the ids it already has. */
	items: ThreadItem[];
	cursor: string | null;
	/** Items left out because one of them alone exceeds the message budget. */
	omitted: number;
}

export interface ProbeView {
	present: boolean;
	state: LiveState;
}
