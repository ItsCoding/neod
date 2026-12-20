import type { AssistantChat, ChatState } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { approvalAccess, composerBlock, WAIT_WORDS } from "./slot";

const chat = (
	id: string,
	title: string,
	state: ChatState = "idle",
): AssistantChat => ({
	id,
	title,
	model: "claude-sonnet-5-5",
	level: "normal",
	state,
	costMicros: 0,
	needsYou: false,
	grantedMachines: [],
	webGranted: false,
	createdAt: 1,
	updatedAt: 1,
});
const chats = {
	c1: chat("c1", "Install Debian"),
	c2: chat("c2", "Win11 setup"),
};

describe("the busy composer (one run at a time)", () => {
	it("is open when the slot is free", () => {
		expect(
			composerBlock({
				chatId: "c1",
				slot: { owner: null, state: "idle" },
				chats,
				ownState: null,
			}),
		).toBeNull();
	});

	it("is disabled in every other chat while one chat owns the slot, with the busy sentence and the owner", () => {
		for (const state of ["running", "waiting", "paused", "stopping"] as const) {
			const block = composerBlock({
				chatId: "c1",
				slot: { owner: "c2", state },
				chats,
				ownState: null,
			});
			expect(block).toEqual({
				kind: "busy-other",
				ownerId: "c2",
				ownerTitle: "Win11 setup",
				text: 'The Assistant is working in "Win11 setup". Open it or stop it.',
			});
		}
	});

	it("names an owner the list does not know as another chat", () => {
		const block = composerBlock({
			chatId: "c1",
			slot: { owner: "gone", state: "running" },
			chats,
			ownState: null,
		});
		expect(block?.kind === "busy-other" && block.ownerTitle).toBe(
			"another chat",
		);
	});

	it("is disabled in the chat that is running (the server answers 409 to a second message)", () => {
		for (const state of ["running", "waiting", "paused", "stopping"] as const) {
			const block = composerBlock({
				chatId: "c1",
				slot: { owner: "c1", state },
				chats,
				ownState: state,
			});
			expect(block?.kind).toBe("own-run");
		}
	});

	it("says a stopping run refuses a new one", () => {
		const block = composerBlock({
			chatId: "c1",
			slot: { owner: "c1", state: "stopping" },
			chats,
			ownState: "stopping",
		});
		expect(block?.text).toMatch(/stopping/i);
	});

	it("opens again when the run ended, even if the slot event is late", () => {
		expect(
			composerBlock({
				chatId: "c1",
				slot: { owner: null, state: "idle" },
				chats,
				ownState: "done",
			}),
		).toBeNull();
	});
});

describe("who may answer an approval", () => {
	it("only the chat whose run holds the slot, waiting", () => {
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: "c1", state: "waiting" },
				chats,
			}),
		).toEqual({ kind: "actionable" });
	});

	it("is blocked, with the owner's title, while another chat owns the slot", () => {
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: "c2", state: "running" },
				chats,
			}),
		).toEqual({ kind: "blocked", ownerTitle: "Win11 setup" });
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: "c2", state: "waiting" },
				chats,
			}).kind,
		).toBe("blocked");
	});

	it("is stale when nobody owns the slot (the run ended or was interrupted)", () => {
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: null, state: "idle" },
				chats,
			}),
		).toEqual({ kind: "stale" });
	});

	it("is not offered while the own run is merely running (the question is not asked yet)", () => {
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: "c1", state: "running" },
				chats,
			}).kind,
		).toBe("stale");
	});

	it("is offered for an open card even when the slot event is a beat behind", () => {
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: "c1", state: "running" },
				chats,
				open: true,
			}).kind,
		).toBe("actionable");
		// but never while another chat owns the slot, and never when nobody does
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: "c2", state: "running" },
				chats,
				open: true,
			}).kind,
		).toBe("blocked");
		expect(
			approvalAccess({
				chatId: "c1",
				slot: { owner: null, state: "idle" },
				chats,
				open: true,
			}).kind,
		).toBe("stale");
	});
});

describe("what a waiting run waits for", () => {
	it("is an answer: the words say so in every place that shows them", () => {
		expect(WAIT_WORDS.header).toBe("Waiting for you");
		expect(WAIT_WORDS.composer).toMatch(/answer/);
		expect(WAIT_WORDS.console.hint).toMatch(/Answer the question/);
	});

	it("puts the waiting words in the composer's line of a waiting run", () => {
		const base = {
			chatId: "c1",
			slot: { owner: "c1", state: "waiting" as const },
			chats,
			ownState: "waiting" as const,
		};
		expect(composerBlock(base)?.text).toBe(WAIT_WORDS.composer);
	});
});
