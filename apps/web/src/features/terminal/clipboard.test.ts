import type { ClipboardEntry } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ClipboardStore,
	clipboardStore,
	copyText,
	retainClipboard,
	visibleText,
} from "./clipboard";

const entry = (id: number, text = `t${id}`): ClipboardEntry => ({
	id,
	at: 1_800_000_000_000,
	bytes: text.length,
	text,
});

describe("ClipboardStore", () => {
	it("starts empty and tells subscribers about every change", () => {
		const store = new ClipboardStore();
		const seen = vi.fn();
		const off = store.subscribe(seen);
		expect(store.get()).toEqual({ entries: [], dropped: 0 });
		store.push(entry(1));
		store.replace({ entries: [entry(4)], dropped: 3 });
		store.clear();
		expect(seen).toHaveBeenCalledTimes(3);
		off();
		store.push(entry(9));
		expect(seen).toHaveBeenCalledTimes(3);
	});

	it("ignores an older entry it already has, so a pushed entry and a fetched history never double up", () => {
		const store = new ClipboardStore();
		store.replace({ entries: [entry(1), entry(2)], dropped: 0 });
		store.push(entry(1));
		store.push(entry(3));
		expect(store.get().entries.map((e) => e.id)).toEqual([1, 2, 3]);
	});

	it("the newest entry again (the same text copied once more) takes its new time", () => {
		const store = new ClipboardStore();
		store.push(entry(1, "same"));
		store.push({ ...entry(1, "same"), at: 1_800_000_099_000 });
		expect(store.get().entries).toHaveLength(1);
		expect(store.get().entries[0]?.at).toBe(1_800_000_099_000);
	});

	it("merge takes the server's list but keeps a copy pushed while the answer was on its way", () => {
		const store = new ClipboardStore();
		store.replace({ entries: [entry(1), entry(2)], dropped: 0 });
		store.push(entry(3));
		store.merge({ entries: [entry(1), entry(2)], dropped: 4 });
		expect(store.get().entries.map((e) => e.id)).toEqual([1, 2, 3]);
		expect(store.get().dropped).toBe(4);
		store.merge({ entries: [entry(2), entry(3), entry(4)], dropped: 0 });
		expect(store.get().entries.map((e) => e.id)).toEqual([2, 3, 4]);
	});

	it("merge ignores an answer that is older than a clear or a repeated copy that came in meanwhile", () => {
		const store = new ClipboardStore();
		store.replace({ entries: [entry(1), entry(2)], dropped: 0 });
		const asked = store.epoch;
		store.clear();
		store.merge({ entries: [entry(1), entry(2)], dropped: 0 }, asked);
		expect(store.get().entries).toEqual([]);

		store.replace({ entries: [entry(1), entry(2)], dropped: 0 });
		const askedAgain = store.epoch;
		store.push({ ...entry(2), at: 1_800_000_099_000 });
		store.merge({ entries: [entry(1), entry(2)], dropped: 0 }, askedAgain);
		expect(store.get().entries[1]?.at).toBe(1_800_000_099_000);
	});

	it("keeps the last 50", () => {
		const store = new ClipboardStore();
		for (let i = 1; i <= 60; i++) store.push(entry(i));
		expect(store.get().entries).toHaveLength(50);
		expect(store.get().entries[0]?.id).toBe(11);
	});

	it("clear empties it, including the dropped count", () => {
		const store = new ClipboardStore();
		store.replace({ entries: [entry(1)], dropped: 2 });
		store.clear();
		expect(store.get()).toEqual({ entries: [], dropped: 0 });
	});

	it("is per session; the last terminal to close forgets the history", () => {
		const release = retainClipboard("aaaaaaaaaa");
		clipboardStore("aaaaaaaaaa").push(entry(1));
		expect(clipboardStore("bbbbbbbbbb").get().entries).toEqual([]);
		release();
		expect(clipboardStore("aaaaaaaaaa").get().entries).toEqual([]);
	});

	it("a second terminal of the same session keeps the history alive, and a subscriber is never left on an orphan", () => {
		const first = retainClipboard("cccccccccc");
		const second = retainClipboard("cccccccccc");
		const store = clipboardStore("cccccccccc");
		const seen = vi.fn();
		store.subscribe(seen);
		store.push(entry(1));
		first();
		first();
		expect(store.get().entries).toHaveLength(1);
		second();
		expect(store.get().entries).toEqual([]);
		// Same object while someone listens: what is pushed next reaches them.
		const again = retainClipboard("cccccccccc");
		expect(clipboardStore("cccccccccc")).toBe(store);
		clipboardStore("cccccccccc").push(entry(2));
		expect(store.get().entries.map((e) => e.id)).toEqual([2]);
		again();
	});
});

