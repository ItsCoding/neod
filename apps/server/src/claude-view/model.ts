import type { AgentColor } from "@neo/shared";
import type { AgentMeta } from "./crew.js";
import type { PermissionView, ToolResultView } from "./project.js";
import type { Lane, TodoItem, UsageNumbers, ViewEvent } from "./types.js";

// The thread a chat UI draws, folded from ViewEvents. `apply` returns the PATCHES a live client needs (append an item, patch an
// item by its stable id, change the session summary), so the server streams patches and the client keeps no parser of its own.
// Items are drawn per lane: "main" is the conversation, every subagent (sidechain) has its own lane, linked to the tool call that
// started it, so the UI can show it as a collapsible card under that call.

export type ToolStatus = "running" | "done" | "error";

export type ToolCallItem = Extract<ViewEvent, { kind: "tool-call" }> & {
	status: ToolStatus;
	result?: {
		at: string;
		text: string;
		isError: boolean;
		truncated: boolean;
		images: number;
		view?: ToolResultView;
		permission?: PermissionView;
		persisted?: string;
		oversize?: { bytes: number };
		/** The byte offset of the line of the result (its `src`). */
		src?: number;
	};
	/** The subagent this call started (Agent / Task tool): its lane id. */
	agentId?: string;
	/** The result is here but the call is outside the window: a placeholder with that id, no name and no input. */
	orphan?: true;
};

export type ThreadItem =
	| Extract<
			ViewEvent,
			{
				kind:
					| "user-message"
					| "assistant-text"
					| "assistant-thinking"
					| "local-command"
					| "local-command-output"
					| "compact"
					| "notice"
					| "task-notice";
			}
	  >
	| ToolCallItem;

export interface AgentInfo {
	agentId: string;
	/** The id of the tool call (in the parent lane) that started it. */
	toolCallId?: string;
	agentType?: string;
	description?: string;
	model?: string;
	finished?: boolean;
	lastAt?: string;
	/** From the agent's meta file (a tmux teammate has none: its name and colour come from the team config). */
	name?: string;
	teamName?: string;
	color?: AgentColor;
	parentAgentId?: string;
	spawnDepth?: number;
	isFork?: boolean;
}

export interface SessionSummary {
	title?: string;
	permissionMode?: string;
	/** Inferred from the transcript only. The pane / registry say more (a dialog open); see pane.ts and locate.ts. */
	turn: "working" | "idle" | "unknown";
	/** Messages typed while Claude works, not yet delivered (queue-operation enqueue without dequeue/remove). */
	queued: string[];
	todos: Record<Lane, TodoItem[]>;
	/** Token totals over distinct API messages (a message is split over several records with the same usage: counted once). */
	usage: UsageNumbers & { messages: number };
	/** Prompt size of the latest API message of the main lane: input + cache read + cache creation (what /context measures). */
	contextTokens: number;
	model?: string;
	costUSD?: number;
	linesAdded?: number;
	linesRemoved?: number;
	agents: Record<string, AgentInfo>;
}

export type Patch =
	| { op: "append"; lane: Lane; item: ThreadItem }
	| { op: "patch"; lane: Lane; id: string; changes: Partial<ToolCallItem> }
	| { op: "summary"; changes: Partial<SessionSummary> }
	| { op: "reset" };

const emptySummary = (): SessionSummary => ({
	turn: "unknown",
	queued: [],
	todos: {},
	usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
	contextTokens: 0,
	agents: {},
});

export interface ModelLimits {
	maxItems: number;
	maxChars: number;
}

/** What a follower keeps in memory per session; older lines are evicted first and stay in the file. */
export const MODEL_LIMITS: ModelLimits = {
	maxItems: 2_000,
	maxChars: 8_000_000,
};

/** The items one transcript line produced; they are evicted together. */
interface LineGroup {
	offset: number | null;
	ids: string[];
	chars: number;
}

export interface Page {
	items: ThreadItem[];
	/** Older items of the lane remain in memory. */
	more: boolean;
	/** Items skipped because one of them alone exceeds the byte budget. */
	omitted: number;
}

/** What the session summary keeps (it is part of every snapshot): queued messages and todos are cut to these. */
export const QUEUED_MAX = 20;
export const QUEUED_CHARS = 1_000;
export const TODOS_MAX = 100;
export const TODO_CHARS = 500;
/**
 * The characters the todo texts may hold in total, over all lanes: the per-field cuts alone allow 100 x 1,000 per lane,
 * and CJK text is 3 bytes a character, so two lanes could pass the 512 KiB message limit. A lane that no longer fits keeps the
 * items before the budget runs out.
 */
export const TODOS_TOTAL_CHARS = 60_000;

/** Characters of an item's JSON: what the eviction limits count. */
const charsOf = (value: unknown): number => JSON.stringify(value).length;

