import type {
	CrewState,
	HistoryPage,
	LiveStatus,
	Patch,
	SendView,
	SessionSummary,
	ThreadItem,
	ToolCallItem,
	ViewMessage,
} from "@neo/server";

// The chat view's state, folded from the server's messages by pure functions: a snapshot replaces the thread, patches change
// it, an older page is merged in front. Nothing here parses a transcript: the server already did.

export interface ViewState {
	/** The Claude session id of the thread; null while the pane runs none. */
	sessionId: string | null;
	status: LiveStatus | null;
	summary: SessionSummary | null;
	/** The main lane, in file order. */
	items: ThreadItem[];
	olderCursor: string | null;
	/** Transcript lines the server could not read. */
	skipped: number;
	/** The thread before a /clear or /resume: shown above a divider. */
	previous: { sessionId: string; items: ThreadItem[] } | null;
	/** What the owner sent into this session from the chat view, oldest first (the server's list, replaced by each message). */
	sends: SendView[];
	/** The sends of a session the thread is not on yet: the message can come just before that session's snapshot. */
	strays: { sessionId: string; sends: SendView[] } | null;
	/** The team, the task list and what needs the owner (the server's, replaced by each crew message); null before a snapshot. */
	crew: CrewState | null;
}

export const EMPTY_VIEW: ViewState = {
	sessionId: null,
	status: null,
	summary: null,
	items: [],
	olderCursor: null,
	skipped: 0,
	previous: null,
	sends: [],
	strays: null,
	crew: null,
};

export const PREVIOUS_MAX_ITEMS = 200;
/** The most rows the thread holds: a day-long session would otherwise grow the page without end. The oldest are dropped first. */
export const THREAD_MAX_ITEMS = 3_000;
/** The waits before the view subscribes again after a failed subscription; the last one repeats. */
export const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** How many pages of known rows one press of "Load older messages" reads through to find a new one. */
export const EMPTY_PAGES_MAX = 5;

/** Whether the thread holds as many rows as it may: an older page then has no room. */
export function atCap(state: Pick<ViewState, "items">): boolean {
	return state.items.length >= THREAD_MAX_ITEMS;
}

/** Keeps the newest `THREAD_MAX_ITEMS`; the cursor then points at the oldest row kept, so the dropped ones page back in. */
function bounded(
	items: ThreadItem[],
	olderCursor: string | null,
): { items: ThreadItem[]; olderCursor: string | null } {
	if (items.length <= THREAD_MAX_ITEMS) return { items, olderCursor };
	const kept = items.slice(items.length - THREAD_MAX_ITEMS);
	const oldest = kept[0];
	return { items: kept, olderCursor: oldest ? `m:${oldest.id}` : olderCursor };
}

const mainOnly = (items: ThreadItem[]): ThreadItem[] =>
	items.every((item) => item.lane === "main")
		? items
		: items.filter((item) => item.lane === "main");

/** Applies the patches of one message to a copy of `items` (and the summary). Other lanes are never shown. */
function applyPatches(
	state: ViewState,
	patches: Patch[],
): Pick<ViewState, "items" | "summary" | "olderCursor"> {
	let items = state.items.slice();
	let summary = state.summary;
	let olderCursor = state.olderCursor;
	const index = new Map<string, number>();
	items.forEach((item, i) => {
		index.set(item.id, i);
	});
	for (const patch of patches) {
		if (patch.op === "append") {
			if (patch.lane !== "main" || index.has(patch.item.id)) continue;
			index.set(patch.item.id, items.length);
			items.push(patch.item);
		} else if (patch.op === "patch") {
			if (patch.lane !== "main") continue;
			const at = index.get(patch.id);
			if (at === undefined) continue;
			items[at] = { ...items[at], ...patch.changes } as ThreadItem;
		} else if (patch.op === "summary") {
			summary = { ...(summary ?? ({} as SessionSummary)), ...patch.changes };
		} else {
			items = [];
			index.clear();
			summary = null;
			olderCursor = null;
		}
	}
	return { summary, ...bounded(items, olderCursor) };
}

export function reduceView(state: ViewState, message: ViewMessage): ViewState {
	if (message.type === "status")
		return {
			...state,
			status: message.status,
			...(message.skipped !== undefined ? { skipped: message.skipped } : {}),
		};
	if (message.type === "patches") {
		if (message.sessionId !== state.sessionId) return state;
		const next = { ...state, ...applyPatches(state, message.patches) };
		return message.patches.some((p) => p.op === "reset")
			? { ...next, crew: null }
			: next;
	}
	if (message.type === "sends") {
		if (message.sessionId === state.sessionId)
			return { ...state, sends: message.sends, strays: null };
		return {
			...state,
			strays: { sessionId: message.sessionId, sends: message.sends },
		};
	}
	if (message.type === "crew")
		return message.sessionId === state.sessionId
			? { ...state, crew: message.crew }
			: state;
	// a snapshot: the same session replaces its thread; another session pushes the old one up as "previous"
	const sameSession = message.sessionId === state.sessionId;
	const previous =
		!sameSession && state.sessionId !== null && state.items.length > 0
			? {
					sessionId: state.sessionId,
					items: state.items.slice(-PREVIOUS_MAX_ITEMS),
				}
			: state.previous;
	// The same session again (the chat was hidden and is shown again): when the snapshot starts at a row already held, the older
	// pages the owner loaded stay in front of it, and their cursor goes on being the way further back.
	const incoming = mainOnly(message.items);
	const held = incoming[0]
		? state.items.findIndex((item) => item.id === incoming[0]?.id)
		: -1;
	const keep = sameSession && held > 0;
	const thread = bounded(
		keep ? [...state.items.slice(0, held), ...incoming] : incoming,
		keep ? state.olderCursor : message.olderCursor,
	);
	return {
		sessionId: message.sessionId,
		status: message.status,
		summary: message.summary,
		items: thread.items,
		olderCursor: thread.olderCursor,
		skipped: message.skipped,
		crew: message.crew ?? null,
		previous,
		// the sends belong to their session: another one's snapshot forgets them, unless its own sends came first
		sends:
			state.strays?.sessionId === message.sessionId
				? state.strays.sends
				: sameSession
					? state.sends
					: [],
		strays: null,
	};
}

/** An older page goes in front. A call that is an orphan here (its result came first) is completed by the page's call. */
export function mergeOlder(state: ViewState, page: HistoryPage): ViewState {
	if (page.sessionId !== state.sessionId) return state;
	const known = new Map(state.items.map((item) => [item.id, item]));
	const adopted = new Set<string>();
	const older: ThreadItem[] = [];
	for (const item of page.items) {
		if (item.lane !== "main") continue;
		const have = known.get(item.id);
		if (!have) {
			older.push(item);
			continue;
		}
		if (item.kind === "tool-call" && have.kind === "tool-call" && have.orphan) {
			const { orphan: _orphan, ...rest } = item as ToolCallItem;
			older.push({
				...rest,
				status: have.status,
				...(have.result ? { result: have.result } : {}),
				...(have.agentId ? { agentId: have.agentId } : {}),
			});
			adopted.add(item.id);
		}
	}
	const rest = state.items.filter((item) => !adopted.has(item.id));
	// the thread never grows past its cap: the page keeps its newest rows and the cursor points at the oldest of them
	const room = THREAD_MAX_ITEMS - rest.length;
	if (room <= 0) return state;
	const fits = older.length <= room;
	const kept = fits ? older : older.slice(older.length - room);
	const oldest = kept[0];
	return {
		...state,
		items: [...kept, ...rest],
		olderCursor: fits || !oldest ? page.cursor : `m:${oldest.id}`,
	};
}
