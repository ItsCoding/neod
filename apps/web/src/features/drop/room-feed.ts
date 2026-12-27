import type { RoomDirect, RoomEvent, RoomItem, RoomMember } from "@neo/shared";
import { useEffect, useReducer, useRef } from "react";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { trpcClient } from "@/lib/trpc";

/** What the owner's room view shows: the feed (items and "sent directly" entries), who is here, and where the connection is. */
export interface RoomState {
	/** `connecting` until the snapshot comes; `closed` when the room ended; `lost` while the connection is down and tried again. */
	status: "connecting" | "live" | "lost" | "closed";
	items: RoomItem[];
	directs: RoomDirect[];
	members: RoomMember[];
	error?: string;
}

export const INITIAL_ROOM: RoomState = {
	status: "connecting",
	items: [],
	directs: [],
	members: [],
};

const replaceOrAdd = <T extends { id: string }>(list: T[], entry: T): T[] =>
	list.some((e) => e.id === entry.id)
		? list.map((e) => (e.id === entry.id ? entry : e))
		: [...list, entry];

/** The state a room event leads to. A snapshot replaces everything (it is also what a reconnect starts with). */
export function roomReducer(state: RoomState, event: RoomEvent): RoomState {
	switch (event.type) {
		case "snapshot":
			return {
				status: "live",
				items: event.items,
				directs: event.directs,
				members: event.members,
			};
		case "item":
			return { ...state, items: replaceOrAdd(state.items, event.item) };
		case "removed":
			return {
				...state,
				items: state.items.filter((i) => i.id !== event.id),
			};
		case "presence":
			return { ...state, members: event.members };
		case "direct":
			return { ...state, directs: replaceOrAdd(state.directs, event.direct) };
		case "closed":
			return { ...state, status: "closed" };
		case "signal":
		case "directOff":
		case "directOn":
			// for the direct-mode code, not for the feed (which the room's own list tells that direct mode is off)
			return state;
	}
}

type Action =
	| { type: "event"; event: RoomEvent }
	| { type: "lost"; error: string }
	| { type: "connecting" };

function reduce(state: RoomState, action: Action): RoomState {
	if (action.type === "event") return roomReducer(state, action.event);
	if (state.status === "closed") return state;
	if (action.type === "lost") {
		return { ...state, status: "lost", error: action.error };
	}
	return { ...state, status: "connecting", error: undefined };
}

/** How long a lost connection waits before it tries again. */
const RETRY_MS = 3000;

/**
 * Follows one room through `drop.rooms.watch`: the owner is present in the room while this runs. `onSignal` hears the signalling
 * messages of direct mode (a member's offer, answer or ICE candidate). A connection that drops is made again; a room that
 * closed is not.
 */
export function useRoomFeed(
	roomId: string,
	onSignal?: (from: string, data: string) => void,
): RoomState {
	const [state, dispatch] = useReducer(reduce, INITIAL_ROOM);
	const signal = useRef(onSignal);
	signal.current = onSignal;
	const [allowed, refused] = useRetryWhenAllowed();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let subscription: { unsubscribe: () => void } | undefined;
		const connect = () => {
			if (stopped) return;
			dispatch({ type: "connecting" });
			subscription = trpcClient.drop.rooms.watch.subscribe(
				{ id: roomId },
				{
					onData: (event) => {
						if (event.type === "signal") {
							signal.current?.(event.from, event.data);
							return;
						}
						dispatch({ type: "event", event });
					},
					onError: (error) => {
						if (stopped) return;
						// A room that is closed or gone (watched from a second window, or after a restart) has nothing to reconnect to.
						const code = (error as { data?: { code?: string } }).data?.code;
						if (code === "NOT_FOUND") {
							dispatch({ type: "event", event: { type: "closed" } });
							return;
						}
						dispatch({
							type: "lost",
							error: error instanceof Error ? error.message : "Lost the room",
						});
						// Refused by the access policy: asked again only once this network may do more.
						if (code === "FORBIDDEN") {
							refused();
							return;
						}
						timer = setTimeout(connect, RETRY_MS);
					},
					onComplete: () => {
						// The room closed (the stream ends after `closed`): nothing to reconnect to.
					},
				},
			);
		};
		connect();
		return () => {
			stopped = true;
			if (timer) clearTimeout(timer);
			subscription?.unsubscribe();
		};
	}, [roomId, allowed, refused]);

	return state;
}