describe("visibleText", () => {
	it("leaves ordinary text, newline and tab alone", () => {
		expect(visibleText("plain\n\ttext é 日本")).toEqual({
			text: "plain\n\ttext é 日本",
			hidden: 0,
		});
	});

	it("shows Escape, CR, other controls and DEL as symbols", () => {
		expect(visibleText("a\u001b[31mb\rc\u0000d\u007f")).toEqual({
			text: "a␛[31mb␍c␀d␡",
			hidden: 4,
		});
	});

	it("shows bidi overrides, zero-width characters and C1 controls by code point", () => {
		const result = visibleText("rm\u{202e}\u{200b}\u{85}x");
		expect(result.text).toBe("rm‹U+202E›‹U+200B›‹U+0085›x");
		expect(result.hidden).toBe(3);
	});

	it("shows tag characters, fillers and combining grapheme joiner", () => {
		const result = visibleText(
			"hi\u{e0069}\u{e0067}\u{34f}\u{3164}\u{ffa0}\u{115f}\u{1160}!",
		);
		expect(result.text).toBe(
			"hi‹U+E0069›‹U+E0067›‹U+034F›‹U+3164›‹U+FFA0›‹U+115F›‹U+1160›!",
		);
		expect(result.hidden).toBe(7);
	});

	it("shows variation selectors that hide data, not the emoji style selector", () => {
		// FE0F after an emoji base is normal; after ASCII, in a run, and the supplement selectors are not.
		expect(visibleText("\u{2764}\u{fe0f}")).toEqual({
			text: "\u{2764}\u{fe0f}",
			hidden: 0,
		});
		expect(visibleText("a\u{fe0f}").text).toBe("a‹U+FE0F›");
		expect(visibleText("\u{2764}\u{fe0f}\u{fe0f}").hidden).toBe(2);
		expect(visibleText("x\u{e0100}\u{e0101}\u{fe03}").text).toBe(
			"x‹U+E0100›‹U+E0101›‹U+FE03›",
		);
	});
});

describe("copyText", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		Reflect.deleteProperty(document, "execCommand");
	});

	it("uses the clipboard API", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		await copyText("hello");
		expect(writeText).toHaveBeenCalledWith("hello");
	});

	it("puts a copy on the clipboard to its last character, by either way", async () => {
		const text = "two lines\nending in a space and 😀 ";
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		await copyText(text);
		expect(writeText.mock.calls).toEqual([[text]]);

		let copied = "";
		Object.defineProperty(document, "execCommand", {
			value: () => {
				copied = (document.activeElement as HTMLTextAreaElement).value;
				copied ||= document.querySelector("textarea")?.value ?? "";
				return true;
			},
			configurable: true,
		});
		vi.stubGlobal("navigator", {});
		await copyText(text);
		expect(copied).toBe(text);
	});

	it("falls back to execCommand when the API refuses or is missing, and leaves no element behind", async () => {
		const exec = vi.fn().mockReturnValue(true);
		Object.defineProperty(document, "execCommand", {
			value: exec,
			configurable: true,
		});
		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn().mockRejectedValue(new Error("no")) },
		});
		await copyText("one");
		vi.stubGlobal("navigator", {});
		await copyText("two");
		expect(exec).toHaveBeenCalledTimes(2);
		expect(exec).toHaveBeenCalledWith("copy");
		expect(document.querySelector("textarea")).toBeNull();
	});

	it("rejects when nothing worked", async () => {
		Object.defineProperty(document, "execCommand", {
			value: () => false,
			configurable: true,
		});
		vi.stubGlobal("navigator", {});
		await expect(copyText("x")).rejects.toThrow();
	});
});
