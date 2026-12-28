import { AssistantSettings, type MemoryEntry } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	DELETE_ALL_PHRASE,
	exportFileName,
	isSettingsDirty,
	keyFormAfterRefusal,
	keyFormAfterSave,
	keyInputProblem,
	keyStatusText,
	memoryCountText,
	memoryProblem,
	monthMeter,
	rulesProblem,
	SETTINGS_LIMITS,
	settingsChange,
	settingsFormOf,
	settingsProblems,
	visibleMemories,
} from "./logic";

const DEFAULTS = AssistantSettings.parse({});

const memory = (
	id: string,
	text: string,
	createdAt: number,
	sourceTitle: string | null = null,
): MemoryEntry => ({
	id,
	text,
	createdAt,
	sourceChatId: sourceTitle ? `chat-${id}` : null,
	sourceTitle,
	manual: sourceTitle === null,
});

describe("memory list", () => {
	const entries = [
		memory("a", "web01 is the nginx test box", 1, "Install Debian 13"),
		memory("b", "Backups go to the NAS share", 3),
		memory("c", "Snapshots are named before-<change>", 2, "Snapshot all VMs"),
	];

	it("lists the newest first", () => {
		expect(visibleMemories(entries, "").map((entry) => entry.id)).toEqual([
			"b",
			"c",
			"a",
		]);
	});

	it("searches the text and the title of the chat the memory came from, ignoring case", () => {
		expect(visibleMemories(entries, "NAS").map((entry) => entry.id)).toEqual([
			"b",
		]);
		expect(visibleMemories(entries, "debian").map((entry) => entry.id)).toEqual(
			["a"],
		);
		expect(visibleMemories(entries, "  ").length).toBe(3);
		expect(visibleMemories(entries, "nothing like this")).toEqual([]);
	});

	it("says how many are shown while a search is on", () => {
		expect(memoryCountText(3, 3, "")).toBe("3 memories");
		expect(memoryCountText(1, 1, "")).toBe("1 memory");
		expect(memoryCountText(1, 3, "nas")).toBe("1 of 3");
	});

	it("refuses an empty memory and one over the owner's 2,000 characters", () => {
		expect(memoryProblem("   ")).not.toBeNull();
		expect(memoryProblem("keep this")).toBeNull();
		expect(memoryProblem("x".repeat(2_000))).toBeNull();
		// the server counts characters (code points), so an emoji is one, as it is on the server
		expect(memoryProblem("😀".repeat(2_000))).toBeNull();
		expect(memoryProblem("😀".repeat(2_001))).not.toBeNull();
		expect(memoryProblem("x".repeat(2_001))).not.toBeNull();
	});
});

describe("house rules", () => {
	it("accept up to the server's 8,000 characters and refuse more", () => {
		expect(SETTINGS_LIMITS.houseRulesChars).toBe(8_000);
		expect(rulesProblem("x".repeat(8_000))).toBeNull();
		expect(rulesProblem("x".repeat(8_001))).not.toBeNull();
	});
});

