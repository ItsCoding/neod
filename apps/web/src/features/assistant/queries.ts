import { AssistantSettings } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import {
	type AssistantApi,
	type AssistantConfig,
	useAssistantApi,
} from "./api";
import {
	INITIAL_WATCH_STATE,
	listFailed,
	listRetrying,
	needsCount,
	resetForReconnect,
	seedChats,
	type WatchState,
	watchReducer,
} from "./watch";

// The queries of the page. Chats, cost, the slot and the approvals come from one shared watch (one subscription however many
// windows show the Assistant); the settings are one query, read by the banners and the composer alike (one settings store).

export const settingsKey = ["assistant", "settings"] as const;

/** The defaults of the settings, for the moment before the server answered. */
export const DEFAULT_SETTINGS: AssistantSettings = AssistantSettings.parse({});

export function useAssistantSettings(): AssistantSettings {
	const api = useAssistantApi();
	const query = useQuery({
		queryKey: settingsKey,
		queryFn: () => api.settings(),
	});
	return query.data ?? DEFAULT_SETTINGS;
}

export const configKey = ["assistant", "config"] as const;

/**
 * What the page assumes until `assistant.config` answers: the server's own limits (the step count of "continue", the file bounds)
 * and a key that is set, so the page does not flash a "no key" message before it knows.
 */
export const DEFAULT_CONFIG: AssistantConfig = {
	maxSteps: 150,
	continueSteps: 30,
	attachments: {
		perMessage: 5,
		imageBytes: 2 * 1024 * 1024,
		fileBytes: 10 * 1024 * 1024,
	},
	keySet: true,
};

/** The limits and the key state of the server (`assistant.config`), the one source for both. */
export function useAssistantConfig(): AssistantConfig {
	const api = useAssistantApi();
	const query = useQuery({
		queryKey: configKey,
		queryFn: () => api.config(),
	});
	return query.data ?? DEFAULT_CONFIG;
}

const isUnauthenticated = (error: unknown): boolean =>
	(error as { data?: { neoCode?: string } } | null)?.data?.neoCode ===
	"UNAUTHENTICATED";

const CHATS_CHANGED = "assistant:chats-changed";

/** Tells every open shared watch to read the chat list again (after a delete this tab made; the server sends no event for it). */
export function announceChatsChanged(): void {
	window.dispatchEvent(new Event(CHATS_CHANGED));
}

const keys = new WeakMap<AssistantApi, number>();
let nextKey = 0;
const keyOf = (api: AssistantApi) => {
	let id = keys.get(api);
	if (id === undefined) {
		id = ++nextKey;
		keys.set(api, id);
	}
	return `assistant-watch:${id}`;
};

/** The shared watch of the Assistant: the chat list, the slot owner, the month's cost and the approvals that wait. */
export function useAssistantWatch(): WatchState {
	const api = useAssistantApi();
	const queryClient = useQueryClient();
	return useSharedSubscription<WatchState>(
		keyOf(api),
		(set, refused) => {
			let alive = true;
			let started = false;
			const read = () => {
				set(listRetrying);
				api.chats
					.list()
					.then((chats) => alive && set((s) => seedChats(s, chats)))
					.catch(() => alive && set(listFailed));
				api
					.monthMicros()
					.then((monthMicros) => alive && set((s) => ({ ...s, monthMicros })))
					.catch(() => undefined);
			};
			read();
			// A chat deleted in another tab sends no event: read the list again when this tab is looked at. A delete made by
			// this tab (the settings pane's "Delete all chats") says so with `announceChatsChanged`.
			window.addEventListener("focus", read);
			window.addEventListener(CHATS_CHANGED, read);
			const stop = api.watch({
				onEvent: (event) => set((s) => watchReducer(s, event)),
				onError: (error) => {
					// A signed-out session ends the stream: the shell learns of it (like the Home attention card does) and shows the
					// sign-in. Any other error is the connection; the link starts the stream again and `onStarted` reads the list.
					if (isUnauthenticated(error)) {
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
					}
					if (neoCode(error) === "FORBIDDEN") refused();
				},
				// After a reconnect the server replays the slot, the machine and the open cards, but not the chats and
				// not what closed meanwhile: read the list again, and forget the cards and the machine so the replay
				// (which follows at once) rebuilds them. Else a card that closed while the stream was down stays and fails on Allow.
				// Every start resets, not only a restart inside one `start`: a stream reopened after the tab was hidden missed
				// what closed meanwhile too, and the state is kept across that pause. On the first start it changes nothing.
				onStarted: () => {
					set(resetForReconnect);
					if (started) read();
					started = true;
				},
			});
			return () => {
				alive = false;
				window.removeEventListener("focus", read);
				window.removeEventListener(CHATS_CHANGED, read);
				stop();
			};
		},
		INITIAL_WATCH_STATE,
	);
}

/** The count the Dock badge shows: chats that need the owner (approval waiting, run failed, run finished unseen). */
export function useAssistantNeeds(): number {
	return needsCount(useAssistantWatch().chats);
}
