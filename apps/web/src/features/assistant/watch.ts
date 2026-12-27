import type {
	AssistantApproval,
	AssistantChat,
	AssistantWatchEvent,
	ChatState,
} from "@neo/shared";
import { isActiveState } from "./run-view";

// The watch state of the Assistant: what every tab of the owner sees, whatever chat it has open. The rail, the busy
// composer, the slot owner, the approvals that wait and the Dock badge all read it. One reducer, one status source (mock note 2).

/** One open approval card: the exact input the model gave, the machine a call acts on, neo's one-line summary and the risk class. */
export type PendingApproval = AssistantApproval;

export type SlotView = { owner: string | null; state: ChatState };

export type WatchState = {
	chats: Record<string, AssistantChat>;
	slot: SlotView;
	/** The cost of the month so far, in micro-dollars; null until the server said. */
	monthMicros: number | null;
	/**
	 * The approvals that wait, by chat id. An entry (even an empty one) is what the watch itself said, and then it is the whole truth
	 * for that chat; no entry means the watch said nothing yet, and a reload's `chats.get` may fill in (`openApprovals`).
	 */
	approvals: Record<string, PendingApproval[]>;
	/** The tokens of each chat's last request, as told while it ran. */
	context: Record<string, number>;
	/** The machine the chat's run drives (`null`: none, or the run ended). */
	machines: Record<string, string | null>;
	/** The chat list was read at least once. */
	ready: boolean;
	/** The last read of the chat list failed and none has worked since (the rail shows Try again while `ready` is false). */
	listError: boolean;
};

export const INITIAL_WATCH_STATE: WatchState = {
	chats: {},
	slot: { owner: null, state: "idle" },
	monthMicros: null,
	approvals: {},
	machines: {},
	context: {},
	ready: false,
	listError: false,
};

/** The slot owner a set of chats implies: the chat with an active run (there is at most one). */
function slotOf(chats: Record<string, AssistantChat>): SlotView {
	const owner = Object.values(chats).find((chat) => isActiveState(chat.state));
	return owner
		? { owner: owner.id, state: owner.state }
		: { owner: null, state: "idle" };
}

/** The chat list as the server read it. It replaces what the page knew; the slot follows the chats unless an event said more. */
export function seedChats(
	state: WatchState,
	chats: readonly AssistantChat[],
): WatchState {
	const map: Record<string, AssistantChat> = {};
	for (const chat of chats) map[chat.id] = chat;
	const approvals: Record<string, PendingApproval[]> = {};
	for (const [id, list] of Object.entries(state.approvals)) {
		if (map[id]?.state === "waiting") approvals[id] = list;
	}
	const machines: Record<string, string | null> = {};
	for (const [id, machine] of Object.entries(state.machines)) {
		if (map[id]) machines[id] = machine;
	}
	return {
		...state,
		chats: map,
		approvals,
		machines,
		slot: slotOf(map),
		ready: true,
		listError: false,
	};
}

/** Reading the chat list failed: the rail says so (with Try again) when it has no list to show yet. */
export function listFailed(state: WatchState): WatchState {
	return state.listError ? state : { ...state, listError: true };
}

/** A new read of the chat list starts after a failure: the rail shows its skeleton again. */
export function listRetrying(state: WatchState): WatchState {
	return state.listError ? { ...state, listError: false } : state;
}

/**
 * The stream started again after a drop. The server replays what is open now (the slot, the machine, one `approval` per open
 * card) but never what closed while the stream was down. So everything the watch knew about a chat's cards and machine is
 * forgotten here and rebuilt from the replay: an explicit "nothing" per known chat (the watch has spoken), not a missing
 * entry, which would bring back a stale `chats.get` list.
 */
export function resetForReconnect(state: WatchState): WatchState {
	const ids = new Set([
		...Object.keys(state.chats),
		...Object.keys(state.approvals),
		...Object.keys(state.machines),
	]);
	const approvals: Record<string, PendingApproval[]> = {};
	const machines: Record<string, string | null> = {};
	for (const id of ids) {
		approvals[id] = [];
		machines[id] = null;
	}
	return { ...state, approvals, machines };
}