/** Bytes of a value's JSON as UTF-8: what every message and page budget counts (CJK is 3 bytes a character). */
export const sizeOf = (value: unknown): number =>
	Buffer.byteLength(JSON.stringify(value), "utf8");

export class SessionModel {
	#lanes = new Map<Lane, ThreadItem[]>();
	#byId = new Map<
		string,
		{ lane: Lane; item: ThreadItem; group: LineGroup | null }
	>();
	#usageSeen = new Map<string, UsageNumbers>();
	#groups: LineGroup[] = [];
	#limits: ModelLimits;
	#chars = 0;
	#evicted = 0;
	#offset: number | undefined;
	#group: LineGroup | null = null;
	summary: SessionSummary = emptySummary();

	/** No argument: unlimited (history pages parse into a model of their own). */
	constructor(limits: Partial<ModelLimits> = {}) {
		this.#limits = {
			maxItems: limits.maxItems ?? Number.POSITIVE_INFINITY,
			maxChars: limits.maxChars ?? Number.POSITIVE_INFINITY,
		};
	}

	/** Items evicted so far (they are still in the file). */
	get evicted(): number {
		return this.#evicted;
	}

	/** The byte offset of the line of the oldest item of the lane in memory, or null (nothing, or no offsets given). */
	oldestOffset(lane: Lane): number | null {
		const first = this.#lanes.get(lane)?.[0];
		if (!first) return null;
		return this.#byId.get(first.id)?.group?.offset ?? null;
	}

	/** The byte offset of the oldest line that still has items in memory (everything before it was evicted or never read). */
	get keptFrom(): number | null {
		return this.#groups[0]?.offset ?? null;
	}

	offsetOf(id: string): number | undefined {
		return this.#byId.get(id)?.group?.offset ?? undefined;
	}

	lane(lane: Lane): readonly ThreadItem[] {
		return this.#lanes.get(lane) ?? [];
	}

	get lanes(): Lane[] {
		return [...this.#lanes.keys()];
	}

	reset(): Patch[] {
		this.#lanes.clear();
		this.#byId.clear();
		this.#usageSeen.clear();
		this.#groups = [];
		this.#group = null;
		this.#chars = 0;
		this.#evicted = 0;
		this.summary = emptySummary();
		return [{ op: "reset" }];
	}

	#append(lane: Lane, item: ThreadItem, out: Patch[]): void {
		// a record seen twice (a replayed window, a file read again after a rewrite) must not double up
		if (this.#byId.has(item.id)) return;
		const list = this.#lanes.get(lane) ?? [];
		if (this.#offset !== undefined) item.src = this.#offset;
		list.push(item);
		this.#lanes.set(lane, list);
		const size = charsOf(item);
		const group = this.#groupFor();
		group.ids.push(item.id);
		group.chars += size;
		this.#chars += size;
		this.#byId.set(item.id, { lane, item, group });
		out.push({ op: "append", lane, item });
	}

	/** The group of the line being applied: one per `offset`, or one per `apply` call when no offset is given. */
	#groupFor(): LineGroup {
		if (this.#group) return this.#group;
		const last = this.#groups.at(-1);
		if (this.#offset !== undefined && last && last.offset === this.#offset) {
			this.#group = last;
			return last;
		}
		this.#group = { offset: this.#offset ?? null, ids: [], chars: 0 };
		this.#groups.push(this.#group);
		return this.#group;
	}

	/** Oldest line first, all its items together; the newest line always stays. */
	#evict(): void {
		while (
			this.#groups.length > 1 &&
			(this.#byId.size > this.#limits.maxItems ||
				this.#chars > this.#limits.maxChars)
		) {
			const group = this.#groups.shift() as LineGroup;
			for (const id of group.ids) {
				const entry = this.#byId.get(id);
				if (!entry) continue;
				const list = this.#lanes.get(entry.lane);
				const index = list?.indexOf(entry.item) ?? -1;
				if (list && index >= 0) list.splice(index, 1);
				this.#byId.delete(id);
				this.#evicted += 1;
			}
			this.#chars -= group.chars;
		}
	}

	#summary(changes: Partial<SessionSummary>, out: Patch[]): void {
		this.summary = { ...this.summary, ...changes };
		out.push({ op: "summary", changes });
	}

	#agent(agentId: string, changes: Partial<AgentInfo>, out: Patch[]): void {
		const previous = this.summary.agents[agentId] ?? { agentId };
		const next = { ...previous, ...changes };
		this.#summary({ agents: { ...this.summary.agents, [agentId]: next } }, out);
	}

	/**
	 * A subagent file's `.meta.json` (agentType, description, toolUseId, model, finished, depth, parent) joins the lane to its tool
	 * call early. Nothing changed (neither the agent's info nor the call's `agentId`): no patch, so a scan every few seconds that
	 * finds the same files sends nothing.
	 */
	linkSubagent(agentId: string, meta: AgentMeta): Patch[] {
		const out: Patch[] = [];
		const wanted: Partial<AgentInfo> = {};
		if (meta.toolUseId !== undefined) wanted.toolCallId = meta.toolUseId;
		for (const key of [
			"agentType",
			"description",
			"model",
			"finished",
			"name",
			"teamName",
			"color",
			"parentAgentId",
			"spawnDepth",
			"isFork",
		] as const) {
			if (meta[key] !== undefined) Object.assign(wanted, { [key]: meta[key] });
		}
		const previous = this.summary.agents[agentId];
		const changes: Partial<AgentInfo> = {};
		for (const [key, value] of Object.entries(wanted))
			if ((previous as Record<string, unknown> | undefined)?.[key] !== value)
				Object.assign(changes, { [key]: value });
		if (previous === undefined || Object.keys(changes).length > 0)
			this.#agent(agentId, changes, out);
		if (meta.toolUseId) {
			const call = this.#byId.get(meta.toolUseId)?.item;
			if (call?.kind === "tool-call" && call.agentId !== agentId)
				this.#patchCall(meta.toolUseId, { agentId }, out);
		}
		return out;
	}

	#patchCall(
		toolCallId: string,
		changes: Partial<ToolCallItem>,
		out: Patch[],
	): boolean {
		const entry = this.#byId.get(toolCallId);
		if (entry?.item.kind !== "tool-call") return false;
		Object.assign(entry.item, changes);
		const added = charsOf(changes);
		if (entry.group) entry.group.chars += added;
		this.#chars += added;
		out.push({ op: "patch", lane: entry.lane, id: toolCallId, changes });
		return true;
	}

	/** `offset`: the byte offset of the transcript line the event came from (items of one line are evicted together). */
	apply(event: ViewEvent, offset?: number): Patch[] {
		this.#offset = offset;
		this.#group = null;
		const out = this.#fold(event);
		this.#evict();
		return out;
	}

	#fold(event: ViewEvent): Patch[] {
		const out: Patch[] = [];
		switch (event.kind) {
			case "user-message": {
				this.#append(event.lane, event, out);
				if (
					event.lane === "main" &&
					(event.origin === "human" ||
						event.origin === "queued" ||
						event.origin === "sdk")
				)
					this.#summary({ turn: "working" }, out);
				break;
			}
			case "task-notice":
			case "assistant-text":
			case "assistant-thinking":
			case "local-command":
			case "local-command-output":
			case "compact":
			case "notice":
				this.#append(event.lane, event, out);
				break;
			case "tool-call": {
				const item: ToolCallItem = { ...event, status: "running" };
				const known = this.summary.agents;
				const started = Object.values(known).find(
					(a) => a.toolCallId === event.id,
				);
				if (started) item.agentId = started.agentId;
				this.#append(event.lane, item, out);
				break;
			}
			case "tool-result": {
				const result = {
					at: event.at,
					text: event.text,
					isError: event.isError,
					truncated: event.truncated,
					images: event.images,
					...(event.view ? { view: event.view } : {}),
					...(event.permission ? { permission: event.permission } : {}),
					...(event.persisted ? { persisted: event.persisted } : {}),
					...(event.oversize ? { oversize: event.oversize } : {}),
					...(this.#offset !== undefined ? { src: this.#offset } : {}),
				};
				const changes: Partial<ToolCallItem> = {
					status: event.isError ? "error" : "done",
					result,
				};
				if (event.agentId) changes.agentId = event.agentId;
				const found = this.#patchCall(event.toolCallId, changes, out);
				if (event.agentId)
					this.#agent(event.agentId, { toolCallId: event.toolCallId }, out);
				if (!found) {
					// A result whose call is not in this view (the window started after it, or the call was evicted): keep it as a
					// placeholder call with the call's id, so a page of older history can complete it in place.
					const orphan: ToolCallItem = {
						id: event.toolCallId,
						at: event.at,
						lane: event.lane,
						kind: "tool-call",
						messageId: "",
						name: "",
						input: null,
						status: event.isError ? "error" : "done",
						result,
						orphan: true,
						...(event.agentId ? { agentId: event.agentId } : {}),
					};
					this.#append(event.lane, orphan, out);
				}
				break;
			}
			case "turn-end":
				if (event.lane === "main") this.#summary({ turn: "idle" }, out);
				break;
			case "queue": {
				// The summary rides in every snapshot and has no page to spill into: its parts are bounded.
				const text = event.text.slice(0, QUEUED_CHARS);
				const queued = [...this.summary.queued];
				if (event.operation === "enqueue") queued.push(text);
				else {
					const index = queued.indexOf(text);
					if (index >= 0) queued.splice(index, 1);
				}
				this.#summary({ queued: queued.slice(-QUEUED_MAX) }, out);
				break;
			}
			case "todos": {
				// what the other lanes hold already comes off the total
				let room = TODOS_TOTAL_CHARS;
				for (const [lane, items] of Object.entries(this.summary.todos))
					if (lane !== event.lane)
						for (const todo of items)
							room -= todo.content.length + (todo.activeForm?.length ?? 0);
				const kept: typeof event.items = [];
				for (const todo of event.items.slice(0, TODOS_MAX)) {
					const content = todo.content.slice(0, TODO_CHARS);
					const activeForm = todo.activeForm?.slice(0, TODO_CHARS);
					room -= content.length + (activeForm?.length ?? 0);
					if (room < 0) break;
					kept.push({
						...todo,
						content,
						...(activeForm !== undefined ? { activeForm } : {}),
					});
				}
				this.#summary(
					{ todos: { ...this.summary.todos, [event.lane]: kept } },
					out,
				);
				break;
			}
			case "usage": {
				if (!this.#usageSeen.has(event.messageId)) {
					this.#usageSeen.set(event.messageId, event.usage);
					const u = this.summary.usage;
					this.#summary(
						{
							usage: {
								input: u.input + event.usage.input,
								output: u.output + event.usage.output,
								cacheRead: u.cacheRead + event.usage.cacheRead,
								cacheCreation: u.cacheCreation + event.usage.cacheCreation,
								messages: u.messages + 1,
							},
						},
						out,
					);
				}
				if (event.lane === "main") {
					const context =
						event.usage.input +
						event.usage.cacheRead +
						event.usage.cacheCreation;
					const changes: Partial<SessionSummary> = { contextTokens: context };
					if (event.model) changes.model = event.model;
					// the last record of a message carries its stop_reason: end_turn ends the turn, tool_use keeps it going
					if (
						event.stopReason === "end_turn" ||
						event.stopReason === "stop_sequence" ||
						event.stopReason === "max_tokens"
					)
						changes.turn = "idle";
					else if (event.stopReason === "tool_use") changes.turn = "working";
					this.#summary(changes, out);
				}
				break;
			}
			case "session-meta": {
				const changes: Partial<SessionSummary> = {};
				if (event.title !== undefined) changes.title = event.title;
				if (event.permissionMode !== undefined)
					changes.permissionMode = event.permissionMode;
				this.#summary(changes, out);
				break;
			}
			case "cost": {
				const changes: Partial<SessionSummary> = {};
				if (event.totalCostUSD !== undefined)
					changes.costUSD = event.totalCostUSD;
				if (event.linesAdded !== undefined)
					changes.linesAdded = event.linesAdded;
				if (event.linesRemoved !== undefined)
					changes.linesRemoved = event.linesRemoved;
				this.#summary(changes, out);
				break;
			}
		}
		return out;
	}

	applyAll(events: Iterable<ViewEvent>, offset?: number): Patch[] {
		const out: Patch[] = [];
		for (const event of events) out.push(...this.apply(event, offset));
		return out;
	}

	/** Puts an item parsed elsewhere into its lane as if the line at `offset` had made it (a history page joins the older part of one line). */
	adopt(item: ThreadItem, offset: number): void {
		this.#offset = offset;
		this.#group = null;
		this.#append(item.lane, item, []);
	}

	/** The newest items of a lane that fit both budgets, in file order. */
	newest(lane: Lane, maxItems: number, maxBytes: number): Page {
		const list = this.#lanes.get(lane) ?? [];
		return this.#page(list, list.length, maxItems, maxBytes);
	}

	/** The items right before `id` (same budgets), or null when `id` is not in memory. */
	before(
		lane: Lane,
		id: string,
		maxItems: number,
		maxBytes: number,
	): Page | null {
		const list = this.#lanes.get(lane) ?? [];
		const index = list.findIndex((item) => item.id === id);
		if (index < 0) return null;
		return this.#page(list, index, maxItems, maxBytes);
	}

	#page(
		list: readonly ThreadItem[],
		end: number,
		maxItems: number,
		maxBytes: number,
	): Page {
		const picked: ThreadItem[] = [];
		let bytes = 0;
		let omitted = 0;
		let index = end - 1;
		for (; index >= 0 && picked.length < maxItems; index--) {
			const item = list[index] as ThreadItem;
			const size = sizeOf(item);
			if (size > maxBytes) {
				omitted += 1;
				continue;
			}
			if (bytes + size > maxBytes) break;
			bytes += size;
			picked.push(item);
		}
		return { items: picked.reverse(), more: index >= 0, omitted };
	}
}
