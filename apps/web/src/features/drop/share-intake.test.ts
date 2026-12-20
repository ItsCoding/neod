import { describe, expect, it, vi } from "vitest";
import {
	captureShareKey,
	clearPendingShare,
	type IntakeDeps,
	peekPendingShare,
	planShare,
	takeShare,
} from "./share-intake";
import type { SharedEntry } from "./share-store";

const KEY = "0123456789abcdef0123456789abcdef";
const entry = (over: Partial<SharedEntry> = {}): SharedEntry => ({
	at: 1,
	title: "",
	text: "",
	url: "",
	files: [],
	...over,
});
const file = (name: string, type: string) => ({
	name,
	type,
	blob: new Blob(["x"]),
});

function memory() {
	const data = new Map<string, string>();
	return {
		setItem: (k: string, v: string) => void data.set(k, v),
		getItem: (k: string) => data.get(k) ?? null,
		removeItem: (k: string) => void data.delete(k),
	};
}

describe("the share key", () => {
	it("is taken from the address and kept until the owner has answered", () => {
		const storage = memory();
		expect(captureShareKey(`?open=%2Fdrop&share=${KEY}`, storage)).toBe(KEY);
		expect(peekPendingShare(storage)).toBe(KEY);
		expect(peekPendingShare(storage)).toBe(KEY);
		clearPendingShare(storage);
		expect(peekPendingShare(storage)).toBeNull();
	});

	it("refuses a key that is not one the service worker makes", () => {
		const storage = memory();
		expect(captureShareKey("?share=../../x", storage)).toBeNull();
		expect(captureShareKey("?share=", storage)).toBeNull();
		expect(captureShareKey("?open=%2Fdrop", storage)).toBeNull();
		expect(peekPendingShare(storage)).toBeNull();
	});
});

describe("planShare", () => {
	it("makes a source per file (pictures as images) and one text from title, text and link", () => {
		const plan = planShare(
			entry({
				title: "Look",
				text: "nice page",
				url: "https://x.test/a",
				files: [file("a.png", "image/png"), file("b.pdf", "application/pdf")],
			}),
		);
		expect(plan.sources.map((s) => [s.kind, s.name])).toEqual([
			["image", "a.png"],
			["file", "b.pdf"],
		]);
		expect(plan.text).toBe("Look\nnice page\nhttps://x.test/a");
	});

	it("does not keep a link twice when the app put it in the text as well", () => {
		expect(
			planShare(entry({ text: "https://x.test/a", url: "https://x.test/a" }))
				.text,
		).toBe("https://x.test/a");
		expect(
			planShare(
				entry({ text: "read https://x.test/a now", url: "https://x.test/a" }),
			).text,
		).toBe("read https://x.test/a now");
	});

	it("has no text when there is none", () => {
		expect(planShare(entry({ title: "  " })).text).toBeNull();
	});
});

describe("takeShare", () => {
	const deps = (over: Partial<IntakeDeps> = {}): IntakeDeps => ({
		read: vi.fn(async () =>
			entry({ text: "hi", files: [file("a.txt", "text/plain")] }),
		),
		remove: vi.fn(async () => {}),
		upload: vi.fn(async () => {}),
		addText: vi.fn(async () => {}),
		...over,
	});

	it("uploads the files, keeps the text, deletes the entry and counts what it took", async () => {
		const d = deps();
		expect(await takeShare(KEY, d)).toBe(2);
		expect(d.upload).toHaveBeenCalledTimes(1);
		expect(d.addText).toHaveBeenCalledWith("hi");
		expect(d.remove).toHaveBeenCalledWith(KEY);
	});

	it("does nothing for an entry that is gone", async () => {
		const d = deps({ read: vi.fn(async () => undefined) });
		expect(await takeShare(KEY, d)).toBe(0);
		expect(d.upload).not.toHaveBeenCalled();
		expect(d.remove).not.toHaveBeenCalled();
	});

	it("keeps the entry when an upload fails", async () => {
		const d = deps({
			upload: vi.fn(async () => {
				throw new Error("An upload failed");
			}),
		});
		await expect(takeShare(KEY, d)).rejects.toThrow("An upload failed");
		expect(d.remove).not.toHaveBeenCalled();
	});
});
