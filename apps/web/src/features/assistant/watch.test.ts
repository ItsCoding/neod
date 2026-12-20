import type { AssistantChat, ChatState } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	drivenMachine,
	INITIAL_WATCH_STATE,
	needsCount,
	openApprovals,
	resetForReconnect,
	seedChats,
	watchReducer,
} from "./watch";

const chat = (
	id: string,
	state: ChatState = "idle",
	patch: Partial<AssistantChat> = {},
): AssistantChat => ({
	id,
	title: id,
	model: "claude-sonnet-5-5",
	level: "normal",
	state,
	costMicros: 0,
	needsYou: false,
	grantedMachines: [],
	webGranted: false,
	createdAt: 1,
	updatedAt: 1,
	...patch,
});

const approval = {
	type: "approval",
	chatId: "c1",
	approvalId: "a1",
	tool: "host_shell",
	summary: "Run a command on the host?",
	risk: "shell",
	input: { command: "virsh list --all" },
} as const;

describe("the watch state", () => {
	it("takes the slot owner from the chat list", () => {
		const state = seedChats(INITIAL_WATCH_STATE, [
			chat("c1"),
			chat("c2", "waiting", { needsYou: true }),
		]);
		expect(state.slot).toEqual({ owner: "c2", state: "waiting" });
		expect(state.ready).toBe(true);
	});

	it("follows slot events", () => {
		const state = watchReducer(INITIAL_WATCH_STATE, {
			type: "slot",
			owner: "c1",
			state: "running",
		});
		expect(state.slot).toEqual({ owner: "c1", state: "running" });
	});

	it("a chat that ends frees the slot even without a slot event; a chat that starts takes it", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "running")]);
		state = watchReducer(state, { type: "chat", chat: chat("c1", "done") });
		expect(state.slot.owner).toBeNull();
		state = watchReducer(state, { type: "chat", chat: chat("c2", "running") });
		expect(state.slot).toEqual({ owner: "c2", state: "running" });
	});

	it("updates the cost of a chat and the month", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1")]);
		state = watchReducer(state, {
			type: "cost",
			chatId: "c1",
			costMicros: 5_000_000,
			monthMicros: 70_000_000,
		});
		expect(state.chats.c1?.costMicros).toBe(5_000_000);
		expect(state.monthMicros).toBe(70_000_000);
	});
});

describe("the approvals the watch holds", () => {
	it("keeps the exact input and the machine of an approval, once per id", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "waiting")]);
		const long = `echo ${"x".repeat(900)}`;
		state = watchReducer(state, { ...approval, input: { command: long } });
		state = watchReducer(state, {
			...approval,
			input: { command: long },
			machine: "web01",
		});
		expect(state.approvals.c1).toHaveLength(1);
		expect(state.approvals.c1?.[0]).toMatchObject({
			approvalId: "a1",
			input: { command: long },
			machine: "web01",
		});
		expect(state.approvals.c1?.[0]).not.toHaveProperty("type");
	});

	it("keeps an approval until the chat stops waiting", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "waiting")]);
		state = watchReducer(state, approval);
		state = watchReducer(state, {
			type: "chat",
			chat: chat("c1", "waiting", { updatedAt: 2 }),
		});
		expect(state.approvals.c1).toHaveLength(1);
		state = watchReducer(state, { type: "chat", chat: chat("c1", "running") });
		expect(state.approvals.c1).toBeUndefined();
	});

	it("closes one card on approval-closed and leaves the others", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "waiting")]);
		state = watchReducer(state, approval);
		state = watchReducer(state, { ...approval, approvalId: "a2" });
		state = watchReducer(state, {
			type: "approval-closed",
			chatId: "c1",
			approvalId: "a1",
			answer: "allow",
		});
		expect(state.approvals.c1?.map((a) => a.approvalId)).toEqual(["a2"]);
		state = watchReducer(state, {
			type: "approval-closed",
			chatId: "c1",
			approvalId: "a2",
			answer: "ended",
		});
		// the watch has spoken: an empty list, not "no entry"
		expect(state.approvals.c1).toEqual([]);
	});

	it("drops an approval of a chat that no longer waits when the list is read again", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "waiting")]);
		state = watchReducer(state, approval);
		state = seedChats(state, [chat("c1", "interrupted")]);
		expect(state.approvals.c1).toBeUndefined();
	});

	it("a stored list fills in only before the watch spoke, and only while the chat waits", () => {
		const stored = [
			{
				chatId: "c1",
				approvalId: "old",
				tool: "computer",
				summary: "Click",
				risk: "control" as const,
				machine: "web01",
				input: { action: "left_click" },
			},
		];
		const fresh = seedChats(INITIAL_WATCH_STATE, [chat("c1", "waiting")]);
		expect(
			openApprovals({
				watch: fresh,
				chatId: "c1",
				stored,
				state: "waiting",
			}),
		).toEqual(stored);
		// the chat is no longer waiting: an old stored card does not come back
		expect(
			openApprovals({ watch: fresh, chatId: "c1", stored, state: "running" }),
		).toEqual([]);
		// the watch said it was answered: the stale stored list loses
		const closed = watchReducer(fresh, {
			type: "approval-closed",
			chatId: "c1",
			approvalId: "old",
			answer: "deny",
		});
		expect(
			openApprovals({ watch: closed, chatId: "c1", stored, state: "waiting" }),
		).toEqual([]);
		expect(
			openApprovals({ watch: fresh, chatId: null, stored, state: "waiting" }),
		).toEqual([]);
	});
});

