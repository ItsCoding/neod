import type {
	LaneCloseReason,
	LaneMessage,
	ThreadItem,
	TodoItem,
} from "@neo/server";

// One agent's lane (a subagent or a teammate), folded from the server's lane messages by pure functions: a snapshot replaces the
// rows, patches change them, a closed lane keeps what it showed and says why. Nothing here parses a transcript.

export interface LaneState {
	agentId: string;
	/** The Claude session the lane belongs to; null before the first snapshot. */
	sessionId: string | null;
	items: ThreadItem[];
	todos: TodoItem[];
	/** Earlier steps are not shown. */
	cutBefore: boolean;
	closed: LaneCloseReason | null;
}

/** The most rows a lane keeps in memory (the server's own cap for a lane's model). */
export const LANE_MAX_ITEMS = 1_500;

export function emptyLane(agentId: string): LaneState {
	return {
		agentId,
		sessionId: null,
		items: [],
		todos: [],
		cutBefore: false,
		closed: null,
	};
}

export function reduceLane(state: LaneState, message: LaneMessage): LaneState {
	if (message.agentId !== state.agentId) return state;
	if (message.type === "lane-snapshot")
		return {
			agentId: state.agentId,
			sessionId: message.sessionId,
			items: message.items.filter((item) => item.lane === state.agentId),
			todos: message.todos,
			cutBefore: message.cutBefore,
			closed: null,
		};
	if (message.type === "lane-closed")
		return message.sessionId === state.sessionId || state.sessionId === null
			? { ...state, closed: message.reason }
			: state;
	if (message.sessionId !== state.sessionId) return state;
	let items = state.items.slice();
	let todos = state.todos;
	let cutBefore = state.cutBefore;
	const index = new Map(items.map((item, i) => [item.id, i]));
	for (const patch of message.patches) {
		if (patch.op === "append") {
			if (patch.lane !== state.agentId || index.has(patch.item.id)) continue;
			index.set(patch.item.id, items.length);
			items.push(patch.item);
		} else if (patch.op === "patch") {
			if (patch.lane !== state.agentId) continue;
			const at = index.get(patch.id);
			if (at === undefined) continue;
			items[at] = { ...items[at], ...patch.changes } as ThreadItem;
		} else if (patch.op === "summary") {
			const mine = patch.changes.todos?.[state.agentId];
			if (mine !== undefined) todos = mine;
		}
	}
	if (items.length > LANE_MAX_ITEMS) {
		items = items.slice(items.length - LANE_MAX_ITEMS);
		cutBefore = true;
	}
	return { ...state, items, todos, cutBefore };
}