export function watchReducer(
	state: WatchState,
	event: AssistantWatchEvent,
): WatchState {
	switch (event.type) {
		case "slot":
			return { ...state, slot: { owner: event.owner, state: event.state } };
		case "chat": {
			const chats = { ...state.chats, [event.chat.id]: event.chat };
			const waiting = event.chat.state === "waiting";
			const approvals =
				waiting || !state.approvals[event.chat.id]
					? state.approvals
					: omit(state.approvals, event.chat.id);
			// A chat event is also news about the slot: its owner ended, or a chat started.
			let slot = state.slot;
			if (isActiveState(event.chat.state)) {
				slot = { owner: event.chat.id, state: event.chat.state };
			} else if (slot.owner === event.chat.id) {
				slot = { owner: null, state: "idle" };
			}
			return { ...state, chats, approvals, slot };
		}
		case "chat-removed": {
			if (!(event.chatId in state.chats) && !state.approvals[event.chatId]) {
				return state;
			}
			return {
				...state,
				chats: omit(state.chats, event.chatId),
				approvals: omit(state.approvals, event.chatId),
				machines: omit(state.machines, event.chatId),
				slot:
					state.slot.owner === event.chatId
						? { owner: null, state: "idle" }
						: state.slot,
			};
		}
		case "cost": {
			const chat = state.chats[event.chatId];
			return {
				...state,
				...(event.contextTokens !== undefined && {
					context: {
						...state.context,
						[event.chatId]: event.contextTokens,
					},
				}),
				monthMicros: event.monthMicros,
				chats: chat
					? {
							...state.chats,
							[event.chatId]: { ...chat, costMicros: event.costMicros },
						}
					: state.chats,
			};
		}
		case "approval": {
			const { type: _type, ...approval } = event;
			const list = state.approvals[event.chatId] ?? [];
			return {
				...state,
				approvals: {
					...state.approvals,
					[event.chatId]: [
						...list.filter((a) => a.approvalId !== event.approvalId),
						approval,
					],
				},
			};
		}
		case "approval-closed": {
			// Answered here or in another tab, or ended by Stop or the end of the run. An entry stays (empty): the watch has spoken.
			const list = state.approvals[event.chatId] ?? [];
			return {
				...state,
				approvals: {
					...state.approvals,
					[event.chatId]: list.filter((a) => a.approvalId !== event.approvalId),
				},
			};
		}
		case "machine":
			return {
				...state,
				machines: { ...state.machines, [event.chatId]: event.machine },
			};
	}
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
	const { [key]: _gone, ...rest } = record;
	return rest;
}

/**
 * The cards that wait in a chat. The watch is the truth once it has said anything about the chat; before that (a reload that read
 * `chats.get` first) the stored list counts, but only while the chat is waiting, so an old answer never brings a card back.
 */
export function openApprovals(input: {
	watch: WatchState;
	chatId: string | null;
	stored: readonly PendingApproval[] | undefined;
	state: ChatState;
}): readonly PendingApproval[] {
	const { watch, chatId, stored, state } = input;
	if (chatId === null) return [];
	const said = watch.approvals[chatId];
	if (said) return said;
	return state === "waiting" ? (stored ?? []) : [];
}

/** The machine the chat's run drives now: the watch's word (also `null`, the run ended), else what `chats.get` said. */
export function drivenMachine(input: {
	watch: WatchState;
	chatId: string | null;
	stored: string | null | undefined;
}): string | null {
	const { watch, chatId, stored } = input;
	if (chatId === null) return null;
	if (chatId in watch.machines) return watch.machines[chatId] ?? null;
	return stored ?? null;
}

/** Chats the owner is needed in: an approval waits, a run failed, or a run finished unseen (spec 2.6). The Dock badge shows this count. */
export const needsCount = (
	chats: Record<string, AssistantChat> | readonly AssistantChat[],
): number => Object.values(chats).filter((chat) => chat.needsYou).length;