describe("the machine of a run", () => {
	it("is what the watch last said, also null at the end, else what chats.get said", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "running")]);
		expect(drivenMachine({ watch: state, chatId: "c1", stored: "web01" })).toBe(
			"web01",
		);
		state = watchReducer(state, {
			type: "machine",
			chatId: "c1",
			machine: "web02",
		});
		expect(drivenMachine({ watch: state, chatId: "c1", stored: "web01" })).toBe(
			"web02",
		);
		state = watchReducer(state, {
			type: "machine",
			chatId: "c1",
			machine: null,
		});
		expect(drivenMachine({ watch: state, chatId: "c1", stored: "web01" })).toBe(
			null,
		);
		expect(drivenMachine({ watch: state, chatId: null, stored: "web01" })).toBe(
			null,
		);
	});
});

describe("a deleted chat", () => {
	it("leaves the rail, the approvals and the slot on chat-removed", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [
			chat("c1", "waiting"),
			chat("c2"),
		]);
		state = watchReducer(state, approval);
		state = watchReducer(state, {
			type: "machine",
			chatId: "c1",
			machine: "w",
		});
		state = watchReducer(state, { type: "chat-removed", chatId: "c1" });
		expect(Object.keys(state.chats)).toEqual(["c2"]);
		expect(state.approvals.c1).toBeUndefined();
		expect(state.machines.c1).toBeUndefined();
		expect(state.slot.owner).toBeNull();
	});

	it("does not touch the slot of another chat, and ignores one it never knew", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [
			chat("c1", "running"),
			chat("c2"),
		]);
		const before = state;
		state = watchReducer(state, { type: "chat-removed", chatId: "ghost" });
		expect(state).toBe(before);
		state = watchReducer(state, { type: "chat-removed", chatId: "c2" });
		expect(state.slot.owner).toBe("c1");
	});
});

describe("the Dock badge count", () => {
	it("counts the chats that need the owner", () => {
		const chats = [
			chat("c1", "waiting", { needsYou: true }),
			chat("c2", "failed", { needsYou: true }),
			chat("c3", "done", { needsYou: false }),
			chat("c4", "done", { needsYou: true }),
		];
		expect(needsCount(chats)).toBe(3);
		expect(needsCount(seedChats(INITIAL_WATCH_STATE, chats).chats)).toBe(3);
		expect(needsCount([])).toBe(0);
	});
});

describe("after a reconnect", () => {
	it("forgets the cards and the machine (as an explicit nothing) and keeps the chats and the slot", () => {
		let state = seedChats(INITIAL_WATCH_STATE, [chat("c1", "waiting")]);
		state = watchReducer(state, approval);
		state = watchReducer(state, {
			type: "machine",
			chatId: "c1",
			machine: "web01",
		});
		const next = resetForReconnect(state);
		expect(next.approvals.c1).toEqual([]);
		expect(next.machines.c1).toBeNull();
		expect(next.chats).toBe(state.chats);
		expect(next.slot).toBe(state.slot);
		// a stale chats.get list does not come back for the chat the watch has spoken about
		expect(
			openApprovals({
				watch: next,
				chatId: "c1",
				stored: [approval],
				state: "waiting",
			}),
		).toEqual([]);
		// the replay then rebuilds what is open
		expect(
			watchReducer(next, { ...approval, approvalId: "a2" }).approvals.c1?.map(
				(a) => a.approvalId,
			),
		).toEqual(["a2"]);
	});
});
