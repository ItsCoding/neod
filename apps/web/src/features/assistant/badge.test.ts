import type { AssistantChat, ChatState } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { appsFor } from "@/features/desktop/builtin-apps";
import { buildDockModel } from "@/features/desktop/dock-model";
import { createInitialState } from "@/features/desktop/reducer";
import { refOfApp } from "@/features/desktop/registry";
import {
	INITIAL_WATCH_STATE,
	needsCount,
	seedChats,
	watchReducer,
} from "./watch";

// The Dock badge of the Assistant: the number of chats that need the owner (an approval waits, a run failed, a run finished and
// nobody has looked at it yet). The server sets `needsYou`; the page only counts it, and the Dock adds the count to the app.

const chat = (
	id: string,
	state: ChatState = "idle",
	needsYou = false,
): AssistantChat => ({
	id,
	title: id,
	model: "claude-sonnet-5-5",
	level: "normal",
	state,
	costMicros: 0,
	needsYou,
	grantedMachines: [],
	webGranted: false,
	createdAt: 1,
	updatedAt: 1,
});

const area = { x: 0, y: 0, w: 1200, h: 700 };

describe("the Assistant's badge count", () => {
	it("counts a chat whose approval waits, a failed run and a finished run nobody has seen", () => {
		const state = seedChats(INITIAL_WATCH_STATE, [
			chat("waiting", "waiting", true),
			chat("failed", "failed", true),
			chat("finished", "done", true),
			chat("quiet", "done", false),
			chat("running", "running", false),
		]);
		expect(needsCount(state.chats)).toBe(3);
	});

	it("a finished run counts until the chat is opened, then it does not", () => {
		let state = watchReducer(INITIAL_WATCH_STATE, {
			type: "chat",
			chat: chat("c1", "done", true),
		});
		expect(needsCount(state.chats)).toBe(1);
		// Opening the chat clears `needsYou` on the server, and the next chat event says so.
		state = watchReducer(state, {
			type: "chat",
			chat: chat("c1", "done", false),
		});
		expect(needsCount(state.chats)).toBe(0);
	});

	it("an approval counts while it waits and stops counting once the run goes on", () => {
		let state = watchReducer(INITIAL_WATCH_STATE, {
			type: "chat",
			chat: chat("c1", "waiting", true),
		});
		expect(needsCount(state.chats)).toBe(1);
		state = watchReducer(state, {
			type: "chat",
			chat: chat("c1", "running", false),
		});
		expect(needsCount(state.chats)).toBe(0);
	});

	it("the Dock shows the count on the Assistant's icon, pinned or running, and nothing when it is zero", () => {
		const apps = appsFor(["assistant"]);
		const app = apps.find((candidate) => candidate.id === "assistant");
		if (!app) throw new Error("the Assistant app is missing");

		const pinned = buildDockModel(
			createInitialState(area),
			apps,
			[refOfApp(app)],
			{ assistant: 2 },
		);
		expect(
			pinned.apps.find((entry) => entry.app.id === "assistant")?.badge,
		).toBe(2);

		const quiet = buildDockModel(
			createInitialState(area),
			apps,
			[refOfApp(app)],
			{ assistant: 0 },
		);
		expect(
			quiet.apps.find((entry) => entry.app.id === "assistant")?.badge,
		).toBe(0);

		const unpinnedNoWindow = buildDockModel(
			createInitialState(area),
			apps,
			[],
			{ assistant: 2 },
		);
		expect(unpinnedNoWindow.apps).toEqual([]);
	});
});
