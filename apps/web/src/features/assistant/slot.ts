import type { AssistantChat, ChatState } from "@neo/shared";
import { isActiveState } from "./run-view";
import type { SlotView } from "./watch";

// The one-run-at-a-time rule as the page applies it (spec 2.4). Only one run is active in the whole server; a run that waits
// for an approval keeps the slot, and a new run is refused while one is stopping. The server enforces it; the page shows it
// and does not offer what would be refused.

/** The words of a run that waits for the owner's answer to a card (the chat's state is `waiting`). */
export const WAIT_WORDS = {
	/** The header's state word. */
	header: "Waiting for you",
	/** The composer's line. */
	composer: "The Assistant waits for your answer above.",
	/** The thread's jump button. */
	jump: "Needs your approval",
	/** The console strip. */
	console: {
		title: "Waiting for your answer",
		hint: "View only. Answer the question in the chat; the Assistant continues after.",
	},
} as const;

export type ComposerBlock =
	| null
	| {
			kind: "busy-other";
			ownerId: string;
			ownerTitle: string;
			/** The sentence the composer shows. */
			text: string;
	  }
	| { kind: "own-run"; text: string };

/** Why the composer of `chatId` cannot send now, or null when it can. */
export function composerBlock(input: {
	chatId: string | null;
	slot: SlotView;
	chats: Record<string, AssistantChat>;
	/** The state of the open chat (from its stream, which can be newer than the slot event). */
	ownState: ChatState | null;
}): ComposerBlock {
	const { chatId, slot, chats, ownState } = input;
	if (slot.owner && slot.owner !== chatId) {
		const title = chats[slot.owner]?.title || "another chat";
		return {
			kind: "busy-other",
			ownerId: slot.owner,
			ownerTitle: title,
			text: `The Assistant is working in "${title}". Open it or stop it.`,
		};
	}
	const state = ownState ?? (slot.owner === chatId ? slot.state : "idle");
	if (state === "stopping") {
		return { kind: "own-run", text: "The run is stopping. Wait a moment." };
	}
	if (isActiveState(state)) {
		return {
			kind: "own-run",
			text:
				state === "waiting"
					? WAIT_WORDS.composer
					: "The Assistant is working. Stop it to send something else.",
		};
	}
	return null;
}

export type ApprovalAccess =
	/** The buttons work. */
	| { kind: "actionable" }
	/** Another chat owns the slot: the card shows its buttons disabled with the busy sentence. */
	| { kind: "blocked"; ownerTitle: string }
	/** Nobody owns the slot (the run was interrupted or stopped): the question is old. */
	| { kind: "stale" };

/** Whether an approval of `chatId` can be answered now. Only the chat whose run holds the slot, waiting, can answer. */
export function approvalAccess(input: {
	chatId: string;
	slot: SlotView;
	chats: Record<string, AssistantChat>;
	/** The watch holds an open card for this chat. The server keeps the slot for it, so a slot event that is a beat behind does not make it old. */
	open?: boolean;
}): ApprovalAccess {
	const { chatId, slot, chats, open = false } = input;
	if (slot.owner === chatId && (slot.state === "waiting" || open)) {
		return { kind: "actionable" };
	}
	if (slot.owner && slot.owner !== chatId) {
		return {
			kind: "blocked",
			ownerTitle: chats[slot.owner]?.title || "another chat",
		};
	}
	return { kind: "stale" };
}
