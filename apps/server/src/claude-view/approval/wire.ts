import type { ApprovalDisplay, ApprovalKind } from "./display.js";
import type { ArmScope, CriticalReason, SuggestionView } from "./policy.js";
import type { ApprovalEvent } from "./request.js";

// What the chat view receives of the approvals (`terminal.claude.approvals.watch`). Plain JSON; the web imports the types only.

export type {
	ApprovalDisplay,
	ApprovalKind,
	FormField,
	Shown,
} from "./display.js";
export type { ArmScope, CriticalReason, SuggestionView } from "./policy.js";
export type { ApprovalEvent } from "./request.js";

export type ApprovalState = "pending" | "answered" | "expired" | "superseded";

export type EndReason =
	| "timeout"
	| "closed"
	| "answered-elsewhere"
	| "interrupted"
	| "session-ended"
	| "disarmed"
	| "agent-ended"
	| "undelivered"
	| "shutdown";

export interface ApprovalView {
	id: string;
	terminalId: string;
	claudeSession: string;
	event: ApprovalEvent;
	kind: ApprovalKind;
	tool: string;
	toolUse?: string;
	agent?: { id: string; type?: string };
	/** Claude Code's permission mode while the dialog opened (`auto` has far fewer dialogs than `default`). */
	mode?: string;
	receivedAt: number;
	/** When Claude Code shows its own dialog (the hook stops waiting). */
	deadline: number;
	state: ApprovalState;
	answer?: {
		verdict: "allow" | "deny";
		/** `none`, `rule`, `directory` or `mode:<mode>`. */
		always: string;
		deviceLabel?: string;
		at: number;
	};
	endReason?: EndReason;
	class: "ordinary" | "critical";
	reasons: CriticalReason[];
	/** A read of a path outside the project: a note on the card, no factor. */
	readsOutside?: true;
	/**
	 * A saved server: its verdict goes over a connection neod cannot see to the end of, so the card says that it was sent.
	 */
	server?: true;
	display: ApprovalDisplay;
	suggestions: SuggestionView[];
}

export interface ArmView {
	scope: ArmScope;
	armedAt: number;
	expiresAt: number;
	/** The Claude session the arm follows now, null while the pane runs none. */
	claudeSession: string | null;
	/** `down`: the machine's link is not carrying (dialogs appear in the terminal). */
	socket: "ready" | "down";
	/** Whether the plugin on the machine carries the decision hook: `outdated` means neo's plugin there is not the installed current one. */
	hook: "ready" | "outdated" | "unknown";
	/** The session is on a saved ssh server: the card names the way there and the place of its plugin accordingly. */
	server?: true;
}

export interface ApprovalsMessage {
	type: "approvals";
	arm: ArmView | null;
	requests: ApprovalView[];
	/** The last tool uses that were answered through neo, for the thread's "allowed in neo" marks. */
	answeredToolUses: string[];
}
