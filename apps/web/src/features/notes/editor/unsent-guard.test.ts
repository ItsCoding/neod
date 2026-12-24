// What the kept copy holds, and when it may be sent: only what the server does not have, only to the same Notes, and only
// while the server still has what that text was typed onto.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { keptApp } from "@/test/kept-app";
import { type Backoff, NotesProvider } from "./collab";
import { FakeNotesServer } from "./test-socket";
import { setPlace, stopSenders, unsentRecords, unsentText } from "./unsent";
import { useNoteDoc } from "./useNoteDoc";

const NOTE = "n00000000001";
const FAST: Backoff = { initialMs: 100, maxMs: 500, jitter: 0 };

let server: FakeNotesServer;

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	setPlace("neod-one");
	server = new FakeNotesServer();
});
afterEach(() => {
	cleanup();
	stopSenders();
	setPlace(undefined);
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const wait = (ms = 5_000) => act(() => vi.advanceTimersByTimeAsync(ms));

// A page as slate-yjs holds it: the root text, and one nested text for each block.
const root = (doc: Y.Doc) => doc.get("content", Y.XmlText);
const blocks = (doc: Y.Doc) =>
	(root(doc).toDelta() as { insert: Y.XmlText }[]).map((op) => op.insert);
const textOf = (doc: Y.Doc) =>
	blocks(doc)
		.map((b) => b.toString())
		.join("\n");
function addBlock(doc: Y.Doc, text: string) {
	const block = new Y.XmlText();
	root(doc).insertEmbed(root(doc).length, block);
	block.insert(0, text);
}

async function open(on = server) {
	const app = keptApp();
	const view = renderHook(
		() =>
			useNoteDoc(NOTE, {
				createSocket: on.createSocket,
				backoff: FAST,
				label: "Desk",
			}),
		{ wrapper: app.Kept },
	);
	const doc = view.result.current.doc;
	if (!doc) throw new Error("no document");
	const provider = new NotesProvider({
		doc: doc.ydoc,
		awareness: doc.awareness,
		options: doc.provider.options as never,
	});
	act(() => provider.connect());
	await wait(20);
	return {
		doc: doc.ydoc,
		type(text: string, block = 0) {
			act(() => {
				const at = blocks(doc.ydoc)[block] as Y.XmlText;
				at.insert(at.length, text);
			});
		},
		line(text: string) {
			act(() => addBlock(doc.ydoc, text));
		},
		/** The tab is closed, reloaded or crashes: nothing of it runs any more. */
		kill() {
			provider.destroy();
			view.unmount();
			stopSenders();
		},
	};
}

const lose = () => {
	server.reachable = false;
	act(() => server.dropAll());
};
const comeBack = () => {
	server.reachable = true;
	act(() => server.dropAll());
};
/** Everything this browser holds, as readable as it can be made. */
const stored = () =>
	Array.from({ length: localStorage.length }, (_, i) => {
		const raw = localStorage.getItem(localStorage.key(i) as string) as string;
		let bytes = "";
		try {
			const { update } = JSON.parse(raw);
			if (update) bytes = Buffer.from(update, "base64").toString("utf8");
		} catch {
			// Not a copy.
		}
		return raw + bytes;
	}).join("\n");

/** A server with its own page. */
function serverWith(...lines: string[]) {
	const made = new FakeNotesServer();
	for (const line of lines) addBlock(made.doc, line);
	return made;
}
/** A server as it is after its database went back to what it was at `state`. */
function restored(state: Uint8Array) {
	const made = new FakeNotesServer();
	Y.applyUpdate(made.doc, state);
	return made;
}

describe("the kept copy", () => {
	it("removes a copy of the old form, which held the whole page", () => {
		localStorage.setItem(
			"neo.notes.unsent.n00000000001.old",
			JSON.stringify({ v: 1, update: "AAA=", text: "A whole page", at: 1 }),
		);
		expect(unsentRecords()).toEqual([]);
		expect(localStorage.length).toBe(0);
	});

	it("holds what the server does not have, and nothing of what it has", async () => {
		server = serverWith("Alpha from the server");
		const tab = await open();
		tab.type(" bravo");
		await wait();
		expect(localStorage.length).toBe(0);
		lose();
		tab.type(" charlie");
		await wait(500);
		expect(stored()).toContain("charlie");
		expect(stored()).not.toContain("Alpha");
		expect(stored()).not.toContain("bravo");
		expect(unsentText(NOTE)).toBe("charlie");
	});

	it("goes to its page also when the Notes got a new id: a page that is here is the page it was typed into", async () => {
		server = serverWith("Mine");
		const tab = await open();
		lose();
		tab.type(" kept words");
		await wait(500);
		tab.kill();
		setPlace("neod-two");
		server.reachable = true;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Mine kept words");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("is not sent by itself once the server went back to an older state", async () => {
		server = serverWith("Old");
		const before = Y.encodeStateAsUpdate(server.doc);
		const tab = await open();
		tab.line("Written and later deleted");
		await wait();
		lose();
		tab.type(" offline words", 1);
		await wait(500);
		tab.kill();
		server = restored(before);
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Old");
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
		expect(unsentText(NOTE)).toBe("offline words");
	});

	it("is not sent when the block it was typed into is gone (a restored version, another device)", async () => {
		server = serverWith("Keep", "Block");
		const tab = await open();
		lose();
		tab.type(" typed offline", 1);
		await wait(500);
		tab.kill();
		// The page is put back to a version without that block.
		root(server.doc).delete(1, 1);
		server.reachable = true;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Keep");
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
		expect(unsentText(NOTE)).toBe("typed offline");
	});

	it("keeps the words when the block goes while the tab is still open", async () => {
		server = serverWith("Keep", "Block");
		const tab = await open();
		lose();
		tab.type(" typed offline", 1);
		await wait(500);
		root(server.doc).delete(1, 1);
		comeBack();
		await wait();
		expect(unsentText(NOTE)).toBe("typed offline");
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
	});

	it("keeps both when a second block goes after the first", async () => {
		server = serverWith("Keep", "One", "Two");
		const tab = await open();
		for (const [words, at] of [
			[" first loss", 1],
			[" second loss", 1],
		] as const) {
			lose();
			tab.type(words, at);
			await wait(500);
			root(server.doc).delete(at, 1);
			comeBack();
			await wait();
		}
		expect(unsentText(NOTE)).toContain("first loss");
		expect(unsentText(NOTE)).toContain("second loss");
	});

	it("of an old and a new tab both reach the page, each once", async () => {
		server = serverWith("Start");
		const old = await open();
		lose();
		old.line("from the old tab");
		await wait(500);
		comeBack();
		server.reachable = false;
		act(() => server.dropAll());
		addBlock(server.doc, "from another device");
		server.reachable = true;
		const young = await open();
		lose();
		young.line("from the new tab");
		await wait(500);
		old.kill();
		young.kill();
		comeBack();
		await open();
		await wait();
		const page = textOf(server.doc);
		for (const line of [
			"Start",
			"from the old tab",
			"from another device",
			"from the new tab",
		])
			expect(page.split(line)).toHaveLength(2);
		expect(localStorage.length).toBe(0);
	});

	it("of a full storage is left as it was, and the tab still sends everything", async () => {
		server = serverWith("Start");
		const tab = await open();
		lose();
		tab.type(" kept");
		await wait(500);
		const set = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(() => {
				throw new DOMException("full", "QuotaExceededError");
			});
		tab.type(" only here");
		await wait(500);
		// The browser has the older copy, the window the newer one.
		expect(stored()).not.toContain("only here");
		expect(unsentText(NOTE)).toBe("kept only here");
		comeBack();
		await wait();
		set.mockRestore();
		expect(textOf(server.doc)).toBe("Start kept only here");
		expect(localStorage.length).toBe(0);
	});

	it.each([1, 2, 3, 4, 5, 6])(
		"loses and doubles no letter over reloads and lost connections, and brings none back (%i)",
		async (seed) => {
			let state = seed * 7919;
			const random = (n: number) => {
				state = (state * 48271) % 2147483647;
				return state % n;
			};
			server = serverWith("");
			const tabs = [await open(), await open()];
			const offline = () => server.reachable === false;
			let next = 0x4e00;
			const typed = new Set<string>();
			const deleted = new Set<string>();
			for (let step = 0; step < 80; step++) {
				const at = random(2);
				const tab = tabs[at] as Awaited<ReturnType<typeof open>>;
				const block = blocks(tab.doc)[0];
				const action = random(10);
				if (action < 5 && block) {
					const letter = String.fromCharCode(next++);
					typed.add(letter);
					act(() => block.insert(random(block.length + 1), letter));
				} else if (action === 5 && block && block.length > 0) {
					const where = random(block.length);
					deleted.add(block.toString()[where] as string);
					act(() => block.delete(where, 1));
				} else if (action === 6) {
					offline() ? comeBack() : lose();
				} else if (action === 7) {
					// reloaded at any moment after the last write
					await wait(300);
					tab.kill();
					const was = server.reachable;
					server.reachable = true;
					tabs[at] = await open();
					if (!was) lose();
				}
				await wait([20, 300, 1500][random(3)]);
			}
			await wait(300);
			for (const tab of tabs) tab.kill();
			comeBack();
			for (let round = 0; round < 2; round++) {
				const last = await open();
				await wait(40_000);
				last.kill();
			}
			const page = [...textOf(server.doc)];
			expect(new Set(page).size).toBe(page.length);
			expect(page.sort()).toEqual(
				[...typed].filter((letter) => !deleted.has(letter)).sort(),
			);
			expect({ ...localStorage }).toEqual({});
		},
		20_000,
	);
});
