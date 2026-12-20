import { describe, expect, it } from "vitest";
import {
	chatHref,
	consoleHref,
	isPaneName,
	paneHref,
	validateChatSearch,
} from "./hrefs";

// The addresses of the Assistant's screens (native UI 9.9): the chat is the second segment, a pane is a screen of its own, and
// on a compact frame the console is the chat's second screen (`?pane=console`).

describe("chatHref", () => {
	it("is the chat's address", () => {
		expect(chatHref("abc", true)).toBe("/assistant/abc");
		expect(chatHref("abc", false)).toBe("/assistant/abc");
	});

	it("is a new chat: the plain address on a wide frame (the list is not a screen there), /new on a compact one (the plain address is the list)", () => {
		expect(chatHref(null, true)).toBe("/assistant");
		expect(chatHref(null, false)).toBe("/assistant/new");
	});
});

describe("paneHref and isPaneName", () => {
	it("names the three panes", () => {
		expect(paneHref("memory")).toBe("/assistant/memory");
		expect(paneHref("rules")).toBe("/assistant/rules");
		expect(paneHref("settings")).toBe("/assistant/settings");
		expect(isPaneName("memory")).toBe(true);
		expect(isPaneName("rules")).toBe(true);
		expect(isPaneName("settings")).toBe(true);
		expect(isPaneName("new")).toBe(false);
		expect(isPaneName("c1")).toBe(false);
	});
});

describe("consoleHref and validateChatSearch", () => {
	it("opens the chat's console screen", () => {
		expect(consoleHref("abc")).toBe("/assistant/abc?pane=console");
	});

	it("takes ?pane=console and nothing else", () => {
		expect(validateChatSearch({ pane: "console" })).toEqual({
			pane: "console",
		});
		expect(validateChatSearch({ pane: "memory" })).toEqual({
			pane: undefined,
		});
		expect(validateChatSearch({})).toEqual({ pane: undefined });
		expect(validateChatSearch({ pane: 1 })).toEqual({ pane: undefined });
	});
});
