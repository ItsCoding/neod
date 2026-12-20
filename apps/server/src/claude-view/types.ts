// Normalized events of a Claude Code session, as the web chat view would stream them. Pure data, no I/O.
//
// Every event has a STABLE id so a live stream can append and patch:
//   - a transcript record gives `uuid`; a record that holds several content blocks gives `uuid#<block index>`;
//   - a tool call is `tool_use.id` and its result patches the same id (`tool-result` events carry that id);
//   - a record without a uuid (queue-operation, cost-state) gets an id built from its type and timestamp.
// Only fields that are stable across Claude Code versions (type, message.content blocks, tool_use ids, uuid, timestamp)
// are relied on; everything else is optional and read defensively. Unknown record types are skipped, never fatal.

import type { AgentColor } from "@neo/shared";
import type { PermissionView, ToolResultView } from "./project.js";

export type Lane = "main" | string; // "main" or an agentId (a subagent / sidechain)

export type UserOrigin =
	| "human"
	| "queued"
	| "sdk"
	| "task-notification"
	| "teammate"
	| "peer"
	| "coordinator"
	| "system"
	| "unknown";

export interface EventBase {
	id: string;
	/** The byte offset of the transcript line this item came from (set by the model): on-demand reads name an item by it. */
	src?: number;
	/** ISO timestamp of the record (file order is authoritative, timestamps are not monotone). */
	at: string;
	lane: Lane;
}

export type TodoItem = {
	content: string;
	status: "pending" | "in_progress" | "completed" | "unknown";
	activeForm?: string;
};

export type UsageNumbers = {
	input: number;
	output: number;
	cacheRead: number;
	cacheCreation: number;
};

export type ViewEvent =
	| (EventBase & {
			kind: "user-message";
			text: string;
			/** The text was cut by the parser: the whole message is fetched on demand. */
			cut?: true;
			origin: UserOrigin;
			/** `<teammate-message teammate_id=...>` wrapper: the sender's id. */
			from?: string;
			/** The wrapper's `color` attribute, only when it is one of AGENT_COLORS. */
			color?: AgentColor;
			/** Images attached to the message (count only; bytes stay in the transcript). */
			images: number;
	  })
	| (EventBase & {
			kind: "assistant-text";
			messageId: string;
			text: string;
			cut?: true;
	  })
	| (EventBase & {
			kind: "assistant-thinking";
			messageId: string;
			text: string;
			cut?: true;
			/** A `redacted_thinking` block: there is nothing to show but that thinking happened. */
			redacted?: true;
	  })
	| (EventBase & {
			kind: "tool-call";
			messageId: string;
			name: string;
			input: unknown;
			/** The line was over the size limit: only its start was read, so there is no input (the size of the whole line). */
			oversize?: { bytes: number };
	  })
	| (EventBase & {
			kind: "tool-result";
			/** The id of the tool-call this result completes. */
			toolCallId: string;
			text: string;
			isError: boolean;
			/** The result was cut by the parser (size cap) or Claude Code saved it to a file (`<persisted-output>`). */
			truncated: boolean;
			/** Set when the call started a subagent (Agent / Task tool). */
			agentId?: string;
			images: number;
			/** A whitelisted projection of the record's `toolUseResult` (project.ts); absent when there was none. */
			view?: ToolResultView;
			/** How Claude Code decided the permission of the call (`permissionDecision`). */
			permission?: PermissionView;
			/** The size ("15.8KB") of an output that Claude Code saved to a file instead of returning it. */
			persisted?: string;
			/** The line was over the size limit: only its start was read, so there is no text (the size of the whole line). */
			oversize?: { bytes: number };
	  })
	| (EventBase & {
			kind: "local-command";
			command: string;
			args: string;
			plugin?: string;
	  })
	| (EventBase & {
			kind: "local-command-output";
			text: string;
			cut?: true;
			/** From the record's `commandRun`, when Claude Code wrote one (newer versions). */
			command?: string;
			plugin?: string;
	  })
	| (EventBase & {
			kind: "compact";
			trigger: string;
			preTokens?: number;
			postTokens?: number;
	  })
	| (EventBase & { kind: "turn-end"; durationMs?: number })
	| (EventBase & {
			/** A `<task-notification>`: a background task or agent ended (status and summary are Claude Code's own words). */
			kind: "task-notice";
			taskId?: string;
			toolUseId?: string;
			status: string;
			summary: string;
	  })
	| (EventBase & {
			kind: "queue";
			operation: "enqueue" | "dequeue" | "remove";
			text: string;
			reason?: string;
	  })
	| (EventBase & { kind: "notice"; tone: "info" | "warn"; text: string })
	| (EventBase & { kind: "todos"; items: TodoItem[] })
	| (EventBase & {
			kind: "usage";
			messageId: string;
			model: string;
			usage: UsageNumbers;
			stopReason: string | null;
	  })
	| (EventBase & {
			kind: "session-meta";
			title?: string;
			permissionMode?: string;
	  })
	| (EventBase & {
			kind: "cost";
			totalCostUSD?: number;
			linesAdded?: number;
			linesRemoved?: number;
	  });

export type EventKind = ViewEvent["kind"];

/** Why a line produced no events (counted by the tailer, never fatal). */
export type SkipReason =
	"empty" | "bad-json" | "unknown-type" | "internal" | "oversize";
