import type { AssistantChat, ChatState } from "@neo/shared";
import { isActiveState } from "./run-view";
import { WAIT_WORDS } from "./slot";

// The chat rail's lists and words, from the chats the watch holds (one status source: the rail, the header and the
// composer all read the same chat state).

const DAY = 24 * 60 * 60 * 1000;

export type RailGroups = {
	today: AssistantChat[];
	earlier: AssistantChat[];
};

/** The chats matching `query` (title, case-insensitive), newest first, split into today and earlier. */
export function railGroups(
	chats: readonly AssistantChat[],
	query: string,
	now: number,
): RailGroups {
	const q = query.trim().toLowerCase();
	const rows = chats
		.filter((chat) => !q || chat.title.toLowerCase().includes(q))
		.sort((a, b) => b.updatedAt - a.updatedAt);
	return {
		today: rows.filter((chat) => now - chat.updatedAt < DAY),
		earlier: rows.filter((chat) => now - chat.updatedAt >= DAY),
	};
}

export type DotKind = "idle" | "run" | "need" | "done" | "bad";

/** The dot of a row. A chat that needs the owner is amber whatever its state; a live run is blue. */
export function dotKind(
	chat: Pick<AssistantChat, "state" | "needsYou">,
): DotKind {
	if (chat.state === "waiting" || (chat.needsYou && chat.state !== "failed"))
		return "need";
	if (chat.state === "failed" || chat.state === "interrupted") return "bad";
	if (isActiveState(chat.state)) return "run";
	if (chat.state === "done") return "done";
	return "idle";
}

const WORDS: Partial<Record<ChatState, string>> = {
	running: "Working",
	paused: "Paused",
	stopping: "Stopping",
	waiting: "Needs you",
	failed: "Failed",
	interrupted: "Interrupted",
};

/** The second line of a row: what the chat needs or is doing, else when it last moved. */
export function railStatus(
	chat: Pick<AssistantChat, "state" | "needsYou" | "updatedAt">,
	now: number,
): { text: string; attention: boolean } {
	const word = WORDS[chat.state];
	if (word) {
		return {
			text: word,
			attention: chat.state === "waiting" || chat.state === "failed",
		};
	}
	if (chat.needsYou) return { text: "Needs you", attention: true };
	return { text: whenText(chat.updatedAt, now), attention: false };
}

export function whenText(updatedAt: number, now: number): string {
	const minutes = Math.floor(Math.max(0, now - updatedAt) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h`;
	const days = Math.floor(hours / 24);
	return days === 1 ? "yesterday" : `${days} d`;
}

/** The word of the header's second line: the run's state in the owner's words. */
export function stateWord(state: ChatState): string {
	if (state === "waiting") return WAIT_WORDS.header;
	switch (state) {
		case "running":
			return "Working";
		case "paused":
			return "Paused";
		case "stopping":
			return "Stopping";
		case "done":
			return "Done";
		case "failed":
			return "Failed";
		case "interrupted":
			return "Interrupted";
		default:
			return "";
	}
}