describe("settings form", () => {
	it("starts from the saved settings and is not dirty until a field changes", () => {
		const form = settingsFormOf(DEFAULTS);
		expect(settingsProblems(form)).toEqual({});
		expect(isSettingsDirty(DEFAULTS, form)).toBe(false);
	});

	it("mirrors the server's limits: steps 1 to 1,000 whole, warnings above 0 and at most 1,000,000", () => {
		const base = settingsFormOf(DEFAULTS);
		expect(settingsProblems({ ...base, maxSteps: "0" }).maxSteps).toBeDefined();
		expect(
			settingsProblems({ ...base, maxSteps: "1" }).maxSteps,
		).toBeUndefined();
		expect(
			settingsProblems({ ...base, maxSteps: "1000" }).maxSteps,
		).toBeUndefined();
		expect(
			settingsProblems({ ...base, maxSteps: "1001" }).maxSteps,
		).toBeDefined();
		expect(
			settingsProblems({ ...base, maxSteps: "2.5" }).maxSteps,
		).toBeDefined();
		expect(settingsProblems({ ...base, maxSteps: "" }).maxSteps).toBeDefined();
		expect(
			settingsProblems({ ...base, warnChatUsd: "0" }).warnChatUsd,
		).toBeDefined();
		expect(
			settingsProblems({ ...base, warnChatUsd: "-1" }).warnChatUsd,
		).toBeDefined();
		expect(
			settingsProblems({ ...base, warnChatUsd: "" }).warnChatUsd,
		).toBeDefined();
		expect(
			settingsProblems({ ...base, warnChatUsd: "0.5" }).warnChatUsd,
		).toBeUndefined();
		expect(
			settingsProblems({ ...base, warnMonthUsd: "1000001" }).warnMonthUsd,
		).toBeDefined();
		expect(
			settingsProblems({ ...base, warnMonthUsd: "1000000" }).warnMonthUsd,
		).toBeUndefined();
		expect(
			settingsProblems({ ...base, model: "gpt-4" as never }).model,
		).toBeDefined();
		// a model the saved settings already hold is the server's business: a page left open over an update can still save
		expect(
			settingsProblems(
				{ ...base, model: "claude-next" as never },
				"claude-next",
			).model,
		).toBeUndefined();
		expect(
			settingsProblems({ ...base, defaultLevel: "yolo" as never }).defaultLevel,
		).toBeDefined();
	});

	it("sends only the fields that differ, as the server's partial write", () => {
		const form = {
			...settingsFormOf(DEFAULTS),
			maxSteps: "200",
			warnMonthUsd: "80",
		};
		expect(settingsChange(DEFAULTS, form)).toEqual({
			maxSteps: 200,
			warnMonthUsd: 80,
		});
		expect(isSettingsDirty(DEFAULTS, form)).toBe(true);
	});
});

describe("API key", () => {
	it("accepts the server's key shape and refuses anything else", () => {
		expect(keyInputProblem("sk-ant-api03-abcdefghijklmnop")).toBeNull();
		expect(keyInputProblem("hunter2")).not.toBeNull();
		expect(keyInputProblem("sk-ant-short")).not.toBeNull();
		expect(keyInputProblem("sk-ant-has spaces in it 12345")).not.toBeNull();
	});

	it("shows only the status the server sends: 'ends in' and never the key", () => {
		expect(keyStatusText({ set: true, endsIn: "a1f2" })).toBe(
			"Saved, ends in a1f2",
		);
		expect(keyStatusText({ set: false, endsIn: null })).toContain(
			"No key saved",
		);
	});

	it("after a save the key field is closed and empty, so the value is not kept on screen", () => {
		const typed = {
			open: true,
			value: "sk-ant-api03-abcdefghijklmnop",
			problem: null,
		};
		expect(keyFormAfterSave()).toEqual({
			open: false,
			value: "",
			problem: null,
		});
		// A refused save keeps the field open for correction, with the sentence.
		expect(keyFormAfterRefusal(typed, "Nope")).toEqual({
			open: true,
			value: "sk-ant-api03-abcdefghijklmnop",
			problem: "Nope",
		});
	});
});

describe("delete all chats", () => {
	// The confirmation dialog compares what is typed with this phrase itself (`ConfirmDialog confirmText`).
	it("is confirmed by typing this phrase", () => {
		expect(DELETE_ALL_PHRASE).toBe("delete all chats");
	});
});

describe("month meter and export", () => {
	it("marks the warning and reports when the month is over it", () => {
		const under = monthMeter(40, 100);
		expect(under.over).toBe(false);
		expect(under.markPct).not.toBeNull();
		const over = monthMeter(120, 100);
		expect(over.over).toBe(true);
		expect(over.fillPct).toBeLessThanOrEqual(100);
		expect(monthMeter(5, 0).markPct).toBeNull();
	});

	it("names the export file by the day", () => {
		expect(exportFileName(new Date(2026, 10, 21))).toBe(
			"neo-assistant-chats-2026-11-21.json",
		);
	});
});
